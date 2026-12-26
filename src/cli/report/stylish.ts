/** The report for people: findings grouped by file, then one summary line. */
import type { Severity } from "../../core/diagnostic.ts";
import { safeFix } from "../fix.ts";
import { plural, printable, printableName } from "../io.ts";
import {
  countFindings,
  inOneText,
  toPlaces,
  type LintRun,
  type Pieces,
} from "./model.ts";

export interface StylishOptions {
  color: boolean;
  /** Say how many findings `--fix` can repair. Off when `--fix` has just run. */
  fixHint: boolean;
}

const LABEL: Readonly<Record<Severity, string>> = {
  error: "error",
  warning: "warning",
  information: "info",
  hint: "hint",
};

const RED = 31;
const GREEN = 32;
const YELLOW = 33;
const BLUE = 34;

const SEVERITY_COLOR: Readonly<Record<Severity, number | "dim">> = {
  error: RED,
  warning: YELLOW,
  information: BLUE,
  hint: "dim",
};

interface Paint {
  color(text: string, code: number | "dim"): string;
  bold(text: string): string;
  underline(text: string): string;
}

const PLAIN: Paint = {
  color: (text) => text,
  bold: (text) => text,
  underline: (text) => text,
};

const ANSI: Paint = {
  color: (text, code) =>
    code === "dim"
      ? `\u001B[2m${text}\u001B[22m`
      : `\u001B[${code}m${text}\u001B[39m`,
  bold: (text) => `\u001B[1m${text}\u001B[22m`,
  underline: (text) => `\u001B[4m${text}\u001B[24m`,
};

/** "1 error", "1 error and 2 warnings", "1 error, 2 warnings and 1 hint". */
function inWords(parts: string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

function summary(run: LintRun, fixHint: boolean, paint: Paint): string {
  const files = run.reports.length;
  const counts = countFindings(run.reports);
  const parts = [
    counts.errors > 0 ? plural(counts.errors, "error") : "",
    counts.warnings > 0 ? plural(counts.warnings, "warning") : "",
    counts.information > 0 ? `${counts.information} info` : "",
    counts.hints > 0 ? plural(counts.hints, "hint") : "",
  ].filter(Boolean);
  // A rule that crashed left findings out, so the count is not the whole
  // truth and "No problems" must not stand alone and green.
  const crashedRules = new Set(run.crashes.map((crash) => crash.rule)).size;
  const crashed =
    crashedRules === 0
      ? ""
      : `${plural(crashedRules, "rule")} crashed. The report is not complete.`;
  if (parts.length === 0) {
    const clean = `No problems in ${plural(files, "file")}`;
    return crashed === ""
      ? paint.color(`${clean}.`, GREEN)
      : paint.bold(paint.color(`${clean}, but ${crashed}`, RED));
  }
  let withFindings = 0;
  let fixable = 0;
  for (const { diagnostics } of run.reports) {
    if (diagnostics.length > 0) withFindings += 1;
    for (const diagnostic of diagnostics) {
      if (safeFix(diagnostic) !== undefined) fixable += 1;
    }
  }
  const main = `${inWords(parts)} in ${withFindings} of ${plural(files, "file")}.`;
  const hint =
    fixHint && fixable > 0 ? ` ${fixable} can be repaired with --fix.` : "";
  const code = counts.errors > 0 ? RED : counts.warnings > 0 ? YELLOW : BLUE;
  return (
    paint.bold(paint.color(main, code)) +
    hint +
    (crashed === "" ? "" : ` ${crashed}`)
  );
}

/**
 * A message on one line: each line break, with the blank characters around
 * it, becomes one space. The lines are cut apart and trimmed one by one. A
 * pattern such as `\s*\n\s*` does the same, but on a message with a long
 * run of spaces and no line break it takes the square of the length.
 */
export function onOneLine(message: string): string {
  if (!message.includes("\n")) return message;
  const lines = message.split("\n");
  const last = lines.length - 1;
  return lines
    .map((line, index) => {
      const start = index === 0 ? line : line.trimStart();
      return index === last ? start : start.trimEnd();
    })
    .join(" ");
}

/** The report line by line. */
export function* stylishPieces(run: LintRun, options: StylishOptions): Pieces {
  const paint = options.color ? ANSI : PLAIN;
  // Blocks have one empty line between them.
  let between = "";
  for (const { file, diagnostics } of run.reports) {
    if (diagnostics.length === 0) continue;
    let whereWidth = 0;
    let labelWidth = 0;
    for (const { range, severity } of diagnostics) {
      const { start } = toPlaces(range);
      whereWidth = Math.max(whereWidth, `${start.line}:${start.column}`.length);
      labelWidth = Math.max(labelWidth, LABEL[severity].length);
    }
    // The name starts a line, and the name is not the tool's own.
    yield `${between}${paint.underline(printableName(file))}\n`;
    between = "\n";
    for (const { range, severity, message, rule } of diagnostics) {
      const { start } = toPlaces(range);
      const row = [
        "",
        paint.color(`${start.line}:${start.column}`.padEnd(whereWidth), "dim"),
        paint.color(
          LABEL[severity].padEnd(labelWidth),
          SEVERITY_COLOR[severity],
        ),
        // A finding is one line here, whatever its message holds. The
        // message may repeat words of the checked file.
        printable(onOneLine(message)),
        paint.color(rule, "dim"),
      ].join("  ");
      yield `${row}\n`;
    }
  }
  // With no file checked there is nothing to sum up: the errors on standard
  // error say why.
  if (run.reports.length > 0) {
    yield `${between}${summary(run, options.fixHint, paint)}\n`;
  }
}

export const stylish = (run: LintRun, options: StylishOptions): string =>
  inOneText(stylishPieces(run, options));
