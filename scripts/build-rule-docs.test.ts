import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { walk } from "../src/core/ast.ts";
import { defaultRules, lint } from "../src/core/lint.ts";
import type { Rule } from "../src/core/rules/types.ts";
import { unusedDisableComment } from "../src/core/rules/unused-disable-comment.ts";
import {
  buildFromDisk,
  buildPage,
  COMMENT_FACTS,
  EXPLANATIONS_FILE,
  OUTPUT_FILE,
  parseExplanations,
  plain,
  readSnippets,
  run,
  table,
  type Host,
  type Page,
} from "./build-rule-docs.ts";

/** A rule that reports every `Bad` line, with a fix when the line says so. */
const noBad: Rule = {
  meta: {
    id: "no-bad",
    severity: "warning",
    description: "A Bad line inside <Section> with $1 in it.",
    url: "https://example.com/manual#bad",
  },
  check({ document, report }) {
    for (const node of document.nodes) {
      if (node.type !== "directive" || node.name !== "Bad") continue;
      const kind = node.args[0]?.value;
      report({
        at: node,
        message: `Bad is not good in <Directory>, says ${kind ?? "nobody"}.`,
        ...(kind === "safe" || kind === "manual"
          ? {
              fixes: [
                {
                  title: "Write Good",
                  applicability: kind,
                  edits: [{ range: node.nameRange, newText: "Good" }],
                },
              ],
            }
          : {}),
      });
    }
  },
};

/** A rule with no manual page that reports nothing. */
const quiet: Rule = {
  meta: { id: "quiet", severity: "error", description: "Never reports." },
  check() {},
};

const FIXTURE = [
  "# A Bad line.",
  "#== FLAG: the first bad one",
  "Bad",
  "#== FLAG [htaccess]: bad with a safe fix",
  "Good 1",
  "Bad safe",
  "#== OK: the first good one",
  "Good 1",
  "#== OK [fragment] [own-modules]: another good one",
  "Good 2",
  "",
].join("\n");

const TEXTS = [
  "<!--",
  "# not a group, this is the note for people",
  "-->",
  "",
  "# First group",
  "",
  "## no-bad",
  "",
  "The server dislikes `Bad`.",
  "",
  "It says so twice.",
].join("\n");

const fixtures = (id: string): string | undefined =>
  id === "no-bad" ? FIXTURE : undefined;

const build = (texts: string, rules: readonly Rule[] = [noBad]): Page =>
  buildPage(rules, texts, fixtures);

describe("parseExplanations", () => {
  it("reads groups, rules, texts and marks, and skips the note at the top", () => {
    const { groups, problems } = parseExplanations(
      [
        TEXTS,
        "",
        "<!-- wrong: safe fix -->",
        "<!-- right: another -->",
        "<!-- off: No comment helps here. -->",
        "",
        "# Second group",
        "",
        "## quiet",
        "",
        "Nothing to say.",
        "",
      ].join("\n"),
    );
    expect(problems).toEqual([]);
    expect(groups).toEqual([
      {
        title: "First group",
        rules: [
          {
            id: "no-bad",
            text: "The server dislikes `Bad`.\n\nIt says so twice.",
            wrong: "safe fix",
            right: "another",
            off: "No comment helps here.",
          },
        ],
      },
      {
        title: "Second group",
        rules: [{ id: "quiet", text: "Nothing to say." }],
      },
    ]);
  });

  it("reports text that belongs to no rule", () => {
    expect(parseExplanations("# Group\n\nLost words.\n").problems).toEqual([
      'Text outside of a rule: "Lost words.".',
    ]);
  });

  it("reports a rule that stands before the first group", () => {
    expect(parseExplanations("## early\n\nText.\n").problems).toEqual([
      "early stands before the first group.",
    ]);
  });
});

