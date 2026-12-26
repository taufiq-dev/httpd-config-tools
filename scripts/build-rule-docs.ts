/**
 * Writes `docs/rules.md`, the page every rule id links to.
 *
 *   node scripts/build-rule-docs.ts           write the page
 *   node scripts/build-rule-docs.ts --check   fail when the page is out of date
 *
 * What the page says comes from three places, so that it cannot drift away
 * from the code:
 *
 * - the rules themselves: id, default severity, description, manual link;
 * - each rule's fixture file: one snippet the rule reports and one it leaves
 *   alone, and what the rule says about the first when it is run on it;
 * - `scripts/rule-docs/explanations.md`: the groups, and a short text per
 *   rule on what the server does. That part is written by hand.
 *
 * A rule without a text, a text without a rule and an example mark that fits
 * no snippet are problems. The script writes nothing while there is one.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  fixApplicability,
  type Diagnostic,
  type FixApplicability,
} from "../src/core/diagnostic.ts";
import { defaultRules, lint } from "../src/core/lint.ts";
import type { Rule } from "../src/core/rules/types.ts";
import { UNUSED_DISABLE_COMMENT } from "../src/core/rules/unused-disable-comment.ts";

export const EXPLANATIONS_FILE = new URL(
  "./rule-docs/explanations.md",
  import.meta.url,
);
export const FIXTURE_FOLDER = new URL(
  "../src/core/rules/fixtures/",
  import.meta.url,
);
export const OUTPUT_FILE = new URL("../docs/rules.md", import.meta.url);

// The hand-written texts

export interface Explanation {
  id: string;
  /** One or two paragraphs of Markdown. */
  text: string;
  /** A piece of text that picks the FLAG snippet to show. */
  wrong?: string;
  /** The same for the OK snippet. */
  right?: string;
  /** A sentence that replaces the one on the comment that switches the rule off. */
  off?: string;
}

export interface Group {
  title: string;
  rules: Explanation[];
}

const MARK = /^<!--\s*(wrong|right|off):\s*(.*?)\s*-->$/;

/**
 * Reads `explanations.md`: "# " starts a group, "## " a rule, and a
 * one-line HTML comment such as `<!-- wrong: text -->` is a mark. The
 * comment at the top of the file is for people and is skipped.
 */
export function parseExplanations(markdown: string): {
  groups: Group[];
  problems: string[];
} {
  const groups: Group[] = [];
  const problems: string[] = [];
  const body = markdown.replace(/^<!--[^]*?-->\n/, "");
  let current: Explanation | undefined;
  let lines: string[] = [];
  const close = () => {
    if (current) current.text = lines.join("\n").trim();
    lines = [];
  };
  for (const line of body.split("\n")) {
    const group = /^# (.+)$/.exec(line);
    const rule = /^## (\S+)$/.exec(line);
    const mark = MARK.exec(line);
    if (group) {
      close();
      current = undefined;
      groups.push({ title: group[1]!, rules: [] });
    } else if (rule) {
      close();
      current = { id: rule[1]!, text: "" };
      const last = groups.at(-1);
      if (last) last.rules.push(current);
      else problems.push(`${current.id} stands before the first group.`);
    } else if (mark && current) {
      current[mark[1] as "wrong" | "right" | "off"] = mark[2]!;
    } else if (current) {
      lines.push(line);
    } else if (line.trim() !== "") {
      problems.push(`Text outside of a rule: "${line}".`);
    }
  }
  close();
  return { groups, problems };
}

// The fixtures

export interface Snippet {
  kind: "FLAG" | "OK";
  /** The text after the colon: why the rule reports the snippet, or does not. */
  why: string;
  tags: string[];
  text: string;
}

