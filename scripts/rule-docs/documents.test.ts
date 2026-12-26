/**
 * The hand-written documents must say what the tool does.
 *
 * Each test takes one statement of the README, of `docs/configuration.md` or
 * of another page and holds it against the code it is about. When a test
 * fails, the tool has changed, or the page was wrong: find out which, and put
 * the other side right. Do not loosen the test.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import packageJson from "../../package.json" with { type: "json" };
import { isApacheConfigPath } from "../../src/cli/apache-files.ts";
import {
  cli,
  removeWorkspaces,
  workspace,
} from "../../src/cli/test-support.ts";
import { THIRD_PARTY_PREFIXES } from "../../src/core/analysis/env-data.ts";
import {
  CONFIG_FILE_NAME,
  CONFIG_KEYS,
  readConfig,
} from "../../src/core/config.ts";
import { format } from "../../src/core/format.ts";
import {
  defaultRules,
  lint,
  looksLikeTemplate,
  RULE_DOCS_URL,
} from "../../src/core/lint.ts";
import {
  CONFIG_FILE_LIMIT,
  findConfigFile,
} from "../../src/node/config-file.ts";
import { readEditorSettings } from "../../src/server/settings.ts";

const read = (path: string): string =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

/** The text under a heading, up to the next heading of the same or a higher level. */
function section(markdown: string, heading: string): string {
  const level = /^#+/.exec(heading)![0].length;
  const lines = markdown.split("\n");
  const start = lines.indexOf(heading);
  expect(start, `the heading "${heading}"`).not.toBe(-1);
  let end = start + 1;
  let fenced = false;
  for (; end < lines.length; end++) {
    const line = lines[end]!;
    if (line.startsWith("```")) fenced = !fenced;
    const next = fenced ? null : /^#+(?= )/.exec(line);
    if (next && next[0].length <= level) break;
  }
  return lines.slice(start + 1, end).join("\n");
}

/** The code blocks of one language, without their fences. */
const blocks = (markdown: string, language: string): string[] =>
  [...markdown.matchAll(/^```(\w*)\n([^]*?)^```$/gm)]
    .filter((match) => match[1] === language)
    .map((match) => match[2]!);

/** The words in backticks. */
const quoted = (markdown: string): string[] =>
  [...markdown.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]!);

/** A paragraph as one line. */
const oneLine = (text: string): string => text.trim().replace(/\s*\n\s*/g, " ");

/** The first cell of every row of the tables in a text, without backticks. */
const firstCells = (text: string): string[] =>
  [...text.matchAll(/^\| `([^`]+)`\s*\|/gm)].map((match) => match[1]!);

/** The row of a table that starts with this name. */
function rowOf(text: string, name: string): string {
  const row = text.split("\n").find((line) => line.startsWith(`| \`${name}\``));
  expect(row, `a table row for ${name}`).toBeDefined();
  return row!;
}

/** What the server keeps of `templates` and `wholeConfig` when the editor sends this value for both. */
const sharedFor = (value: unknown) =>
  readEditorSettings({ templates: value, wholeConfig: value }).settings.shared;

/** Empty sections, one inside the other. */
const nested = (depth: number): string =>
  "<IfModule mod_x.c>\n".repeat(depth) + "</IfModule>\n".repeat(depth);

afterAll(removeWorkspaces);

