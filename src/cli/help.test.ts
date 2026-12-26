/**
 * The examples in the help and in `docs/cli.md` must work as they are
 * written. These tests run against the real rules, not the made-up ones of
 * `run.test.ts`.
 */
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { CONFIG_KEYS, parseConfig } from "../core/config.ts";
import { defaultRules } from "../core/lint.ts";
import type { Rule } from "../core/rules/types.ts";
import { FORMAT_OPTIONS } from "./format-command.ts";
import { HELP_TEXTS, MAIN_HELP } from "./help.ts";
import { LINT_OPTIONS } from "./lint-command.ts";
import { RULES_OPTIONS } from "./rules-command.ts";
import { cli, removeWorkspaces, workspace } from "./test-support.ts";

afterAll(removeWorkspaces);

const docs = readFileSync(
  new URL("../../docs/cli.md", import.meta.url),
  "utf8",
);
const ruleIds = new Set(defaultRules.map((rule) => rule.meta.id));

/** The part of the docs under one heading, up to the next heading of the same level or above. */
const section = (heading: string): string => {
  const start = docs.indexOf(`${heading}\n`);
  expect(start, `the heading "${heading}" in docs/cli.md`).not.toBe(-1);
  const level = heading.indexOf(" ");
  const rest = docs.slice(start + heading.length);
  const next = new RegExp(`^#{1,${level}} `, "m").exec(rest);
  return rest.slice(0, next ? next.index : rest.length);
};

/** The ids in every `--rule id=severity` of a text. */
const ruleOptions = (text: string): string[] =>
  [...text.matchAll(/--rule[ =]([a-z0-9-]+)=/g)].map((match) => match[1]!);

/** The fenced blocks of the docs in one language. */
const blocks = (language: string): string[] =>
  [
    ...docs.matchAll(new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\`\`\``, "g")),
  ].map((match) => match[1]!);

/** The text block of the docs that starts with these words. */
const textSample = (start: string): string => {
  const found = blocks("text").find((block) => block.startsWith(start));
  expect(found, `a text block that starts with ${start}`).toBeDefined();
  return found!;
};

describe("the examples", () => {
  it("name only rules that exist in --rule, in the help", () => {
    const ids = [MAIN_HELP, ...Object.values(HELP_TEXTS)].flatMap(ruleOptions);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.filter((id) => !ruleIds.has(id))).toEqual([]);
  });

  it("name only rules that exist in --rule, in the docs", () => {
    expect(ruleOptions(docs).filter((id) => !ruleIds.has(id))).toEqual([]);
  });

  it("show a settings file in the docs that the tool takes without a complaint", () => {
    const samples = blocks("json").filter((block) =>
      block.includes('"rules": {'),
    );
    expect(samples).toHaveLength(1);
    const { config, problems } = parseConfig(samples[0]!);
    expect(problems).toEqual([]);
    expect(
      Object.keys(config.rules ?? {}).filter((id) => !ruleIds.has(id)),
    ).toEqual([]);
  });

  it("show lines of the rules command in the docs as the command prints them", async () => {
    const { stdout } = await cli(["rules"]);
    const printed = new Set(stdout.split("\n"));
    const lines = textSample("byte-order-mark ").trimEnd().split("\n");
    expect(lines.filter((line) => !printed.has(line))).toEqual([]);
  });

  it("show an entry of rules --format json in the docs as the command prints it", async () => {
    const { stdout } = await cli(["rules", "--format", "json"]);
    const { rules } = JSON.parse(stdout) as { rules: { id: string }[] };
    const entry = blocks("json").find((block) => block.includes('"id":'));
    expect(entry).toBeDefined();
    const shown = (JSON.parse(entry!) as { rules: { id: string }[] }).rules;
    expect(shown.length).toBeGreaterThan(0);
    for (const rule of shown) {
      expect(rules.find((printed) => printed.id === rule.id)).toEqual(rule);
    }
  });

  it("show the three exit codes in the docs as the help does", () => {
    for (const code of ["| 0 ", "| 1 ", "| 2 "]) expect(docs).toContain(code);
    expect(MAIN_HELP).toMatch(/^ {2}0 {2}/m);
    expect(MAIN_HELP).toMatch(/^ {2}1 {2}/m);
    expect(MAIN_HELP).toMatch(/^ {2}2 {2}/m);
  });

  it("say in the docs and in the help that a rule that crashed gives exit code 2", () => {
    const row = section("## Exit codes")
      .split("\n")
      .find((line) => line.startsWith("| 2 "));
    expect(row).toContain("a rule that crashed");
    expect(MAIN_HELP).toMatch(/^ {2}2 {2}.*\n.*a rule that crashed/m);
  });

  // "the rule `some-id`" and the ids in the comment samples.
  it("name only rules that exist where the docs speak of a rule", () => {
    const named = [
      ...[...docs.matchAll(/\brules? `([a-z0-9-]+)`/g)].map(
        (match) => match[1]!,
      ),
      ...[
        ...docs.matchAll(
          /httpd-lint: (?:disable-next-line|disable|enable) ([a-z][a-z0-9-]*)/g,
        ),
      ].map((match) => match[1]!),
    ];
    expect(named.length).toBeGreaterThan(3);
    expect(named.filter((id) => !ruleIds.has(id))).toEqual([]);
  });

  it.each([
    ["lint", "## lint", LINT_OPTIONS],
    ["format", "## format", FORMAT_OPTIONS],
    ["rules", "## rules", RULES_OPTIONS],
  ] as const)(
    "list every option of %s in its part of the docs",
    (_command, heading, table) => {
      const text = section(heading);
      const options = Object.keys(table).map((name) => `--${name}`);
      expect(
        options.filter((option) => !new RegExp(`\`${option}[\` <]`).test(text)),
      ).toEqual([]);
    },
  );

  it("list every key of the settings file in the docs, and no other", () => {
    const rows = section("## The settings file")
      .split("\n")
      .map((line) => /^\| `([A-Za-z]+)` +\|/.exec(line)?.[1])
      .filter((key) => key !== undefined);
    expect(rows).toEqual([...CONFIG_KEYS]);
  });
});