describe("readSnippets", () => {
  it("splits a fixture at its FLAG and OK lines and reads the tags", () => {
    expect(readSnippets(FIXTURE)).toEqual([
      { kind: "FLAG", why: "the first bad one", tags: [], text: "Bad\n" },
      {
        kind: "FLAG",
        why: "bad with a safe fix",
        tags: ["htaccess"],
        text: "Good 1\nBad safe\n",
      },
      { kind: "OK", why: "the first good one", tags: [], text: "Good 1\n" },
      {
        kind: "OK",
        why: "another good one",
        tags: ["fragment", "own-modules"],
        text: "Good 2\n\n",
      },
    ]);
  });

  it("reads a snippet line without a reason", () => {
    expect(readSnippets("# One.\n#== OK\nGood\n")[0]).toMatchObject({
      kind: "OK",
      why: "",
    });
  });
});

describe("plain", () => {
  it("escapes what Markdown would read as markup", () => {
    expect(plain("<VirtualHost> _default_ *:80 $1 `x` a|b [P] ~ \\ &lt;")).toBe(
      "\\<VirtualHost> \\_default\\_ \\*:80 &#36;1 \\`x\\` a\\|b \\[P] \\~ \\\\ &amp;lt;",
    );
  });

  it("leaves ordinary text alone", () => {
    expect(plain('Add "Options +FollowSymLinks" (AH00670).')).toBe(
      'Add "Options +FollowSymLinks" (AH00670).',
    );
  });
});

describe("table", () => {
  it("pads every cell to the width of its column", () => {
    expect(
      table(
        ["Rule", "Fix"],
        [
          ["a", "none"],
          ["longer-id", "safe"],
        ],
      ),
    ).toEqual([
      "| Rule      | Fix  |",
      "| --------- | ---- |",
      "| a         | none |",
      "| longer-id | safe |",
    ]);
  });

  it("gives a narrow column three dashes", () => {
    expect(table(["A"], [["b"]])).toEqual(["| A   |", "| --- |", "| b   |"]);
  });
});

/** The "Fix" line of the page for one fixture text. */
const fixLineOf = (fixture: string): string =>
  /- Fix: (.*)/.exec(buildPage([noBad], TEXTS, () => fixture).markdown)![1]!;

/** What stops the page from being built for one fixture text. */
const problemsOf = (fixture: string): string[] =>
  buildPage([noBad], TEXTS, () => fixture).problems;

