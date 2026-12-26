/** What the program needs from the outside world, so tests can run it in-process. */
import type { Catalog } from "../core/catalog.ts";
import type { FormatOptions, FormatResult } from "../core/format.ts";
import type { LintOptions, LintResult } from "../core/lint.ts";
import type { Rule } from "../core/rules/types.ts";

export const PROGRAM = "httpd-config-tools";

export interface Output {
  /**
   * Takes the text. `false` as the answer means that the reader is slower
   * than the writer and the text is being held in memory: wait for `drain`
   * before the next long piece.
   */
  write(text: string): unknown;
  /** Resolves when the text that was held has gone out. Absent when nothing is ever held. */
  drain?(): Promise<void>;
}

export interface CliIo {
  /** Standard input. It is read to its end, and only when a command asks for it. */
  stdin: AsyncIterable<Uint8Array | string>;
  stdout: Output;
  stderr: Output;
  /** The folder that relative paths start from. */
  cwd: string;
  env: Record<string, string | undefined>;
  /** True when standard output is a terminal. */
  isTTY: boolean;
}

/**
 * The parts of the tool that tests replace. `rules` is the one list of
 * rules: `--rule` is checked against it, the `rules` command prints it, and
 * it is handed to `lint` as `LintOptions.ruleList`, so the rules that run
 * are the rules that are listed. `format` is the formatter.
 */
export interface CliDeps {
  rules: readonly Rule[];
  catalog: Catalog;
  lint: (text: string, options: LintOptions) => LintResult;
  format: (text: string, options?: FormatOptions) => FormatResult;
  version: string;
}

/** A mistake in how the program was called. It ends the run with exit code 2. */
export class UsageError extends Error {
  /** The command whose help explains the right usage, when there is one. */
  readonly command: string | undefined;

  constructor(message: string, command?: string) {
    super(message);
    this.name = "UsageError";
    this.command = command;
  }
}

export const EXIT_OK = 0;
export const EXIT_FINDINGS = 1;
export const EXIT_USAGE = 2;

/** Reads standard input to its end. */
export async function readAll(
  input: AsyncIterable<Uint8Array | string>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const encoder = new TextEncoder();
  for await (const chunk of input) {
    chunks.push(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
  }
  const bytes = new Uint8Array(
    chunks.reduce((total, chunk) => total + chunk.length, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

const SPELT: Readonly<Record<string, string>> = {
  "\n": String.raw`\n`,
  "\r": String.raw`\r`,
  "\t": String.raw`\t`,
};

/**
 * The text with its control characters spelt out, as `\n` or `\x1B`. Use it
 * for every word that goes to a person's screen and comes from outside: a
 * file name, a word of the command line, a piece of a checked file. Printed
 * as it is, such a word could start a new line, move the cursor or clear the
 * screen.
 *
 * `##[` is spelt as `#\x23[`. GitHub Actions runs `##[name]` as a command
 * wherever it stands in a line of the log. It also runs a line that starts
 * with `::` as one: see `printableName` for that.
 */
export const printable = (text: string): string =>
  text
    .replace(
      // "Cc" is every control character: U+0000 to U+001F and U+007F to U+009F.
      /\p{Cc}/gu,
      (char) =>
        SPELT[char] ??
        `\\x${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
    )
    .replaceAll("##[", String.raw`#\x23[`);

/**
 * A file name for the start of a line. It is `printable`, and a name that
 * starts with `::` gets `./` in front: GitHub Actions runs a line that
 * starts with `::`, after any blank characters, as a command, and a
 * repository can hold a file with such a name.
 */
export function printableName(file: string): string {
  const name = printable(file);
  return /^\s*::/.test(name) ? `./${name}` : name;
}

/**
 * Writes a long text that comes in small pieces, about 64,000 characters at
 * a time, and waits whenever the reader is slower than the writer. Without
 * the wait a report of some hundred megabytes is held in memory while a pipe
 * takes it, and the operating system may refuse so many waiting writes.
 */
export async function writePieces(
  output: Output,
  pieces: Iterable<string>,
  size = 64_000,
): Promise<void> {
  let held = "";
  for (const piece of pieces) {
    held += piece;
    if (held.length < size) continue;
    const taken = output.write(held);
    held = "";
    if (taken === false && output.drain) await output.drain();
  }
  if (held !== "") output.write(held);
}

export const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count} ${count === 1 ? one : many}`;
