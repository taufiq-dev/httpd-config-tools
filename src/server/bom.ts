/**
 * The byte-order mark. An editor removes it from the text before the server
 * sees the file, so the checker's own rule cannot find it there. The server
 * looks at the first bytes of the file on disk instead, when the file is
 * opened and when it is saved.
 */
import { closeSync, openSync, readSync } from "node:fs";
import type { Diagnostic as LspDiagnostic } from "vscode-languageserver";
import { lint, type LintOptions, type LintResult } from "../core/lint.ts";
import { toLspDiagnostic } from "./diagnostics.ts";

/** The id of the checker's rule, as used in the `rules` setting. */
export const BOM_RULE = "byte-order-mark";

const MARK = "\uFEFF";

/** True when the bytes start with the UTF-8 byte-order mark (EF BB BF). */
export function startsWithBom(bytes: Uint8Array): boolean {
  return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

/** Reads the first three bytes of a file. A file that cannot be read has no mark. */
export function fileStartsWithBom(path: string): boolean {
  let handle: number | undefined;
  try {
    handle = openSync(path, "r");
    const bytes = new Uint8Array(3);
    const count = readSync(handle, bytes, 0, 3, 0);
    return count === 3 && startsWithBom(bytes);
  } catch {
    return false;
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

/**
 * The problem to show at the start of a file whose saved bytes have the
 * mark, or null when the rule is switched off.
 *
 * It is the finding of the checker's own rule for a text with the mark, so
 * the words, the severity and the link are the same as on the command line.
 * The rule's fix is left out: it removes a character the editor's text does
 * not have. The way out is to save the file without the mark.
 */
export function bomDiagnostic(
  options: LintOptions = {},
  check: (text: string, options: LintOptions) => LintResult = lint,
): LspDiagnostic | null {
  const found = check(MARK, options).diagnostics.find(
    (diagnostic) => diagnostic.rule === BOM_RULE,
  );
  if (!found) return null;
  const { data: _fixes, ...diagnostic } = toLspDiagnostic(found);
  return {
    ...diagnostic,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
  };
}

/** True when the text itself still has the mark, so the checker reports it without help. */
export const textHasBom = (text: string): boolean => text.startsWith(MARK);
