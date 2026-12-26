/**
 * One parsed file with the lookups the editor features share: from a cursor
 * position to the statement, and to the sections around it.
 *
 * Every feature is a function over an `Analysis`, so a test needs no
 * protocol: `hoverAt(analyzeText("Listen 80\n"), { line: 0, character: 2 })`.
 */
import { analyze, type ConfigModel } from "../core/analysis/index.ts";
import type {
  Comment,
  Directive,
  Document,
  Node,
  Range,
  Section,
  TemplateLine,
} from "../core/ast.ts";
import { defaultCatalog } from "../core/catalog-data.ts";
import type { Catalog } from "../core/catalog.ts";
import { resolveTemplates, type LintOptions } from "../core/lint.ts";
import { parse } from "../core/parser.ts";

/** A place in the text as the protocol gives it: zero-based, in UTF-16 code units. */
export interface Point {
  line: number;
  character: number;
}

export interface Span {
  start: Point;
  end: Point;
}

export interface Analysis {
  readonly text: string;
  readonly document: Document;
  readonly catalog: Catalog;
  readonly model: ConfigModel;
  readonly options: LintOptions;
  /** How many lines the text has. A text that ends in a line ending has an empty last line. */
  readonly lineCount: number;
  /** The offset of a position. A position past the end of its line gives the end of the line. */
  offsetAt(point: Point): number;
  positionAt(offset: number): Point;
  /** The text of a line without its line ending; empty for a line that does not exist. */
  lineText(line: number): string;
  /** The first line of the statement that `line` belongs to: the line itself unless a backslash above joined it. */
  firstLineOf(line: number): number;
  /** The directive, opening tag, comment or template line that starts on `line`. */
  startingOn(line: number): Node | undefined;
  /** The section whose closing tag stands on `line`. */
  closingOn(line: number): Section | undefined;
  /** The sections around `line`, outermost first. A section that is never closed runs to the end of the section around it. */
  enclosing(line: number): Section[];
}

/** A range of the syntax tree without its offsets, ready to send. */
export function toSpan(range: Range): Span {
  return {
    start: { line: range.start.line, character: range.start.character },
    end: { line: range.end.line, character: range.end.character },
  };
}

/** True when `point` lies in `range`, both ends included. */
export function contains(range: Span, point: Point): boolean {
  const { start, end } = range;
  if (point.line < start.line || point.line > end.line) return false;
  if (point.line === start.line && point.character < start.character) {
    return false;
  }
  return !(point.line === end.line && point.character > end.character);
}

type Statement = Directive | Section | Comment | TemplateLine;

function indexLines(nodes: readonly Node[]): {
  starting: Map<number, Statement>;
  closing: Map<number, Section>;
} {
  const starting = new Map<number, Statement>();
  const closing = new Map<number, Section>();
  const visit = (list: readonly Node[]): void => {
    for (const node of list) {
      const start =
        node.type === "section" ? node.openRange.start : node.range.start;
      if (!starting.has(start.line)) starting.set(start.line, node);
      if (node.type !== "section") continue;
      if (node.closeRange) closing.set(node.closeRange.start.line, node);
      visit(node.children);
    }
  };
  visit(nodes);
  return { starting, closing };
}

function sectionsAround(
  nodes: readonly Node[],
  line: number,
  lastLine: number,
): Section[] {
  for (const node of nodes) {
    if (node.type !== "section") continue;
    if (node.openRange.end.line >= line) continue;
    const end = node.closeRange ? node.closeRange.start.line : lastLine;
    if (line > end) continue;
    return [node, ...sectionsAround(node.children, line, end)];
  }
  return [];
}

/** What an `Analysis` is made of: a text that is parsed already. */
export interface AnalysisParts {
  text: string;
  document: Document;
  catalog: Catalog;
  options: LintOptions;
  /** Builds the model. Called once, when the first feature asks for it. */
  model: () => ConfigModel;
}

/**
 * Parses a text and prepares the lookups. Nothing of the model is worked out
 * until a feature asks for it.
 */
export function analyzeText(text: string, options: LintOptions = {}): Analysis {
  const templates = resolveTemplates(text, options.templates);
  const document = parse(text, { templates });
  const catalog = options.catalog ?? defaultCatalog();
  return createAnalysis({
    text,
    document,
    catalog,
    options,
    model: () => analyze(document, catalog, options),
  });
}

/**
 * The lookups over a text that something else has parsed, such as the
 * checker: the file is then read once for the checks and the editor
 * features together.
 */
export function createAnalysis(parts: AnalysisParts): Analysis {
  const { text, document, catalog, options } = parts;
  let model: ConfigModel | undefined;

  // The parser ends a line at a line feed only, so the same rule is used here.
  const lineStarts = [0];
  for (
    let at = text.indexOf("\n");
    at !== -1;
    at = text.indexOf("\n", at + 1)
  ) {
    lineStarts.push(at + 1);
  }
  const lineEnd = (line: number): number => {
    const next = lineStarts[line + 1];
    if (next === undefined) return text.length;
    return text[next - 2] === "\r" ? next - 2 : next - 1;
  };

  let index: ReturnType<typeof indexLines> | undefined;
  const lines = (): ReturnType<typeof indexLines> =>
    (index ??= indexLines(document.nodes));

  const firstLineOf = (line: number): number => {
    let first = Math.min(line, lineStarts.length - 1);
    while (first > 0 && document.lines[first]?.kind === "continuation") first--;
    return first;
  };

  return {
    text,
    document,
    catalog,
    options,
    get model() {
      return (model ??= parts.model());
    },
    lineCount: lineStarts.length,
    offsetAt({ line, character }) {
      if (line < 0) return 0;
      const start = lineStarts[line];
      if (start === undefined) return text.length;
      return Math.min(start + Math.max(character, 0), lineEnd(line));
    },
    positionAt(offset) {
      const clamped = Math.max(0, Math.min(offset, text.length));
      let low = 0;
      let high = lineStarts.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (lineStarts[middle]! <= clamped) low = middle;
        else high = middle - 1;
      }
      return { line: low, character: clamped - lineStarts[low]! };
    },
    lineText(line) {
      const start = lineStarts[line];
      return start === undefined ? "" : text.slice(start, lineEnd(line));
    },
    firstLineOf,
    startingOn: (line) => lines().starting.get(line),
    closingOn: (line) => lines().closing.get(line),
    enclosing: (line) =>
      sectionsAround(document.nodes, line, lineStarts.length - 1),
  };
}
