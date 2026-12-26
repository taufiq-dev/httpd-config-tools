/**
 * The entry of the server bundle. The editor starts it as a process of its
 * own and says how to talk to it: `--node-ipc`, `--stdio` or `--socket=<port>`.
 */
import process from "node:process";
import { createConnection, ProposedFeatures } from "vscode-languageserver/node";
import { startServer } from "./server.ts";

const TRANSPORTS = ["--node-ipc", "--stdio", "--socket", "--pipe"];

if (!process.argv.some((arg) => TRANSPORTS.includes(arg.split("=")[0]!))) {
  process.stderr.write(
    "This is the language server of httpd Config Tools. An editor starts it.\n" +
      "Start it with --stdio to talk to it over standard input and output.\n",
  );
  process.exit(2);
}

const connection = createConnection(ProposedFeatures.all);

// Node ends a process when a promise fails and nothing handles it. One
// fault must not take the server away from every open file: it is logged.
process.on("unhandledRejection", (reason) => {
  const detail =
    reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  try {
    connection.console.error(`A fault that nothing handled: ${detail}`);
  } catch {
    // The connection is gone, and with it the place to write to.
  }
});

startServer(connection);
