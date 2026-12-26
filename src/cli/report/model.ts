/** What every output format is given: the findings of one run, file by file. */
import type { Range } from "../../core/ast.ts";
import type { Diagnostic, Severity } from "../../core/diagnostic.ts";
import type { Failure } from "../discover.ts";
import { PROGRAM } from "../io.ts";

export interface FileReport {
  /** The file as shown to the user. */
  file: string;
  /** In the order of the text. */
  diagnostics: Diagnostic[];
}

/** A rule that failed on a file: a bug of the tool. Its findings for the file are missing. */
export interface RuleCrash {
  /** The file as shown to the user. */
  file: string;
  rule: string;
  /** What the rule threw, as text. */
  detail: string;
}

/** The sentence for a crash, the same in every place it is reported. */
export const crashMessage = ({ file, rule, detail }: RuleCrash): string =>
  `Bug in ${PROGRAM}: the rule "${rule}" crashed on ${file} (${detail}). Its findings are missing; the other rules ran. Please report this.`;

export interface LintRun {
  /** One entry for every file that was checked, also those with no findings. */
  reports: FileReport[];
  /** Paths that could not be checked. */
  failures: Failure[];
  /** Rules that crashed. The files they crashed on are in `reports` all the same. */
  crashes: RuleCrash[];
}

/**
 * A report as the pieces it is written in, one for each finding or so. A
 * report is never put together as one text by the command: the report of a
 * large run is longer than a string can be, and the pieces let the writer
 * wait for a slow reader in between.
 */
export type Pieces = Iterable<string>;

/** A whole report as one text, for tests and for short reports. */
export const inOneText = (pieces: Pieces): string => [...pieces].join("");

/**
 * The value as JSON with two spaces of indentation, for a place `depth`
 * levels deep in a document. A piece that is written this way and put in
 * that place gives the text `JSON.stringify(document, null, 2)` gives.
 *
 * `##[` is written as `#\u0023[`, which a JSON reader takes for the same
 * text. GitHub Actions runs `##[name]` as a command wherever it stands in a
 * line of the log, and a report is printed into that log.
 */
export function jsonAt(value: unknown, depth: number): string {
  return JSON.stringify(value, null, 2)
    .replaceAll("\n", `\n${"  ".repeat(depth)}`)
    .replaceAll("##[", String.raw`#\u0023[`);
}

/**
 * A JSON list item by item, for a place `depth` levels deep. The items are
 * made one at a time, so a list of any length never has to be one string.
 */
export function* jsonList(items: Iterable<unknown>, depth: number): Pieces {
  const indent = "  ".repeat(depth + 1);
  let empty = true;
  for (const item of items) {
    yield `${empty ? "[" : ","}\n${indent}${jsonAt(item, depth + 1)}`;
    empty = false;
  }
  yield empty ? "[]" : `\n${"  ".repeat(depth)}]`;
}

export interface Counts {
  errors: number;
  warnings: number;
  information: number;
  hints: number;
}

const COUNT_KEY: Readonly<Record<Severity, keyof Counts>> = {
  error: "errors",
  warning: "warnings",
  information: "information",
  hint: "hints",
};

export function countFindings(reports: readonly FileReport[]): Counts {
  const counts: Counts = { errors: 0, warnings: 0, information: 0, hints: 0 };
  for (const { diagnostics } of reports) {
    for (const { severity } of diagnostics) counts[COUNT_KEY[severity]] += 1;
  }
  return counts;
}

/** A place in a file as people count: lines and columns start at 1. */
export interface Place {
  line: number;
  column: number;
}

export interface PlaceRange {
  start: Place;
  /** The place just after the last character. */
  end: Place;
}

/**
 * The parser counts from 0, people from 1. A column counts UTF-16 code
 * units, as editors do, so a tab is one column.
 */
export function toPlaces(range: Range): PlaceRange {
  return {
    start: { line: range.start.line + 1, column: range.start.character + 1 },
    end: { line: range.end.line + 1, column: range.end.character + 1 },
  };
}