describe("buildPage", () => {
  it("shows the first FLAG and the first OK snippet and what the rule says", () => {
    const { markdown, problems } = build(TEXTS);
    expect(problems).toEqual([]);
    expect(markdown).toContain(
      [
        "### no-bad",
        "",
        "A Bad line inside \\<Section> with &#36;1 in it.",
        "",
        "- Default severity: warning",
        "- Fix: safe",
        "- Apache manual: <https://example.com/manual#bad>",
        "",
        "The server dislikes `Bad`.",
        "",
        "It says so twice.",
        "",
        "**Wrong:** the first bad one",
        "",
        "```apache",
        "Bad",
        "```",
        "",
        "Reported on line 1, as warning:",
        "",
        "> Bad is not good in \\<Directory>, says nobody.",
        "",
        "**Right:** the first good one",
        "",
        "```apache",
        "Good 1",
        "```",
        "",
        'Switch it off with `"no-bad": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line no-bad` above it.',
      ].join("\n"),
    );
  });

  it("shows the marked snippets, their tags and the fix that was offered", () => {
    const { markdown, problems } = build(
      `${TEXTS}\n\n<!-- wrong: safe fix -->\n<!-- right: Good 2 -->\n<!-- off: No comment helps. -->\n`,
    );
    expect(problems).toEqual([]);
    expect(markdown).toContain(
      [
        "**Wrong:** bad with a safe fix",
        "",
        "```apache",
        "Good 1",
        "Bad safe",
        "```",
        "",
        "The text is the content of a `.htaccess` file.",
        "",
        "Reported on line 2, as warning:",
        "",
        "> Bad is not good in \\<Directory>, says safe.",
        "",
        "Fix offered: Write Good (safe).",
        "",
        "**Right:** another good one",
        "",
        "```apache",
        "Good 2",
        "```",
        "",
        "The text is a part of a larger configuration. The `LoadModule` lines shown are the whole module list.",
        "",
        'Switch it off with `"no-bad": "off"` in the `rules` setting. No comment helps.',
      ].join("\n"),
    );
  });

  it("names the kinds of fix the rule offered on all of its FLAG snippets", () => {
    expect(fixLineOf("# x.\n#== FLAG\nBad\n")).toBe("none");
    expect(fixLineOf("# x.\n#== FLAG\nBad manual\n")).toBe("manual");
    expect(fixLineOf("# x.\n#== FLAG\nBad\n#== FLAG\nBad safe\n")).toBe("safe");
    expect(fixLineOf("# x.\n#== FLAG\nBad safe\n#== FLAG\nBad manual\n")).toBe(
      "safe or manual, depending on the case",
    );
    // A fix on a snippet the rule must not report is not counted.
    expect(fixLineOf("# x.\n#== FLAG\nBad\n#== OK\nBad safe\n")).toBe("none");
  });

  it("lists every rule in one table, in the order of the ids", () => {
    const { markdown, problems } = build(
      `${TEXTS}\n\n# Second group\n\n## a-first\n\nText.\n`,
      [noBad, { ...quiet, meta: { ...quiet.meta, id: "a-first" } }],
    );
    expect(problems).toEqual(["a-first has no fixture file."]);
    const rows = markdown
      .split("\n")
      .filter((line) => line.startsWith("| ["))
      .map((line) => line.split("|").map((cell) => cell.trim()));
    expect(rows).toEqual([
      ["", "[a-first](#a-first)", "error", "none", "Never reports.", ""],
      [
        "",
        "[no-bad](#no-bad)",
        "warning",
        "safe",
        "A Bad line inside \\<Section> with &#36;1 in it.",
        "",
      ],
    ]);
    expect(markdown).toContain("The checker has 2 rules.");
    expect(build(TEXTS).markdown).toContain("The checker has 1 rule.");
    // The groups keep the order of the texts, not of the ids.
    expect(markdown.indexOf("## First group")).toBeLessThan(
      markdown.indexOf("## Second group"),
    );
    expect(markdown.indexOf("### no-bad")).toBeLessThan(
      markdown.indexOf("### a-first"),
    );
  });

  it("writes out characters that cannot be seen", () => {
    const fixture =
      "# x.\n#== FLAG\nBad\u00a0one \t\n\uFEFFBad\n#== OK\nGood\n";
    const { markdown } = buildPage([noBad], TEXTS, () => fixture);
    expect(markdown).toContain(
      [
        "```apache",
        "Bad<U+00A0>one<space><tab>",
        "<U+FEFF>Bad",
        "```",
        "",
        "`<U+00A0>` stands for the character with that code, which cannot be seen in the file. `<space>` and `<tab>` stand for a space and a tab at the end of a line.",
      ].join("\n"),
    );
  });

  it("reports a rule without a text", () => {
    expect(build(TEXTS, [noBad, quiet]).problems).toEqual([
      "quiet has no text in explanations.md.",
    ]);
  });

  it("reports a text without a rule", () => {
    expect(build(`${TEXTS}\n\n## gone\n\nOld words.\n`).problems).toEqual([
      "gone has a text, but there is no rule of that name.",
    ]);
  });

  it("reports a text that is there twice, and an empty one", () => {
    expect(build(`${TEXTS}\n\n## no-bad\n\nAgain.\n`).problems).toEqual([
      "no-bad has two texts.",
    ]);
    expect(build("# Group\n\n## no-bad\n").problems).toEqual([
      "no-bad has an empty text.",
    ]);
  });

  it("reports a fixture that lacks a FLAG or an OK snippet", () => {
    expect(problemsOf("# x.\n#== OK\nGood\n")).toEqual([
      "no-bad: the fixture has no FLAG snippet.",
    ]);
    expect(problemsOf("# x.\n#== FLAG\nBad\n")).toEqual([
      "no-bad: the fixture has no OK snippet.",
    ]);
  });

  it("reports a rule that says nothing about its wrong example", () => {
    const fixture =
      "# x.\n#== FLAG: not bad at all\nGood\n#== FLAG\nGood\n#== OK\nGood\n";
    expect(buildPage([noBad], TEXTS, () => fixture).problems).toEqual([
      "no-bad: the rule reports nothing on its wrong example (not bad at all).",
    ]);
    expect(
      buildPage([noBad], `${TEXTS}\n\n<!-- wrong: #== -->\n`, () =>
        fixture.replace("#== FLAG\nGood", "#== FLAG\nGood #=="),
      ).problems,
    ).toEqual([
      "no-bad: the rule reports nothing on its wrong example (the first FLAG snippet).",
    ]);
  });

  // What a comment silences is known only when the other rules have run,
  // and the rule says nothing until it is asked to.
  it("names the other rules that report the right example", () => {
    // Reports every directive, so also the right example of no-bad.
    const strict: Rule = {
      meta: { id: "strict", severity: "information", description: "Strict." },
      check({ document, report }) {
        for (const node of document.nodes) {
          if (node.type === "directive") report({ at: node, message: "No." });
        }
      },
    };
    const note =
      "Other rules still report this example: [strict](#strict), information.";
    const alone = build(TEXTS).markdown;
    expect(alone).toContain("**Right:** the first good one");
    expect(alone).not.toContain("Other rules still report");
    const { markdown } = build(TEXTS, [noBad, strict]);
    expect(markdown.slice(markdown.indexOf("**Right:**"))).toContain(
      `Good 1\n\`\`\`\n\n${note}\n`,
    );
    // The wrong example is wrong anyway: no such sentence there.
    expect(markdown.split(note)).toHaveLength(2);
  });

  it("runs the rule for comments that silence nothing with every rule, switched on", () => {
    const texts = `${TEXTS}\n\n## unused-disable-comment\n\nLeft behind.\n`;
    const unusedFixture = [
      "# x.",
      "#== FLAG: one of the two rules reports nothing",
      "# httpd-lint: disable-next-line no-bad, quiet",
      "Bad",
      "#== OK: the comment silences a finding",
      "# httpd-lint: disable-next-line no-bad",
      "Bad",
      "",
    ].join("\n");
    const { markdown, problems } = buildPage(
      [noBad, quiet, unusedDisableComment],
      `${texts}\n## quiet\n\nNothing to say.\n`,
      (id) =>
        id === "unused-disable-comment"
          ? unusedFixture
          : id === "quiet"
            ? "# x.\n#== OK\nGood\n"
            : FIXTURE,
    );
    // "quiet" never reports, so its fixture has no FLAG snippet.
    expect(problems).toEqual(["quiet: the fixture has no FLAG snippet."]);
    expect(markdown).toContain(
      [
        "Reported on line 1, as information:",
        "",
        '> "quiet" reports nothing on the lines this comment covers. The name can be removed from the comment.',
      ].join("\n"),
    );
  });

  it("reports a mark that fits no snippet of its kind", () => {
    // "first good one" is the title of an OK snippet, so it is no FLAG.
    const texts = `${TEXTS}\n\n<!-- wrong: first good one -->\n<!-- right: no such text -->\n`;
    expect(build(texts).problems).toEqual([
      'no-bad: no FLAG snippet holds "first good one".',
      'no-bad: no OK snippet holds "no such text".',
    ]);
  });
});

