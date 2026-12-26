import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { defaultCatalog } from "../core/catalog-data.ts";
import { createCatalog } from "../core/catalog.ts";
import { format as formatText } from "../core/format.ts";
import { RULE_DOCS_URL, defaultRules, lint } from "../core/lint.ts";
import type { Rule } from "../core/rules/types.ts";
import { APACHE_FILES } from "./apache-files.ts";
import { FORMAT_OPTIONS } from "./format-command.ts";
import { HELP_TEXTS, MAIN_HELP } from "./help.ts";
import { LINT_OPTIONS } from "./lint-command.ts";
import { RULES_OPTIONS } from "./rules-command.ts";
import { testRules } from "./test-rules.ts";
import {
  cli as rawCli,
  removeWorkspaces,
  workspace,
  type CliCall,
} from "./test-support.ts";

// These tests give the program a tiny list of made-up rules, so they do not
// change when a real rule does. The program hands the list to lint() as
// `ruleList`: the rules that run are the rules it lists. The real rules are
// run in `real-rules.test.ts` and `help.test.ts`.

afterAll(removeWorkspaces);

const catalog = createCatalog({
  httpdVersion: "test",
  modules: [],
  directives: [],
});

const cli = (args: readonly string[], call: CliCall = {}) =>
  rawCli(args, {
    ...call,
    deps: { rules: testRules, catalog, version: "9.9.9", ...call.deps },
  });

const usage = (message: string, command = "lint") =>
  `httpd-config-tools: ${message}\nRun "httpd-config-tools help${command && ` ${command}`}" to see how it is used.\n`;

const formatUsage = (message: string) => usage(message, "format");
const rulesUsage = (message: string) => usage(message, "rules");

/** Runs lint on a file that holds `Echo` and returns the options the rule saw. */
async function seenOptions(
  args: readonly string[],
  files: Record<string, string> = {},
  path = "site.conf",
): Promise<Record<string, unknown>> {
  const cwd = workspace({ [path]: "Echo\n", ...files });
  const result = await cli(["lint", "--format", "json", ...args, path], {
    cwd,
  });
  expect(result.stderr).toBe("");
  const { findings } = JSON.parse(result.stdout) as {
    findings: { rule: string; message: string }[];
  };
  expect(findings.map((finding) => finding.rule)).toEqual(["echo-options"]);
  return JSON.parse(findings[0]!.message) as Record<string, unknown>;
}

/** "file rule severity" for every finding. */
const findingsOf = async (args: readonly string[], cwd: string) => {
  const result = await cli(["lint", "-f", "json", ...args], { cwd });
  expect(result.stderr).toBe("");
  const { findings } = JSON.parse(result.stdout) as {
    findings: { file: string; rule: string; severity: string }[];
  };
  return findings.map(
    ({ file, rule, severity }) => `${file} ${rule} ${severity}`,
  );
};

const FOO_AND_BAZ = "Foo one\nBaz two\n";

const FOO_AND_BAZ_REPORT = [
  "site.conf",
  "  1:1  error    Foo is not allowed here. Use Bar.  no-foo",
  "  2:1  warning  Baz is odd.  odd-baz",
  "",
  "1 error and 1 warning in 1 of 1 file. 1 can be repaired with --fix.",
  "",
].join("\n");

describe("the program", () => {
  it("prints the help on standard error and fails when called with nothing", async () => {
    expect(await cli([])).toEqual({ code: 2, stdout: "", stderr: MAIN_HELP });
  });

  it.each(["--version", "-V"])("prints the version for %s", async (flag) => {
    expect(await cli([flag])).toEqual({
      code: 0,
      stdout: "9.9.9\n",
      stderr: "",
    });
  });

  it("takes the version from package.json when none is given", async () => {
    const { version } = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    const result = await rawCli(["--version"]);
    expect(result.stdout).toBe(`${version}\n`);
  });

  it.each([["--help"], ["-h"], ["help"]])(
    "prints the help for %s",
    async (...args) => {
      expect(await cli(args)).toEqual({
        code: 0,
        stdout: MAIN_HELP,
        stderr: "",
      });
    },
  );

  it("says in the help what the commands are and what the exit codes mean", () => {
    for (const line of [
      "httpd-config-tools lint [options] <paths...>",
      "httpd-config-tools format [options] <paths...>",
      "httpd-config-tools rules [--format json]",
      "httpd-config-tools help [command]",
      "httpd-config-tools --version",
      "  0  Nothing to report. Warnings alone do not fail.",
      "  1  At least one error, more warnings than --max-warnings allows, or a",
      "  2  Wrong usage, a file that cannot be read or written, a broken settings",
      "     file, or a rule that crashed. A report may then lack findings.",
    ]) {
      expect(MAIN_HELP).toContain(line);
    }
  });

  it.each(["lint", "format", "rules"])(
    "prints the help of %s for help, --help and -h",
    async (command) => {
      const expected = { code: 0, stdout: HELP_TEXTS[command], stderr: "" };
      expect(await cli(["help", command])).toEqual(expected);
      expect(await cli([command, "--help"])).toEqual(expected);
      expect(await cli([command, "site.conf", "-h"])).toEqual(expected);
    },
  );

  it.each([
    ["lint", LINT_OPTIONS],
    ["format", FORMAT_OPTIONS],
    ["rules", RULES_OPTIONS],
  ] as const)("explains every option of %s in its help", (command, table) => {
    const text = HELP_TEXTS[command]!;
    const written = Object.entries(table).map(([name, spec]) =>
      spec.short === undefined ? `  --${name}` : `  -${spec.short}, --${name}`,
    );
    expect(written.length).toBeGreaterThan(0);
    expect(written.filter((option) => !text.includes(option))).toEqual([]);
  });

  it("keeps the help within 80 columns", () => {
    const lines = [MAIN_HELP, ...Object.values(HELP_TEXTS)].flatMap((text) =>
      text.split("\n"),
    );
    expect(lines.filter((line) => line.length > 80)).toEqual([]);
  });

  it("does not read -h after -- as a wish for help", async () => {
    const result = await cli(["lint", "--", "-h"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      "httpd-config-tools: -h: No such file or folder.\n",
    );
  });

  it("refuses a command it does not know", async () => {
    expect(await cli(["check", "site.conf"])).toEqual({
      code: 2,
      stdout: "",
      stderr: usage(
        'There is no command "check". The commands are lint, format, rules, help.',
        "",
      ),
    });
    expect(await cli(["help", "check"])).toEqual({
      code: 2,
      stdout: "",
      stderr: usage(
        'There is no help for "check". There is help for lint, format, rules, files and help.',
        "",
      ),
    });
    expect(await cli(["help", "lint", "format"])).toEqual({
      code: 2,
      stdout: "",
      stderr: usage('"help" takes one command.', "help"),
    });
  });

  it("lists the file names a folder is searched for with help files", async () => {
    const result = await cli(["help", "files"]);
    expect(result).toEqual({
      code: 0,
      stdout: HELP_TEXTS["files"],
      stderr: "",
    });
    const words = new Set(result.stdout.split(/\s+/));
    const names = [
      ...APACHE_FILES.filenames,
      ...APACHE_FILES.extensions.map((extension) => `*${extension}`),
      ...APACHE_FILES.filenamePatterns,
    ];
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => !words.has(name))).toEqual([]);
  });

  it("refuses an option before the command", async () => {
    expect(await cli(["--quiet", "lint", "site.conf"])).toEqual({
      code: 2,
      stdout: "",
      stderr: usage(
        'The command comes first, and "--quiet" is an option. The commands are lint, format, rules, help.',
        "",
      ),
    });
  });

  it("reports its own crash as a bug and fails", async () => {
    // A fault that has nothing to do with one file. A fault in the work on
    // a file does not end the run: see "a file the tool fails on".
    class Broken extends Array<string> {
      override [Symbol.iterator](): never {
        throw new Error("kaput");
      }
    }
    const result = await cli(["lint", "-"], { stdin: new Broken() });
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /^httpd-config-tools: the program crashed\. This is a bug, please report it\.\nError: kaput\n/,
    );
  });
});

