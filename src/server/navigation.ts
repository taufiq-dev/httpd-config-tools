/**
 * Go to Definition and Find References inside one file, for the two kinds of
 * names a config gives itself: a `Define` name (used as `${NAME}` and in
 * `<IfDefine>`) and a `LogFormat` nickname (used by `CustomLog`).
 */
import { findConfigVariables, rangeWithin } from "../core/analysis/index.ts";
import { nameIs, walk, type Directive, type Section } from "../core/ast.ts";
import {
  contains,
  toSpan,
  type Analysis,
  type Point,
  type Span,
} from "./analysis.ts";

interface Target {
  kind: "define" | "log-format";
  /** In lower case: the server compares both kinds of names without case. */
  name: string;
}

interface Occurrence {
  range: Span;
  /** True for the line that gives the name its meaning. */
  declaration: boolean;
}

const headerOf = (node: Directive | Section) =>
  node.type === "section" ? node.openRange : node.range;

const withoutBang = (value: string): string => value.replace(/^!/, "");

function targetAt(analysis: Analysis, point: Point): Target | null {
  const node = analysis.startingOn(analysis.firstLineOf(point.line));
  if (!node || (node.type !== "directive" && node.type !== "section")) {
    return null;
  }
  if (!contains(headerOf(node), point)) return null;

  const reference = findConfigVariables(analysis.lineText(point.line)).find(
    (found) => found.start <= point.character && point.character <= found.end,
  );
  if (reference && reference.name !== "") {
    return { kind: "define", name: reference.name.toLowerCase() };
  }

  const [first, second] = node.args;
  const on = (arg: typeof first): arg is NonNullable<typeof first> =>
    arg !== undefined && !arg.templated && contains(arg.range, point);
  if (nameIs(node, "Define", "UnDefine", "IfDefine") && on(first)) {
    return { kind: "define", name: withoutBang(first.value).toLowerCase() };
  }
  if (node.type !== "directive" || !on(second)) return null;
  if (nameIs(node, "LogFormat")) {
    return { kind: "log-format", name: second.value.toLowerCase() };
  }
  const nickname = analysis.model.customLog(node)?.nickname;
  return nickname ? { kind: "log-format", name: nickname.toLowerCase() } : null;
}

function defineOccurrences(analysis: Analysis, name: string): Occurrence[] {
  const found: Occurrence[] = [];
  for (const node of walk(analysis.document.nodes)) {
    if (node.type !== "directive" && node.type !== "section") continue;
    const first = node.args[0];
    if (
      first &&
      !first.templated &&
      nameIs(node, "Define", "UnDefine", "IfDefine") &&
      withoutBang(first.value).toLowerCase() === name
    ) {
      const lead = first.value.length - withoutBang(first.value).length;
      found.push({
        range: toSpan(rangeWithin(first, lead, first.value.length)),
        declaration: node.type === "directive" && nameIs(node, "Define"),
      });
    }
    // ${NAME} is looked for in the text as written, line by line, so its
    // place is right also inside quotes and on continued lines.
    const header = headerOf(node);
    for (let line = header.start.line; line <= header.end.line; line++) {
      for (const reference of findConfigVariables(analysis.lineText(line))) {
        if (reference.name.toLowerCase() !== name) continue;
        const range: Span = {
          start: { line, character: reference.start },
          end: { line, character: reference.end },
        };
        if (contains(header, range.start) && contains(header, range.end)) {
          found.push({ range, declaration: false });
        }
      }
    }
  }
  return found;
}

function logFormatOccurrences(analysis: Analysis, name: string): Occurrence[] {
  const found: Occurrence[] = [];
  for (const node of walk(analysis.document.nodes)) {
    if (node.type !== "directive") continue;
    const second = node.args[1];
    if (!second || second.templated) continue;
    if (nameIs(node, "LogFormat")) {
      if (second.value.toLowerCase() === name) {
        found.push({ range: toSpan(second.range), declaration: true });
      }
    } else if (
      analysis.model.customLog(node)?.nickname?.toLowerCase() === name
    ) {
      found.push({ range: toSpan(second.range), declaration: false });
    }
  }
  return found;
}

function occurrencesAt(analysis: Analysis, point: Point): Occurrence[] {
  const target = targetAt(analysis, point);
  if (!target) return [];
  return target.kind === "define"
    ? defineOccurrences(analysis, target.name)
    : logFormatOccurrences(analysis, target.name);
}

/** Where the name under the cursor is given its meaning: the `Define` lines of a `${NAME}`, the `LogFormat` of a nickname. */
export function definitionAt(analysis: Analysis, point: Point): Span[] {
  return occurrencesAt(analysis, point)
    .filter((occurrence) => occurrence.declaration)
    .map((occurrence) => occurrence.range);
}

/** Every use of the name under the cursor, in the order of the file. */
export function referencesAt(
  analysis: Analysis,
  point: Point,
  includeDeclaration: boolean,
): Span[] {
  return occurrencesAt(analysis, point)
    .filter((occurrence) => includeDeclaration || !occurrence.declaration)
    .map((occurrence) => occurrence.range);
}