describe("README.md", () => {
  const readme = read("README.md");

  describe("the one minute on the command line", () => {
    const part = section(readme, "## One minute on the command line");
    const config = blocks(part, "apache")[0]!;
    const report = blocks(part, "text")[0]!;

    it("quotes what the tool prints for the file it shows, to the last line", async () => {
      const cwd = workspace({ "conf/httpd.conf": config });
      const result = await cli(["lint", "conf/httpd.conf"], { cwd });
      expect(result.stdout).toBe(report);
      expect(result.stderr).toBe("");
      // "The exit code is 1, because there are errors."
      expect(result.code).toBe(1);
      expect(part).toContain("The exit code is 1");
    });

    it("is right about --fix, for this file and for one it can repair", async () => {
      expect(oneLine(part)).toContain(
        "When `--fix` can repair some of the findings, the last line also says how many. Here a person has to decide",
      );
      const fixes = lint(config).diagnostics.flatMap(
        (finding) => finding.fixes ?? [],
      );
      expect(fixes.filter((fix) => fix.applicability === "safe")).toEqual([]);
      const cwd = workspace({ "httpd.conf": "KeepAlive yes\n" });
      const result = await cli(["lint", "httpd.conf"], { cwd });
      expect(result.stdout).toMatch(/ 1 can be repaired with --fix\.\n$/);
    });

    it("has every message of the three examples at the top in that report", () => {
      const messages = blocks(section(readme, "## What it catches"), "text");
      expect(messages).toHaveLength(3);
      for (const message of messages) {
        expect(report).toContain(oneLine(message));
      }
    });
  });

  describe("what it says about the editor", () => {
    const part = section(readme, "## In the editor");
    const language = packageJson.contributes.languages[0]!;

    // A finding carries one link. Today it is the manual page the rule
    // names; only a rule without one links to its entry in docs/rules.md.
    it("says where the link of a finding goes", () => {
      const withManualPage = defaultRules.filter((rule) =>
        rule.meta.url?.startsWith("https://httpd.apache.org/docs/"),
      );
      const withoutPage = defaultRules.filter(
        (rule) => rule.meta.url === undefined,
      );
      expect(withManualPage.length + withoutPage.length).toBe(
        defaultRules.length,
      );
      expect(withManualPage.length).toBeGreaterThan(withoutPage.length);
      const finding = lint("NameVirtualHost *:80\n").diagnostics.find(
        (one) => one.rule === "deprecated-directive",
      )!;
      expect(finding.url).toMatch(/^https:\/\/httpd\.apache\.org\/docs\//);
      expect(finding.url!.startsWith(RULE_DOCS_URL)).toBe(false);

      const text = oneLine(part);
      expect(text).toContain(
        "a link to the page of the Apache manual about it",
      );
      expect(text).not.toContain("a link to its description");
      expect(text).toContain("[docs/rules.md](docs/rules.md)");
    });

    const files = oneLine(
      part.slice(
        part.indexOf("**Which files.**"),
        part.indexOf("The same language server"),
      ),
    );
    // Up to here the paragraph lists what the extension takes.
    const turn = files.indexOf("A plain");

    it("names only files that the extension takes", () => {
      expect(turn, 'the sentence that starts with "A plain"').not.toBe(-1);
      const names = quoted(files.slice(0, turn));
      expect(names.length).toBeGreaterThan(5);
      const patterns: readonly string[] = language.filenamePatterns;
      for (const name of names) {
        const taken = name.endsWith("/")
          ? // A folder: some pattern takes files in it.
            patterns.some((pattern) => pattern.includes(`/${name}*`))
          : name.includes("*")
            ? patterns.includes(name)
            : isApacheConfigPath(`/srv/project/${name}`);
        expect(taken, `the extension takes ${name}`).toBe(true);
      }
    });

    it("says what to do with any other file", () => {
      const rest = files.slice(turn);
      // The example of a file that is not taken must be one.
      expect(rest).toContain("`site.conf`");
      expect(isApacheConfigPath("/srv/project/site.conf")).toBe(false);
      expect(isApacheConfigPath("/srv/project/vhosts/a.conf")).toBe(false);
      // The name in the language picker, and the id a setting needs.
      expect(rest.replace("**Apache httpd Config**", "")).not.toBe(rest);
      expect(language.aliases[0]).toBe("Apache httpd Config");
      expect(rest).toContain('"Change Language Mode"');
      expect(rest).toContain("`files.associations`");
      const example = JSON.parse(blocks(part, "json")[0]!) as {
        "files.associations": Record<string, string>;
      };
      expect(Object.values(example["files.associations"])).toEqual([
        language.id,
      ]);
    });
  });

  describe("what it says about the directive data", () => {
    it("does not say that nothing in it is written by hand", () => {
      // The catalog holds text that is in no release: the build copies it
      // from the hand-written list in scripts/catalog/overrides.ts.
      const byHand =
        /"(AuthDigestNonceFormat was never implemented[^"]*)"/.exec(
          read("scripts/catalog/overrides.ts"),
        )![1]!;
      expect(read("data/catalog.json")).toContain(byHand);

      const pages = {
        "README.md": section(readme, "## Directive data"),
        "data/README.md": read("data/README.md"),
        "docs/how-it-works.md": read("docs/how-it-works.md"),
      };
      for (const [name, text] of Object.entries(pages)) {
        expect(oneLine(text), `in ${name}`).not.toMatch(
          /nothing in (it|this folder) is written by hand/i,
        );
        expect(oneLine(text), `in ${name}`).toMatch(
          /never edited by hand|none of them is edited by hand/,
        );
      }
      expect(pages["README.md"]).toContain("[data/README.md](data/README.md)");
      for (const name of ["data/README.md", "docs/how-it-works.md"] as const) {
        expect(pages[name], `in ${name}`).toContain(
          "scripts/catalog/overrides.ts",
        );
      }
    });
  });
});