/** A rule that reports every directive, section tag and line of tags that holds `word`. */
const flags = (id: string, word: string): Rule => ({
  meta: { id, severity: "warning", description: `Reports ${word}.` },
  check({ document, report }) {
    for (const node of walk(document.nodes)) {
      if (node.type === "comment") continue;
      const text = node.type === "template" ? node.text : node.name;
      if (!text.includes(word)) continue;
      report({
        at: node.type === "template" ? node.range : node,
        message: `${word} found.`,
      });
    }
  },
});

describe("what the page says about the comments that switch rules off", () => {
  const intro = build(TEXTS).markdown;
  const ruleList = [flags("no-old", "Old"), flags("no-odd", "Odd")];
  /** The findings of a text, each as "line rule", for a file with these lines. */
  const findings = (...lines: string[]): string[] =>
    lint(`${lines.join("\n")}\n`, { ruleList }).diagnostics.map(
      (finding) => `${finding.range.start.line + 1} ${finding.rule}`,
    );

  it("prints every fact, and a table of the three comments", () => {
    for (const fact of Object.values(COMMENT_FACTS)) {
      expect(intro).toContain(`\n- ${fact}\n`);
    }
    expect(intro).toContain(
      [
        "| Comment                                 | What it does                                   |",
        "| --------------------------------------- | ---------------------------------------------- |",
        "| `# httpd-lint: disable-next-line <ids>` | Switches the rules off for the next statement. |",
        "| `# httpd-lint: disable <ids>`           | Switches the rules off from this line on.      |",
        "| `# httpd-lint: enable <ids>`            | Switches the rules on again from this line on. |",
      ].join("\n"),
    );
  });

  it("is right about the ids", () => {
    expect(COMMENT_FACTS.ids).toContain("with spaces or commas between them");
    expect(COMMENT_FACTS.ids).toContain("With no id, every rule is meant.");
    const both = ["OldOdd 1", "OldOdd 2"];
    expect(findings(...both)).toEqual([
      "1 no-odd",
      "1 no-old",
      "2 no-odd",
      "2 no-old",
    ]);
    for (const ids of [
      "no-old no-odd",
      "no-old,no-odd",
      "no-old, no-odd",
      "",
    ]) {
      expect(
        findings(`# httpd-lint: disable-next-line ${ids}`, ...both),
        `the ids "${ids}"`,
      ).toEqual(["3 no-odd", "3 no-old"]);
    }
    expect(findings("# httpd-lint: disable-next-line no-old", ...both)).toEqual(
      ["2 no-odd", "3 no-odd", "3 no-old"],
    );
    expect(findings("# httpd-lint: disable", ...both)).toEqual([]);
  });

  it("is right about the next statement", () => {
    expect(COMMENT_FACTS.nextStatement).toContain(
      "the next directive or section tag, with every line that a backslash joins to it",
    );
    // The finding of line 3 starts on a line the backslash joined on.
    expect(
      findings(
        "# httpd-lint: disable-next-line",
        "Old one \\",
        "  two",
        "Old three",
      ),
    ).toEqual(["4 no-old"]);
    expect(
      findings("# httpd-lint: disable-next-line", "</Old>", "Old"),
    ).toEqual(["3 no-old"]);
    expect(COMMENT_FACTS.nextStatement).toContain(
      "In a template a line of tags is a statement too.",
    );
    expect(
      findings("# httpd-lint: disable-next-line", "{{> Old}}", "{{> Old}}"),
    ).toEqual(["3 no-old"]);
  });

  it("is right about blank lines and other comments in between", () => {
    expect(COMMENT_FACTS.inBetween).toContain(
      "Blank lines and other comments may stand between",
    );
    expect(
      findings(
        "# httpd-lint: disable-next-line no-old",
        "",
        "# Kept for the old clients.",
        "Old",
        "Old",
      ),
    ).toEqual(["5 no-old"]);
    expect(COMMENT_FACTS.inBetween).toContain(
      "both hold for the statement below them",
    );
    expect(
      findings(
        "# httpd-lint: disable-next-line no-old",
        "# httpd-lint: disable-next-line no-odd",
        "OldOdd",
        "OldOdd",
      ),
    ).toEqual(["4 no-odd", "4 no-old"]);
  });

  it("is right about a section", () => {
    expect(COMMENT_FACTS.sectionTag).toContain(
      "the opening tag only, not the lines inside",
    );
    expect(
      findings("# httpd-lint: disable-next-line", "<Old>", "    Old", "</Old>"),
    ).toEqual(["3 no-old"]);
  });

  it("is right about where disable and enable start and end", () => {
    expect(COMMENT_FACTS.fromOwnLine).toContain(
      "hold from their own line to the end of the file, or to the next comment that says otherwise",
    );
    expect(
      findings(
        "Old",
        "# httpd-lint: disable no-old",
        "Old",
        "",
        "Old",
        "# httpd-lint: enable no-old",
        "Old",
      ),
    ).toEqual(["1 no-old", "7 no-old"]);
    expect(findings("# httpd-lint: disable no-old", "Old", "Old")).toEqual([]);
  });

  it("is right about the later comment", () => {
    expect(COMMENT_FACTS.laterWins).toContain(
      "`enable` with no id switches every rule back on.",
    );
    expect(
      findings(
        "# httpd-lint: disable no-old",
        "# httpd-lint: disable no-odd",
        "OldOdd",
        "# httpd-lint: enable",
        "OldOdd",
      ),
    ).toEqual(["5 no-odd", "5 no-old"]);
    expect(COMMENT_FACTS.laterWins).toContain(
      "`enable` with an id switches that rule back on, also after a `disable` with no id.",
    );
    expect(
      findings(
        "# httpd-lint: disable",
        "OldOdd",
        "# httpd-lint: enable no-old",
        "OldOdd",
      ),
    ).toEqual(["4 no-old"]);
    // And the other way round: a later disable wins over an enable.
    expect(
      findings("# httpd-lint: enable", "# httpd-lint: disable", "Old"),
    ).toEqual([]);
  });

  it("is right about words that are not on a comment line", () => {
    expect(COMMENT_FACTS.wholeLine).toContain(
      "the same words after a directive switch nothing off",
    );
    expect(findings("Old # httpd-lint: disable", "Old")).toEqual([
      "1 no-old",
      "2 no-old",
    ]);
  });

  it("is right about the line a finding starts on", () => {
    expect(COMMENT_FACTS.startLine).toBe(
      "A finding is switched off when the line it starts on is covered.",
    );
    // The section starts on line 2, which is covered, and ends on line 4.
    expect(
      findings("# httpd-lint: disable-next-line", "<Old>", "</Old>"),
    ).toEqual([]);
  });

  it("shows an example that has no finding of the rules it names", () => {
    const example = /In the file[^]*?```apache\n([^]*?)```/.exec(intro)![1]!;
    expect(example).toContain("# httpd-lint: disable-next-line");
    expect(example).toContain("# httpd-lint: enable");
    const named = [...example.matchAll(/httpd-lint: \S+ (.+)/g)].flatMap(
      (match) => match[1]!.split(/[\s,]+/),
    );
    const known = new Set(defaultRules.map((rule) => rule.meta.id));
    expect(named.filter((id) => !known.has(id))).toEqual([]);
    const reported = lint(example, { wholeConfig: false }).diagnostics.map(
      (finding) => finding.rule,
    );
    expect(reported.filter((id) => named.includes(id))).toEqual([]);
  });
});

