/**
 * The program with the rules it ships, where `run.test.ts` gives it made-up
 * ones. Nothing is replaced here: these tests go through `lint()` and
 * `defaultRules` as a person's run does.
 *
 * The rules used are few and plain (a byte-order mark, a misspelt name, a
 * missing ">", a comment at the end of a line), so the tests are about the
 * program and not about the wording of a rule.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { defaultRules } from "../core/lint.ts";
import { cli, removeWorkspaces, workspace } from "./test-support.ts";

afterAll(removeWorkspaces);

interface Finding {
  file: string;
  rule: string;
  severity: string;
  range: { start: { line: number } };
  fixes: { title: string; applicability: string }[];
}

interface Report {
  findings: Finding[];
  crashed: unknown[];
  summary: { files: number };
}

async function reportOf(
  args: readonly string[],
  cwd: string,
): Promise<Report & { code: number; stderr: string }> {
  const result = await cli(["lint", "-f", "json", ...args], { cwd });
  return {
    ...(JSON.parse(result.stdout) as Report),
    code: result.code,
    stderr: result.stderr,
  };
}

/** "line rule" for every finding. */
const places = (report: Report): string[] =>
  report.findings.map(
    (finding) => `${finding.range.start.line} ${finding.rule}`,
  );

const BROKEN = [
  "\uFEFFServerName example.com",
  "ServerAlias www.example.com # the alias",
  "ServrName example.org",
  "<VirtualHost *:80",
  "    ServerName www.example.com",
  "</VirtualHost>",
  "",
].join("\n");

const REPAIRED = [
  "ServerName example.com",
  "ServerAlias www.example.com # the alias",
  "ServerName example.org",
  "<VirtualHost *:80>",
  "    ServerName www.example.com",
  "</VirtualHost>",
  "",
].join("\n");

describe("the rules that run and the rules that are listed", () => {
  it("are the same list: the gate, then every rule", async () => {
    const { stdout } = await cli(["rules", "-f", "json"]);
    const listed = (JSON.parse(stdout) as { rules: { id: string }[] }).rules;
    expect(listed.map((rule) => rule.id)).toEqual(
      defaultRules.map((rule) => rule.meta.id).toSorted(),
    );
    expect(new Set(listed.map((rule) => rule.id)).size).toBe(listed.length);
  });

  it("lists every rule that reports something", async () => {
    const cwd = workspace({ "site.conf": BROKEN });
    const report = await reportOf(["site.conf"], cwd);
    const { stdout } = await cli(["rules"]);
    const listed = new Set(
      stdout.split("\n").map((line) => line.split(/\s+/)[0]),
    );
    const found = [...new Set(report.findings.map((finding) => finding.rule))];
    expect(found).toEqual(
      expect.arrayContaining([
        "byte-order-mark",
        "unknown-directive",
        "missing-closing-bracket",
        "hash-not-a-comment",
      ]),
    );
    expect(found.filter((rule) => !listed.has(rule))).toEqual([]);
  });

  it("takes --rule for every listed rule, the gate among them", async () => {
    const cwd = workspace({ "site.conf": "ServerName example.com\n" });
    const args = defaultRules.flatMap((rule) => [
      "--rule",
      `${rule.meta.id}=off`,
    ]);
    const report = await reportOf([...args, "site.conf"], cwd);
    expect(report.stderr).toBe("");
    expect(report.findings).toEqual([]);
    expect(report.code).toBe(0);
  });
});