describe("syntaxes/README.md", () => {
  const text = oneLine(read("syntaxes/README.md"));
  const [grammar] = packageJson.contributes.grammars;

  it("gives the scope name and the language id of the extension", () => {
    expect(text).toContain(`Its scope name is \`${grammar!.scopeName}\``);
    expect(text).toContain(`the language id is \`${grammar!.language}\``);
  });

  // What is known is which names were avoided, not what every other
  // extension does.
  it("says which names were avoided, and nothing about all other extensions", () => {
    expect(text).toContain(
      "chosen to differ from `apacheconf` and `source.apacheconf`",
    );
    expect(grammar!.language).not.toBe("apacheconf");
    expect(grammar!.scopeName).not.toBe("source.apacheconf");
    expect(text).not.toMatch(/no other (extension|grammar)/i);
  });
});

describe("docs/formatter.md", () => {
  const page = read("docs/formatter.md");

  it("shows an example that the formatter turns into the text below it", () => {
    const [before, after] = blocks(page, "apache");
    expect(page.indexOf("Before:")).toBeLessThan(page.indexOf(before!));
    expect(format(before!).text).toBe(after);
    expect(format(after!).changed).toBe(false);
  });

  it("is right about the lines between the two comments that switch it off", () => {
    const example = blocks(
      section(page, "## Switching it off for some lines"),
      "apache",
    )[0]!;
    expect(format(example).changed).toBe(false);
    // Without the comments the same lines are moved.
    const without = example.replace(/^.*httpd-format.*\n/gm, "");
    expect(format(without).changed).toBe(true);
  });

  it("is right about what it refuses, inside <IfModule> too", () => {
    const faults = [
      '<Directory "/srv/www">',
      "</Directory>",
      '<Directory "/srv/www">\n</Location>',
      '<Directory "/srv/www"\n</Directory>',
      '< Directory "/srv/www">\n</Directory>',
      "Listen 80\0",
    ];
    for (const fault of faults) {
      for (const text of [
        `${fault}\n`,
        `<IfModule mod_x.c>\n${fault}\n</IfModule>\n`,
      ]) {
        const result = format(text);
        expect(
          result.refused,
          `the text ${JSON.stringify(text)}`,
        ).toBeDefined();
        expect(result.changed).toBe(false);
      }
    }
    expect(page).toContain("sections are nested more than 1,000 levels deep");
    expect(format(nested(1000)).refused).toBeUndefined();
    expect(format(nested(1001)).refused).toBeDefined();
    expect(format("Listen 80 \\").changed).toBe(false);
    // "It does **not** refuse a quote that is never closed."
    expect(format('DocumentRoot "/srv/www\n').refused).toBeUndefined();
  });

  it("is right about a file that is not Apache configuration", async () => {
    expect(oneLine(page)).toContain(
      "It also refuses a file that is not Apache configuration at all",
    );
    const nginx = read("test/not-apache/nginx-site.conf.txt");
    const args = ["format", "--check", "site.conf"];
    const refused = await cli(args, {
      cwd: workspace({ "site.conf": nginx }),
    });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("not formatted");
    // "switch the rule off and the file is formatted"
    const allowed = await cli(args, {
      cwd: workspace({
        "site.conf": nginx,
        [CONFIG_FILE_NAME]: '{ "rules": { "not-apache-config": "off" } }',
      }),
    });
    expect(allowed.stderr).not.toContain("It does not look like");
  });

  it("is right about the inside of a template comment", () => {
    expect(oneLine(section(page, "## What never changes"))).toContain(
      "The lines inside it stay byte for byte, blank lines and spaces at the end included.",
    );
    const template = [
      "{{#if tls}}",
      "<VirtualHost *:443>",
      "{{!--   ",
      "  A note.   ",
      "",
      "",
      "",
      "      More.",
      "  --}}",
      "ServerName {{name}}",
      "</VirtualHost>",
      "{{/if}}",
      "",
    ];
    expect(format(template.join("\n")).text.split("\n")).toEqual([
      "{{#if tls}}",
      "<VirtualHost *:443>",
      // The line the comment starts on is indented like any other line.
      "    {{!--",
      "  A note.   ",
      "",
      "",
      "",
      "      More.",
      // A last line that holds only the mark is indented too.
      "    --}}",
      "    ServerName {{name}}",
      "</VirtualHost>",
      "{{/if}}",
      "",
    ]);
  });
});

