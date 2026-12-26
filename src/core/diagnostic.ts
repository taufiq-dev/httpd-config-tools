import type { Range } from "./ast.ts";

export type { Range };

export type Severity = "error" | "warning" | "information" | "hint";

export interface TextEdit {
  range: Range;
  newText: string;
}

/**
 * How far a fix can be trusted:
 *
 * - "safe": there is only one way to read what was written, and the fix
 *   does one of two things. It repairs a line that the server refuses or
 *   ignores, such as a missing ">" or a byte-order mark. Or it leaves what
 *   the server does as it is, such as a deprecated name replaced by the new
 *   one. A tool may apply it without asking.
 * - "manual": everything else. The fix is one of several reasonable
 *   repairs, or the server works with the file as it is and does something
 *   else after the fix. That holds even when the writer plainly meant the
 *   fixed form: a pattern that never matched starts to match, and requests
 *   are answered in another way. A person has to decide. The fix is offered
 *   in an editor and never applied in bulk.
 */
export type FixApplicability = "safe" | "manual";

/** A change that resolves a diagnostic. `applicability` says whether it can alter what the server does. */
export interface Fix {
  title: string;
  edits: TextEdit[];
  /**
   * See `FixApplicability`. A fix without this field is "manual": a rule has
   * to say that a fix is safe, it is never assumed. Read it with
   * `fixApplicability`.
   */
  applicability?: FixApplicability;
}

/** The applicability of a fix, with the default filled in. */
export function fixApplicability(fix: Fix): FixApplicability {
  return fix.applicability ?? "manual";
}

export interface Diagnostic {
  /** The id of the rule that reported it, in kebab-case. */
  rule: string;
  severity: Severity;
  /** One or two sentences, in plain words, ending with a full stop. */
  message: string;
  range: Range;
  fixes?: Fix[];
  /** A page of the Apache manual that explains the behaviour. */
  url?: string;
}
