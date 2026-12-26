import {
  CodeActionKind,
  type CodeAction,
  type Diagnostic as LspDiagnostic,
} from "vscode-languageserver";
import { describe, expect, it } from "vitest";
import { lint, type LintOptions } from "../core/lint.ts";
import { analyzeText } from "./analysis.ts";
import { bomDiagnostic } from "./bom.ts";
import {
  codeActionsFor,
  disableEdits,
  FIX_ALL_KIND,
  fixAllAction,
  safeFixEdits,
  SHOW_RULE_DOCS_COMMAND,
} from "./code-actions.ts";
import { SOURCE, toLspDiagnostic, type FixData } from "./diagnostics.ts";
import { applyEdits } from "./test-support.ts";
import { cpuMs } from "../core/testing/cpu-time.ts";

const URI = "file:///srv/www/.htaccess";
const HTACCESS: LintOptions = { fileKind: "htaccess" };

/** What the checker reports for a text, as the server sends it. */
const findings = (text: string, rule?: string): LspDiagnostic[] =>
  lint(text, HTACCESS)
    .diagnostics.filter((found) => rule === undefined || found.rule === rule)
    .map(toLspDiagnostic);

const rulesReported = (text: string): string[] =>
  lint(text, HTACCESS).diagnostics.map((found) => found.rule);

/**
 * The actions for problems an editor asks about. `published` is what the
 * server sent for the text; by default the editor asks about just those.
 */
const actions = (
  text: string,
  diagnostics: LspDiagnostic[],
  published: LspDiagnostic[] = diagnostics,
): CodeAction[] =>
  codeActionsFor(analyzeText(text, HTACCESS), URI, diagnostics, published);

const titled = (list: CodeAction[], title: string): CodeAction => {
  const action = list.find((candidate) => candidate.title === title);
  if (!action) {
    throw new Error(
      `No action "${title}" in: ${list.map((item) => item.title).join(" | ")}`,
    );
  }
  return action;
};

const run = (text: string, action: CodeAction): string =>
  applyEdits(text, action.edit?.changes?.[URI] ?? []);

/** A problem of the checker made by hand, for places no rule reports on. */
const handmade = (rule: string, line: number): LspDiagnostic => ({
  range: { start: { line, character: 0 }, end: { line, character: 3 } },
  message: "A problem.",
  code: rule,
  source: SOURCE,
  codeDescription: { href: `https://example.com/rules#${rule}` },
});

const LIMIT = "<Limit get>\n  Require all denied\n</Limit>\n";

/** For each fix of one problem: whether its action is the preferred one. */
const preferred = (fixes: FixData[]): boolean[] => {
  const finding: LspDiagnostic = {
    ...handmade("some-rule", 0),
    data: { fixes },
  };
  const found = actions(LIMIT, [finding]);
  return fixes.map((fix) => titled(found, fix.title).isPreferred === true);
};

