/** Helpers for the tests of the command-line tool: a folder of files and a way to run the program in-process. */
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CliDeps } from "./io.ts";
import { run } from "./run.ts";

const created: string[] = [];

/**
 * Makes a folder with the given files and returns its path. Keys are paths
 * inside the folder, with `/`.
 */
export function workspace(
  files: Readonly<Record<string, string | Uint8Array>> = {},
): string {
  // The real path, because the temporary folder of macOS is behind a link.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "act-cli-")));
  created.push(root);
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, ...name.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return root;
}

/** Removes every folder that `workspace` made. Call it in `afterAll`. */
export function removeWorkspaces(): void {
  for (const root of created.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
}

export interface CliCall {
  cwd?: string;
  /** What standard input holds, in the pieces it arrives in. */
  stdin?: readonly (string | Uint8Array)[];
  env?: Record<string, string | undefined>;
  isTTY?: boolean;
  deps?: Partial<CliDeps>;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function cli(
  args: readonly string[],
  call: CliCall = {},
): Promise<CliResult> {
  let stdout = "";
  let stderr = "";
  const pieces = call.stdin ?? [];
  const code = await run(
    args,
    {
      stdin: (async function* () {
        yield* pieces;
      })(),
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
      cwd: call.cwd ?? workspace(),
      env: call.env ?? {},
      isTTY: call.isTTY ?? false,
    },
    call.deps,
  );
  return { code, stdout, stderr };
}
