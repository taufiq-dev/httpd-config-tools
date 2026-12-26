/** Small helpers the structure rules share. */
import type { Tri } from "../../analysis/index.ts";
import type {
  Argument,
  Directive,
  Document,
  Position,
  Range,
  Section,
  TrailingText,
} from "../../ast.ts";
import type { ArgsKind, Catalog, CatalogDirective } from "../../catalog.ts";
import type { Fix, FixApplicability, Severity } from "../../diagnostic.ts";

export const MANUAL = "https://httpd.apache.org/docs/2.4/";

/** The page that says how the server reads a line: continuation, comments, quotes. */
export const SYNTAX_URL = `${MANUAL}configuring.html#syntax`;

/**
 * Space characters the server does not take as a space: the no-break space
 * and its relatives. A word that holds one is read as one word.
 */
export const ODD_SPACE = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/;

/** How many no-break spaces, or relatives of it, the name starts with. */
export function leadingOddSpaces(name: string): number {
  let count = 0;
  while (count < name.length && ODD_SPACE.test(name[count]!)) count++;
  return count;
}

/** True when the name starts with a no-break space or one of its relatives. */
export const startsWithOddSpace = (name: string): boolean =>
  leadingOddSpaces(name) > 0;

/** How to name such a character in a message. */
export function oddSpaceName(character: string): string {
  if (character === "\u00a0") return "a no-break space";
  const code = character.charCodeAt(0).toString(16).toUpperCase();
  return `an unusual space character (U+${code.padStart(4, "0")})`;
}

type FileKind = "server" | "htaccess";

/**
 * What a line the server cannot read costs, as a sentence. The server
 * config is read at the start, a `.htaccess` file at each request. `live`
 * says whether the server reads the line: "unknown" is for a line in a
 * section it may skip (`<IfDefine>`).
 */
export const refuses = (fileKind: FileKind, live: Tri = "yes"): string =>
  fileKind === "htaccess"
    ? `Every request for this folder fails with an error 500${live === "unknown" ? " if the server reads this section" : ""}.`
    : `The server refuses to start${live === "unknown" ? " if it reads this section" : ""}.`;

/** The same as the end of a sentence that starts with "The server ... and". */
export const andRefuses = (fileKind: FileKind, live: Tri = "yes"): string =>
  (fileKind === "htaccess"
    ? "answers every request for this folder with an error 500"
    : "refuses to start") +
  (live === "unknown" ? " if it reads this section" : "");

/** True when the name is final: no template tag, no `${...}`, not empty. */
export function nameIsFixed(node: Directive | Section): boolean {
  return (
    node.name !== "" &&
    node.nameVariables === undefined &&
    !node.name.includes("{{")
  );
}

/** True when every argument is final, so words can be counted and compared. */
export function argsAreFixed(node: Directive | Section): boolean {
  return node.args.every(
    (arg) => !arg.templated && arg.variables === undefined,
  );
}

/**
 * An error is certain only when the server is sure to read the line. Inside
 * a section that may be skipped (`<IfDefine>`), it is a warning.
 */
export function unlessSkipped(severity: Severity, live: Tri): Severity {
  return severity === "error" && live === "unknown" ? "warning" : severity;
}

/**
 * True when a word holds a name that a build or deploy step fills in:
 * `@NAME@`, `__NAME__` or `%NAME%`. What the server reads there is not known.
 */
export const isFilledInLater = (word: string): boolean =>
  /@[A-Za-z][\w.-]*@|__[A-Za-z]\w*?__|%[A-Za-z]\w*%/.test(word);

/** The catalog entries for the node's name that are of the node's kind. */
export function entriesFor(
  catalog: Catalog,
  node: Directive | Section,
): CatalogDirective[] {
  const wantSection = node.type === "section";
  return catalog
    .definitions(node.name)
    .filter((entry) => entry.section === wantSection);
}

/**
 * How the server counts the arguments, when every module that defines the
 * name agrees. Null when they differ, the table has no entry, or the name
 * is one the server only knows to refuse.
 */
export function argsKindOf(
  entries: readonly CatalogDirective[],
): ArgsKind | null {
  const first = entries[0];
  if (!first || first.args === null) return null;
  if (entries.some((entry) => entry.args !== first.args || entry.removed)) {
    return null;
  }
  return first.args;
}