describe("the fixes of a rule", () => {
  it("offers each fix as a quick fix that changes the file", () => {
    const [finding] = findings(LIMIT, "limit-method-spelling");
    const fix = titled(actions(LIMIT, [finding!]), "Replace with GET");
    expect(fix.kind).toBe(CodeActionKind.QuickFix);
    expect(fix.diagnostics).toEqual([finding]);
    expect(run(LIMIT, fix)).toBe(
      "<Limit GET>\n  Require all denied\n</Limit>\n",
    );
  });

  it("prefers a fix that is safe, and never one a person has to decide on", () => {
    const safe: FixData = { title: "The safe way", edits: [], safe: true };
    const manual: FixData = { title: "One way", edits: [], safe: false };
    expect(preferred([safe])).toEqual([true]);
    expect(preferred([manual])).toEqual([false]);
    expect(preferred([manual, safe])).toEqual([false, true]);
    expect(preferred([manual, { ...manual, title: "Another way" }])).toEqual([
      false,
      false,
    ]);
    // Two safe fixes are two answers: the editor must not pick one itself.
    expect(preferred([safe, { ...safe, title: "Also safe" }])).toEqual([
      false,
      false,
    ]);
  });

  it("finds the fix again when the editor sent the problem back without its data", () => {
    const [finding] = findings(LIMIT, "limit-method-spelling");
    const { data: _data, ...bare } = finding!;
    expect(actions(LIMIT, [bare]).map((action) => action.title)).not.toContain(
      "Replace with GET",
    );
    const fix = titled(actions(LIMIT, [bare], [finding!]), "Replace with GET");
    expect(run(LIMIT, fix)).toBe(
      "<Limit GET>\n  Require all denied\n</Limit>\n",
    );
  });

  it("offers nothing for a problem the server did not send for this text", () => {
    const [finding] = findings(LIMIT, "limit-method-spelling");
    // The text got a line on top since: the old problem points one line too high.
    const now = `# a comment\n${LIMIT}`;
    expect(actions(now, [finding!], findings(now))).toEqual([]);
    expect(actions(LIMIT, [finding!], [])).toEqual([]);
  });

  it("takes the edits from what the server sent, not from what came back", () => {
    const [finding] = findings(LIMIT, "limit-method-spelling");
    const changed: LspDiagnostic = {
      ...finding!,
      data: {
        fixes: [
          {
            title: "Replace with GET",
            edits: [{ range: finding!.range, newText: "something else" }],
            safe: true,
          },
        ],
      },
    };
    const fix = titled(
      actions(LIMIT, [changed], [finding!]),
      "Replace with GET",
    );
    expect(run(LIMIT, fix)).toBe(
      "<Limit GET>\n  Require all denied\n</Limit>\n",
    );
  });

  it("puts fixes first, then the comments, then the documentation", () => {
    const all = findings(LIMIT);
    expect(actions(LIMIT, all).map((action) => action.title)).toEqual([
      "Replace with GET",
      "Disable limit-leaves-methods-open for this line",
      "Disable limit-method-spelling for this line",
      "Show documentation for limit-leaves-methods-open",
      "Show documentation for limit-method-spelling",
    ]);
  });

  it("offers nothing for the problems of another tool", () => {
    const other: LspDiagnostic = {
      ...handmade("x", 0),
      source: "another-tool",
    };
    const numbered: LspDiagnostic = { ...handmade("x", 0), code: 12 };
    expect(actions(LIMIT, [other, numbered])).toEqual([]);
    expect(actions(LIMIT, [])).toEqual([]);
  });
});

