/**
 * Keeps every rule fast on large files.
 *
 * Two configurations are made up, of 5,000 and of 40,000 lines
 * (`synthetic-config.ts`). `lint()` runs on each of them once per rule, with
 * that rule alone, and once with every rule.
 *
 * A rule fails when it is slow in one of two ways:
 *
 * - it takes longer than `RULE_BUDGET_MS` on the large file, or
 * - its time grows much faster than the file. The large file has eight times
 *   the lines of the small one. A rule that looks at every line once takes
 *   about eight times as long, one that compares every line with every
 *   other line about 64 times. More than `GROWTH_LIMIT` times fails. Times
 *   under `NOISE_MS` are too short to compare and always pass.
 *
 * The time of a rule includes the analysis it asks for (`context.model`),
 * because each run builds its own. A slow part of the analysis therefore
 * shows up under every rule that reads it. Parsing is not included.
 *
 * The suite must not fail because a machine is slow or busy. So the budgets
 * are wide, a slower machine gets more time (see `REFERENCE_PARSE_MS`), and
 * a rule that looks slow is measured a second time before it is judged.
 *
 * To see the numbers, run:
 *
 *     PERF_REPORT=1 pnpm exec vitest run test/performance.test.ts --silent=false
 */
import { beforeAll, describe, expect, it } from "vitest";
import { defaultRules, lint } from "../src/core/lint.ts";
import type { Rule } from "../src/core/rules/types.ts";
import { NESTING_DEPTH, syntheticConfig } from "./synthetic-config.ts";
import { cpuMs } from "../src/core/testing/cpu-time.ts";

const SMALL_LINES = 5_000;
const LARGE_LINES = 40_000;

/** The most one rule may take on the large file, its analysis included. */
const RULE_BUDGET_MS = 1_000;
/** The most `lint()` may take on the large file with every rule. */
const TOTAL_BUDGET_MS = 8_000;
/**
 * How many times longer a rule may take on the large file than on the small
 * one. Eight is linear and 64 is quadratic. Measured values of linear rules
 * go up to about 20, because a large file also costs more memory work.
 */
const GROWTH_LIMIT = 40;
/**
 * Below this time on the large file, growth is not judged. A cheap rule also
 * pays for memory work that the parser left behind, and that part is nothing
 * on the small file: its growth says little.
 */
const NOISE_MS = 200;
/** The most parsing the large file may take. The budgets above lean on it. */
const PARSE_BUDGET_MS = 1_000;
/**
 * What parsing the large file took on the machine where the budgets were
 * set. Where parsing takes longer, every budget above grows by the same
 * factor. Where it is faster, the budgets stay as they are.
 */
const REFERENCE_PARSE_MS = 40;
/** The measuring itself, for all rules: a limit for the test runner. */
const MEASURING_TIMEOUT_MS = 300_000;

/**
 * Rules that are known to be too slow today, each with the time it took on
 * the large file when it was listed. They are reported to their owners.
 *
 * THIS LIST MUST SHRINK TO EMPTY. Do not add a rule to it to get the suite
 * green: make the rule fast. An entry whose rule has become fast fails the
 * suite too, so that the entry is taken out.
 */
const KNOWN_SLOW: Readonly<Record<string, string>> = {};

// ---------------------------------------------------------------------------
// The measurement

/** How long `lint()` takes with the given rules, in milliseconds: the best of `runs`. */
function timeOf(text: string, ruleList: readonly Rule[], runs: number): number {
  let best = Infinity;
  for (let run = 0; run < runs; run++) {
    const started = cpuMs();
    const { failures } = lint(text, { ruleList, wholeConfig: true });
    best = Math.min(best, cpuMs() - started);
    const failure = failures[0];
    if (failure) {
      throw new Error(
        `${failure.rule} crashed on the made-up configuration: ${String(failure.error)}`,
      );
    }
  }
  return best;
}

interface Timing {
  id: string;
  /** Milliseconds on the small file, parsing taken off. */
  small: number;
  /** Milliseconds on the large file, parsing taken off. */
  large: number;
}

const growth = ({ small: before, large: after }: Timing): number =>
  // A time under a millisecond is not exact enough to divide by.
  after / Math.max(before, 1);

/**
 * Why the rule is too slow, or null when it is fast enough. `factor` is how
 * many times slower this machine is than the one the budgets were set on.
 */