describe("lint: output", () => {
  const cwd = workspace({
    "site.conf": FOO_AND_BAZ,
    "clean.conf": "Listen 80\n",
    "warn.conf": "Baz one\nBaz two\n",
    "soft.conf": "Qux\nQuux\n",
    "wide.conf": "<Wide>\nListen 80\n</Wide>\n",
  });

  it("prints findings by file with a summary, and fails on an error", async () => {
    expect(await cli(["lint", "site.conf"], { cwd })).toEqual({
      code: 1,
      stdout: FOO_AND_BAZ_REPORT,
      stderr: "",
    });
  });

  it("says so and succeeds when nothing is wrong", async () => {
    expect(await cli(["lint", "clean.conf"], { cwd })).toEqual({
      code: 0,
      stdout: "No problems in 1 file.\n",
      stderr: "",
    });
  });

  it("does not fail on warnings alone", async () => {
    expect(await cli(["lint", "warn.conf"], { cwd })).toEqual({
      code: 0,
      stdout: [
        "warn.conf",
        "  1:1  warning  Baz is odd.  odd-baz",
        "  2:1  warning  Baz is odd.  odd-baz",
        "",
        "2 warnings in 1 of 1 file.",
        "",
      ].join("\n"),
      stderr: "",
    });
  });

  it("does not fail on information and hints", async () => {
    expect(await cli(["lint", "soft.conf"], { cwd })).toEqual({
      code: 0,
      stdout: [
        "soft.conf",
        "  1:1  info  Qux is worth a look.  note-qux",
        "  2:1  hint  Quux could be shorter.  tip-quux",
        "",
        "1 info and 1 hint in 1 of 1 file.",
        "",
      ].join("\n"),
      stderr: "",
    });
  });

  it("lists only files with findings and counts all of them", async () => {
    const result = await cli(["lint", "clean.conf", "site.conf", "warn.conf"], {
      cwd,
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe(
      [
        "site.conf",
        "  1:1  error    Foo is not allowed here. Use Bar.  no-foo",
        "  2:1  warning  Baz is odd.  odd-baz",
        "",
        "warn.conf",
        "  1:1  warning  Baz is odd.  odd-baz",
        "  2:1  warning  Baz is odd.  odd-baz",
        "",
        "1 error and 3 warnings in 2 of 3 files. 1 can be repaired with --fix.",
        "",
      ].join("\n"),
    );
  });

  describe("--max-warnings", () => {
    it("fails when there are more warnings than allowed", async () => {
      expect(
        await cli(["lint", "--max-warnings", "1", "warn.conf"], { cwd }),
      ).toMatchObject({
        code: 1,
        stderr:
          "httpd-config-tools: 2 warnings, and --max-warnings allows 1.\n",
      });
      expect(
        (await cli(["lint", "--max-warnings=0", "warn.conf"], { cwd })).code,
      ).toBe(1);
    });

    it("passes when the warnings are within the limit", async () => {
      expect(
        await cli(["lint", "--max-warnings", "2", "warn.conf"], { cwd }),
      ).toMatchObject({ code: 0, stderr: "" });
    });

    it("does not count information and hints", async () => {
      expect(
        (await cli(["lint", "--max-warnings", "0", "soft.conf"], { cwd })).code,
      ).toBe(0);
    });

    it("must be a whole number", async () => {
      expect(
        await cli(["lint", "--max-warnings", "few", "warn.conf"], { cwd }),
      ).toEqual({
        code: 2,
        stdout: "",
        stderr: usage(
          '"--max-warnings" must be a whole number, 0 or more, not "few".',
        ),
      });
    });
  });

  describe("--quiet", () => {
    it("shows errors only", async () => {
      expect(
        await cli(["lint", "--quiet", "site.conf", "warn.conf"], { cwd }),
      ).toEqual({
        code: 1,
        stdout: [
          "site.conf",
          "  1:1  error  Foo is not allowed here. Use Bar.  no-foo",
          "",
          "1 error in 1 of 2 files. 1 can be repaired with --fix.",
          "",
        ].join("\n"),
        stderr: "",
      });
    });

    it("still lets --max-warnings count the hidden warnings", async () => {
      expect(
        await cli(["lint", "-q", "--max-warnings", "0", "warn.conf"], { cwd }),
      ).toEqual({
        code: 1,
        stdout: "No problems in 1 file.\n",
        stderr:
          "httpd-config-tools: 2 warnings, and --max-warnings allows 0.\n",
      });
    });
  });

  describe("--format", () => {
    it("json prints one document with places counted from 1", async () => {
      const result = await cli(["lint", "--format", "json", "site.conf"], {
        cwd,
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toBe("");
      const expected = {
        findings: [
          {
            file: "site.conf",
            range: {
              start: { line: 1, column: 1 },
              end: { line: 1, column: 4 },
            },
            severity: "error",
            rule: "no-foo",
            message: "Foo is not allowed here. Use Bar.",
            url: `${RULE_DOCS_URL}no-foo`,
            fixes: [
              {
                title: "Write Bar",
                applicability: "safe",
                edits: [
                  {
                    range: {
                      start: { line: 1, column: 1 },
                      end: { line: 1, column: 4 },
                    },
                    newText: "Bar",
                  },
                ],
              },
            ],
          },
          {
            file: "site.conf",
            range: {
              start: { line: 2, column: 1 },
              end: { line: 2, column: 4 },
            },
            severity: "warning",
            rule: "odd-baz",
            message: "Baz is odd.",
            url: "https://example.com/odd-baz",
            fixes: [],
          },
        ],
        unreadable: [],
        crashed: [],
        summary: {
          files: 1,
          errors: 1,
          warnings: 1,
          information: 0,
          hints: 0,
        },
      };
      expect(result.stdout).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    });

    it("github prints one workflow command for each finding", async () => {
      expect(
        await cli(
          ["lint", "-f", "github", "site.conf", "soft.conf", "wide.conf"],
          {
            cwd,
          },
        ),
      ).toEqual({
        code: 1,
        stdout: [
          "::error file=site.conf,line=1,col=1,endColumn=4,title=no-foo::Foo is not allowed here. Use Bar.",
          "::warning file=site.conf,line=2,col=1,endColumn=4,title=odd-baz::Baz is odd.",
          "::notice file=soft.conf,line=1,col=1,endColumn=4,title=note-qux::Qux is worth a look.",
          "::notice file=soft.conf,line=2,col=1,endColumn=5,title=tip-quux::Quux could be shorter.",
          "::warning file=wide.conf,line=1,endLine=3,title=wide-section::Wide: 50%25, done%0Anow.",
          "",
        ].join("\n"),
        stderr: "",
      });
    });

    it("sarif prints a log that lists every rule and every finding", async () => {
      const result = await cli(["lint", "--format=sarif", "site.conf"], {
        cwd,
      });
      expect(result.code).toBe(1);
      const log = JSON.parse(result.stdout) as {
        version: string;
        runs: {
          tool: { driver: { version: string; rules: { id: string }[] } };
          results: { ruleId: string; ruleIndex: number; level: string }[];
        }[];
      };
      const [run] = log.runs;
      expect(log.version).toBe("2.1.0");
      expect(run!.tool.driver.version).toBe("9.9.9");
      const ids = run!.tool.driver.rules.map((rule) => rule.id);
      expect(ids).toEqual(testRules.map((rule) => rule.meta.id).toSorted());
      expect(
        run!.results.map((entry) => [
          entry.ruleId,
          ids[entry.ruleIndex],
          entry.level,
        ]),
      ).toEqual([
        ["no-foo", "no-foo", "error"],
        ["odd-baz", "odd-baz", "warning"],
      ]);
    });

    it("refuses a format it does not know", async () => {
      expect(
        await cli(["lint", "--format", "xml", "site.conf"], { cwd }),
      ).toEqual({
        code: 2,
        stdout: "",
        stderr: usage(
          '"--format" must be "stylish", "json", "github" or "sarif", not "xml".',
        ),
      });
    });
  });

  const lintSite = (call: CliCall) =>
    cli(["lint", "site.conf"], { cwd, ...call });

  describe("colour", () => {
    const ESCAPE = "\u001B[";

    it("is used on a terminal", async () => {
      const { stdout } = await lintSite({ isTTY: true });
      expect(stdout).toContain(`${ESCAPE}31merror  ${ESCAPE}39m`);
      expect(stripVTControlCharacters(stdout)).toBe(FOO_AND_BAZ_REPORT);
    });

    it("is not used when the output is not a terminal", async () => {
      expect((await lintSite({ isTTY: false })).stdout).toBe(
        FOO_AND_BAZ_REPORT,
      );
    });

    it("is not used when NO_COLOR is set", async () => {
      expect(
        (await lintSite({ isTTY: true, env: { NO_COLOR: "1" } })).stdout,
      ).toBe(FOO_AND_BAZ_REPORT);
    });

    it("is used when NO_COLOR is empty, which counts as not set", async () => {
      expect(
        (await lintSite({ isTTY: true, env: { NO_COLOR: "" } })).stdout,
      ).toContain(ESCAPE);
    });

    it("is never used in the formats for programs", async () => {
      const outputs = await Promise.all(
        ["json", "github", "sarif"].map(async (format) => {
          const { stdout } = await cli(["lint", "-f", format, "site.conf"], {
            cwd,
            isTTY: true,
          });
          return stdout;
        }),
      );
      expect(outputs.filter((stdout) => stdout.includes(ESCAPE))).toEqual([]);
      expect(outputs.every((stdout) => stdout.length > 0)).toBe(true);
    });
  });
});

describe("lint: what is checked", () => {
  it("runs with the plain options and the given catalog by default", async () => {
    expect(await seenOptions([])).toEqual({
      fileKind: "server",
      catalog: "test",
    });
  });

  it("uses the catalog of the tool when none is given", async () => {
    const cwd = workspace({ "site.conf": "Echo\n" });
    const { stdout } = await rawCli(["lint", "-f", "json", "site.conf"], {
      cwd,
      deps: { rules: testRules },
    });
    const { findings } = JSON.parse(stdout) as {
      findings: { message: string }[];
    };
    expect(JSON.parse(findings[0]!.message)).toMatchObject({
      catalog: defaultCatalog().httpdVersion,
    });
  });

  it("checks a .htaccess file as one", async () => {
    expect(await seenOptions([], {}, "www/.htaccess")).toMatchObject({
      fileKind: "htaccess",
    });
  });

  it.each([
    ["on", true],
    ["off", false],
    ["auto", "auto"],
  ])("--templates %s is passed on", async (word, expected) => {
    expect(await seenOptions(["--templates", word])).toMatchObject({
      templates: expected,
    });
  });

  it("--templates takes no other word", async () => {
    expect(await cli(["lint", "--templates", "yes", "site.conf"])).toEqual({
      code: 2,
      stdout: "",
      stderr: usage('"--templates" must be "on", "off" or "auto", not "yes".'),
    });
  });

  it("--whole-config and --fragment say what a file is", async () => {
    expect(await seenOptions(["--whole-config"])).toMatchObject({
      wholeConfig: true,
    });
    expect(await seenOptions(["--fragment"])).toMatchObject({
      wholeConfig: false,
    });
    expect(await seenOptions([])).not.toHaveProperty("wholeConfig");
  });

  it("--whole-config and --fragment cannot both be given", async () => {
    expect(
      await cli(["lint", "--whole-config", "--fragment", "site.conf"]),
    ).toEqual({
      code: 2,
      stdout: "",
      stderr: usage(
        '"--whole-config" and "--fragment" say opposite things. Give one of them.',
      ),
    });
  });

  it("--assume-modules-loaded is passed on", async () => {
    expect(await seenOptions(["--assume-modules-loaded"])).toMatchObject({
      assumeModulesLoaded: true,
    });
    expect(await seenOptions([])).not.toHaveProperty("assumeModulesLoaded");
  });

  it("--known-variable, --known-define and --static-module may be given many times", async () => {
    expect(
      await seenOptions([
        "--known-variable",
        "APP_ENV",
        "--known-define=SSL",
        "--static-module",
        "log_config_module",
        "--known-variable=STAGE",
        "--known-define",
        "TEST",
        "--static-module=mod_so.c",
      ]),
    ).toEqual({
      fileKind: "server",
      knownVariables: ["APP_ENV", "STAGE"],
      knownDefines: ["SSL", "TEST"],
      staticModules: ["log_config_module", "mod_so.c"],
      catalog: "test",
    });
  });

  describe("--rule", () => {
    const cwd = workspace({ "site.conf": FOO_AND_BAZ });

    it("switches a rule off", async () => {
      expect(
        await cli(["lint", "--rule", "no-foo=off", "site.conf"], { cwd }),
      ).toEqual({
        code: 0,
        stdout: [
          "site.conf",
          "  2:1  warning  Baz is odd.  odd-baz",
          "",
          "1 warning in 1 of 1 file.",
          "",
        ].join("\n"),
        stderr: "",
      });
    });

    it("changes severities, one rule for each time it is given", async () => {
      const result = await cli(
        ["lint", "--rule", "no-foo=hint", "--rule=odd-baz=error", "site.conf"],
        { cwd },
      );
      expect(result.stdout).toBe(
        [
          "site.conf",
          "  1:1  hint   Foo is not allowed here. Use Bar.  no-foo",
          "  2:1  error  Baz is odd.  odd-baz",
          "",
          "1 error and 1 hint in 1 of 1 file. 1 can be repaired with --fix.",
          "",
        ].join("\n"),
      );
      expect(result.code).toBe(1);
    });

    it.each(["no-foo", "no-foo=", "=off", "no-foo=loud", "no-foo=OFF"])(
      "refuses %j",
      async (word) => {
        expect(
          await cli(["lint", `--rule=${word}`, "site.conf"], { cwd }),
        ).toEqual({
          code: 2,
          stdout: "",
          stderr: usage(
            `"--rule" must look like ID=SEVERITY, not "${word}". SEVERITY is "off", "error", "warning", "information" or "hint".`,
          ),
        });
      },
    );

    it("refuses a rule that does not exist", async () => {
      expect(
        await cli(["lint", "--rule", "no-fooo=off", "site.conf"], { cwd }),
      ).toEqual({
        code: 2,
        stdout: "",
        stderr: usage(
          'Unknown rule "no-fooo". Run "httpd-config-tools rules" to see every rule.',
        ),
      });
    });
  });
});

describe("lint: a byte-order mark", () => {
  it("stays in the text that is checked, so the rule for it can report it", async () => {
    const cwd = workspace({ "bom.conf": "\uFEFFListen 80\n" });
    expect(await cli(["lint", "bom.conf"], { cwd })).toEqual({
      code: 1,
      stdout: [
        "bom.conf",
        "  1:1  error  The file starts with a byte-order mark.  no-mark",
        "",
        "1 error in 1 of 1 file. 1 can be repaired with --fix.",
        "",
      ].join("\n"),
      stderr: "",
    });
  });

  it("stays in the text read from standard input", async () => {
    const result = await cli(["lint", "-f", "github", "-"], {
      stdin: [new Uint8Array([0xef, 0xbb, 0xbf]), "Listen 80\n"],
    });
    expect(result.stdout).toBe(
      "::error file=<stdin>,line=1,col=1,endColumn=2,title=no-mark::The file starts with a byte-order mark.\n",
    );
  });
});

describe("lint: a rule that crashes", () => {
  const CRASH =
    'httpd-config-tools: Bug in httpd-config-tools: the rule "crash-on-boom" crashed on a.conf (boom). Its findings are missing; the other rules ran. Please report this.\n';
  const FAILS =
    "httpd-config-tools: The run fails: a rule crashed (crash-on-boom), so findings are missing.\n";
  const files = { "a.conf": "Boom\nBaz one\n", "b.conf": "Baz two\n" };

  // A CI run must not pass with findings missing. The other rules and the
  // other files are still checked, so one run shows everything else.
  it("fails the run with exit code 2 at its end, after every file was checked", async () => {
    const cwd = workspace(files);
    expect(await cli(["lint", "a.conf", "b.conf"], { cwd })).toEqual({
      code: 2,
      stdout: [
        "a.conf",
        "  2:1  warning  Baz is odd.  odd-baz",
        "",
        "b.conf",
        "  1:1  warning  Baz is odd.  odd-baz",
        "",
        "2 warnings in 2 of 2 files. 1 rule crashed. The report is not complete.",
        "",
      ].join("\n"),
      stderr: CRASH + FAILS,
    });
  });

  it("fails with 2 also when there are errors, which alone would give 1", async () => {
    const cwd = workspace({ "a.conf": "Boom\nFoo\n" });
    const result = await cli(["lint", "a.conf"], { cwd });
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("no-foo");
  });

  it("does not call a file without other findings clean", async () => {
    const cwd = workspace({ "a.conf": "Boom\n" });
    expect(await cli(["lint", "a.conf"], { cwd })).toEqual({
      code: 2,
      stdout:
        "No problems in 1 file, but 1 rule crashed. The report is not complete.\n",
      stderr: CRASH + FAILS,
    });
  });

  it("names every rule that crashed once in the last line", async () => {
    const cwd = workspace({ "a.conf": "Boom\n", "b.conf": "Boom\n" });
    const also = {
      meta: {
        id: "also-crashes",
        severity: "error" as const,
        description: "Always throws.",
      },
      check() {
        throw new TypeError("no such thing");
      },
    };
    const result = await cli(["lint", "a.conf", "b.conf"], {
      cwd,
      deps: { rules: [...testRules, also] },
    });
    expect(result.code).toBe(2);
    expect(result.stderr.trimEnd().split("\n")).toEqual([
      'httpd-config-tools: Bug in httpd-config-tools: the rule "crash-on-boom" crashed on a.conf (boom). Its findings are missing; the other rules ran. Please report this.',
      'httpd-config-tools: Bug in httpd-config-tools: the rule "also-crashes" crashed on a.conf (no such thing). Its findings are missing; the other rules ran. Please report this.',
      'httpd-config-tools: Bug in httpd-config-tools: the rule "crash-on-boom" crashed on b.conf (boom). Its findings are missing; the other rules ran. Please report this.',
      'httpd-config-tools: Bug in httpd-config-tools: the rule "also-crashes" crashed on b.conf (no such thing). Its findings are missing; the other rules ran. Please report this.',
      "httpd-config-tools: The run fails: rules crashed (also-crashes, crash-on-boom), so findings are missing.",
    ]);
  });

  it("is in the json report, with the file and the rule", async () => {
    const cwd = workspace(files);
    const result = await cli(["lint", "-f", "json", "a.conf", "b.conf"], {
      cwd,
    });
    expect(result.code).toBe(2);
    const report = JSON.parse(result.stdout) as {
      findings: unknown[];
      crashed: unknown[];
      summary: { files: number };
    };
    expect(report.crashed).toEqual([
      {
        file: "a.conf",
        rule: "crash-on-boom",
        message: CRASH.slice("httpd-config-tools: ".length, -1),
      },
    ]);
    expect(report.findings).toHaveLength(2);
    expect(report.summary.files).toBe(2);
  });

  it("is an error annotation for github and fails the sarif run", async () => {
    const cwd = workspace(files);
    const github = await cli(["lint", "-f", "github", "a.conf"], { cwd });
    expect(github.code).toBe(2);
    expect(github.stdout.split("\n")[0]).toBe(
      `::error file=a.conf,title=crash-on-boom::${CRASH.slice("httpd-config-tools: ".length, -1)}`,
    );
    const sarif = await cli(["lint", "-f", "sarif", "a.conf"], { cwd });
    expect(sarif.code).toBe(2);
    const log = JSON.parse(sarif.stdout) as {
      runs: { invocations: { executionSuccessful: boolean }[] }[];
    };
    expect(log.runs[0]!.invocations[0]!.executionSuccessful).toBe(false);
  });

  it("still writes the fixes of the other rules with --fix, and fails", async () => {
    const cwd = workspace({ "a.conf": "Boom\nFoo one\n" });
    const result = await cli(["lint", "--fix", "a.conf"], { cwd });
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      "httpd-config-tools: Fixed 1 finding in a.conf.\n" + CRASH + FAILS,
    );
    expect(readFileSync(join(cwd, "a.conf"), "utf8")).toBe("Boom\nBar one\n");
  });

  it("does not fail a run in which no rule crashed", async () => {
    const cwd = workspace({ "b.conf": "Baz two\n" });
    const result = await cli(["lint", "b.conf"], { cwd });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
  });
});

describe("lint: which files", () => {
  const cwd = workspace({
    "httpd.conf": "Baz\n",
    "notes.txt": "Baz\n",
    "conf/httpd-vhosts.conf": "Foo\n",
    "conf/other.conf": "Foo\n",
    "www/.htaccess": "Baz\n",
    "node_modules/pkg/httpd.conf": "Foo\n",
  });

  const filesOf = async (...paths: string[]) => {
    const { stdout } = await cli(["lint", "-f", "json", ...paths], { cwd });
    const { findings } = JSON.parse(stdout) as { findings: { file: string }[] };
    return findings.map((finding) => finding.file);
  };

  it("searches a folder for Apache file names", async () => {
    expect(await filesOf(".")).toEqual([
      "conf/httpd-vhosts.conf",
      "httpd.conf",
      "www/.htaccess",
    ]);
  });

  it("takes a named file whatever it is called", async () => {
    expect(await filesOf("notes.txt", "conf/other.conf")).toEqual([
      "notes.txt",
      "conf/other.conf",
    ]);
  });

  it("takes what a pattern matches", async () => {
    expect(await filesOf("conf/*.conf", "**/.htaccess")).toEqual([
      "conf/httpd-vhosts.conf",
      "conf/other.conf",
      "www/.htaccess",
    ]);
  });

  it("shows a file outside the working folder with its whole path", async () => {
    const result = await cli(["lint", join(cwd, "httpd.conf")], {
      cwd: join(cwd, "conf"),
    });
    expect(result.stdout).toBe(
      [
        join(cwd, "httpd.conf"),
        "  1:1  warning  Baz is odd.  odd-baz",
        "",
        "1 warning in 1 of 1 file.",
        "",
      ].join("\n"),
    );
  });

  it("needs something to check", async () => {
    expect(await cli(["lint"], { cwd })).toEqual({
      code: 2,
      stdout: "",
      stderr: usage(
        'Nothing to check. Give a file, a folder or a pattern, or "-" to read standard input.',
      ),
    });
  });

  it("refuses an option it does not know", async () => {
    expect(await cli(["lint", "--fast", "httpd.conf"], { cwd })).toEqual({
      code: 2,
      stdout: "",
      stderr: usage('Unknown option "--fast".'),
    });
  });
});

describe("lint: input that cannot be read", () => {
  it("reports a missing file, checks the others, and exits with 2", async () => {
    const cwd = workspace({ "site.conf": FOO_AND_BAZ });
    expect(await cli(["lint", "gone.conf", "site.conf"], { cwd })).toEqual({
      code: 2,
      stdout: FOO_AND_BAZ_REPORT,
      stderr: "httpd-config-tools: gone.conf: No such file or folder.\n",
    });
  });

  it("prints no summary when no file could be checked", async () => {
    expect(await cli(["lint", "gone.conf"])).toEqual({
      code: 2,
      stdout: "",
      stderr: "httpd-config-tools: gone.conf: No such file or folder.\n",
    });
  });

  it("reports a file that is not UTF-8 text instead of crashing on it", async () => {
    const cwd = workspace({
      "latin1.conf": new Uint8Array([0x23, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a]),
      "binary.conf": new Uint8Array([0x4c, 0x0a, 0xff, 0xfe, 0x00, 0x0a]),
      "clean.conf": "Listen 80\n",
    });
    expect(
      await cli(["lint", "latin1.conf", "binary.conf", "clean.conf"], { cwd }),
    ).toEqual({
      code: 2,
      stdout: "No problems in 1 file.\n",
      stderr:
        "httpd-config-tools: latin1.conf: Line 1 is not valid UTF-8 text. Save the file as UTF-8 and run again.\n" +
        "httpd-config-tools: binary.conf: Line 2 is not valid UTF-8 text. Save the file as UTF-8 and run again.\n",
    });
  });

  it.skipIf(process.getuid?.() === 0)(
    "reports a file it may not read",
    async () => {
      const cwd = workspace({ "locked.conf": "Listen 80\n" });
      chmodSync(join(cwd, "locked.conf"), 0o000);
      expect(await cli(["lint", "locked.conf"], { cwd })).toEqual({
        code: 2,
        stdout: "",
        stderr: "httpd-config-tools: locked.conf: Permission denied.\n",
      });
    },
  );

  it("reports a pattern without a match and a folder without Apache files", async () => {
    const cwd = workspace({ "docs/readme.txt": "" });
    expect(await cli(["lint", "*.conf", "docs"], { cwd })).toEqual({
      code: 2,
      stdout: "",
      stderr:
        "httpd-config-tools: *.conf: No file matches this pattern.\n" +
        "httpd-config-tools: docs: No Apache configuration files were found in this folder. A folder is searched only for file names that are certainly Apache's. Give other files by name or with a pattern.\n",
    });
  });

  it("names unreadable paths in the json and github formats too", async () => {
    const cwd = workspace({ "site.conf": "Baz\n" });
    const asJson = await cli(["lint", "-f", "json", "gone.conf", "site.conf"], {
      cwd,
    });
    expect(asJson.code).toBe(2);
    expect(JSON.parse(asJson.stdout)).toMatchObject({
      unreadable: [{ file: "gone.conf", message: "No such file or folder." }],
      summary: { files: 1, warnings: 1 },
    });
    const asGithub = await cli(["lint", "-f", "github", "gone.conf"], { cwd });
    expect(asGithub.stdout).toBe(
      "::error file=gone.conf::No such file or folder.\n",
    );
  });
});

describe("lint: the settings file", () => {
  const files = {
    "httpd-config-tools.json": '{ "rules": { "odd-baz": "off" } }',
    "a/site.conf": FOO_AND_BAZ,
    "a/deep/site.conf": FOO_AND_BAZ,
    "b/httpd-config-tools.json":
      '{ "rules": { "odd-baz": "error", "no-foo": "off" } }',
    "b/site.conf": FOO_AND_BAZ,
    "other.json": '{ "rules": { "no-foo": "warning" } }',
  };

  it("is the nearest one above each file", async () => {
    const cwd = workspace(files);
    expect(
      await findingsOf(["a/site.conf", "a/deep/site.conf", "b/site.conf"], cwd),
    ).toEqual([
      "a/site.conf no-foo error",
      "a/deep/site.conf no-foo error",
      "b/site.conf odd-baz error",
    ]);
  });

  it("is found from the file, not from the working folder", async () => {
    const cwd = workspace(files);
    const result = await cli(["lint", "-f", "json", "../b/site.conf"], {
      cwd: join(cwd, "a"),
    });
    const { findings } = JSON.parse(result.stdout) as {
      findings: { rule: string }[];
    };
    expect(findings.map((finding) => finding.rule)).toEqual(["odd-baz"]);
  });

  it("is not read with --no-config", async () => {
    const cwd = workspace(files);
    expect(await findingsOf(["--no-config", "b/site.conf"], cwd)).toEqual([
      "b/site.conf no-foo error",
      "b/site.conf odd-baz warning",
    ]);
  });

  it("is the one given with --config, for every file", async () => {
    const cwd = workspace(files);
    expect(
      await findingsOf(
        ["--config", "other.json", "a/site.conf", "b/site.conf"],
        cwd,
      ),
    ).toEqual([
      "a/site.conf no-foo warning",
      "a/site.conf odd-baz warning",
      "b/site.conf no-foo warning",
      "b/site.conf odd-baz warning",
    ]);
  });

  it("cannot be given and refused at once", async () => {
    expect(
      await cli(["lint", "--config", "x.json", "--no-config", "site.conf"]),
    ).toEqual({
      code: 2,
      stdout: "",
      stderr: usage(
        '"--config" and "--no-config" say opposite things. Give one of them.',
      ),
    });
  });

  it("loses against --rule, rule by rule", async () => {
    const cwd = workspace(files);
    expect(
      await findingsOf(["--rule", "odd-baz=hint", "b/site.conf"], cwd),
    ).toEqual(["b/site.conf odd-baz hint"]);
  });

  it("passes its other settings on, and the command line adds to its lists", async () => {
    const cwd = workspace({
      "httpd-config-tools.json": JSON.stringify({
        templates: true,
        wholeConfig: true,
        assumeModulesLoaded: true,
        knownVariables: ["FROM_FILE"],
        knownDefines: ["FILE_DEFINE"],
        staticModules: ["file_module"],
        indent: 2,
      }),
      "site.conf": "Echo\n",
    });
    const result = await cli(
      [
        "lint",
        "-f",
        "json",
        "--fragment",
        "--known-variable",
        "FROM_FLAG",
        "site.conf",
      ],
      { cwd },
    );
    const { findings } = JSON.parse(result.stdout) as {
      findings: { message: string }[];
    };
    expect(JSON.parse(findings[0]!.message)).toEqual({
      fileKind: "server",
      templates: true,
      wholeConfig: false,
      assumeModulesLoaded: true,
      knownVariables: ["FROM_FILE", "FROM_FLAG"],
      knownDefines: ["FILE_DEFINE"],
      staticModules: ["file_module"],
      catalog: "test",
    });
  });

  it("stops the run when it is not valid JSON", async () => {
    const cwd = workspace({
      "httpd-config-tools.json": "{ rules: ",
      "site.conf": FOO_AND_BAZ,
    });
    const result = await cli(["lint", "site.conf"], { cwd });
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /^httpd-config-tools: httpd-config-tools\.json: Not valid JSON: .+\nhttpd-config-tools: httpd-config-tools\.json is the nearest settings file for site\.conf\. "--no-config" reads none\.\nhttpd-config-tools: The settings file must be right before anything is checked\.\n$/,
    );
  });

  it("stops the run for a setting it does not know or a wrong value", async () => {
    const cwd = workspace({
      "conf/httpd-config-tools.json": '{ "rule": {}, "indent": 99 }',
      "conf/site.conf": FOO_AND_BAZ,
    });
    expect(await cli(["lint", "conf/site.conf"], { cwd })).toEqual({
      code: 2,
      stdout: "",
      stderr:
        'httpd-config-tools: conf/httpd-config-tools.json: Unknown setting "rule".\n' +
        'httpd-config-tools: conf/httpd-config-tools.json: "indent" must be "tab" or a number of spaces from 1 to 16.\n' +
        'httpd-config-tools: conf/httpd-config-tools.json is the nearest settings file for conf/site.conf. "--no-config" reads none.\n' +
        "httpd-config-tools: The settings file must be right before anything is checked.\n",
    });
  });

  it("stops the run when the file given with --config is missing", async () => {
    const cwd = workspace({ "site.conf": FOO_AND_BAZ });
    const result = await cli(["lint", "--config", "nope.json", "site.conf"], {
      cwd,
    });
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /^httpd-config-tools: nope\.json: Cannot read the file: .+\nhttpd-config-tools: The settings file must be right before anything is checked\.\n$/,
    );
  });

  it("warns about a rule it names that does not exist, once, and goes on", async () => {
    const cwd = workspace({
      "httpd-config-tools.json":
        '{ "rules": { "no-fooo": "off", "no-mark": "warning" } }',
      "a.conf": "Baz\n",
      "b.conf": "Baz\n",
    });
    const result = await cli(["lint", "a.conf", "b.conf"], { cwd });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(
      'httpd-config-tools: httpd-config-tools.json: there is no rule "no-fooo". The entry is ignored.\n',
    );
    expect(result.stdout).toContain("2 warnings in 2 of 2 files.");
  });
});

describe("lint: standard input", () => {
  it.each([["-"], ["--stdin"]])("is read for %s", async (flag) => {
    expect(await cli(["lint", flag], { stdin: [FOO_AND_BAZ] })).toEqual({
      code: 1,
      stdout: FOO_AND_BAZ_REPORT.replace("site.conf", "<stdin>"),
      stderr: "",
    });
  });

  it("is put together from the pieces it arrives in", async () => {
    const bytes = new TextEncoder().encode("# caf\u00E9\nBaz two\n");
    // Cut inside the two bytes of the e with an accent.
    const result = await cli(["lint", "-"], {
      stdin: [bytes.subarray(0, 6), bytes.subarray(6), "Foo three\n"],
    });
    expect(result.stdout).toBe(
      [
        "<stdin>",
        "  2:1  warning  Baz is odd.  odd-baz",
        "  3:1  error    Foo is not allowed here. Use Bar.  no-foo",
        "",
        "1 error and 1 warning in 1 of 1 file. 1 can be repaired with --fix.",
        "",
      ].join("\n"),
    );
  });

  it("takes its name, its kind and its settings from --stdin-filename", async () => {
    const cwd = workspace({
      "www/httpd-config-tools.json": '{ "knownDefines": ["WWW"] }',
    });
    const result = await cli(
      ["lint", "-f", "json", "--stdin", "--stdin-filename", "www/.htaccess"],
      { cwd, stdin: ["Echo\n"] },
    );
    const { findings } = JSON.parse(result.stdout) as {
      findings: { file: string; message: string }[];
    };
    expect(findings[0]!.file).toBe("www/.htaccess");
    expect(JSON.parse(findings[0]!.message)).toEqual({
      fileKind: "htaccess",
      knownDefines: ["WWW"],
      catalog: "test",
    });
  });

  it("gets the settings of the working folder without a name", async () => {
    const cwd = workspace({
      "httpd-config-tools.json": '{ "rules": { "odd-baz": "off" } }',
    });
    const result = await cli(["lint", "-"], { cwd, stdin: ["Baz\n"] });
    expect(result).toEqual({
      code: 0,
      stdout: "No problems in 1 file.\n",
      stderr: "",
    });
  });

  it("cannot be mixed with paths", async () => {
    expect(await cli(["lint", "-", "site.conf"])).toEqual({
      code: 2,
      stdout: "",
      stderr: usage("Give paths or standard input, not both."),
    });
  });

  it("is needed for --stdin-filename", async () => {
    expect(
      await cli(["lint", "--stdin-filename", "x.conf", "site.conf"]),
    ).toEqual({
      code: 2,
      stdout: "",
      stderr: usage(
        '"--stdin-filename" names the text of standard input. Add "--stdin" or "-".',
      ),
    });
  });

  it("is reported when it is not UTF-8 text", async () => {
    expect(
      await cli(["lint", "-"], { stdin: [new Uint8Array([0x41, 0xff])] }),
    ).toEqual({
      code: 2,
      stdout: "",
      stderr:
        "httpd-config-tools: <stdin>: Line 1 is not valid UTF-8 text. Save the file as UTF-8 and run again.\n",
    });
  });
});

describe("lint --fix", () => {
  it("repairs what has one fix, writes the file and reports the rest", async () => {
    const cwd = workspace({ "site.conf": "Foo one\nBaz two\nFoo three\n" });
    expect(await cli(["lint", "--fix", "site.conf"], { cwd })).toEqual({
      code: 0,
      stdout: [
        "site.conf",
        "  2:1  warning  Baz is odd.  odd-baz",
        "",
        "1 warning in 1 of 1 file.",
        "",
      ].join("\n"),
      stderr: "httpd-config-tools: Fixed 2 findings in site.conf.\n",
    });
    expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe(
      "Bar one\nBaz two\nBar three\n",
    );
  });

  it("checks again after every fix, so one of two twins stays", async () => {
    const cwd = workspace({ "site.conf": "Twin a\nListen 80\nTwin b\n" });
    const result = await cli(["lint", "--fix", "site.conf"], { cwd });
    expect(result).toEqual({
      code: 0,
      stdout: "No problems in 1 file.\n",
      stderr: "httpd-config-tools: Fixed 1 finding in site.conf.\n",
    });
    expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe(
      "Listen 80\nTwin b\n",
    );
  });

  it("does not choose between two fixes, and does not touch the file then", async () => {
    const cwd = workspace({ "site.conf": "Choice x\n" });
    const path = join(cwd, "site.conf");
    const long = new Date("2001-02-03T04:05:06Z");
    utimesSync(path, long, long);
    const result = await cli(["lint", "--fix", "site.conf"], { cwd });
    expect(result).toEqual({
      code: 0,
      stdout: [
        "site.conf",
        "  1:1  warning  Choice must become Left or Right.  pick-one",
        "",
        "1 warning in 1 of 1 file.",
        "",
      ].join("\n"),
      stderr: "",
    });
    expect(readFileSync(path, "utf8")).toBe("Choice x\n");
    expect(statSync(path).mtime).toEqual(long);
  });

  it("takes back a fix that does not work and reports it as a bug", async () => {
    const cwd = workspace({ "site.conf": "Stubborn\nFoo\n" });
    const result = await cli(["lint", "--fix", "site.conf"], { cwd });
    expect(result).toEqual({
      code: 1,
      stdout: [
        "site.conf",
        "  1:1  error  Stubborn stays.  stubborn-fix",
        "",
        "1 error in 1 of 1 file.",
        "",
      ].join("\n"),
      stderr:
        'httpd-config-tools: Bug in httpd-config-tools: the fix of the rule "stubborn-fix" was not used on site.conf, because the finding is still there after it. Please report this.\n' +
        "httpd-config-tools: Fixed 1 finding in site.conf.\n",
    });
    expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe(
      "Stubborn\nBar\n",
    );
  });

  it("takes back a fix that breaks the syntax of the file", async () => {
    const cwd = workspace({ "site.conf": "Breaker\nListen 80\n" });
    expect(await cli(["lint", "--fix", "site.conf"], { cwd })).toEqual({
      code: 0,
      stdout: [
        "site.conf",
        "  1:1  warning  Breaker should go.  breaking-fix",
        "",
        "1 warning in 1 of 1 file.",
        "",
      ].join("\n"),
      stderr:
        'httpd-config-tools: Bug in httpd-config-tools: the fix of the rule "breaking-fix" was not used on site.conf, because it leaves a new syntax problem behind. Please report this.\n',
    });
    expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe(
      "Breaker\nListen 80\n",
    );
  });

  it("removes a byte-order mark and keeps the other bytes", async () => {
    const cwd = workspace({ "bom.conf": "\uFEFFListen 80\r\n# caf\u00E9\r\n" });
    const result = await cli(["lint", "--fix", "bom.conf"], { cwd });
    expect(result.code).toBe(0);
    expect(readFileSync(join(cwd, "bom.conf"))).toEqual(
      Buffer.from("Listen 80\r\n# caf\u00E9\r\n", "utf8"),
    );
  });

  it("does not fix what the settings switch off", async () => {
    const cwd = workspace({ "site.conf": "Foo one\n" });
    await cli(["lint", "--fix", "--rule", "no-foo=off", "site.conf"], { cwd });
    expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe("Foo one\n");
  });

  it("reports a file it may not write and fails", async () => {
    if (process.getuid?.() === 0) return;
    const cwd = workspace({ "site.conf": "Foo one\n" });
    chmodSync(join(cwd, "site.conf"), 0o444);
    expect(await cli(["lint", "--fix", "site.conf"], { cwd })).toEqual({
      code: 2,
      stdout: "",
      stderr:
        "httpd-config-tools: site.conf: The fixes could not be written: Permission denied.\n",
    });
  });

  it("cannot be used on standard input", async () => {
    expect(await cli(["lint", "--fix", "-"], { stdin: ["Foo\n"] })).toEqual({
      code: 2,
      stdout: "",
      stderr: usage(
        '"--fix" rewrites files, and standard input is not a file. "--fix-dry-run" shows what would change.',
      ),
    });
  });

  it("leaves the file alone without --fix", async () => {
    const cwd = workspace({ "site.conf": FOO_AND_BAZ });
    await cli(["lint", "site.conf"], { cwd });
    expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe(FOO_AND_BAZ);
  });
});

describe("format", () => {
  const MESSY = "<VirtualHost *:80>\nServerName example.com\n</VirtualHost>\n";
  const TIDY =
    "<VirtualHost *:80>\n    ServerName example.com\n</VirtualHost>\n";
  const UNCLOSED = "<VirtualHost *:80>\nServerName example.com\n";

  it("prints the formatted text of one file and leaves the file alone", async () => {
    const cwd = workspace({ "site.conf": MESSY });
    expect(await cli(["format", "site.conf"], { cwd })).toEqual({
      code: 0,
      stdout: TIDY,
      stderr: "",
    });
    expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe(MESSY);
  });

  it("prints a file that is tidy already as it is", async () => {
    const cwd = workspace({ "site.conf": TIDY });
    expect(await cli(["format", "site.conf"], { cwd })).toEqual({
      code: 0,
      stdout: TIDY,
      stderr: "",
    });
  });

  it("prints one file only", async () => {
    const cwd = workspace({ "a.conf": MESSY, "b.conf": MESSY });
    expect(await cli(["format", "a.conf", "b.conf"], { cwd })).toEqual({
      code: 2,
      stdout: "",
      stderr: formatUsage(
        'Without "--check" or "--write" the formatted text of one file is printed, and 2 files were given.',
      ),
    });
  });

  it("needs something to format", async () => {
    expect(await cli(["format", "--check"])).toEqual({
      code: 2,
      stdout: "",
      stderr: formatUsage(
        'Nothing to format. Give a file, a folder or a pattern, or "-" to read standard input.',
      ),
    });
  });

  describe("--check", () => {
    it("lists the files that would change, changes nothing, and fails", async () => {
      const cwd = workspace({
        "conf/httpd.conf": MESSY,
        "conf/httpd-tidy.conf": TIDY,
        "conf/httpd-vhosts.conf": MESSY,
      });
      expect(await cli(["format", "--check", "conf"], { cwd })).toEqual({
        code: 1,
        stdout: "conf/httpd-vhosts.conf\nconf/httpd.conf\n",
        stderr:
          'httpd-config-tools: 2 of 3 files would change. Run "httpd-config-tools format --write" to format them.\n',
      });
      expect(readFileSync(join(cwd, "conf", "httpd.conf"), "utf8")).toBe(MESSY);
    });

    it("says it for one file", async () => {
      const cwd = workspace({ "site.conf": MESSY });
      expect(
        (await cli(["format", "--check", "site.conf"], { cwd })).stderr,
      ).toBe(
        'httpd-config-tools: 1 of 1 file would change. Run "httpd-config-tools format --write" to format it.\n',
      );
    });

    it("is silent and succeeds when every file is tidy", async () => {
      const cwd = workspace({ "a.conf": TIDY, "b.conf": TIDY });
      expect(
        await cli(["format", "--check", "a.conf", "b.conf"], { cwd }),
      ).toEqual({ code: 0, stdout: "", stderr: "" });
    });

    it("cannot be given with --write", async () => {
      expect(await cli(["format", "--check", "--write", "site.conf"])).toEqual({
        code: 2,
        stdout: "",
        stderr: formatUsage(
          '"--check" changes nothing and "--write" rewrites files. Give one of them.',
        ),
      });
    });
  });

  describe("--write", () => {
    it("rewrites the files that change and lists them", async () => {
      const cwd = workspace({
        "a.conf": MESSY,
        "b.conf": TIDY,
        "c.conf": MESSY,
      });
      const before = statSync(join(cwd, "b.conf")).mtimeMs;
      expect(await cli(["format", "--write", "*.conf"], { cwd })).toEqual({
        code: 0,
        stdout: "a.conf\nc.conf\n",
        stderr: "",
      });
      expect(readFileSync(join(cwd, "a.conf"), "utf8")).toBe(TIDY);
      expect(readFileSync(join(cwd, "c.conf"), "utf8")).toBe(TIDY);
      expect(statSync(join(cwd, "b.conf")).mtimeMs).toBe(before);
      // A second run has nothing left to do.
      expect(await cli(["format", "-w", "*.conf"], { cwd })).toEqual({
        code: 0,
        stdout: "",
        stderr: "",
      });
    });

    it("cannot be used on standard input", async () => {
      expect(await cli(["format", "--write", "-"], { stdin: [MESSY] })).toEqual(
        {
          code: 2,
          stdout: "",
          stderr: formatUsage(
            '"--write" rewrites files, and standard input is not a file. Leave it out to get the formatted text on standard output.',
          ),
        },
      );
    });

    it("reports a file it may not write and fails", async () => {
      if (process.getuid?.() === 0) return;
      const cwd = workspace({ "site.conf": MESSY });
      chmodSync(join(cwd, "site.conf"), 0o444);
      expect(await cli(["format", "--write", "site.conf"], { cwd })).toEqual({
        code: 2,
        stdout: "",
        stderr:
          "httpd-config-tools: site.conf: The formatted text could not be written: Permission denied.\n",
      });
    });
  });

  describe("--indent", () => {
    const cwd = workspace({ "site.conf": MESSY });

    it("takes a tab", async () => {
      expect(
        (await cli(["format", "--indent", "tab", "site.conf"], { cwd })).stdout,
      ).toBe("<VirtualHost *:80>\n\tServerName example.com\n</VirtualHost>\n");
    });

    it("takes a number of spaces", async () => {
      expect(
        (await cli(["format", "--indent=2", "site.conf"], { cwd })).stdout,
      ).toBe("<VirtualHost *:80>\n  ServerName example.com\n</VirtualHost>\n");
    });

    it.each(["0", "17", "wide", "2.5", "-2"])("refuses %j", async (word) => {
      expect(
        await cli(["format", `--indent=${word}`, "site.conf"], { cwd }),
      ).toEqual({
        code: 2,
        stdout: "",
        stderr: formatUsage(
          `"--indent" must be "tab" or a number of spaces from 1 to 16, not "${word}".`,
        ),
      });
    });
  });

  describe("--templates", () => {
    // With template tags read, the first line opens a section. Without, it
    // is a directive, and the closing tag then closes nothing.
    const TEMPLATE =
      "{{#if tls}}<IfModule ssl_module>\nListen 443\n</IfModule>\n";
    const cwd = workspace({ "site.conf": TEMPLATE });

    it.each(["on", "auto"])("%s reads template tags", async (word) => {
      expect(
        await cli(["format", "--templates", word, "site.conf"], { cwd }),
      ).toEqual({
        code: 0,
        stdout:
          "{{#if tls}}<IfModule ssl_module>\n    Listen 443\n</IfModule>\n",
        stderr: "",
      });
    });

    it("off reads them as plain text", async () => {
      expect(
        await cli(["format", "--templates", "off", "site.conf"], { cwd }),
      ).toEqual({
        code: 1,
        stdout: "",
        stderr:
          "httpd-config-tools: site.conf: not formatted. Line 3: </IfModule> without a matching <IfModule> section. The nesting is not certain, so nothing was changed.\n",
      });
    });

    it("takes no other word", async () => {
      expect(
        await cli(["format", "--templates", "no", "site.conf"], { cwd }),
      ).toEqual({
        code: 2,
        stdout: "",
        stderr: formatUsage(
          '"--templates" must be "on", "off" or "auto", not "no".',
        ),
      });
    });
  });

  describe("a file the formatter refuses", () => {
    const REASON =
      "Line 1: <VirtualHost> was not closed. The nesting is not certain, so nothing was changed.";

    it("is reported with the reason, prints nothing and fails", async () => {
      const cwd = workspace({ "site.conf": UNCLOSED });
      expect(await cli(["format", "site.conf"], { cwd })).toEqual({
        code: 1,
        stdout: "",
        stderr: `httpd-config-tools: site.conf: not formatted. ${REASON}\n`,
      });
    });

    it("fails --check, next to the files that would change", async () => {
      const cwd = workspace({
        "a.conf": UNCLOSED,
        "b.conf": MESSY,
        "c.conf": TIDY,
      });
      expect(await cli(["format", "--check", "*.conf"], { cwd })).toEqual({
        code: 1,
        stdout: "b.conf\n",
        stderr:
          `httpd-config-tools: a.conf: not formatted. ${REASON}\n` +
          'httpd-config-tools: 1 of 3 files would change. Run "httpd-config-tools format --write" to format it.\n',
      });
      expect(
        (await cli(["format", "--check", "a.conf", "c.conf"], { cwd })).code,
      ).toBe(1);
    });

    it("fails --write, is left as it was, and the other files are written", async () => {
      const cwd = workspace({ "a.conf": UNCLOSED, "b.conf": MESSY });
      expect(
        await cli(["format", "--write", "a.conf", "b.conf"], { cwd }),
      ).toEqual({
        code: 1,
        stdout: "b.conf\n",
        stderr: `httpd-config-tools: a.conf: not formatted. ${REASON}\n`,
      });
      expect(readFileSync(join(cwd, "a.conf"), "utf8")).toBe(UNCLOSED);
      expect(readFileSync(join(cwd, "b.conf"), "utf8")).toBe(TIDY);
    });
  });

  describe("the settings file", () => {
    const files = {
      "httpd-config-tools.json": '{ "indent": "tab" }',
      "site.conf": MESSY,
      "two.json": '{ "indent": 2 }',
    };
    const TABBED =
      "<VirtualHost *:80>\n\tServerName example.com\n</VirtualHost>\n";

    it("gives the indentation", async () => {
      const cwd = workspace(files);
      expect((await cli(["format", "site.conf"], { cwd })).stdout).toBe(TABBED);
    });

    it("loses against --indent", async () => {
      const cwd = workspace(files);
      expect(
        (await cli(["format", "--indent", "8", "site.conf"], { cwd })).stdout,
      ).toBe(
        "<VirtualHost *:80>\n        ServerName example.com\n</VirtualHost>\n",
      );
    });

    it("is not read with --no-config, and --config names another", async () => {
      const cwd = workspace(files);
      expect(
        (await cli(["format", "--no-config", "site.conf"], { cwd })).stdout,
      ).toBe(TIDY);
      expect(
        (await cli(["format", "-c", "two.json", "site.conf"], { cwd })).stdout,
      ).toBe("<VirtualHost *:80>\n  ServerName example.com\n</VirtualHost>\n");
      expect(
        await cli(
          ["format", "--config", "two.json", "--no-config", "site.conf"],
          {
            cwd,
          },
        ),
      ).toEqual({
        code: 2,
        stdout: "",
        stderr: formatUsage(
          '"--config" and "--no-config" say opposite things. Give one of them.',
        ),
      });
    });

    it("stops the run when it is broken, before any file is written", async () => {
      const cwd = workspace({
        "httpd-config-tools.json": '{ "indent": "wide" }',
        "site.conf": MESSY,
      });
      expect(await cli(["format", "--write", "site.conf"], { cwd })).toEqual({
        code: 2,
        stdout: "",
        stderr:
          'httpd-config-tools: httpd-config-tools.json: "indent" must be "tab" or a number of spaces from 1 to 16.\n' +
          'httpd-config-tools: httpd-config-tools.json is the nearest settings file for site.conf. "--no-config" reads none.\n' +
          "httpd-config-tools: The settings file must be right before anything is formatted.\n",
      });
      expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe(MESSY);
    });
  });

  describe("standard input", () => {
    it.each([["-"], ["--stdin"]])(
      "is formatted and printed for %s",
      async (flag) => {
        expect(await cli(["format", flag], { stdin: [MESSY] })).toEqual({
          code: 0,
          stdout: TIDY,
          stderr: "",
        });
      },
    );

    it("can be checked", async () => {
      expect(await cli(["format", "--check", "-"], { stdin: [MESSY] })).toEqual(
        {
          code: 1,
          stdout: "<stdin>\n",
          // Not the hint for files: "--write" cannot take standard input.
          stderr: "httpd-config-tools: Standard input is not formatted.\n",
        },
      );
      expect(await cli(["format", "--check", "-"], { stdin: [TIDY] })).toEqual({
        code: 0,
        stdout: "",
        stderr: "",
      });
    });

    it("takes its name and its settings from --stdin-filename", async () => {
      const cwd = workspace({
        "conf/httpd-config-tools.json": '{ "indent": 1 }',
      });
      expect(
        await cli(
          ["format", "--check", "--stdin", "--stdin-filename", "conf/x.conf"],
          { cwd, stdin: [MESSY] },
        ),
      ).toMatchObject({ code: 1, stdout: "conf/x.conf\n" });
      expect(
        (
          await cli(["format", "--stdin", "--stdin-filename", "conf/x.conf"], {
            cwd,
            stdin: [MESSY],
          })
        ).stdout,
      ).toBe("<VirtualHost *:80>\n ServerName example.com\n</VirtualHost>\n");
    });

    it("is refused with its reason like a file", async () => {
      expect(await cli(["format", "-"], { stdin: [UNCLOSED] })).toEqual({
        code: 1,
        stdout: "",
        stderr:
          "httpd-config-tools: <stdin>: not formatted. Line 1: <VirtualHost> was not closed. The nesting is not certain, so nothing was changed.\n",
      });
    });

    it("cannot be mixed with paths, and --stdin-filename needs it", async () => {
      expect((await cli(["format", "-", "site.conf"])).stderr).toBe(
        formatUsage("Give paths or standard input, not both."),
      );
      expect(
        (await cli(["format", "--stdin-filename", "x.conf", "site.conf"]))
          .stderr,
      ).toBe(
        formatUsage(
          '"--stdin-filename" names the text of standard input. Add "--stdin" or "-".',
        ),
      );
    });
  });

  describe("input that cannot be read", () => {
    it("is reported, the other files are done, and the exit code is 2", async () => {
      const cwd = workspace({
        "a.conf": MESSY,
        "latin1.conf": new Uint8Array([0x23, 0xe9, 0x0a]),
      });
      expect(
        await cli(["format", "--write", "gone.conf", "latin1.conf", "a.conf"], {
          cwd,
        }),
      ).toEqual({
        code: 2,
        stdout: "a.conf\n",
        stderr:
          "httpd-config-tools: gone.conf: No such file or folder.\n" +
          "httpd-config-tools: latin1.conf: Line 1 is not valid UTF-8 text. Save the file as UTF-8 and run again.\n",
      });
      expect(readFileSync(join(cwd, "a.conf"), "utf8")).toBe(TIDY);
    });
  });

  it("keeps a byte-order mark and CRLF line ends when it writes", async () => {
    // httpd reads the mark as part of the first word, so the first line
    // must not be the section: it would not be one.
    const cwd = workspace({
      "site.conf":
        "\uFEFFListen 80\r\n<IfModule ssl_module>\r\nListen 443\r\n</IfModule>\r\n",
    });
    await cli(["format", "--write", "site.conf"], { cwd });
    expect(readFileSync(join(cwd, "site.conf"))).toEqual(
      Buffer.from(
        "\uFEFFListen 80\r\n<IfModule ssl_module>\r\n    Listen 443\r\n</IfModule>\r\n",
        "utf8",
      ),
    );
  });

  it("refuses an option it does not know", async () => {
    expect(await cli(["format", "--fix", "site.conf"])).toEqual({
      code: 2,
      stdout: "",
      stderr: formatUsage('Unknown option "--fix".'),
    });
  });
});

describe("rules", () => {
  // Given out of order, to show that the list is sorted.
  const three = ["odd-baz", "no-foo", "note-qux"].map((id) =>
    testRules.find((rule) => rule.meta.id === id)!,
  );

  it("lists every rule with id, severity and description, in the order of the ids", async () => {
    expect(await cli(["rules"], { deps: { rules: three } })).toEqual({
      code: 0,
      stdout: [
        "no-foo    error        Foo is used.",
        "note-qux  information  Qux.",
        "odd-baz   warning      Baz is used.",
        "",
      ].join("\n"),
      stderr: "",
    });
  });

  it("prints them as JSON with the page of each", async () => {
    const expected = {
      rules: [
        {
          id: "no-foo",
          severity: "error",
          description: "Foo is used.",
          url: `${RULE_DOCS_URL}no-foo`,
        },
        {
          id: "note-qux",
          severity: "information",
          description: "Qux.",
          url: `${RULE_DOCS_URL}note-qux`,
        },
        {
          id: "odd-baz",
          severity: "warning",
          description: "Baz is used.",
          url: "https://example.com/odd-baz",
        },
      ],
    };
    expect(
      await cli(["rules", "--format", "json"], { deps: { rules: three } }),
    ).toEqual({
      code: 0,
      stdout: `${JSON.stringify(expected, null, 2)}\n`,
      stderr: "",
    });
  });

  it("prints nothing for an empty rule list", async () => {
    expect(await cli(["rules"], { deps: { rules: [] } })).toEqual({
      code: 0,
      stdout: "",
      stderr: "",
    });
  });

  it("uses the rules of the tool when none are given", async () => {
    const { stdout } = await rawCli(["rules", "-f", "json"]);
    const { rules } = JSON.parse(stdout) as { rules: { id: string }[] };
    // The list lint() runs by default: the rules, and the gate for text
    // that is not Apache configuration.
    expect(rules.map((rule) => rule.id)).toEqual(
      defaultRules.map((rule) => rule.meta.id).toSorted(),
    );
    expect(rules.map((rule) => rule.id)).toContain("not-apache-config");
    expect(rules.length).toBeGreaterThan(90);
  });

  it("takes no paths and only its two formats", async () => {
    expect(await cli(["rules", "site.conf"])).toEqual({
      code: 2,
      stdout: "",
      stderr: rulesUsage('"rules" takes no paths, but got "site.conf".'),
    });
    expect(await cli(["rules", "--format", "github"])).toEqual({
      code: 2,
      stdout: "",
      stderr: rulesUsage(
        '"--format" must be "stylish" or "json", not "github".',
      ),
    });
  });
});

describe("a path that is empty", () => {
  // An unset variable in a script gives "". It must not stand for the
  // working folder: `format --write "$FILE"` would rewrite all of it.
  const EMPTY =
    "A path is empty. Look for a variable without a value in the command.";

  it("is wrong usage for lint", async () => {
    const cwd = workspace({ "httpd.conf": "Foo one\n" });
    expect(await cli(["lint", ""], { cwd })).toEqual({
      code: 2,
      stdout: "",
      stderr: usage(EMPTY),
    });
  });

  it("is wrong usage for format, and nothing is written", async () => {
    const messy = "<IfModule a>\nListen 80\n</IfModule>\n";
    const cwd = workspace({ "httpd.conf": messy });
    expect(await cli(["format", "--write", "httpd.conf", ""], { cwd })).toEqual(
      { code: 2, stdout: "", stderr: formatUsage(EMPTY) },
    );
    expect(readFileSync(join(cwd, "httpd.conf"), "utf8")).toBe(messy);
  });

  it("is wrong usage for the name of standard input and of the settings file", async () => {
    expect(
      await cli(["lint", "--stdin", "--stdin-filename="], { stdin: ["Baz\n"] }),
    ).toEqual({
      code: 2,
      stdout: "",
      stderr: usage(
        '"--stdin-filename" needs a value. Write it as --stdin-filename=VALUE when the value starts with a dash.',
      ),
    });
    expect(await cli(["format", "--config=", "site.conf"])).toEqual({
      code: 2,
      stdout: "",
      stderr: formatUsage(
        '"--config" needs a value. Write it as --config=VALUE when the value starts with a dash.',
      ),
    });
  });
});

describe("lint: a broken settings file in the formats for programs", () => {
  const files = {
    "conf/httpd-config-tools.json": '{ "rule": {}, "indent": 99 }',
    "conf/site.conf": FOO_AND_BAZ,
  };
  const STDERR =
    'httpd-config-tools: conf/httpd-config-tools.json: Unknown setting "rule".\n' +
    'httpd-config-tools: conf/httpd-config-tools.json: "indent" must be "tab" or a number of spaces from 1 to 16.\n' +
    'httpd-config-tools: conf/httpd-config-tools.json is the nearest settings file for conf/site.conf. "--no-config" reads none.\n' +
    "httpd-config-tools: The settings file must be right before anything is checked.\n";

  it("gives a whole json document that names the file, and checks nothing", async () => {
    const result = await cli(["lint", "-f", "json", "conf/site.conf"], {
      cwd: workspace(files),
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(STDERR);
    expect(JSON.parse(result.stdout)).toEqual({
      findings: [],
      unreadable: [
        {
          file: "conf/httpd-config-tools.json",
          message: 'Unknown setting "rule".',
        },
        {
          file: "conf/httpd-config-tools.json",
          message: '"indent" must be "tab" or a number of spaces from 1 to 16.',
        },
      ],
      crashed: [],
      summary: { files: 0, errors: 0, warnings: 0, information: 0, hints: 0 },
    });
  });

  it("gives an annotation on the settings file for github", async () => {
    const result = await cli(["lint", "-f", "github", "conf/site.conf"], {
      cwd: workspace(files),
    });
    expect(result).toEqual({
      code: 2,
      stdout:
        '::error file=conf/httpd-config-tools.json::Unknown setting "rule".\n' +
        '::error file=conf/httpd-config-tools.json::"indent" must be "tab" or a number of spaces from 1 to 16.\n',
      stderr: STDERR,
    });
  });

  it("gives a sarif log of a run that did not succeed", async () => {
    const result = await cli(["lint", "-f", "sarif", "conf/site.conf"], {
      cwd: workspace(files),
    });
    expect(result.code).toBe(2);
    const log = JSON.parse(result.stdout) as {
      runs: {
        results: unknown[];
        invocations: {
          executionSuccessful: boolean;
          toolExecutionNotifications: { message: { text: string } }[];
        }[];
      }[];
    };
    expect(log.runs[0]!.results).toEqual([]);
    expect(log.runs[0]!.invocations[0]!.executionSuccessful).toBe(false);
    expect(
      log.runs[0]!.invocations[0]!.toolExecutionNotifications.map(
        (notification) => notification.message.text,
      ),
    ).toEqual([
      'Unknown setting "rule".',
      '"indent" must be "tab" or a number of spaces from 1 to 16.',
    ]);
  });

  it("gives a whole json document when the file given with --config is missing", async () => {
    const cwd = workspace({ "site.conf": FOO_AND_BAZ });
    const result = await cli(
      ["lint", "-f", "json", "--config", "nope.json", "site.conf"],
      { cwd },
    );
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      findings: [],
      unreadable: [
        {
          file: "nope.json",
          message: "Cannot read the file: No such file or folder.",
        },
      ],
    });
  });
});

describe("the settings file: what a person may run into", () => {
  it("is read with a byte-order mark in front, as some editors save it", async () => {
    const cwd = workspace({
      "httpd-config-tools.json": '\uFEFF{ "rules": { "no-foo": "off" } }',
      "site.conf": FOO_AND_BAZ,
    });
    expect(await findingsOf(["site.conf"], cwd)).toEqual([
      "site.conf odd-baz warning",
    ]);
  });

  it("says in plain words that the file given with --config is missing, without the path of the machine", async () => {
    const cwd = workspace({ "site.conf": FOO_AND_BAZ });
    expect(
      await cli(["lint", "--config", "nope.json", "site.conf"], { cwd }),
    ).toEqual({
      code: 2,
      stdout: "",
      stderr:
        "httpd-config-tools: nope.json: Cannot read the file: No such file or folder.\n" +
        "httpd-config-tools: The settings file must be right before anything is checked.\n",
    });
  });

  it("says that a folder given with --config is not a file", async () => {
    const cwd = workspace({ "conf/site.conf": FOO_AND_BAZ });
    const result = await cli(["format", "--config", "conf", "conf/site.conf"], {
      cwd,
    });
    expect(result.stderr).toBe(
      "httpd-config-tools: conf: Cannot read the file: This is a folder, not a file.\n" +
        "httpd-config-tools: The settings file must be right before anything is formatted.\n",
    );
  });
});

describe("lint: which kind of file", () => {
  // The names the extension claims for .htaccess content, and a folder
  // search takes, must be checked as .htaccess files.
  it.each([
    [".htaccess", "htaccess"],
    ["htaccess", "htaccess"],
    ["htaccess.txt", "htaccess"],
    [".htaccess-production", "htaccess"],
    [".htaccess.dist", "htaccess"],
    ["shop.htaccess", "htaccess"],
    ["httpd.conf", "server"],
  ])("checks %s as %s", async (name, kind) => {
    expect(await seenOptions([], {}, name)).toMatchObject({ fileKind: kind });
  });
});

describe.skipIf(process.platform === "win32")(
  "a file name with control characters in it",
  () => {
    // Printed as they are, a line feed in a name starts a new line, and on
    // GitHub Actions a line that starts with "::" is run as a command.
    const NAME = "a\n::error::b\u001B[2J.conf";
    const SHOWN = String.raw`a\n::error::b\x1B[2J.conf`;

    it("is shown with the characters spelt out in the report for people", async () => {
      const cwd = workspace({ [NAME]: "Baz\n" });
      const result = await cli(["lint", NAME], { cwd });
      expect(result.stdout).toBe(
        [
          SHOWN,
          "  1:1  warning  Baz is odd.  odd-baz",
          "",
          "1 warning in 1 of 1 file.",
          "",
        ].join("\n"),
      );
    });

    it("is shown that way on standard error", async () => {
      // Latin-1 bytes, so the file cannot be read.
      const cwd = workspace({ [NAME]: Uint8Array.of(0x42, 0xe9, 0x0a) });
      const result = await cli(["lint", NAME], { cwd });
      expect(result.stderr).toBe(
        `httpd-config-tools: ${SHOWN}: Line 1 is not valid UTF-8 text. Save the file as UTF-8 and run again.\n`,
      );
      const missing = await cli(["lint", "gone\n::warning::x.conf"], { cwd });
      expect(missing.stderr).toBe(
        String.raw`httpd-config-tools: gone\n::warning::x.conf: No such file or folder.` +
          "\n",
      );
    });

    it("is one line in the list of format --check and format --write", async () => {
      const messy = "<IfModule a>\nListen 80\n</IfModule>\n";
      const cwd = workspace({ [NAME]: messy });
      const checked = await cli(["format", "--check", NAME], { cwd });
      expect(checked.stdout).toBe(`${SHOWN}\n`);
      const written = await cli(["format", "--write", NAME], { cwd });
      expect(written.stdout).toBe(`${SHOWN}\n`);
    });

    it("stays as it is in the json report, where JSON spells it out", async () => {
      const cwd = workspace({ [NAME]: "Baz\n" });
      const { stdout } = await cli(["lint", "-f", "json", NAME], { cwd });
      expect(
        (JSON.parse(stdout) as { findings: { file: string }[] }).findings[0]!
          .file,
      ).toBe(NAME);
      expect(stdout).not.toContain("\u001B");
    });

    it("is spelt out in a usage error that repeats a word of the command line", async () => {
      const result = await cli(["lint", "--format", "x\u001B[2J", "a.conf"]);
      expect(result.stderr).toBe(
        usage(
          String.raw`"--format" must be "stylish", "json", "github" or "sarif", not "x\x1B[2J".`,
        ),
      );
    });
  },
);

describe("writing a file", () => {
  const MESSY = "<IfModule a>\nListen 80\n</IfModule>\n";
  const TIDY = "<IfModule a>\n    Listen 80\n</IfModule>\n";

  // Each command, the text it starts from and the text it must leave.
  const WRITERS = [
    ["format --write", ["format", "--write"], MESSY, TIDY],
    ["lint --fix", ["lint", "--fix"], "Foo one\n", "Bar one\n"],
  ] as const;

  describe.each(WRITERS)("%s", (_name, command, before, after) => {
    it("puts the new text in a new file that takes the place of the old one", async () => {
      const cwd = workspace({ "site.conf": before });
      const old = statSync(join(cwd, "site.conf")).ino;
      await cli([...command, "site.conf"], { cwd });
      expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe(after);
      // Never written into: a write that fails halfway cannot empty it.
      expect(statSync(join(cwd, "site.conf")).ino).not.toBe(old);
      expect(readdirSync(cwd)).toEqual(["site.conf"]);
    });

    it.skipIf(process.platform === "win32")(
      "keeps a link a link and the permissions of the file",
      async () => {
        const cwd = workspace({ "sites-available/site.conf": before });
        chmodSync(join(cwd, "sites-available/site.conf"), 0o640);
        mkdirSync(join(cwd, "sites-enabled"));
        const link = join(cwd, "sites-enabled", "site.conf");
        symlinkSync("../sites-available/site.conf", link);
        const result = await cli([...command, "sites-enabled/site.conf"], {
          cwd,
        });
        expect(result.code).toBe(0);
        expect(lstatSync(link).isSymbolicLink()).toBe(true);
        expect(
          readFileSync(join(cwd, "sites-available/site.conf"), "utf8"),
        ).toBe(after);
        expect(
          statSync(join(cwd, "sites-available/site.conf")).mode & 0o777,
        ).toBe(0o640);
        expect(readdirSync(join(cwd, "sites-enabled"))).toEqual(["site.conf"]);
      },
    );

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "says why when the folder may not be written to, and leaves the file",
      async () => {
        const cwd = workspace({ "conf/site.conf": before });
        chmodSync(join(cwd, "conf"), 0o555);
        try {
          const result = await cli([...command, "conf/site.conf"], { cwd });
          expect(result.code).toBe(2);
          expect(result.stderr).toMatch(
            /^httpd-config-tools: conf\/site\.conf: The (formatted text|fixes) could not be written: The folder of the file may not be written to\. The new text is put in a new file there first, so that the file is never half written\.\n$/,
          );
          expect(readFileSync(join(cwd, "conf/site.conf"), "utf8")).toBe(
            before,
          );
        } finally {
          chmodSync(join(cwd, "conf"), 0o755);
        }
      },
    );
  });
});

