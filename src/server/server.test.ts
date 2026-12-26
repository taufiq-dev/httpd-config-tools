/**
 * The server as an editor sees it: requests and notifications over a
 * connection, answered by a server that runs in this process.
 */
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  CodeActionKind,
  CodeActionRequest,
  CompletionRequest,
  CompletionResolveRequest,
  DefinitionRequest,
  DidChangeConfigurationNotification,
  DidChangeTextDocumentNotification,
  DidChangeWatchedFilesNotification,
  DidCloseTextDocumentNotification,
  DidOpenTextDocumentNotification,
  DidSaveTextDocumentNotification,
  DocumentFormattingRequest,
  DocumentLinkRequest,
  DocumentRangeFormattingRequest,
  DocumentSymbolRequest,
  ExecuteCommandRequest,
  FileChangeType,
  FoldingRangeRequest,
  HoverRequest,
  ReferencesRequest,
  SelectionRangeRequest,
  TextDocumentSyncKind,
  type ClientCapabilities,
  type CodeAction,
  type CompletionItem,
  type Diagnostic,
  type DocumentSymbol,
  type Hover,
  type HoverParams,
  type MarkupContent,
  type Range,
  type SelectionRangeParams,
  type TextDocumentSyncOptions,
  type TextEdit,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_FILE_NAME } from "../core/config.ts";
import { fixApplicability } from "../core/diagnostic.ts";
import { lint, type LintOptions } from "../core/lint.ts";
import { NOT_APACHE_CONFIG } from "../core/rules/not-apache-config.ts";
import type { Rule, RuleContext } from "../core/rules/types.ts";
import { BOM_RULE } from "./bom.ts";
import {
  FIX_ALL_KIND,
  FIX_ALL_TITLE,
  SHOW_RULE_DOCS_COMMAND,
} from "./code-actions.ts";
import { SOURCE } from "./diagnostics.ts";
import {
  applyEdits,
  cursor,
  FULL_CAPABILITIES,
  startTestServer,
  type TestServer,
  type TestServerOptions,
} from "./test-support.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "server-test-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let folder = "";
let count = 0;
let server: TestServer | undefined;

beforeEach(() => {
  folder = join(root, `case-${count++}`);
  mkdirSync(join(folder, "conf"), { recursive: true });
});
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

/** Starts a server whose only workspace folder is the test's own folder. */
async function start(options: TestServerOptions = {}): Promise<TestServer> {
  server = await startTestServer({
    debounce: 0,
    workspaceFolders: [pathToFileURL(folder).href],
    ...options,
  });
  return server;
}

const uriOf = (...parts: string[]): string =>
  pathToFileURL(join(folder, ...parts)).href;

/** Replaces the whole text of an open document. */
function change(
  to: TestServer,
  uri: string,
  version: number,
  text: string,
): void {
  void to.client.sendNotification(DidChangeTextDocumentNotification.type, {
    textDocument: { uri, version },
    contentChanges: [{ text }],
  });
}

/**
 * Writes the settings file of the test's folder. It gets a time stamp of its
 * own, so a change is seen whatever the clock does; pass `stamp` to give two
 * versions the same one.
 */
function writeSettings(content: unknown, stamp = 1_000_000 + count++): string {
  const path = join(folder, CONFIG_FILE_NAME);
  writeFileSync(
    path,
    typeof content === "string" ? content : JSON.stringify(content, null, 2),
  );
  utimesSync(path, stamp, stamp);
  return path;
}

/** Waits until a condition holds. A condition that never holds ends in the test's own timeout. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await sleep(2);
}

/** A promise that stays pending until `open` is called. */
function openGate(): { promise: Promise<void>; open: () => void } {
  const resolvers: (() => void)[] = [];
  const promise = new Promise<void>((resolve) => {
    resolvers.push(resolve);
  });
  return { promise, open: () => resolvers.forEach((resolve) => resolve()) };
}

/** The value of a promise, or "nothing" when it does not come in time. */
const within = <T>(promise: Promise<T>, ms = 1000): Promise<T | "nothing"> =>
  Promise.race([promise, sleep(ms).then(() => "nothing" as const)]);

const LIMIT = "<Limit get>\n  Require all denied\n</Limit>\n";
/** One problem, whose rule calls its fix safe. */
const SAFE = "RewriteEngine yes\n";
const codes = (params: { diagnostics: { code?: unknown }[] }): unknown[] =>
  params.diagnostics.map((diagnostic) => diagnostic.code);

describe("start-up", () => {
  it("says what it can do", async () => {
    const { initializeResult } = await start();
    const { capabilities, serverInfo } = initializeResult;
    expect(serverInfo?.name).toBe("httpd-config-tools");
    const sync = capabilities.textDocumentSync as TextDocumentSyncOptions;
    expect(sync.openClose).toBe(true);
    expect(sync.change).toBe(TextDocumentSyncKind.Incremental);
    expect(sync.save).toBeTruthy();
    expect(capabilities).toMatchObject({
      hoverProvider: true,
      completionProvider: {
        resolveProvider: true,
        triggerCharacters: ["<", "/", "{"],
      },
      codeActionProvider: {
        codeActionKinds: [CodeActionKind.QuickFix, FIX_ALL_KIND],
      },
      executeCommandProvider: { commands: [SHOW_RULE_DOCS_COMMAND] },
      documentSymbolProvider: true,
      foldingRangeProvider: true,
      selectionRangeProvider: true,
      definitionProvider: true,
      referencesProvider: true,
      documentLinkProvider: {},
      documentFormattingProvider: true,
      documentRangeFormattingProvider: true,
    });
    // Problems are pushed. Offering to be asked as well would show them twice.
    expect(capabilities.diagnosticProvider).toBeUndefined();
  });

  it("asks to be told about settings changes and settings files", async () => {
    const started = await start();
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    await started.diagnostics(uri);
    expect(
      started.registrations.map((registration) => registration.method),
    ).toEqual([
      "workspace/didChangeConfiguration",
      "workspace/didChangeWatchedFiles",
    ]);
    expect(started.registrations[1]!.registerOptions).toEqual({
      watchers: [{ globPattern: `**/${CONFIG_FILE_NAME}` }],
    });
  });

  it("asks for nothing a client cannot do", async () => {
    const started = await start({ capabilities: {} });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect(codes(await started.diagnostics(uri))).toContain(
      "limit-method-spelling",
    );
    expect(started.registrations).toEqual([]);
    expect(started.settingsRequests).toBe(0);
  });
});

