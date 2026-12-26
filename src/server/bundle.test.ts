/**
 * Checks the built files, the ones a user gets: that they need nothing that
 * is not shipped, and that the server answers as a real process.
 *
 * The files come from `pnpm build`. Without them the tests are skipped, so a
 * fresh checkout can run the test suite before its first build. Set
 * BUNDLE_DIR to the folder that holds `dist/` to check another copy, such
 * as an unpacked .vsix.
 */
import { fork, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createProtocolConnection,
  DidOpenTextDocumentNotification,
  ExitNotification,
  HoverRequest,
  InitializedNotification,
  InitializeRequest,
  IPCMessageReader,
  IPCMessageWriter,
  PublishDiagnosticsNotification,
  ShutdownRequest,
  StreamMessageReader,
  StreamMessageWriter,
  type MarkupContent,
  type MessageReader,
  type MessageWriter,
  type PublishDiagnosticsParams,
} from "vscode-languageserver/node";
import { describe, expect, it } from "vitest";

const base =
  process.env["BUNDLE_DIR"] ?? fileURLToPath(new URL("../..", import.meta.url));
const built = (name: string): string => join(base, "dist", name);
const isBuilt = ["extension.cjs", "server.cjs"].every((name) =>
  existsSync(built(name)),
);
// The command-line tool is built with the rest and is not part of the .vsix.
const hasCli = isBuilt && existsSync(built("cli.cjs"));

/** Every module a built file asks for at run time. */
function required(name: string): string[] {
  const text = readFileSync(built(name), "utf8");
  const found = new Set<string>();
  for (const match of text.matchAll(
    /\brequire\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  )) {
    found.add(match[1]!);
  }
  return [...found];
}

const isPartOfNode = (name: string): boolean =>
  name.startsWith("node:") || builtinModules.includes(name);

/** Talks to a server process: start, open a file, wait for its problems, hover, shut down. */
async function converse(
  child: ChildProcess,
  reader: MessageReader,
  writer: MessageWriter,
): Promise<{
  published: PublishDiagnosticsParams;
  hover: string;
  exitCode: number | null;
}> {
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
  });
  const client = createProtocolConnection(reader, writer);
  const diagnostics = new Promise<PublishDiagnosticsParams>((resolve) => {
    client.onNotification(PublishDiagnosticsNotification.type, resolve);
  });
  client.listen();

  const uri = "file:///srv/www/.htaccess";
  await client.sendRequest(InitializeRequest.type, {
    processId: process.pid,
    rootUri: null,
    capabilities: {},
  });
  await client.sendNotification(InitializedNotification.type, {});
  await client.sendNotification(DidOpenTextDocumentNotification.type, {
    textDocument: {
      uri,
      languageId: "httpd-config",
      version: 1,
      text: "<Limit get>\n  Require all denied\n</Limit>\n",
    },
  });
  const published = await diagnostics;
  const hover = await client.sendRequest(HoverRequest.type, {
    textDocument: { uri },
    position: { line: 1, character: 4 },
  });
  await client.sendRequest(ShutdownRequest.type);
  await client.sendNotification(ExitNotification.type);
  const exitCode = await exited;
  client.dispose();
  return {
    published,
    hover: hover ? (hover.contents as MarkupContent).value : "",
    exitCode,
  };
}

