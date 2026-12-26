import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { walk } from "./ast.ts";
import { defaultCatalog } from "./catalog-data.ts";
import { createCatalog } from "./catalog.ts";
import { fixApplicability, type Fix, type Range } from "./diagnostic.ts";
import {
  defaultRules,
  lint,
  lintDocument,
  looksLikeTemplate,
  resolveTemplates,
  type LintOptions,
} from "./lint.ts";
import { parse } from "./parser.ts";
import { allRules } from "./rules/index.ts";
import {
  FOREIGN_SHARE,
  MIN_STATEMENTS,
  NOT_APACHE_CONFIG,
  notApacheConfig,
} from "./rules/not-apache-config.ts";
import {
  compareVersions,
  isVersion,
  serverAtLeast,
  serverVersionOf,
  type Rule,
} from "./rules/types.ts";
import {
  UNUSED_DISABLE_COMMENT,
  unusedDisableComment,
} from "./rules/unused-disable-comment.ts";
import { cpuMs } from "./testing/cpu-time.ts";

const lines = (...text: string[]): string => text.join("\n") + "\n";

const ids = (text: string, options?: LintOptions): string[] =>
  lint(text, options).diagnostics.map((diagnostic) => diagnostic.rule);

/** The message of the first finding. */
const message = (text: string): string => lint(text).diagnostics[0]!.message;

/** `count` lines, each made from its number. */
const numbered = (count: number, line: (n: number) => string): string[] =>
  Array.from({ length: count }, (_, n) => line(n));

/** The rules that report on `total` lines of which `apacheCount` are Apache's. */
const mixed = (apacheCount: number, total: number): string[] =>
  ids(
    lines(
      ...numbered(total - apacheCount, (n) => `word${n} x`),
      ...numbered(apacheCount, (n) => `SetEnv NAME${n} x`),
    ),
  );

/** One line per name, each with a value after it. */
const withValues = (names: string[]): string =>
  lines(...names.map((name) => `${name} value`));

/** A rule that reports every directive with the given name, at any depth. */
const flag = (id: string, name: string): Rule => ({
  meta: { id, severity: "warning", description: `Finds ${name}.` },
  check({ document, report }) {
    for (const node of walk(document.nodes)) {
      if (node.type === "directive" && node.name === name) {
        report({ at: node, message: `${name} found.` });
      }
    }
  },
});

describe("looksLikeTemplate", () => {
  it.each([
    ["a block tag", "{{#each hosts}}\nServerName a\n{{/each}}\n"],
    ["an else tag", "Listen 80\n{{else}}\nListen 81\n"],
    ["a partial", "{{> common}}\n"],
    ["a raw block", "{{{{raw}}}}\n"],
    ["a plain name", "ServerName {{hostname}}\n"],
    ["a name with spaces around it", "Listen {{ port }}\n"],
    ["a name inside a word", "<VirtualHost *:{{port}}>\n</VirtualHost>\n"],
    ["a name inside quotes", 'DocumentRoot "/srv/www/{{site}}/public"\n'],
    ["three braces", "ServerAdmin {{{admin}}}\n"],
    ["a path with dots", "ServerName {{site.host}}\n"],
    ["a path to the parent", "ServerAlias {{../domain}}\n"],
    ["a data name", "Define INDEX {{@index}}\n"],
    ["the current item", "ServerAlias {{this}}\n"],
    ["the Mustache dot", "ServerAlias {{.}}\n"],
    ["a path that starts with a dot", "Listen {{ .Values.port }}\n"],
    ["a helper call", 'Header set X-Policy "{{safe policy}}"\n'],
    [
      "a helper call with a text and a number",
      'Listen {{default port 8080}}\nServerName {{lower "WWW.example.com"}}\n',
    ],
    ["a helper call with a named argument", "Listen {{pick ports index=0}}\n"],
    ["whitespace control", "ServerName {{~host~}}\n"],
    ["a filter", 'ServerAdmin {{ admin | default("root@example.com") }}\n'],
    [
      "a tag in a later line, after braces that are no tag",
      'LogFormat "{{\\"a\\":\\"%h\\"}}" j\nServerName {{hostname}}\n',
    ],
  ])("is true for %s", (_name, text) => {
    expect(looksLikeTemplate(text)).toBe(true);
  });

  // Valid configuration that holds "{{" or "}}". The first six are the
  // shapes the server was seen to accept as plain text.
  it.each([
    ["a JSON log format", 'LogFormat "{{\\"a\\":\\"%h\\"}}" json_wrapped\n'],
    [
      "nested JSON that ends in }}",
      'LogFormat "{ \\"t\\":\\"%{%Y-%m-%d}t\\", \\"o\\":{\\"h\\":\\"%h\\"}}" k\n',
    ],
    [
      "a format name inside a format",
      'Header set X-A "%{base64:%{HTTP_HOST}}e"\n',
    ],
    [
      "a count in a pattern",
      '<If "%{HTTP_HOST} =~ /a{{2}}/">\n</If>\nRedirectMatch "^/x{{1}}$" /y\nRewriteRule "^/a{{1,3}}$" /b\n',
    ],
    ["braces inside a lookup", "RewriteCond %{ENV:{{x}}} ^$\n"],
    ["a time format before }}", 'LogFormat "{\\"t\\":{\\"%{%Y}t\\"}}" t\n'],
    ["words in braces", 'Header set X-Curly "{{ this is plain text }}"\n'],
    [
      "a sentence in braces",
      'Header set X-Note "{{ not a tag, just text }}"\n',
    ],
    ["empty braces", 'Header set X-Empty "{{}}" \nHeader set X-Open "{{"\n'],
    ["a tag in a comment", "# Listen {{port}} is set by the generator\n"],
    [
      "a tag in the text Substitute looks for",
      'Substitute "s|{{YEAR}}|2026|n"\n  substitute s/{{name}}/x/\n',
    ],
    ["a dollar sign before the braces", "SetEnv NODE ${{ matrix.node }}\n"],
    ["an unfinished tag", "ServerName {{hostname\nListen 80 }}\n"],
    ["no braces at all", "ServerName www.example.com\n"],
  ])("is false for %s", (_name, text) => {
    expect(looksLikeTemplate(text)).toBe(false);
  });

  it("decides the templates setting only when it is auto or not given", () => {
    const text = "ServerName {{hostname}}\n";
    expect(resolveTemplates(text, undefined)).toBe(true);
    expect(resolveTemplates(text, "auto")).toBe(true);
    expect(resolveTemplates(text, false)).toBe(false);
    expect(resolveTemplates(text, true)).toBe(true);
  });

  it("reads no template tags in a text without braces, whatever the setting", () => {
    for (const setting of [true, false, "auto", undefined] as const) {
      expect(resolveTemplates("ServerName a\n", setting)).toBe(false);
    }
  });

  it("stays quick on a long text with many braces", () => {
    const text = 'LogFormat "{{\\"a\\":\\"%h\\"}}" j\n'.repeat(50000);
    const started = cpuMs();
    expect(looksLikeTemplate(text)).toBe(false);
    expect(cpuMs() - started).toBeLessThan(2000);
  });

  it.each(["# ", "Substitute "])(
    "looks at a line of very many tags once: %s",
    (start) => {
      const text = `${start}${"{{a}}".repeat(180_000)}\n`;
      const began = cpuMs();
      expect(looksLikeTemplate(text)).toBe(false);
      expect(looksLikeTemplate(`${text}ServerName {{a}}\n`)).toBe(true);
      expect(cpuMs() - began).toBeLessThan(1500);
    },
  );
});

