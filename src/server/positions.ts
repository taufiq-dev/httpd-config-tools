/**
 * Positions at the border of the server.
 *
 * Two things differ between an editor and the parser. An editor may send any
 * position: past the end of a line, past the last line, or between the two
 * halves of a character that takes two UTF-16 code units. And the protocol
 * ends a line at a line feed, at a carriage return with a line feed, and at
 * a carriage return alone, while the parser follows httpd, which ends a line
 * at a line feed only and reads a lone carriage return as a space.
 *
 * Everything inside the server works in the parser's lines. A `Translator`
 * turns what comes in into a place that exists in those lines, and turns the
 * ranges of an answer back into the editor's lines.
 */
import type { TextDocument } from "vscode-languageserver-textdocument";
import type { Point, Span } from "./analysis.ts";

export interface Translator {
  /** True when the editor and the parser count the lines of this text the same way. */
  readonly sameLines: boolean;
  /** A position an editor sent, as a place in the parser's lines; undefined when it is no position at all. */
  point(value: unknown): Point | undefined;
  /** A range an editor sent, with both ends as `point` gives them. */
  span(value: unknown): Span | undefined;
  /** A copy of an answer with every range in the editor's lines. */
  toEditor<T>(value: T): T;
  /** A copy of something the editor sent back with every range in the parser's lines. */
  toParser<T>(value: T): T;
  /** The editor's line on which a line of the parser starts. */
  editorLine(line: number): number;
}

const LONE_CARRIAGE_RETURN = /\r(?!\n)/;

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A line or character number: a whole number, zero or more. */
function countOf(value: unknown): number | undefined {
  if (typeof value !== "number" || Number.isNaN(value)) return undefined;
  return Math.min(Math.max(Math.trunc(value), 0), Number.MAX_SAFE_INTEGER);
}

/** Reads a position as it was sent. Its numbers are made whole and not negative; nothing else is checked. */
export function readPoint(value: unknown): Point | undefined {
  if (!isBag(value)) return undefined;
  const line = countOf(value["line"]);
  const character = countOf(value["character"]);
  if (line === undefined || character === undefined) return undefined;
  return { line, character };
}

const isPoint = (value: unknown): value is Point =>
  isBag(value) &&
  typeof value["line"] === "number" &&
  typeof value["character"] === "number";

const isSpan = (value: unknown): value is Span =>
  isBag(value) && isPoint(value["start"]) && isPoint(value["end"]);

/**
 * Copies a value and passes every range in it through `move`. A loop with a
 * list of work, not a function that calls itself: the chain of ranges for
 * "expand selection" is as deep as the sections are nested.
 */
export function mapRanges<T>(value: T, move: (point: Point) => Point): T {
  const root: Bag = { value };
  const work: [Bag | unknown[], string | number][] = [[root, "value"]];
  for (let next = work.pop(); next; next = work.pop()) {
    const [holder, key] = next;
    const slots = holder as Bag;
    const item = slots[key];
    if (Array.isArray(item)) {
      const copy: unknown[] = [...item];
      slots[key] = copy;
      for (let index = 0; index < copy.length; index++) {
        work.push([copy, index]);
      }
    } else if (isSpan(item)) {
      slots[key] = { start: move(item.start), end: move(item.end) };
    } else if (isBag(item)) {
      const copy = { ...item };
      slots[key] = copy;
      for (const name of Object.keys(copy)) work.push([copy, name]);
    }
  }
  return root["value"] as T;
}

const isHighHalf = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowHalf = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** The offset itself, or the one before it when it lies between the two halves of one character. */
function outOfPair(text: string, offset: number): number {
  const inside =
    offset > 0 &&
    offset < text.length &&
    isLowHalf(text.charCodeAt(offset)) &&
    isHighHalf(text.charCodeAt(offset - 1));
  return inside ? offset - 1 : offset;
}

/** The parser's lines: where each starts, and the way between offsets and positions. */
function parserLines(text: string): {
  offsetAt(point: Point): number;
  positionAt(offset: number): Point;
} {
  const starts = [0];
  for (
    let at = text.indexOf("\n");
    at !== -1;
    at = text.indexOf("\n", at + 1)
  ) {
    starts.push(at + 1);
  }
  return {
    offsetAt({ line, character }) {
      const start = starts[line];
      if (start === undefined) return line < 0 ? 0 : text.length;
      const next = starts[line + 1];
      const end = next === undefined ? text.length : next - 1;
      return Math.min(start + Math.max(character, 0), end);
    },
    positionAt(offset) {
      let low = 0;
      let high = starts.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (starts[middle]! <= offset) low = middle;
        else high = middle - 1;
      }
      return { line: low, character: offset - starts[low]! };
    },
  };
}

/** The translator for one version of a document. */
export function createTranslator(document: TextDocument): Translator {
  const text = document.getText();
  const sameLines = !LONE_CARRIAGE_RETURN.test(text);
  let table: ReturnType<typeof parserLines> | undefined;
  const parser = (): ReturnType<typeof parserLines> =>
    (table ??= parserLines(text));

  const outward = (point: Point): Point =>
    document.positionAt(parser().offsetAt(point));
  const inward = (point: Point): Point =>
    parser().positionAt(document.offsetAt(point));

  const point = (value: unknown): Point | undefined => {
    const sent = readPoint(value);
    if (!sent) return undefined;
    // The document puts a position that does not exist at the nearest one that does.
    const offset = outOfPair(text, document.offsetAt(sent));
    return sameLines
      ? document.positionAt(offset)
      : parser().positionAt(offset);
  };

  return {
    sameLines,
    point,
    span(value) {
      if (!isBag(value)) return undefined;
      const start = point(value["start"]);
      const end = point(value["end"]);
      return start && end ? { start, end } : undefined;
    },
    toEditor: (value) => (sameLines ? value : mapRanges(value, outward)),
    toParser: (value) => (sameLines ? value : mapRanges(value, inward)),
    editorLine: (line) =>
      sameLines ? line : outward({ line, character: 0 }).line,
  };
}