describe("diagnostics", () => {
  it("arrive when a file is opened, with rule id, link and source", async () => {
    const started = await start();
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    const published = await started.diagnostics(uri);
    expect(published.version).toBe(1);
    expect(codes(published)).toEqual([
      "limit-leaves-methods-open",
      "limit-method-spelling",
    ]);
    const finding = published.diagnostics[1]!;
    expect(finding.source).toBe(SOURCE);
    expect(finding.range).toEqual({
      start: { line: 0, character: 7 },
      end: { line: 0, character: 10 },
    });
    expect(finding.codeDescription?.href).toMatch(/^https:\/\//);
    expect(finding.message).toContain("Write GET");
  });

  it("are the checker's own, for the kind of file", async () => {
    const started = await start();
    const uri = uriOf("conf", "httpd.conf");
    const text = "Listen 80\nListen 80\n<Limit get>\n</Limit>\n";
    started.open(uri, text);
    const expected = lint(text, { fileKind: "server" }).diagnostics.map(
      (found) => found.rule,
    );
    expect(expected.length).toBeGreaterThan(0);
    expect(codes(await started.diagnostics(uri))).toEqual(expected);
  });

  it("follow the text as it changes", async () => {
    const started = await start();
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    await started.diagnostics(uri);

    // Only the changed characters are sent: "get" becomes "GET".
    void started.client.sendNotification(
      DidChangeTextDocumentNotification.type,
      {
        textDocument: { uri, version: 2 },
        contentChanges: [
          {
            range: {
              start: { line: 0, character: 7 },
              end: { line: 0, character: 10 },
            },
            text: "GET",
          },
        ],
      },
    );
    const after = await started.diagnostics(uri);
    expect(after.version).toBe(2);
    expect(codes(after)).toEqual(["limit-leaves-methods-open"]);
  });

  it("wait for a pause in the typing", async () => {
    const started = await start({ debounce: 40 });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect((await started.diagnostics(uri)).version).toBe(1);

    change(started, uri, 2, "<Limit ge>\n</Limit>\n");
    change(started, uri, 3, "<Limit g>\n</Limit>\n");
    change(started, uri, 4, "<Limit GET>\n</Limit>\n");
    expect((await started.diagnostics(uri)).version).toBe(4);
    await sleep(120);
    expect(started.unread(uri)).toBe(0);
  });

  it("are taken away when the file is closed", async () => {
    const started = await start();
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect((await started.diagnostics(uri)).diagnostics).not.toEqual([]);
    void started.client.sendNotification(
      DidCloseTextDocumentNotification.type,
      {
        textDocument: { uri },
      },
    );
    expect((await started.diagnostics(uri)).diagnostics).toEqual([]);
  });

  it("are not sent for a file that was closed while it was checked", async () => {
    const started = await start({ debounce: 30 });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    await started.diagnostics(uri);
    change(started, uri, 2, LIMIT.replace("get", "post"));
    void started.client.sendNotification(
      DidCloseTextDocumentNotification.type,
      {
        textDocument: { uri },
      },
    );
    expect((await started.diagnostics(uri)).diagnostics).toEqual([]);
    await sleep(100);
    expect(started.unread(uri)).toBe(0);
  });

  it("are not sent for a file that was closed while its settings were fetched", async () => {
    const started = await start();
    const uri = uriOf(".htaccess");
    const gate = openGate();
    started.settingsGate = gate.promise;
    started.open(uri, LIMIT);
    await until(() => started.settingsRequests === 1);
    void started.client.sendNotification(
      DidCloseTextDocumentNotification.type,
      { textDocument: { uri } },
    );
    // The close clears the list. The check that was under way must not fill it again.
    expect((await started.diagnostics(uri)).diagnostics).toEqual([]);
    gate.open();
    await sleep(60);
    expect(started.unread(uri)).toBe(0);
  });

  it("keep the server alive when the checker throws", async () => {
    let calls = 0;
    const started = await start({
      lint: (text: string, options: LintOptions) => {
        calls++;
        if (text.includes("boom")) throw new Error("the checker broke");
        return lint(text, options);
      },
    });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect((await started.diagnostics(uri)).diagnostics).toHaveLength(2);

    change(started, uri, 2, `# boom\n${LIMIT}`);
    const cleared = await started.diagnostics(uri);
    expect(cleared.diagnostics).toEqual([]);
    expect(started.logs.join("\n")).toContain("the checker broke");

    // The next change is checked as if nothing happened.
    change(started, uri, 3, LIMIT);
    expect((await started.diagnostics(uri)).diagnostics).toHaveLength(2);
    expect(calls).toBe(3);
    const hover = await started.client.sendRequest(HoverRequest.type, {
      textDocument: { uri },
      position: { line: 1, character: 4 },
    });
    expect(markdownOf(hover)).toContain("**Require**");
  });

  it("log a rule that failed once, and still show the other findings", async () => {
    const started = await start({
      lint: (text: string, options: LintOptions) => ({
        ...lint(text, options),
        failures: [{ rule: "some-rule", error: new Error("bad rule") }],
      }),
    });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect((await started.diagnostics(uri)).diagnostics).toHaveLength(2);
    change(started, uri, 2, `${LIMIT}\n`);
    await started.diagnostics(uri);
    const lines = started.logs.filter((line) => line.includes("some-rule"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("bad rule");
  });

  it("report a byte-order mark in the saved file", async () => {
    let marked = true;
    const started = await start({ hasBom: () => marked });
    const uri = uriOf("conf", "httpd.conf");
    started.open(uri, "Listen 80\n");
    const first = await started.diagnostics(uri);
    expect(codes(first)).toEqual([BOM_RULE]);
    expect(first.diagnostics[0]!.range.start).toEqual({
      line: 0,
      character: 0,
    });

    // Saved again without the mark.
    marked = false;
    void started.client.sendNotification(DidSaveTextDocumentNotification.type, {
      textDocument: { uri },
    });
    expect(codes(await started.diagnostics(uri))).toEqual([]);
  });

  it("report the mark once when the text still has it", async () => {
    const started = await start({ hasBom: () => true });
    const uri = uriOf("conf", "httpd.conf");
    started.open(uri, "\uFEFFListen 80\n");
    expect(codes(await started.diagnostics(uri))).toEqual([BOM_RULE]);
  });

  it("leave the byte-order mark alone when its rule is off", async () => {
    const started = await start({
      hasBom: () => true,
      settings: { rules: { [BOM_RULE]: "off" } },
    });
    const uri = uriOf("conf", "httpd.conf");
    started.open(uri, "Listen 80\n");
    expect(codes(await started.diagnostics(uri))).toEqual([]);
  });
});

describe("settings", () => {
  it("switch a rule off, and on again when the settings change", async () => {
    const started = await start({
      settings: { rules: { "limit-method-spelling": "off" } },
    });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect(codes(await started.diagnostics(uri))).toEqual([
      "limit-leaves-methods-open",
    ]);

    started.settings = { rules: { "limit-leaves-methods-open": "off" } };
    void started.client.sendNotification(
      DidChangeConfigurationNotification.type,
      { settings: null },
    );
    expect(codes(await started.diagnostics(uri))).toEqual([
      "limit-method-spelling",
    ]);
  });

  it("are asked for once per file, until they change", async () => {
    const started = await start();
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    await started.diagnostics(uri);
    change(started, uri, 2, `${LIMIT}\n`);
    await started.diagnostics(uri);
    await started.client.sendRequest(HoverRequest.type, {
      textDocument: { uri },
      position: { line: 0, character: 2 },
    });
    expect(started.settingsRequests).toBe(1);

    void started.client.sendNotification(
      DidChangeConfigurationNotification.type,
      { settings: null },
    );
    await started.diagnostics(uri);
    expect(started.settingsRequests).toBe(2);
  });

  it("switch the checking off with lint.enable", async () => {
    const started = await start({ settings: { lint: { enable: false } } });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect((await started.diagnostics(uri)).diagnostics).toEqual([]);
  });

  it("check only on open and on save with lint.run onSave", async () => {
    const started = await start({ settings: { lint: { run: "onSave" } } });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect((await started.diagnostics(uri)).diagnostics).toHaveLength(2);

    change(started, uri, 2, LIMIT.replace("get", "GET"));
    await sleep(80);
    expect(started.unread(uri)).toBe(0);

    void started.client.sendNotification(DidSaveTextDocumentNotification.type, {
      textDocument: { uri },
    });
    const saved = await started.diagnostics(uri);
    expect(saved.version).toBe(2);
    expect(saved.diagnostics).toHaveLength(1);
  });

  it("do not lose the check of an open when an edit follows at once", async () => {
    const started = await start({
      debounce: 20,
      settings: { lint: { run: "onSave" } },
    });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    change(started, uri, 2, LIMIT.replace("get", "GET"));
    const published = await within(started.diagnostics(uri));
    expect(published).toMatchObject({ version: 2 });
    expect(published).not.toBe("nothing");
  });

  it("name the release of the server, which decides what may stand where", async () => {
    // Releases up to 2.4.70 take the list anywhere; 2.4.71 does not.
    const text = '<Directory "/srv/www">\n\n</Directory>\n';
    const offered = async (settings: unknown): Promise<boolean> => {
      const started = await start({ settings });
      const uri = uriOf("conf", "httpd.conf");
      started.open(uri, text);
      const items = await started.client.sendRequest(CompletionRequest.type, {
        textDocument: { uri },
        position: { line: 1, character: 0 },
      });
      await started.stop();
      server = undefined;
      const list = Array.isArray(items) ? items : (items?.items ?? []);
      expect(list.map((item) => item.label)).toContain("Require");
      return list.some((item) => item.label === "RemoteIPTrustedProxyList");
    };
    expect(await offered({})).toBe(true);
    expect(await offered({ serverVersion: "2.4.62" })).toBe(true);
    expect(await offered({ serverVersion: "2.4.72" })).toBe(false);
  });

  it("take on and off for templates, and the old true and false", async () => {
    // Read as a template, the tag stands for a value nobody knows yet.
    // Read as plain text, it is a word that is neither On nor Off.
    const text = "RewriteEngine {{state}}\n";
    const found = async (templates: unknown): Promise<unknown[]> => {
      const started = await start({ settings: { templates } });
      const uri = uriOf("conf", "httpd.conf");
      started.open(uri, text);
      const result = codes(await started.diagnostics(uri));
      await started.stop();
      server = undefined;
      return result;
    };
    const asTemplate = lint(text, { templates: true, fileKind: "server" });
    const asText = lint(text, { templates: false, fileKind: "server" });
    const rulesOf = (result: typeof asText) =>
      result.diagnostics.map((diagnostic) => diagnostic.rule);
    expect(rulesOf(asText)).not.toEqual(rulesOf(asTemplate));
    for (const on of ["on", true]) {
      expect(await found(on)).toEqual(rulesOf(asTemplate));
    }
    for (const off of ["off", false]) {
      expect(await found(off)).toEqual(rulesOf(asText));
    }
  });

  it("log a wrong value and go on with the rest", async () => {
    const started = await start({
      settings: {
        templates: "sometimes",
        rules: { "limit-method-spelling": "off" },
      },
    });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect(codes(await started.diagnostics(uri))).toEqual([
      "limit-leaves-methods-open",
    ]);
    expect(started.logs.join("\n")).toContain(
      '"httpdConfig.templates" must be "auto", "on" or "off".',
    );
  });

  it("come with the notification from a client that cannot be asked", async () => {
    const capabilities: ClientCapabilities = {
      ...FULL_CAPABILITIES,
      workspace: { ...FULL_CAPABILITIES.workspace, configuration: false },
    };
    const started = await start({ capabilities });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect((await started.diagnostics(uri)).diagnostics).toHaveLength(2);

    void started.client.sendNotification(
      DidChangeConfigurationNotification.type,
      {
        settings: {
          httpdConfig: { rules: { "limit-method-spelling": "off" } },
        },
      },
    );
    expect(codes(await started.diagnostics(uri))).toEqual([
      "limit-leaves-methods-open",
    ]);
    expect(started.settingsRequests).toBe(0);
  });

  it("can be given at start-up", async () => {
    const started = await start({
      capabilities: {},
      initializationOptions: {
        httpdConfig: { rules: { "limit-method-spelling": "off" } },
      },
    });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect(codes(await started.diagnostics(uri))).toEqual([
      "limit-leaves-methods-open",
    ]);
  });
});

describe("the settings file", () => {
  it("applies to the files below it", async () => {
    writeSettings({ rules: { "limit-method-spelling": "off" } });
    const started = await start();
    const uri = uriOf("conf", ".htaccess");
    started.open(uri, LIMIT);
    expect(codes(await started.diagnostics(uri))).toEqual([
      "limit-leaves-methods-open",
    ]);
  });

  it("gives way to a setting made in the editor, rule by rule", async () => {
    writeSettings({
      rules: {
        "limit-method-spelling": "off",
        "limit-leaves-methods-open": "off",
      },
    });
    const started = await start({
      settings: { rules: { "limit-method-spelling": "error" } },
    });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    const published = await started.diagnostics(uri);
    expect(codes(published)).toEqual(["limit-method-spelling"]);
    expect(published.diagnostics[0]!.severity).toBe(1);
  });

  it("can ask for the comments that silence nothing, and so can the editor", async () => {
    const text =
      "# httpd-lint: disable-next-line listen-overlap\nRewriteEngine On\n";
    const uri = uriOf(".htaccess");
    writeSettings({ reportUnusedDisable: true });
    const byFile = await start();
    byFile.open(uri, text);
    expect(codes(await byFile.diagnostics(uri))).toEqual([
      "unused-disable-comment",
    ]);

    const byEditor = await start({
      settings: { lint: { reportUnusedDisable: false } },
    });
    byEditor.open(uri, text);
    expect(codes(await byEditor.diagnostics(uri))).toEqual([]);
  });

  it("is read again when the editor reports a change, without a restart", async () => {
    const path = writeSettings({ rules: { "limit-method-spelling": "off" } });
    const started = await start();
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect(codes(await started.diagnostics(uri))).toEqual([
      "limit-leaves-methods-open",
    ]);

    writeSettings({ rules: { "limit-leaves-methods-open": "off" } });
    void started.client.sendNotification(
      DidChangeWatchedFilesNotification.type,
      {
        changes: [
          { uri: pathToFileURL(path).href, type: FileChangeType.Changed },
        ],
      },
    );
    expect(codes(await started.diagnostics(uri))).toEqual([
      "limit-method-spelling",
    ]);
  });

  it("is read again on a reported change even when it looks the same from outside", async () => {
    // Same size and same time stamp: only reading the file shows the change.
    const before = '{"rules":{"limit-method-spelling":"hint"}}';
    const after = '{"rules":{"limit-method-spelling":"off" }}';
    expect(after).toHaveLength(before.length);
    const path = writeSettings(before, 2_000_000);
    const started = await start();
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect(codes(await started.diagnostics(uri))).toHaveLength(2);

    writeSettings(after, 2_000_000);
    void started.client.sendNotification(
      DidChangeWatchedFilesNotification.type,
      {
        changes: [
          { uri: pathToFileURL(path).href, type: FileChangeType.Changed },
        ],
      },
    );
    expect(codes(await started.diagnostics(uri))).toEqual([
      "limit-leaves-methods-open",
    ]);
  });

  it("is read again at the next check in an editor that does not watch files", async () => {
    writeSettings({ rules: { "limit-method-spelling": "off" } });
    const started = await start({ capabilities: {} });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect(codes(await started.diagnostics(uri))).toEqual([
      "limit-leaves-methods-open",
    ]);
    writeSettings({});
    change(started, uri, 2, `${LIMIT}\n`);
    expect(codes(await started.diagnostics(uri))).toHaveLength(2);
  });

  it("shows its problems on the settings file, and takes them away when it is fixed", async () => {
    const path = writeSettings({
      templates: "maybe",
      rules: { "limit-method-spelling": "off" },
    });
    const settingsUri = pathToFileURL(path).href;
    const started = await start();
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);

    const problems = await started.diagnostics(settingsUri);
    expect(problems.diagnostics).toHaveLength(1);
    expect(problems.diagnostics[0]).toMatchObject({
      message: '"templates" must be true, false or "auto".',
      source: SOURCE,
      range: { start: { line: 1, character: 2 } },
    });
    // The rest of the file still counts.
    expect(codes(await started.diagnostics(uri))).toEqual([
      "limit-leaves-methods-open",
    ]);

    writeSettings({ rules: { "limit-method-spelling": "off" } });
    void started.client.sendNotification(
      DidChangeWatchedFilesNotification.type,
      { changes: [{ uri: settingsUri, type: FileChangeType.Changed }] },
    );
    expect((await started.diagnostics(settingsUri)).diagnostics).toEqual([]);
  });

  it("counts with a byte-order mark in front, and points at the place an editor shows", async () => {
    // An editor does not count the mark as a character of the first line.
    const path = writeSettings(
      '\uFEFF{"colour": 1, "rules": { "limit-method-spelling": "off" } }',
    );
    const started = await start();
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    const problems = await started.diagnostics(pathToFileURL(path).href);
    expect(problems.diagnostics).toHaveLength(1);
    expect(problems.diagnostics[0]).toMatchObject({
      message: 'Unknown setting "colour".',
      range: {
        start: { line: 0, character: 1 },
        end: { line: 0, character: 9 },
      },
    });
    expect(codes(await started.diagnostics(uri))).toEqual([
      "limit-leaves-methods-open",
    ]);
  });

  it("does not stop the checking when it is not JSON at all", async () => {
    const path = writeSettings("{ not json");
    const started = await start();
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect((await started.diagnostics(uri)).diagnostics).toHaveLength(2);
    const problems = await started.diagnostics(pathToFileURL(path).href);
    expect(problems.diagnostics[0]!.message).toContain("Not valid JSON");
  });

  it("no longer counts after it is deleted", async () => {
    const path = writeSettings({
      templates: "maybe",
      rules: { "limit-method-spelling": "off" },
    });
    const settingsUri = pathToFileURL(path).href;
    const started = await start();
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    expect((await started.diagnostics(settingsUri)).diagnostics).toHaveLength(
      1,
    );
    await started.diagnostics(uri);

    rmSync(path);
    void started.client.sendNotification(
      DidChangeWatchedFilesNotification.type,
      { changes: [{ uri: settingsUri, type: FileChangeType.Deleted }] },
    );
    expect((await started.diagnostics(settingsUri)).diagnostics).toEqual([]);
    expect(codes(await started.diagnostics(uri))).toHaveLength(2);
  });
});

describe("formatting", () => {
  const MESSY =
    "<VirtualHost *:80>\nServerName www.example.com\n<Directory /srv/www>\nRequire all granted\n</Directory>\n</VirtualHost>\n";
  const options = { tabSize: 2, insertSpaces: true };

  it("returns small edits, indented as the editor asks", async () => {
    const started = await start();
    const uri = uriOf("conf", "httpd.conf");
    started.open(uri, MESSY);
    const edits = await started.client.sendRequest(
      DocumentFormattingRequest.type,
      { textDocument: { uri }, options },
    );
    expect(edits).toHaveLength(4);
    expect(applyEdits(MESSY, edits ?? [])).toBe(
      "<VirtualHost *:80>\n  ServerName www.example.com\n  <Directory /srv/www>\n    Require all granted\n  </Directory>\n</VirtualHost>\n",
    );
    const tabs = await started.client.sendRequest(
      DocumentFormattingRequest.type,
      {
        textDocument: { uri },
        options: { tabSize: 4, insertSpaces: false },
      },
    );
    expect(applyEdits(MESSY, tabs ?? [])).toContain(
      "\n\t\tRequire all granted\n",
    );
    expect(started.messages).toEqual([]);
  });

  it("formats a selection", async () => {
    const started = await start();
    const uri = uriOf("conf", "httpd.conf");
    started.open(uri, MESSY);
    const edits = await started.client.sendRequest(
      DocumentRangeFormattingRequest.type,
      {
        textDocument: { uri },
        options,
        range: {
          start: { line: 1, character: 0 },
          end: { line: 2, character: 0 },
        },
      },
    );
    expect(applyEdits(MESSY, edits ?? [])).toBe(
      MESSY.replace("\nServerName", "\n  ServerName"),
    );
  });

  it("changes nothing and says why, once, when the formatter refuses", async () => {
    const started = await start();
    const uri = uriOf("conf", "httpd.conf");
    const open = "<VirtualHost *:80>\nServerName www.example.com\n";
    started.open(uri, open);
    const ask = () =>
      started.client.sendRequest(DocumentFormattingRequest.type, {
        textDocument: { uri },
        options,
      });
    expect(await ask()).toEqual([]);
    expect(await ask()).toEqual([]);
    // A request after the two, so their messages have arrived.
    await started.client.sendRequest(HoverRequest.type, {
      textDocument: { uri },
      position: { line: 0, character: 0 },
    });
    expect(started.messages).toHaveLength(1);
    expect(started.messages[0]).toContain("httpd.conf was not formatted.");
    expect(started.messages[0]).toContain("<VirtualHost> was not closed");

    // Formatted once, then broken again: the reason is news again.
    change(started, uri, 2, `${open}</VirtualHost>\n`);
    expect(await ask()).toHaveLength(1);
    change(started, uri, 3, open);
    expect(await ask()).toEqual([]);
    await started.client.sendRequest(HoverRequest.type, {
      textDocument: { uri },
      position: { line: 0, character: 0 },
    });
    expect(started.messages).toHaveLength(2);
  });

  it("does nothing when format.enable is off", async () => {
    const started = await start({ settings: { format: { enable: false } } });
    const uri = uriOf("conf", "httpd.conf");
    started.open(uri, MESSY);
    expect(
      await started.client.sendRequest(DocumentFormattingRequest.type, {
        textDocument: { uri },
        options,
      }),
    ).toEqual([]);
  });

  it("keeps the server alive when the formatter throws", async () => {
    const started = await start({
      format: () => {
        throw new Error("the formatter broke");
      },
    });
    const uri = uriOf("conf", "httpd.conf");
    started.open(uri, MESSY);
    expect(
      await started.client.sendRequest(DocumentFormattingRequest.type, {
        textDocument: { uri },
        options,
      }),
    ).toEqual([]);
    expect(started.logs.join("\n")).toContain("the formatter broke");
    expect(
      await started.client.sendRequest(FoldingRangeRequest.type, {
        textDocument: { uri },
      }),
    ).toHaveLength(2);
  });
});

/** Opens a text with a cursor marker in it and gives what a request needs. */
async function openAt(
  marked: string,
  name = "httpd.conf",
  options: TestServerOptions = {},
) {
  const { text, point } = cursor(marked);
  const started = await start(options);
  const uri = uriOf("conf", name);
  started.open(uri, text);
  return {
    started,
    text,
    at: { textDocument: { uri }, position: point },
    uri,
  };
}

/** The Markdown text of a hover, or an empty text when there is none. */
const markdownOf = (hover: Hover | null): string =>
  hover ? (hover.contents as MarkupContent).value : "";

describe("requests about the text", () => {
  it("hover", async () => {
    const { started, at } = await openAt("Document@@Root /srv/www\n");
    const hover = await started.client.sendRequest(HoverRequest.type, at);
    expect(hover?.contents).toMatchObject({ kind: "markdown" });
    expect(markdownOf(hover)).toContain("**DocumentRoot**");
    expect(markdownOf(hover)).toContain("mod/core.html#documentroot");
    expect(hover?.range).toEqual({
      start: { line: 0, character: 0 },
      end: { line: 0, character: 12 },
    });
    expect(
      await started.client.sendRequest(HoverRequest.type, {
        ...at,
        position: { line: 0, character: 15 },
      }),
    ).toBeNull();
  });

  it("completion, with the documentation on request", async () => {
    const { started, at, text } = await openAt("<Virt@@\n");
    const items = await started.client.sendRequest(CompletionRequest.type, at);
    const list = Array.isArray(items) ? items : (items?.items ?? []);
    const host = list.find((item) => item.label === "<VirtualHost>");
    expect(host).toBeDefined();
    expect(host!.documentation).toBeUndefined();
    const edit = host!.textEdit as { range: never; newText: string };
    expect(applyEdits(text, [edit])).toBe(
      "<VirtualHost ${1:addr[:port]}>\n\t$0\n</VirtualHost>\n",
    );
    const resolved = await started.client.sendRequest(
      CompletionResolveRequest.type,
      host!,
    );
    expect((resolved.documentation as MarkupContent).value).toContain(
      "**<VirtualHost>**",
    );
  });

  it("completion without snippets for a client that has none", async () => {
    const { started, at } = await openAt("<Virt@@\n", "httpd.conf", {
      capabilities: {},
    });
    const items = await started.client.sendRequest(CompletionRequest.type, at);
    const list = Array.isArray(items) ? items : (items?.items ?? []);
    const host = list.find((item) => item.label === "<VirtualHost>");
    expect(host).toBeDefined();
    expect(host).not.toHaveProperty("insertTextFormat");
    expect(host).toMatchObject({ textEdit: { newText: "<VirtualHost " } });
  });

  it("completion of rule ids from the list the server was given", async () => {
    const { started, at } = await openAt(
      "# httpd-lint: disable @@\n",
      "httpd.conf",
      {
        rules: [{ id: "only-rule", description: "The only rule." }],
      },
    );
    const items = await started.client.sendRequest(CompletionRequest.type, at);
    const list = Array.isArray(items) ? items : (items?.items ?? []);
    expect(list.map((item) => item.label)).toEqual(["only-rule"]);
  });

  it("code actions that fix, switch off and explain a finding", async () => {
    const started = await start();
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    const published = await started.diagnostics(uri);
    const finding = published.diagnostics.find(
      (diagnostic) => diagnostic.code === "limit-method-spelling",
    )!;

    const actions = (await started.client.sendRequest(CodeActionRequest.type, {
      textDocument: { uri },
      range: finding.range,
      context: { diagnostics: [finding] },
    })) as CodeAction[];
    expect(actions.map((action) => action.title)).toEqual([
      "Replace with GET",
      "Disable limit-method-spelling for this line",
      "Show documentation for limit-method-spelling",
    ]);
    expect(applyEdits(LIMIT, actions[0]!.edit!.changes![uri]!)).toBe(
      LIMIT.replace("get", "GET"),
    );
    expect(applyEdits(LIMIT, actions[1]!.edit!.changes![uri]!)).toBe(
      `# httpd-lint: disable-next-line limit-method-spelling\n${LIMIT}`,
    );

    // The same request from a client that sends problems back without data.
    const { data: _data, ...bare } = finding;
    const again = (await started.client.sendRequest(CodeActionRequest.type, {
      textDocument: { uri },
      range: finding.range,
      context: { diagnostics: [bare] },
    })) as CodeAction[];
    expect(again[0]!.title).toBe("Replace with GET");

    // Asked for another kind of action only.
    expect(
      await started.client.sendRequest(CodeActionRequest.type, {
        textDocument: { uri },
        range: finding.range,
        context: {
          diagnostics: [finding],
          only: [CodeActionKind.SourceOrganizeImports],
        },
      }),
    ).toEqual([]);

    const show = actions[2]!.command!;
    await started.client.sendRequest(ExecuteCommandRequest.type, {
      command: show.command,
      arguments: show.arguments,
    });
    expect(started.shown).toEqual([
      { uri: finding.codeDescription!.href, external: true },
    ]);
  });

  it("Fix all safe problems, for an editor that asks for it by its kind", async () => {
    const started = await start();
    const uri = uriOf(".htaccess");
    started.open(uri, SAFE);
    await started.diagnostics(uri);
    const ask = (only?: string[]): Promise<CodeAction[]> =>
      started.client.sendRequest(CodeActionRequest.type, {
        textDocument: { uri },
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 0 },
        },
        context: { diagnostics: [], ...(only ? { only } : {}) },
      }) as Promise<CodeAction[]>;

    // The test needs a finding whose rule calls its fix safe.
    const safe = lint(SAFE, { fileKind: "htaccess" }).diagnostics.filter(
      (found) => found.fixes?.some((fix) => fixApplicability(fix) === "safe"),
    );
    expect(safe.map((found) => found.rule)).toEqual(["invalid-keyword"]);

    for (const only of [["source"], ["source.fixAll"], [FIX_ALL_KIND]]) {
      const actions = await ask(only);
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({
        title: FIX_ALL_TITLE,
        kind: FIX_ALL_KIND,
      });
      expect(applyEdits(SAFE, actions[0]!.edit!.changes![uri]!)).toBe(
        SAFE.replace("yes", "On"),
      );
    }
    // It is not a quick fix, and not the fix-all of another tool.
    expect(await ask()).toEqual([]);
    expect(await ask([CodeActionKind.QuickFix])).toEqual([]);
    expect(await ask(["source.fixAll.other"])).toEqual([]);
    expect(await ask([CodeActionKind.SourceOrganizeImports])).toEqual([]);
  });

  it("Fix all safe problems is worked out for the text as it is now", async () => {
    // A save right after an edit asks before the edit is checked.
    const started = await start({ debounce: 60_000 });
    const uri = uriOf(".htaccess");
    started.open(uri, SAFE);
    expect((await started.diagnostics(uri)).version).toBe(1);
    const now = `# a comment\n${SAFE}`;
    change(started, uri, 2, now);
    const actions = (await started.client.sendRequest(CodeActionRequest.type, {
      textDocument: { uri },
      range: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: 0 },
      },
      context: { diagnostics: [], only: [CodeActionKind.SourceFixAll] },
    })) as CodeAction[];
    expect(actions).toHaveLength(1);
    expect(applyEdits(now, actions[0]!.edit!.changes![uri]!)).toBe(
      now.replace("yes", "On"),
    );
    // The check of the edit still waits for its pause.
    expect(started.unread(uri)).toBe(0);
  });

  it("Fix all safe problems is not offered while checking is switched off", async () => {
    const started = await start({ settings: { lint: { enable: false } } });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    await started.diagnostics(uri);
    expect(
      await started.client.sendRequest(CodeActionRequest.type, {
        textDocument: { uri },
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 0 },
        },
        context: { diagnostics: [], only: [CodeActionKind.SourceFixAll] },
      }),
    ).toEqual([]);
  });

  it("the documentation command opens web pages only", async () => {
    const started = await start();
    await started.client.sendRequest(ExecuteCommandRequest.type, {
      command: SHOW_RULE_DOCS_COMMAND,
      arguments: ["file:///srv/www/secret.txt"],
    });
    await started.client.sendRequest(ExecuteCommandRequest.type, {
      command: SHOW_RULE_DOCS_COMMAND,
      arguments: [42],
    });
    expect(started.shown).toEqual([]);
  });

  it("the documentation command gives the link as a message to a client that cannot open it", async () => {
    const started = await start({ capabilities: {} });
    await started.client.sendRequest(ExecuteCommandRequest.type, {
      command: SHOW_RULE_DOCS_COMMAND,
      arguments: ["https://example.com/rules#a-rule"],
    });
    await started.client.sendRequest(ExecuteCommandRequest.type, {
      command: SHOW_RULE_DOCS_COMMAND,
      arguments: [],
    });
    expect(started.shown).toEqual([]);
    expect(started.messages).toEqual(["https://example.com/rules#a-rule"]);
  });

  const HOST =
    "<VirtualHost *:80>\n  ServerName www.example.com\n  <Directory /srv/www>\n    Require all granted\n  </Directory>\n</VirtualHost>\n";

  it("document symbols", async () => {
    const { started, at } = await openAt(`@@${HOST}`);
    const symbols = (await started.client.sendRequest(
      DocumentSymbolRequest.type,
      { textDocument: at.textDocument },
    )) as DocumentSymbol[];
    expect(symbols).toHaveLength(1);
    expect(symbols[0]).toMatchObject({
      name: "VirtualHost *:80",
      detail: "www.example.com",
      children: [{ name: "Directory /srv/www" }],
    });
  });

  it("folding ranges", async () => {
    const { started, at } = await openAt(`@@${HOST}`);
    expect(
      await started.client.sendRequest(FoldingRangeRequest.type, {
        textDocument: at.textDocument,
      }),
    ).toEqual([
      { startLine: 0, endLine: 4 },
      { startLine: 2, endLine: 3 },
    ]);
  });

  it("selection ranges, one chain for each position", async () => {
    const { started, at } = await openAt(
      HOST.replace("all granted", "a@@ll granted"),
    );
    const ranges = await started.client.sendRequest(
      SelectionRangeRequest.type,
      {
        textDocument: at.textDocument,
        positions: [at.position, { line: 0, character: 3 }],
      },
    );
    expect(ranges).toHaveLength(2);
    expect(ranges![0]!.range).toEqual({
      start: { line: 3, character: 12 },
      end: { line: 3, character: 15 },
    });
    expect(ranges![0]!.parent?.range.start).toEqual({ line: 3, character: 4 });
    expect(ranges![1]!.range.end).toEqual({ line: 0, character: 12 });
  });

  it("definition and references of a Define name", async () => {
    const { started, at, uri } = await openAt(
      "Define ROOT /srv/www\nDocumentRoot ${RO@@OT}/html\n<Directory ${ROOT}>\n</Directory>\n",
    );
    expect(
      await started.client.sendRequest(DefinitionRequest.type, at),
    ).toEqual([
      {
        uri,
        range: {
          start: { line: 0, character: 7 },
          end: { line: 0, character: 11 },
        },
      },
    ]);
    const references = await started.client.sendRequest(
      ReferencesRequest.type,
      {
        ...at,
        context: { includeDeclaration: false },
      },
    );
    expect(references?.map((place) => place.range.start.line)).toEqual([1, 2]);
    const all = await started.client.sendRequest(ReferencesRequest.type, {
      ...at,
      context: { includeDeclaration: true },
    });
    expect(all).toHaveLength(3);
  });

  it("links on Include lines, for full paths to files that exist", async () => {
    const included = join(folder, "conf", "extra.conf");
    const { started, at } = await openAt(
      `@@Include ${included}\nInclude ${included}.missing\nInclude conf/extra.conf\n`,
      "httpd.conf",
      { isFile: (path) => path === included },
    );
    expect(
      await started.client.sendRequest(DocumentLinkRequest.type, {
        textDocument: at.textDocument,
      }),
    ).toEqual([
      {
        range: {
          start: { line: 0, character: 8 },
          end: { line: 0, character: 8 + included.length },
        },
        target: pathToFileURL(included).href,
      },
    ]);
  });

  it("never ask whether a path outside the workspace folders is a file", async () => {
    const asked: string[] = [];
    const inside = join(folder, "conf", "extra.conf");
    const { started, at } = await openAt(
      `@@Include /etc/hosts\nIncludeOptional ${join(folder, "..", "outside.conf")}\nInclude ${inside}\n`,
      "httpd.conf",
      {
        isFile: (path) => {
          asked.push(path);
          return true;
        },
      },
    );
    const links = await started.client.sendRequest(DocumentLinkRequest.type, {
      textDocument: at.textDocument,
    });
    expect(asked).toEqual([inside]);
    expect(links?.map((link) => link.target)).toEqual([
      pathToFileURL(inside).href,
    ]);
  });

  it("look for linked files on the disk only inside the workspace folders", async () => {
    // No stand-in here: the server looks at the real disk.
    const inside = join(folder, "conf", "linked.conf");
    writeFileSync(inside, "Listen 8080\n");
    // Beside the workspace folder, and it exists.
    const outside = join(root, `outside-${count}.conf`);
    writeFileSync(outside, "Listen 8081\n");
    const { started, at } = await openAt(
      `@@Include ${outside}\nInclude ${inside}\nInclude ${inside}.missing\n`,
    );
    const links = await started.client.sendRequest(DocumentLinkRequest.type, {
      textDocument: at.textDocument,
    });
    expect(links?.map((link) => link.target)).toEqual([
      pathToFileURL(inside).href,
    ]);
  });

  it("give no link in a server that has no workspace folder", async () => {
    const inside = join(folder, "conf", "alone.conf");
    writeFileSync(inside, "Listen 8080\n");
    const { started, at } = await openAt(
      `@@Include ${inside}\n`,
      "httpd.conf",
      {
        workspaceFolders: [],
      },
    );
    expect(
      await started.client.sendRequest(DocumentLinkRequest.type, {
        textDocument: at.textDocument,
      }),
    ).toEqual([]);
  });

  it("answer with nothing for a document that is not open", async () => {
    const started = await start();
    const textDocument = { uri: uriOf("conf", "never-opened.conf") };
    const position = { line: 0, character: 0 };
    expect(
      await started.client.sendRequest(HoverRequest.type, {
        textDocument,
        position,
      }),
    ).toBeNull();
    expect(
      await started.client.sendRequest(CompletionRequest.type, {
        textDocument,
        position,
      }),
    ).toEqual([]);
    expect(
      await started.client.sendRequest(DocumentFormattingRequest.type, {
        textDocument,
        options: { tabSize: 2, insertSpaces: true },
      }),
    ).toEqual([]);
    expect(
      await started.client.sendRequest(DocumentSymbolRequest.type, {
        textDocument,
      }),
    ).toEqual([]);
  });

  it("work for a document that has no file yet", async () => {
    const started = await start();
    const uri = "untitled:Untitled-1";
    started.open(uri, "Listen 80\nListen 80\n");
    expect(codes(await started.diagnostics(uri))).toEqual(
      lint("Listen 80\nListen 80\n").diagnostics.map((found) => found.rule),
    );
    const hover = await started.client.sendRequest(HoverRequest.type, {
      textDocument: { uri },
      position: { line: 0, character: 1 },
    });
    expect(markdownOf(hover)).toContain("**Listen**");
  });
});