/**
 * The sample outputs in the docs, run on the files they are about: a virtual
 * host that is never closed with a quote that is never closed, and a second
 * file with nothing wrong.
 */
describe("the sample outputs in the docs", () => {
  const files = {
    "conf/httpd.conf": '<VirtualHost *:80>\n    ServerName "example.com\n',
    "conf/apache2.conf": "ServerName example.com\n",
  };

  it("show the stylish report as lint prints it", async () => {
    const result = await cli(["lint", "conf/"], { cwd: workspace(files) });
    expect(result.stdout).toBe(textSample("conf/httpd.conf\n"));
    expect(result.code).toBe(1);
  });

  it("show the one line of a run that finds nothing", async () => {
    const cwd = workspace({
      "conf/httpd.conf": "ServerName example.com\n",
      "conf/apache2.conf": "ServerName example.com\n",
    });
    const { stdout } = await cli(["lint", "conf/"], { cwd });
    expect(docs).toContain(`\`${stdout.trimEnd()}\``);
  });

  it("show the github report as lint prints it", async () => {
    const { stdout } = await cli(["lint", "--format", "github", "conf/"], {
      cwd: workspace(files),
    });
    expect(stdout).toBe(textSample("::error file=conf/httpd.conf"));
  });

  it("show the json report as lint prints it", async () => {
    const shown = blocks("json").find((block) => block.includes('"findings"'));
    expect(shown).toBeDefined();
    // The sample holds the warning alone, so the rule of the error is off.
    const { stdout } = await cli(
      [
        "lint",
        "--format",
        "json",
        "--rule",
        "unclosed-section=off",
        "conf/httpd.conf",
      ],
      { cwd: workspace(files) },
    );
    expect(JSON.parse(stdout)).toEqual(JSON.parse(shown!));
  });

  it("show the line for a text that is not Apache configuration", async () => {
    const foreign = blocks("nginx");
    expect(foreign).toHaveLength(1);
    const cwd = workspace({ "nginx.conf": foreign[0]! });
    const result = await cli(["lint", "nginx.conf"], { cwd });
    expect(result.stdout).toBe(textSample("nginx.conf\n"));
    expect(result).toMatchObject({ code: 0, stderr: "" });
  });

  it("show the diff of --fix-dry-run as lint prints it", async () => {
    const before = blocks("apache").find((block) =>
      block.startsWith("ServrName"),
    );
    const diff = blocks("diff");
    expect(before).toBeDefined();
    expect(diff).toHaveLength(1);
    const cwd = workspace({ "conf/httpd.conf": before! });
    const result = await cli(["lint", "--fix-dry-run", "conf/httpd.conf"], {
      cwd,
    });
    expect(result.stdout).toBe(diff[0]);
    expect(result.stderr).toBe(
      "httpd-config-tools: Would fix 2 findings in conf/httpd.conf.\n",
    );
    // The docs say that the comment on the ServerAlias line is reported
    // and left alone.
    const plain = await cli(["lint", "-f", "json", "conf/httpd.conf"], { cwd });
    const { findings } = JSON.parse(plain.stdout) as {
      findings: { rule: string; fixes: { applicability: string }[] }[];
    };
    expect(
      findings
        .find((finding) => finding.rule === "hash-not-a-comment")
        ?.fixes.map((fix) => fix.applicability),
    ).toEqual(["manual"]);
  });

  it("show a file whose comments switch every finding off", async () => {
    const sample = blocks("apache").find((block) =>
      block.includes("# httpd-lint: disable-next-line"),
    );
    expect(sample).toBeDefined();
    expect(docs).toContain("This file has no finding:\n\n```apache\n" + sample);
    const cwd = workspace({
      "sites/example.conf": sample!,
      // Without the comments the findings are there: the sample shows
      // something.
      "sites/plain.conf": sample!
        .split("\n")
        .filter((line) => !line.includes("httpd-lint:"))
        .join("\n"),
    });
    const quiet = await cli(["lint", "sites/example.conf"], { cwd });
    expect(quiet.stdout).toBe("No problems in 1 file.\n");
    const loud = await cli(["lint", "-f", "json", "sites/plain.conf"], { cwd });
    const { findings } = JSON.parse(loud.stdout) as {
      findings: { rule: string }[];
    };
    expect(findings.map((finding) => finding.rule)).toEqual([
      "hash-not-a-comment",
      "unknown-directive",
      "unknown-directive",
    ]);
  });

  it("show the lines of --debug", async () => {
    const cwd = workspace({
      ".git/HEAD": "",
      "conf/httpd-config-tools.json": "{}",
      "conf/httpd.conf": "ServerName example.com\n",
      "sites/example.conf": "ServerName example.com\n",
    });
    const { stderr } = await cli(
      ["lint", "--debug", "conf/httpd.conf", "sites/example.conf"],
      { cwd },
    );
    expect(stderr).toBe(
      textSample("httpd-config-tools: Settings for the files in conf:"),
    );
  });

  it("show the lines for a rule that crashed", async () => {
    const crashing: Rule = {
      meta: {
        id: "some-rule",
        severity: "warning",
        description: "Stands for a rule with a bug.",
      },
      check() {
        throw new Error("...");
      },
    };
    const result = await cli(["lint", "conf/httpd.conf"], {
      cwd: workspace(files),
      deps: { rules: [...defaultRules, crashing] },
    });
    expect(result.stderr).toBe(
      textSample("httpd-config-tools: Bug in httpd-config-tools:"),
    );
    expect(result.code).toBe(2);
  });

  it("show the line for a file the formatter refuses", async () => {
    const { stderr } = await cli(["format", "conf/httpd.conf"], {
      cwd: workspace(files),
    });
    expect(stderr).toBe(
      textSample("httpd-config-tools: conf/httpd.conf: not formatted."),
    );
  });

  it("show the line for a file that is not UTF-8", async () => {
    const good = "ServerName example.com\n".repeat(11);
    const cwd = workspace({
      "old.conf": Buffer.concat([
        Buffer.from(good),
        Buffer.from([0x23, 0x20, 0xe9, 0x0a]),
      ]),
    });
    const { stderr } = await cli(["lint", "old.conf"], { cwd });
    expect(stderr).toBe(textSample("httpd-config-tools: old.conf: Line 12"));
  });

  it("show the lines for a broken settings file", async () => {
    const cwd = workspace({
      ...files,
      "conf/httpd-config-tools.json": '{ "rule": {} }',
    });
    const { stderr } = await cli(["lint", "conf/"], { cwd });
    expect(stderr).toBe(
      textSample("httpd-config-tools: conf/httpd-config-tools.json:"),
    );
  });
});
