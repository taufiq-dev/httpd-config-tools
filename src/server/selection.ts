/** Expand Selection: from the word under the cursor outwards, one step at a time. */
import type { SelectionRange } from "vscode-languageserver";
import type { Directive, Node, Range, Section } from "../core/ast.ts";
import {
  contains,
  toSpan,
  type Analysis,
  type Point,
  type Span,
} from "./analysis.ts";

const sameSpan = (a: Span, b: Span): boolean =>
  a.start.line === b.start.line &&
  a.start.character === b.start.character &&
  a.end.line === b.end.line &&
  a.end.character === b.end.character;

/** The name or the argument under the point, if any. */
function wordAt(node: Directive | Section, point: Point): Range[] {
  const word = [node.nameRange, ...node.args.map((arg) => arg.range)].find(
    (range) => contains(range, point),
  );
  return word ? [word] : [];
}

/** The ranges around a point, smallest first: word, statement or tag, then each section around it. */
function rangesAround(nodes: readonly Node[], point: Point): Range[] {
  for (const node of nodes) {
    if (!contains(node.range, point)) continue;
    if (node.type === "directive") {
      return [...wordAt(node, point), node.range];
    }
    if (node.type !== "section") return [node.range];
    const inner = rangesAround(node.children, point);
    if (inner.length > 0) return [...inner, node.range];
    if (contains(node.openRange, point)) {
      return [...wordAt(node, point), node.openRange, node.range];
    }
    if (node.closeRange && contains(node.closeRange, point)) {
      return [node.closeRange, node.range];
    }
    return [node.range];
  }
  return [];
}

/**
 * The chain of ranges for one cursor position. Each range holds the one
 * before it, and none is given twice.
 */
export function selectionRangeAt(
  analysis: Analysis,
  point: Point,
): SelectionRange {
  const whole: Span = {
    start: { line: 0, character: 0 },
    end: analysis.positionAt(analysis.text.length),
  };
  const spans: Span[] = [];
  const found = rangesAround(analysis.document.nodes, point).map(toSpan);
  for (const range of [...found, whole]) {
    if (!spans.some((span) => sameSpan(span, range))) spans.push(range);
  }
  let chain: SelectionRange | undefined;
  for (const range of spans.toReversed()) {
    chain = chain ? { range, parent: chain } : { range };
  }
  return chain ?? { range: whole };
}
