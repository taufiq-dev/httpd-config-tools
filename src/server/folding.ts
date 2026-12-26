/** The parts of a file that can be folded: sections, statements over several lines, and blocks of comments. */
import { FoldingRangeKind, type FoldingRange } from "vscode-languageserver";
import { walk } from "../core/ast.ts";
import type { Analysis } from "./analysis.ts";

/**
 * Folding ranges, in the order of their first line.
 *
 * A section folds from its opening tag to the line before its closing tag,
 * so the closing tag stays in view. A section that is never closed does not
 * fold: where it ends is not known.
 */
export function foldingRanges(analysis: Analysis): FoldingRange[] {
  const ranges: FoldingRange[] = [];
  const kinds = analysis.document.lines;

  for (const node of walk(analysis.document.nodes)) {
    if (node.type !== "section" || !node.closeRange) continue;
    const startLine = node.openRange.start.line;
    const endLine = node.closeRange.start.line - 1;
    if (endLine > startLine) ranges.push({ startLine, endLine });
  }

  for (let line = 0; line < kinds.length; line++) {
    const kind = kinds[line]!.kind;
    if (kind === "comment") {
      // A comment that a backslash continues is still one comment.
      let end = line;
      for (;;) {
        const next = kinds[end + 1]?.kind;
        if (next !== "comment" && next !== "continuation") break;
        end++;
      }
      if (end > line) {
        ranges.push({
          startLine: line,
          endLine: end,
          kind: FoldingRangeKind.Comment,
        });
      }
      line = end;
    } else if (
      kind === "directive" &&
      kinds[line + 1]?.kind === "continuation"
    ) {
      let end = line + 1;
      while (kinds[end + 1]?.kind === "continuation") end++;
      ranges.push({ startLine: line, endLine: end });
      line = end;
    }
  }
  return ranges.toSorted(
    (a, b) => a.startLine - b.startLine || b.endLine - a.endLine,
  );
}