describe("help", () => {
  it.each([["--help"], ["-h"]])(
    "shows its own help for help %s",
    async (flag) => {
      expect(await cli(["help", flag])).toEqual({
        code: 0,
        stdout: HELP_TEXTS["help"],
        stderr: "",
      });
    },
  );
});

describe("lint: colour on a terminal that cannot show it", () => {
  it("is not used when TERM is dumb", async () => {
    const cwd = workspace({ "site.conf": FOO_AND_BAZ });
    const { stdout } = await cli(["lint", "site.conf"], {
      cwd,
      isTTY: true,
      env: { TERM: "dumb" },
    });
    expect(stdout).toBe(FOO_AND_BAZ_REPORT);
  });
});

describe("the entry file", () => {
  it("starts with the line that makes it a program", () => {
    const main = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
    expect(main.startsWith("#!/usr/bin/env node\n")).toBe(true);
  });
});

describe("lint: the rules that run are the rules that are listed", () => {
  const onlyBaz: Rule[] = testRules.filter(
    (rule) => rule.meta.id === "odd-baz",
  );

  it("runs the given list and nothing else", async () => {
    const cwd = workspace({ "site.conf": FOO_AND_BAZ });
    const result = await cli(["lint", "-f", "json", "site.conf"], {
      cwd,
      deps: { rules: onlyBaz },
    });
    const { findings } = JSON.parse(result.stdout) as {
      findings: { rule: string }[];
    };
    expect(findings.map((finding) => finding.rule)).toEqual(["odd-baz"]);
    expect(result.code).toBe(0);
  });

  it("hands the list to lint as ruleList, for a file and for standard input", async () => {
    const seen: unknown[] = [];
    const spy = {
      rules: onlyBaz,
      lint: (text: string, options: Parameters<typeof lint>[1]) => {
        seen.push(options?.ruleList);
        return lint(text, options);
      },
    };
    const cwd = workspace({ "site.conf": FOO_AND_BAZ });
    await cli(["lint", "site.conf"], { cwd, deps: spy });
    await cli(["lint", "--fix", "site.conf"], { cwd, deps: spy });
    await cli(["lint", "-"], { stdin: [FOO_AND_BAZ], deps: spy });
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.every((list) => list === onlyBaz)).toBe(true);
  });

  it("refuses --rule for a rule that is not in the list, though the tool has it", async () => {
    const cwd = workspace({ "site.conf": FOO_AND_BAZ });
    const result = await cli(["lint", "--rule", "no-foo=off", "site.conf"], {
      cwd,
      deps: { rules: onlyBaz },
    });
    expect(result).toEqual({
      code: 2,
      stdout: "",
      stderr: usage(
        'Unknown rule "no-foo". Run "httpd-config-tools rules" to see every rule.',
      ),
    });
  });
});