/** Splits a fixture file into its snippets. The format is in the fixtures' README. */
export function readSnippets(fixture: string): Snippet[] {
  const snippets: Snippet[] = [];
  let current: Snippet | undefined;
  for (const line of fixture.split("\n")) {
    const head = /^#== (FLAG|OK)\b([^:]*)(?::\s*(.*))?$/.exec(line);
    if (head) {
      current = {
        kind: head[1] as Snippet["kind"],
        tags: [...head[2]!.matchAll(/\[([^\]]+)\]/g)].map((tag) => tag[1]!),
        why: head[3] ?? "",
        text: "",
      };
      snippets.push(current);
    } else if (current) {
      current.text += `${line}\n`;
    }
  }
  return snippets;
}

/** What some rules say about a snippet, run the way the fixture test runs it. */
function check(ruleList: readonly Rule[], snippet: Snippet): Diagnostic[] {
  return lint(snippet.text, {
    ruleList,
    // One rule is quiet until it is asked for.
    reportUnusedDisable: true,
    fileKind: snippet.tags.includes("htaccess") ? "htaccess" : "server",
    wholeConfig: !snippet.tags.includes("fragment"),
    assumeModulesLoaded: !snippet.tags.includes("own-modules"),
  }).diagnostics;
}

/** What the rule says about a snippet. `rules` is every rule of the page. */
function findingsOf(
  rule: Rule,
  snippet: Snippet,
  rules: readonly Rule[],
): Diagnostic[] {
  // The rule for comments that silence nothing judges what the other rules
  // report, so it needs all of them. Any other rule runs alone: the findings
  // of the others are not shown.
  const judgesTheOthers = rule.meta.id === UNUSED_DISABLE_COMMENT;
  return check(judgesTheOthers ? rules : [rule], snippet).filter(
    (diagnostic) => diagnostic.rule === rule.meta.id,
  );
}

/**
 * A sentence that names what the other rules say about a right example. A
 * reader copies that example, so the page must not hide what is left to
 * put right in it. Empty when no rule has anything to say.
 */
function whatIsLeft(snippet: Snippet, rules: readonly Rule[]): string {
  const left = new Map(
    check(rules, snippet).map((finding) => [finding.rule, finding.severity]),
  );
  if (left.size === 0) return "";
  const names = [...left].map(
    ([id, severity]) => `[${id}](#${id}), ${severity}`,
  );
  return `Other rules still report this example: ${names.join("; ")}.`;
}

function pick(
  snippets: readonly Snippet[],
  kind: Snippet["kind"],
  mark: string | undefined,
): Snippet | undefined {
  const ofKind = snippets.filter((snippet) => snippet.kind === kind);
  if (mark === undefined) return ofKind[0];
  return ofKind.find(
    (snippet) => snippet.why.includes(mark) || snippet.text.includes(mark),
  );
}

// Markdown

/**
 * Text from a rule or a fixture, made safe for a Markdown paragraph or table
 * cell. Without this `<VirtualHost>` is taken for an HTML tag and is not
 * shown and `_default_` turns into italics. A `$` is written as `&#36;`,
 * because two of them on one line can start a formula on GitHub, and a
 * backslash is not sure to stop that.
 */