describe("--fix and --fix-dry-run with the real rules", () => {
  it("say which fixes are safe", async () => {
    const cwd = workspace({ "site.conf": BROKEN });
    const report = await reportOf(["site.conf"], cwd);
    const fixes = Object.fromEntries(
      report.findings
        .filter((finding) => finding.fixes.length > 0)
        .map((finding) => [
          finding.rule,
          finding.fixes.map((fix) => fix.applicability),
        ]),
    );
    expect(fixes).toMatchObject({
      "byte-order-mark": ["safe"],
      "unknown-directive": ["safe"],
      "missing-closing-bracket": ["safe"],
      "hash-not-a-comment": ["manual"],
    });
  });

  it("--fix repairs the safe ones and leaves the one that needs a person", async () => {
    const cwd = workspace({ "site.conf": BROKEN });
    const result = await cli(["lint", "--fix", "site.conf"], { cwd });
    expect(result.stderr).toBe(
      "httpd-config-tools: Fixed 3 findings in site.conf.\n",
    );
    expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe(REPAIRED);
    const left = await reportOf(["site.conf"], cwd);
    expect(places(left)).toContain("2 hash-not-a-comment");
    expect(
      left.findings.flatMap((finding) =>
        finding.fixes.filter((fix) => fix.applicability === "safe"),
      ),
    ).toEqual([]);
  });

  it("--fix-dry-run shows the same repair and writes nothing", async () => {
    const cwd = workspace({ "site.conf": BROKEN });
    const result = await cli(["lint", "--fix-dry-run", "site.conf"], { cwd });
    expect(result.stdout).toBe(
      [
        "--- a/site.conf",
        "+++ b/site.conf",
        "@@ -1,6 +1,6 @@",
        "-\uFEFFServerName example.com",
        "+ServerName example.com",
        " ServerAlias www.example.com # the alias",
        "-ServrName example.org",
        "-<VirtualHost *:80",
        "+ServerName example.org",
        "+<VirtualHost *:80>",
        "     ServerName www.example.com",
        " </VirtualHost>",
        "",
      ].join("\n"),
    );
    expect(result.stderr).toBe(
      "httpd-config-tools: Would fix 3 findings in site.conf.\n",
    );
    // Two of the findings are errors, and the file still has them.
    expect(result.code).toBe(1);
    expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe(BROKEN);
  });

  const hasPatch = spawnSync("patch", ["--version"]).status === 0;

  it.skipIf(!hasPatch)(
    "prints a diff that patch turns into the file --fix writes",
    async () => {
      const cwd = workspace({
        "conf/a/site.conf": BROKEN,
        "conf/b/site.conf": BROKEN,
      });
      const { stdout } = await cli(
        ["lint", "--fix-dry-run", "conf/a/site.conf"],
        { cwd },
      );
      const patched = spawnSync("patch", ["-p1", "--silent"], {
        cwd,
        input: stdout,
      });
      expect(patched.status).toBe(0);
      await cli(["lint", "--fix", "conf/b/site.conf"], { cwd });
      expect(readFileSync(join(cwd, "conf/a/site.conf"))).toEqual(
        readFileSync(join(cwd, "conf/b/site.conf")),
      );
    },
  );
});

describe("--server-version with the real rules", () => {
  // <IfVersion> is decided by the release the files are for. A misspelt
  // name inside is found only where the server reads the body.
  const files = {
    "site.conf":
      "<IfVersion >= 2.4.10>\n    ServrName example.com\n</IfVersion>\n",
  };

  it("decides what an <IfVersion> section holds", async () => {
    const cwd = workspace(files);
    const old = await reportOf(["--server-version", "2.4.9", "site.conf"], cwd);
    const recent = await reportOf(
      ["--server-version", "2.4.58", "site.conf"],
      cwd,
    );
    expect(places(old)).not.toContain("2 unknown-directive");
    expect(places(recent)).toContain("2 unknown-directive");
  });

  it("is read from the settings file too", async () => {
    const cwd = workspace({
      ...files,
      "httpd-config-tools.json": '{ "serverVersion": "2.4.9" }',
    });
    expect(places(await reportOf(["site.conf"], cwd))).not.toContain(
      "2 unknown-directive",
    );
    expect(
      places(await reportOf(["--server-version", "2.4.58", "site.conf"], cwd)),
    ).toContain("2 unknown-directive");
  });
});

/** A folder with the text as site.conf. */
const siteWith = (text: string) => workspace({ "site.conf": text });