describe("lint --fix: which fixes", () => {
  it("leaves a fix alone that its rule did not mark as safe", async () => {
    const cwd = workspace({ "site.conf": "Careful x\nFoo y\n" });
    expect(await cli(["lint", "--fix", "site.conf"], { cwd })).toEqual({
      code: 0,
      stdout: [
        "site.conf",
        "  1:1  warning  Careful may be meant as Bold.  fix-by-hand",
        "",
        "1 warning in 1 of 1 file.",
        "",
      ].join("\n"),
      stderr: "httpd-config-tools: Fixed 1 finding in site.conf.\n",
    });
    expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe(
      "Careful x\nBar y\n",
    );
  });

  it("does not write a file whose only fixes are for a person", async () => {
    const cwd = workspace({ "site.conf": "Careful x\n" });
    const path = join(cwd, "site.conf");
    const long = new Date("2001-02-03T04:05:06Z");
    utimesSync(path, long, long);
    const result = await cli(["lint", "--fix", "site.conf"], { cwd });
    expect(result.stderr).toBe("");
    expect(statSync(path).mtime).toEqual(long);
  });

  it("applies the one safe fix of a finding that has other fixes for a person", async () => {
    const cwd = workspace({ "site.conf": "Mixed x\n" });
    const result = await cli(["lint", "--fix", "site.conf"], { cwd });
    expect(result.stdout).toBe("No problems in 1 file.\n");
    expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe("Plain x\n");
  });

  it("counts only safe fixes in the hint of the report", async () => {
    const cwd = workspace({
      "site.conf": "Careful x\nFoo y\nMixed z\nChoice w\n",
    });
    const { stdout } = await cli(["lint", "site.conf"], { cwd });
    expect(stdout).toContain(
      "\n1 error and 3 warnings in 1 of 1 file. 2 can be repaired with --fix.\n",
    );
  });

  it("says in the json report which fix is safe", async () => {
    const cwd = workspace({ "site.conf": "Careful x\nMixed z\n" });
    const { stdout } = await cli(["lint", "-f", "json", "site.conf"], { cwd });
    const { findings } = JSON.parse(stdout) as {
      findings: { fixes: { title: string; applicability: string }[] }[];
    };
    expect(
      findings.map(({ fixes }) =>
        fixes.map((fix) => `${fix.title}: ${fix.applicability}`),
      ),
    ).toEqual([
      ["Write Bold: manual"],
      ["Remove this line: manual", "Write Plain: safe"],
    ]);
  });
});