export function plain(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replace(/[\\`*_<[|~]/g, (character) => `\\${character}`)
    .replaceAll("$", "&#36;");
}

const INVISIBLE = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]/g;
const TRAILING_SPACE = /[ \t]+$/gm;

const codePoint = (character: string): string =>
  `<U+${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`;

/**
 * A snippet as a code block. Characters a reader cannot see are what some
 * rules are about, so they are written out, and a note below the block says
 * what the stand-ins mean.
 */
function codeBlock(text: string): string[] {
  const notes: string[] = [];
  let shown = text.replace(/\n+$/, "");
  if (INVISIBLE.test(shown)) {
    const first = codePoint(shown.match(INVISIBLE)![0]);
    shown = shown.replace(INVISIBLE, codePoint);
    notes.push(
      `\`${first}\` stands for the character with that code, which cannot be seen in the file.`,
    );
  }
  if (TRAILING_SPACE.test(shown)) {
    shown = shown.replace(TRAILING_SPACE, (space) =>
      [...space].map((one) => (one === "\t" ? "<tab>" : "<space>")).join(""),
    );
    notes.push(
      "`<space>` and `<tab>` stand for a space and a tab at the end of a line.",
    );
  }
  const block = ["```apache", shown, "```"];
  return notes.length > 0 ? [...block, "", notes.join(" ")] : block;
}

const TAG_NOTES: Readonly<Record<string, string>> = {
  "own-modules": "The `LoadModule` lines shown are the whole module list.",
  fragment: "The text is a part of a larger configuration.",
  htaccess: "The text is the content of a `.htaccess` file.",
  "t-fails": "`httpd -t` refuses this one itself.",
};

function example(label: string, snippet: Snippet, left = ""): string[] {
  const notes = snippet.tags.flatMap((tag) => TAG_NOTES[tag] ?? []);
  if (left !== "") notes.push(left);
  const why = snippet.why === "" ? "" : ` ${plain(snippet.why)}`;
  const head = `**${label}:**${why}`;
  const lines = [head, "", ...codeBlock(snippet.text)];
  return notes.length > 0 ? [...lines, "", notes.join(" ")] : lines;
}

const FIX_KIND: Readonly<Record<string, string>> = {
  "": "none",
  safe: "safe",
  manual: "manual",
  "manual,safe": "safe or manual, depending on the case",
};

/** A table as oxfmt writes it: every cell padded to the width of its column. */
export function table(
  head: readonly string[],
  rows: readonly string[][],
): string[] {
  const widths = head.map((title, column) =>
    Math.max(title.length, 3, ...rows.map((row) => row[column]!.length)),
  );
  const line = (cells: readonly string[]): string =>
    `| ${cells.map((cell, column) => cell.padEnd(widths[column]!)).join(" | ")} |`;
  return [
    line(head),
    `| ${widths.map((width) => "-".repeat(width)).join(" | ")} |`,
    ...rows.map(line),
  ];
}

interface RuleFacts {
  rule: Rule;
  explanation: Explanation;
  group: string;
  fix: string;
  wrong: Snippet | undefined;
  right: Snippet | undefined;
  /** What the rule reports for `wrong`. */
  reported: Diagnostic | undefined;
  /** What the other rules report for `right`, as a sentence. */
  left: string;
}

function switchOff(id: string, off: string | undefined): string {
  const setting = `Switch it off with \`"${id}": "off"\` in the \`rules\` setting.`;
  const comment =
    off ??
    `For one line, write \`# httpd-lint: disable-next-line ${id}\` above it.`;
  return `${setting} ${comment}`;
}

function ruleSection(facts: RuleFacts): string[] {
  const { rule, explanation, wrong, right, reported } = facts;
  const { id, severity, description, url } = rule.meta;
  const lines = [
    `### ${id}`,
    "",
    plain(description),
    "",
    `- Default severity: ${severity}`,
    `- Fix: ${facts.fix}`,
    ...(url === undefined ? [] : [`- Apache manual: <${url}>`]),
    "",
    explanation.text,
  ];
  if (wrong) {
    lines.push("", ...example("Wrong", wrong));
    if (reported) {
      const line = reported.range.start.line + 1;
      lines.push(
        "",
        `Reported on line ${line}, as ${reported.severity}:`,
        "",
        `> ${plain(reported.message)}`,
      );
      const fixes = (reported.fixes ?? []).map(
        (fix) => `${plain(fix.title)} (${fixApplicability(fix)})`,
      );
      if (fixes.length > 0) {
        lines.push("", `Fix offered: ${fixes.join("; ")}.`);
      }
    }
  }
  if (right) lines.push("", ...example("Right", right, facts.left));
  lines.push("", switchOff(id, explanation.off));
  return lines;
}

/**
 * What the page says about the comments that switch rules off, one sentence
 * or two per entry. It follows `readSuppressions` in `src/core/lint.ts`, and
 * the test runs an example for each entry, so a change there shows up here.
 */
export const COMMENT_FACTS = {
  ids: "`<ids>` is one rule id or several, with spaces or commas between them. With no id, every rule is meant.",
  nextStatement:
    "`disable-next-line` covers the next statement: the next directive or section tag, with every line that a backslash joins to it. In a template a line of tags is a statement too.",
  inBetween:
    "Blank lines and other comments may stand between a `disable-next-line` comment and its statement. So two such comments, one above the other, both hold for the statement below them.",
  sectionTag:
    "Of a section, `disable-next-line` covers the opening tag only, not the lines inside.",
  fromOwnLine:
    "`disable` and `enable` hold from their own line to the end of the file, or to the next comment that says otherwise.",
  laterWins:
    "The later comment wins. `enable` with no id switches every rule back on. `enable` with an id switches that rule back on, also after a `disable` with no id.",
  wholeLine:
    "Only a comment on a line of its own counts. Apache has no comments at the end of a line, so the same words after a directive switch nothing off.",
  startLine: "A finding is switched off when the line it starts on is covered.",
} as const;

/** Mistakes the rules leave alone on purpose, in the words of a user. */
const KNOWN_LIMITS = [
  "**A name that is like no known one.** The name of a provider, a cache, an HTTP method or a log field may come from a module that is not part of Apache httpd. The checker reports a slip in a known name, and at most warns about others.",
  "**A value that depends on the machine.** Whether a host name in `Listen` can be looked up, whether a file is there and whether a Windows path is right shows only on the server.",
  '**Rare spellings of a value.** Some odd forms of IPv6 addresses, some empty `""` arguments, very large numbers and a bad pattern in `<IfVersion ~>` are refused by the server and not reported here.',
  "**Words that look like placeholders.** `Listen PORT` and `Listen @PORT@` are taken for text that is filled in later. So are `@NAME@`, `__NAME__` and `%NAME%` where a word of a fixed list belongs, as in `KeepAlive @KEEPALIVE@`. Any other wrong word there is reported.",
  "**The MPM.** A second MPM in an `<IfDefine>` section is not reported, because it is often a choice of one. A configuration that loads no MPM is not reported either, because the MPM can be built into the server.",
  "**`ScriptAlias` without a CGI module at the top level.** The server then sends the source of the scripts. A fresh installation has such a line too, so the checker speaks up only when an `Options` line names `ExecCGI`, or inside a virtual host. `Options All` switches `ExecCGI` on too, but it does not show that scripts are wanted, so it does not count.",
  "**Files with another name.** A folder search on the command line does not say which `*.conf` files it passed over. See [the names it takes](cli.md#paths-files-folders-and-patterns).",
];

const INTRO = (count: number): string[] => [
  "# Rules",
  "",
  "<!-- This file is written by scripts/build-rule-docs.ts. Do not edit it by hand: change the rule, its fixture or scripts/rule-docs/explanations.md and run the script again. -->",
  "",
  `The checker has ${count} ${count === 1 ? "rule" : "rules"}. Every finding names its rule, and this page says for each one what the server does, why it matters and how to switch the rule off.`,
  "",
  "## How to read an entry",
  "",
  "- **Default severity** is how serious a finding usually is. `error`: the server refuses the configuration, or the line certainly cannot do what it was written for. `warning`: very likely a mistake. `information`: allowed and sometimes meant, but worth a look. A rule can report a single case lower or higher than its default, for example lower in a file that is only a part of a configuration.",
  "- **Fix** says whether the rule offered a repair on its own examples, and of which kind. A `safe` fix is offered when there is one way only to read what was written. It repairs a line that the server refuses or ignores, or it changes nothing the server does. A `manual` fix is one of several reasonable repairs, or the server does something else after it, so a person has to decide. `lint --fix` applies safe fixes only. An editor offers both kinds.",
  "- **Wrong** and **Right** are taken from the examples the rule is tested with. Unless a note says otherwise, an example was checked as the complete configuration of a server that has every module loaded.",
  "- **Reported** is what the rule says about the wrong example, word for word.",
  "",
  "## Switching a rule off",
  "",
  "In the settings, for every file. This is the `rules` key of `httpd-config-tools.json` and the `httpdConfig.rules` setting of the editor. See [configuration.md](configuration.md).",
  "",
  "```json",
  "{",
  '  "rules": {',
  '    "vhost-without-servername": "off",',
  '    "undefined-config-variable": "error"',
  "  }",
  "}",
  "```",
  "",
  'A severity in place of `"off"` keeps the rule and reports all of its findings with that severity. On the command line the same is `--rule vhost-without-servername=off`.',
  "",
  "In the file, with a comment on a line of its own:",
  "",
  "```apache",
  "# httpd-lint: disable-next-line vhost-without-servername",
  "<VirtualHost 192.0.2.10:80>",
  "</VirtualHost>",
  "",
  "# httpd-lint: disable rewrite-in-non-directory-section env-read-never-set",
  "# ... the two rules are off from here on ...",
  "# httpd-lint: enable rewrite-in-non-directory-section env-read-never-set",
  "```",
  "",
  ...table(
    ["Comment", "What it does"],
    [
      [
        "`# httpd-lint: disable-next-line <ids>`",
        "Switches the rules off for the next statement.",
      ],
      [
        "`# httpd-lint: disable <ids>`",
        "Switches the rules off from this line on.",
      ],
      [
        "`# httpd-lint: enable <ids>`",
        "Switches the rules on again from this line on.",
      ],
    ],
  ),
  "",
  ...Object.values(COMMENT_FACTS).map((fact) => `- ${fact}`),
  "",
  "## Known limits",
  "",
  "A wrong alarm is worse than a miss, so the checker stays quiet when it cannot be sure. These mistakes are not reported:",
  "",
  ...KNOWN_LIMITS.map((limit) => `- ${limit}`),
  "",
  "`httpd -t` on the server finds most of these. Run it before a restart.",
];

export interface Page {
  markdown: string;
  /** What has to be put right before the page may be written. */
  problems: string[];
}

/** Builds the page. `fixtureOf` gives the text of a rule's fixture file, or undefined when there is none. */
export function buildPage(
  rules: readonly Rule[],
  explanations: string,
  fixtureOf: (id: string) => string | undefined,
): Page {
  const { groups, problems } = parseExplanations(explanations);
  const byId = new Map(rules.map((rule) => [rule.meta.id, rule]));
  const seen = new Set<string>();
  const facts: RuleFacts[] = [];

  for (const group of groups) {
    for (const explanation of group.rules) {
      const { id } = explanation;
      const rule = byId.get(id);
      if (!rule) {
        problems.push(`${id} has a text, but there is no rule of that name.`);
        continue;
      }
      if (seen.has(id)) {
        problems.push(`${id} has two texts.`);
        continue;
      }
      seen.add(id);
      if (explanation.text === "") problems.push(`${id} has an empty text.`);

      const fixture = fixtureOf(id);
      if (fixture === undefined) problems.push(`${id} has no fixture file.`);
      const snippets = readSnippets(fixture ?? "");
      const wrong = pick(snippets, "FLAG", explanation.wrong);
      const right = pick(snippets, "OK", explanation.right);
      if (explanation.wrong !== undefined && !wrong) {
        problems.push(`${id}: no FLAG snippet holds "${explanation.wrong}".`);
      }
      if (explanation.right !== undefined && !right) {
        problems.push(`${id}: no OK snippet holds "${explanation.right}".`);
      }
      if (fixture !== undefined) {
        if (explanation.wrong === undefined && !wrong) {
          problems.push(`${id}: the fixture has no FLAG snippet.`);
        }
        if (explanation.right === undefined && !right) {
          problems.push(`${id}: the fixture has no OK snippet.`);
        }
      }
      const reported = wrong ? findingsOf(rule, wrong, rules)[0] : undefined;
      // The page quotes what the rule says. A rule that is silent on its
      // own example is broken, or the example is, and the page would hide it.
      if (wrong && !reported) {
        problems.push(
          `${id}: the rule reports nothing on its wrong example (${wrong.why || "the first FLAG snippet"}).`,
        );
      }

      const kinds = new Set<FixApplicability>();
      for (const snippet of snippets) {
        if (snippet.kind !== "FLAG") continue;
        for (const finding of findingsOf(rule, snippet, rules)) {
          for (const fix of finding.fixes ?? [])
            kinds.add(fixApplicability(fix));
        }
      }
      facts.push({
        rule,
        explanation,
        group: group.title,
        fix: FIX_KIND[[...kinds].toSorted().join(",")]!,
        wrong,
        right,
        reported,
        left: right ? whatIsLeft(right, rules) : "",
      });
    }
  }
  for (const rule of rules) {
    if (!seen.has(rule.meta.id)) {
      problems.push(`${rule.meta.id} has no text in explanations.md.`);
    }
  }

  const rows = facts
    .toSorted((a, b) => (a.rule.meta.id < b.rule.meta.id ? -1 : 1))
    .map(({ rule, fix }) => [
      `[${rule.meta.id}](#${rule.meta.id})`,
      rule.meta.severity,
      fix,
      plain(rule.meta.description),
    ]);
  const lines = [
    ...INTRO(facts.length),
    "",
    "## All rules",
    "",
    ...table(["Rule", "Severity", "Fix", "What it finds"], rows),
  ];
  for (const group of groups) {
    lines.push("", `## ${group.title}`);
    for (const one of facts) {
      if (one.group === group.title) lines.push("", ...ruleSection(one));
    }
  }
  return { markdown: `${lines.join("\n")}\n`, problems };
}

/** The page for the rules of this repository, from the files on disk. */
export function buildFromDisk(): Page {
  return buildPage(
    defaultRules,
    readFileSync(EXPLANATIONS_FILE, "utf8"),
    (id) => {
      const file = new URL(`${id}.conf`, FIXTURE_FOLDER);
      return existsSync(file) ? readFileSync(file, "utf8") : undefined;
    },
  );
}

/** What `run` needs from the outside, so that a test can stand in for the disk. */
export interface Host {
  build(): Page;
  /** The page on disk, or undefined when there is none. */
  read(): string | undefined;
  write(markdown: string): void;
  log(line: string): void;
  error(line: string): void;
}

/** The program. Returns the exit code: 0 done, 1 problems or an old page, 2 wrong usage. */
export function run(args: readonly string[], host: Host): number {
  const unknown = args.find((arg) => arg !== "--check");
  if (unknown !== undefined) {
    host.error(`Unknown option "${unknown}". The only option is --check.`);
    return 2;
  }
  const page = host.build();
  if (page.problems.length > 0) {
    host.error("docs/rules.md cannot be built:");
    for (const problem of page.problems) host.error(`  ${problem}`);
    return 1;
  }
  if (!args.includes("--check")) {
    host.write(page.markdown);
    host.log("Wrote docs/rules.md.");
    return 0;
  }
  if (host.read() === page.markdown) return 0;
  host.error(
    "docs/rules.md is not what the rules, their fixtures and scripts/rule-docs/explanations.md give. Run: node scripts/build-rule-docs.ts",
  );
  return 1;
}

// Only when run as a program: the test imports this file for its functions.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2), {
    build: buildFromDisk,
    read: () =>
      existsSync(OUTPUT_FILE) ? readFileSync(OUTPUT_FILE, "utf8") : undefined,
    write: (markdown) => writeFileSync(OUTPUT_FILE, markdown),
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  });
}
