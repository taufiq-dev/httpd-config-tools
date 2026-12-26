/**
 * One check of one text, done in steps.
 *
 * The server has one thread. A check that runs from start to end keeps every
 * other request waiting, and on a file of two megabytes that is most of a
 * second. So the rules run a few at a time, and between two steps the server
 * answers what has come in. A check of a text that has changed in the
 * meantime is dropped half-way.
 *
 * The text is parsed once for the rules and the editor features together:
 * `Prepared.analysis` is the parsed file and the model the rules read.
 *
 * `lint()` cannot stop between two rules, but it takes a list of rules and
 * hands each one the parsed file and the model. So it is called with rules
 * made here:
 *
 * 1. At the start, with the gate for text that is not Apache configuration
 *    and a rule that only keeps what it is handed. This parses the text and
 *    gives the gate's verdict.
 * 2. Each real rule then runs here, on what was kept, and its reports are
 *    collected.
 * 3. At the end, on the file that is parsed already, with stand-ins that
 *    report what was collected. The checker then does what only it knows: the
 *    comments that switch rules off, the severities from the settings, the
 *    order, and the comments that silence nothing.
 */
import { analyze } from "../core/analysis/index.ts";
import { defaultCatalog } from "../core/catalog-data.ts";
import type { Diagnostic } from "../core/diagnostic.ts";
import {
  defaultRules,
  lint,
  lintDocument,
  type LintOptions,
  type LintResult,
  type RuleFailure,
} from "../core/lint.ts";
import { NOT_APACHE_CONFIG } from "../core/rules/not-apache-config.ts";
import type { Report, Rule, RuleContext } from "../core/rules/types.ts";
import { UNUSED_DISABLE_COMMENT } from "../core/rules/unused-disable-comment.ts";
import { analyzeText, createAnalysis, type Analysis } from "./analysis.ts";

/** A checker that does all its work in one call, as `lint()` does. */
export type Checker = (text: string, options: LintOptions) => LintResult;

/** What a finished check found. */
export interface Checked {
  diagnostics: Diagnostic[];
  /** Rules that stopped with a fault. The other rules still ran. */
  failures: RuleFailure[];
}

export interface LintRun {
  /**
   * Runs rules until `budget` milliseconds have passed, and one rule at the
   * least. True when no rule is left.
   */
  step(budget: number): boolean;
  /** What was found. Runs the rules that are left first. */
  finish(): Checked;
}

/** One text, parsed, with its check ready to start. */
export interface Prepared {
  readonly analysis: Analysis;
  /**
   * True when the checker says the text is not Apache configuration. With
   * the built-in checker this is known at once, before any other rule runs.
   */
  readonly foreign: boolean;
  /** The check of this text. Every call gives the same run, so work done is never done twice. */
  lint(): LintRun;
}

/** The id of the rule that keeps what `lint()` hands to a rule. It reports nothing. */
const KEEPER = "language-server-keeper";

const isGateFinding = (diagnostic: Diagnostic): boolean =>
  diagnostic.rule === NOT_APACHE_CONFIG;

const finished = (checked: Checked): LintRun => ({
  step: () => true,
  finish: () => checked,
});

/** A run that does everything in its first step. */
function inOneStep(check: () => Checked): LintRun {
  let checked: Checked | undefined;
  const finish = (): Checked => (checked ??= check());
  return {
    step() {
      finish();
      return true;
    },
    finish,
  };
}