describe("Disable <rule> for this line", () => {
  it("puts the comment above the line, and the checker then stays quiet", () => {
    const [finding] = findings(LIMIT, "limit-method-spelling");
    const action = titled(
      actions(LIMIT, [finding!]),
      "Disable limit-method-spelling for this line",
    );
    const changed = run(LIMIT, action);
    expect(changed).toBe(
      "# httpd-lint: disable-next-line limit-method-spelling\n" + LIMIT,
    );
    expect(rulesReported(LIMIT)).toContain("limit-method-spelling");
    expect(rulesReported(changed)).not.toContain("limit-method-spelling");
    // The other rule on the same line still reports.
    expect(rulesReported(changed)).toContain("limit-leaves-methods-open");
  });

  it("gives the comment the indentation of the line", () => {
    const text =
      "<Files a.html>\n\t<Limit get>\n\t\tRequire all denied\n\t</Limit>\n</Files>\n";
    const [finding] = findings(text, "limit-method-spelling");
    const changed = run(
      text,
      titled(
        actions(text, [finding!]),
        "Disable limit-method-spelling for this line",
      ),
    );
    expect(changed.split("\n")[1]).toBe(
      "\t# httpd-lint: disable-next-line limit-method-spelling",
    );
    expect(rulesReported(changed)).not.toContain("limit-method-spelling");
  });

  it("adds the rule to a comment that is already above the line", () => {
    const text =
      "# httpd-lint: disable-next-line limit-leaves-methods-open\n" + LIMIT;
    const [finding] = findings(text, "limit-method-spelling");
    expect(finding!.range.start.line).toBe(1);
    const changed = run(
      text,
      titled(
        actions(text, [finding!]),
        "Disable limit-method-spelling for this line",
      ),
    );
    expect(changed).toBe(
      "# httpd-lint: disable-next-line limit-leaves-methods-open limit-method-spelling\n" +
        LIMIT,
    );
    expect(rulesReported(changed)).toEqual([]);
  });

  it("keeps the line ending of the file", () => {
    const text = LIMIT.replaceAll("\n", "\r\n");
    const [finding] = findings(text, "limit-method-spelling");
    const changed = run(
      text,
      titled(
        actions(text, [finding!]),
        "Disable limit-method-spelling for this line",
      ),
    );
    expect(
      changed.startsWith(
        "# httpd-lint: disable-next-line limit-method-spelling\r\n<Limit",
      ),
    ).toBe(true);
    expect(changed).not.toMatch(/[^\r]\n/);
  });

  it("wraps a statement over several lines when the problem is on a later line", () => {
    const text = "<Limit GET \\\n  post>\n  Require all denied\n</Limit>\n";
    const [finding] = findings(text, "limit-method-spelling");
    expect(finding!.range.start.line).toBe(1);
    const changed = run(
      text,
      titled(
        actions(text, [finding!]),
        "Disable limit-method-spelling for this line",
      ),
    );
    expect(changed).toBe(
      "# httpd-lint: disable limit-method-spelling\n<Limit GET \\\n  post>\n# httpd-lint: enable limit-method-spelling\n  Require all denied\n</Limit>\n",
    );
    expect(rulesReported(changed)).not.toContain("limit-method-spelling");
  });

  it("offers one comment for two problems of one rule on one line", () => {
    const text = "<Limit get post>\n  Require all denied\n</Limit>\n";
    const both = findings(text, "limit-method-spelling");
    expect(both).toHaveLength(2);
    const titles = actions(text, both).map((action) => action.title);
    expect(
      titles.filter(
        (title) => title === "Disable limit-method-spelling for this line",
      ),
    ).toHaveLength(1);
    expect(
      titles.filter(
        (title) => title === "Show documentation for limit-method-spelling",
      ),
    ).toHaveLength(1);
  });
});

describe("Disable <rule>, asked about several lines at once", () => {
  const TWICE = `${LIMIT}${LIMIT}`;

  it("says which line each comment is for", () => {
    const both = findings(TWICE, "limit-method-spelling");
    expect(both.map((finding) => finding.range.start.line)).toEqual([0, 3]);
    const found = actions(TWICE, both);
    const titles = found.map((action) => action.title);
    expect(titles).toContain("Replace with GET (line 1)");
    expect(titles).toContain("Replace with GET (line 4)");
    expect(titles).toContain("Disable limit-method-spelling for line 1");
    expect(titles).toContain("Disable limit-method-spelling for line 4");
    expect(new Set(titles).size).toBe(titles.length);
    expect(
      run(TWICE, titled(found, "Disable limit-method-spelling for line 4")),
    ).toBe(
      `${LIMIT}# httpd-lint: disable-next-line limit-method-spelling\n${LIMIT}`,
    );
  });

  it("still says this line when each rule has one line", () => {
    const titles = actions(TWICE, [
      findings(TWICE, "limit-method-spelling")[0]!,
      findings(TWICE, "limit-leaves-methods-open")[1]!,
    ]).map((action) => action.title);
    expect(titles).toContain("Disable limit-method-spelling for this line");
    expect(titles).toContain("Disable limit-leaves-methods-open for this line");
  });
});

describe("the byte-order mark", () => {
  it("gets no comment, because none can stand before the first character", () => {
    const mark = bomDiagnostic()!;
    expect(actions(LIMIT, [mark]).map((action) => action.title)).toEqual([
      "Show documentation for byte-order-mark",
    ]);
  });
});

