/**
 * Places in the file for parts of an argument's value.
 *
 * A value is not always the text as written: the server removes the quotes,
 * reads `\\` as one backslash and, inside quotes, a backslash before the
 * same quote as that quote. A line continued with a backslash at its end
 * loses that backslash and the line break. The helpers here follow those
 * rules back to the text, so a rule can underline or replace one part of a
 * value.
 */
import type { Argument, Position, Range } from "../ast.ts";

const shift = (position: Position, by: number): Position => ({
  line: position.line,
  character: position.character + by,
  offset: position.offset + by,
});

interface Joined {
  /** The text of the range with the continuation backslashes and line ends taken out. */
  text: string;
  /** The place of each character of `text`. */
  positions: Position[];
  /** The place right after the last character. */
  end: Position;
}

/**
 * Reads the text of a range the way the server joins continued lines.
 * Null when the range holds a line end that no backslash continues.
 */
function joinLines(range: Range, text: string): Joined | null {
  const chars: string[] = [];
  const positions: Position[] = [];
  let { line, character } = range.start;
  for (let offset = range.start.offset; offset < range.end.offset; offset++) {
    const ch = text[offset];
    if (ch === undefined) return null;
    if (ch !== "\n") {
      chars.push(ch);
      positions.push({ line, character, offset });
      character++;
      continue;
    }
    // The server drops one carriage return, then the backslash before it.
    if (chars.at(-1) === "\r") {
      chars.pop();
      positions.pop();
    }
    if (chars.pop() !== "\\") return null;
    positions.pop();
    line++;
    character = 0;
  }
  return { text: chars.join(""), positions, end: range.end };
}

/** The text of an argument as written (`raw`), with the place of each of its characters. */
function rawPositions(argument: Argument, text?: string): Joined | null {
  const { range, raw } = argument;
  if (range.start.line !== range.end.line) {
    if (text === undefined) return null;
    const joined = joinLines(range, text);
    return joined && joined.text === raw ? joined : null;
  }
  if (range.end.offset - range.start.offset !== raw.length) return null;
  const positions: Position[] = [];
  for (let i = 0; i < raw.length; i++) positions.push(shift(range.start, i));
  return { text: raw, positions, end: range.end };
}

/**
 * Where each character of an argument's value stands in the file: one place
 * per character of `argument.value`, and one more for the end of the value
 * (before the closing quote, when there is one).
 *
 * It follows the escapes the server resolves: `\\` anywhere, and inside
 * quotes a backslash before the same quote. An escape counts as one
 * character that starts at its backslash.
 *
 * For an argument that is continued over more than one line, pass the text
 * of the file (`document.text`); without it such an argument gives null.
 * Null also when the text and the value do not fit together, which should
 * not happen for an argument the parser made.
 *
 *     // "a \"b\"" has the value: a "b"
 *     valuePositions(arg)[2]   // the place of the first backslash
 */
export function valuePositions(
  argument: Argument,
  text?: string,
): Position[] | null {
  const written = rawPositions(argument, text);
  if (!written) return null;
  const { quote } = argument;
  const raw = written.text;
  const stop = raw.length - (quote !== null && argument.closed ? 1 : 0);
  const at = (index: number): Position =>
    written.positions[index] ?? written.end;
  const found: Position[] = [];
  let value = "";
  let index = quote === null ? 0 : 1;
  while (index < stop) {
    found.push(at(index));
    const next = index + 1 < stop ? raw[index + 1] : undefined;
    const escape =
      raw[index] === "\\" &&
      (next === "\\" || (quote !== null && next === quote));
    if (escape) index++;
    value += raw[index];
    index++;
  }
  found.push(at(stop));
  // A template tag is kept as written, escapes and all. The check catches that.
  return value === argument.value ? found : null;
}

/**
 * `valuePositions` of the argument asked about last. A rule that places
 * every variable of one long value asks many times in a row, and a walk
 * over the value for each would cost the square of its length.
 */
