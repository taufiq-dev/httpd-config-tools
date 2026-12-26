/** Reads files as text without ever throwing. */
import { readFileSync } from "node:fs";

export type TextResult =
  | { ok: true; text: string }
  | { ok: false; message: string };

const LINE_FEED = 0x0a;

/**
 * Bytes to text. A byte-order mark is kept as the first character, because
 * httpd reads it too and the checker reports it.
 *
 * Text that is not valid UTF-8 is refused, with the first line that is
 * wrong. Guessing another encoding would make the columns of every finding
 * wrong, and a file written back would not be the file that was read.
 */
export function decodeText(bytes: Uint8Array): TextResult {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    return { ok: true, text: decoder.decode(bytes) };
  } catch {
    return {
      ok: false,
      message: `Line ${firstBadLine(bytes)} is not valid UTF-8 text. Save the file as UTF-8 and run again.`,
    };
  }
}

/**
 * The number of the first line that is not valid UTF-8, counted from 1. The
 * bytes can be cut at line feeds because a line feed is never a part of a
 * longer UTF-8 character.
 */
function firstBadLine(bytes: Uint8Array): number {
  let line = 1;
  let start = 0;
  while (start <= bytes.length) {
    const found = bytes.indexOf(LINE_FEED, start);
    const end = found === -1 ? bytes.length : found;
    try {
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(start, end),
      );
    } catch {
      return line;
    }
    if (found === -1) break;
    start = found + 1;
    line += 1;
  }
  return line;
}

const REASONS: Readonly<Record<string, string>> = {
  ENOENT: "No such file or folder.",
  EACCES: "Permission denied.",
  EPERM: "Permission denied.",
  EISDIR: "This is a folder, not a file.",
  ENOTDIR: "A part of this path is a file, not a folder.",
  ELOOP: "Too many links that point at each other.",
  ENOSPC: "The disk is full.",
  EDQUOT: "The disk quota is used up.",
  EROFS: "The disk is read-only.",
  EBUSY: "The file is in use by another program.",
  ENAMETOOLONG: "The name is too long.",
};

/** Why a file system call failed, in plain words. */
export function reasonOf(error: unknown): string {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String(error.code)
      : "";
  const known = REASONS[code];
  if (known !== undefined) return known;
  return error instanceof Error ? error.message : String(error);
}

export function readTextFile(path: string): TextResult {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    return { ok: false, message: reasonOf(error) };
  }
  return decodeText(bytes);
}
