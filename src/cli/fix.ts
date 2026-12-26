/**
 * Applies fixes to a text, one at a time.
 *
 * A fix is written for the text it was found in. Two fixes from the same
 * check can each be right and still be wrong together (both lines of a
 * duplicate offer "remove this line"). So after every fix the text is
 * checked again, and the next fix comes from that new check. This is what a
 * person does who picks quick fixes in an editor one by one.
 *
 * A fix is taken back when it does not do its job:
 *
 * - its edits overlap or point outside the text,
 * - it changes nothing,
 * - its rule reports as many findings after it as before,
 * - the text has more syntax problems after it than before.
 *
 * Every one of these is a fault in the rule, and the caller reports it. The
 * rule's other fixes are then left alone for this text.
 *
 * Only a fix that its rule marked as safe is applied (see `FixApplicability`
 * in `core/diagnostic.ts`). Every other fix needs a person to decide, and is
 * offered in an editor only. A finding with two safe fixes is not fixed
 * either: the fixes are a choice, and a program should not make it.
 */
import {
  fixApplicability,
  type Diagnostic,
  type Fix,
  type TextEdit,
} from "../core/diagnostic.ts";

export interface Checked {
  diagnostics: Diagnostic[];
  /** How many syntax problems the parser found in the text. */
  syntaxProblems: number;
}

export interface RejectedFix {
  rule: string;
  reason: string;
}

export interface FixRun<T extends Checked> {
  text: string;
  /** The check of the text as it was given, before any fix. */
  first: T;
  /** The check of `text`, so the caller need not run it again. */
  checked: T;
  /** How many fixes were applied. */
  applied: number;
  rejected: RejectedFix[];
  /** True when the limit was reached while fixes were still left. */
  stoppedEarly: boolean;
}

/** Enough for any real file, and an end for a rule whose fixes feed each other. */
export const FIX_LIMIT = 200;

/** The text with the edits made, or null when they overlap or point outside the text. */
export function applyEdits(
  text: string,
  edits: readonly TextEdit[],
): string | null {
  const ordered = edits.toSorted(
    (a, b) => a.range.start.offset - b.range.start.offset,
  );
  let result = "";
  let position = 0;
  for (const { range, newText } of ordered) {
    const start = range.start.offset;
    const end = range.end.offset;
    if (start < position || end < start || end > text.length) return null;
    result += text.slice(position, start) + newText;
    position = end;
  }
  return result + text.slice(position);
}

/**
 * The fix that may be applied without asking: the safe fix of a finding
 * that has exactly one safe fix. Fixes that need a person do not count, so
 * a finding with one safe fix and other ways out is still repaired.
 */
export function safeFix(diagnostic: Diagnostic): Fix | undefined {
  const safe = (diagnostic.fixes ?? []).filter(
    (fix) => fixApplicability(fix) === "safe",
  );
  return safe.length === 1 ? safe[0] : undefined;
}

const countOf = (checked: Checked, rule: string): number =>
  checked.diagnostics.filter((diagnostic) => diagnostic.rule === rule).length;

export function fixText<T extends Checked>(
  text: string,
  check: (text: string) => T,
  limit: number = FIX_LIMIT,
): FixRun<T> {
  const first = check(text);
  let checked = first;
  let applied = 0;
  const rejected: RejectedFix[] = [];
  const blocked = new Set<string>();

  const next = () =>
    checked.diagnostics.find(
      (diagnostic) =>
        !blocked.has(diagnostic.rule) && safeFix(diagnostic) !== undefined,
    );

  for (let finding = next(); finding; finding = next()) {
    if (applied >= limit) {
      return { text, first, checked, applied, rejected, stoppedEarly: true };
    }
    const { rule } = finding;
    const reject = (reason: string) => {
      blocked.add(rule);
      rejected.push({ rule, reason });
    };
    const fixed = applyEdits(text, safeFix(finding)!.edits);
    if (fixed === null) {
      reject("its edits overlap or point outside the text");
      continue;
    }
    if (fixed === text) {
      reject("it changes nothing");
      continue;
    }
    const after = check(fixed);
    if (after.syntaxProblems > checked.syntaxProblems) {
      reject("it leaves a new syntax problem behind");
      continue;
    }
    if (countOf(after, rule) >= countOf(checked, rule)) {
      reject("the finding is still there after it");
      continue;
    }
    text = fixed;
    checked = after;
    applied += 1;
  }
  return { text, first, checked, applied, rejected, stoppedEarly: false };
}
