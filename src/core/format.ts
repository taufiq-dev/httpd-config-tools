/**
 * The formatter. It changes whitespace only, and only where httpd does not
 * care about it:
 *
 * - the first line of every statement, comment, section tag and template
 *   line is indented by its nesting depth;
 * - spaces and tabs at the end of a line are removed, unless a backslash
 *   stands before them (removing them would join the next line);
 * - three or more blank lines in a row become two, blank lines at the end
 *   of the file are dropped, and the last line gets a line ending.
 *
 * Left exactly as they are: lines that continue a statement after a
 * backslash, code bodies, switched-off regions and the inside of a template
 * comment of several lines (see `format/frozen.ts`), a last line that ends
 * in a backslash with no line ending, and every line ending (LF or CRLF,
 * line by line).
 *
 * It refuses, and returns the input with the reason, when:
 *
 * - the `indent` option holds anything but spaces and tabs;
 * - the text has a NUL character (httpd cuts the line there);
 * - the nesting depth cannot be trusted: a section is never closed, a
 *   closing tag closes nothing or has the wrong name, a tag with arguments
 *   has no `>`, or a section has no name. This holds inside `<IfModule>`
 *   and `<Macro>` as well, where httpd itself may accept such text;
 * - sections are nested more than `MAX_DEPTH` levels deep;
 * - the end of a code body (`<Perl>`, the mod_lua blocks) is not certain;
 * - the parser and the formatter's own line rules do not agree on which
 *   lines a backslash joins;
 * - the result, read again, is not the same configuration as the input.
 *
 * The last two are safety nets and should never fire.
 */
import { walk, type Position, type ProblemCode, type Range } from "./ast.ts";
import { findFrozenLines } from "./format/frozen.ts";
import type { PhysicalLine } from "./format/lines.ts";
import {
  firstJoinDisagreement,
  readText,
  type Reading,
} from "./format/reading.ts";
import { differenceBetween } from "./format/safety.ts";
import { resolveTemplates } from "./lint.ts";

export interface FormatOptions {
  /** The text of one indent level: spaces or a tab. Default four spaces. */
  indent?: string;
  /** Read `{{...}}` as template tags. "auto" (the default) decides from the text. */
  templates?: boolean | "auto";
}

/** One change to the text. Offsets and positions are those of the input. */
export interface FormatEdit {
  range: Range;
  newText: string;
}

export interface FormatResult {
  /** The formatted text; the input unchanged when `refused` is set. */
  text: string;
  changed: boolean;
  /** Why the formatter left the text alone, when it did. */
  refused?: string;
  /**
   * The same change as small edits for an editor, at most one per line, in
   * the order of the text. Empty when nothing changed.
   */
  edits?: FormatEdit[];
}

/**
 * The deepest nesting that is formatted. No configuration written by a
 * person comes near it. The indentation of such a file grows with the square
 * of the depth: 1,000 levels make 4 MB of spaces, 10,000 levels 400 MB, and
 * at 30,000 the text no longer fits in a string.
 */
const MAX_DEPTH = 1000;

const DEFAULT_INDENT = "    ";
const BYTE_ORDER_MARK = "\uFEFF";

/**
 * Parser findings after which the nesting depth cannot be trusted. A quote
 * that is never closed is not one of them: httpd reads it to the end of the
 * line and the depth stays right.
 */
const UNSAFE_PROBLEMS: ReadonlySet<ProblemCode> = new Set<ProblemCode>([
  "unclosed-section",
  "stray-closing-tag",
  "mismatched-closing-tag",
  "missing-closing-bracket",
  "empty-section-name",
]);

const isSpaceOrTab = (ch: string | undefined): boolean =>
  ch === " " || ch === "\t";