let lastPlaced: {
  argument: Argument;
  text: string | undefined;
  positions: Position[] | null;
} | null = null;

function positionsOf(argument: Argument, text?: string): Position[] | null {
  if (lastPlaced?.argument !== argument || lastPlaced.text !== text) {
    const positions = valuePositions(argument, text);
    lastPlaced = { argument, text, positions };
  }
  return lastPlaced.positions;
}

/**
 * The place in the file of a part of an argument's value, so a rule can
 * underline one `%{VAR}e` instead of the whole argument.
 *
 * `start` and `end` count characters of `argument.value` and are clamped to
 * it. Escapes are followed (see `valuePositions`). Pass the text of the
 * file to also map an argument that is continued over several lines. When
 * the part cannot be found, the range of the whole argument is returned;
 * use `exactRangeWithin` when that must not happen, as for a text edit.
 *
 *     const arg = directive.args[2];          // "a %{X}e"
 *     rangeWithin(arg, 2, 7);                 // the range of %{X}e
 */
export function rangeWithin(
  argument: Argument,
  start: number,
  end: number,
  text?: string,
): Range {
  const positions = positionsOf(argument, text);
  if (!positions) return argument.range;
  const last = positions.length - 1;
  const from = Math.max(0, Math.min(start, last));
  const to = Math.max(from, Math.min(end, last));
  return { start: positions[from]!, end: positions[to]! };
}

/**
 * The same as `rangeWithin`, but null when the part cannot be placed
 * exactly: `start` or `end` lies outside the value, or the argument cannot
 * be mapped. A fix that replaces text must use this one.
 */
export function exactRangeWithin(
  argument: Argument,
  start: number,
  end: number,
  text?: string,
): Range | null {
  const positions = positionsOf(argument, text);
  if (!positions) return null;
  const from = positions[start];
  const to = positions[end];
  if (!from || !to || start > end) return null;
  return { start: from, end: to };
}

/** The arguments of a line as `rawArgsRange` needs them: on one line, continued, or null when they do not fit the text. */
type PlacedRawArgs = "one line" | NonNullable<ReturnType<typeof joinLines>>;

/** The line `rawArgsRange` was asked about last, checked once for the same reason as `lastPlaced`. */
let lastRaw: {
  argsRange: Range;
  rawArgs: string;
  text: string;
  placed: PlacedRawArgs | null;
} | null = null;

function placeRawArgs(
  argsRange: Range,
  rawArgs: string,
  text: string,
): PlacedRawArgs | null {
  if (argsRange.start.line === argsRange.end.line) {
    const written = text.slice(argsRange.start.offset, argsRange.end.offset);
    return written === rawArgs ? "one line" : null;
  }
  const joined = joinLines(argsRange, text);
  return joined && joined.text === rawArgs ? joined : null;
}

/**
 * The place in the file of a part of `rawArgs` of a directive or section,
 * counted in characters of `rawArgs`. It follows continued lines. Null when
 * the text of the range and `rawArgs` do not fit together.
 */
export function rawArgsRange(
  node: { rawArgs: string; argsRange: Range },
  start: number,
  end: number,
  text: string,
): Range | null {
  const { argsRange, rawArgs } = node;
  if (start < 0 || end > rawArgs.length || start > end) return null;
  if (
    lastRaw?.argsRange !== argsRange ||
    lastRaw.rawArgs !== rawArgs ||
    lastRaw.text !== text
  ) {
    const placed = placeRawArgs(argsRange, rawArgs, text);
    lastRaw = { argsRange, rawArgs, text, placed };
  }
  const { placed } = lastRaw;
  if (placed === null) return null;
  if (placed === "one line") {
    return {
      start: shift(argsRange.start, start),
      end: shift(argsRange.start, end),
    };
  }
  const at = (index: number): Position | undefined =>
    index === rawArgs.length ? placed.end : placed.positions[index];
  const from = at(start);
  const to = at(end);
  return from && to ? { start: from, end: to } : null;
}