function verdict(timing: Timing, factor: number): string | null {
  const ms = `${Math.round(timing.large)} ms on ${LARGE_LINES} lines`;
  const budget = Math.round(RULE_BUDGET_MS * factor);
  if (timing.large > budget) {
    return `${timing.id}: ${ms}, the budget is ${budget} ms`;
  }
  if (timing.large > NOISE_MS * factor && growth(timing) > GROWTH_LIMIT) {
    return `${timing.id}: ${ms}, ${Math.round(growth(timing))} times its ${Math.round(timing.small)} ms on ${SMALL_LINES} lines; a rule that reads each line once takes about 8 times as long`;
  }
  return null;
}

const small = syntheticConfig(SMALL_LINES);
const large = syntheticConfig(LARGE_LINES);

/** What parsing alone costs. It is paid in every run, and it is not the rule's. */
let parsing = { small: 0, large: 0 };
/** How many times slower this machine is than the one the budgets were set on. */
let slowdown = 1;

function measureOnce(rule: Rule, runs: number): Timing {
  return {
    id: rule.meta.id,
    small: Math.max(0, timeOf(small, [rule], runs + 1) - parsing.small),
    large: Math.max(0, timeOf(large, [rule], runs) - parsing.large),
  };
}

/** The time of one rule. A rule that looks slow is measured again. */
function measure(rule: Rule): Timing {
  const first = measureOnce(rule, 1);
  if (verdict(first, slowdown) === null) return first;
  const second = measureOnce(rule, 2);
  return {
    id: first.id,
    small: Math.min(first.small, second.small),
    large: Math.min(first.large, second.large),
  };
}

const cell = (value: number, digits = 0): string =>
  value.toFixed(digits).padStart(8);

function report(timings: Timing[], total: number): string {
  return [
    `${"rule".padEnd(46)}${"5k ms".padStart(8)}${"40k ms".padStart(8)}${"growth".padStart(8)}`,
    ...timings
      .toSorted((a, b) => b.large - a.large)
      .map(
        (timing) =>
          `${timing.id.padEnd(46)}${cell(timing.small, 1)}${cell(timing.large)}${cell(growth(timing), 1)}${verdict(timing, slowdown) ? "  SLOW" : ""}`,
      ),
    `parsing alone: ${parsing.small.toFixed(0)} ms and ${parsing.large.toFixed(0)} ms; budgets times ${slowdown.toFixed(2)}`,
    `every rule together on ${LARGE_LINES} lines: ${total.toFixed(0)} ms`,
  ].join("\n");
}

/** The verdict on made-up times, on a machine as fast as the reference. */
const judged = (before: number, after: number, factor = 1): string | null =>
  verdict({ id: "x", small: before, large: after }, factor);

/**
 * A rule as nobody should write it: it compares every line with every other
 * line. The check must catch it, or the check is worth nothing.
 */
const quadratic: Rule = {
  meta: {
    id: "made-up-quadratic-rule",
    severity: "hint",
    description: "Counts, for every line, the lines at the same depth.",
  },
  check({ document }) {
    const depths = document.lines.map((line) => line.depth);
    let same = 0;
    // Three times over, so that it is far over the budget on a fast machine.
    for (let pass = 0; pass < 3; pass++) {
      for (const depth of depths) {
        for (const other of depths) if (other === depth) same++;
      }
    }
    if (same < depths.length) throw new Error("every line equals itself");
  },
};

const count = (text: string, pattern: RegExp): number =>
  text.match(pattern)?.length ?? 0;

describe("the made-up configuration", () => {
  it("has the number of lines asked for", () => {
    expect(small.split("\n")).toHaveLength(SMALL_LINES + 1);
    expect(large.split("\n")).toHaveLength(LARGE_LINES + 1);
  });

  it("has a lot of everything", () => {
    const rare = [
      /^<VirtualHost /gm,
      /^ *<Directory /gm,
      /^ *<Location /gm,
      /^ *Header /gm,
      /^ *RewriteRule /gm,
      /^ *SetEnvIf/gm,
      /^ *ProxyPass /gm,
      /^ *Require /gm,
      /^ *(?:SiteOption|CustomDirective)\d+ /gm,
    ].filter((pattern) => count(large, pattern) <= 500);
    expect(rare).toEqual([]);
    expect(count(large, /^<IfDefine /gm)).toBeGreaterThanOrEqual(
      NESTING_DEPTH / 2,
    );
  });

  it("is read by the parser without a problem, 200 levels deep", () => {
    const { document } = lint(large, { ruleList: [] });
    expect(document.problems).toEqual([]);
    expect(Math.max(...document.lines.map((line) => line.depth))).toBe(
      NESTING_DEPTH,
    );
  });

  it("gives the rules something to find", () => {
    const { diagnostics } = lint(small, { wholeConfig: true });
    expect(diagnostics.length).toBeGreaterThan(100);
  });
});