function inSteps(
  options: LintOptions,
  kept: RuleContext,
  rules: readonly Rule[],
  /** Rules that stopped with a fault before these ran. */
  failures: RuleFailure[],
): LintRun {
  // A rule that is switched off would be dropped at the end anyway.
  const todo = rules.filter(
    (rule) =>
      rule.meta.id !== NOT_APACHE_CONFIG &&
      options.rules?.[rule.meta.id] !== "off",
  );
  // The checker makes the findings of this rule itself, at the end.
  const reporter =
    options.reportUnusedDisable === true
      ? todo.find((rule) => rule.meta.id === UNUSED_DISABLE_COMMENT)
      : undefined;
  /** What each rule reported, and the fault that stopped it. Only rules with one of the two. */
  const ran = new Map<
    Rule,
    { reports: Report[]; fault?: { error: unknown } }
  >();
  let next = 0;
  let checked: Checked | undefined;

  const runNext = (): void => {
    const rule = todo[next++]!;
    const reports: Report[] = [];
    let fault: { error: unknown } | undefined;
    try {
      rule.check({
        ...kept,
        options,
        report: (report) => {
          reports.push(report);
        },
      });
    } catch (error) {
      fault = { error };
    }
    // What a rule reported before it failed still counts.
    if (fault) ran.set(rule, { reports, fault });
    else if (reports.length > 0) ran.set(rule, { reports });
  };

  /** Hands the collected reports to the checker, which decides what is shown and how. */
  const replay = (): Checked => {
    if (ran.size === 0 && !reporter) return { diagnostics: [], failures };
    const standIns = [...ran].map(([rule, { reports, fault }]): Rule => ({
      meta: rule.meta,
      check(context) {
        for (const report of reports) context.report(report);
        // The checker has to know of the fault: a comment about a rule that
        // did not run to its end cannot be judged.
        if (fault) throw fault.error;
      },
    }));
    const result = lintDocument(kept.document, {
      ...options,
      ruleList: reporter ? [...standIns, reporter] : standIns,
    });
    return {
      diagnostics: result.diagnostics,
      failures: [...failures, ...result.failures],
    };
  };

  return {
    step(budget) {
      const end = performance.now() + budget;
      while (next < todo.length) {
        runNext();
        if (performance.now() >= end) break;
      }
      return next >= todo.length;
    },
    finish() {
      if (checked) return checked;
      while (next < todo.length) runNext();
      checked = replay();
      ran.clear();
      return checked;
    },
  };
}

/**
 * Parses a text with the built-in checker and gets its check ready.
 *
 *     const prepared = prepare("Listen 80\n", {});
 *     const run = prepared.lint();
 *     while (!run.step(8)) await nextTurn();
 *     run.finish().diagnostics
 *
 * `rules` are the rules to run, the gate among them.
 */
export function prepare(
  text: string,
  options: LintOptions = {},
  rules: readonly Rule[] = defaultRules,
): Prepared {
  let kept: RuleContext | undefined;
  const keeper: Rule = {
    meta: {
      id: KEEPER,
      severity: "hint",
      description: "Keeps the parsed file for the language server.",
    },
    check(context) {
      kept = context;
    },
  };
  const gate = rules.find((rule) => rule.meta.id === NOT_APACHE_CONFIG);
  const first = lint(text, {
    ...options,
    ruleList: gate ? [gate, keeper] : [keeper],
  });
  const foreign = first.diagnostics.some(isGateFinding);
  const { document } = first;
  const catalog = kept?.catalog ?? options.catalog ?? defaultCatalog();
  const analysis = createAnalysis({
    text,
    document,
    catalog,
    options,
    // After the gate has reported, no rule is handed the model.
    model: () => kept?.model ?? analyze(document, catalog, options),
  });

  let run: LintRun | undefined;
  const start = (): LintRun => {
    if (foreign) {
      return finished({
        diagnostics: first.diagnostics,
        failures: first.failures,
      });
    }
    if (kept) return inSteps(options, kept, rules, first.failures);
    // The keeper did not run: a setting switched it off by its id. The check
    // is then done in one piece.
    return inOneStep(() => {
      const { diagnostics, failures } = lint(text, {
        ...options,
        ...(rules === defaultRules ? {} : { ruleList: rules }),
      });
      return { diagnostics, failures };
    });
  };
  return { analysis, foreign, lint: () => (run ??= start()) };
}

/**
 * The same for a checker that was handed in: its check is one step, and the
 * text is parsed apart from it for the editor features.
 */
export function prepareWith(
  checker: Checker,
  text: string,
  options: LintOptions = {},
): Prepared {
  let analysis: Analysis | undefined;
  let checked: Checked | undefined;
  const run = inOneStep(() => {
    const { diagnostics, failures } = checker(text, options);
    checked = { diagnostics, failures };
    return checked;
  });
  return {
    get analysis() {
      return (analysis ??= analyzeText(text, options));
    },
    // Only the check itself can tell.
    get foreign() {
      return checked?.diagnostics.some(isGateFinding) ?? false;
    },
    lint: () => run,
  };
}