describe("where a comment would switch nothing off", () => {
  it("none is offered for a comment that silences nothing", () => {
    const text =
      "# httpd-lint: disable-next-line listen-overlap\nRewriteEngine On\n";
    const found = lint(text, {
      ...HTACCESS,
      reportUnusedDisable: true,
    }).diagnostics.map(toLspDiagnostic);
    expect(found.map((problem) => problem.code)).toEqual([
      "unused-disable-comment",
    ]);
    expect(actions(text, found).map((action) => action.title)).toEqual([
      "Show documentation for unused-disable-comment",
    ]);
  });

  it("none is offered when the settings say that comments are not read", () => {
    const options: LintOptions = { ...HTACCESS, inlineConfig: false };
    const found = lint(LIMIT, options).diagnostics.map(toLspDiagnostic);
    const titles = codeActionsFor(
      analyzeText(LIMIT, options),
      URI,
      found,
      found,
    ).map((action) => action.title);
    expect(titles).toContain("Replace with GET");
    expect(titles.filter((title) => title.startsWith("Disable"))).toEqual([]);
  });
});

/** The text after the comment for a rule is added, or null when nothing is to add. */
const edit = (text: string, rule: string, line: number) => {
  const edits = disableEdits(analyzeText(text), rule, line);
  return edits && applyEdits(text, edits);
};

describe("disableEdits", () => {
  it("does nothing when the comment above names the rule already", () => {
    const text = "# httpd-lint: disable-next-line a-rule b-rule\nListen 80\n";
    expect(edit(text, "b-rule", 1)).toBeNull();
    expect(edit(text, "c-rule", 1)).toBe(
      "# httpd-lint: disable-next-line a-rule b-rule c-rule\nListen 80\n",
    );
  });

  it("does nothing when the comment above switches every rule off", () => {
    expect(
      edit("# httpd-lint: disable-next-line\nListen 80\n", "a-rule", 1),
    ).toBeNull();
  });

  it("adds a line of its own above another kind of comment", () => {
    expect(edit("# The port.\nListen 80\n", "a-rule", 1)).toBe(
      "# The port.\n# httpd-lint: disable-next-line a-rule\nListen 80\n",
    );
  });

  it("closes the span after the last line of a file without a final line ending", () => {
    expect(edit("Listen 80 \\\n  http", "a-rule", 1)).toBe(
      "# httpd-lint: disable a-rule\nListen 80 \\\n  http\n# httpd-lint: enable a-rule",
    );
  });

  it("gives nothing for a line the file does not have", () => {
    expect(edit("Listen 80\n", "a-rule", 7)).toBeNull();
    expect(edit("Listen 80\n", "a-rule", -1)).toBeNull();
  });
});

