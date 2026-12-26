import { expect } from "vitest";
import type { Diagnostic } from "../src/core/diagnostic.ts";
import { lint, type LintOptions } from "../src/core/lint.ts";
import type { Rule } from "../src/core/rules/types.ts";
import { cpuMs } from "../src/core/testing/cpu-time.ts";

/**
 * Lints with these rules only and measures the time spent inside them, in
 * milliseconds. Reading the file is not part of it. The shortest of a few
 * runs counts, since on a busy machine a run may have to wait for others;
 * a run shorter than `enough` settles it.
 */
export function timedLint(
  text: string,
  ruleList: readonly Rule[],
  options: LintOptions,
  enough: number,
): { diagnostics: Diagnostic[]; elapsed: number } {
  let elapsed = Infinity;
  let diagnostics: Diagnostic[] = [];
  for (let attempt = 0; attempt < 4 && elapsed > enough; attempt++) {
    let spent = 0;
    const timedRules = ruleList.map((rule): Rule => {
      const check: Rule["check"] = (context) => {
        const start = cpuMs();
        rule.check(context);
        spent += cpuMs() - start;
      };
      return { ...rule, check };
    });
    const result = lint(text, { ...options, ruleList: timedRules });
    expect(result.failures).toEqual([]);
    ({ diagnostics } = result);
    elapsed = Math.min(elapsed, spent);
  }
  return { diagnostics, elapsed };
}