/** The edits of completion items. */
const editsOf = (items: unknown): { range: Range; newText: string }[] =>
  (items as CompletionItem[]).map((item) => item.textEdit as TextEdit);

/** Something a client sends as a problem of the checker, with whatever range. */
const sentFinding = (range: unknown): unknown => ({
  range,
  message: "x",
  source: SOURCE,
  code: "unknown-directive",
});
const point = (line: unknown): unknown => ({ line, character: 0 });

/** A text as an editor that follows the protocol sees it. */
const asEditor = (text: string): TextDocument =>
  TextDocument.create("file:///srv/www/a.conf", "x", 1, text);

describe("what an editor may send", () => {
  it("a position past the end of the line counts as the end of the line", async () => {
    const started = await start();
    const uri = uriOf("conf", "httpd.conf");
    const text = "Listen 80\r\nKee\r\n";
    started.open(uri, text);
    await started.diagnostics(uri);
    const items = (await started.client.sendRequest(CompletionRequest.type, {
      textDocument: { uri },
      position: { line: 1, character: 50 },
    })) as CompletionItem[];
    const keepAlive = items.find((item) => item.label === "KeepAlive")!;
    expect((keepAlive.textEdit as TextEdit).range).toEqual({
      start: { line: 1, character: 0 },
      end: { line: 1, character: 3 },
    });
    for (const edit of editsOf(items)) {
      expect(edit.range.end).toEqual({ line: 1, character: 3 });
    }
  });

  it.each([
    { line: 1, character: -2 },
    { line: -1, character: 0 },
    { line: 99, character: 0 },
    { line: 1.5, character: 2.5 },
    { line: 1, character: 1e308 },
  ])(
    "a position that does not exist gets edits inside the text: %j",
    async (position) => {
      const started = await start();
      const uri = uriOf("conf", "httpd.conf");
      const text = "Listen 80\nKee\n";
      started.open(uri, text);
      await started.diagnostics(uri);
      const items = await started.client.sendRequest(CompletionRequest.type, {
        textDocument: { uri },
        position,
      });
      const lengths = [9, 3, 0];
      expect(editsOf(items).length).toBeGreaterThan(0);
      for (const { range } of editsOf(items)) {
        for (const end of [range.start, range.end]) {
          expect(Number.isInteger(end.line) && end.line >= 0).toBe(true);
          expect(Number.isInteger(end.character) && end.character >= 0).toBe(
            true,
          );
          expect(end.character).toBeLessThanOrEqual(lengths[end.line]!);
        }
      }
      expect(started.logs).toEqual([]);
    },
  );

  it("a position inside a character of two code units moves in front of it", async () => {
    const started = await start();
    const uri = uriOf("conf", "httpd.conf");
    started.open(uri, "Define ROOT /srv\nDocumentRoot ${\u{1F600}\n");
    await started.diagnostics(uri);
    const items = await started.client.sendRequest(CompletionRequest.type, {
      textDocument: { uri },
      position: { line: 1, character: 16 },
    });
    expect(editsOf(items).map((edit) => edit.range)).toEqual([
      {
        start: { line: 1, character: 15 },
        end: { line: 1, character: 15 },
      },
    ]);
  });

  it("something that is no position is answered with nothing, and without a fault", async () => {
    const started = await start();
    const uri = uriOf("conf", "httpd.conf");
    started.open(uri, "Define ROOT /srv\nListen 80\n");
    await started.diagnostics(uri);
    const textDocument = { uri };
    for (const position of [null, "x", {}, { line: "0", character: "1" }]) {
      const params = { textDocument, position } as unknown as HoverParams;
      expect(
        await started.client.sendRequest(HoverRequest.type, params),
      ).toBeNull();
      expect(
        await started.client.sendRequest(CompletionRequest.type, params),
      ).toEqual([]);
      expect(
        await started.client.sendRequest(DefinitionRequest.type, params),
      ).toEqual([]);
      expect(
        await started.client.sendRequest(SelectionRangeRequest.type, {
          textDocument,
          positions: [position],
        } as unknown as SelectionRangeParams),
      ).toEqual([]);
    }
    expect(started.logs).toEqual([]);
  });

  it("a document that is opened without its text is checked as an empty one", async () => {
    const started = await start();
    const uri = uriOf("conf", "httpd.conf");
    void started.client.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: { uri },
    } as never);
    expect(await within(started.diagnostics(uri))).toMatchObject({
      uri,
      diagnostics: [],
    });
    // The server is still there.
    const other = uriOf("conf", "other.conf");
    started.open(other, "FooBar x\n");
    expect(codes(await started.diagnostics(other))).toEqual([
      "unknown-directive",
    ]);
  });

  it("a request that names no document is answered with nothing, not with an error", async () => {
    const started = await start();
    const nothing = {} as never;
    expect(
      await started.client.sendRequest(HoverRequest.type, nothing),
    ).toBeNull();
    for (const type of [
      CompletionRequest.type,
      CodeActionRequest.type,
      DocumentSymbolRequest.type,
      FoldingRangeRequest.type,
      SelectionRangeRequest.type,
      DefinitionRequest.type,
      ReferencesRequest.type,
      DocumentLinkRequest.type,
      DocumentFormattingRequest.type,
      DocumentRangeFormattingRequest.type,
    ]) {
      expect(
        await started.client.sendRequest(
          type as typeof HoverRequest.type,
          nothing,
        ),
      ).toEqual([]);
    }
    expect(started.logs).toEqual([]);
  });

  it("references without the part that says whether the definition counts", async () => {
    const started = await start();
    const uri = uriOf("conf", "httpd.conf");
    started.open(uri, "Define ROOT /srv\nDocumentRoot ${ROOT}\n");
    await started.diagnostics(uri);
    const found = await started.client.sendRequest(ReferencesRequest.type, {
      textDocument: { uri },
      position: { line: 0, character: 8 },
    } as never);
    expect(found).toHaveLength(1);
    expect(started.logs).toEqual([]);
  });

  it("formatting without indentation changes nothing, and is no fault", async () => {
    const started = await start();
    const uri = uriOf("conf", "httpd.conf");
    started.open(uri, "<IfDefine X>\nListen 80\n</IfDefine>\n");
    await started.diagnostics(uri);
    expect(
      await started.client.sendRequest(DocumentFormattingRequest.type, {
        textDocument: { uri },
      } as never),
    ).toEqual([]);
    expect(
      await started.client.sendRequest(DocumentRangeFormattingRequest.type, {
        textDocument: { uri },
        options: { tabSize: 2, insertSpaces: true },
      } as never),
    ).toEqual([]);
    expect(started.logs).toEqual([]);
  });

  it("problems that are no problems get no quick fix", async () => {
    const started = await start();
    const uri = uriOf("conf", "httpd.conf");
    started.open(uri, "FooBar x\nFooBar y\n");
    const published = await started.diagnostics(uri);
    const ask = (diagnostics: unknown[]): Promise<unknown> =>
      started.client.sendRequest(CodeActionRequest.type, {
        textDocument: { uri },
        range: { start: point(0), end: point(0) },
        context: { diagnostics },
      } as never);
    expect(
      await ask([
        null,
        5,
        {},
        sentFinding(undefined),
        sentFinding({}),
        sentFinding({ start: point("1"), end: point("1") }),
        sentFinding({ start: point(null), end: point(null) }),
        sentFinding({ start: point(1.5), end: point(1.5) }),
      ]),
    ).toEqual([]);

    // A problem of the server whose place does not quite exist is still
    // found, and its edit is on a line that does: line 1.9 is line 1.
    const second = published.diagnostics[1]!;
    expect(second.range.start).toEqual({ line: 1, character: 0 });
    const actions = (await ask([
      {
        ...second,
        range: {
          start: { line: 1.9, character: 0 },
          end: { line: 1, character: second.range.end.character + 0.5 },
        },
      },
    ])) as CodeAction[];
    expect(
      actions.flatMap((action) => action.edit?.changes?.[uri] ?? []),
    ).toEqual([
      {
        range: {
          start: { line: 1, character: 0 },
          end: { line: 1, character: 0 },
        },
        newText: "# httpd-lint: disable-next-line unknown-directive\n",
      },
    ]);
    expect(started.logs).toEqual([]);
  });

  it("no quick fix is offered for findings of a text that has changed since", async () => {
    const gate = openGate();
    const started = await start({ debounce: 0 });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    const published = await started.diagnostics(uri);
    const finding = published.diagnostics.find(
      (diagnostic) => diagnostic.code === "limit-method-spelling",
    )!;
    const ask = (): Promise<unknown> =>
      started.client.sendRequest(CodeActionRequest.type, {
        textDocument: { uri },
        range: finding.range,
        context: { diagnostics: [finding] },
      });
    expect(await ask()).not.toEqual([]);

    // A line goes in above, and the editor asks before the new check is done.
    started.settingsGate = gate.promise;
    void started.client.sendNotification(
      DidChangeConfigurationNotification.type,
      { settings: null },
    );
    change(started, uri, 2, `# a comment\n${LIMIT}`);
    const stale = ask();
    gate.open();
    expect(await stale).toEqual([]);

    // Once the file is checked again, its findings have their fixes.
    let fresh = await started.diagnostics(uri);
    while (fresh.version !== 2) fresh = await started.diagnostics(uri);
    const moved = fresh.diagnostics.find(
      (diagnostic) => diagnostic.code === "limit-method-spelling",
    )!;
    const actions = (await started.client.sendRequest(CodeActionRequest.type, {
      textDocument: { uri },
      range: moved.range,
      context: { diagnostics: [moved] },
    })) as CodeAction[];
    expect(
      applyEdits(`# a comment\n${LIMIT}`, actions[0]!.edit!.changes![uri]!),
    ).toBe(`# a comment\n${LIMIT.replace("get", "GET")}`);
  });
});

