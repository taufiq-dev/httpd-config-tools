/**
 * Hover: what the manual says about the directive, section or module under
 * the cursor, and what a `${NAME}` or a mod_rewrite `%{NAME}` stands for.
 */
import {
  findConfigVariables,
  findRewriteVariables,
  isStartupVariable,
} from "../core/analysis/index.ts";
import { nameIs, type Directive, type Section } from "../core/ast.ts";
import {
  contains,
  toSpan,
  type Analysis,
  type Point,
  type Span,
} from "./analysis.ts";
import { code, describeDirective, describeModule } from "./describe.ts";

export interface HoverText {
  markdown: string;
  /** The text the hover is about. */
  range: Span;
}

const onLine = (line: number, start: number, end: number): Span => ({
  start: { line, character: start },
  end: { line, character: end },
});

function describeDefine(
  analysis: Analysis,
  node: Directive | Section,
  name: string,
): string {
  const reference = code("${" + name + "}");
  const { state, value, line } = analysis.model.defines.valueAt(name, node);
  const where = line
    ? `the ${code("Define")} on line ${line.directive.range.start.line + 1}`
    : null;
  if (state === "yes" && value !== null) {
    const from = where ?? "a Define line";
    return value === ""
      ? `${reference} is an empty text here, from ${from}.`
      : `${reference} is ${code(value)} here, from ${from}.`;
  }
  if (state === "yes") {
    return `${reference} is defined outside this file (setting ${code("knownDefines")}).`;
  }
  if (state === "unknown" && where) {
    return `It is not certain that ${reference} has a value here: ${where} may be skipped by the section around it.`;
  }
  if (state === "unknown" && isStartupVariable(name)) {
    return `${reference} is not defined in this file. The environment the server starts with usually has it.`;
  }
  if (state === "unknown") {
    return `It is not certain that ${reference} has a value here.`;
  }
  return `${reference} has no value here: no ${code("Define")} line above gives it one. The server then leaves the text as it is.`;
}

const REWRITE_PREFIX: Readonly<Record<string, string>> = {
  ENV: "the request environment variable",
  HTTP: "the request header",
  SSL: "the mod_ssl variable",
  "LA-U": "the value after a look-ahead request for the URL, of",
  "LA-F": "the value after a look-ahead request for the file, of",
};

function hoverInArguments(
  analysis: Analysis,
  node: Directive | Section,
  point: Point,
): HoverText | null {
  const text = analysis.lineText(point.line);
  const under = <T extends { start: number; end: number }>(found: T[]) =>
    found.find(
      (item) => item.start <= point.character && point.character <= item.end,
    );

  const variable = under(findConfigVariables(text));
  if (variable && variable.name !== "") {
    return {
      markdown: describeDefine(analysis, node, variable.name),
      range: onLine(point.line, variable.start, variable.end),
    };
  }

  if (nameIs(node, "RewriteCond", "RewriteRule")) {
    const rewrite = under(findRewriteVariables(text));
    if (rewrite) {
      const written = code(text.slice(rewrite.start, rewrite.end));
      let markdown: string;
      if (rewrite.prefix) {
        markdown = `${written}: ${REWRITE_PREFIX[rewrite.prefix]} ${code(rewrite.name)}.`;
      } else if (rewrite.known) {
        markdown = `${written}: a server variable that mod_rewrite fills in for each request.`;
      } else {
        markdown = `${written}: mod_rewrite does not know this name, so it stands for an empty text. For an environment variable write ${code("%{ENV:" + rewrite.name + "}")}.`;
      }
      return {
        markdown,
        range: onLine(point.line, rewrite.start, rewrite.end),
      };
    }
  }

  const first = node.args[0];
  if (
    first &&
    !first.templated &&
    contains(first.range, point) &&
    nameIs(node, "LoadModule", "IfModule")
  ) {
    const module = analysis.catalog.module(first.value.replace(/^!/, ""));
    if (module) {
      return { markdown: describeModule(module), range: toSpan(first.range) };
    }
  }
  return null;
}

/** The hover text for a place in the file, or null when there is nothing to say. */
export function hoverAt(analysis: Analysis, point: Point): HoverText | null {
  const closing = analysis.closingOn(point.line);
  if (closing?.closeRange) {
    // The closing tag is "</" and the name: both names are the same length.
    const start = closing.closeRange.start.character + 2;
    const range = onLine(point.line, start, start + closing.name.length);
    const entry = analysis.catalog.directive(closing.name, true);
    if (entry && contains(range, point)) {
      return { markdown: describeDirective(entry, analysis.catalog), range };
    }
    return null;
  }

  const node = analysis.startingOn(analysis.firstLineOf(point.line));
  if (!node || (node.type !== "directive" && node.type !== "section")) {
    return null;
  }
  if (contains(node.nameRange, point)) {
    const entry = analysis.catalog.directive(
      node.name,
      node.type === "section",
    );
    if (!entry) return null;
    return {
      markdown: describeDirective(entry, analysis.catalog),
      range: toSpan(node.nameRange),
    };
  }
  const header = node.type === "section" ? node.openRange : node.range;
  return contains(header, point)
    ? hoverInArguments(analysis, node, point)
    : null;
}
