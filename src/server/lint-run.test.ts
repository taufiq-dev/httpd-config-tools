import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  defaultRules,
  lint,
  type LintOptions,
  type LintResult,
} from "../core/lint.ts";
import * as parser from "../core/parser.ts";
import { NOT_APACHE_CONFIG } from "../core/rules/not-apache-config.ts";
import type { Rule, RuleContext } from "../core/rules/types.ts";
import { UNUSED_DISABLE_COMMENT } from "../core/rules/unused-disable-comment.ts";
import { prepare, prepareWith } from "./lint-run.ts";

const folder = (path: string): string =>
  fileURLToPath(new URL(`../../${path}`, import.meta.url));

/** Every file below a folder of the repository whose name passes `wanted`. */
function filesIn(path: string, wanted: RegExp): string[] {
  return readdirSync(folder(path), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && wanted.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .toSorted();
}

/** The findings of a check done one rule at a time. */
function inSteps(
  text: string,
  options: LintOptions = {},
  rules?: readonly Rule[],
) {
  const run = prepare(text, options, rules).lint();
  let steps = 1;
  while (!run.step(0)) steps++;
  return { ...run.finish(), steps };
}

// Lets a test count the calls. The functions stay the real ones.
vi.mock("../core/parser.ts", { spy: true });

const LIMIT = "<Limit get>\n  Require all denied\n</Limit>\n";
const HTACCESS: LintOptions = { fileKind: "htaccess" };

/** Text of another program: the gate reports it, and nothing else is checked. */
const FOREIGN = Array.from(
  { length: 12 },
  (_, index) => `setting_${index} = value;`,
).join("\n");

const rule = (id: string, check: (context: RuleContext) => void): Rule => ({
  meta: { id, severity: "warning", description: "A rule of the test." },
  check,
});

describe("a check in steps", () => {
  it("finds what one call of the checker finds, in the fixtures and the corpus", () => {
    const fixtures = filesIn("src/core/rules/fixtures", /\.conf$/);
    const corpus = filesIn("test/corpus", /\.(?:conf|htaccess)$/);
    expect(fixtures.length).toBeGreaterThan(80);
    expect(corpus.length).toBeGreaterThan(30);
    let findings = 0;
    for (const path of [...fixtures, ...corpus]) {
      const text = readFileSync(path, "utf8");
      for (const options of [{}, HTACCESS, { wholeConfig: true }]) {
        const whole = lint(text, options);
        const stepped = inSteps(text, options);
        expect([path, stepped.diagnostics]).toEqual([path, whole.diagnostics]);
        expect(stepped.failures).toEqual(whole.failures);
        findings += whole.diagnostics.length;
      }
    }
    expect(findings).toBeGreaterThan(1000);
  });

  it("leaves the comments that switch rules off, and the severities, to the checker", () => {
    const texts = [
      `# httpd-lint: disable-next-line limit-method-spelling\n${LIMIT}`,
      `# httpd-lint: disable\n${LIMIT}`,
      `# httpd-lint: disable limit-method-spelling\n${LIMIT}# httpd-lint: enable limit-method-spelling\n${LIMIT}`,
    ];
    const settings: LintOptions[] = [
      HTACCESS,
      { ...HTACCESS, rules: { "limit-method-spelling": "hint" } },
      { ...HTACCESS, rules: { "limit-method-spelling": "off" } },
    ];
    for (const text of [LIMIT, ...texts]) {
      for (const options of settings) {
        expect(inSteps(text, options).diagnostics).toEqual(
          lint(text, options).diagnostics,
        );
      }
    }
    // The cases are not all empty, and not all the same.
    expect(
      lint(LIMIT, settings[1]).diagnostics.map((d) => d.severity),
    ).toContain("hint");
    expect(lint(texts[0]!, HTACCESS).diagnostics).toHaveLength(1);
    expect(lint(texts[1]!, HTACCESS).diagnostics).toEqual([]);
  });

  it("reports the comments that silence nothing, as one call does", () => {
    const options: LintOptions = { ...HTACCESS, reportUnusedDisable: true };
    const texts = [
      // No rule reports anything, so only the comment is left to say.
      "# httpd-lint: disable-next-line limit-method-spelling\nRewriteEngine On\n",
      `# httpd-lint: disable limit-method-spelling listen-overlap\n${LIMIT}`,
      `# httpd-lint: disable-next-line limit-method-spelling\n${LIMIT}`,
      `# httpd-lint: disable ${NOT_APACHE_CONFIG}\n${FOREIGN}`,
      `# httpd-lint: disable ${NOT_APACHE_CONFIG}\n${LIMIT}`,
      FOREIGN,
      LIMIT,
    ];
    const unused = (text: string, more: LintOptions = {}): number =>
      inSteps(text, { ...options, ...more }).diagnostics.filter(
        (found) => found.rule === UNUSED_DISABLE_COMMENT,
      ).length;
    for (const text of texts) {
      expect(inSteps(text, options).diagnostics).toEqual(
        lint(text, options).diagnostics,
      );
    }
    expect(texts.map((text) => unused(text))).toEqual([1, 1, 0, 0, 1, 0, 0]);
    expect(unused(texts[0]!, { reportUnusedDisable: false })).toBe(0);
    expect(
      unused(texts[0]!, { rules: { [UNUSED_DISABLE_COMMENT]: "off" } }),
    ).toBe(0);
  });

  it("does not call a comment unused when its rule stopped with a fault", () => {
    const text = "# httpd-lint: disable-next-line broken\nListen 80\n";
    const reporter = defaultRules.find(
      (candidate) => candidate.meta.id === UNUSED_DISABLE_COMMENT,
    )!;
    const broken = rule("broken", () => {
      throw new Error("the rule broke");
    });
    const options: LintOptions = { reportUnusedDisable: true };
    const stepped = inSteps(text, options, [broken, reporter]);
    expect(stepped.diagnostics).toEqual([]);
    expect(stepped.failures.map((failure) => failure.rule)).toEqual(["broken"]);
    // The same comment about a rule that ran and found nothing.
    const quiet = rule("broken", () => {});
    expect(
      inSteps(text, options, [quiet, reporter]).diagnostics.map((d) => d.rule),
    ).toEqual([UNUSED_DISABLE_COMMENT]);
  });

  it("reads the text once, however the check ends", () => {
    const parsed = vi.spyOn(parser, "parse");
    try {
      const run = prepare(LIMIT, HTACCESS).lint();
      expect(run.finish().diagnostics.length).toBeGreaterThan(0);
      expect(parsed).toHaveBeenCalledTimes(1);
    } finally {
      parsed.mockRestore();
    }
  });

  it("runs one rule in a step at the least, and all of them in a long one", () => {
    const seen: string[] = [];
    const rules = ["a", "b", "c"].map((id) =>
      rule(id, () => {
        seen.push(id);
      }),
    );
    const run = prepare("Listen 80\n", {}, rules).lint();
    expect(seen).toEqual([]);
    expect(run.step(0)).toBe(false);
    expect(seen).toEqual(["a"]);
    expect(run.step(0)).toBe(false);
    expect(run.step(0)).toBe(true);
    expect(seen).toEqual(["a", "b", "c"]);
    // Nothing runs twice.
    expect(run.step(1000)).toBe(true);
    run.finish();
    expect(seen).toEqual(["a", "b", "c"]);

    const atOnce = prepare("Listen 80\n", {}, rules).lint();
    expect(atOnce.step(60_000)).toBe(true);
    expect(seen).toHaveLength(6);
  });

  it("finishes what is left, and gives the same result every time", () => {
    const prepared = prepare(LIMIT, HTACCESS);
    const run = prepared.lint();
    expect(prepared.lint()).toBe(run);
    run.step(0);
    const first = run.finish();
    expect(first.diagnostics).toEqual(lint(LIMIT, HTACCESS).diagnostics);
    expect(run.finish()).toBe(first);
    expect(run.step(0)).toBe(true);
  });

  it("skips a rule that is switched off", () => {
    let ran = 0;
    const counted = rule("counted", () => {
      ran++;
    });
    inSteps("Listen 80\n", { rules: { counted: "off" } }, [counted]);
    expect(ran).toBe(0);
    inSteps("Listen 80\n", {}, [counted]);
    expect(ran).toBe(1);
  });

  it("keeps the findings of a rule that then fails, and runs the rules after it", () => {
    const broken = rule("broken", ({ document, report }) => {
      report({
        at: document.nodes[0]!.range,
        message: "Found before the fault.",
      });
      throw new Error("the rule broke");
    });
    const after = rule("after", ({ document, report }) => {
      report({ at: document.nodes[0]!.range, message: "Found after it." });
    });
    const rules = [broken, after];
    const stepped = inSteps("Listen 80\n", {}, rules);
    const whole = lint("Listen 80\n", { ruleList: rules });
    expect(stepped.diagnostics).toEqual(whole.diagnostics);
    expect(stepped.diagnostics.map((d) => d.rule)).toEqual(["after", "broken"]);
    expect(stepped.failures.map((failure) => failure.rule)).toEqual(["broken"]);
    expect((stepped.failures[0]!.error as Error).message).toBe(
      "the rule broke",
    );
  });

  it("hands every rule the options as they were given", () => {
    let seen: LintOptions | undefined;
    const options: LintOptions = { knownDefines: ["SSL"] };
    inSteps("Listen 80\n", options, [
      rule("looks", (context) => {
        seen = context.options;
      }),
    ]);
    expect(seen).toBe(options);
  });
});

describe("the parsed file", () => {
  it("is the one the rules read, with the same model", () => {
    const contexts: RuleContext[] = [];
    const looks = rule("looks", (context) => {
      contexts.push(context);
    });
    const prepared = prepare("Listen 80\n", {}, [looks, looks]);
    prepared.lint().finish();
    expect(contexts).toHaveLength(2);
    for (const context of contexts) {
      expect(context.document).toBe(prepared.analysis.document);
      expect(context.model).toBe(prepared.analysis.model);
      expect(context.catalog).toBe(prepared.analysis.catalog);
    }
  });

  it("is there before any rule has run", () => {
    let ran = false;
    const prepared = prepare("Listen 80\n", {}, [
      rule("slow", () => {
        ran = true;
      }),
    ]);
    expect(prepared.analysis.document.nodes).toHaveLength(1);
    expect(prepared.analysis.lineText(0)).toBe("Listen 80");
    expect(prepared.analysis.model.wholeConfig).toBe(false);
    expect(ran).toBe(false);
  });

  it("is read with the template setting of the options", () => {
    const text = "ServerName {{host}}\n";
    expect(prepare(text, {}).analysis.document.templates).toBe(true);
    expect(
      prepare(text, { templates: false }).analysis.document.templates,
    ).toBe(false);
  });
});

describe("text that is not Apache configuration", () => {
  it("is known before any other rule runs, and no other rule runs", () => {
    let ran = false;
    const other = rule("other", () => {
      ran = true;
    });
    const prepared = prepare(FOREIGN, {}, [...defaultRules, other]);
    expect(prepared.foreign).toBe(true);
    const run = prepared.lint();
    expect(run.step(0)).toBe(true);
    expect(run.finish().diagnostics).toEqual(lint(FOREIGN).diagnostics);
    expect(run.finish().diagnostics.map((d) => d.rule)).toEqual([
      NOT_APACHE_CONFIG,
    ]);
    expect(ran).toBe(false);
    // The features still get a parsed file and a model.
    expect(prepared.analysis.document.nodes.length).toBeGreaterThan(8);
    expect(prepared.analysis.model.wholeConfig).toBe(false);
  });

  it("is not said of a file whose rule is off, by setting or by comment", () => {
    const off: LintOptions = { rules: { [NOT_APACHE_CONFIG]: "off" } };
    expect(prepare(FOREIGN, off).foreign).toBe(false);
    expect(inSteps(FOREIGN, off).diagnostics).toEqual(
      lint(FOREIGN, off).diagnostics,
    );
    const commented = `# httpd-lint: disable ${NOT_APACHE_CONFIG}\n${FOREIGN}`;
    expect(prepare(commented).foreign).toBe(false);
    expect(inSteps(commented).diagnostics).toEqual(lint(commented).diagnostics);
    expect(lint(commented).diagnostics.length).toBeGreaterThan(1);
  });

  it("is not said of an Apache file", () => {
    expect(prepare(LIMIT, HTACCESS).foreign).toBe(false);
    expect(prepare("", {}).foreign).toBe(false);
  });
});

describe("a setting that names the keeper's own id", () => {
  it("costs the steps and nothing else", () => {
    const options: LintOptions = {
      ...HTACCESS,
      rules: { "language-server-keeper": "off" },
    };
    const prepared = prepare(LIMIT, options);
    const run = prepared.lint();
    expect(run.step(0)).toBe(true);
    expect(run.finish().diagnostics).toEqual(lint(LIMIT, options).diagnostics);
    expect(run.finish().diagnostics).toHaveLength(2);
    expect(prepared.analysis.model.fileKind).toBe("htaccess");
  });
});

describe("a checker that was handed in", () => {
  it("is called once, in the first step", () => {
    let calls = 0;
    const checker = (text: string, options: LintOptions): LintResult => {
      calls++;
      return lint(text, options);
    };
    const prepared = prepareWith(checker, LIMIT, HTACCESS);
    expect(prepared.analysis.lineText(0)).toBe("<Limit get>");
    expect(calls).toBe(0);
    const run = prepared.lint();
    expect(run.step(0)).toBe(true);
    expect(calls).toBe(1);
    expect(run.finish().diagnostics).toEqual(lint(LIMIT, HTACCESS).diagnostics);
    expect(prepared.lint().finish()).toBe(run.finish());
    expect(calls).toBe(1);
  });

  it("says that a text is foreign once its check has said so", () => {
    const prepared = prepareWith(lint, FOREIGN);
    expect(prepared.foreign).toBe(false);
    prepared.lint().finish();
    expect(prepared.foreign).toBe(true);
  });

  it("is asked again after it failed", () => {
    let calls = 0;
    const prepared = prepareWith((text, options) => {
      if (calls++ === 0) throw new Error("the checker broke");
      return lint(text, options);
    }, LIMIT);
    expect(() => prepared.lint().finish()).toThrow("the checker broke");
    expect(prepared.lint().finish().diagnostics.length).toBeGreaterThan(0);
  });
});