describe("lint --fix-dry-run", () => {
  const TEXT = "Foo one\nBaz two\nFoo three\n";
  const DIFF = [
    "--- a/site.conf",
    "+++ b/site.conf",
    "@@ -1,3 +1,3 @@",
    "-Foo one",
    "+Bar one",
    " Baz two",
    "-Foo three",
    "+Bar three",
    "",
  ].join("\n");

  it("prints what --fix would change as a diff, and writes nothing", async () => {
    const cwd = workspace({ "site.conf": TEXT });
    const path = join(cwd, "site.conf");
    const long = new Date("2001-02-03T04:05:06Z");
    utimesSync(path, long, long);
    expect(await cli(["lint", "--fix-dry-run", "site.conf"], { cwd })).toEqual({
      // The file is as it was, so its error still counts.
      code: 1,
      stdout: DIFF,
      stderr: "httpd-config-tools: Would fix 2 findings in site.conf.\n",
    });
    expect(readFileSync(path, "utf8")).toBe(TEXT);
    expect(statSync(path).mtime).toEqual(long);
    expect(readdirSync(cwd)).toEqual(["site.conf"]);
  });

  it("prints the text that --fix writes", async () => {
    const cwd = workspace({ "a/site.conf": TEXT, "b/site.conf": TEXT });
    const dry = await cli(["lint", "--fix-dry-run", "a/site.conf"], { cwd });
    await cli(["lint", "--fix", "b/site.conf"], { cwd });
    const written = readFileSync(join(cwd, "b/site.conf"), "utf8").split("\n");
    // Every line of the new text is in the diff, as kept or as added.
    const after = dry.stdout
      .split("\n")
      .slice(3)
      .filter((line) => line.startsWith("+") || line.startsWith(" "))
      .map((line) => line.slice(1));
    expect(after).toEqual(written.slice(0, -1));
  });

  it("gives the exit code of a run without the option", async () => {
    const cwd = workspace({
      "error.conf": "Foo\n",
      "warning.conf": "Twin a\nTwin b\n",
      "clean.conf": "Listen 80\n",
    });
    const codes = async (...args: string[]) => [
      (await cli(["lint", ...args], { cwd })).code,
      (await cli(["lint", "--fix-dry-run", ...args], { cwd })).code,
    ];
    expect(await codes("error.conf")).toEqual([1, 1]);
    expect(await codes("warning.conf")).toEqual([0, 0]);
    expect(await codes("--max-warnings", "0", "warning.conf")).toEqual([1, 1]);
    expect(await codes("clean.conf")).toEqual([0, 0]);
    expect(await codes("missing.conf", "clean.conf")).toEqual([2, 2]);
  });

  it("prints no diff and says so when nothing can be fixed safely", async () => {
    const cwd = workspace({ "site.conf": "Careful x\nBaz two\n" });
    expect(await cli(["lint", "--fix-dry-run", "site.conf"], { cwd })).toEqual({
      code: 0,
      stdout: "",
      stderr:
        "httpd-config-tools: No finding has a fix that is safe to apply. Nothing would change.\n",
    });
  });

  it("prints one diff for each file that would change, in the order of the files", async () => {
    const cwd = workspace({
      "conf/httpd.conf": "Foo\n",
      "conf/apache2.conf": "Listen 80\n",
      "conf/apache.conf": "Mixed\n",
    });
    const result = await cli(["lint", "--fix-dry-run", "conf"], { cwd });
    expect(result.stdout).toBe(
      [
        "--- a/conf/apache.conf",
        "+++ b/conf/apache.conf",
        "@@ -1 +1 @@",
        "-Mixed",
        "+Plain",
        "--- a/conf/httpd.conf",
        "+++ b/conf/httpd.conf",
        "@@ -1 +1 @@",
        "-Foo",
        "+Bar",
        "",
      ].join("\n"),
    );
    expect(result.stderr).toBe(
      "httpd-config-tools: Would fix 1 finding in conf/apache.conf.\n" +
        "httpd-config-tools: Would fix 1 finding in conf/httpd.conf.\n",
    );
  });

  it("works on standard input, under the name given", async () => {
    const result = await cli(
      ["lint", "--fix-dry-run", "--stdin-filename", "www/site.conf", "-"],
      { stdin: ["Foo one\n"] },
    );
    expect(result).toEqual({
      code: 1,
      stdout: [
        "--- a/www/site.conf",
        "+++ b/www/site.conf",
        "@@ -1 +1 @@",
        "-Foo one",
        "+Bar one",
        "",
      ].join("\n"),
      stderr: "httpd-config-tools: Would fix 1 finding in www/site.conf.\n",
    });
  });

  it("keeps a byte-order mark and CRLF line ends visible in the diff", async () => {
    const cwd = workspace({ "bom.conf": "\uFEFFListen 80\r\nFoo\r\n" });
    const { stdout } = await cli(["lint", "--fix-dry-run", "bom.conf"], {
      cwd,
    });
    expect(stdout).toBe(
      [
        "--- a/bom.conf",
        "+++ b/bom.conf",
        "@@ -1,2 +1,2 @@",
        "-\uFEFFListen 80\r",
        "-Foo\r",
        "+Listen 80\r",
        "+Bar\r",
        "",
      ].join("\n"),
    );
  });

  it("reports a fix that does not work, as --fix does", async () => {
    const cwd = workspace({ "site.conf": "Stubborn\nFoo\n" });
    const result = await cli(["lint", "--fix-dry-run", "site.conf"], { cwd });
    expect(result.stderr).toBe(
      'httpd-config-tools: Bug in httpd-config-tools: the fix of the rule "stubborn-fix" was not used on site.conf, because the finding is still there after it. Please report this.\n' +
        "httpd-config-tools: Would fix 1 finding in site.conf.\n",
    );
    expect(result.stdout).toContain("-Foo\n+Bar\n");
    expect(result.stdout).not.toContain("# tried");
  });

  it("fails with 2 when a rule crashes on the file as it is", async () => {
    const cwd = workspace({ "site.conf": "Boom\nFoo\n" });
    const result = await cli(["lint", "--fix-dry-run", "site.conf"], { cwd });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('the rule "crash-on-boom" crashed');
  });

  it("cannot be given with --fix or with a report format", async () => {
    expect(await cli(["lint", "--fix", "--fix-dry-run", "site.conf"])).toEqual({
      code: 2,
      stdout: "",
      stderr: usage(
        '"--fix" writes the files and "--fix-dry-run" writes nothing. Give one of them.',
      ),
    });
    expect(
      await cli(["lint", "--fix-dry-run", "-f", "json", "site.conf"]),
    ).toEqual({
      code: 2,
      stdout: "",
      stderr: usage(
        '"--fix-dry-run" prints a diff in place of the report, so "--format" has nothing to write. Leave one of them out.',
      ),
    });
  });

  it("prints nothing on standard output when the settings file is broken", async () => {
    const cwd = workspace({
      "httpd-config-tools.json": "{",
      "site.conf": "Foo\n",
    });
    const result = await cli(["lint", "--fix-dry-run", "site.conf"], { cwd });
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
  });
});