describe("docs/templates.md", () => {
  const page = read("docs/templates.md");

  it("shows formatted templates that the formatter leaves as they are", () => {
    const examples = blocks(
      section(page, "## Formatting a template"),
      "apache",
    );
    expect(examples).toHaveLength(2);
    for (const example of examples) {
      const result = format(example);
      expect(result.refused).toBeUndefined();
      expect(result.text).toBe(example);
    }
    // The second one has a comment whose inner lines are not at the depth
    // of the section, so it only stays when those lines are frozen.
    expect(examples[1]).toContain("\n  Filled in by the deploy job.\n");
  });

  it("is right about what makes a file a template", () => {
    const part = section(page, "## How a template is detected");
    const [signs, others] = part.split("Braces alone are not enough");
    for (const tag of quoted(signs!).filter((text) => text.startsWith("{{"))) {
      expect(looksLikeTemplate(`ServerName ${tag}\n`), `${tag} is a sign`).toBe(
        true,
      );
    }
    const rows = [...others!.matchAll(/^\| `(.+?)`\s+\|/gm)].map((match) =>
      match[1]!.replaceAll("\\|", "|"),
    );
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      expect(looksLikeTemplate(`${row}\n`), `${row} is no sign`).toBe(false);
    }
    // "A template comment is not one of these signs."
    expect(oneLine(others!)).toContain(
      "A template comment, `{{! note }}`, is not one of these signs.",
    );
    expect(looksLikeTemplate("{{! note }}\nListen 80\n")).toBe(false);
    expect(looksLikeTemplate("{{!-- a\n note --}}\nListen 80\n")).toBe(false);
  });

  it("quotes what the tool says about its first example", () => {
    const template = blocks(page, "apache")[0]!;
    const report = blocks(page, "text")[0]!;
    const { diagnostics } = lint(template, { wholeConfig: false });
    expect(
      diagnostics.map(
        (finding) =>
          `${finding.range.start.line + 1}:${finding.range.start.character + 1}  ${finding.severity}  ${finding.message}  ${finding.rule}`,
      ),
    ).toEqual(
      report
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => line.trim()),
    );
  });
});

