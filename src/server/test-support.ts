/**
 * Helpers for the tests of the server: a cursor marker for feature tests,
 * and a server that runs in the test's own process, joined to a client by
 * two in-memory streams.
 */
import { PassThrough } from "node:stream";
import {
  createConnection,
  createProtocolConnection,
  DidOpenTextDocumentNotification,
  InitializedNotification,
  InitializeRequest,
  LogMessageNotification,
  ProposedFeatures,
  PublishDiagnosticsNotification,
  RegistrationRequest,
  ShowDocumentRequest,
  ShowMessageNotification,
  ShutdownRequest,
  StreamMessageReader,
  StreamMessageWriter,
  ConfigurationRequest,
  type ClientCapabilities,
  type InitializeResult,
  type ProtocolConnection,
  type PublishDiagnosticsParams,
  type Registration,
  type ShowDocumentParams,
} from "vscode-languageserver/node";
import type { LintOptions } from "../core/lint.ts";
import { analyzeText, type Analysis, type Point } from "./analysis.ts";
import { startServer, type ServerOptions } from "./server.ts";

/** Where the cursor stands in a test's text. */
export const CURSOR = "@@";

/** Takes the cursor marker out of a text and says where it stood. */
export function cursor(marked: string): { text: string; point: Point } {
  const offset = marked.indexOf(CURSOR);
  if (offset === -1) throw new Error(`The text has no ${CURSOR} marker.`);
  const text = marked.slice(0, offset) + marked.slice(offset + CURSOR.length);
  const before = text.slice(0, offset);
  const line = before.split("\n").length - 1;
  return {
    text,
    point: { line, character: offset - (before.lastIndexOf("\n") + 1) },
  };
}

/** Analyzes a text with a cursor marker in it. */
export function analysisAt(
  marked: string,
  options: LintOptions = {},
): { analysis: Analysis; point: Point } {
  const { text, point } = cursor(marked);
  return { analysis: analyzeText(text, options), point };
}

/** The text a range covers. */
export function textIn(
  analysis: Analysis,
  range: { start: Point; end: Point },
): string {
  return analysis.text.slice(
    analysis.offsetAt(range.start),
    analysis.offsetAt(range.end),
  );
}

/** Applies edits that do not overlap and returns the new text. */
export function applyEdits(
  text: string,
  edits: readonly { range: { start: Point; end: Point }; newText: string }[],
): string {
  const analysis = analyzeText(text);
  const placed = edits
    .map((edit, index) => ({
      start: analysis.offsetAt(edit.range.start),
      end: analysis.offsetAt(edit.range.end),
      newText: edit.newText,
      index,
    }))
    // Last in the text first, so the offsets before it stay right. Edits at
    // the same place keep the order they were given in.
    .toSorted((a, b) => b.start - a.start || b.index - a.index);
  let result = text;
  for (const edit of placed) {
    result =
      result.slice(0, edit.start) + edit.newText + result.slice(edit.end);
  }
  return result;
}

export interface TestServerOptions extends ServerOptions {
  /** What the client says it can do. Default: everything the server asks about. */
  capabilities?: ClientCapabilities;
  /** The value given for the `httpdConfig` section when the server asks. */
  settings?: unknown;
  initializationOptions?: unknown;
  /** Workspace folders as `file:` URIs. */
  workspaceFolders?: string[];
}

export interface TestServer {
  client: ProtocolConnection;
  initializeResult: InitializeResult;
  /** Change it, then send `workspace/didChangeConfiguration`. */
  settings: unknown;
  /** What the server asked the client to tell it about, by method. */
  registrations: Registration[];
  /** Messages shown to the user. */
  messages: string[];
  /** Lines written to the log. */
  logs: string[];
  /** Pages the server asked the editor to open. */
  shown: ShowDocumentParams[];
  /** How often the server asked for settings. */
  settingsRequests: number;
  /** When set, the answer to a request for settings waits for it. */
  settingsGate?: Promise<void>;
  open(uri: string, text: string, version?: number): void;
  /** The next set of problems published for a file, in the order they were sent. */
  diagnostics(uri: string): Promise<PublishDiagnosticsParams>;
  /** How many published sets for a file nobody has read yet. */
  unread(uri: string): number;
  /** Shuts the server down and closes both ends. */
  stop(): Promise<void>;
}