describe("lint: the server version", () => {
  it("is passed on from --server-version", async () => {
    expect(await seenOptions(["--server-version", "2.4.41"])).toMatchObject({
      serverVersion: "2.4.41",
    });
    expect(await seenOptions(["--server-version=2.4"])).toMatchObject({
      serverVersion: "2.4",
    });
  });

  it("is not set by default, so the rules use the release of the catalog", async () => {
    expect(await seenOptions([])).not.toHaveProperty("serverVersion");
  });

  it("is read from the settings file, and the option wins over it", async () => {
    const files = {
      "httpd-config-tools.json": '{ "serverVersion": "2.4.37" }',
    };
    expect(await seenOptions([], files)).toMatchObject({
      serverVersion: "2.4.37",
    });
    expect(
      await seenOptions(["--server-version", "2.4.58"], files),
    ).toMatchObject({ serverVersion: "2.4.58" });
  });

  it.each(["2", "2.4.x", "v2.4.58", "2.4.58-dev", "2.4.58.1", "latest", "2,4"])(
    "refuses %s",
    async (word) => {
      expect(
        await cli(["lint", `--server-version=${word}`, "site.conf"]),
      ).toEqual({
        code: 2,
        stdout: "",
        stderr: usage(
          `"--server-version" must be a release number such as "2.4.58" or "2.4", not "${word}".`,
        ),
      });
    },
  );

  it("stops the run for a version in the settings file that is not one", async () => {
    const cwd = workspace({
      "httpd-config-tools.json": '{ "serverVersion": 2.4 }',
      "site.conf": "Echo\n",
    });
    const result = await cli(["lint", "site.conf"], { cwd });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      'httpd-config-tools.json: "serverVersion" must be a release number such as "2.4.58" or "2.4", in quotes.\n',
    );
  });
});

