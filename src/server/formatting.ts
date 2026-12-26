/** Formatting requests, answered with the formatter of the checker. */
import type { TextEdit as LspTextEdit } from "vscode-languageserver";
import {
  format,
  type FormatEdit,
  type FormatOptions,
  type FormatResult,
} from "../core/format.ts";
import { toSpan, type Span } from "./analysis.ts";

/** How the editor indents the file: what comes with every formatting request. */
export interface EditorIndent {
  tabSize: number;
  insertSpaces: boolean;
}

export interface FormattingAnswer {
  edits: LspTextEdit[];
  /** Why nothing was changed, when the formatter left the text alone. */
  refused?: string;
}

type Formatter = (text: string, options?: FormatOptions) => FormatResult;

/** One indent level as text. A tab size that makes no sense gives four spaces. */
export function indentText({ tabSize, insertSpaces }: EditorIndent): string {
  if (!insertSpaces) return "\t";
  const width = Number.isInteger(tabSize) && tabSize >= 1 ? tabSize : 4;
  return " ".repeat(Math.min(width, 16));
}

const toLspEdit = (edit: FormatEdit): LspTextEdit => ({
  range: toSpan(edit.range),
  newText: edit.newText,
});

function applyEdits(text: string, edits: readonly FormatEdit[]): string {
  let result = text;
  for (const edit of edits.toReversed()) {
    result =
      result.slice(0, edit.range.start.offset) +
      edit.newText +
      result.slice(edit.range.end.offset);
  }
  return result;
}

/** The edits that format a whole file, at most one per line. */
export function formatDocument(
  text: string,
  indent: EditorIndent,
  templates: boolean | "auto" = "auto",
  formatter: Formatter = format,
): FormattingAnswer {
  const result = formatter(text, { indent: indentText(indent), templates });
  if (result.refused !== undefined) {
    return { edits: [], refused: result.refused };
  }
  return { edits: (result.edits ?? []).map(toLspEdit) };
}

/**
 * The edits that format the lines of a selection.
 *
 * The whole file is formatted and the edits for the selected lines are kept.
 * The formatter proves its result only for the whole set of edits, so the
 * part is proven too: the text with only the kept edits must format to the
 * same end result. If it does not, nothing is changed.
 */
export function formatRange(
  text: string,
  range: Span,
  indent: EditorIndent,
  templates: boolean | "auto" = "auto",
  formatter: Formatter = format,
): FormattingAnswer {
  const options: FormatOptions = { indent: indentText(indent), templates };
  const whole = formatter(text, options);
  if (whole.refused !== undefined) {
    return { edits: [], refused: whole.refused };
  }
  const all = whole.edits ?? [];
  const first = range.start.line;
  // A selection that ends at the start of a line does not hold that line.
  const last =
    range.end.character === 0 && range.end.line > first
      ? range.end.line - 1
      : range.end.line;
  const kept = all.filter(({ range: { start, end } }) => {
    if (start.line < first || start.line > last) return false;
    return end.line <= last || (end.line === last + 1 && end.character === 0);
  });
  if (kept.length === 0) return { edits: [] };
  if (kept.length < all.length) {
    const again = formatter(applyEdits(text, kept), options);
    if (again.refused !== undefined || again.text !== whole.text) {
      return {
        edits: [],
        refused:
          "These lines cannot be formatted on their own. Format the whole document instead.",
      };
    }
  }
  return { edits: kept.map(toLspEdit) };
}