describe("the speed of the rules", () => {
  let timings: Timing[] = [];
  let slow: Timing[] = [];
  let total = 0;

  beforeAll(() => {
    // The first runs of new code are slow. They are not measured.
    for (let run = 0; run < 3; run++) lint(small, { wholeConfig: true });
    parsing = { small: timeOf(small, [], 5), large: timeOf(large, [], 3) };
    slowdown = Math.max(1, parsing.large / REFERENCE_PARSE_MS);
    timings = defaultRules.map(measure);
    slow = timings.filter((timing) => verdict(timing, slowdown) !== null);
    total = timeOf(large, defaultRules, 1);
    if (total > TOTAL_BUDGET_MS * slowdown) {
      total = Math.min(total, timeOf(large, defaultRules, 1));
    }
    if (process.env["PERF_REPORT"]) console.log(report(timings, total));
  }, MEASURING_TIMEOUT_MS);

  it("measures every rule", () => {
    expect(timings.map((timing) => timing.id)).toEqual(
      defaultRules.map((rule) => rule.meta.id),
    );
    expect(timings.some((timing) => timing.large > 0)).toBe(true);
  });

  it("parses the large file within the budget", () => {
    expect(parsing.large).toBeLessThan(PARSE_BUDGET_MS);
  });

  it("keeps every rule within its budget and close to linear", () => {
    const unexpected = slow
      .filter((timing) => !(timing.id in KNOWN_SLOW))
      .map((timing) => verdict(timing, slowdown));
    expect(unexpected).toEqual([]);
  });

  it("lists as slow only rules that still are", () => {
    const stale = Object.keys(KNOWN_SLOW).filter(
      (id) => !slow.some((timing) => timing.id === id),
    );
    expect(stale).toEqual([]);
  });

  it("keeps all rules together within the total budget", () => {
    // The rules on the list above are why the total may be over today.
    const allowance = slow
      .filter((timing) => timing.id in KNOWN_SLOW)
      .reduce((sum, timing) => sum + timing.large, 0);
    expect(total - allowance).toBeLessThan(TOTAL_BUDGET_MS * slowdown);
  });

  it(
    "catches a rule that compares every line with every other line",
    () => {
      // Judged as on the reference machine. A slower or busy machine makes
      // this rule slower too, and more time for it would only hide that.
      const timing = measureOnce(quadratic, 1);
      expect(verdict(timing, 1)).toContain("made-up-quadratic-rule: ");
    },
    MEASURING_TIMEOUT_MS,
  );

  it("judges a time by the budget and by its growth", () => {
    expect(judged(100, RULE_BUDGET_MS - 1)).toBeNull();
    expect(judged(100, RULE_BUDGET_MS + 1)).toBe(
      "x: 1001 ms on 40000 lines, the budget is 1000 ms",
    );
    // Linear, and a little worse than linear.
    expect(judged(60, 480)).toBeNull();
    expect(judged(20, 20 * GROWTH_LIMIT)).toBeNull();
    // Quadratic.
    expect(judged(10, 640)).toMatch(
      /^x: 640 ms on 40000 lines, 64 times its 10 ms on 5000 lines; /,
    );
    // Too short to say anything about growth.
    expect(judged(0.01, NOISE_MS)).toBeNull();
    expect(judged(0.01, NOISE_MS + 1)).toMatch(/^x: /);
  });

  it("gives a slower machine more time, and a faster one no less", () => {
    expect(judged(100, 1_900, 2)).toBeNull();
    expect(judged(100, 2_100, 2)).toBe(
      "x: 2100 ms on 40000 lines, the budget is 2000 ms",
    );
    expect(judged(5, 390, 2)).toBeNull();
    expect(judged(5, 410, 2)).toMatch(/^x: 410 ms .* 82 times /);
  });
});