/**
 * Why the parser's nesting depth cannot be trusted, or null when it can.
 *
 * The parser stays silent where httpd may accept the text: a section left
 * open inside `<IfModule>`, tags that do not fit inside `<Macro>` or after a
 * macro that opens sections for its user. The depth is a guess there all the
 * same, so the tree is checked too: every section must have its closing tag
 * and every closing tag must close a section.
 */
function nestingDoubt({ document, logicalOfLine }: Reading): string | null {
  const problem = document.problems.find((found) =>
    UNSAFE_PROBLEMS.has(found.code),
  );
  if (problem) {
    return `Line ${problem.range.start.line + 1}: ${problem.message}`;
  }
  const closingLines = new Set<number>();
  for (const node of walk(document.nodes)) {
    if (node.type !== "section") continue;
    if (!node.closeRange) {
      return `Line ${node.openRange.start.line + 1}: <${node.name}> was not closed.`;
    }
    // A variable on the line may bring the ">" with it.
    if (
      node.args.length > 0 &&
      !node.closingBracket &&
      !node.args.some((arg) => arg.variables)
    ) {
      return `Line ${node.openRange.start.line + 1}: <${node.name}> directive is missing its closing ">".`;
    }
    closingLines.add(logicalOfLine[node.closeRange.start.line]!);
  }
  const stray = document.lines.findIndex(
    (line, index) =>
      line.kind === "section-close" && !closingLines.has(logicalOfLine[index]!),
  );
  return stray === -1
    ? null
    : `Line ${stray + 1}: this closing tag does not close a section.`;
}

function withoutIndent(content: string): string {
  let start = 0;
  while (isSpaceOrTab(content[start])) start++;
  return content.slice(start);
}

/**
 * Removes spaces and tabs at the end of a line. They stay when a backslash
 * stands before them: `x \` followed by a space is an ordinary line, and
 * without the space httpd would join the next line to it.
 */
function withoutTrailingSpace(content: string): string {
  let end = content.length;
  while (end > 0 && isSpaceOrTab(content[end - 1])) end--;
  const trimmed = content.slice(0, end);
  // A carriage return that would come to stand at the end of the line is
  // kept apart from it too: next to the line feed it would turn into a part
  // of the line ending.
  return trimmed.endsWith("\\") || trimmed.endsWith("\r") ? content : trimmed;
}

/** What each physical line becomes: its new text with line ending, or null when the line is removed. */
function rewriteLines(
  reading: Reading,
  frozen: readonly boolean[],
  indent: string,
): (string | null)[] {
  const { document, lines, logical, logicalOfLine } = reading;
  const last = lines.length - 1;
  const kindOf = (index: number) => document.lines[index]!.kind;
  const endsInLiteralBackslash =
    logical[logicalOfLine[last]!]!.endsInLiteralBackslash;

  const indents: string[] = [];
  const indentFor = (depth: number): string =>
    (indents[depth] ??= indent.repeat(depth));

  const newContent = (line: PhysicalLine, index: number): string => {
    if (frozen[index] || kindOf(index) === "continuation") return line.content;
    // Even a changed length is not safe here: httpd drops a last line with
    // no line ending when it has one of a few exact lengths.
    if (index === last && endsInLiteralBackslash) return line.content;
    if (kindOf(index) === "blank") return withoutTrailingSpace(line.content);
    const rest = withoutIndent(line.content);
    // A byte-order mark after spaces is part of the first word. Moved to the
    // very start of the text it would look like the mark of the file, which
    // editors take away, so the spaces before it stay.
    const start =
      index === 0 && rest.startsWith(BYTE_ORDER_MARK)
        ? line.content.slice(0, line.content.length - rest.length)
        : indentFor(document.lines[index]!.depth);
    return start + withoutTrailingSpace(rest);
  };

  // A blank line that holds a form feed or other rare whitespace was put
  // there on purpose (a page break), so it is never removed.
  const removable = (index: number): boolean =>
    !frozen[index] &&
    kindOf(index) === "blank" &&
    /^[ \t]*$/.test(lines[index]!.content);

  let lastKept = last;
  while (lastKept >= 0 && removable(lastKept)) lastKept--;

  let blankRun = 0;
  return lines.map((line, index) => {
    if (index > lastKept) return null;
    blankRun = removable(index) ? blankRun + 1 : 0;
    if (blankRun > 2) return null;
    const content = newContent(line, index);
    if (index < last) return content + line.eol;
    // The last line of the text. It gets a line ending unless that would
    // change what it means or it is frozen. After a carriage return a line
    // feed would not be a new line ending: the two would be read as one, and
    // the carriage return would stop being text of the line.
    const complete =
      content === "" ||
      frozen[index] ||
      endsInLiteralBackslash ||
      content.endsWith("\r");
    return complete ? content : content + (lines[last - 1]?.eol ?? "\n");
  });
}