describe("a text with a carriage return that ends no line for httpd", () => {
  // An editor that follows the protocol shows five lines here; httpd and the
  // parser read the first two as one.
  const TEXT =
    "Listen 80\rListen 81\n<Directory /srv/www>\nFooBar x\n</Directory>\n";
  const textAt = (range: Range): string => asEditor(TEXT).getText(range);

  async function opened(): Promise<{
    started: TestServer;
    uri: string;
    finding: Diagnostic;
  }> {
    const started = await start();
    const uri = uriOf("conf", "httpd.conf");
    started.open(uri, TEXT);
    const { diagnostics } = await started.diagnostics(uri);
    const finding = diagnostics.find(
      (diagnostic) => diagnostic.code === "unknown-directive",
    )!;
    return { started, uri, finding };
  }

  it("has its problems on the editor's lines", async () => {
    const { finding } = await opened();
    expect(finding.range.start.line).toBe(3);
    expect(textAt(finding.range)).toBe("FooBar");
  });

  it("gets its quick fixes on the editor's lines", async () => {
    const { started, uri, finding } = await opened();
    const actions = (await started.client.sendRequest(CodeActionRequest.type, {
      textDocument: { uri },
      range: finding.range,
      context: { diagnostics: [finding] },
    })) as CodeAction[];
    const disable = actions.find((action) =>
      action.title.startsWith("Disable"),
    )!;
    expect(disable.diagnostics).toEqual([finding]);
    expect(
      TextDocument.applyEdits(asEditor(TEXT), disable.edit!.changes![uri]!),
    ).toBe(
      TEXT.replace(
        "FooBar",
        "# httpd-lint: disable-next-line unknown-directive\nFooBar",
      ),
    );
  });

  it("is formatted with edits on the editor's lines", async () => {
    const { started, uri } = await opened();
    const edits = await started.client.sendRequest(
      DocumentFormattingRequest.type,
      { textDocument: { uri }, options: { tabSize: 4, insertSpaces: true } },
    );
    expect(TextDocument.applyEdits(asEditor(TEXT), edits!)).toBe(
      TEXT.replace("FooBar", "    FooBar"),
    );
  });

  it("gets hover, completion, outline and folding on the editor's lines", async () => {
    const { started, uri } = await opened();
    const textDocument = { uri };
    const hover = await started.client.sendRequest(HoverRequest.type, {
      textDocument,
      position: { line: 2, character: 3 },
    });
    expect(markdownOf(hover)).toContain("Directory");
    expect(textAt(hover!.range!)).toContain("Directory");
    expect(hover!.range!.start.line).toBe(2);

    const items = (await started.client.sendRequest(CompletionRequest.type, {
      textDocument,
      position: { line: 3, character: 3 },
    })) as CompletionItem[];
    expect(textAt((items[0]!.textEdit as TextEdit).range)).toBe("FooBar");

    const symbols = (await started.client.sendRequest(
      DocumentSymbolRequest.type,
      { textDocument },
    )) as DocumentSymbol[];
    expect(symbols.map((symbol) => textAt(symbol.selectionRange))).toEqual([
      "Directory",
    ]);
    expect(
      await started.client.sendRequest(FoldingRangeRequest.type, {
        textDocument,
      }),
    ).toEqual([{ startLine: 2, endLine: 3 }]);
  });
});

