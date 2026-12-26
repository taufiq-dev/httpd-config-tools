/**
 * Things the build noticed in its sources. A release of httpd may bring a
 * construct the readers do not know; each such case has a kind, and the
 * build stops on every kind that is not listed as known and harmless.
 */

export type ProblemKind =
  /** A stub in the manual spells a directive in another letter case than its real entry. */
  | "stub-spelling"
  /** A stub in the manual points at a page that has no such directive. */
  | "unresolved-stub"
  /** A module page whose root element is not `modulesynopsis`. */
  | "unexpected-root"
  /** A `<context>` value the catalog has no name for. */
  | "unknown-context"
  /** A manual entry without a name or a description. */
  | "incomplete-entry"
  /** An `AP_INIT_*` call with too few arguments. */
  | "malformed-entry"
  /** A directive name written as a macro the scan could not work out. */
  | "unresolved-name"
  /** An `AP_INIT_*` macro that is not one of the thirteen kinds. */
  | "unknown-args-kind"
  /** A word in a `req_override` expression that is no known flag. */
  | "unknown-flag"
  /** Something in a command table that is neither an entry nor its end. */
  | "unknown-table-item"
  /** An entry whose table belongs to no module declaration. */
  | "entry-without-module"
  /** Two definitions of one name that differ in argument kind or flags. */
  | "inconsistent-definitions"
  /** A module identifier of the manual that the source does not declare. */
  | "module-not-in-source"
  /** An entry of `overrides.ts` that no longer applies to this release. */
  | "stale-override"
  /** A name the server refuses or has deprecated, with no entry in `REMEDIES` of `overrides.ts` that says what to do about it. */
  | "missing-remedy";

export interface Problem {
  kind: ProblemKind;
  message: string;
}

/**
 * The kinds that are expected. In 2.4.72 six MPM pages write `ListenBacklog`
 * where the real entry is `ListenBackLog`; names are matched without regard
 * to case, so nothing is lost.
 */
const HARMLESS: ReadonlySet<ProblemKind> = new Set<ProblemKind>([
  "stub-spelling",
]);

/** The problems that must stop the build. */
export function fatalProblems(problems: readonly Problem[]): Problem[] {
  return problems.filter((problem) => !HARMLESS.has(problem.kind));
}