/** A stand-in for the disk that keeps what the program wrote and said. */
interface Recorded {
  written: string[];
  logged: string[];
  errors: string[];
}

const host = (page: Page, onDisk?: string): Host & Recorded => {
  const written: string[] = [];
  const logged: string[] = [];
  const errors: string[] = [];
  return {
    written,
    logged,
    errors,
    build: () => page,
    read: () => onDisk,
    write: (markdown) => void written.push(markdown),
    log: (line) => void logged.push(line),
    error: (line) => void errors.push(line),
  };
};

describe("run", () => {
  const good: Page = { markdown: "# Rules\n", problems: [] };

  it("writes the page", () => {
    const used = host(good, "old");
    expect(run([], used)).toBe(0);
    expect(used.written).toEqual(["# Rules\n"]);
    expect(used.logged).toEqual(["Wrote docs/rules.md."]);
    expect(used.errors).toEqual([]);
  });

  it("with --check passes when the page on disk is the same, and writes nothing", () => {
    const used = host(good, "# Rules\n");
    expect(run(["--check"], used)).toBe(0);
    expect(used.written).toEqual([]);
    expect(used.errors).toEqual([]);
  });

  it("with --check fails when the page on disk differs or is missing", () => {
    for (const onDisk of ["# Rules\n\nold\n", undefined]) {
      const used = host(good, onDisk);
      expect(run(["--check"], used)).toBe(1);
      expect(used.written).toEqual([]);
      expect(used.errors.join("\n")).toContain(
        "Run: node scripts/build-rule-docs.ts",
      );
    }
  });

  it("writes nothing while there is a problem, and names it", () => {
    for (const args of [[], ["--check"]]) {
      const used = host({ markdown: "x", problems: ["quiet has no text."] });
      expect(run(args, used)).toBe(1);
      expect(used.written).toEqual([]);
      expect(used.errors).toEqual([
        "docs/rules.md cannot be built:",
        "  quiet has no text.",
      ]);
    }
  });

  it("refuses an option it does not know", () => {
    const used = host(good);
    expect(run(["--chek"], used)).toBe(2);
    expect(used.written).toEqual([]);
    expect(used.errors).toEqual([
      'Unknown option "--chek". The only option is --check.',
    ]);
  });
});

