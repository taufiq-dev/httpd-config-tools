/**
 * The formatter's safety net.
 *
 * After formatting, the result is read again and compared with the input. A
 * bug in the formatter then costs a refused format and never a changed
 * configuration. Three things must be the same:
 *
 * 1. the statements httpd reads: every joined and trimmed line, in order,
 *    by the formatter's own copy of httpd's line rules;
 * 2. the parser's tree: kind, name, raw argument text and nesting of every
 *    statement;
 * 3. the text of every line that holds program code, was switched off or
 *    lies inside a template comment of several lines.
 */
import type { Argument, Document, Node } from "../ast.ts";
import { findFrozenLines } from "./frozen.ts";
import type { LogicalLine } from "./lines.ts";
import { readText, type Reading } from "./reading.ts";

interface FlatNode {
  node: Node;
  depth: number;
}

/** Every node with its nesting depth, parents before children. No recursion, so deep nesting cannot overflow the stack. */
function flatten(document: Document): FlatNode[] {
  const flat: FlatNode[] = [];
  const pending: FlatNode[] = [];
  const push = (nodes: readonly Node[], depth: number) => {
    for (let i = nodes.length - 1; i >= 0; i--) {
      pending.push({ node: nodes[i]!, depth });
    }
  };
  push(document.nodes, 0);
  for (let item = pending.pop(); item; item = pending.pop()) {
    flat.push(item);
    if (item.node.type === "section") push(item.node.children, item.depth + 1);
  }
  return flat;
}

const argumentKey = (arg: Argument): string =>
  JSON.stringify([arg.raw, arg.value, arg.quote, arg.closed, arg.templated]);

/** Everything about a node that must survive formatting, as a list of strings. */
function fingerprint({ node, depth }: FlatNode): string[] {
  const common = [
    node.type,
    String(depth),
    node.templatePrefix?.text ?? "",
    String(node.continuations?.length ?? 0),
    node.brokenContinuation ? "backslash before whitespace" : "",
  ];
  switch (node.type) {
    case "comment":
      return [...common, node.text];
    case "template":
      return [...common, node.text, node.code ? "code" : ""];
    case "directive":
      return [
        ...common,
        node.name,
        node.rawArgs,
        ...node.args.map(argumentKey),
      ];
    case "section":
      return [
        ...common,
        node.name,
        node.rawArgs,
        node.closeRange ? "closed" : "open",
        node.closeAcceptedWhen ?? "",
        node.openTrailing?.text ?? "",
        node.closeTrailing?.text ?? "",
        ...node.args.map(argumentKey),
      ];
  }
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

/** The statements of a text that are not blank. */
const realStatements = (reading: Reading): LogicalLine[] =>
  reading.logical.filter((line) => line.text !== "");

const problemCodes = (document: Document): string[] =>
  document.problems.map((problem) => problem.code);

function statementDifference(before: Reading, after: Reading): string | null {
  const a = realStatements(before);
  const b = realStatements(after);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    if (a[index]?.text === b[index]?.text) continue;
    const line = a[index] ?? a[a.length - 1];
    return `the statement on line ${(line?.first ?? 0) + 1} would read differently`;
  }
  return null;
}

function treeDifference(before: Document, after: Document): string | null {
  const a = flatten(before);
  const b = flatten(after);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const left = a[index];
    const right = b[index];
    if (left && right && sameList(fingerprint(left), fingerprint(right))) {
      continue;
    }
    const node = (left ?? a[a.length - 1])?.node;
    return `the ${node?.type ?? "text"} on line ${(node?.range.start.line ?? 0) + 1} would parse differently`;
  }
  if (!sameList(problemCodes(before), problemCodes(after))) {
    return "the parser's findings would change";
  }
  if (before.ignoredLines?.length !== after.ignoredLines?.length) {
    return "the lines httpd drops would change";
  }
  return null;
}

/** The text of the frozen lines, or null when they cannot be found for certain. */
function frozenText(reading: Reading): string | null {
  const { frozen, refused } = findFrozenLines(
    reading.document,
    reading.lines,
    reading.logical,
    reading.logicalOfLine,
  );
  if (refused !== undefined) return null;
  return reading.lines
    .filter((_line, index) => frozen[index])
    .map((line) => line.content + line.eol)
    .join("");
}

/** What formatting would change in the meaning of the text, in a few words, or null when nothing. */
export function differenceBetween(
  before: Reading,
  after: Reading,
): string | null {
  const statements = statementDifference(before, after);
  if (statements !== null) return statements;
  const tree = treeDifference(before.document, after.document);
  if (tree !== null) return tree;
  if (frozenText(before) !== frozenText(after)) {
    return "lines that must stay as they are would change";
  }
  return null;
}

/** The same check for two texts. Null means `after` is a safe formatting of `before`. */
export function meaningDifference(
  before: string,
  after: string,
  templates: boolean,
): string | null {
  return differenceBetween(
    readText(before, templates),
    readText(after, templates),
  );
}
