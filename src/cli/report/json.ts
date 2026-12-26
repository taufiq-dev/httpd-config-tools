/**
 * The report for programs. The shape is a promise: keys are not renamed or
 * removed, and every key is always there. `docs/cli.md` describes it.
 */
import {
  fixApplicability,
  type Diagnostic,
  type FixApplicability,
  type Severity,
} from "../../core/diagnostic.ts";
import type { Failure } from "../discover.ts";
import {
  countFindings,
  crashMessage,
  inOneText,
  jsonAt,
  jsonList,
  toPlaces,
  type Counts,
  type LintRun,
  type Pieces,
  type PlaceRange,
} from "./model.ts";

export interface JsonFinding {
  file: string;
  range: PlaceRange;
  severity: Severity;
  rule: string;
  message: string;
  /** A page that explains the finding, or null. */
  url: string | null;
  /** Ways to repair it. Empty when the tool knows none. */
  fixes: {
    title: string;
    /** "safe": `--fix` may apply it. "manual": a person has to decide. */
    applicability: FixApplicability;
    edits: { range: PlaceRange; newText: string }[];
  }[];
}

export interface JsonCrash {
  file: string;
  rule: string;
  message: string;
}

export interface JsonReport {
  findings: JsonFinding[];
  /** Paths that could not be checked. */
  unreadable: Failure[];
  /** Rules that crashed on a file. Their findings for that file are missing. */
  crashed: JsonCrash[];
  summary: { files: number } & Counts;
}

function toFinding(file: string, diagnostic: Diagnostic): JsonFinding {
  return {
    file,
    range: toPlaces(diagnostic.range),
    severity: diagnostic.severity,
    rule: diagnostic.rule,
    message: diagnostic.message,
    url: diagnostic.url ?? null,
    fixes: (diagnostic.fixes ?? []).map((fix) => ({
      title: fix.title,
      applicability: fixApplicability(fix),
      edits: fix.edits.map(({ range, newText }) => ({
        range: toPlaces(range),
        newText,
      })),
    })),
  };
}

/** The findings of a run, made one at a time. */
function* findingsOf(run: LintRun): Generator<JsonFinding> {
  for (const { file, diagnostics } of run.reports) {
    for (const diagnostic of diagnostics) yield toFinding(file, diagnostic);
  }
}

/** Every part of the report but the findings. */
function restOf(run: LintRun): Omit<JsonReport, "findings"> {
  return {
    unreadable: run.failures.map(({ file, message }) => ({ file, message })),
    crashed: run.crashes.map((crash) => ({
      file: crash.file,
      rule: crash.rule,
      message: crashMessage(crash),
    })),
    summary: { files: run.reports.length, ...countFindings(run.reports) },
  };
}

export function toJsonReport(run: LintRun): JsonReport {
  return { findings: [...findingsOf(run)], ...restOf(run) };
}

/**
 * The report finding by finding. The text is the one
 * `JSON.stringify(toJsonReport(run), null, 2)` gives, but it is never held
 * as one string: a run with half a million findings has a report that is
 * longer than a string can be.
 */
export function* jsonPieces(run: LintRun): Pieces {
  const { unreadable, crashed, summary } = restOf(run);
  yield '{\n  "findings": ';
  yield* jsonList(findingsOf(run), 1);
  yield `,\n  "unreadable": ${jsonAt(unreadable, 1)}`;
  yield `,\n  "crashed": ${jsonAt(crashed, 1)}`;
  yield `,\n  "summary": ${jsonAt(summary, 1)}\n}\n`;
}

export const json = (run: LintRun): string => inOneText(jsonPieces(run));
