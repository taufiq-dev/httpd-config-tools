/**
 * Reports a comment that switches rules off and silences nothing:
 *
 *     # httpd-lint: disable-next-line unknown-directive
 *     Listen 80
 *
 * Such a comment is left behind when the line it was written for is repaired
 * or removed, or it names a rule with a slip in the name. Left in the file,
 * it hides the next real finding on those lines.
 *
 * The rule is quiet unless `LintOptions.reportUnusedDisable` is set, because
 * what a comment silences depends on the settings a file is checked with: a
 * comment that is needed in one place can silence nothing in another.
 *
 * `check()` does nothing. Only the checker knows what the comments silenced,
 * and only after every other rule has run, so `lintDocument()` makes the
 * findings itself. Like the gate, it does so only when the rule list holds
 * this rule, and it takes the severity and the link from `meta`.
 *
 * What is left alone:
 *
 * - a rule that the settings switch off: it did not run, so a comment about
 *   it cannot be judged;
 * - an `enable` comment, which silences nothing by design;
 * - every comment of a file the gate reported, since no other rule ran.
 *
 * A finding of this rule is not silenced by a comment. Switch the rule off in
 * the settings instead.
 */
import type { Rule } from "./types.ts";

export const UNUSED_DISABLE_COMMENT = "unused-disable-comment";

const quoted = (ids: readonly string[]): string => {
  const names = ids.map((id) => `"${id}"`);
  const last = names.pop()!;
  return names.length === 0 ? last : `${names.join(", ")} and ${last}`;
};

/**
 * The message for one comment. `unused` holds the rule ids of the comment
 * that silenced nothing; it is empty for a comment that names no rule.
 * `named` is how many ids the comment names in all.
 */
export function unusedDisableMessage(
  unused: readonly string[],
  named: number,
): string {
  if (named === 0) {
    return "This comment switches every rule off, and no rule reports anything on the lines it covers. The comment can be removed.";
  }
  const verb = unused.length === 1 ? "reports" : "report";
  const then =
    unused.length < named
      ? unused.length === 1
        ? "The name can be removed from the comment."
        : "The names can be removed from the comment."
      : "The comment can be removed.";
  return `${quoted(unused)} ${verb} nothing on the lines this comment covers. ${then}`;
}

export const unusedDisableComment: Rule = {
  meta: {
    id: UNUSED_DISABLE_COMMENT,
    severity: "information",
    description:
      "A comment that switches rules off silences nothing, so it can be removed.",
  },
  check() {
    // The findings are made by `lintDocument()`, see the top of this file.
  },
};