describe("comments that switch rules off", () => {
  it("disable-next-line holds for one line", async () => {
    const cwd = siteWith(
      [
        "# httpd-lint: disable-next-line unknown-directive",
        "ServrName example.com",
        "ServrName example.org",
        "",
      ].join("\n"),
    );
    expect(places(await reportOf(["site.conf"], cwd))).toEqual([
      "3 unknown-directive",
    ]);
  });

  it("disable holds until enable, or to the end of the file", async () => {
    const cwd = siteWith(
      [
        "ServrName example.com",
        "# httpd-lint: disable unknown-directive",
        "ServrName example.org",
        "# httpd-lint: enable unknown-directive",
        "ServrName example.net",
        "# httpd-lint: disable unknown-directive",
        "ServrName example.edu",
        "",
      ].join("\n"),
    );
    expect(places(await reportOf(["site.conf"], cwd))).toEqual([
      "1 unknown-directive",
      "5 unknown-directive",
    ]);
  });

  it("without an id, every rule is meant, and other ids leave a rule on", async () => {
    const text =
      "ServrName example.com\nServerAlias www.example.com # the alias\n";
    const both = await reportOf(["site.conf"], siteWith(text));
    expect(places(both)).toEqual([
      "1 unknown-directive",
      "2 hash-not-a-comment",
    ]);
    const none = await reportOf(
      ["site.conf"],
      siteWith(`# httpd-lint: disable\n${text}`),
    );
    expect(places(none)).toEqual([]);
    const one = await reportOf(
      ["site.conf"],
      siteWith(`# httpd-lint: disable hash-not-a-comment\n${text}`),
    );
    expect(places(one)).toEqual(["2 unknown-directive"]);
    const two = await reportOf(
      ["site.conf"],
      siteWith(
        `# httpd-lint: disable hash-not-a-comment, unknown-directive\n${text}`,
      ),
    );
    expect(places(two)).toEqual([]);
  });

  // The docs say: where two comments disagree, the later one wins.
  it("enable switches on the rule it names, or every rule, whatever disable said", async () => {
    const all = siteWith(
      [
        "# httpd-lint: disable",
        "ServrName example.com",
        "# httpd-lint: enable unknown-directive",
        "ServrName example.org",
        "# httpd-lint: enable",
        "ServrName example.net",
        "",
      ].join("\n"),
    );
    expect(places(await reportOf(["site.conf"], all))).toEqual([
      "4 unknown-directive",
      "6 unknown-directive",
    ]);
    const named = siteWith(
      [
        "# httpd-lint: disable unknown-directive",
        "ServrName example.com",
        "# httpd-lint: enable",
        "ServrName example.org",
        "",
      ].join("\n"),
    );
    expect(places(await reportOf(["site.conf"], named))).toEqual([
      "4 unknown-directive",
    ]);
  });

  const HIDDEN = "# httpd-lint: disable\nServrName example.com\n";

  it("are not read with --no-inline-config, or inlineConfig in the settings file", async () => {
    expect(places(await reportOf(["site.conf"], siteWith(HIDDEN)))).toEqual([]);
    expect(
      places(
        await reportOf(["--no-inline-config", "site.conf"], siteWith(HIDDEN)),
      ),
    ).toEqual(["2 unknown-directive"]);
    const cwd = workspace({
      "site.conf": HIDDEN,
      "httpd-config-tools.json": '{"inlineConfig": false}',
    });
    expect(places(await reportOf(["site.conf"], cwd))).toEqual([
      "2 unknown-directive",
    ]);
  });

  it("the option wins over a settings file that wants the comments read", async () => {
    const cwd = workspace({
      "site.conf": HIDDEN,
      "httpd-config-tools.json": '{"inlineConfig": true}',
    });
    expect(
      places(await reportOf(["--no-inline-config", "site.conf"], cwd)),
    ).toEqual(["2 unknown-directive"]);
  });

  it("are reported when they silence nothing, with --report-unused-disable or the setting", async () => {
    const unused = "# httpd-lint: disable unknown-directive\nListen 80\n";
    expect(places(await reportOf(["site.conf"], siteWith(unused)))).toEqual([]);
    expect(
      places(
        await reportOf(
          ["--report-unused-disable", "site.conf"],
          siteWith(unused),
        ),
      ),
    ).toEqual(["1 unused-disable-comment"]);
    const cwd = workspace({
      "site.conf": unused,
      "httpd-config-tools.json": '{"reportUnusedDisable": true}',
    });
    expect(places(await reportOf(["site.conf"], cwd))).toEqual([
      "1 unused-disable-comment",
    ]);
    expect(
      places(
        await reportOf(
          ["--report-unused-disable", "site.conf"],
          siteWith(HIDDEN),
        ),
      ),
    ).toEqual([]);
  });

  it("a switched-off finding does not count for the exit code", async () => {
    const text =
      "<VirtualHost *:80\n    ServerName example.com\n</VirtualHost>\n";
    const loud = await cli(["lint", "site.conf"], { cwd: siteWith(text) });
    expect(loud.code).toBe(1);
    const quiet = await cli(["lint", "site.conf"], {
      cwd: siteWith(`# httpd-lint: disable-next-line\n${text}`),
    });
    expect(quiet.code).toBe(0);
  });

  it("a switched-off finding is not fixed by --fix", async () => {
    const text =
      "# httpd-lint: disable-next-line unknown-directive\nServrName example.com\n";
    const cwd = siteWith(text);
    const result = await cli(["lint", "--fix", "site.conf"], { cwd });
    expect(result.stderr).toBe("");
    expect(readFileSync(join(cwd, "site.conf"), "utf8")).toBe(text);
  });
});