describe("the page of this repository", () => {
  const page = buildFromDisk();
  const { groups } = parseExplanations(readFileSync(EXPLANATIONS_FILE, "utf8"));
  const texts = groups.flatMap((group) => group.rules);

  it("has a text for every rule", () => {
    const withText = new Set(texts.map((text) => text.id));
    expect(
      defaultRules
        .map((rule) => rule.meta.id)
        .filter((id) => !withText.has(id)),
    ).toEqual([]);
  });

  it("has a rule for every text", () => {
    const known = new Set(defaultRules.map((rule) => rule.meta.id));
    expect(texts.map((text) => text.id).filter((id) => !known.has(id))).toEqual(
      [],
    );
  });

  it("can be built: every rule has a text and both examples, and reports its wrong one", () => {
    expect(page.problems).toEqual([]);
  });

  // A reader copies the right example. One that another rule reports as an
  // error or a warning teaches a mistake: pick another one with a mark in
  // explanations.md, or repair the snippet.
  it("has no right example that another rule reports as an error or a warning", () => {
    const notes = page.markdown
      .split("\n")
      .filter((line) => line.includes("Other rules still report this example"));
    expect(notes.filter((line) => /, (error|warning)\b/.test(line))).toEqual(
      [],
    );
  });

  it("does not show one text as the wrong and as the right example", () => {
    const same = page.markdown
      .split(/^### /m)
      .slice(1)
      .filter((entry) => {
        const [wrong, right] = [
          ...entry.matchAll(/^```apache\n([^]*?)^```$/gm),
        ].map((match) => match[1]);
        return wrong !== undefined && wrong === right;
      })
      .map((entry) => entry.split("\n", 1)[0]);
    expect(same).toEqual([]);
  });

  it("has a heading for every rule id, so that docs/rules.md#<id> leads to the rule", () => {
    const headings = new Set(
      [...page.markdown.matchAll(/^### (\S+)$/gm)].map((match) => match[1]),
    );
    expect(
      defaultRules
        .map((rule) => rule.meta.id)
        .filter((id) => !headings.has(id)),
    ).toEqual([]);
    expect(headings.size).toBe(defaultRules.length);
  });

  // Fails when a rule, a fixture or a text was changed and the page was not
  // written again. Run: node scripts/build-rule-docs.ts
  it("is what docs/rules.md holds", () => {
    expect(readFileSync(OUTPUT_FILE, "utf8")).toBe(page.markdown);
  });
});