describe("shutdown", () => {
  it("answers the shutdown request and checks nothing after it", async () => {
    const started = await start({ debounce: 30 });
    const uri = uriOf(".htaccess");
    started.open(uri, LIMIT);
    await started.diagnostics(uri);
    change(started, uri, 2, LIMIT.replace("get", "post"));
    await started.stop();
    server = undefined;
    await sleep(80);
    expect(started.unread(uri)).toBe(0);
  });
});

/** A rule that reports nothing and lets the test see that it ran. */
const watcher = (
  index: number,
  ran: (index: number, context: RuleContext) => void,
): Rule => ({
  meta: {
    id: `watcher-${index}`,
    severity: "warning",
    description: "A rule of the test.",
  },
  check(context) {
    ran(index, context);
  },
});

/** Eighty such rules: a check that takes many steps. */
const watchers = (ran: (index: number, context: RuleContext) => void): Rule[] =>
  Array.from({ length: 80 }, (_, index) => watcher(index, ran));

describe("a check in steps", () => {
  it("answers a request that comes in while the check is under way", async () => {
    const uri = uriOf("conf", "httpd.conf");
    const order: string[] = [];
    let hover: Promise<Hover | null> | undefined;
    const started = await start({
      step: 0,
      // The first rule asks, as an editor does while the user moves the mouse.
      ruleList: watchers((index) => {
        order.push(`rule ${index}`);
        if (index !== 0) return;
        hover = started.client
          .sendRequest(HoverRequest.type, {
            textDocument: { uri },
            position: { line: 0, character: 2 },
          })
          .then((answer) => {
            order.push("hover");
            return answer;
          });
      }),
    });
    started.open(uri, "Listen 80\n");
    await started.diagnostics(uri);
    expect(markdownOf((await hover) ?? null)).toContain("**Listen**");
    expect(order).toHaveLength(81);
    // The answer came back long before the last rule had run.
    expect(order.indexOf("hover")).toBeLessThan(40);
    expect(order.at(-1)).toBe("rule 79");
  });

  it("ends the check of a text that has changed since, and checks the new text", async () => {
    const uri = uriOf("conf", "httpd.conf");
    const ran = { old: 0, new: 0 };
    const started = await start({
      step: 0,
      ruleList: watchers((index, { document }) => {
        if (document.text.includes("81")) ran.new++;
        else ran.old++;
        // The user types while the first text is checked.
        if (index === 0 && ran.old === 1) {
          change(started, uri, 2, "Listen 81\n");
        }
      }),
    });
    started.open(uri, "Listen 80\n");
    // Nothing is sent for the first text: its check was dropped half-way.
    expect((await started.diagnostics(uri)).version).toBe(2);
    expect(ran.old).toBeGreaterThan(0);
    expect(ran.old).toBeLessThan(40);
    expect(ran.new).toBe(80);
    await sleep(30);
    expect(started.unread(uri)).toBe(0);
  });

  it("checks a text once: a save sends its problems again without running a rule", async () => {
    const uri = uriOf("conf", "httpd.conf");
    let runs = 0;
    const documents = new Set<unknown>();
    const started = await start({
      ruleList: watchers((_index, { document }) => {
        runs++;
        documents.add(document);
      }),
    });
    started.open(uri, "Listen 80\n");
    await started.diagnostics(uri);
    expect(runs).toBe(80);

    await started.client.sendRequest(HoverRequest.type, {
      textDocument: { uri },
      position: { line: 0, character: 2 },
    });
    await started.client.sendRequest(DocumentSymbolRequest.type, {
      textDocument: { uri },
    });
    void started.client.sendNotification(DidSaveTextDocumentNotification.type, {
      textDocument: { uri },
    });
    expect((await started.diagnostics(uri)).version).toBe(1);
    expect(runs).toBe(80);
    // And the text was parsed once for all of the rules.
    expect(documents.size).toBe(1);

    change(started, uri, 2, "Listen 81\n");
    expect((await started.diagnostics(uri)).version).toBe(2);
    expect(runs).toBe(160);
  });

  it("checks again with the same text when a setting of the checker changes", async () => {
    const uri = uriOf("conf", "httpd.conf");
    let runs = 0;
    const started = await start({
      ruleList: watchers(() => {
        runs++;
      }),
    });
    started.open(uri, "Listen 80\n");
    await started.diagnostics(uri);
    started.settings = { knownDefines: ["SSL"] };
    void started.client.sendNotification(
      DidChangeConfigurationNotification.type,
      { settings: null },
    );
    await started.diagnostics(uri);
    expect(runs).toBe(160);
    // A change that the checker does not read costs no new check.
    started.settings = { knownDefines: ["SSL"], format: { enable: false } };
    void started.client.sendNotification(
      DidChangeConfigurationNotification.type,
      { settings: null },
    );
    await started.diagnostics(uri);
    expect(runs).toBe(160);
  });

  it("finds in steps what the checker finds in one piece", async () => {
    const text = `${LIMIT}FooBar x\n<Files a>\n${LIMIT}</Files>\nListen 80\n`;
    const expected = lint(text, { fileKind: "htaccess" }).diagnostics.map(
      (found) => [found.rule, found.range.start.line],
    );
    expect(expected.length).toBeGreaterThan(4);
    for (const step of [0, 8]) {
      const started = await start({ step });
      const uri = uriOf(".htaccess");
      started.open(uri, text);
      const { diagnostics } = await started.diagnostics(uri);
      expect(
        diagnostics.map((found) => [found.code, found.range.start.line]),
      ).toEqual(expected);
      await started.stop();
      server = undefined;
    }
  });
});