/**
 * The texts of `test/not-apache/` are files of other kinds, each under the
 * name such a file has, plus `.txt`.
 */
describe("a file that is not Apache configuration", () => {
  const folder = fileURLToPath(
    new URL("../../test/not-apache/", import.meta.url),
  );
  const foreign: Record<string, string> = Object.fromEntries(
    readdirSync(folder)
      .filter((name) => name.endsWith(".txt"))
      .map((name) => [
        name.slice(0, -".txt".length),
        readFileSync(join(folder, name), "utf8"),
      ]),
  );
  const names = Object.keys(foreign);

  it("has samples to go by", () => {
    expect(names.length).toBeGreaterThan(20);
  });

  it("gets one line of information when it is given by name, and the run passes", async () => {
    const cwd = workspace(foreign);
    const report = await reportOf(names, cwd);
    expect(report.stderr).toBe("");
    expect(report.summary.files).toBe(names.length);
    expect(
      report.findings.map(
        (finding) => `${finding.file} ${finding.rule} ${finding.severity}`,
      ),
    ).toEqual(names.map((name) => `${name} not-apache-config information`));
    expect(report.code).toBe(0);
  });

  it("is shown as one line in the report for people", async () => {
    const cwd = workspace({ "nginx.conf": foreign["nginx.conf"]! });
    const result = await cli(["lint", "nginx.conf"], { cwd });
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe("nginx.conf");
    expect(lines[1]).toMatch(
      /^ {2}1:1 {2}info {2}This does not look like an Apache configuration file: .+ {2}not-apache-config$/,
    );
    expect(lines[3]).toBe("1 info in 1 of 1 file.");
  });

  it("has nothing that --fix would change", async () => {
    const cwd = workspace({ "nginx.conf": foreign["nginx.conf"]! });
    const result = await cli(["lint", "--fix", "nginx.conf"], { cwd });
    expect(result.stderr).toBe("");
    expect(readFileSync(join(cwd, "nginx.conf"), "utf8")).toBe(
      foreign["nginx.conf"],
    );
  });

  it("is checked like any file once the rule is off", async () => {
    const cwd = workspace({ "nginx.conf": foreign["nginx.conf"]! });
    const report = await reportOf(
      ["--rule", "not-apache-config=off", "nginx.conf"],
      cwd,
    );
    expect(report.findings.length).toBeGreaterThan(1);
    expect(places(report)).not.toContain("1 not-apache-config");
  });

  // The finding is on line 1, so a comment anywhere in the file counts.
  it("is checked like any file with a disable comment for the rule anywhere in it", async () => {
    const text = `${foreign["nginx.conf"]!}# httpd-lint: disable not-apache-config\n`;
    const cwd = workspace({ "nginx.conf": text });
    const report = await reportOf(["nginx.conf"], cwd);
    expect(report.findings.length).toBeGreaterThan(1);
    expect(places(report)).not.toContain("1 not-apache-config");
  });

  it("is not picked up by a folder search, beside Apache files that are", async () => {
    const cwd = workspace({
      ...Object.fromEntries(
        names.map((name) => [`project/${name}`, foreign[name]!]),
      ),
      ...Object.fromEntries(
        names.map((name) => [`project/conf.d/${name}`, foreign[name]!]),
      ),
      "project/httpd.conf": "ServerName example.com\n",
      "project/www/.htaccess": "Options -Indexes\n",
    });
    const result = await cli(["lint", "-f", "json", "project"], { cwd });
    const report = JSON.parse(result.stdout) as Report;
    expect(report.summary.files).toBe(2);
    expect(
      report.findings.filter((finding) => finding.rule === "not-apache-config"),
    ).toEqual([]);
  });

  it("is not picked up from sites-available when its name gives it away", async () => {
    const cwd = workspace({
      "apache2/sites-available/000-default.conf":
        "<VirtualHost *:80>\n    ServerName example.com\n</VirtualHost>\n",
      "apache2/sites-available/README": "Sites of this host\n",
      "apache2/sites-available/README.md": foreign["README.md"]!,
      "apache2/sites-available/example.com.crt":
        "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
      "apache2/sites-available/example.com.key":
        "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n",
      "apache2/sites-available/hosts.json": foreign["package.json"]!,
    });
    const result = await cli(["lint", "-f", "json", "apache2"], { cwd });
    const report = JSON.parse(result.stdout) as Report;
    expect(report.summary.files).toBe(1);
    expect(report.findings).toEqual([]);
    expect(result.stderr).toBe("");
  });

  it("says so when a folder search does bring one in under an Apache name", async () => {
    // The name is Apache's, the text is not: one line says so, and the
    // file gets no list of unknown directives.
    const cwd = workspace({ "conf/httpd.conf": foreign["nginx.conf"]! });
    const report = await reportOf(["conf"], cwd);
    expect(places(report)).toEqual(["1 not-apache-config"]);
    expect(report.code).toBe(0);
  });
});

