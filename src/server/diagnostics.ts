/** Turns the checker's findings into what the protocol sends to the editor. */
import {
  DiagnosticSeverity,
  DiagnosticTag,
  type Diagnostic as LspDiagnostic,
  type TextEdit as LspTextEdit,
} from "vscode-languageserver";
import {
  fixApplicability,
  type Diagnostic,
  type Fix,
  type Severity,
} from "../core/diagnostic.ts";
import { shortMessage } from "../core/short-message.ts";
import { toSpan } from "./analysis.ts";

/** The name the editor shows next to every problem. */
export const SOURCE = "httpd-config-tools";

export interface FixData {
  title: string;
  edits: LspTextEdit[];
  /**
   * True for a fix that needs no judgement, see `FixApplicability`. Only
   * such a fix is the preferred one, and only such fixes are applied
   * together by "Fix all safe problems".
   */
  safe: boolean;
}

/** What travels with a diagnostic so a quick fix can be offered without checking the file again. */
export interface DiagnosticData {
  fixes: FixData[];
}

const SEVERITY: Readonly<Record<Severity, DiagnosticSeverity>> = {
  error: DiagnosticSeverity.Error,
  warning: DiagnosticSeverity.Warning,
  information: DiagnosticSeverity.Information,
  hint: DiagnosticSeverity.Hint,
};

/**
 * Rules about a name that still works but should no longer be used have
 * "deprecated" in their id. The editor strikes such a name through.
 */
const isAboutDeprecatedName = (rule: string): boolean =>
  /(?:^|-)deprecated(?:-|$)/.test(rule);

const toFixData = (fix: Fix): FixData => ({
  title: fix.title,
  edits: fix.edits.map((edit) => ({
    range: toSpan(edit.range),
    newText: edit.newText,
  })),
  safe: fixApplicability(fix) === "safe",
});

export function toLspDiagnostic(diagnostic: Diagnostic): LspDiagnostic {
  const data: DiagnosticData = {
    fixes: (diagnostic.fixes ?? []).map(toFixData),
  };
  return {
    range: toSpan(diagnostic.range),
    severity: SEVERITY[diagnostic.severity],
    code: diagnostic.rule,
    ...(diagnostic.url ? { codeDescription: { href: diagnostic.url } } : {}),
    source: SOURCE,
    message: shortMessage(diagnostic.message),
    ...(isAboutDeprecatedName(diagnostic.rule)
      ? { tags: [DiagnosticTag.Deprecated] }
      : {}),
    data,
  };
}

const isFixData = (value: unknown): value is FixData =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as FixData).title === "string" &&
  Array.isArray((value as FixData).edits);

/** The fixes a diagnostic carries. Empty for a diagnostic of another tool or a client that dropped the data. */
export function fixesOf(diagnostic: LspDiagnostic): FixData[] {
  const data = diagnostic.data as Partial<DiagnosticData> | undefined;
  if (!Array.isArray(data?.fixes)) return [];
  return data.fixes
    .filter(isFixData)
    .map((fix) => ({ ...fix, safe: fix.safe === true }));
}

/** True when two diagnostics are the same finding: same rule, place and text. */
export function sameFinding(a: LspDiagnostic, b: LspDiagnostic): boolean {
  return (
    a.code === b.code &&
    a.message === b.message &&
    a.range.start.line === b.range.start.line &&
    a.range.start.character === b.range.start.character &&
    a.range.end.line === b.range.end.line &&
    a.range.end.character === b.range.end.character
  );
}