describe.skipIf(!isBuilt)("the built files", () => {
  it("need nothing but Node itself, and the editor for the client", () => {
    expect(
      required("server.cjs").filter((name) => !isPartOfNode(name)),
    ).toEqual([]);
    expect(
      required("extension.cjs").filter((name) => !isPartOfNode(name)),
    ).toEqual(["vscode"]);
  });

  it.skipIf(!hasCli)(
    "need nothing but Node itself for the command-line tool",
    () => {
      expect(required("cli.cjs").filter((name) => !isPartOfNode(name))).toEqual(
        [],
      );
    },
  );

  it.skipIf(!hasCli)(
    "start the command-line tool with a line that says how to run it",
    () => {
      const text = readFileSync(built("cli.cjs"), "utf8");
      expect(text.startsWith("#!/usr/bin/env node\n")).toBe(true);
      // Once only: a second such line further down would be a syntax error.
      expect(text.split("#!/usr/bin/env node")).toHaveLength(2);
    },
  );

  it("run the server over standard input and output", async () => {
    const child = spawn(process.execPath, [built("server.cjs"), "--stdio"], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    const { published, hover, exitCode } = await converse(
      child,
      new StreamMessageReader(child.stdout),
      new StreamMessageWriter(child.stdin),
    );
    expect(published.uri).toBe("file:///srv/www/.htaccess");
    expect(published.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "limit-leaves-methods-open",
      "limit-method-spelling",
    ]);
    // The catalog is inside the file: the hover text comes from it.
    expect(hover).toContain("**Require**");
    expect(exitCode).toBe(0);
  }, 20_000);

  it("run the server the way the editor starts it, over Node's own channel", async () => {
    const child = fork(built("server.cjs"), ["--node-ipc"], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const { published, exitCode } = await converse(
      child,
      new IPCMessageReader(child),
      new IPCMessageWriter(child),
    );
    expect(published.diagnostics).toHaveLength(2);
    expect(exitCode).toBe(0);
  }, 20_000);

  it("keep the server running when a client sends notifications with parts missing", async () => {
    const child = spawn(process.execPath, [built("server.cjs"), "--stdio"], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
    });
    const client = createProtocolConnection(
      new StreamMessageReader(child.stdout),
      new StreamMessageWriter(child.stdin),
    );
    client.listen();
    await client.sendRequest(InitializeRequest.type, {
      processId: process.pid,
      rootUri: null,
      capabilities: {},
    });
    await client.sendNotification(InitializedNotification.type, {});

    const uri = "file:///srv/www/conf/httpd.conf";
    for (const [method, params] of [
      ["textDocument/didOpen", { textDocument: { uri } }],
      ["textDocument/didOpen", {}],
      ["textDocument/didChange", { textDocument: { uri } }],
      ["textDocument/didChange", {}],
      ["textDocument/didSave", {}],
      ["textDocument/didClose", {}],
      ["workspace/didChangeConfiguration", {}],
      ["workspace/didChangeWatchedFiles", {}],
    ] as const) {
      await client.sendNotification(method, params);
    }
    // Long enough for the checks those notifications started.
    await new Promise((resolve) => setTimeout(resolve, 500));

    const other = "file:///srv/www/conf/other.conf";
    await client.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: {
        uri: other,
        languageId: "httpd-config",
        version: 1,
        text: "Listen 80\n",
      },
    });
    const hover = await client.sendRequest(HoverRequest.type, {
      textDocument: { uri: other },
      position: { line: 0, character: 2 },
    });
    expect(hover).not.toBeNull();
    expect((hover!.contents as MarkupContent).value).toContain("**Listen**");
    await client.sendRequest(ShutdownRequest.type);
    await client.sendNotification(ExitNotification.type);
    expect(await exited).toBe(0);
    client.dispose();
  }, 20_000);

  it("tell a person who starts the server by hand what it is", () => {
    const result = spawnSync(process.execPath, [built("server.cjs")], {
      encoding: "utf8",
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("language server of httpd Config Tools");
    expect(result.stderr).toContain("--stdio");
  });

  it("load the client with the editor's module in place", () => {
    // The editor's module exists only inside the editor. A stand-in that
    // answers every question is enough to load the file and see what it gives.
    const script = `
      const Module = require("node:module");
      const stand = () => new Proxy(function () {}, {
        get: (_target, key) =>
          key === "version" ? "1.91.0" : key === "prototype" ? {} : stand(),
      });
      const load = Module._load;
      Module._load = function (request, ...rest) {
        return request === "vscode" ? stand() : load.call(this, request, ...rest);
      };
      const client = require(process.argv[1]);
      const stopped = client.deactivate();
      process.stdout.write(JSON.stringify({
        gives: Object.keys(client).sort(),
        activate: typeof client.activate,
        stopped: stopped === undefined,
      }));
    `;
    const result = spawnSync(
      process.execPath,
      ["-e", script, built("extension.cjs")],
      { encoding: "utf8" },
    );
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      gives: ["activate", "deactivate"],
      activate: "function",
      stopped: true,
    });
  });

  it.skipIf(!hasCli)("run the command-line tool", () => {
    const result = spawnSync(
      process.execPath,
      [built("cli.cjs"), "--version"],
      {
        encoding: "utf8",
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toMatch(/\d+\.\d+\.\d+/);
  });
});