/**
 * The node's name the way the user would point at it: `<Name>` for a
 * section. A directive name with a space in it, which only quotes can
 * give, is shown in quotes so that the message can be read.
 */
export function shown(node: Directive | Section): string {
  if (node.type === "section") return `<${node.name}>`;
  return /\s/.test(node.name) ? `"${node.name}"` : node.name;
}

/**
 * A fact about the place inside a section that follows from the same fact
 * about the place the section stands in: `step` gives the one from the
 * other, and `top` is the fact at the top level of the file.
 *
 * The answer for a section is worked out once and kept. That makes a walk
 * over a whole file cost one step per section, however deep the file
 * nests, where a list of the sections around every place would cost the
 * square of the depth. The work is a loop, not a function that calls
 * itself: a file may nest tens of thousands of sections.
 */
export function downTheSections<T>(
  top: T,
  step: (outer: T, section: Section) => T,
): (section: Section | null) => T {
  const known = new WeakMap<Section, T>();
  return (section) => {
    const pending: Section[] = [];
    let fact = top;
    for (let at = section; at; at = at.parent) {
      if (known.has(at)) {
        fact = known.get(at)!;
        break;
      }
      pending.push(at);
    }
    for (let index = pending.length - 1; index >= 0; index--) {
      fact = step(fact, pending[index]!);
      known.set(pending[index]!, fact);
    }
    return fact;
  };
}

export function spanOf(from: Range, to: Range): Range {
  return { start: from.start, end: to.end };
}

/** The range that covers the arguments from index `from` to the last one. */
export function argsFrom(args: readonly Argument[], from: number): Range {
  return spanOf(args[from]!.range, args[args.length - 1]!.range);
}

export function textOf(document: Document, range: Range): string {
  return document.text.slice(range.start.offset, range.end.offset);
}

const CONFLICT_MARKER = /(?:<{7}|\|{7}|={7}|>{7})(?![^ \t\r\n])/y;

/**
 * True when one of the lines git puts around the two sides of a merge
 * conflict starts at the offset: seven times "<", "|", "=" or ">", and then
 * a space or nothing. unknown-directive reports such a line in words that
 * fit; every other rule about names and tags leaves it alone.
 */
export function conflictMarkerAt(document: Document, offset: number): boolean {
  CONFLICT_MARKER.lastIndex = offset;
  return CONFLICT_MARKER.test(document.text);
}

/** The start of the line a position is on. */
export function lineStart(position: Position): Position {
  return {
    line: position.line,
    character: 0,
    offset: position.offset - position.character,
  };
}

export function emptyRangeAt(position: Position): Range {
  return { start: position, end: position };
}

/** The line ending the file uses, for text a fix adds. */
export function lineEnding(document: Document): string {
  return document.text.includes("\r\n") ? "\r\n" : "\n";
}

/** A list in a sentence: "a", "a or b", "a, b or c". */
export function orList(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/**
 * A fix that moves text written after something on a line to a line of its
 * own above it, with the same indentation. Null when the layout is not the
 * plain one: the statement must start its line and the text must be on that
 * same line.
 *
 *     Timeout 5 # five seconds        # five seconds
 *                               =>    Timeout 5
 *
 * The caller says whether the fix is safe: it is where the server ignores
 * or refuses the text, and not where it reads the text as arguments that
 * the line may need.
 */
export function moveToOwnLine(
  document: Document,
  statementStart: Position,
  removeFrom: Position,
  moved: TrailingText,
  applicability: FixApplicability,
): Fix | null {
  if (moved.range.start.line !== statementStart.line) return null;
  if (moved.range.end.line !== statementStart.line) return null;
  const start = lineStart(statementStart);
  const indent = document.text.slice(start.offset, statementStart.offset);
  if (/\S/.test(indent)) return null;
  // At the end of a line of its own the backslash would take the next line.
  if (moved.text.endsWith("\\")) return null;
  return {
    title: "Move the comment to its own line",
    applicability,
    edits: [
      {
        range: emptyRangeAt(start),
        newText: indent + moved.text + lineEnding(document),
      },
      { range: { start: removeFrom, end: moved.range.end }, newText: "" },
    ],
  };
}