/** Everything the server looks for in a client. */
export const FULL_CAPABILITIES: ClientCapabilities = {
  workspace: {
    configuration: true,
    workspaceFolders: true,
    didChangeConfiguration: { dynamicRegistration: true },
    didChangeWatchedFiles: { dynamicRegistration: true },
  },
  window: { showDocument: { support: true } },
  textDocument: {
    completion: { completionItem: { snippetSupport: true } },
  },
};

export const LANGUAGE_ID = "httpd-config";

export async function startTestServer(
  options: TestServerOptions = {},
): Promise<TestServer> {
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  // Readers and writers, not the streams themselves: given bare streams the
  // library ends the process when a stream closes.
  const server = createConnection(
    ProposedFeatures.all,
    new StreamMessageReader(toServer),
    new StreamMessageWriter(toClient),
  );
  const client = createProtocolConnection(
    new StreamMessageReader(toClient),
    new StreamMessageWriter(toServer),
  );

  const published = new Map<string, PublishDiagnosticsParams[]>();
  const waiting = new Map<
    string,
    ((params: PublishDiagnosticsParams) => void)[]
  >();

  const harness: TestServer = {
    client,
    initializeResult: { capabilities: {} },
    settings: options.settings,
    registrations: [],
    messages: [],
    logs: [],
    shown: [],
    settingsRequests: 0,
    open(uri, text, version = 1) {
      void client.sendNotification(DidOpenTextDocumentNotification.type, {
        textDocument: { uri, languageId: LANGUAGE_ID, version, text },
      });
    },
    diagnostics(uri) {
      const ready = published.get(uri)?.shift();
      if (ready) return Promise.resolve(ready);
      return new Promise((resolve) => {
        const list = waiting.get(uri) ?? [];
        list.push(resolve);
        waiting.set(uri, list);
      });
    },
    unread: (uri) => published.get(uri)?.length ?? 0,
    async stop() {
      await client.sendRequest(ShutdownRequest.type);
      // No exit notification: the server would end this process.
      client.dispose();
      server.dispose();
      toServer.destroy();
      toClient.destroy();
    },
  };

  client.onNotification(PublishDiagnosticsNotification.type, (params) => {
    const resolve = waiting.get(params.uri)?.shift();
    if (resolve) return resolve(params);
    const list = published.get(params.uri) ?? [];
    list.push(params);
    published.set(params.uri, list);
  });
  client.onNotification(ShowMessageNotification.type, ({ message }) => {
    harness.messages.push(message);
  });
  client.onNotification(LogMessageNotification.type, ({ message }) => {
    harness.logs.push(message);
  });
  client.onRequest(ConfigurationRequest.type, async ({ items }) => {
    harness.settingsRequests++;
    await harness.settingsGate;
    return items.map(() => harness.settings ?? null);
  });
  client.onRequest(RegistrationRequest.type, ({ registrations }) => {
    harness.registrations.push(...registrations);
  });
  client.onRequest(ShowDocumentRequest.type, (params) => {
    harness.shown.push(params);
    return { success: true };
  });

  startServer(server, options);
  client.listen();

  harness.initializeResult = await client.sendRequest(InitializeRequest.type, {
    processId: null,
    rootUri: null,
    capabilities: options.capabilities ?? FULL_CAPABILITIES,
    workspaceFolders: (options.workspaceFolders ?? []).map((uri) => ({
      uri,
      name: uri.slice(uri.lastIndexOf("/") + 1),
    })),
    ...(options.initializationOptions === undefined
      ? {}
      : { initializationOptions: options.initializationOptions }),
  });
  await client.sendNotification(InitializedNotification.type, {});
  return harness;
}