/** The smallest edit that turns `before` into `after`, both being the text of line `index` with its line ending. */
function lineEdit(
  line: PhysicalLine,
  index: number,
  before: string,
  after: string,
): FormatEdit {
  const shorter = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < shorter && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < shorter - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }
  const position = (inLine: number): Position =>
    inLine === before.length && line.eol !== ""
      ? { line: index + 1, character: 0, offset: line.start + inLine }
      : { line: index, character: inLine, offset: line.start + inLine };
  return {
    range: {
      start: position(prefix),
      end: position(before.length - suffix),
    },
    newText: after.slice(prefix, after.length - suffix),
  };
}

export function format(
  text: string,
  options: FormatOptions = {},
): FormatResult {
  const refuse = (refused: string): FormatResult => ({
    text,
    changed: false,
    refused,
    edits: [],
  });

  const indent = options.indent ?? DEFAULT_INDENT;
  if (!/^[ \t]*$/.test(indent)) {
    return refuse("The indent option may hold only spaces and tabs.");
  }
  const nul = text.indexOf("\0");
  if (nul !== -1) {
    const line = text.slice(0, nul).split("\n").length;
    return refuse(
      `Line ${line}: there is a NUL character here, and httpd cuts the line at it. Nothing was changed.`,
    );
  }

  const templates = resolveTemplates(text, options.templates);
  const before = readText(text, templates);

  const disagreement = firstJoinDisagreement(before);
  if (disagreement !== -1) {
    return refuse(
      `Line ${disagreement + 1}: it is not certain which lines the backslash here joins. Nothing was changed.`,
    );
  }
  // The depth of an opening tag is the number of sections around it.
  const tooDeep = before.document.lines.findIndex(
    (line) => line.kind === "section-open" && line.depth >= MAX_DEPTH,
  );
  if (tooDeep !== -1) {
    return refuse(
      `Line ${tooDeep + 1}: the sections are nested more than ${MAX_DEPTH} levels deep here, so nothing was changed.`,
    );
  }
  const doubt = nestingDoubt(before);
  if (doubt !== null) {
    return refuse(
      `${doubt} The nesting is not certain, so nothing was changed.`,
    );
  }
  const { frozen, refused } = findFrozenLines(
    before.document,
    before.lines,
    before.logical,
    before.logicalOfLine,
  );
  if (refused !== undefined) return refuse(refused);

  const rewritten = rewriteLines(before, frozen, indent);
  const edits: FormatEdit[] = [];
  before.lines.forEach((line, index) => {
    const was = line.content + line.eol;
    const now = rewritten[index] ?? "";
    if (was !== now) edits.push(lineEdit(line, index, was, now));
  });
  if (edits.length === 0) return { text, changed: false, edits };

  const result = rewritten.map((line) => line ?? "").join("");
  const difference = differenceBetween(before, readText(result, templates));
  if (difference !== null) {
    return refuse(
      `The formatter stopped itself: ${difference}. Nothing was changed. This is a fault in the formatter, please report it.`,
    );
  }
  return { text: result, changed: true, edits };
}
