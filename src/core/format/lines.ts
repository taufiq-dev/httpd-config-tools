/**
 * Lines as httpd reads them.
 *
 * The formatter changes physical lines, but it has to know which of them
 * httpd joins into one statement. This file holds its own copy of that rule
 * (`ap_cfg_getline_core` in the httpd source), written apart from the parser,
 * so that the two can be checked against each other.
 */

export interface PhysicalLine {
  /** Offset of the line's first character in the text. */
  start: number;
  /** The line without its line ending. */
  content: string;
  /** Empty for a last line that has no line feed after it. */
  eol: "" | "\n" | "\r\n";
}

/** One statement as httpd sees it: one or more physical lines joined at backslashes. */
export interface LogicalLine {
  /** Index of its first physical line. */
  first: number;
  /** Index of its last physical line. */
  last: number;
  /** The joined text without the whitespace around it. This is all httpd goes on to read. */
  text: string;
  /**
   * True when the file ends right after a backslash of this line, so the
   * backslash is kept as text. A line feed added after it would turn it into
   * a join with the next line.
   */
  endsInLiteralBackslash: boolean;
}

const TAB = 9;
const CARRIAGE_RETURN = 13;
const SPACE = 32;

/** httpd's whitespace: space, tab, line feed, vertical tab, form feed, carriage return. Nothing else. */
export function isSpaceCode(code: number): boolean {
  return code === SPACE || (code >= TAB && code <= CARRIAGE_RETURN);
}

/** `String.prototype.trim` would also remove no-break spaces and a byte order mark, which httpd keeps. */
export function trimSpace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isSpaceCode(text.charCodeAt(start))) start++;
  while (end > start && isSpaceCode(text.charCodeAt(end - 1))) end--;
  return text.slice(start, end);
}

/**
 * True when a line feed right after `text` makes httpd join the next line:
 * the text ends in a backslash, or in a backslash and one carriage return.
 */
export function joinsNextLine(text: string): boolean {
  let end = text.length;
  if (end > 0 && text.charCodeAt(end - 1) === CARRIAGE_RETURN) end--;
  return end > 0 && text[end - 1] === "\\";
}

/**
 * Splits at line feeds only, as httpd does. A carriage return counts as part
 * of the line ending only when it sits right before the line feed. The last
 * entry is the text after the last line feed, which may be empty, so there is
 * always one entry more than there are line feeds.
 */
export function splitLines(text: string): PhysicalLine[] {
  const lines: PhysicalLine[] = [];
  let start = 0;
  for (;;) {
    const feed = text.indexOf("\n", start);
    if (feed === -1) {
      lines.push({ start, content: text.slice(start), eol: "" });
      return lines;
    }
    const crlf = feed > start && text.charCodeAt(feed - 1) === CARRIAGE_RETURN;
    lines.push({
      start,
      content: text.slice(start, crlf ? feed - 1 : feed),
      eol: crlf ? "\r\n" : "\n",
    });
    start = feed + 1;
  }
}

/** The last two characters of a text kept in pieces that are not empty. */
function endOfPieces(pieces: readonly string[]): string {
  const last = pieces.at(-1) ?? "";
  return last.length > 1
    ? last.slice(-2)
    : (pieces.at(-2)?.slice(-1) ?? "") + last;
}

/** Removes the last `count` characters of a text kept in pieces. */
function cutEnd(pieces: string[], count: number): void {
  while (count > 0) {
    const last = pieces.pop();
    if (last === undefined) return;
    if (last.length > count) pieces.push(last.slice(0, -count));
    count -= last.length;
  }
}

/**
 * Groups physical lines into the statements httpd reads.
 *
 * httpd tests the text gathered so far for the statement, not the line it
 * just read. So a backslash left over from `a\\` is used up by an empty line
 * that follows, and the line after that is joined too.
 */
export function joinLines(lines: readonly PhysicalLine[]): LogicalLine[] {
  const logical: LogicalLine[] = [];
  let index = 0;
  while (index < lines.length) {
    const first = index;
    // The gathered text in pieces, none of them empty. Looking at the end of
    // one string that grows line by line costs the square of its length.
    const pieces: string[] = [];
    let atEndOfFile = false;
    for (;;) {
      const line = lines[index]!;
      index++;
      const piece = line.eol === "\r\n" ? `${line.content}\r` : line.content;
      if (piece !== "") pieces.push(piece);
      if (line.eol === "") {
        atEndOfFile = true;
        break;
      }
      const end = endOfPieces(pieces);
      if (!joinsNextLine(end) || index >= lines.length) break;
      cutEnd(pieces, end.endsWith("\r") ? 2 : 1);
    }
    logical.push({
      first,
      last: index - 1,
      text: trimSpace(pieces.join("")),
      endsInLiteralBackslash: atEndOfFile && joinsNextLine(endOfPieces(pieces)),
    });
  }
  return logical;
}

/** For every physical line, the index of the logical line it belongs to. */
export function logicalIndexOfLines(
  logical: readonly LogicalLine[],
  lineCount: number,
): number[] {
  const owner = Array.from<number>({ length: lineCount }).fill(0);
  logical.forEach((line, index) => {
    for (let at = line.first; at <= line.last; at++) owner[at] = index;
  });
  return owner;
}
