#!/usr/bin/env node
/** The entry of the bundle: connects the program to the process it runs in. */
import process from "node:process";
import { run } from "./run.ts";

// A reader that stops early, such as `head`, closes the pipe. That is not
// an error worth a stack trace.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});

void run(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: {
    write: (text) => process.stdout.write(text),
    // A pipe takes text more slowly than a report is written.
    drain: () =>
      new Promise((resolve) => {
        process.stdout.once("drain", resolve);
      }),
  },
  stderr: process.stderr,
  cwd: process.cwd(),
  env: process.env,
  isTTY: process.stdout.isTTY === true,
}).then((code) => {
  // Not process.exit(): output that is still on its way to a pipe would be cut.
  process.exitCode = code;
});