describe("docs/configuration.md", () => {
  const page = read("docs/configuration.md");
  const properties: Record<
    string,
    { enum?: readonly string[]; default?: unknown }
  > = packageJson.contributes.configuration.properties;

  it("has a table row and a part for every key of the settings file, and for no other", () => {
    const keys = [...CONFIG_KEYS].toSorted();
    const everyKey = section(page, "## Every key");
    expect(firstCells(everyKey).toSorted()).toEqual(keys);
    const parts = [...everyKey.matchAll(/^### `([^`]+)`$/gm)].map(
      (match) => match[1]!,
    );
    expect(parts.toSorted()).toEqual(keys);
  });

  it("has a table row for every setting of the editor, and for no other", () => {
    const rows = firstCells(section(page, "## Editor settings"));
    expect(rows.toSorted()).toEqual(Object.keys(properties).toSorted());
  });

  it("gives every choice and the default of an editor setting that is a list of choices", () => {
    const part = section(page, "## Editor settings");
    const lists = Object.entries(properties).filter(([, entry]) => entry.enum);
    expect(lists.length).toBeGreaterThan(3);
    for (const [name, entry] of lists) {
      const [, values, standard] = rowOf(part, name)
        .split("|")
        .slice(1)
        .map((cell) => cell.trim());
      expect(quoted(values!), `the values of ${name}`).toEqual(
        entry.enum!.map((value) => `"${value}"`),
      );
      expect(standard, `the default of ${name}`).toBe(
        `\`"${String(entry.default)}"\``,
      );
    }
  });

  it("is right about the three spellings of templates and wholeConfig", () => {
    expect(sharedFor("on")).toEqual({ templates: true, wholeConfig: true });
    expect(sharedFor("off")).toEqual({ templates: false, wholeConfig: false });
    expect(sharedFor("auto")).toEqual({
      templates: "auto",
      wholeConfig: "auto",
    });
    // "true and false still work in the editor"
    expect(sharedFor(true)).toEqual(sharedFor("on"));
    expect(sharedFor(false)).toEqual(sharedFor("off"));
    const text = oneLine(section(page, "## Editor settings"));
    expect(text).toContain(
      '`true` and `false` still work in the editor and mean `"on"` and `"off"`',
    );
    for (const key of ["templates", "wholeConfig"]) {
      expect(
        oneLine(section(page, `### \`${key}\``)),
        `under ${key}`,
      ).toContain(
        'In the editor the three choices are `"on"`, `"off"` and `"auto"`.',
      );
    }
  });

  it("is right about the words the settings file takes from the other places", () => {
    const text = oneLine(page);
    expect(text).toContain(
      '`"info"` is accepted here as well and means the same.',
    );
    expect(readConfig({ rules: { "a-rule": "info" } })).toEqual({
      config: { rules: { "a-rule": "information" } },
      problems: [],
    });
    expect(text).toContain(
      'The settings file in turn accepts `"on"` and `"off"`',
    );
    expect(readConfig({ templates: "on", wholeConfig: "off" })).toEqual({
      config: { templates: true, wholeConfig: false },
      problems: [],
    });
    expect(text).toContain(
      'In the settings file `"auto"` is the same as leaving the key out.',
    );
    expect(readConfig({ wholeConfig: "auto" })).toEqual({
      config: {},
      problems: [],
    });
    expect(text).toContain("The file must be a plain file of at most 1 MB.");
    expect(CONFIG_FILE_LIMIT).toBe(1024 * 1024);
  });

  it("is right about inlineConfig and reportUnusedDisable", async () => {
    const conf = [
      "# httpd-lint: disable-next-line deprecated-directive",
      "NameVirtualHost *:80",
      "# httpd-lint: disable-next-line deprecated-directive",
      "Listen 80",
      "",
    ].join("\n");
    /** The findings as "line rule level", with these settings in the settings file. */
    const found = async (settings: object): Promise<string[]> => {
      const cwd = workspace({
        "httpd.conf": conf,
        [CONFIG_FILE_NAME]: JSON.stringify(settings),
      });
      const result = await cli(["lint", "--format", "json", "httpd.conf"], {
        cwd,
      });
      const { findings } = JSON.parse(result.stdout) as {
        findings: {
          range: { start: { line: number } };
          rule: string;
          severity: string;
        }[];
      };
      return findings.map(
        ({ range, rule, severity }) =>
          `${range.start.line} ${rule} ${severity}`,
      );
    };
    const silenced = "2 deprecated-directive information";
    const unused = "3 unused-disable-comment information";
    // The defaults in the table.
    expect(await found({})).toEqual([]);
    expect(await found({ inlineConfig: true })).toEqual([]);
    expect(await found({ inlineConfig: false })).toEqual([silenced]);
    expect(await found({ reportUnusedDisable: true })).toEqual([unused]);
    // "With `inlineConfig` at `false` no comment is read, so none is reported."
    expect(
      await found({ inlineConfig: false, reportUnusedDisable: true }),
    ).toEqual([silenced]);
    // "A comment about a rule that the settings switch off is not reported."
    expect(
      await found({
        reportUnusedDisable: true,
        rules: { "deprecated-directive": "off" },
      }),
    ).toEqual([]);
    // "Set another level under `rules`."
    expect(
      await found({
        reportUnusedDisable: true,
        rules: { "unused-disable-comment": "error" },
      }),
    ).toEqual(["3 unused-disable-comment error"]);
  });

  it("is right about the same two keys in the editor", () => {
    const part = oneLine(section(page, "## Editor settings"));
    expect(part).toContain(
      "**`reportUnusedDisable`** stands under `lint` in the editor.",
    );
    expect(
      readEditorSettings({ lint: { reportUnusedDisable: true } }).settings
        .shared,
    ).toEqual({ reportUnusedDisable: true });
    expect(part).toContain("`inlineConfig` is not in the settings page.");
    expect(Object.keys(properties).join(" ")).not.toContain("inlineConfig");
  });

  it("lists the built-in prefixes of knownVariablePrefixes", () => {
    const listed = blocks(
      section(page, "### `knownVariablePrefixes`"),
      "text",
    )[0]!;
    expect(listed.trim().split(/\s+/)).toEqual([...THIRD_PARTY_PREFIXES]);
  });

  it("is right about an empty serverVersion in the settings page", () => {
    expect(properties["httpdConfig.serverVersion"]!.default).toBe("");
    const { settings, problems } = readEditorSettings({ serverVersion: "" });
    expect(problems).toEqual([]);
    expect(settings.shared).toEqual({});
    expect(oneLine(section(page, "### `serverVersion`"))).toContain(
      'An empty field counts as "not set"',
    );
  });

  it("is right about where the search for the settings file ends", () => {
    const root = workspace({
      [CONFIG_FILE_NAME]: "{}",
      "repository/conf/httpd.conf": "",
      "plain/conf/httpd.conf": "",
    });
    mkdirSync(join(root, "repository", ".git"));
    // Above the top folder of a repository nothing is read.
    expect(findConfigFile(join(root, "repository", "conf"))).toBeUndefined();
    // Without one the search goes on up.
    expect(findConfigFile(join(root, "plain", "conf"))).toBe(
      join(root, CONFIG_FILE_NAME),
    );
    // The editor also stops at the folder that is open.
    expect(
      findConfigFile(join(root, "plain", "conf"), join(root, "plain")),
    ).toBeUndefined();

    // "Each of these folders is still looked in itself."
    const top = workspace({
      [`repository/${CONFIG_FILE_NAME}`]: "{}",
      "repository/conf/httpd.conf": "",
    });
    mkdirSync(join(top, "repository", ".git"));
    const found = join(top, "repository", CONFIG_FILE_NAME);
    expect(findConfigFile(join(top, "repository", "conf"))).toBe(found);
    expect(
      findConfigFile(join(top, "repository", "conf"), join(top, "repository")),
    ).toBe(found);

    const text = oneLine(section(page, "## The settings file"));
    expect(text).toContain(
      "is the top folder of a repository, which is a folder with a `.git` entry",
    );
    expect(text).toContain("is open as the workspace, in the editor");
    expect(text).toContain("Each of these folders is still looked in itself.");
  });
});

describe("the known limits in docs/rules.md", () => {
  const page = read("docs/rules.md");

  it("are linked from the README", () => {
    expect(section(page, "## Known limits")).toContain("- ");
    expect(read("README.md")).toContain("](docs/rules.md#known-limits)");
  });

  it("are still limits", () => {
    for (const text of [
      "Listen PORT\n",
      "Listen @PORT@\n",
      "Listen no-such-name.example.com:80\n",
      '<IfVersion ~ "(">\n</IfVersion>\n',
      "<IfDefine OTHER>\nLoadModule mpm_event_module modules/mod_mpm_event.so\n</IfDefine>\nLoadModule mpm_worker_module modules/mod_mpm_worker.so\n",
      'ScriptAlias "/cgi-bin/" "/srv/www/cgi-bin/"\n',
    ]) {
      const loud = lint(text, { wholeConfig: true }).diagnostics.filter(
        (d) => d.severity !== "information",
      );
      expect(loud, `${text}`).toEqual([]);
    }
  });
});