describe("the settings file: where the search ends", () => {
  // A stray settings file above a repository, in a home folder for one,
  // must not change how the project is checked.
  const files = {
    "home/httpd-config-tools.json": '{ "rules": { "no-foo": "off" } }',
    "home/project/.git/HEAD": "ref: refs/heads/main\n",
    "home/project/conf/site.conf": FOO_AND_BAZ,
    "home/plain/conf/site.conf": FOO_AND_BAZ,
  };

  it("ends at the top folder of a repository", async () => {
    const cwd = workspace(files);
    expect(
      await findingsOf(["conf/site.conf"], join(cwd, "home/project")),
    ).toEqual([
      "conf/site.conf no-foo error",
      "conf/site.conf odd-baz warning",
    ]);
  });

  it("goes on above a folder that is not a repository", async () => {
    const cwd = workspace(files);
    expect(
      await findingsOf(["conf/site.conf"], join(cwd, "home/plain")),
    ).toEqual(["conf/site.conf odd-baz warning"]);
  });

  it("takes the settings file of the repository's top folder itself", async () => {
    const cwd = workspace({
      ...files,
      "home/project/httpd-config-tools.json":
        '{ "rules": { "odd-baz": "off" } }',
    });
    expect(
      await findingsOf(["conf/site.conf"], join(cwd, "home/project")),
    ).toEqual(["conf/site.conf no-foo error"]);
  });

  it("ends at a .git file too, as a worktree and a submodule have one", async () => {
    const cwd = workspace({
      "home/httpd-config-tools.json": '{ "rules": { "no-foo": "off" } }',
      "home/module/.git": "gitdir: ../.git/modules/module\n",
      "home/module/site.conf": FOO_AND_BAZ,
    });
    expect(await findingsOf(["site.conf"], join(cwd, "home/module"))).toEqual([
      "site.conf no-foo error",
      "site.conf odd-baz warning",
    ]);
  });

  it("does not stop --config from naming a file above the repository", async () => {
    const cwd = workspace(files);
    expect(
      await findingsOf(
        ["--config", "../httpd-config-tools.json", "conf/site.conf"],
        join(cwd, "home/project"),
      ),
    ).toEqual(["conf/site.conf odd-baz warning"]);
  });

  it("holds for format as well", async () => {
    const cwd = workspace({
      "home/httpd-config-tools.json": '{ "indent": "tab" }',
      "home/project/.git/HEAD": "",
      "home/project/site.conf":
        "<VirtualHost *:80>\nServerName a\n</VirtualHost>\n",
    });
    const { stdout } = await cli(["format", "site.conf"], {
      cwd: join(cwd, "home/project"),
    });
    expect(stdout).toBe(
      "<VirtualHost *:80>\n    ServerName a\n</VirtualHost>\n",
    );
  });
});