/** The labels of what completion offers at a place. */
const completions = async (
  started: TestServer,
  uri: string,
  line: number,
  character: number,
): Promise<string[]> => {
  const items = await started.client.sendRequest(CompletionRequest.type, {
    textDocument: { uri },
    position: { line, character },
  });
  const list = Array.isArray(items) ? items : (items?.items ?? []);
  return list.map((item) => item.label);
};

describe("a file that is not Apache configuration", () => {
  const NGINX = [
    "worker_processes auto;",
    "events {",
    "    worker_connections 1024;",
    "}",
    "http {",
    "    server {",
    "        listen 80;",
    "        server_name www.example.com;",
    "        location / {",
    "            root /srv/www;",
    "        }",
    "    }",
    "}",
    "",
    "",
  ].join("\n");
  const LAST = 14;
  const FORMAT = { tabSize: 4, insertSpaces: true };

  it("gets one finding, no directive names, and is left as it is by the formatter", async () => {
    const started = await start();
    const uri = uriOf("conf", "nginx.conf");
    started.open(uri, NGINX);
    expect(codes(await started.diagnostics(uri))).toEqual([NOT_APACHE_CONFIG]);

    expect(await completions(started, uri, LAST, 0)).toEqual([]);
    expect(await completions(started, uri, 6, 8)).toEqual([]);

    expect(
      await started.client.sendRequest(DocumentFormattingRequest.type, {
        textDocument: { uri },
        options: FORMAT,
      }),
    ).toEqual([]);
    expect(
      await started.client.sendRequest(DocumentRangeFormattingRequest.type, {
        textDocument: { uri },
        range: {
          start: { line: 0, character: 0 },
          end: { line: 5, character: 0 },
        },
        options: FORMAT,
      }),
    ).toEqual([]);
    // The reason is shown once.
    expect(started.messages).toEqual([
      `nginx.conf was not formatted. It does not look like an Apache configuration file, and formatting it as one would spoil its layout. If the file is for Apache, switch the rule "${NOT_APACHE_CONFIG}" off.`,
    ]);
  });

  it("still completes the comment that says the checker is wrong, and offers it as a fix", async () => {
    const started = await start();
    const uri = uriOf("conf", "nginx.conf");
    const text = `${NGINX}# `;
    started.open(uri, text);
    const published = await started.diagnostics(uri);
    expect(await completions(started, uri, LAST, 2)).toContain(
      "httpd-lint: disable",
    );
    const actions = (await started.client.sendRequest(CodeActionRequest.type, {
      textDocument: { uri },
      range: published.diagnostics[0]!.range,
      context: { diagnostics: published.diagnostics },
    })) as CodeAction[];
    expect(actions.map((action) => action.title)).toEqual([
      `Disable ${NOT_APACHE_CONFIG} for this file`,
      `Show documentation for ${NOT_APACHE_CONFIG}`,
    ]);
    const changed = applyEdits(text, actions[0]!.edit!.changes![uri]!);
    change(started, uri, 2, changed);
    const after = codes(await started.diagnostics(uri));
    expect(after).not.toContain(NOT_APACHE_CONFIG);
    expect(after.length).toBeGreaterThan(1);
  });

  it("is completed and formatted like any other once the rule is off", async () => {
    const started = await start({
      settings: { rules: { [NOT_APACHE_CONFIG]: "off" } },
    });
    const uri = uriOf("conf", "nginx.conf");
    started.open(uri, NGINX);
    expect(codes(await started.diagnostics(uri))).not.toContain(
      NOT_APACHE_CONFIG,
    );
    expect(await completions(started, uri, LAST, 0)).toContain("Listen");
    // This is the damage the refusal prevents: the layout of the file is lost.
    const edits = await started.client.sendRequest(
      DocumentFormattingRequest.type,
      { textDocument: { uri }, options: FORMAT },
    );
    expect(applyEdits(NGINX, edits ?? [])).toContain("\nlisten 80;\n");
    expect(started.messages).toEqual([]);
  });

  it("is left alone by the formatter also while checking is switched off", async () => {
    const started = await start({ settings: { lint: { enable: false } } });
    const uri = uriOf("conf", "nginx.conf");
    started.open(uri, NGINX);
    expect((await started.diagnostics(uri)).diagnostics).toEqual([]);
    expect(
      await started.client.sendRequest(DocumentFormattingRequest.type, {
        textDocument: { uri },
        options: FORMAT,
      }),
    ).toEqual([]);
    expect(started.messages).toHaveLength(1);
    expect(await completions(started, uri, LAST, 0)).toEqual([]);
  });

  it("keeps its other features: they do no harm", async () => {
    const started = await start();
    const uri = uriOf("conf", "nginx.conf");
    started.open(uri, NGINX);
    await started.diagnostics(uri);
    const folds = await started.client.sendRequest(FoldingRangeRequest.type, {
      textDocument: { uri },
    });
    expect(Array.isArray(folds)).toBe(true);
    expect(started.logs.join("\n")).not.toContain("failed");
  });
});