describe("lint with value tags and no block tag", () => {
  it("reads the file as a template, so a tag with spaces is one argument", () => {
    const text = lines(
      "Listen {{ port }}",
      "<VirtualHost *:{{ port }}>",
      "    ServerName {{hostname}}",
      "    DocumentRoot {{ docroot }}",
      "</VirtualHost>",
    );
    const auto = lint(text);
    expect(auto.document.templates).toBe(true);
    expect(auto.diagnostics).toEqual([]);
    // Read as plain text, the same tag is three words and Listen takes two.
    const plain = lint(text, { templates: false });
    expect(plain.document.templates).toBe(false);
    expect(plain.diagnostics.map((d) => d.rule)).toContain(
      "wrong-argument-count",
    );
  });

  it("reads a JSON log format as plain text", () => {
    const { document, diagnostics } = lint(
      'LogFormat "{{\\"a\\":\\"%h\\"}}" json_wrapped\n',
    );
    expect(document.templates).toBe(false);
    expect(diagnostics).toEqual([]);
  });
});

describe("options.ruleList", () => {
  const text = lines("Listen 80", "Bogus 1", "ServerName www.example.com");

  it("runs the given rules in place of the built-in ones", () => {
    expect(ids(text)).toContain("unknown-directive");
    expect(ids(text, { ruleList: [flag("find-listen", "Listen")] })).toEqual([
      "find-listen",
    ]);
    expect(ids(text, { ruleList: [] })).toEqual([]);
  });

  it("applies the settings and the comments to those rules too", () => {
    const ruleList = [
      flag("find-listen", "Listen"),
      flag("find-bogus", "Bogus"),
    ];
    expect(ids(text, { ruleList })).toEqual(["find-listen", "find-bogus"]);
    expect(ids(text, { ruleList, rules: { "find-listen": "off" } })).toEqual([
      "find-bogus",
    ]);
    const { diagnostics } = lint(text, {
      ruleList,
      rules: { "find-bogus": "error" },
    });
    expect(diagnostics.map((d) => d.severity)).toEqual(["warning", "error"]);
    expect(
      ids("# httpd-lint: disable-next-line find-listen\n" + text, {
        ruleList,
      }),
    ).toEqual(["find-bogus"]);
  });

  it("gives a finding the link to the rule's page unless the rule has its own", () => {
    const own: Rule = {
      ...flag("with-link", "Listen"),
      meta: {
        id: "with-link",
        severity: "hint",
        description: "Has a page.",
        url: "https://example.com/rule",
      },
    };
    const { diagnostics } = lint(text, {
      ruleList: [own, flag("find-bogus", "Bogus")],
    });
    expect(diagnostics.map((d) => d.url)).toEqual([
      "https://example.com/rule",
      expect.stringMatching(/#find-bogus$/),
    ]);
  });

  it("keeps the other rules running when one throws", () => {
    const broken: Rule = {
      meta: { id: "broken", severity: "error", description: "Throws." },
      check() {
        throw new Error("boom");
      },
    };
    const result = lint(text, {
      ruleList: [broken, flag("find-listen", "Listen")],
    });
    expect(result.diagnostics.map((d) => d.rule)).toEqual(["find-listen"]);
    expect(result.failures.map((failure) => failure.rule)).toEqual(["broken"]);
  });

  it("hands the options to a rule as they were given", () => {
    let seen: LintOptions | undefined;
    const spy: Rule = {
      meta: { id: "spy", severity: "hint", description: "Looks." },
      check({ options }) {
        seen = options;
      },
    };
    const options: LintOptions = { ruleList: [spy], templates: "auto" };
    lint(text, options);
    expect(seen).toBe(options);
  });

  it("has the gate, every rule of the rule list and the rule for unused comments as its default", () => {
    const names = defaultRules.map((rule) => rule.meta.id);
    const apart = [NOT_APACHE_CONFIG, UNUSED_DISABLE_COMMENT];
    expect(names[0]).toBe(NOT_APACHE_CONFIG);
    expect(names.at(-1)).toBe(UNUSED_DISABLE_COMMENT);
    expect(names.filter((id) => !apart.includes(id))).toEqual(
      allRules.map((rule) => rule.meta.id).filter((id) => !apart.includes(id)),
    );
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("options.serverVersion", () => {
  const catalog = createCatalog({
    httpdVersion: "2.4.72",
    modules: [],
    directives: [],
  });
  const context = (serverVersion?: string) => ({
    catalog,
    options: serverVersion === undefined ? {} : { serverVersion },
  });

  it("defaults to the release of the catalog", () => {
    expect(serverVersionOf(context())).toBe("2.4.72");
    expect(serverVersionOf(context("2.4.41"))).toBe("2.4.41");
  });

  it("ignores a value that is not a release number", () => {
    for (const bad of [
      "",
      "latest",
      "2.4.x",
      "v2.4.41",
      "2.4.41-ubuntu",
      "2.",
    ]) {
      expect(isVersion(bad)).toBe(false);
      expect(serverVersionOf(context(bad))).toBe("2.4.72");
    }
    expect(isVersion("2.4")).toBe(true);
    expect(isVersion("2.4.41")).toBe(true);
  });

  it("compares releases by their numbers, not as text", () => {
    expect(compareVersions("2.4.9", "2.4.41")).toBeLessThan(0);
    expect(compareVersions("2.4.41", "2.4.9")).toBeGreaterThan(0);
    expect(compareVersions("2.4.41", "2.4.41")).toBe(0);
    expect(compareVersions("2.4", "2.4.0")).toBe(0);
    expect(compareVersions("2.2.34", "2.4.1")).toBeLessThan(0);
  });

  it("answers whether the server is at least a release", () => {
    expect(serverAtLeast(context("2.4.41"), "2.4.26")).toBe(true);
    expect(serverAtLeast(context("2.4.41"), "2.4.41")).toBe(true);
    expect(serverAtLeast(context("2.4.41"), "2.4.47")).toBe(false);
    expect(serverAtLeast(context("2.4.9"), "2.4.10")).toBe(false);
    expect(serverAtLeast(context("2.2.34"), "2.4")).toBe(false);
    expect(serverAtLeast(context("2.4.41"), "2.4")).toBe(true);
    expect(serverAtLeast(context(), "2.4.72")).toBe(true);
    expect(serverAtLeast(context(), "2.4.73")).toBe(false);
  });

  it("takes a part the user left out as new enough", () => {
    expect(serverAtLeast(context("2.4"), "2.4.47")).toBe(true);
    expect(serverAtLeast(context("2.2"), "2.4.47")).toBe(false);
    expect(serverAtLeast(context("2"), "2.4.47")).toBe(true);
  });

  it("reaches a rule through its context", () => {
    const seen: [string, boolean][] = [];
    const spy: Rule = {
      meta: { id: "spy", severity: "hint", description: "Looks." },
      check(ruleContext) {
        seen.push([
          serverVersionOf(ruleContext),
          serverAtLeast(ruleContext, "2.4.47"),
        ]);
      },
    };
    lint("Listen 80\n", { ruleList: [spy], serverVersion: "2.4.41" });
    lint("Listen 80\n", {
      ruleList: [spy],
      serverVersion: "nonsense",
      catalog,
    });
    expect(seen).toEqual([
      ["2.4.41", false],
      ["2.4.72", true],
    ]);
  });
});

describe("the gate for text that is not Apache configuration", () => {
  const nginx = lines(
    "user www-data;",
    "worker_processes auto;",
    "events {",
    "    worker_connections 1024;",
    "}",
    "http {",
    "    include mime.types;",
    "    server {",
    "        listen 80;",
    "        server_name www.example.com;",
    "        location / {",
    "            root /var/www/html;",
    "        }",
    "    }",
    "}",
  );
  const json = lines(
    "{",
    '  "name": "example",',
    '  "version": "1.0.0",',
    '  "user": "www",',
    '  "listen": 80,',
    '  "timeout": 30,',
    '  "options": ["a", "b"],',
    '  "include": "x"',
    "}",
  );

  it("reports one finding on line 1 and nothing else", () => {
    for (const text of [nginx, json]) {
      const { diagnostics, failures } = lint(text);
      expect(failures).toEqual([]);
      expect(diagnostics).toHaveLength(1);
      const [found] = diagnostics;
      expect(found).toMatchObject({
        rule: NOT_APACHE_CONFIG,
        severity: "information",
      });
      expect(found!.range.start).toEqual({ line: 0, character: 0, offset: 0 });
      expect(found!.range.end).toEqual({
        line: 0,
        character: text.indexOf("\n"),
        offset: text.indexOf("\n"),
      });
      expect(found!.message).toMatch(
        /^This does not look like an Apache configuration file: .* No other check was run\./,
      );
      expect(found!.fixes).toBeUndefined();
    }
  });

  it("says how many lines look like Apache's", () => {
    expect(message(json)).toContain(
      "none of its 9 lines starts with a directive name",
    );
    const one = lines(...Array.from({ length: 9 }, (_, n) => `word${n} x`));
    expect(message(one + "Listen 80\n")).toContain(
      "only 1 of its 10 lines starts with a directive name",
    );
    expect(message(one + "Listen 80\nTimeout 5\n")).toContain(
      "only 2 of its 11 lines start with a directive name",
    );
  });

  it("ends the range before a carriage return", () => {
    const { diagnostics } = lint(json.replaceAll("\n", "\r\n"));
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.range.end.character).toBe(1);
  });

  it("gives the findings of the other rules when it is switched off", () => {
    const off = lint(nginx, { rules: { [NOT_APACHE_CONFIG]: "off" } });
    expect(off.diagnostics.length).toBeGreaterThan(5);
    expect(off.diagnostics.map((d) => d.rule)).not.toContain(NOT_APACHE_CONFIG);
    const without = lint(nginx, {
      ruleList: allRules.filter((rule) => rule !== notApacheConfig),
    });
    expect(without.diagnostics.map((d) => d.rule)).toEqual(
      off.diagnostics.map((d) => d.rule),
    );
  });

  it("is switched off by a disable comment anywhere in the file", () => {
    for (const comment of [
      `# httpd-lint: disable ${NOT_APACHE_CONFIG}`,
      "# httpd-lint: disable",
    ]) {
      const top = ids(comment + "\n" + nginx);
      expect(top).not.toContain(NOT_APACHE_CONFIG);
      expect(ids(nginx + comment + "\n")).not.toContain(NOT_APACHE_CONFIG);
    }
    // A comment about another rule does not switch it off.
    expect(ids("# httpd-lint: disable unknown-directive\n" + nginx)).toEqual([
      NOT_APACHE_CONFIG,
    ]);
  });

  it("takes the severity the user sets", () => {
    const { diagnostics } = lint(nginx, {
      rules: { [NOT_APACHE_CONFIG]: "warning" },
    });
    expect(diagnostics.map((d) => [d.rule, d.severity])).toEqual([
      [NOT_APACHE_CONFIG, "warning"],
    ]);
  });

  it("runs only when the rule list holds it", () => {
    const find = flag("find-user", "user");
    expect(ids(nginx, { ruleList: [find] })).toEqual(["find-user"]);
    expect(ids(nginx, { ruleList: [find, notApacheConfig] })).toEqual([
      NOT_APACHE_CONFIG,
    ]);
  });

  it("does not judge a file with fewer statements than it needs", () => {
    const words = Array.from(
      { length: MIN_STATEMENTS },
      (_, n) => `word${n} x;`,
    );
    expect(ids(lines(...words))).toEqual([NOT_APACHE_CONFIG]);
    const fewer = ids(lines(...words.slice(1)));
    expect(fewer).not.toContain(NOT_APACHE_CONFIG);
    expect(fewer.length).toBeGreaterThan(0);
  });

  it("needs nearly every line to be foreign", () => {
    // One line in FOREIGN_SHARE may look like Apache's, not more.
    const total = FOREIGN_SHARE * 3;
    expect(mixed(3, total)).toEqual([NOT_APACHE_CONFIG]);
    expect(mixed(4, total)).not.toContain(NOT_APACHE_CONFIG);
  });

  it("is stopped by one section the catalog knows", () => {
    const text = lines(
      "<IfModule mod_headers.c>",
      ...Array.from({ length: 12 }, (_, n) => `    word${n} x;`),
      "</IfModule>",
    );
    expect(ids(text)).not.toContain(NOT_APACHE_CONFIG);
    const unknown = text.replaceAll("IfModule", "IfSomething");
    expect(ids(unknown)).toEqual([NOT_APACHE_CONFIG]);
  });

  it("counts a name of the catalog as foreign when the line is written the way another format writes it", () => {
    const known = ["Listen", "User", "Group", "Timeout", "Include", "Options"];
    const repeat = (line: (name: string) => string) =>
      lines(...known.map(line), ...known.map(line));
    expect(ids(repeat((name) => `${name} value;`))).toEqual([
      NOT_APACHE_CONFIG,
    ]);
    expect(ids(repeat((name) => `${name} {`))).toEqual([NOT_APACHE_CONFIG]);
    expect(ids(repeat((name) => `"${name}": "value",`))).toEqual([
      NOT_APACHE_CONFIG,
    ]);
    expect(ids(repeat((name) => `${name} = value`))).toEqual([
      NOT_APACHE_CONFIG,
    ]);
    expect(ids(repeat((name) => `${name} : value`))).toEqual([
      NOT_APACHE_CONFIG,
    ]);
    expect(ids(repeat((name) => `${name} value`))).not.toContain(
      NOT_APACHE_CONFIG,
    );
  });

  it("takes the names of modules from outside the distribution as Apache's", () => {
    const outside = [
      "SecRuleEngine",
      "SecRule",
      "WSGIDaemonProcess",
      "WSGIScriptAlias",
      "PassengerRoot",
      "ModPagespeed",
      "QS_SrvMaxConn",
      "php_value",
      "php_admin_flag",
      "suPHP_Engine",
    ];
    expect(ids(withValues(outside))).not.toContain(NOT_APACHE_CONFIG);
    // Words that only start with a capital, or are all capitals, are not.
    const words = [
      "FROM",
      "RUN",
      "COPY",
      "The",
      "This",
      "Run",
      "Then",
      "It",
      "A",
    ];
    expect(ids(withValues(words))).toEqual([NOT_APACHE_CONFIG]);
  });

  it("never judges a template", () => {
    const template = lines(
      "{{#each settings}}",
      "{{name}} {{value}};",
      "{{/each}}",
      ...Array.from({ length: 10 }, (_, n) => `word${n} {{value${n}}};`),
    );
    expect(ids(template)).not.toContain(NOT_APACHE_CONFIG);
    expect(ids(template, { templates: false })).toEqual([NOT_APACHE_CONFIG]);
  });

  it("gives a file without tags the same findings for every templates setting", () => {
    const slips = lines(
      "ServerNam a",
      "<IfModule headers_module> x",
      "RewriteEngine Onn",
      "</IfModule>",
    );
    for (const text of [nginx, slips]) {
      const plain = lint(text, { templates: false }).diagnostics;
      expect(plain.length).toBeGreaterThan(0);
      expect(lint(text, { templates: true }).diagnostics).toEqual(plain);
      expect(lint(text, { templates: "auto" }).diagnostics).toEqual(plain);
    }
    expect(ids(nginx, { templates: true })).toEqual([NOT_APACHE_CONFIG]);
  });

  it("never judges a file with a NUL character", () => {
    const text = nginx.replace("auto;", "auto;\0");
    expect(ids(text)).not.toContain(NOT_APACHE_CONFIG);
  });

  it("stays silent on Apache configuration with many names it does not know", () => {
    const text = lines(
      "ServerRot /usr/local/apache2",
      "Listn 80",
      "ServerNam www.example.com",
      "DocumentRot /usr/local/apache2/htdocs",
      "ErrorLg logs/error_log",
      "LogLevl warn",
      "KeepAlve On",
      "TimeOutt 60",
      "UserDr disabled",
    );
    const found = ids(text);
    expect(found).not.toContain(NOT_APACHE_CONFIG);
    expect(found.filter((id) => id === "unknown-directive")).toHaveLength(9);
  });
});

describe("the applicability of a fix", () => {
  const range: Range = {
    start: { line: 0, character: 0, offset: 0 },
    end: { line: 0, character: 6, offset: 6 },
  };

  it("is manual unless the rule says the fix is safe", () => {
    const plain: Fix = { title: "Rename", edits: [] };
    expect(fixApplicability(plain)).toBe("manual");
    expect(fixApplicability({ ...plain, applicability: "manual" })).toBe(
      "manual",
    );
    expect(fixApplicability({ ...plain, applicability: "safe" })).toBe("safe");
  });

  it("travels with the fix from the rule to the finding", () => {
    const rule: Rule = {
      meta: { id: "upper", severity: "warning", description: "Finds listen." },
      check({ report }) {
        report({
          at: range,
          message: "Write Listen.",
          fixes: [
            {
              title: "Write Listen",
              edits: [{ range, newText: "Listen" }],
              applicability: "safe",
            },
            { title: "Remove the line", edits: [{ range, newText: "" }] },
          ],
        });
      },
    };
    const { diagnostics } = lint("listen 80\n", { ruleList: [rule] });
    expect(diagnostics[0]!.fixes?.map(fixApplicability)).toEqual([
      "safe",
      "manual",
    ]);
    expect(diagnostics[0]!.range).toBe(range);
  });
});

/** A rule that reports every argument with the given value, at the argument. */
const flagArgument = (id: string, value: string): Rule => ({
  meta: { id, severity: "warning", description: `Finds ${value}.` },
  check({ document, report }) {
    for (const node of walk(document.nodes)) {
      if (node.type !== "directive" && node.type !== "section") continue;
      for (const argument of node.args) {
        if (argument.value === value) {
          report({ at: argument.range, message: `${value} found.` });
        }
      }
    }
  },
});

/** A rule that reports every closing tag. */
const flagClosingTags: Rule = {
  meta: { id: "find-close", severity: "warning", description: "Finds ends." },
  check({ document, report }) {
    for (const node of walk(document.nodes)) {
      if (node.type === "section" && node.closeRange) {
        report({ at: node.closeRange, message: "Closing tag found." });
      }
    }
  },
};

/** A rule that reports every comment with the given word in it. */
const flagComment = (id: string, word: string): Rule => ({
  meta: { id, severity: "warning", description: `Finds ${word}.` },
  check({ document, report }) {
    for (const node of walk(document.nodes)) {
      if (node.type === "comment" && node.text.includes(word)) {
        report({ at: node.range, message: `${word} found.` });
      }
    }
  },
});

const findListen = flag("find-listen", "Listen");
const findBogus = flag("find-bogus", "Bogus");
const finders = [findListen, findBogus];

/** Every finding as `rule:line`, the first line being 1. */
const where = (text: string, options: LintOptions = {}): string[] =>
  lint(text, { ruleList: finders, ...options }).diagnostics.map(
    (found) => `${found.rule}:${found.range.start.line + 1}`,
  );

describe("comments that switch rules off", () => {
  it("switches every rule off from a disable without ids", () => {
    expect(
      where(
        lines(
          "Listen 80",
          "Bogus 1",
          "# httpd-lint: disable",
          "Listen 81",
          "Bogus 2",
        ),
      ),
    ).toEqual(["find-listen:1", "find-bogus:2"]);
  });

  it("switches only the named rules off from a disable with ids", () => {
    expect(
      where(
        lines(
          "# httpd-lint: disable find-listen",
          "Listen 80",
          "Bogus 1",
          "# httpd-lint: disable find-bogus, other-rule",
          "Listen 81",
          "Bogus 2",
        ),
      ),
    ).toEqual(["find-bogus:3"]);
  });

  it("switches a rule that was switched off by name back on with an enable without ids", () => {
    expect(
      where(
        lines(
          "# httpd-lint: disable find-listen find-bogus",
          "Listen 80",
          "Bogus 1",
          "# httpd-lint: enable",
          "Listen 81",
          "Bogus 2",
        ),
      ),
    ).toEqual(["find-listen:5", "find-bogus:6"]);
  });

  it("switches one rule back on after a disable without ids", () => {
    expect(
      where(
        lines(
          "# httpd-lint: disable",
          "Listen 80",
          "Bogus 1",
          "# httpd-lint: enable find-listen",
          "Listen 81",
          "Bogus 2",
        ),
      ),
    ).toEqual(["find-listen:5"]);
  });

  it("lets the later comment win, whatever came before", () => {
    expect(
      where(
        lines(
          "# httpd-lint: disable",
          "# httpd-lint: enable find-listen",
          "Listen 80",
          "# httpd-lint: disable find-listen",
          "Listen 81",
          "# httpd-lint: enable find-listen",
          "Listen 82",
          "# httpd-lint: disable",
          "Listen 83",
          "Bogus 1",
          "# httpd-lint: enable",
          "Listen 84",
          "Bogus 2",
          "# httpd-lint: enable find-listen",
          "# httpd-lint: disable find-bogus",
          "# httpd-lint: disable",
          "# httpd-lint: enable find-bogus",
          "Listen 85",
          "Bogus 3",
        ),
      ),
    ).toEqual([
      "find-listen:3",
      "find-listen:7",
      "find-listen:12",
      "find-bogus:13",
      "find-bogus:19",
    ]);
  });

  it("holds from the line of the comment itself", () => {
    const todo = flagComment("find-todo", "TODO");
    expect(
      where(
        lines(
          "# TODO one",
          "# httpd-lint: disable find-todo TODO",
          "# TODO two",
          "# httpd-lint: enable find-todo TODO",
          "# TODO three",
        ),
        { ruleList: [todo] },
      ),
    ).toEqual(["find-todo:1", "find-todo:4", "find-todo:5"]);
  });

  it("reads the ids with spaces or commas between them, and any spaces around", () => {
    for (const comment of [
      "#httpd-lint:disable find-listen,find-bogus",
      "#   httpd-lint:   disable   find-listen ,  find-bogus  ",
      "\t# httpd-lint: disable\tfind-listen\tfind-bogus",
    ]) {
      expect(where(lines(comment, "Listen 80", "Bogus 1"))).toEqual([]);
    }
  });

  it("does not take a word that only starts like one of them for a comment of its own", () => {
    for (const comment of [
      "# httpd-lint: disabled",
      "# httpd-lint: disable-nextline find-listen",
      "# httpd-lint: disable-next-lines",
      "# httpd-lint: enabled",
      "# httpd-lint disable",
      "# lint: disable",
    ]) {
      expect(where(lines(comment, "Listen 80"))).toEqual(["find-listen:2"]);
    }
  });

  describe("disable-next-line", () => {
    it("covers the next statement and nothing after it", () => {
      expect(
        where(
          lines(
            "# httpd-lint: disable-next-line",
            "Listen 80",
            "Listen 81",
            "# httpd-lint: disable-next-line find-bogus",
            "Listen 82",
            "# httpd-lint: disable-next-line find-listen",
            "Bogus 1",
            "Bogus 2",
          ),
        ),
      ).toEqual([
        "find-listen:3",
        "find-listen:5",
        "find-bogus:7",
        "find-bogus:8",
      ]);
    });

    it("passes over blank lines", () => {
      expect(
        where(
          lines(
            "# httpd-lint: disable-next-line find-listen",
            "",
            "  ",
            "Listen 80",
            "",
            "Listen 81",
          ),
        ),
      ).toEqual(["find-listen:6"]);
    });

    it("passes over other comments, so two of them can stand above one line", () => {
      expect(
        where(
          lines(
            "# httpd-lint: disable-next-line find-listen",
            "# The port is closed from outside.",
            "Listen 80",
            "Listen 81",
            "# httpd-lint: disable-next-line find-listen",
            "# httpd-lint: disable-next-line find-port",
            "Listen 82",
            "Listen 82",
          ),
          { ruleList: [findListen, flagArgument("find-port", "82")] },
        ),
      ).toEqual(["find-listen:4", "find-listen:8", "find-port:8"]);
    });

    it("covers the comments it passes over too", () => {
      const todo = flagComment("find-todo", "TODO");
      expect(
        where(
          lines(
            "# TODO above",
            "# httpd-lint: disable-next-line find-todo",
            "# TODO between",
            "Listen 80",
            "# TODO below",
          ),
          { ruleList: [todo] },
        ),
      ).toEqual(["find-todo:1", "find-todo:5"]);
    });

    it("covers every line of a statement that a backslash continues", () => {
      const ruleList = [flagArgument("find-x", "x")];
      const text = lines(
        "# httpd-lint: disable-next-line find-x",
        "SetEnvIf Host a \\",
        "    b \\",
        "    x",
        "SetEnv x",
      );
      expect(where(text, { ruleList })).toEqual(["find-x:5"]);
      // The control: without the comment there is a finding on line 4.
      expect(
        where(text.replace("disable-next-line", "note"), { ruleList }),
      ).toEqual(["find-x:4", "find-x:5"]);
    });

    it("works when the comment itself ends in a backslash and takes a blank line with it", () => {
      const text =
        "# httpd-lint: disable-next-line find-listen \\\n\nListen 80\nListen 81\n";
      expect(where(text)).toEqual(["find-listen:4"]);
      // The joined line is part of the comment, so its words are read as ids.
      expect(
        where(
          "# httpd-lint: disable-next-line find-bogus \\\nfind-listen\nListen 80\nBogus 1\nListen 81\n",
        ),
      ).toEqual(["find-bogus:4", "find-listen:5"]);
    });

    it("covers the opening tag of a section and not the lines inside", () => {
      const ruleList = [flagArgument("find-x", "x"), findListen];
      expect(
        where(
          lines(
            "# httpd-lint: disable-next-line",
            "<VirtualHost \\",
            "    x>",
            "SetEnv x",
            "Listen 80",
            "</VirtualHost>",
          ),
          { ruleList },
        ),
      ).toEqual(["find-x:4", "find-listen:5"]);
    });

    it("covers a closing tag that is the next statement", () => {
      const text = lines(
        "<A>",
        "<B>",
        "</B>",
        "# httpd-lint: disable-next-line find-close",
        "",
        "</A>",
      );
      expect(where(text, { ruleList: [flagClosingTags] })).toEqual([
        "find-close:3",
      ]);
    });

    it("covers the rest of the file when no statement follows", () => {
      const todo = flagComment("find-todo", "TODO");
      expect(
        where(
          lines(
            "Listen 80",
            "# httpd-lint: disable-next-line find-todo",
            "",
            "# TODO last",
          ),
          { ruleList: [todo, findListen] },
        ),
      ).toEqual(["find-listen:1"]);
    });

    it("works inside a section and for template lines", () => {
      expect(
        where(
          lines(
            "<VirtualHost *:80>",
            "    # httpd-lint: disable-next-line find-listen",
            "",
            "    Listen 80",
            "    Listen 81",
            "</VirtualHost>",
          ),
        ),
      ).toEqual(["find-listen:5"]);
      const tags: Rule = {
        meta: { id: "find-tag", severity: "hint", description: "Finds tags." },
        check({ document, report }) {
          for (const node of walk(document.nodes)) {
            if (node.type === "template") {
              report({ at: node.range, message: "Tag found." });
            }
          }
        },
      };
      expect(
        where(
          lines(
            "# httpd-lint: disable-next-line find-tag",
            "{{#if tls}}",
            "Listen 443",
            "{{/if}}",
          ),
          { ruleList: [tags] },
        ),
      ).toEqual(["find-tag:4"]);
    });
  });

  it("stays quick with very many of them", () => {
    const count = 20000;
    const stacked =
      "# httpd-lint: disable-next-line find-comment\n".repeat(count) +
      "Listen 80\n";
    const switched = numbered(
      count,
      (n) => `# httpd-lint: ${n % 2 ? "enable" : "disable"} rule-${n}`,
    );
    const ruleList = [flagComment("find-comment", "httpd-lint"), findListen];
    const started = cpuMs();
    // Each comment covers the ones below it, so only the first is reported.
    expect(where(stacked, { ruleList })).toEqual([
      "find-comment:1",
      `find-listen:${count + 1}`,
    ]);
    expect(where(lines(...switched), { ruleList })).toHaveLength(count);
    // The last comment has no comment below it, so it silences nothing.
    expect(
      where(stacked, {
        ruleList: [...ruleList, unusedDisableComment],
        reportUnusedDisable: true,
      }),
    ).toEqual([
      "find-comment:1",
      `${UNUSED_DISABLE_COMMENT}:${count}`,
      `find-listen:${count + 1}`,
    ]);
    expect(cpuMs() - started).toBeLessThan(5000);
  });
});

describe("options.inlineConfig", () => {
  const text = lines(
    "# httpd-lint: disable find-bogus",
    "# httpd-lint: disable-next-line",
    "Listen 80",
    "Bogus 1",
    "# httpd-lint: disable",
    "Listen 81",
  );

  it("reads the comments by default", () => {
    expect(where(text)).toEqual([]);
    expect(where(text, { inlineConfig: true })).toEqual([]);
  });

  it("ignores every such comment when it is false", () => {
    expect(where(text, { inlineConfig: false })).toEqual([
      "find-listen:3",
      "find-bogus:4",
      "find-listen:6",
    ]);
  });

  it("lets no comment switch the gate off either", () => {
    const foreign = lines(
      "# httpd-lint: disable",
      ...numbered(MIN_STATEMENTS, (n) => `word${n} x;`),
    );
    expect(ids(foreign)).not.toContain(NOT_APACHE_CONFIG);
    expect(ids(foreign, { inlineConfig: false })).toEqual([NOT_APACHE_CONFIG]);
  });

  it("leaves nothing to report as unused", () => {
    expect(
      where(text, {
        inlineConfig: false,
        reportUnusedDisable: true,
        ruleList: [...finders, unusedDisableComment],
      }),
    ).toEqual(["find-listen:3", "find-bogus:4", "find-listen:6"]);
  });
});

describe("options.reportUnusedDisable", () => {
  const ruleList = [...finders, unusedDisableComment];
  /** The findings of the rule for unused comments, as `line: message`. */
  const unused = (text: string, options: LintOptions = {}): string[] =>
    lint(text, { ruleList, reportUnusedDisable: true, ...options })
      .diagnostics.filter((found) => found.rule === UNUSED_DISABLE_COMMENT)
      .map((found) => `${found.range.start.line + 1}: ${found.message}`);

  const text = lines(
    "# httpd-lint: disable-next-line find-listen",
    "ServerName www.example.com",
    "# httpd-lint: disable find-bogus",
    "Listen 80",
    "# httpd-lint: enable",
    "# httpd-lint: disable",
    "ServerAdmin webmaster@example.com",
  );

  it("is off by default", () => {
    expect(where(text, { ruleList })).toEqual(["find-listen:4"]);
    expect(where(text, { ruleList, reportUnusedDisable: false })).toEqual([
      "find-listen:4",
    ]);
  });

  it("reports each comment that silenced nothing, as information on the comment", () => {
    const { diagnostics } = lint(text, { ruleList, reportUnusedDisable: true });
    expect(
      diagnostics.map((found) => [
        found.rule,
        found.severity,
        found.range.start.line,
        found.range.start.character,
        found.range.end.character,
      ]),
    ).toEqual([
      [UNUSED_DISABLE_COMMENT, "information", 0, 0, 43],
      [UNUSED_DISABLE_COMMENT, "information", 2, 0, 32],
      ["find-listen", "warning", 3, 0, 6],
      [UNUSED_DISABLE_COMMENT, "information", 5, 0, 21],
    ]);
    expect(diagnostics[0]!.url).toMatch(/#unused-disable-comment$/);
    expect(unused(text)).toEqual([
      '1: "find-listen" reports nothing on the lines this comment covers. The comment can be removed.',
      '3: "find-bogus" reports nothing on the lines this comment covers. The comment can be removed.',
      "6: This comment switches every rule off, and no rule reports anything on the lines it covers. The comment can be removed.",
    ]);
  });

  it("says nothing about a comment that silenced a finding", () => {
    expect(
      unused(
        lines(
          "# httpd-lint: disable-next-line find-listen",
          "Listen 80",
          "# httpd-lint: disable-next-line",
          "Bogus 1",
          "# httpd-lint: disable find-bogus",
          "Bogus 2",
          "# httpd-lint: enable find-bogus",
          "# httpd-lint: disable",
          "Listen 81",
        ),
      ),
    ).toEqual([]);
  });

  it("names the rules of a comment that silenced nothing, and leaves the others", () => {
    expect(
      unused(
        lines(
          "# httpd-lint: disable-next-line find-listen find-bogus",
          "Listen 80",
          "# httpd-lint: disable find-bogus find-listen find-none",
          "Listen 81",
          "# httpd-lint: disable-next-line find-a, find-b, find-c",
          "Listen 82",
        ),
      ),
    ).toEqual([
      '1: "find-bogus" reports nothing on the lines this comment covers. The name can be removed from the comment.',
      '3: "find-bogus" and "find-none" report nothing on the lines this comment covers. The names can be removed from the comment.',
      '5: "find-a", "find-b" and "find-c" report nothing on the lines this comment covers. The comment can be removed.',
    ]);
  });

  it("reports a rule id with a slip in it", () => {
    expect(
      unused(lines("# httpd-lint: disable-next-line find-listn", "Listen 80")),
    ).toEqual([
      '1: "find-listn" reports nothing on the lines this comment covers. The comment can be removed.',
    ]);
  });

  it("reports a comment that switches off what is off already", () => {
    expect(
      unused(
        lines(
          "# httpd-lint: disable find-listen",
          "# httpd-lint: disable find-listen",
          "Listen 80",
          "# httpd-lint: disable",
          "# httpd-lint: disable find-listen",
          "Listen 81",
        ),
      ).map((found) => found.slice(0, 2)),
    ).toEqual(["2:", "5:"]);
  });

  it("counts every comment that covers a silenced finding as used", () => {
    expect(
      unused(
        lines(
          "# httpd-lint: disable find-listen",
          "# httpd-lint: disable-next-line find-listen",
          "# httpd-lint: disable-next-line",
          "Listen 80",
        ),
      ),
    ).toEqual([]);
  });

  it("judges two comments above one statement each by what stands below it", () => {
    const todo = flagComment("find-todo", "TODO");
    expect(
      unused(
        lines(
          "# httpd-lint: disable-next-line find-todo",
          "# TODO",
          "# httpd-lint: disable-next-line find-todo",
          "Listen 80",
        ),
        { ruleList: [todo, unusedDisableComment] },
      ).map((found) => found.slice(0, 2)),
    ).toEqual(["3:"]);
  });

  it("leaves an enable comment alone", () => {
    expect(
      unused(lines("# httpd-lint: enable", "# httpd-lint: enable find-x")),
    ).toEqual([]);
  });

  it("leaves a rule alone that the settings switch off", () => {
    const comments = lines(
      "# httpd-lint: disable-next-line find-listen find-bogus",
      "Listen 80",
      "Bogus 1",
    );
    expect(unused(comments, { rules: { "find-listen": "off" } })).toEqual([
      '1: "find-bogus" reports nothing on the lines this comment covers. The name can be removed from the comment.',
    ]);
    expect(
      unused(comments, {
        rules: { "find-listen": "off", "find-bogus": "off" },
      }),
    ).toEqual([]);
  });

  it("leaves a rule alone that stopped with a fault", () => {
    const broken: Rule = {
      meta: { id: "broken", severity: "error", description: "Throws." },
      check() {
        throw new Error("boom");
      },
    };
    const comments = lines(
      "# httpd-lint: disable-next-line broken",
      "Listen 80",
      "# httpd-lint: disable-next-line",
      "ServerName www.example.com",
      "# httpd-lint: disable-next-line find-bogus",
      "ServerName www.example.com",
    );
    expect(
      unused(comments, { ruleList: [...ruleList, broken] }).map((found) =>
        found.slice(0, 2),
      ),
    ).toEqual(["5:"]);
  });

  it("takes the severity from the settings, and can be switched off there", () => {
    const one = lines("# httpd-lint: disable-next-line find-listen", "Bogus 1");
    const { diagnostics } = lint(one, {
      ruleList,
      reportUnusedDisable: true,
      rules: { [UNUSED_DISABLE_COMMENT]: "error" },
    });
    expect(diagnostics.map((found) => [found.rule, found.severity])).toEqual([
      [UNUSED_DISABLE_COMMENT, "error"],
      ["find-bogus", "warning"],
    ]);
    expect(unused(one, { rules: { [UNUSED_DISABLE_COMMENT]: "off" } })).toEqual(
      [],
    );
  });

  it("runs only when the rule list holds the rule", () => {
    const one = lines("# httpd-lint: disable-next-line find-listen", "Bogus 1");
    expect(unused(one, { ruleList: finders })).toEqual([]);
    expect(unused(one, { ruleList: undefined })).toHaveLength(1);
  });

  it("is not silenced by a comment", () => {
    expect(
      unused(
        lines(
          `# httpd-lint: disable ${UNUSED_DISABLE_COMMENT}`,
          "# httpd-lint: disable",
          `# httpd-lint: disable-next-line ${UNUSED_DISABLE_COMMENT}`,
          "# httpd-lint: disable-next-line find-listen",
          "ServerName www.example.com",
        ),
      ).map((found) => found.slice(0, 2)),
    ).toEqual(["1:", "2:", "3:", "4:"]);
  });

  describe("and the gate", () => {
    const foreign = numbered(MIN_STATEMENTS, (n) => `word${n} x;`);

    it("counts a comment as used that keeps the gate quiet", () => {
      const list = [...ruleList, notApacheConfig];
      for (const comment of [
        `# httpd-lint: disable ${NOT_APACHE_CONFIG}`,
        "# httpd-lint: disable",
      ]) {
        expect(unused(lines(...foreign, comment), { ruleList: list })).toEqual(
          [],
        );
        // The same comment in a file the gate has nothing to say about.
        expect(
          unused(lines("ServerName www.example.com", comment), {
            ruleList: list,
          }),
        ).toHaveLength(1);
      }
    });

    it("prefers the comment that names the gate to one that names no rule", () => {
      expect(
        unused(
          lines(
            `# httpd-lint: disable ${NOT_APACHE_CONFIG}`,
            ...foreign,
            "# httpd-lint: disable",
          ),
          { ruleList: [...ruleList, notApacheConfig] },
        ).map((found) => found.slice(0, 3)),
      ).toEqual([`${MIN_STATEMENTS + 2}:`]);
    });

    it("asks the gate also when the rule list does not hold it", () => {
      expect(
        unused(lines(...foreign, `# httpd-lint: disable ${NOT_APACHE_CONFIG}`)),
      ).toEqual([]);
      expect(unused(lines(...foreign, "# httpd-lint: disable"))).toEqual([]);
    });

    it("leaves the comment alone when the settings switch the gate off", () => {
      expect(
        unused(
          lines(...foreign, `# httpd-lint: disable ${NOT_APACHE_CONFIG}`),
          {
            ruleList: [...ruleList, notApacheConfig],
            rules: { [NOT_APACHE_CONFIG]: "off" },
          },
        ),
      ).toEqual([]);
    });

    it("reports nothing but the gate's finding when the gate reports", () => {
      const judged = lines(
        "# httpd-lint: disable-next-line find-listen",
        ...foreign,
      );
      expect(
        ids(judged, {
          ruleList: [...ruleList, notApacheConfig],
          reportUnusedDisable: true,
        }),
      ).toEqual([NOT_APACHE_CONFIG]);
    });
  });

  it("works with the built-in rules", () => {
    const { diagnostics } = lint(
      lines(
        "# httpd-lint: disable-next-line unknown-directive",
        "NoSuchDirective on",
        "# httpd-lint: disable-next-line unknown-directive",
        "ServerName www.example.com",
      ),
      { reportUnusedDisable: true },
    );
    expect(
      diagnostics.map((found) => [found.rule, found.range.start.line]),
    ).toEqual([[UNUSED_DISABLE_COMMENT, 2]]);
  });
});

describe("the fixture of the rule for unused comments", () => {
  // The fixture harness runs every snippet with the default options, and
  // this rule is quiet by default. Here its snippets are run with the option
  // that switches it on.
  const fixture = readFileSync(
    new URL(`./rules/fixtures/${UNUSED_DISABLE_COMMENT}.conf`, import.meta.url),
    "utf8",
  );
  const snippets = fixture
    .split(/^(?=#== )/m)
    .slice(1)
    .map((snippet) => {
      const end = snippet.indexOf("\n");
      const head = /^#== (FLAG|OK)\b([^:]*):\s*(.*)$/.exec(
        snippet.slice(0, end),
      )!;
      return {
        flag: head[1] === "FLAG",
        tags: head[2]!,
        why: head[3]!,
        text: snippet.slice(end + 1),
      };
    });

  it("has snippets of both kinds", () => {
    expect(snippets.filter((snippet) => snippet.flag).length).toBeGreaterThan(
      2,
    );
    expect(snippets.filter((snippet) => !snippet.flag).length).toBeGreaterThan(
      2,
    );
  });

  it.each(snippets)("$why", ({ flag: expected, tags, text }) => {
    const options: LintOptions = {
      fileKind: tags.includes("[htaccess]") ? "htaccess" : "server",
      wholeConfig: !tags.includes("[fragment]"),
      assumeModulesLoaded: !tags.includes("[own-modules]"),
    };
    const reported = (more: LintOptions) =>
      ids(text, { ...options, ...more }).includes(UNUSED_DISABLE_COMMENT);
    expect(reported({ reportUnusedDisable: true })).toBe(expected);
    expect(reported({})).toBe(false);
  });
});

describe("lintDocument", () => {
  const text = lines(
    "Listen 80",
    "# httpd-lint: disable-next-line unknown-directive",
    "NoSuchDirective on",
    "AnotherUnknown on",
    "<VirtualHost *:80>",
    "    ServerName {{name}}",
    "</VirtualHost>",
  );

  it("gives what lint gives, for a document that is parsed already", () => {
    for (const options of [
      {},
      { templates: false },
      { fileKind: "htaccess" },
      { rules: { "unknown-directive": "error" }, reportUnusedDisable: true },
    ] satisfies LintOptions[]) {
      const direct = lint(text, options);
      const document = parse(text, {
        templates: resolveTemplates(text, options.templates),
      });
      const split = lintDocument(document, options);
      expect(split.document).toBe(document);
      expect(split.diagnostics).toEqual(direct.diagnostics);
      expect(split.failures).toEqual(direct.failures);
      expect(direct.diagnostics.length).toBeGreaterThan(0);
    }
  });

  it("goes by how the document was read, not by options.templates", () => {
    const seen: boolean[] = [];
    const spy: Rule = {
      meta: { id: "spy", severity: "hint", description: "Looks." },
      check({ document }) {
        seen.push(document.templates);
      },
    };
    const options: LintOptions = { ruleList: [spy], templates: true };
    lintDocument(parse(text, { templates: false }), options);
    lintDocument(parse(text, { templates: true }), {
      ...options,
      templates: false,
    });
    expect(seen).toEqual([false, true]);
  });

  it("can check one document again with other rules", () => {
    const document = parse(text);
    const first = lintDocument(document, { ruleList: [findListen] });
    const second = lintDocument(document, {
      ruleList: [flag("find-name", "ServerName")],
    });
    expect(first.diagnostics.map((found) => found.rule)).toEqual([
      "find-listen",
    ]);
    expect(second.diagnostics.map((found) => found.rule)).toEqual([
      "find-name",
    ]);
  });
});

/** Whether the model takes the text as a complete server configuration. */
function whole(text: string, options: LintOptions = {}): boolean | undefined {
  let seen: boolean | undefined;
  const spy: Rule = {
    meta: { id: "spy", severity: "hint", description: "Looks." },
    check({ model }) {
      seen = model.wholeConfig;
    },
  };
  lint(text, { ...options, ruleList: [spy] });
  return seen;
}

/**
 * What a rule is told about the server release: the model's release, the
 * model's answer for a patch level, and the answer of `serverVersionOf`.
 */
function releaseAnswers(serverVersion?: string): string[] {
  const seen: string[] = [];
  const spy: Rule = {
    meta: { id: "spy", severity: "hint", description: "Looks." },
    check(context) {
      seen.push(
        context.model.serverVersion.text,
        context.model.serverVersion.atLeast("2.4.1"),
        serverVersionOf(context),
      );
    },
  };
  lint("Listen 80\n", {
    ruleList: [spy],
    ...(serverVersion === undefined ? {} : { serverVersion }),
  });
  return seen;
}

describe("what the comments on the options say", () => {
  const mpm = "LoadModule mpm_event_module modules/mod_mpm_event.so";

  it("takes a file as complete by ServerRoot, or Listen and an MPM, and no Include", () => {
    expect(whole(lines('ServerRoot "/usr/local/apache2"'))).toBe(true);
    expect(whole(lines("Listen 80", mpm))).toBe(true);
    // One of the old signals alone is not enough.
    expect(whole(lines("Listen 80"))).toBe(false);
    expect(whole(lines(mpm))).toBe(false);
    expect(
      whole(lines("Listen 80", "LoadModule ssl_module modules/mod_ssl.so")),
    ).toBe(false);
    expect(
      whole(
        lines('ServerRoot "/usr/local/apache2"', "Include conf/extra.conf"),
      ),
    ).toBe(false);
    expect(
      whole(lines('ServerRoot "/usr/local/apache2"'), { fileKind: "htaccess" }),
    ).toBe(false);
    expect(whole(lines("Listen 80"), { wholeConfig: true })).toBe(true);
  });

  it("knows no patch level of the server unless serverVersion gives one", () => {
    const release = defaultCatalog().httpdVersion;
    expect(release).toMatch(/^2\.4\.\d+$/);
    expect(releaseAnswers()).toEqual(["2.4", "unknown", release]);
    expect(releaseAnswers("2.4.41")).toEqual(["2.4.41", "yes", "2.4.41"]);
  });
});

describe("names that every JavaScript object has", () => {
  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
    "runs every rule on a file that uses %s as a name",
    (name) => {
      const text = lines(
        `${name} a`,
        `<${name} a>`,
        `</${name}>`,
        `<IfModule ${name}>`,
        `SetEnv ${name} 1`,
        `Options ${name}`,
        `Header set ${name} "%{${name}}e"`,
        `RewriteRule ^a$ /b [${name}]`,
        "</IfModule>",
      );
      const { failures, diagnostics } = lint(text);
      expect(failures).toEqual([]);
      expect(
        diagnostics
          .filter((found) => found.rule === "unknown-directive")
          .map((found) => found.range.start.line),
      ).toEqual([0, 1]);
    },
  );
});

describe("a wrong closing tag", () => {
  it("does not make the lines below it look misplaced", () => {
    const { diagnostics } = lint(
      lines(
        "<RequireAny>",
        "Require ip 10.0.0.0/8",
        "</RequireAll>",
        '<Files "a.php">',
        "Require all denied",
        "</Files>",
        "<IfModule mod_expires.c>",
        "ExpiresActive On",
        "</IfModule>",
      ),
      { fileKind: "htaccess" },
    );
    expect(diagnostics.map((found) => found.rule)).toEqual([
      "mismatched-closing-tag",
    ]);
    expect(diagnostics[0]!.message).toContain("does not close <RequireAny>");
  });
});