describe("--debug: which settings file was used", () => {
  const files = {
    "conf/httpd-config-tools.json": '{ "rules": { "odd-baz": "off" } }',
    "conf/site.conf": FOO_AND_BAZ,
    "conf/extra/site.conf": FOO_AND_BAZ,
    ".git/HEAD": "",
    "other/site.conf": FOO_AND_BAZ,
    "top.conf": FOO_AND_BAZ,
    "named.json": "{}",
  };

  it("says for the files of each folder which settings file they get", async () => {
    const cwd = workspace(files);
    const result = await cli(
      [
        "lint",
        "--debug",
        "conf/site.conf",
        "conf/extra/site.conf",
        "other/site.conf",
        "top.conf",
      ],
      { cwd },
    );
    expect(result.stderr).toBe(
      [
        "httpd-config-tools: Settings for the files in conf: conf/httpd-config-tools.json.",
        "httpd-config-tools: Settings for the files in conf/extra: conf/httpd-config-tools.json.",
        "httpd-config-tools: Settings for the files in other: none. No httpd-config-tools.json up to the working folder, which holds a .git entry: the top of a repository.",
        "httpd-config-tools: Settings for the files in the working folder: none. No httpd-config-tools.json up to the working folder, which holds a .git entry: the top of a repository.",
        "",
      ].join("\n"),
    );
    expect(result.code).toBe(1);
  });

  it("changes nothing on standard output and nothing in the exit code", async () => {
    const cwd = workspace(files);
    const paths = ["conf/site.conf", "other/site.conf"];
    const plain = await cli(["lint", ...paths], { cwd });
    const debug = await cli(["lint", "--debug", ...paths], { cwd });
    expect(plain.stderr).toBe("");
    expect(debug.stdout).toBe(plain.stdout);
    expect(debug.code).toBe(plain.code);
  });

  it("says that --config or --no-config decided", async () => {
    const cwd = workspace(files);
    expect(
      (await cli(["lint", "--debug", "-c", "named.json", "top.conf"], { cwd }))
        .stderr,
    ).toBe(
      'httpd-config-tools: Settings: named.json for every file. "--config" was given.\n',
    );
    expect(
      (await cli(["lint", "--debug", "--no-config", "top.conf"], { cwd }))
        .stderr,
    ).toBe('httpd-config-tools: Settings: none. "--no-config" was given.\n');
  });

  it("says how far the search went when it reached the root of the disk", async () => {
    // The temporary folder is in no repository, so the search goes all the
    // way up. A settings file above it would be a stray one of this machine.
    const cwd = workspace({ "site.conf": "Listen 80\n" });
    const { stderr } = await cli(["lint", "--debug", "site.conf"], { cwd });
    expect(stderr).toMatch(
      /^httpd-config-tools: Settings for the files in the working folder: (none\. No httpd-config-tools\.json up to .+, the root of the disk|.+httpd-config-tools\.json)\.\n$/,
    );
  });

  it("names the folder where the search ended when it is not the working folder", async () => {
    const cwd = workspace(files);
    const result = await cli(["lint", "--debug", "site.conf"], {
      cwd: join(cwd, "other"),
    });
    expect(result.stderr).toBe(
      `httpd-config-tools: Settings for the files in the working folder: none. No httpd-config-tools.json up to ${cwd}, which holds a .git entry: the top of a repository.\n`,
    );
  });

  it("names standard input", async () => {
    const cwd = workspace(files);
    const result = await cli(
      ["lint", "--debug", "--stdin-filename", "conf/new.conf", "-"],
      { cwd, stdin: ["Listen 80\n"] },
    );
    expect(result.stderr).toBe(
      "httpd-config-tools: Settings for standard input: conf/httpd-config-tools.json.\n",
    );
  });

  it("works for format", async () => {
    const cwd = workspace(files);
    const result = await cli(
      [
        "format",
        "--check",
        "--debug",
        "conf/site.conf",
        "conf/extra/site.conf",
      ],
      { cwd },
    );
    expect(result.stderr).toBe(
      [
        "httpd-config-tools: Settings for the files in conf: conf/httpd-config-tools.json.",
        "httpd-config-tools: Settings for the files in conf/extra: conf/httpd-config-tools.json.",
        "",
      ].join("\n"),
    );
  });
});

describe("a settings file with a problem", () => {
  it("is named with the file that brought it in, also when it lies above the working folder", async () => {
    const cwd = workspace({
      "httpd-config-tools.json": '{ "rule": {} }',
      "project/conf/a.conf": "Listen 80\n",
      "project/conf/b.conf": "Listen 80\n",
      "project/conf/sub/c.conf": "Listen 80\n",
    });
    const result = await cli(
      ["lint", "conf/a.conf", "conf/b.conf", "conf/sub/c.conf"],
      { cwd: join(cwd, "project") },
    );
    const stray = `${cwd}/httpd-config-tools.json`;
    expect(result).toEqual({
      code: 2,
      stdout: "",
      stderr:
        `httpd-config-tools: ${stray}: Unknown setting "rule".\n` +
        `httpd-config-tools: ${stray} is the nearest settings file for conf/a.conf and 2 more files. "--no-config" reads none.\n` +
        "httpd-config-tools: The settings file must be right before anything is checked.\n",
    });
  });

  it("gets no such line when --config named it", async () => {
    const cwd = workspace({ "my.json": "[]", "site.conf": "Listen 80\n" });
    const result = await cli(["lint", "-c", "my.json", "site.conf"], { cwd });
    expect(result.stderr).toBe(
      "httpd-config-tools: my.json: The settings must be a JSON object.\n" +
        "httpd-config-tools: The settings file must be right before anything is checked.\n",
    );
  });
});

const fileCrash = (done: string) =>
  `Bug in httpd-config-tools: this file could not be ${done} (too deep). The other files were still worked on. Please report this.`;

describe("a file the tool fails on", () => {
  const files = {
    "a.conf": "Foo one\n",
    "bad.conf": "  Kaput\n",
    "z.conf": "  Foo two\n",
  };
  const deps: CliCall["deps"] = {
    lint: (text, options) => {
      if (text.includes("Kaput")) throw new RangeError("too deep");
      return lint(text, options);
    },
    format: (text, options) => {
      if (text.includes("Kaput")) throw new RangeError("too deep");
      return formatText(text, options);
    },
  };
  const names = ["a.conf", "bad.conf", "z.conf"];

  it("is listed as unreadable, and json holds the findings of the others", async () => {
    const result = await cli(["lint", "--format", "json", ...names], {
      cwd: workspace(files),
      deps,
    });
    expect(result.code).toBe(2);
    const report = JSON.parse(result.stdout) as {
      findings: { file: string }[];
      unreadable: unknown[];
    };
    expect(report.findings.map((finding) => finding.file)).toEqual([
      "a.conf",
      "z.conf",
    ]);
    expect(report.unreadable).toEqual([
      { file: "bad.conf", message: fileCrash("checked") },
    ]);
    expect(result.stderr).toBe(
      `httpd-config-tools: bad.conf: ${fileCrash("checked")}\n`,
    );
  });

  it("does not keep format --write from the others", async () => {
    const cwd = workspace(files);
    const result = await cli(["format", "--write", ...names], { cwd, deps });
    expect(result).toEqual({
      code: 2,
      stdout: "z.conf\n",
      stderr: `httpd-config-tools: bad.conf: ${fileCrash("formatted")}\n`,
    });
    expect(readFileSync(join(cwd, "z.conf"), "utf8")).toBe("Foo two\n");
    expect(readFileSync(join(cwd, "bad.conf"), "utf8")).toBe("  Kaput\n");
  });

  it("says where in the program it failed with --debug", async () => {
    const result = await cli(["lint", "--no-config", "--debug", "bad.conf"], {
      cwd: workspace(files),
      deps,
    });
    expect(result.stderr).toMatch(/RangeError: too deep\n.* at /);
  });
});

/** A repository with a link to a file outside it. */
const withLink = (text: string) => {
  const root = workspace({
    "outside/notes.txt": text,
    "apache2/sites-enabled/own.conf": text,
  });
  symlinkSync(
    "../../outside/notes.txt",
    join(root, "apache2", "sites-enabled", "site.conf"),
  );
  const outside = join(root, "outside", "notes.txt");
  return {
    cwd: join(root, "apache2"),
    outside,
    refusal: `sites-enabled/site.conf: Not changed. This is a link to ${outside}, a file outside the working folder, the folder that was searched. To change that file, give it by name.\n`,
    own: join(root, "apache2", "sites-enabled", "own.conf"),
  };
};

describe("a link that leads out of the searched folder", () => {
  it("is not written through by format --write", async () => {
    const { cwd, outside, own, refusal } = withLink("  Foo one\n");
    const result = await cli(["format", "--write", "."], { cwd });
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("sites-enabled/own.conf\n");
    expect(result.stderr).toBe(`httpd-config-tools: ${refusal}`);
    expect(readFileSync(outside, "utf8")).toBe("  Foo one\n");
    expect(readFileSync(own, "utf8")).toBe("Foo one\n");
  });

  it("is not written through by lint --fix, and is still reported", async () => {
    const { cwd, outside, own, refusal } = withLink("Foo one\n");
    const result = await cli(["lint", "--fix", "."], { cwd });
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("sites-enabled/site.conf\n  1:1  error");
    expect(result.stderr).toContain(refusal);
    expect(readFileSync(outside, "utf8")).toBe("Foo one\n");
    expect(readFileSync(own, "utf8")).toBe("Bar one\n");
  });

  it("is written when the link is given by name", async () => {
    const { cwd, outside } = withLink("  Foo one\n");
    const result = await cli(["format", "--write", "sites-enabled/site.conf"], {
      cwd,
    });
    expect(result.code).toBe(0);
    expect(readFileSync(outside, "utf8")).toBe("Foo one\n");
  });

  it("is no problem when there is nothing to write", async () => {
    const { cwd } = withLink("Listen 80\n");
    for (const args of [
      ["format", "--write", "."],
      ["lint", "--fix", "."],
    ]) {
      const result = await cli(args, { cwd });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
    }
  });
});

describe("a file that is changed while the tool works on it", () => {
  it.each([
    ["format", "--write", "The formatted text"],
    ["lint", "--fix", "The fixes"],
  ])("%s %s leaves it as it is now", async (command, option, what) => {
    const cwd = workspace({ "site.conf": "  Foo one\n" });
    const path = join(cwd, "site.conf");
    let changed = false;
    const changeOnce = () => {
      if (!changed) appendFileSync(path, "Listen 8081\n");
      changed = true;
    };
    const result = await cli([command, option, "site.conf"], {
      cwd,
      deps: {
        lint: (text, options) => {
          changeOnce();
          return lint(text, options);
        },
        format: (text, options) => {
          changeOnce();
          return formatText(text, options);
        },
      },
    });
    expect(result.code).toBe(2);
    expect(result.stdout).not.toContain("site.conf");
    expect(result.stderr).toMatch(
      new RegExp(
        `site\\.conf: ${what} could not be written: The file was changed by something else`,
      ),
    );
    expect(readFileSync(path, "utf8")).toBe("  Foo one\nListen 8081\n");
  });
});

describe("words of a checked file in the output", () => {
  const START = {
    start: { line: 0, character: 0, offset: 0 },
    end: { line: 0, character: 6, offset: 6 },
  };

  it("cannot start a line that a log runs as a command", async () => {
    const cwd = workspace({
      "::error file=evil.conf::pwned": "  Foo one\n",
    });
    const checked = await cli(["lint", "*"], { cwd });
    const formatted = await cli(["format", "--check", "*"], { cwd });
    for (const { stdout } of [checked, formatted]) {
      expect(stdout.split("\n")[0]).toBe("./::error file=evil.conf::pwned");
    }
  });

  it("are cut when they are very long, in every message", async () => {
    const long = "x".repeat(100_000);
    const rule: Rule = {
      meta: { id: "says-name", severity: "warning", description: "Says it." },
      check(context) {
        context.report({ at: START, message: `"${long}" is odd.` });
      },
    };
    const crash: Rule = {
      meta: { id: "breaks", severity: "warning", description: "Breaks." },
      check() {
        throw new Error(long);
      },
    };
    const cwd = workspace({ "site.conf": "Listen 80\n" });
    const result = await cli(["lint", "-f", "json", "site.conf"], {
      cwd,
      deps: { rules: [rule, crash] },
    });
    expect(result.stdout).toContain(
      `${"x".repeat(199)}... [99801 more characters]\\" is odd.`,
    );
    expect(result.stdout.length).toBeLessThan(3000);
    expect(result.stderr.length).toBeLessThan(1000);

    const refused = await cli(["format", "--check", "-"], {
      stdin: [`<${long}>\n`],
    });
    expect(refused.stderr).toContain("more characters]");
    expect(refused.stderr.length).toBeLessThan(1000);
  });
});

describe("the word info", () => {
  it("is taken by --rule for information, as the report prints it", async () => {
    const cwd = workspace({ "site.conf": "Foo one\n" });
    expect(
      await findingsOf(["--rule", "no-foo=info", "site.conf"], cwd),
    ).toEqual(["site.conf no-foo information"]);
  });
});

describe("the options for comments that switch rules off", () => {
  it("are handed to the checker, and to nobody when they are not given", async () => {
    const plain = await seenOptions([]);
    expect(plain).not.toHaveProperty("inlineConfig");
    expect(plain).not.toHaveProperty("reportUnusedDisable");
    expect(
      await seenOptions(["--no-inline-config", "--report-unused-disable"]),
    ).toMatchObject({ inlineConfig: false, reportUnusedDisable: true });
  });
});

describe("the help and the documentation on --version and format", () => {
  it("name both forms of --version", () => {
    const docs = readFileSync(
      new URL("../../docs/cli.md", import.meta.url),
      "utf8",
    );
    expect(MAIN_HELP).toContain("-V, --version");
    expect(docs).toContain("--version");
    expect(docs).toContain("-V does the same");
  });

  it("say everything that format changes", () => {
    expect(MAIN_HELP).toContain(
      "Fix indentation, blank lines and spaces at the end of a line.",
    );
    expect(MAIN_HELP).not.toContain("Nothing else is changed");
  });
});