describe("Show documentation for <rule>", () => {
  it("runs the server's command with the link of the rule", () => {
    const [finding] = findings(LIMIT, "limit-method-spelling");
    const action = titled(
      actions(LIMIT, [finding!]),
      "Show documentation for limit-method-spelling",
    );
    expect(action.edit).toBeUndefined();
    expect(action.command).toEqual({
      title: "Show documentation for limit-method-spelling",
      command: SHOW_RULE_DOCS_COMMAND,
      arguments: [finding!.codeDescription!.href],
    });
    expect(finding!.codeDescription!.href).toMatch(/^https:\/\//);
  });

  it("is not offered for a rule without a link", () => {
    const { codeDescription: _link, ...finding } = handmade("some-rule", 0);
    expect(actions(LIMIT, [finding]).map((action) => action.title)).toEqual([
      "Disable some-rule for this line",
    ]);
  });
});

/** The rules that report on a text that is checked as a server file. */
const reported = (text: string): string[] =>
  lint(text).diagnostics.map((found) => found.rule);

/** The actions for every problem of a text that is checked as a server file. */
const gateActions = (text: string): CodeAction[] => {
  const found = lint(text).diagnostics.map(toLspDiagnostic);
  return codeActionsFor(analyzeText(text), URI, found, found);
};

describe("Disable not-apache-config for this file", () => {
  const FOREIGN = Array.from(
    { length: 12 },
    (_, index) => `setting_${index} = value;`,
  ).join("\n");

  it("switches the rule off for the file, which a comment for one line cannot", () => {
    expect(reported(FOREIGN)).toEqual(["not-apache-config"]);
    const found = gateActions(FOREIGN);
    expect(found.map((action) => action.title)).toEqual([
      "Disable not-apache-config for this file",
      "Show documentation for not-apache-config",
    ]);
    const changed = run(FOREIGN, found[0]!);
    expect(changed).toBe(`# httpd-lint: disable not-apache-config\n${FOREIGN}`);
    expect(reported(changed)).not.toContain("not-apache-config");
    // The other rules now run on the file.
    expect(reported(changed).length).toBeGreaterThan(1);
    // The comment for the next line, as other rules get it, does not help.
    expect(
      reported(`# httpd-lint: disable-next-line not-apache-config\n${FOREIGN}`),
    ).toEqual(["not-apache-config"]);
  });

  it("keeps the line ending of the file", () => {
    const text = FOREIGN.replaceAll("\n", "\r\n");
    const changed = run(text, gateActions(text)[0]!);
    expect(
      changed.startsWith(
        "# httpd-lint: disable not-apache-config\r\nsetting_0",
      ),
    ).toBe(true);
  });
});

/** A problem with one fix that replaces the characters `from` to `to` of a line. */
const withFix = (
  line: number,
  from: number,
  to: number,
  newText: string,
  safe = true,
): LspDiagnostic => ({
  ...handmade("some-rule", line),
  range: {
    start: { line, character: from },
    end: { line, character: Math.max(to, from + 1) },
  },
  data: {
    fixes: [
      {
        title: `Write ${newText}`,
        edits: [
          {
            range: {
              start: { line, character: from },
              end: { line, character: to },
            },
            newText,
          },
        ],
        safe,
      } satisfies FixData,
    ],
  },
});

describe("Fix all safe problems", () => {
  const TEXT = "aaaa bbbb cccc\ndddd eeee\n";
  const fixed = (problems: LspDiagnostic[]): string =>
    applyEdits(TEXT, safeFixEdits(problems));

  it("applies the safe fix of every problem, and no other fix", () => {
    expect(
      fixed([
        withFix(0, 0, 4, "AAAA"),
        withFix(0, 5, 9, "BBBB", false),
        withFix(1, 5, 9, "EEEE"),
      ]),
    ).toBe("AAAA bbbb cccc\ndddd EEEE\n");
  });

  it("is one action for the file, of a kind an editor can run on save", () => {
    const [action, ...rest] = fixAllAction(URI, [withFix(0, 0, 4, "AAAA")]);
    expect(rest).toEqual([]);
    expect(action!.title).toBe("Fix all safe problems");
    expect(action!.kind).toBe("source.fixAll.httpdConfig");
    expect(FIX_ALL_KIND.startsWith(`${CodeActionKind.SourceFixAll}.`)).toBe(
      true,
    );
    expect(run(TEXT, action!)).toBe("AAAA bbbb cccc\ndddd eeee\n");
  });

  it("is not offered when no problem has a safe fix", () => {
    expect(fixAllAction(URI, [])).toEqual([]);
    expect(fixAllAction(URI, [withFix(0, 0, 4, "AAAA", false)])).toEqual([]);
    expect(fixAllAction(URI, [handmade("some-rule", 0)])).toEqual([]);
  });

  it("leaves a fix out that changes text another fix changes", () => {
    // The first problem in the list wins; the other is fixed in the next run.
    expect(fixed([withFix(0, 0, 9, "AAAA"), withFix(0, 5, 9, "BBBB")])).toBe(
      "AAAA cccc\ndddd eeee\n",
    );
    expect(fixed([withFix(0, 5, 9, "BBBB"), withFix(0, 0, 9, "AAAA")])).toBe(
      "aaaa BBBB cccc\ndddd eeee\n",
    );
    expect(fixed([withFix(0, 0, 4, "AAAA"), withFix(0, 0, 4, "ZZZZ")])).toBe(
      "AAAA bbbb cccc\ndddd eeee\n",
    );
  });

  it("applies two fixes that only touch", () => {
    expect(fixed([withFix(0, 0, 4, "AAAA"), withFix(0, 4, 5, "\t")])).toBe(
      "AAAA\tbbbb cccc\ndddd eeee\n",
    );
  });

  it("leaves an insertion out at a place another fix changes or ends at", () => {
    // Which of the two comes first in the text would be anyone's guess.
    for (const at of [0, 2, 4]) {
      expect(fixed([withFix(0, 0, 4, "AAAA"), withFix(0, at, at, "+")])).toBe(
        "AAAA bbbb cccc\ndddd eeee\n",
      );
      expect(fixed([withFix(0, at, at, "+"), withFix(0, 0, 4, "AAAA")])).toBe(
        `${"aaaa".slice(0, at)}+${"aaaa".slice(at)} bbbb cccc\ndddd eeee\n`,
      );
    }
    expect(fixed([withFix(0, 5, 5, "+"), withFix(0, 5, 5, "-")])).toBe(
      "aaaa +bbbb cccc\ndddd eeee\n",
    );
    expect(fixed([withFix(0, 0, 4, "AAAA"), withFix(0, 5, 5, "+")])).toBe(
      "AAAA +bbbb cccc\ndddd eeee\n",
    );
  });

  it("applies a fix of several edits whole or not at all", () => {
    const pair = (second: number): LspDiagnostic => {
      const one = withFix(0, 0, 4, "AAAA");
      const [fix] = (one.data as { fixes: FixData[] }).fixes;
      const other = (
        withFix(1, second, second + 4, "XXXX").data as {
          fixes: FixData[];
        }
      ).fixes[0]!;
      return {
        ...one,
        data: { fixes: [{ ...fix!, edits: [...fix!.edits, ...other.edits] }] },
      };
    };
    expect(fixed([pair(5)])).toBe("AAAA bbbb cccc\ndddd XXXX\n");
    // Its second edit is in the way of a fix that is in already.
    expect(fixed([withFix(1, 5, 9, "EEEE"), pair(5)])).toBe(
      "aaaa bbbb cccc\ndddd EEEE\n",
    );
    // And a later fix may then use the place its first edit would have had.
    expect(
      fixed([withFix(1, 5, 9, "EEEE"), pair(5), withFix(0, 0, 4, "ZZZZ")]),
    ).toBe("ZZZZ bbbb cccc\ndddd EEEE\n");
  });

  it("takes the first safe fix of a problem that has two", () => {
    const one = withFix(0, 0, 4, "AAAA");
    const two = withFix(0, 0, 4, "ZZZZ");
    const manual = withFix(0, 0, 4, "MMMM", false);
    const all = [manual, one, two].flatMap(
      (problem) => (problem.data as { fixes: FixData[] }).fixes,
    );
    expect(fixed([{ ...one, data: { fixes: all } }])).toBe(
      "AAAA bbbb cccc\ndddd eeee\n",
    );
  });

  it("gives the edits in the order of the text, whatever the order of the problems", () => {
    const edits = safeFixEdits([
      withFix(1, 5, 9, "EEEE"),
      withFix(0, 10, 14, "CCCC"),
      withFix(0, 0, 4, "AAAA"),
    ]);
    expect(edits.map((change) => change.newText)).toEqual([
      "AAAA",
      "CCCC",
      "EEEE",
    ]);
  });

  it("leaves the problems of another tool alone", () => {
    const other = { ...withFix(0, 0, 4, "AAAA"), source: "another-tool" };
    expect(safeFixEdits([other])).toEqual([]);
  });

  it("stays quick with thousands of problems", () => {
    const many = Array.from({ length: 20_000 }, (_, index) =>
      withFix(index, 0, 4, "AAAA"),
    );
    const started = cpuMs();
    expect(safeFixEdits(many.toReversed())).toHaveLength(20_000);
    expect(cpuMs() - started).toBeLessThan(2000);
  });

  it("fixes what the checker itself calls safe, and the file is then clean of it", () => {
    const text = "RewriteEngine yes\n";
    const published = lint(text, HTACCESS).diagnostics.map(toLspDiagnostic);
    const safe = published.filter((problem) =>
      (problem.data as { fixes: FixData[] }).fixes.some((fix) => fix.safe),
    );
    // Whether a fix is safe is the rule's to say. This one says so.
    expect(safe.map((problem) => problem.code)).toEqual(["invalid-keyword"]);
    const [action] = fixAllAction(URI, published);
    const changed = run(text, action!);
    expect(changed).toBe("RewriteEngine On\n");
    const left = rulesReported(changed);
    for (const problem of safe) expect(left).not.toContain(problem.code);
  });
});