describe("the files of the corpus", () => {
  it("go through the program without a crash of a rule", async () => {
    const cwd = fileURLToPath(new URL("../../test/corpus/", import.meta.url));
    const result = await cli(["lint", "-f", "json", "**/*.conf"], { cwd });
    const report = JSON.parse(result.stdout) as Report;
    expect(report.summary.files).toBeGreaterThan(20);
    expect(report.crashed).toEqual([]);
    expect(result.stderr).toBe("");
    expect(result.code).not.toBe(2);
  });
});

describe("format: a text that is not Apache configuration", () => {
  const compose = [
    "services:",
    "  web:",
    "    image: example/web",
    "    ports:",
    '      - "80:80"',
    "    volumes:",
    "      - data:/srv",
    "  db:",
    "    image: example/db",
    "    environment:",
    "      MODE: plain",
    "volumes:",
    "  data:",
    "",
  ].join("\n");
  const REFUSED =
    'not formatted. It does not look like an Apache configuration file, and formatting it as one would spoil its layout. If the file is for Apache, switch the rule "not-apache-config" off, in the settings file or with a comment in the file.';

  it.each([["--check"], ["--write"]])(
    "is refused with %s, and the other files are still worked on",
    async (option) => {
      const cwd = workspace({
        "compose.yml": compose,
        "site.conf": "  Listen 80\n",
      });
      const result = await cli(["format", option, "compose.yml", "site.conf"], {
        cwd,
      });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("site.conf\n");
      expect(result.stderr).toContain(`compose.yml: ${REFUSED}`);
      expect(readFileSync(join(cwd, "compose.yml"), "utf8")).toBe(compose);
    },
  );

  it("is refused on standard input, and nothing is printed", async () => {
    expect(await cli(["format", "-"], { stdin: [compose] })).toEqual({
      code: 1,
      stdout: "",
      stderr: `httpd-config-tools: <stdin>: ${REFUSED}\n`,
    });
  });

  it("is formatted when the rule is switched off, in the settings or in the file", async () => {
    const settings = workspace({
      "compose.yml": compose,
      "httpd-config-tools.json": '{"rules": {"not-apache-config": "off"}}',
    });
    const comment = workspace({
      "compose.yml": `# httpd-lint: disable not-apache-config\n${compose}`,
    });
    for (const cwd of [settings, comment]) {
      const result = await cli(["format", "--check", "compose.yml"], { cwd });
      expect(result.stdout).toBe("compose.yml\n");
      expect(result.stderr).not.toContain("not formatted.");
    }
  });
});
