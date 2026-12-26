/**
 * What the fixtures cannot show for the mod_rewrite rules: the exact place
 * of each finding, the message, the fixes applied to the text, and how the
 * rules behave on fragments, templates and unknown values.
 */
import { describe, expect, it } from "vitest";
import { analyze } from "../analysis/index.ts";
import { conf } from "../analysis/test-support.ts";
import { defaultCatalog } from "../catalog-data.ts";
import type { Diagnostic, Fix } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";
import { parse } from "../parser.ts";
import { rules as rewriteRules } from "./rewrite.ts";
import { cpuMs } from "../testing/cpu-time.ts";

/** A complete server configuration whose module list is not shown. */
const WHOLE: LintOptions = { wholeConfig: true, assumeModulesLoaded: true };
/** A file that another file includes. */
const FRAGMENT: LintOptions = {
  wholeConfig: false,
  assumeModulesLoaded: true,
};
const HTACCESS: LintOptions = {
  fileKind: "htaccess",
  assumeModulesLoaded: true,
};

/** The findings of one rule. Fails when any rule crashed. */
function run(
  id: string,
  text: string,
  options: LintOptions = WHOLE,
): Diagnostic[] {
  const result = lint(text, options);
  expect(result.failures).toEqual([]);
  return result.diagnostics.filter((diagnostic) => diagnostic.rule === id);
}

/** The text a finding underlines. */
const marked = (text: string, diagnostic: Diagnostic): string =>
  text.slice(diagnostic.range.start.offset, diagnostic.range.end.offset);

/** Line and column of the start of a finding, both counted from 1. */
const startOf = (diagnostic: Diagnostic): string =>
  `${diagnostic.range.start.line + 1}:${diagnostic.range.start.character + 1}`;

function apply(text: string, fix: Fix): string {
  const edits = fix.edits.toSorted(
    (a, b) => b.range.start.offset - a.range.start.offset,
  );
  let out = text;
  for (const edit of edits) {
    out =
      out.slice(0, edit.range.start.offset) +
      edit.newText +
      out.slice(edit.range.end.offset);
  }
  return out;
}

const titles = (diagnostic: Diagnostic): string[] =>
  (diagnostic.fixes ?? []).map((fix) => fix.title);

/** Lines inside a plain `<Directory>` with the engine on. */
const inDirectory = (...rules: string[]): string =>
  conf(
    '<Directory "/srv/www/site">',
    "    RewriteEngine On",
    ...rules.map((rule) => "    " + rule),
    "</Directory>",
  );

/** Lines at the top level, after the engine switch. */
const atTop = (...lines: string[]): string =>
  conf("RewriteEngine On", ...lines);

/** A parent directory with a rule, and a child directory with the given lines. */
const pair = (child: string[], parent: string[] = []): string =>
  conf(
    '<Directory "/srv/www/site">',
    "    RewriteEngine On",
    "    RewriteRule ^maintenance$ maintenance.html [L]",
    ...parent.map((line) => "    " + line),
    "</Directory>",
    '<Directory "/srv/www/site/app">',
    ...child.map((line) => "    " + line),
    "</Directory>",
  );

/** A parent directory in one virtual host and a child directory in another. */
const twoHosts = (parentHost: string, childHost: string): string =>
  conf(
    `<VirtualHost ${parentHost}>`,
    '    <Directory "/srv/www/site">',
    "        RewriteRule ^a$ b [L]",
    "    </Directory>",
    "</VirtualHost>",
    `<VirtualHost ${childHost}>`,
    '    <Directory "/srv/www/site/app">',
    "        RewriteEngine On",
    "    </Directory>",
    "</VirtualHost>",
  );

/** Main-server rules, followed by one virtual host per list of lines. */
const withHosts = (...hosts: string[][]): string =>
  conf(
    "RewriteEngine On",
    "<IfModule mod_rewrite.c>",
    "    RewriteRule ^/\\.well-known/ - [L]",
    "</IfModule>",
    "RewriteRule ^/old$ /new [R=301,L]",
    ...hosts.flatMap((lines) => [
      "<VirtualHost *:80>",
      ...lines.map((line) => "    " + line),
      "</VirtualHost>",
    ]),
  );

/** Lines inside one section, after the engine switch. */
const inside = (open: string, close: string, ...rules: string[]): string =>
  conf("RewriteEngine On", open, ...rules.map((rule) => "    " + rule), close);

/** A `<Directory>` with one rule. */
const section = (path: string, pattern: string): string[] => [
  `<Directory ${path}>`,
  `    RewriteRule ${pattern} index.html [L]`,
  "</Directory>",
];

/** A plain `<Directory>` with one line. */
const directoryWith = (path: string, line = "RewriteEngine On"): string[] => [
  `<Directory ${path}>`,
  "    " + line,
  "</Directory>",
];

/** A virtual host with the given lines. */
const host80 = (...lines: string[]): string[] => [
  "<VirtualHost *:80>",
  ...lines,
  "</VirtualHost>",
];

describe("rewrite-without-engine", () => {
  const id = "rewrite-without-engine";

  const host = conf(
    "<VirtualHost *:80>",
    "    ServerName a.example",
    "    RewriteCond %{HTTPS} !=on",
    "    RewriteRule ^/old$ /new [R=301,L]",
    "    RewriteRule ^/a$ /b [L]",
    "</VirtualHost>",
  );

  it("reports the first rule of a place once, on the directive name", () => {
    const found = run(id, host);
    expect(found).toHaveLength(1);
    expect(marked(host, found[0]!)).toBe("RewriteRule");
    expect(startOf(found[0]!)).toBe("4:5");
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      'No "RewriteEngine On" applies here, so the server ignores this RewriteRule without a message. Add "RewriteEngine On" before the first rule.',
    );
    expect(found[0]!.url).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewriteengine",
    );
  });

  it("offers to add the switch before the first condition, with the same indent", () => {
    const [finding] = run(id, host);
    expect(titles(finding!)).toEqual([
      'Add "RewriteEngine On" before the first rule',
    ]);
    const fixed = apply(host, finding!.fixes![0]!);
    expect(fixed).toBe(
      conf(
        "<VirtualHost *:80>",
        "    ServerName a.example",
        "    RewriteEngine On",
        "    RewriteCond %{HTTPS} !=on",
        "    RewriteRule ^/old$ /new [R=301,L]",
        "    RewriteRule ^/a$ /b [L]",
        "</VirtualHost>",
      ),
    );
    expect(run(id, fixed)).toEqual([]);
  });

  it("keeps the line endings of the file in the fix", () => {
    const text = "Listen 80\r\n\tRewriteRule ^/old$ /new [L]\r\n";
    const [finding] = run(id, text);
    expect(apply(text, finding!.fixes![0]!)).toBe(
      "Listen 80\r\n\tRewriteEngine On\r\n\tRewriteRule ^/old$ /new [L]\r\n",
    );
  });

  it("puts the new line where the rule is read, not inside a conditional before it", () => {
    const text = conf(
      "<IfDefine EXTRA>",
      "    RewriteCond %{HTTPS} !=on",
      "    RewriteRule ^/x$ /y [L]",
      "</IfDefine>",
      "RewriteRule ^/old$ /new [L]",
    );
    const [finding] = run(id, text);
    expect(startOf(finding!)).toBe("3:5");
    // The first rule stands in the conditional, so the line goes in there with it.
    expect(apply(text, finding!.fixes![0]!)).toContain(
      "<IfDefine EXTRA>\n    RewriteEngine On\n    RewriteCond",
    );
    const outside = conf(
      "RewriteRule ^/old$ /new [L]",
      "<IfDefine EXTRA>",
      "    RewriteRule ^/x$ /y [L]",
      "</IfDefine>",
    );
    const [other] = run(id, outside);
    expect(apply(outside, other!.fixes![0]!)).toMatch(
      /^RewriteEngine On\nRewriteRule/,
    );
  });

  it("reports each place of its own", () => {
    const text = conf(
      "RewriteRule ^/old$ /new [L]",
      '<Directory "/srv/www/site">',
      "    RewriteRule ^a$ b [L]",
      "</Directory>",
      "<VirtualHost *:80>",
      "    RewriteRule ^/c$ /d [L]",
      "</VirtualHost>",
    );
    expect(run(id, text).map(startOf)).toEqual(["1:1", "3:5", "6:5"]);
  });

  it("names the line of an Off switch and offers no fix for it", () => {
    const text = conf(
      "RewriteEngine On",
      "<VirtualHost *:80>",
      "    RewriteEngine Off",
      "    RewriteRule ^/old$ /new [L]",
      "</VirtualHost>",
    );
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toBe(
      "RewriteEngine is Off here (line 3), so the server ignores this RewriteRule without a message. Set it to On, or remove the rules.",
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("takes the nearest switch, and the last line of one place", () => {
    const nearer = conf(
      "<VirtualHost *:80>",
      "    RewriteEngine Off",
      '    <Directory "/srv/www/site">',
      "        RewriteEngine On",
      "        RewriteRule ^a$ b [L]",
      "    </Directory>",
      "</VirtualHost>",
    );
    expect(run(id, nearer)).toEqual([]);
    const later = conf(
      "RewriteEngine On",
      "RewriteRule ^/a$ /b [L]",
      "RewriteEngine Off",
    );
    expect(run(id, later)).toHaveLength(1);
    expect(
      run(
        id,
        conf("RewriteEngine off", "RewriteEngine ON", "RewriteRule ^/a$ /b"),
      ),
    ).toEqual([]);
  });

  it("counts a switch in a conditional only in favour of the rules", () => {
    const maybeOff = conf(
      "RewriteEngine On",
      "<IfDefine MAINTENANCE>",
      "    RewriteEngine Off",
      "</IfDefine>",
      "RewriteRule ^/a$ /b [L]",
    );
    expect(run(id, maybeOff)).toEqual([]);
    const maybeOn = conf(
      "RewriteEngine Off",
      "<IfDefine REWRITE>",
      "    RewriteEngine On",
      "</IfDefine>",
      "RewriteRule ^/a$ /b [L]",
    );
    expect(run(id, maybeOn)).toEqual([]);
  });

  it("does not check rules the server never reads", () => {
    // The core module is part of every server, so this block is never read.
    const text = conf(
      "<IfModule !core.c>",
      "    RewriteRule ^/a$ /b [L]",
      "</IfModule>",
      "<Macro Redirect $from $to>",
      "    RewriteRule ^$from$ $to [R=301,L]",
      "</Macro>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("stays silent when the switch has no final value", () => {
    const variable = conf("RewriteEngine ${REWRITE}", "RewriteRule ^/a$ /b");
    expect(run(id, variable)).toEqual([]);
    const template = conf(
      "{{#if rewrite}}",
      "RewriteEngine {{state}}",
      "{{/if}}",
      "RewriteRule ^/a$ /b [L]",
    );
    expect(run(id, template)).toEqual([]);
  });

  it("stays silent when a macro that is used may switch the engine on", () => {
    const text = conf(
      "<Macro Rewriting>",
      "    RewriteEngine On",
      "</Macro>",
      "<VirtualHost *:80>",
      "    Use Rewriting",
      "    RewriteRule ^/a$ /b [L]",
      "</VirtualHost>",
    );
    expect(run(id, text)).toEqual([]);
    expect(run(id, text.replace("    Use Rewriting\n", ""))).toHaveLength(1);
  });

  it("lets a virtual host switch on the rules of a main-server <Directory>, unless the section says Off", () => {
    const text = conf(
      '<Directory "/srv/www/site">',
      "    RewriteRule ^a$ b [L]",
      "</Directory>",
      "<VirtualHost *:80>",
      "    RewriteEngine On",
      "</VirtualHost>",
    );
    expect(run(id, text)).toEqual([]);
    const off = text.replace(
      "    RewriteRule ^a$ b [L]",
      "    RewriteEngine Off\n    RewriteRule ^a$ b [L]",
    );
    expect(run(id, off).map(startOf)).toEqual(["3:5"]);
  });

  it("lets a <Location> switch on server-level rules, but not a <Directory>", () => {
    const location = conf(
      '<Location "/">',
      "    RewriteEngine On",
      "</Location>",
      "RewriteRule ^/a$ /b [L]",
    );
    expect(run(id, location)).toEqual([]);
    const directory = conf(
      '<Directory "/srv/www">',
      "    RewriteEngine On",
      "</Directory>",
      "RewriteRule ^/a$ /b [L]",
    );
    expect(run(id, directory).map(startOf)).toEqual(["4:1"]);
  });

  it("follows an inherit option into an overlapping section that says On", () => {
    const text = conf(
      '<Directory "/srv/www/site">',
      "    RewriteOptions InheritDown",
      "    RewriteRule ^a$ b [L]",
      '    <Files "*.php">',
      "        RewriteEngine On",
      "    </Files>",
      "</Directory>",
    );
    expect(run(id, text)).toEqual([]);
    const plain = text.replace("    RewriteOptions InheritDown\n", "");
    expect(run(id, plain).map(startOf)).toEqual(["2:5"]);
  });

  describe("in a fragment", () => {
    it("is information when the file has no RewriteEngine line at all", () => {
      const found = run(id, host, FRAGMENT);
      expect(found).toHaveLength(1);
      expect(found[0]!.severity).toBe("information");
      expect(found[0]!.message).toBe(
        'This file has no "RewriteEngine On" for this place. Unless another file has one, the server ignores this RewriteRule.',
      );
      expect(titles(found[0]!)).toHaveLength(1);
    });

    it("is a warning when the file switches the engine on elsewhere", () => {
      const text = conf(
        "<VirtualHost *:80>",
        "    RewriteEngine On",
        "    RewriteRule ^/a$ /b [L]",
        "</VirtualHost>",
        "<VirtualHost *:443>",
        "    RewriteRule ^/c$ /d [L]",
        "</VirtualHost>",
      );
      const found = run(id, text, FRAGMENT);
      expect(found.map(startOf)).toEqual(["6:5"]);
      expect(found[0]!.severity).toBe("warning");
    });

    it("is information when a file included around the rule may hold the switch", () => {
      const text = conf(
        "<VirtualHost *:80>",
        "    RewriteEngine On",
        "</VirtualHost>",
        "<VirtualHost *:443>",
        "    Include conf/common.conf",
        "    RewriteRule ^/c$ /d [L]",
        "</VirtualHost>",
      );
      expect(run(id, text, FRAGMENT)[0]!.severity).toBe("information");
    });

    it("keeps the warning for an Off in the same place, and lowers one from further out", () => {
      const same = conf("RewriteEngine Off", "RewriteRule ^/a$ /b [L]");
      expect(run(id, same, FRAGMENT)[0]!.severity).toBe("warning");
      const outer = conf(
        "RewriteEngine Off",
        "<VirtualHost *:80>",
        "    RewriteRule ^/a$ /b [L]",
        "</VirtualHost>",
      );
      const found = run(id, outer, FRAGMENT);
      expect(found[0]!.severity).toBe("information");
      expect(found[0]!.message).toBe(
        "RewriteEngine is Off on line 1. Unless another file sets it to On for this place, the server ignores this RewriteRule.",
      );
    });
  });

  it("treats a .htaccess file as a part of a larger configuration", () => {
    const bare = conf("RewriteRule ^ index.php [L]");
    const found = run(id, bare, HTACCESS);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("information");
    const usual = conf(
      "<IfModule mod_rewrite.c>",
      "    RewriteEngine On",
      "    RewriteRule ^ index.php [L]",
      "</IfModule>",
    );
    expect(run(id, usual, HTACCESS)).toEqual([]);
  });

  it("can be switched off or given another severity", () => {
    expect(run(id, host, { ...WHOLE, rules: { [id]: "off" } })).toEqual([]);
    const [finding] = run(id, host, { ...WHOLE, rules: { [id]: "error" } });
    expect(finding!.severity).toBe("error");
  });

  it("is silenced by a comment on the line before", () => {
    const text = host.replace(
      "    RewriteRule ^/old$",
      `    # httpd-lint: disable-next-line ${id}\n    RewriteRule ^/old$`,
    );
    expect(run(id, text)).toEqual([]);
  });
});

describe("rewrite-cond-without-rule", () => {
  const id = "rewrite-cond-without-rule";

  it("reports each condition after the last rule, on the directive name", () => {
    const text = conf(
      "RewriteEngine On",
      "RewriteCond %{HTTPS} !=on",
      "RewriteRule ^/a$ /b [L]",
      "RewriteCond %{HTTP_HOST} ^www\\.",
      "RewriteCond %{HTTPS} !=on",
    );
    const found = run(id, text);
    expect(found.map(startOf)).toEqual(["4:1", "5:1"]);
    expect(marked(text, found[0]!)).toBe("RewriteCond");
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      "No RewriteRule follows this RewriteCond at the top level of this file, so the server drops it. Put it right before the RewriteRule it belongs to, or remove it.",
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("names the section the condition stands in", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    RewriteEngine On",
      "    RewriteCond %{HTTPS} !=on",
      '    <directory "/srv/www/site">',
      "        RewriteCond %{REQUEST_FILENAME} !-f",
      "    </directory>",
      "</VirtualHost>",
    );
    const found = run(id, text);
    expect(found.map((finding) => finding.message.split(",")[0])).toEqual([
      "No RewriteRule follows this RewriteCond in this <VirtualHost>",
      "No RewriteRule follows this RewriteCond in this <Directory>",
    ]);
  });

  it("does not take a rule of another section as the rule of a condition", () => {
    const text = conf(
      "RewriteEngine On",
      "RewriteCond %{HTTP_HOST} ^www\\.",
      "<VirtualHost *:80>",
      "    RewriteRule ^ - [E=WWW:1]",
      "</VirtualHost>",
    );
    expect(run(id, text).map(startOf)).toEqual(["2:1"]);
  });

  it("looks through conditional sections", () => {
    const text = conf(
      "RewriteEngine On",
      "RewriteCond %{HTTPS} !=on",
      "<IfDefine REDIRECT>",
      "    RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]",
      "</IfDefine>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("stays silent when a later Include or Use in the same place may bring the rule", () => {
    const include = conf(
      "<VirtualHost *:80>",
      "    RewriteCond %{HTTPS} !=on",
      "    Include conf/rule.conf",
      "</VirtualHost>",
    );
    expect(run(id, include)).toEqual([]);
    const use = include.replace("Include conf/rule.conf", "Use ToHttps");
    expect(run(id, use)).toEqual([]);
    const before = conf(
      "<VirtualHost *:80>",
      "    Include conf/rule.conf",
      "    RewriteCond %{HTTPS} !=on",
      "</VirtualHost>",
    );
    expect(run(id, before).map(startOf)).toEqual(["3:5"]);
    const elsewhere = conf(
      "<VirtualHost *:80>",
      "    RewriteCond %{HTTPS} !=on",
      "</VirtualHost>",
      "Include conf/rule.conf",
    );
    expect(run(id, elsewhere).map(startOf)).toEqual(["2:5"]);
  });

  it("stays silent at the top level of a fragment, where the next file may go on", () => {
    const text = conf("RewriteEngine On", "RewriteCond %{HTTPS} !=on");
    expect(run(id, text, FRAGMENT)).toEqual([]);
    expect(run(id, text, WHOLE)).toHaveLength(1);
    const inHost = conf(
      "<VirtualHost *:80>",
      "    RewriteCond %{HTTPS} !=on",
      "</VirtualHost>",
    );
    expect(run(id, inHost, FRAGMENT)).toHaveLength(1);
  });

  it("reports the end of a .htaccess file", () => {
    const text = conf("RewriteEngine On", "RewriteCond %{HTTPS} !=on");
    const found = run(id, text, HTACCESS);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("RewriteCond in this file, so");
  });

  it("stays silent when template lines follow, which may turn into the rule", () => {
    const text = conf(
      "RewriteEngine On",
      "RewriteCond %{HTTPS} !=on",
      "{{> redirect-rule}}",
    );
    expect(run(id, text)).toEqual([]);
    expect(run(id, text, { ...WHOLE, templates: false })).toHaveLength(1);
  });

  it("can be switched off", () => {
    const text = conf("RewriteEngine On", "RewriteCond %{HTTPS} !=on");
    expect(run(id, text, { ...WHOLE, rules: { [id]: "off" } })).toEqual([]);
  });
});

describe("rewrite-pattern-leading-slash-in-directory", () => {
  const id = "rewrite-pattern-leading-slash-in-directory";

  it("underlines the ^/ and says what to write", () => {
    const text = inDirectory("RewriteRule ^/old\\.html$ new.html [L]");
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(marked(text, found[0]!)).toBe("^/");
    expect(startOf(found[0]!)).toBe("3:17");
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      'In <Directory> the server removes the directory path, slash included, before it tests the pattern, so "^/old\\.html$" never matches. Write "^old\\.html$".',
    );
  });

  it("fixes the pattern by removing the slash", () => {
    const text = inDirectory("RewriteRule ^/old\\.html$ new.html [L]");
    const [finding] = run(id, text);
    expect(titles(finding!)).toEqual(['Remove the "/" after "^"']);
    const fixed = apply(text, finding!.fixes![0]!);
    expect(fixed).toBe(inDirectory("RewriteRule ^old\\.html$ new.html [L]"));
    expect(run(id, fixed)).toEqual([]);
  });

  it("handles a negated and quoted pattern", () => {
    const text = inDirectory('RewriteRule "!^/static/" index.html [L]');
    const [finding] = run(id, text);
    expect(marked(text, finding!)).toBe("^/");
    expect(startOf(finding!)).toBe("3:19");
    expect(finding!.message).toBe(
      'In <Directory> the server removes the directory path, slash included, before it tests the pattern, so "^/static/" never matches and this rule runs for every request. Write "!^static/".',
    );
    expect(apply(text, finding!.fixes![0]!)).toBe(
      inDirectory('RewriteRule "!^static/" index.html [L]'),
    );
  });

  it("finds the pattern on a continued line", () => {
    const text = inDirectory(
      "RewriteRule ^/api/(.*)$ \\",
      "    api.php?path=$1 [L,QSA]",
    );
    const [finding] = run(id, text);
    expect(marked(text, finding!)).toBe("^/");
    expect(apply(text, finding!.fixes![0]!)).toContain(
      "RewriteRule ^api/(.*)$ \\\n",
    );
  });

  it("reports the top level of a .htaccess file", () => {
    const text = conf("RewriteEngine On", "RewriteRule ^/old$ new [L]");
    const found = run(id, text, HTACCESS);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("In a .htaccess file the server");
    expect(run(id, text, WHOLE)).toEqual([]);
  });

  it("reads the path of the section through a Define", () => {
    const text = conf(
      "Define SITE /srv/www/site",
      "<Directory ${SITE}>",
      "    RewriteRule ^/old$ new [L]",
      "</Directory>",
    );
    expect(run(id, text)).toHaveLength(1);
  });

  it.each([
    ["an optional slash", "RewriteRule ^/?old$ new [L]"],
    ["zero or more slashes", "RewriteRule ^/*old$ new [L]"],
    ["a counted slash that may be absent", "RewriteRule ^/{0,1}old$ new [L]"],
    ["another way to match", "RewriteRule ^/old$|^older$ new [L]"],
    ["no anchor", "RewriteRule /old$ new [L]"],
    ["a pattern without a final value", "RewriteRule ^/${PREFIX}old$ new [L]"],
  ])("leaves %s alone", (_why, rule) => {
    expect(run(id, inDirectory(rule))).toEqual([]);
  });

  it("does not take a | inside a group or a character class as another way to match", () => {
    expect(run(id, inDirectory("RewriteRule ^/(a|b)$ c [L]"))).toHaveLength(1);
    expect(run(id, inDirectory("RewriteRule ^/[a|b]$ c [L]"))).toHaveLength(1);
    expect(run(id, inDirectory("RewriteRule ^/a\\|b$ c [L]"))).toHaveLength(1);
  });

  it.each([
    [
      "<DirectoryMatch>",
      '<DirectoryMatch "^/srv/www/(a|b)">',
      "</DirectoryMatch>",
    ],
    ["<Directory ~>", '<Directory ~ "^/srv/www/(a|b)">', "</Directory>"],
    ["a wildcard path", '<Directory "/srv/www/*/public">', "</Directory>"],
    [
      "a path that is not defined",
      '<Directory "${DOCROOT}/site">',
      "</Directory>",
    ],
    ["<Location>", '<Location "/site">', "</Location>"],
  ])("leaves %s alone, where the path is not removed", (_why, open, close) => {
    const text = conf(open, "    RewriteRule ^/old$ new [L]", close);
    expect(run(id, text)).toEqual([]);
  });

  it("leaves a section nested in the <Directory> to the rule about those sections", () => {
    const text = inDirectory(
      '<Files "*.php">',
      "    RewriteRule ^/srv/www/site/a\\.php$ - [F]",
      "</Files>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("stays silent on a template tag in the pattern", () => {
    const text = conf(
      "{{#each sites}}",
      '<Directory "/srv/www/site">',
      "    RewriteRule ^/{{old}}$ new [L]",
      "    RewriteRule ^/fixed$ new [L]",
      "</Directory>",
      "{{/each}}",
    );
    expect(run(id, text).map(startOf)).toEqual(["4:17"]);
  });

  it("can be switched off", () => {
    const text = inDirectory("RewriteRule ^/old$ new [L]");
    expect(run(id, text, { ...WHOLE, rules: { [id]: "off" } })).toEqual([]);
  });
});

describe("rewrite-pattern-leading-slash-in-directory and the URL of the directory", () => {
  const id = "rewrite-pattern-leading-slash-in-directory";
  const APP = "/srv/www/app";
  const START =
    "In <Directory> the server removes the directory path, slash included, before it tests the pattern, so ";
  const NEUTRAL =
    "If the pattern starts with the URL of this directory, leave that part out too.";

  const only = (text: string, options: LintOptions = WHOLE): Diagnostic => {
    const found = run(id, text, options);
    expect(found).toHaveLength(1);
    return found[0]!;
  };

  it("names the URL of the alias, and offers no fix", () => {
    const pattern = "^/handbook/v1(/)?(.*)$";
    const text = conf(`Alias /handbook/v1 ${APP}`, ...section(APP, pattern));
    const finding = only(text);
    expect(marked(text, finding)).toBe("^/");
    expect(finding.severity).toBe("warning");
    expect(finding.message).toBe(
      START +
        `"${pattern}" never matches. "/handbook/v1" is the URL of this directory (Alias on line 1) and is removed too. Match only what comes after it, or remove the rule.`,
    );
    expect(finding.fixes ?? []).toEqual([]);
  });

  it("does not advise to remove a negated rule, which runs for every request", () => {
    const text = conf(`Alias /app ${APP}`, ...section(APP, "!^/app/static/"));
    const finding = only(text);
    expect(finding.message).toBe(
      START +
        '"^/app/static/" never matches and this rule runs for every request. "/app" is the URL of this directory (Alias on line 1) and is removed too. Match only what comes after it.',
    );
    expect(finding.fixes ?? []).toEqual([]);
  });

  it.each([
    ["a slash at both ends", ["Alias /app/ /srv/www/app/"], "^/app/x"],
    ["a slash after the folder", ["Alias /app /srv/www/app/"], "^/app/x"],
    ["ScriptAlias", ["ScriptAlias /app /srv/www/app"], "^/app/x"],
    ["the first of two aliases", ["Alias /app D", "Alias /b D"], "^/app/x"],
    ["the second of two aliases", ["Alias /b D", "Alias /app D"], "^/app/x"],
    ["a parent of the directory", ["Alias /w /srv/www"], "^/w/app/x"],
    ["a Define", ["Define R /srv/www", "Alias /app ${R}/app"], "^/app/x"],
    ["the document root", ["DocumentRoot /srv/www"], "^/app/x"],
    ["escaped slashes", ["Alias /app D"], "^/app\\/x"],
    ["escaped dots", ["Alias /app/v1.2 D"], "^/app/v1\\.2/x"],
    ["a dot in the URL", ["Alias /v1.0 D"], "^/v1.0/old$"],
    ["a dot later in the URL", ["Alias /api/v1.2 D"], "^/api/v1.2(/)?(.*)$"],
    ["the URL alone", ["Alias /app D"], "^/app$"],
    ["an optional slash", ["Alias /app D"], "^/app/?$"],
    ["anything after the URL", ["Alias /app D"], "^/app(.*)$"],
    ["several slashes", ["Alias /app D"], "^/+app/x"],
    [
      "a test for mod_alias",
      ["<IfModule alias_module>", "Alias /app D", "</IfModule>"],
      "^/app/x",
    ],
  ])("sees the URL through %s", (_what, lines, pattern) => {
    const text = conf(
      ...lines.map((line) => line.replace(/ D$/, " " + APP)),
      ...section(APP, pattern),
    );
    const finding = only(text);
    expect(finding.message).toMatch(
      /is the URL of this directory \(\w+ on line \d\) and is removed too\./,
    );
    expect(finding.fixes ?? []).toEqual([]);
  });

  it("compares without case only with NC", () => {
    const alias = `Alias /app ${APP}`;
    const text = conf(alias, ...section(APP, "^/App/x"));
    expect(only(text).message).toContain('as in "^App/x". ' + NEUTRAL);
    const folded = text.replace("[L]", "[L,NC]");
    expect(only(folded).message).toContain('"/app" is the URL of this');
  });

  it("says so when the pattern has only the first part of the URL", () => {
    const text = conf(
      `Alias /handbook/v1 ${APP}`,
      ...section(APP, "^/handbook/(.*)$"),
    );
    const finding = only(text);
    expect(finding.message).toContain(
      '"/handbook" is the start of "/handbook/v1", the URL of this directory (Alias on line 1), and is removed too. Match only what comes after that URL, or remove the rule.',
    );
    expect(finding.fixes ?? []).toEqual([]);
  });

  it("names the path of the directory when the pattern repeats it", () => {
    const finding = only(conf(...section(APP, "^/srv/www/app/old$")));
    expect(finding.message).toContain(
      '"/srv/www/app" is the path of this directory and is removed too.',
    );
    expect(finding.fixes ?? []).toEqual([]);
  });

  it.each([
    [
      "an alias",
      "Alias /shop /srv/www/site/apps/v1.2",
      "^/shop/(.*)$",
      '"/shop" leads to "apps/v1.2" in this directory (Alias on line 1), so the tested path starts with "apps/v1.2". Write "^apps/v1\\.2/(.*)$".',
    ],
    [
      "the document root",
      "DocumentRoot /srv/www/site/public",
      "!^/old\\.html$",
      '"/" leads to "public" in this directory (DocumentRoot on line 1), so the tested path starts with "public". Write "!^public/old\\.html$".',
    ],
  ])(
    "gives the folder when %s leads below the directory",
    (_what, line, pattern, message) => {
      const finding = only(conf(line, ...section("/srv/www/site", pattern)));
      expect(finding.message).toContain(message);
      expect(finding.fixes ?? []).toEqual([]);
    },
  );

  it.each([
    [
      "the directory is the document root",
      ["DocumentRoot /srv/www/site"],
      "/srv/www/site",
      "^/site/x",
      "^site/x",
    ],
    [
      "the URL is that of the directory or another alias",
      ["DocumentRoot /srv/www/app", "Alias /v /srv/www/app"],
      APP,
      "^/(blog|news)/x",
      "^(blog|news)/x",
    ],
    [
      "a dot in a file name follows the URL of a folder below",
      ["DocumentRoot /srv/www/site", "Alias /app /srv/www/site/apps/one"],
      "/srv/www/site",
      "^/app.html$",
      "^app.html$",
    ],
    [
      "the alias has the same path below the directory",
      ["Alias /app /srv/www/site/app"],
      "/srv/www/site",
      "^/app/x",
      "^app/x",
    ],
  ])("keeps its advice when %s", (_what, lines, path, pattern, better) => {
    const finding = only(conf(...lines, ...section(path, pattern)));
    expect(finding.message).toBe(
      START + `"${pattern}" never matches. Write "${better}".`,
    );
    expect(finding.fixes).toHaveLength(1);
  });

  it("does not count an alias of another virtual host", () => {
    const rule = section("/srv/www/one", "^/app/x");
    const alias = "Alias /app /srv/www/one";
    const apart = conf(...host80(alias), ...host80(...rule));
    expect(only(apart).message).toContain('Write "^app/x".');
    expect(only(conf(...host80(alias, ...rule))).message).toContain(
      "is the URL of this directory",
    );
    // The main server's alias and section serve the hosts too.
    expect(only(conf(alias, ...host80(...rule))).message).toContain(
      "is the URL of this directory (Alias on line 1)",
    );
    expect(only(conf(...host80(alias), ...rule)).message).toContain(
      "is the URL of this directory (Alias on line 2)",
    );
  });

  it("takes the first alias that fits, those of the virtual host before the main server's", () => {
    const rule = section(APP, "^/app/v1/x");
    const taken = conf(
      "Alias /app /srv/www/other",
      `Alias /app/v1 ${APP}`,
      ...rule,
    );
    expect(only(taken).message).not.toContain("is the URL");
    const host = conf(
      "Alias /app /srv/www/other",
      "<VirtualHost *:80>",
      `Alias /app/v1 ${APP}`,
      ...rule,
      "</VirtualHost>",
    );
    expect(only(host).message).toContain("is the URL of this directory");
  });

  it.each([
    [
      "one host has it as the document root and another behind an alias",
      [
        "<VirtualHost *:80>",
        "Alias /app D",
        "</VirtualHost>",
        "<VirtualHost *:81>",
        "DocumentRoot D",
        "</VirtualHost>",
      ],
      "^/app/x",
    ],
    ["an AliasMatch leads here", ["AliasMatch ^/v/(.*) D/$1"], "^/v/x"],
    [
      "the alias has a value that is not known",
      ["Alias /v ${NONE}/app"],
      "^/app/x",
    ],
    [
      "the alias may be skipped",
      ["<IfDefine EXTRA>", "Alias /v D", "</IfDefine>"],
      "^/v/x",
    ],
    ["the path ends the same way", [], "^/app/x"],
    [
      "only part of a segment is written",
      ["Alias /handbook D"],
      "^/on[a-z]+/x",
    ],
    ["the URL is in a group", ["Alias /v D"], "^/(v|w)/x"],
    ["the URL is last in a group", ["Alias /v D"], "^/(w|v)/x"],
    ["a class may be the URL", ["Alias /v D"], "^/[a-z]+/x"],
    ["a class may be a part of the URL", ["Alias /v D"], "^/[Vv]/x"],
    ["a group takes any name", ["Alias /v D"], "^/([^/]+)/x"],
    ["a class may be the folder", ["DocumentRoot /srv/www"], "^/[a-z]+/x"],
    [
      "one of two URLs is last in a group",
      ["DocumentRoot D", "Alias /v D"],
      "^/(w|v)/x",
    ],
    ["only another URL leads here", ["Alias /app D"], "^/old$"],
    ["the URL is only the start of a word", ["Alias /app D"], "^/apple$"],
    ["the URL is the start of a file name", ["Alias /app D"], "^/app.html$"],
    ["a dot may be a slash", ["Alias /app D"], "^/app.?html$"],
    [
      "the URL leads to a folder beside this one",
      ["DocumentRoot /srv/www"],
      "^/news/x",
    ],
    [
      "the URL leads to another folder below the alias",
      ["Alias /w /srv/www"],
      "^/w/other/x",
    ],
    [
      "an alias before this one takes the URL",
      ["Alias /a /srv/www/site", "Alias /a/b D"],
      "^/a/b/x",
    ],
  ])("words its advice for both cases when %s", (_what, lines, pattern) => {
    const text = conf(
      ...lines.map((line) => line.replace(/ D(?=$|\/)/, " " + APP)),
      ...section(APP, pattern),
    );
    const finding = only(text);
    expect(finding.message).toBe(
      START +
        `"${pattern}" never matches. Match the file path below this directory, as in "^${pattern.slice(2)}". ${NEUTRAL}`,
    );
    expect(finding.fixes?.map((fix) => fix.applicability)).toEqual(["manual"]);
  });

  it("does not promise a folder when a directory below may run the rule", () => {
    const text = conf(
      "DocumentRoot /srv/www/site/public",
      ...section("/srv/www/site", "^/old$"),
      "<Directory /srv/www/site/public>",
      "    RewriteOptions Inherit",
      "</Directory>",
    );
    expect(only(text).message).toContain(NEUTRAL);
  });

  describe("when a directory below has rewrite lines", () => {
    const root = "DocumentRoot /srv/www/site/public";
    const upper = section("/srv/www/site", "^/old$");

    it.each([
      ["the target folder", directoryWith("/srv/www/site/public")],
      [
        "a line without a rule",
        directoryWith("/srv/www/site/public", "RewriteBase /"),
      ],
      ["a folder with a wildcard", directoryWith("/srv/www/site/*")],
      ["a folder further down", directoryWith("/srv/www/site/public/old")],
    ])("does not promise that the rule runs, with %s", (_what, lines) => {
      const finding = only(conf(root, ...upper, ...lines));
      expect(finding.message).toContain(`as in "^old$". ${NEUTRAL}`);
    });

    it.each([
      ["a folder beside the way", directoryWith("/srv/www/site/other")],
      [
        "another folder below the target",
        directoryWith("/srv/www/site/public/blog"),
      ],
      [
        "no rewrite lines",
        directoryWith("/srv/www/site/public", "Options None"),
      ],
    ])("still names the folder, with %s", (_what, lines) => {
      const finding = only(conf(root, ...upper, ...lines));
      expect(finding.message).toContain('Write "^public/old$".');
    });

    it("does not count a section of another virtual host", () => {
      const text = conf(
        ...host80(root, ...upper),
        ...host80(...directoryWith("/srv/www/site/public")),
      );
      expect(only(text).message).toContain('Write "^public/old$".');
    });
  });

  it("reads a dot in the URL as a dot when an alias leads below", () => {
    const text = conf(
      "DocumentRoot /srv/www/site/public",
      "Alias /v1.0 /srv/www/site/one",
      ...section("/srv/www/site", "^/v1.0/x$"),
    );
    expect(only(text).message).toContain(
      '"/v1.0" leads to "one" in this directory (Alias on line 2), so the tested path starts with "one". Write "^one/x$".',
    );
  });

  it("reads a dot in the folder name as a dot", () => {
    const path = "/srv/www/site/v1.0";
    const rule = section(path, "^/v1.0/x");
    const root = conf("DocumentRoot /srv/www/site", ...rule);
    expect(only(root).message).toContain('"/v1.0" is the URL of this');
    expect(only(conf(...rule)).message).toContain(NEUTRAL);
  });

  it("keeps the message and the fix in a .htaccess file", () => {
    const finding = only(conf("RewriteRule ^/app/x y [L]"), HTACCESS);
    expect(finding.message).toContain('never matches. Write "^app/x".');
    expect(finding.fixes).toHaveLength(1);
  });

  it("stays fast with many aliases, sections and hosts", () => {
    const lines: string[] = [];
    for (let i = 0; i < 5000; i++) {
      lines.push(`Alias /app${i} /srv/www/app${i}`);
      lines.push(...section(`/srv/www/app${i}`, `^/app${i}/x`));
    }
    for (let i = 0; i < 90; i++) {
      lines.push("<VirtualHost *:80>", `DocumentRoot /srv/www/h${i}`);
      lines.push("</VirtualHost>");
    }
    const text = conf(...lines);
    const started = cpuMs();
    const found = run(id, text);
    expect(cpuMs() - started).toBeLessThan(8000);
    expect(found).toHaveLength(5000);
    expect(found[4999]!.message).toContain('"/app4999" is the URL');
  });
});

describe("rewrite-pattern-no-leading-slash-at-server-level", () => {
  const id = "rewrite-pattern-no-leading-slash-at-server-level";

  it("underlines the ^ and the first character, and says what to write", () => {
    const text = atTop("RewriteRule ^old\\.html$ /new.html [R=301,L]");
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(marked(text, found[0]!)).toBe("^o");
    expect(startOf(found[0]!)).toBe("2:13");
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      'At server level the path a RewriteRule tests starts with "/", so "^old\\.html$" never matches. Write "^/old\\.html$".',
    );
  });

  it("fixes the pattern by adding the slash", () => {
    const text = atTop("RewriteRule ^old\\.html$ /new.html [R=301,L]");
    const [finding] = run(id, text);
    expect(titles(finding!)).toEqual(['Add "/" after "^"']);
    const fixed = apply(text, finding!.fixes![0]!);
    expect(fixed).toBe(atTop("RewriteRule ^/old\\.html$ /new.html [R=301,L]"));
    expect(run(id, fixed)).toEqual([]);
  });

  it("takes an escaped character as one piece", () => {
    const text = atTop("RewriteRule ^\\.well-known/(.*)$ /wk/$1 [L]");
    const [finding] = run(id, text);
    expect(marked(text, finding!)).toBe("^\\.");
    expect(apply(text, finding!.fixes![0]!)).toBe(
      atTop("RewriteRule ^/\\.well-known/(.*)$ /wk/$1 [L]"),
    );
  });

  it("says that a negated pattern makes the rule run always", () => {
    const text = atTop("RewriteRule !^static/ /index.html [L]");
    const [finding] = run(id, text);
    expect(marked(text, finding!)).toBe("^s");
    expect(finding!.message).toBe(
      'At server level the path a RewriteRule tests starts with "/", so "^static/" never matches and this rule runs for every request. Write "!^/static/".',
    );
    expect(apply(text, finding!.fixes![0]!)).toBe(
      atTop("RewriteRule !^/static/ /index.html [L]"),
    );
  });

  it("cuts a long pattern in the message", () => {
    const pattern = "^downloads/" + "x".repeat(60) + "$";
    const [finding] = run(id, atTop(`RewriteRule ${pattern} /d [L]`));
    expect(finding!.message).toContain(
      `so "${pattern.slice(0, 45)}..." never matches.`,
    );
  });

  it.each([
    ["a slash", "^/old$"],
    ["an escaped slash", "^\\/old$"],
    ["a group", "^(old|new)$"],
    ["any character", "^.well-known"],
    ["a character class", "^[a-z]+$"],
    ["a class escape", "^\\d+$"],
    ["an empty path", "^$"],
    ["everything", "^"],
    ["no anchor", "old$"],
    ["an optional first character", "^a?/old$"],
    ["a first character that may repeat zero times", "^a*/old$"],
    ["another way to match", "^old$|^/older$"],
    ["a pattern without a final value", "^${PREFIX}/old$"],
  ])("leaves a pattern that starts with %s alone", (_why, pattern) => {
    expect(run(id, atTop(`RewriteRule ${pattern} /new [L]`))).toEqual([]);
  });

  it("checks a virtual host, and no directory context", () => {
    const host = conf(
      "<VirtualHost *:80>",
      "    RewriteEngine On",
      "    <IfModule mod_rewrite.c>",
      "        RewriteRule ^api/(.*)$ /api.php?path=$1 [L]",
      "    </IfModule>",
      '    <Directory "/srv/www/site">',
      "        RewriteRule ^api/(.*)$ api.php?path=$1 [L]",
      "    </Directory>",
      '    <If "true">',
      "        RewriteRule ^api/(.*)$ api.php?path=$1 [L]",
      "    </If>",
      "</VirtualHost>",
    );
    expect(run(id, host).map(startOf)).toEqual(["4:21"]);
    const htaccess = atTop("RewriteRule ^index\\.php$ - [L]");
    expect(run(id, htaccess, HTACCESS)).toEqual([]);
  });

  it("stays silent where the tested text may be a whole URL", () => {
    const rule = "RewriteRule ^http://old\\.example\\.com/ - [F]";
    expect(run(id, atTop("ProxyRequests On", rule))).toEqual([]);
    expect(run(id, atTop("ProxyRequests Off", rule))).toHaveLength(1);
    expect(run(id, atTop("RewriteOptions AllowAnyURI", rule))).toEqual([]);
  });

  describe("in a fragment", () => {
    const rule = "RewriteRule ^index\\.php$ - [L]";

    it("stays silent at the top level, which may be read inside a <Directory>", () => {
      expect(run(id, atTop(rule), FRAGMENT)).toEqual([]);
    });

    it("reports inside a virtual host", () => {
      const text = conf("<VirtualHost *:80>", "    " + rule, "</VirtualHost>");
      expect(run(id, text, FRAGMENT)).toHaveLength(1);
    });

    it("reports at the top level when the file holds something only a server level can hold", () => {
      const withHost = conf(rule, "<VirtualHost *:80>", "</VirtualHost>");
      expect(run(id, withHost, FRAGMENT)).toHaveLength(1);
      const withMap = conf("RewriteMap lower int:tolower", rule);
      expect(run(id, withMap, FRAGMENT)).toHaveLength(1);
      const skipped = conf(
        "<IfModule !core.c>",
        "    ServerAdmin admin@example.com",
        "</IfModule>",
        rule,
      );
      expect(run(id, skipped, FRAGMENT)).toEqual([]);
    });
  });

  it("can be switched off", () => {
    const text = atTop("RewriteRule ^old$ /new [L]");
    expect(run(id, text, { ...WHOLE, rules: { [id]: "off" } })).toEqual([]);
  });
});

describe("rewrite-request-filename-at-server-level", () => {
  const id = "rewrite-request-filename-at-server-level";

  const front = conf(
    "RewriteEngine On",
    "RewriteCond %{REQUEST_FILENAME} !-f",
    "RewriteCond %{REQUEST_FILENAME} !-d",
    "RewriteRule ^ /index.html [L]",
  );

  it("underlines the tested variable of each condition", () => {
    const found = run(id, front);
    expect(found.map(startOf)).toEqual(["2:13", "3:13"]);
    expect(marked(front, found[0]!)).toBe("%{REQUEST_FILENAME}");
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      'At server level %{REQUEST_FILENAME} still holds the URL path, not a file path, so "!-f" is true for every request. Test %{DOCUMENT_ROOT}%{REQUEST_URI}, or %{LA-U:REQUEST_FILENAME} when an Alias maps the URL.',
    );
  });

  it("says false for a test that is not negated, and keeps the name as written", () => {
    const text = conf(
      "RewriteEngine On",
      "RewriteCond %{script_filename} -d",
      "RewriteRule ^ - [L]",
    );
    const [finding] = run(id, text);
    expect(finding!.message).toContain(
      'At server level %{script_filename} still holds the URL path, not a file path, so "-d" is false for every request.',
    );
  });

  it("offers both replacements when no directive maps URLs elsewhere", () => {
    const [finding] = run(id, front);
    expect(titles(finding!)).toEqual([
      "Test %{DOCUMENT_ROOT}%{REQUEST_URI}",
      "Test %{LA-U:REQUEST_FILENAME} (the server looks the file up first)",
    ]);
    const first = apply(front, finding!.fixes![0]!);
    expect(first).toContain(
      "RewriteCond %{DOCUMENT_ROOT}%{REQUEST_URI} !-f\nRewriteCond %{REQUEST_FILENAME} !-d\n",
    );
    const second = apply(front, finding!.fixes![1]!);
    expect(second).toContain("RewriteCond %{LA-U:REQUEST_FILENAME} !-f\n");
    expect(run(id, second).map(startOf)).toEqual(["3:13"]);
  });

  it("offers only the look-ahead when the document root may be the wrong place", () => {
    const alias = front + 'Alias "/static" "/srv/static"\n';
    expect(titles(run(id, alias)[0]!)).toEqual([
      "Test %{LA-U:REQUEST_FILENAME} (the server looks the file up first)",
    ]);
    const host = conf(
      "<VirtualHost *:80>",
      "    RewriteCond %{REQUEST_FILENAME} !-f",
      "    RewriteRule ^ /index.html [L]",
      "</VirtualHost>",
    );
    expect(titles(run(id, host, FRAGMENT)[0]!)).toHaveLength(1);
  });

  it("replaces the text inside quotes", () => {
    const text = conf(
      "RewriteEngine On",
      'RewriteCond "%{REQUEST_FILENAME}" !-f',
      "RewriteRule ^ /index.html [L]",
    );
    const [finding] = run(id, text);
    expect(startOf(finding!)).toBe("2:14");
    expect(apply(text, finding!.fixes![0]!)).toContain(
      'RewriteCond "%{DOCUMENT_ROOT}%{REQUEST_URI}" !-f',
    );
  });

  it.each(["-f", "-d", "-s", "-l", "-L", "-h", "-F", "-x", "!-s"])(
    "reports the file test %s",
    (test) => {
      const text = conf(
        "RewriteEngine On",
        `RewriteCond %{REQUEST_FILENAME} ${test}`,
        "RewriteRule ^ - [L]",
      );
      expect(run(id, text)).toHaveLength(1);
    },
  );

  it.each([
    ["a URL lookup", "%{REQUEST_FILENAME} -U"],
    ["a regular expression", "%{REQUEST_FILENAME} \\.php$"],
    ["a string comparison", "%{REQUEST_FILENAME} =/index.html"],
    ["a test with the wrong case", "%{REQUEST_FILENAME} -D"],
    ["a longer test string", "%{REQUEST_FILENAME}.gz -s"],
    ["the document root form", "%{DOCUMENT_ROOT}%{REQUEST_URI} -f"],
    ["the look-ahead form", "%{LA-U:REQUEST_FILENAME} -f"],
    ["an expression", 'expr "-f %{REQUEST_FILENAME}"'],
  ])("leaves %s alone", (_why, args) => {
    const text = conf(
      "RewriteEngine On",
      `RewriteCond ${args}`,
      "RewriteRule ^ - [L]",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("stays silent after a rule that may have rewritten the path to a file path", () => {
    const text = conf(
      "RewriteEngine On",
      "RewriteCond %{REQUEST_FILENAME} !-f",
      "RewriteRule ^/a$ - [E=A:1]",
      "RewriteRule ^/old$ /new [R=301,L]",
      "RewriteCond %{REQUEST_FILENAME} !-f",
      "RewriteRule ^/(.*)$ /srv/www/site/$1",
      "RewriteCond %{REQUEST_FILENAME} !-f",
      "RewriteRule ^ /srv/www/site/index.html [L]",
    );
    expect(run(id, text).map(startOf)).toEqual(["2:13", "5:13"]);
  });

  it("keeps the lists of two virtual hosts apart", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    RewriteEngine On",
      "    RewriteRule ^/(.*)$ /srv/www/a/$1",
      "</VirtualHost>",
      "<VirtualHost *:81>",
      "    RewriteEngine On",
      "    RewriteCond %{REQUEST_FILENAME} !-f",
      "    RewriteRule ^ /index.html [L]",
      "</VirtualHost>",
    );
    expect(run(id, text).map(startOf)).toEqual(["7:17"]);
  });

  it("leaves directory contexts alone", () => {
    const cond = "RewriteCond %{REQUEST_FILENAME} !-f";
    const rule = "RewriteRule ^ index.html [L]";
    expect(
      run(id, conf('<Directory "/srv/www/site">', cond, rule, "</Directory>")),
    ).toEqual([]);
    expect(run(id, conf('<If "true">', cond, rule, "</If>"))).toEqual([]);
    expect(run(id, conf(cond, rule), HTACCESS)).toEqual([]);
  });

  it("stays silent at the top level of a fragment, which may be read inside a <Directory>", () => {
    const text = conf(
      "RewriteEngine On",
      "RewriteCond %{REQUEST_FILENAME} !-f",
      "RewriteRule ^ index.html [L]",
    );
    expect(run(id, text, FRAGMENT)).toEqual([]);
  });

  it("stays silent when the test has no final value", () => {
    const text = conf(
      "{{#if spa}}",
      "RewriteEngine On",
      "RewriteCond %{REQUEST_FILENAME} {{test}}",
      "RewriteRule ^ /index.html [L]",
      "{{/if}}",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("can be switched off", () => {
    expect(run(id, front, { ...WHOLE, rules: { [id]: "off" } })).toEqual([]);
  });
});

describe("rewrite-rules-dropped-by-nested-section", () => {
  const id = "rewrite-rules-dropped-by-nested-section";

  it("reports the first mod_rewrite line of the child and names the parent", () => {
    const text = pair([
      "Require all granted",
      "RewriteBase /app",
      "RewriteRule ^ index.html [L]",
    ]);
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(marked(text, found[0]!)).toBe("RewriteBase");
    expect(startOf(found[0]!)).toBe("7:5");
    expect(found[0]!.severity).toBe("information");
    expect(found[0]!.message).toBe(
      'The mod_rewrite lines in this section replace the rules of <Directory "/srv/www/site"> (line 1), so those rules do not run below "/srv/www/site/app". Add "RewriteOptions Inherit" here if they should.',
    );
    // With Inherit the parent's rules are tested against paths below the
    // child, which is not always what the writer wants, so nothing is offered.
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("is a warning when the child has no rule to put in their place", () => {
    for (const line of ["RewriteEngine On", "RewriteBase /app"]) {
      expect(run(id, pair([line])).map((d) => d.severity)).toEqual(["warning"]);
    }
  });

  it.each([
    ["no mod_rewrite line in the child", ["Require all granted"], []],
    [
      "Inherit in the child",
      ["RewriteOptions Inherit", "RewriteEngine On"],
      [],
    ],
    [
      "InheritBefore in the child",
      ["RewriteOptions inheritbefore", "RewriteEngine On"],
      [],
    ],
    [
      "InheritDown in the parent",
      ["RewriteEngine On"],
      ["RewriteOptions InheritDown"],
    ],
    [
      "InheritDownBefore in the parent",
      ["RewriteEngine On"],
      ["RewriteOptions InheritDownBefore"],
    ],
    ["the engine switched off in the child", ["RewriteEngine Off"], []],
    [
      "options without a final value",
      ["RewriteOptions ${OPTIONS}", "RewriteEngine On"],
      [],
    ],
  ])("stays silent with %s", (_why, child, parent) => {
    expect(run(id, pair(child, parent))).toEqual([]);
  });

  it("reports options that do not inherit", () => {
    const text = pair(["RewriteOptions AllowNoSlash"]);
    expect(run(id, text).map(startOf)).toEqual(["6:5"]);
  });

  it("stays silent when an inherit option at server level reaches the child", () => {
    const text = "RewriteOptions Inherit\n" + pair(["RewriteEngine On"]);
    expect(run(id, text)).toEqual([]);
  });

  it("blames the nearest parent that has mod_rewrite lines", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "    RewriteEngine On",
      "    RewriteRule \\.bak$ - [F]",
      "</Directory>",
      '<Directory "/srv/www/site">',
      "    Require all granted",
      "</Directory>",
      '<Directory "/srv/www/site/app">',
      "    RewriteEngine On",
      "</Directory>",
      '<Directory "/srv/www/site/app/admin">',
      "    RewriteBase /admin",
      "</Directory>",
    );
    const found = run(id, text);
    // The section in the middle has no rules left to lose below it.
    expect(found.map(startOf)).toEqual(["9:5"]);
    expect(found[0]!.message).toContain(
      'rules of <Directory "/srv/www"> (line 1)',
    );
  });

  it("compares paths by whole segments and ignores a trailing slash", () => {
    const sibling = conf(
      '<Directory "/srv/www/site">',
      "    RewriteRule ^a$ b [L]",
      "</Directory>",
      '<Directory "/srv/www/site-old">',
      "    RewriteEngine On",
      "</Directory>",
    );
    expect(run(id, sibling)).toEqual([]);
    const same = sibling.replace("/srv/www/site-old", "/srv/www/site/");
    expect(run(id, same)).toEqual([]);
    const child = sibling.replace("/srv/www/site-old", "/srv/www/site/old/");
    expect(run(id, child)).toHaveLength(1);
  });

  it("does not depend on which section is written first", () => {
    const text = conf(
      '<Directory "/srv/www/site/app">',
      "    RewriteEngine On",
      "</Directory>",
      '<Directory "/srv/www/site">',
      "    RewriteRule ^a$ b [L]",
      "</Directory>",
    );
    expect(run(id, text).map(startOf)).toEqual(["2:5"]);
  });

  it("knows which sections serve the same requests across virtual hosts", () => {
    // Two virtual hosts never serve the same request.
    expect(run(id, twoHosts("*:80", "*:81"))).toEqual([]);
    const childInMain = conf(
      "<VirtualHost *:80>",
      '    <Directory "/srv/www/site">',
      "        RewriteRule ^a$ b [L]",
      "    </Directory>",
      "</VirtualHost>",
      '<Directory "/srv/www/site/app">',
      "    RewriteEngine On",
      "</Directory>",
    );
    expect(run(id, childInMain).map(startOf)).toEqual(["7:5"]);
  });

  it.each([
    ["a wildcard", '<Directory "/srv/www/*/app">'],
    ["a regular expression", '<Directory ~ "^/srv/www/site/app">'],
    ["a path that is not defined", '<Directory "${SITE}/app">'],
    ["a template tag", '<Directory "/srv/www/site/{{name}}">'],
  ])("leaves a child whose path is %s alone", (_why, open) => {
    const text = conf(
      "{{#if x}}{{/if}}",
      '<Directory "/srv/www/site">',
      "    RewriteRule ^a$ b [L]",
      "</Directory>",
      open,
      "    RewriteEngine On",
      "</Directory>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("can be switched off", () => {
    const text = pair(["RewriteEngine On"]);
    expect(run(id, text)).toHaveLength(1);
    expect(run(id, text, { ...WHOLE, rules: { [id]: "off" } })).toEqual([]);
  });
});

describe("rewrite-vhost-rules-not-inherited", () => {
  const id = "rewrite-vhost-rules-not-inherited";

  it("reports once, on the first main-server rule, and names the first virtual host", () => {
    const text = withHosts(["ServerName a.example"]);
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(marked(text, found[0]!)).toBe("RewriteRule");
    expect(startOf(found[0]!)).toBe("3:5");
    expect(found[0]!.severity).toBe("information");
    expect(found[0]!.message).toBe(
      '<VirtualHost *:80> on line 6 has no "RewriteOptions Inherit", so its requests skip the rules at server level. Add the option there if the rules should run.',
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("counts the other virtual hosts that do not inherit", () => {
    const two = withHosts(["ServerName a.example"], ["ServerName b.example"]);
    expect(run(id, two)[0]!.message).toBe(
      '<VirtualHost *:80> on line 6 and 1 more virtual host have no "RewriteOptions Inherit", so their requests skip the rules at server level. Add the option there if the rules should run.',
    );
    const four = withHosts(
      ["RewriteOptions Inherit"],
      ["ServerName b.example"],
      ["ServerName c.example"],
      ["ServerName d.example"],
    );
    const [finding] = run(id, four);
    expect(finding!.message).toContain(
      "<VirtualHost *:80> on line 9 and 2 more virtual hosts have no",
    );
  });

  it.each([
    ["Inherit", ["RewriteOptions Inherit"]],
    ["InheritBefore in another case", ["RewriteOptions INHERITBEFORE"]],
    ["options without a final value", ["RewriteOptions ${OPTIONS}"]],
    ["the engine switched off", ["RewriteEngine Off"]],
    ["an included file that may hold the option", ["Include conf/site.conf"]],
  ])("leaves out a virtual host with %s", (_why, lines) => {
    expect(run(id, withHosts(lines))).toEqual([]);
  });

  it("stays silent when the main server hands its rules down", () => {
    const text = "RewriteOptions InheritDown\n" + withHosts(["ServerName a"]);
    expect(run(id, text)).toEqual([]);
  });

  it("stays silent when a macro that is used may hold the option", () => {
    const text = conf(
      "<Macro Inheriting>",
      "    RewriteOptions Inherit",
      "</Macro>",
      "RewriteEngine On",
      "RewriteRule ^/old$ /new [L]",
      "<VirtualHost *:80>",
      "    Use Inheriting",
      "</VirtualHost>",
    );
    expect(run(id, text)).toEqual([]);
    expect(run(id, text.replace("    Use Inheriting\n", ""))).toHaveLength(1);
  });

  it("needs a main-server rule at server level and a virtual host", () => {
    expect(run(id, conf("RewriteRule ^/old$ /new [L]"))).toEqual([]);
    const inSection = conf(
      '<Directory "/srv/www/site">',
      "    RewriteRule ^old$ new [L]",
      "</Directory>",
      "<VirtualHost *:80>",
      "</VirtualHost>",
    );
    expect(run(id, inSection)).toEqual([]);
    const inHost = conf(
      "<VirtualHost *:80>",
      "    RewriteRule ^/old$ /new [L]",
      "</VirtualHost>",
    );
    expect(run(id, inHost)).toEqual([]);
  });

  it("works in a fragment, where the virtual hosts of the file are known", () => {
    const text = withHosts(["ServerName a.example"]);
    expect(run(id, text, FRAGMENT)).toHaveLength(1);
  });

  it("can be switched off or raised", () => {
    const text = withHosts(["ServerName a.example"]);
    expect(run(id, text, { ...WHOLE, rules: { [id]: "off" } })).toEqual([]);
    const raised = run(id, text, { ...WHOLE, rules: { [id]: "warning" } });
    expect(raised[0]!.severity).toBe("warning");
  });
});

describe("rewrite-unknown-variable", () => {
  const id = "rewrite-unknown-variable";

  it("underlines the reference inside a flag and offers %{ENV:UNIQUE_ID}", () => {
    const text = atTop("RewriteRule ^ - [L,E=CSP_NONCE:%{UNIQUE_ID}]");
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(marked(text, found[0]!)).toBe("%{UNIQUE_ID}");
    expect(startOf(found[0]!)).toBe("2:32");
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      "mod_rewrite has no variable named UNIQUE_ID, so %{UNIQUE_ID} is always empty. An environment variable is read with %{ENV:UNIQUE_ID}.",
    );
    expect(titles(found[0]!)).toEqual(["Replace with %{ENV:UNIQUE_ID}"]);
    const fixed = apply(text, found[0]!.fixes![0]!);
    expect(fixed).toBe(
      atTop("RewriteRule ^ - [L,E=CSP_NONCE:%{ENV:UNIQUE_ID}]"),
    );
    expect(run(id, fixed)).toEqual([]);
  });

  it("offers the header form for a CGI-style header name", () => {
    const text = atTop(
      "RewriteCond %{HTTP_X_FORWARDED_PROTO} !=https",
      "RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]",
    );
    const [finding] = run(id, text);
    expect(marked(text, finding!)).toBe("%{HTTP_X_FORWARDED_PROTO}");
    expect(finding!.message).toBe(
      "mod_rewrite has no variable named HTTP_X_FORWARDED_PROTO, so %{HTTP_X_FORWARDED_PROTO} is always empty. A request header is read with %{HTTP:X-Forwarded-Proto}.",
    );
    expect(apply(text, finding!.fixes![0]!)).toContain(
      "RewriteCond %{HTTP:X-Forwarded-Proto} !=https\n",
    );
  });

  it("offers the TLS form for an SSL_ name", () => {
    const text = atTop(
      "RewriteCond %{SSL_PROTOCOL} =TLSv1.3",
      "RewriteRule ^ - [E=TLS13:1]",
    );
    const [finding] = run(id, text);
    expect(finding!.message).toContain(
      "A TLS variable is read with %{SSL:SSL_PROTOCOL}.",
    );
    expect(apply(text, finding!.fixes![0]!)).toContain(
      "RewriteCond %{SSL:SSL_PROTOCOL} =TLSv1.3\n",
    );
  });

  it("offers %{ENV:} for a name that a line of the file sets, and only then", () => {
    const read = ["RewriteCond %{IS_API} =1", "RewriteRule ^ - [L]"];
    const set = atTop('SetEnvIf Request_URI "^/api/" IS_API=1', ...read);
    const [withSetter] = run(id, set);
    expect(titles(withSetter!)).toEqual(["Replace with %{ENV:IS_API}"]);
    expect(apply(set, withSetter!.fixes![0]!)).toContain(
      "RewriteCond %{ENV:IS_API} =1\n",
    );
    const [without] = run(id, atTop(...read));
    expect(without!.fixes).toBeUndefined();
    expect(without!.message).toContain(
      "An environment variable is read with %{ENV:IS_API}.",
    );
    // A header of that name wins over the CGI-style guess when a line sets the variable.
    const header = atTop(
      "SetEnvIf Host . HTTP_X_SITE=main",
      "RewriteRule ^ - [E=SITE:%{HTTP_X_SITE}]",
    );
    expect(titles(run(id, header)[0]!)).toEqual([
      "Replace with %{ENV:HTTP_X_SITE}",
    ]);
  });

  it("reports every unknown name of a line at its own place", () => {
    const text = atTop(
      "RewriteRule ^ /go?h=%{HOSTNAME}&u=%{REQUEST_URI} [E=A:%{NOPE},CO=c:%{COOKIE_VALUE}:.example.com,T=%{MIME},H=%{HANDLER_NAME},R=%{STATUS}]",
    );
    const found = run(id, text);
    expect(found.map((finding) => marked(text, finding))).toEqual([
      "%{HOSTNAME}",
      "%{NOPE}",
      "%{COOKIE_VALUE}",
      "%{MIME}",
      "%{HANDLER_NAME}",
    ]);
  });

  it("knows that a name shorter than four characters is always empty", () => {
    const text = atTop("RewriteRule ^ /index.php?u=%{URI} [L]");
    const [finding] = run(id, text);
    expect(marked(text, finding!)).toBe("%{URI}");
    expect(finding!.fixes).toBeUndefined();
  });

  it("reports an unknown prefix without a fix", () => {
    const text = atTop(
      "RewriteCond %{REQENV:STAGE} =test",
      "RewriteRule ^ - [L]",
    );
    const [finding] = run(id, text);
    expect(marked(text, finding!)).toBe("%{REQENV:STAGE}");
    expect(finding!.fixes).toBeUndefined();
  });

  it("looks inside a map lookup", () => {
    const text = atTop(
      "RewriteMap lower int:tolower",
      "RewriteRule ^ /${lower:%{HOST}} [L]",
    );
    expect(run(id, text).map((finding) => marked(text, finding))).toEqual([
      "%{HOST}",
    ]);
  });

  it.each([
    ["known names in any case", "RewriteCond %{http_host}%{Request_Uri} ^www"],
    [
      "every prefix in any case",
      "RewriteCond %{env:A}%{Http:Host}%{ssl:B}%{la-u:C}%{LA-F:D} .",
    ],
    ["an expression", "RewriteCond expr \"%{HANDLER} == 'cgi-script'\""],
    ["back-references", "RewriteCond %1$1%{TIME} ."],
    ["an escaped percent sign", "RewriteCond \\%{NOPE} ."],
    ["the pattern of a condition", "RewriteCond %{HTTP_HOST} ^%{NOPE}$"],
    ["a test string without a final value", "RewriteCond %{${NAME}} ."],
  ])("leaves %s alone", (_why, cond) => {
    expect(run(id, atTop(cond, "RewriteRule ^ - [L]"))).toEqual([]);
  });

  it("does not read the pattern of a rule, where %{ is plain text", () => {
    expect(run(id, atTop("RewriteRule ^/%{NOPE}$ - [L]"))).toEqual([]);
  });

  it("stays silent on the argument that holds a template tag, not on the others", () => {
    const text = conf(
      "{{#each rules}}",
      "RewriteCond %{NOPE} {{pattern}}",
      "RewriteRule ^ /{{target}}/%{NOPE} [E=A:%{ALSO_NOPE}]",
      "RewriteRule ^ /x/%{NOPE} [E=A:%{ALSO_NOPE},E=B:{{b}}]",
      "{{/each}}",
    );
    expect(run(id, text).map(startOf)).toEqual(["2:13", "4:18"]);
  });

  it("gives the whole word and no fix when the place cannot be mapped", () => {
    const text = atTop('RewriteRule ^ "/a b/%{UNIQUE_ID}"\\', " [L]");
    const [finding] = run(id, text);
    expect(finding!.fixes).toBeDefined();
    const split = atTop("RewriteRule ^ /a/%{UNIQ\\", "UE_ID} [L]");
    const [wide] = run(id, split);
    expect(wide!.fixes).toBeUndefined();
    expect(marked(split, wide!)).toContain("UE_ID}");
  });

  it("can be switched off", () => {
    const text = atTop("RewriteRule ^ - [E=A:%{NOPE}]");
    expect(run(id, text)).toHaveLength(1);
    expect(run(id, text, { ...WHOLE, rules: { [id]: "off" } })).toEqual([]);
  });
});

describe("rewrite-redirect-double-slash", () => {
  const id = "rewrite-redirect-double-slash";

  it("underlines the slash and $1, and removes the slash", () => {
    const text = atTop(
      "RewriteRule ^(.*)$ https://www.example.com/$1 [R=301,L]",
    );
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(marked(text, found[0]!)).toBe("/$1");
    expect(startOf(found[0]!)).toBe("2:43");
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      'At server level $1 already starts with "/", so this puts "//" into the target. Remove the "/" before $1.',
    );
    expect(titles(found[0]!)).toEqual(['Remove the "/" before $1']);
    const fixed = apply(text, found[0]!.fixes![0]!);
    expect(fixed).toBe(
      atTop("RewriteRule ^(.*)$ https://www.example.com$1 [R=301,L]"),
    );
    expect(run(id, fixed)).toEqual([]);
  });

  it("does the same for %{REQUEST_URI}, in every context", () => {
    const rule = "RewriteRule ^ https://%{HTTP_HOST}/%{Request_URI} [R=301,L]";
    const text = atTop(rule);
    const [finding] = run(id, text);
    expect(marked(text, finding!)).toBe("/%{Request_URI}");
    expect(finding!.message).toBe(
      '%{REQUEST_URI} already starts with "/", so this puts "//" into the target. Remove the "/" before %{REQUEST_URI}.',
    );
    expect(apply(text, finding!.fixes![0]!)).toBe(
      atTop("RewriteRule ^ https://%{HTTP_HOST}%{Request_URI} [R=301,L]"),
    );
    expect(run(id, text, HTACCESS)).toHaveLength(1);
    expect(run(id, text, FRAGMENT)).toHaveLength(1);
    expect(
      run(id, conf('<Directory "/srv/www/site">', rule, "</Directory>")),
    ).toHaveLength(1);
  });

  it("removes every slash that doubles, and none in the query string", () => {
    const text = atTop(
      "RewriteRule ^(.+)$ https://a.example.com/$1/copy/$1?from=/$1 [R,L]",
    );
    const [finding] = run(id, text);
    expect(apply(text, finding!.fixes![0]!)).toBe(
      atTop("RewriteRule ^(.+)$ https://a.example.com$1/copy$1?from=/$1 [R,L]"),
    );
  });

  it("offers no fix when $1 can be empty, where the slash is needed", () => {
    const text = atTop(
      "RewriteRule ^(.*)\\.html$ https://www.example.com/$1 [R=301,L]",
      "RewriteRule ^(/.*)?$ https://www.example.com/$1 [R=301,L]",
    );
    const found = run(id, text);
    expect(found.map(startOf)).toEqual(["2:49", "3:45"]);
    expect(found.map((finding) => finding.fixes)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it.each([
    ["a group that takes the whole path", "^(.*)"],
    ["a group of one or more characters", "^(.+)\\.html$"],
    ["a group that starts with the slash", "^(/old/.*)$"],
  ])("offers the fix for %s", (_why, pattern) => {
    const text = atTop(`RewriteRule ${pattern} https://b.example.com/$1 [L]`);
    expect(titles(run(id, text)[0]!)).toHaveLength(1);
  });

  it.each([
    [
      "the slash outside the group",
      "^/(.*)$ https://www.example.com/$1 [R=301,L]",
    ],
    ["no slash before $1", "^(.*)$ https://www.example.com$1 [R=301,L]"],
    [
      "a group that is not the first thing",
      "^/old(.*)$ https://www.example.com/$1 [R=301,L]",
    ],
    [
      "a group that does not capture",
      "^(?:.*)$ https://www.example.com/$1 [R=301,L]",
    ],
    [
      "a group of other characters",
      "^([^/]+)$ https://www.example.com/$1 [R=301,L]",
    ],
    [
      "a negated pattern, which captures nothing",
      "!^(.*)\\.php$ https://www.example.com/$1 [R=301,L]",
    ],
    [
      "another way to match",
      "^(.*)\\.a$|^/b$ https://www.example.com/$1 [R=301,L]",
    ],
    ["an internal rewrite", "^(.*)$ /app/$1 [L]"],
    ["the second group", "^(.*)$ https://www.example.com/$2 [R=301,L]"],
    ["a target without a final value", "^(.*)$ https://${HOST}/$1 [R=301,L]"],
    ["flags without a final value", "^(.*)$ /app/$1 [${FLAGS}]"],
  ])("leaves %s alone", (_why, args) => {
    expect(run(id, atTop(`RewriteRule ${args}`))).toEqual([]);
  });

  it("counts a redirect flag and a proxy flag as leaving the server", () => {
    expect(run(id, atTop("RewriteRule ^(.*)$ /app/$1 [R]"))).toHaveLength(1);
    expect(
      run(id, atTop("RewriteRule ^(.*)$ /app/$1 [redirect=302]")),
    ).toHaveLength(1);
    expect(
      run(id, atTop("RewriteRule ^(.+)$ http://127.0.0.1:8080/$1 [P]")),
    ).toHaveLength(1);
  });

  it("keeps the $1 form to server level", () => {
    const rule = "RewriteRule ^(.*)$ https://www.example.com/$1 [R=301,L]";
    expect(
      run(id, conf('<Directory "/srv/www/site">', rule, "</Directory>")),
    ).toEqual([]);
    expect(run(id, atTop(rule), HTACCESS)).toEqual([]);
    expect(run(id, atTop(rule), FRAGMENT)).toEqual([]);
    expect(
      run(id, conf("<VirtualHost *:80>", rule, "</VirtualHost>"), FRAGMENT),
    ).toHaveLength(1);
    expect(run(id, atTop("ProxyRequests On", rule))).toEqual([]);
  });

  it("can be switched off", () => {
    const text = atTop("RewriteRule ^(.*)$ https://www.example.com/$1 [R]");
    expect(run(id, text, { ...WHOLE, rules: { [id]: "off" } })).toEqual([]);
  });
});

describe("rewrite-in-non-directory-section", () => {
  const id = "rewrite-in-non-directory-section";

  it("notes a rule in <Location>, on the directive name", () => {
    const text = inside(
      '<Location "/app">',
      "</Location>",
      "RewriteRule ^/app/(.*)$ /index.html [L]",
    );
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(marked(text, found[0]!)).toBe("RewriteRule");
    expect(startOf(found[0]!)).toBe("3:5");
    expect(found[0]!.severity).toBe("information");
    expect(found[0]!.message).toBe(
      "Inside <Location> the server tests a RewriteRule pattern against the whole file path, such as /srv/www/site/index.html, which the manual calls unsupported. Move the rule to the virtual host, and put the path of the <Location> into its pattern.",
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("warns when the pattern cannot match a file path at all", () => {
    const text = inside(
      "<If \"%{HTTP_HOST} == 'old.example.com'\">",
      "</If>",
      "RewriteRule ^old$ /new [R=301,L]",
      "RewriteRule !^static/ /index.html [L]",
    );
    const found = run(id, text);
    expect(found.map((finding) => finding.severity)).toEqual([
      "warning",
      "warning",
    ]);
    expect(found[0]!.message).toBe(
      'Inside <If> the server tests a RewriteRule pattern against the whole file path, which starts with "/", so "^old$" never matches. Move the rule to the virtual host or a <Directory>, with the test as a RewriteCond.',
    );
    expect(found[1]!.message).toContain(
      'so "^static/" never matches and this rule runs for every request.',
    );
  });

  it.each([
    ["Location", '<location "/a">', "</location>"],
    ["LocationMatch", '<LocationMatch "^/a">', "</LocationMatch>"],
    ["Files", '<Files "a.php">', "</Files>"],
    ["FilesMatch", '<FilesMatch "\\.php$">', "</FilesMatch>"],
    ["If", '<If "true">', "</If>"],
  ])("reports <%s> and uses its usual spelling", (name, open, close) => {
    const found = run(id, inside(open, close, "RewriteRule \\.bak$ - [F]"));
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain(
      `Inside <${name}> the server tests a RewriteRule pattern`,
    );
  });

  it("reports <ElseIf> and <Else>", () => {
    const text = conf(
      "RewriteEngine On",
      "<If \"%{HTTPS} == 'on'\">",
      "    Header set X-A 1",
      "</If>",
      "<ElseIf \"%{HTTP_HOST} == 'a.example'\">",
      "    RewriteRule /a/ - [F]",
      "</ElseIf>",
      "<Else>",
      "    RewriteRule /a/ - [G]",
      "</Else>",
    );
    expect(run(id, text).map(startOf)).toEqual(["6:5", "9:5"]);
  });

  it("goes by the nearest section around the rule", () => {
    const nested = conf(
      '<Directory "/srv/www/site">',
      "    RewriteEngine On",
      "    RewriteRule ^a$ b [L]",
      '    <Files "*.php">',
      "        <Limit GET>",
      "            RewriteRule /a/ - [F]",
      "        </Limit>",
      "    </Files>",
      "</Directory>",
    );
    expect(run(id, nested).map(startOf)).toEqual(["6:13"]);
  });

  it.each([
    ["<Directory>", '<Directory "/srv/www/site">', "</Directory>"],
    ["<DirectoryMatch>", '<DirectoryMatch "^/srv/www/">', "</DirectoryMatch>"],
    ["<Proxy>", '<Proxy "http://backend.example.com/">', "</Proxy>"],
    ["<VirtualHost>", "<VirtualHost *:80>", "</VirtualHost>"],
  ])("leaves %s alone", (_why, open, close) => {
    expect(run(id, inside(open, close, "RewriteRule ^a$ b [L]"))).toEqual([]);
  });

  it("leaves other mod_rewrite lines and other directives in the section alone", () => {
    const text = inside(
      '<Location "/app">',
      "</Location>",
      "RewriteEngine On",
      "RewriteCond %{HTTPS} !=on",
      'Header set Cache-Control "no-cache"',
    );
    expect(run(id, text)).toEqual([]);
  });

  it("does not raise the severity for a pattern it cannot judge", () => {
    const text = inside(
      '<Location "/app">',
      "</Location>",
      "RewriteRule ^${PREFIX}x$ - [F]",
      "RewriteRule ^proxy:http://backend/ - [F]",
      "RewriteRule ^a?b - [F]",
    );
    expect(run(id, text).map((finding) => finding.severity)).toEqual([
      "information",
      "information",
      "information",
    ]);
  });

  it("is the same in a .htaccess file and in a fragment", () => {
    const text = conf('<Files "a.php">', "    RewriteRule ^a$ b", "</Files>");
    expect(run(id, text, HTACCESS).map((f) => f.severity)).toEqual(["warning"]);
    expect(run(id, text, FRAGMENT).map((f) => f.severity)).toEqual(["warning"]);
  });

  it("can be switched off, and a set severity covers both kinds", () => {
    const text = inside(
      '<Location "/app">',
      "</Location>",
      "RewriteRule /a/ - [F]",
      "RewriteRule ^a$ - [F]",
    );
    expect(run(id, text, { ...WHOLE, rules: { [id]: "off" } })).toEqual([]);
    const set = run(id, text, { ...WHOLE, rules: { [id]: "hint" } });
    expect(set.map((finding) => finding.severity)).toEqual(["hint", "hint"]);
  });
});

describe("the rewrite rules on a large file", () => {
  it("stay fast on 5,000 lines", () => {
    const lines: string[] = ["ServerRoot /usr/local/apache2", "Listen 80"];
    for (let i = 0; lines.length < 5000; i++) {
      lines.push(
        "<VirtualHost *:80>",
        `    ServerName site${i}.example.com`,
        "    RewriteCond %{REQUEST_FILENAME} !-f",
        "    RewriteCond %{HTTP_X_FORWARDED_PROTO} !=https",
        `    RewriteRule ^(.*)$ https://site${i}.example.com/$1 [R=301,L]`,
        `    RewriteRule ^old${i}$ /new [L]`,
        `    <Directory "/srv/www/site${i}">`,
        "        RewriteRule ^/a$ b [L]",
        "        RewriteCond %{HTTPS} !=on",
        "    </Directory>",
        `    <Directory "/srv/www/site${i}/app">`,
        "        RewriteEngine On",
        "        RewriteRule ^x$ y [L]",
        "    </Directory>",
        `    <Location "/app${i}">`,
        "        RewriteRule ^app$ - [L]",
        "    </Location>",
        "    RewriteCond %{HTTPS} =on",
        "</VirtualHost>",
      );
    }
    const text = lines.join("\n") + "\n";
    const only = Object.fromEntries(
      [
        "rewrite-without-engine",
        "rewrite-cond-without-rule",
        "rewrite-pattern-leading-slash-in-directory",
        "rewrite-pattern-no-leading-slash-at-server-level",
        "rewrite-request-filename-at-server-level",
        "rewrite-rules-dropped-by-nested-section",
        "rewrite-vhost-rules-not-inherited",
        "rewrite-unknown-variable",
        "rewrite-redirect-double-slash",
        "rewrite-in-non-directory-section",
      ].map((rule) => [rule, "warning" as const]),
    );
    const started = cpuMs();
    const result = lint(text, { rules: only });
    const took = cpuMs() - started;
    expect(result.failures).toEqual([]);
    const mine = result.diagnostics.filter((d) => d.rule in only);
    // 264 virtual hosts: every rule but the virtual-host one fires in each.
    expect(mine.length).toBeGreaterThan(2000);
    // The whole run, every rule of the tool included. A rule that compares
    // each line with each other line takes many seconds here.
    expect(took).toBeLessThan(3000);
  });
});

describe("patterns after a rule that hands on its result", () => {
  const inDir = "rewrite-pattern-leading-slash-in-directory";
  const inServer = "rewrite-pattern-no-leading-slash-at-server-level";

  it("leaves ^/ alone in a <Directory> after a rule without L whose target starts with a slash", () => {
    const text = inDirectory(
      "RewriteRule ^blog/(.*)$ /news/$1",
      "RewriteRule ^/news/feed$ /feed.xml [L]",
    );
    expect(run(inDir, text)).toEqual([]);
    const htaccess = conf(
      "RewriteEngine On",
      "RewriteRule ^blog/(.*)$ /news/$1",
      "RewriteRule ^/news/feed$ /feed.xml [L]",
    );
    expect(run(inDir, htaccess, HTACCESS)).toEqual([]);
  });

  it.each([
    ["a back-reference", "RewriteRule ^go/(.*)$ $1"],
    ["a variable", "RewriteRule ^go$ %{ENV:TARGET}"],
    ["a target with flags that are not final", "RewriteRule ^a$ /b ${FLAGS}"],
    ["flags the server refuses", "RewriteRule ^a$ /b L"],
  ])("leaves ^/ alone after a target that starts with %s", (_what, first) => {
    const text = inDirectory(first, "RewriteRule ^/abs$ x.html [L]");
    expect(run(inDir, text)).toEqual([]);
  });

  it.each([
    ["ends the list with L", "RewriteRule ^blog/(.*)$ /news/$1 [L]"],
    ["ends the list with END", "RewriteRule ^blog/(.*)$ /news/$1 [END]"],
    ["goes to a backend", "RewriteRule ^blog/(.*)$ http://b/$1 [P]"],
    ["passes the path on to Alias", "RewriteRule ^blog/(.*)$ /news/$1 [PT]"],
    ["answers at once", "RewriteRule ^blog/ - [F]"],
    ["changes no path", "RewriteRule ^ - [E=A:1]"],
    ["has a relative target", "RewriteRule ^blog/(.*)$ news/$1"],
    ["leaves a full URL", "RewriteRule ^blog/(.*)$ http://b/$1"],
    ["redirects, which leaves a full URL", "RewriteRule ^blog/ /news/ [R]"],
  ])("still reports ^/ when the rule before it %s", (_what, first) => {
    const text = inDirectory(first, "RewriteRule ^/news/feed$ feed.xml [L]");
    expect(run(inDir, text).map(startOf)).toEqual(["4:17"]);
  });

  it("looks at the rules of the same section only, and only at those above", () => {
    const below = inDirectory(
      "RewriteRule ^/news/feed$ feed.xml [L]",
      "RewriteRule ^blog/(.*)$ /news/$1",
    );
    expect(run(inDir, below)).toHaveLength(1);
    const elsewhere = conf(
      "RewriteEngine On",
      "RewriteRule ^/blog/(.*)$ /news/$1",
      '<Directory "/srv/www/site">',
      "    RewriteRule ^/news/feed$ feed.xml [L]",
      "</Directory>",
    );
    expect(run(inDir, elsewhere)).toHaveLength(1);
  });

  it("takes a rule with N as handing on to the rules above it too", () => {
    const text = inDirectory(
      "RewriteRule ^/news/feed$ feed.xml [L]",
      "RewriteRule ^blog/(.*)$ /news/$1 [N]",
    );
    expect(run(inDir, text)).toEqual([]);
  });

  it("leaves ^x alone at server level after a rule without L that leaves a full URL", () => {
    const text = atTop(
      "RewriteRule ^/shop/(.*)$ http://shop.example.com/$1",
      "RewriteRule ^http://shop\\.example\\.com/admin/ - [F]",
    );
    expect(run(inServer, text)).toEqual([]);
    // R without L goes on with the full URL of the redirect.
    const redirect = atTop(
      "RewriteRule ^/shop/(.*)$ /store/$1 [R]",
      "RewriteRule ^http://[^/]+/store/admin/ - [F]",
    );
    expect(run(inServer, redirect)).toEqual([]);
  });

  it.each([
    ["keeps the slash", "RewriteRule ^/shop/(.*)$ /store/$1"],
    ["ends the list", "RewriteRule ^/shop/(.*)$ http://s.example/$1 [R,L]"],
    ["changes no path", "RewriteRule ^/shop/ - [E=SHOP:1]"],
  ])(
    "still reports ^x at server level when the rule before it %s",
    (_what, first) => {
      const text = atTop(first, "RewriteRule ^store/admin/ - [F]");
      expect(run(inServer, text).map(startOf)).toEqual(["3:13"]);
    },
  );

  it("does not take $1 as starting with a slash after such a rule", () => {
    const id = "rewrite-redirect-double-slash";
    const rule = "RewriteRule ^(.*)$ https://www.example.com/$1 [R=301,L]";
    expect(run(id, atTop("RewriteRule ^/(.*)$ $1", rule))).toEqual([]);
    expect(run(id, atTop("RewriteRule ^/a$ /b", rule))).toHaveLength(1);
    // %{REQUEST_URI} is the path of the request whatever the rules did.
    const uri = "RewriteRule ^ https://www.example.com/%{REQUEST_URI} [R,L]";
    expect(run(id, atTop("RewriteRule ^/(.*)$ $1", uri))).toHaveLength(1);
  });

  it("does not call a <Location> pattern hopeless after such a rule", () => {
    const id = "rewrite-in-non-directory-section";
    const text = inside(
      '<Location "/app">',
      "</Location>",
      "RewriteRule /app/ http://backend.example.com/app",
      "RewriteRule ^http://backend\\.example\\.com/ - [E=B:1]",
    );
    expect(run(id, text).map((d) => d.severity)).toEqual([
      "information",
      "information",
    ]);
  });
});

describe("rewrite-pattern-leading-slash-in-directory with a counted slash", () => {
  const id = "rewrite-pattern-leading-slash-in-directory";

  it.each([
    ["^/+old$", "^old$"],
    ["^/{2}old$", "^old$"],
    ["^/{1,}old$", "^old$"],
    ["^/+?old$", "^old$"],
    ["!^/+static/", "!^static/"],
  ])("removes the count with the slash: %s becomes %s", (before, after) => {
    const text = inDirectory(`RewriteRule ${before} new.html [L]`);
    const [finding] = run(id, text);
    expect(marked(text, finding!)).toBe("^/");
    expect(finding!.message).toContain(`Write "${after}".`);
    const fixed = apply(text, finding!.fixes![0]!);
    expect(fixed).toBe(inDirectory(`RewriteRule ${after} new.html [L]`));
    expect(run(id, fixed)).toEqual([]);
  });

  it("keeps a brace that is not a count", () => {
    const text = inDirectory("RewriteRule ^/{id}$ new.html [L]");
    const [finding] = run(id, text);
    expect(apply(text, finding!.fixes![0]!)).toBe(
      inDirectory("RewriteRule ^{id}$ new.html [L]"),
    );
  });
});

describe("rewrite-without-engine and sections that are merged late", () => {
  const id = "rewrite-without-engine";
  const rule = "RewriteRule ^/old$ /new [R=301,L]";
  const withSwitchIn = (open: string, close: string): string =>
    conf(rule, open, "    RewriteEngine On", close);

  it.each([
    ['<Files "*.php">', "</Files>"],
    ['<FilesMatch "\\.php$">', "</FilesMatch>"],
    ['<DirectoryMatch "^/srv/www/">', "</DirectoryMatch>"],
    ['<Directory ~ "^/srv/www/">', "</Directory>"],
    ['<Directory "/srv/www/*/public">', "</Directory>"],
  ])(
    "reports a server-level rule whose only switch is in %s",
    (open, close) => {
      const found = run(id, withSwitchIn(open, close));
      expect(found.map(startOf)).toEqual(["1:1"]);
      expect(found[0]!.severity).toBe("warning");
    },
  );

  it("reports it when the switch is in an <If> inside a <Directory>", () => {
    const text = conf(
      rule,
      '<Directory "/srv/www/site">',
      '    <If "-n %{QUERY_STRING}">',
      "        RewriteEngine On",
      "    </If>",
      "</Directory>",
    );
    expect(run(id, text)).toHaveLength(1);
  });

  it.each([
    ['<Location "/">', "</Location>"],
    ['<LocationMatch "^/">', "</LocationMatch>"],
    ["<If \"%{HTTP_HOST} == 'a.example'\">", "</If>"],
  ])("stays silent when the switch is in %s", (open, close) => {
    expect(run(id, withSwitchIn(open, close))).toEqual([]);
  });

  it("stays silent for an <If> inside a <Location>", () => {
    const text = conf(
      rule,
      '<Location "/">',
      '    <If "-n %{QUERY_STRING}">',
      "        RewriteEngine On",
      "    </If>",
      "</Location>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("lowers the report in a fragment that uses a macro of another file", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    Use CommonRewriting",
      "    RewriteRule ^/old$ /new [L]",
      "</VirtualHost>",
      "<VirtualHost *:443>",
      "    RewriteEngine On",
      "    RewriteRule ^/old$ /new [L]",
      "</VirtualHost>",
    );
    const found = run(id, text, FRAGMENT);
    expect(found.map((d) => d.severity)).toEqual(["information"]);
    const without = text.replace("    Use CommonRewriting\n", "");
    expect(run(id, without, FRAGMENT).map((d) => d.severity)).toEqual([
      "warning",
    ]);
  });

  it("finds the switch of the rule's own section among many sections", () => {
    const lines: string[] = [];
    for (let i = 0; i < 300; i++) {
      lines.push(
        `<Directory "/srv/www/site${i}">`,
        "    RewriteEngine Off",
        "    RewriteEngine On",
        "    RewriteRule ^a$ b [L]",
        "</Directory>",
      );
    }
    lines.push(
      '<Directory "/srv/www/last">',
      "    RewriteEngine On",
      "    RewriteEngine Off",
      "    RewriteRule ^a$ b [L]",
      "</Directory>",
    );
    const text = lines.join("\n") + "\n";
    expect(run(id, text).map(startOf)).toEqual(["1504:5"]);
  });
});

describe("rewrite-unknown-variable, names that need a closer look", () => {
  const id = "rewrite-unknown-variable";

  it("offers the header when the variable of that name is only set by the rule that reads it", () => {
    const text = atTop(
      "RewriteCond %{HTTP_AUTHORIZATION} ^(.+)$",
      "RewriteRule ^ - [E=HTTP_AUTHORIZATION:%1]",
    );
    const [finding] = run(id, text);
    expect(finding!.message).toBe(
      "mod_rewrite has no variable named HTTP_AUTHORIZATION, so %{HTTP_AUTHORIZATION} is always empty. A request header is read with %{HTTP:Authorization}.",
    );
    expect(titles(finding!)).toEqual(["Replace with %{HTTP:Authorization}"]);
    const fixed = apply(text, finding!.fixes![0]!);
    expect(fixed).toContain("RewriteCond %{HTTP:Authorization} ^(.+)$\n");
    expect(run(id, fixed)).toEqual([]);
  });

  it("does the same when one rule reads the name and sets it", () => {
    const text = atTop(
      "RewriteRule ^ - [E=HTTP_AUTHORIZATION:%{HTTP_AUTHORIZATION}]",
    );
    expect(titles(run(id, text)[0]!)).toEqual([
      "Replace with %{HTTP:Authorization}",
    ]);
  });

  it("offers no fix when the rule sets the name to something else", () => {
    const text = atTop(
      "RewriteCond %{HTTP_X_SEEN} ^$",
      "RewriteRule ^ - [E=HTTP_X_SEEN:1]",
    );
    const [finding] = run(id, text);
    expect(finding!.message).toContain(
      "A request header is read with %{HTTP:X-Seen}, an environment variable with %{ENV:HTTP_X_SEEN}.",
    );
    expect(finding!.fixes).toBeUndefined();
    // A name that cannot be a header has one meaning only.
    const plain = text.replaceAll("HTTP_X_SEEN", "SEEN");
    expect(titles(run(id, plain)[0]!)).toEqual(["Replace with %{ENV:SEEN}"]);
  });

  it("keeps %{ENV:} when another line sets the variable", () => {
    const text = atTop(
      "RewriteRule ^/api/ - [E=HTTP_X_API:1]",
      "RewriteCond %{HTTP_X_API} =1",
      "RewriteRule ^ - [E=SEEN:1]",
    );
    expect(titles(run(id, text)[0]!)).toEqual([
      "Replace with %{ENV:HTTP_X_API}",
    ]);
  });

  it("says that spaces inside the braces belong to the name, and removes them", () => {
    const text = atTop(
      'RewriteCond "%{ HTTP_HOST }" ^www\\.',
      "RewriteRule ^ - [E=WWW:1]",
    );
    const [finding] = run(id, text);
    expect(marked(text, finding!)).toBe("%{ HTTP_HOST }");
    expect(finding!.message).toContain(
      "Write %{HTTP_HOST} without the spaces, which the server takes as part of the name.",
    );
    expect(apply(text, finding!.fixes![0]!)).toContain(
      'RewriteCond "%{HTTP_HOST}" ^www\\.\n',
    );
    // Spaces around a name that is unknown anyway get the usual hint and no fix.
    const [other] = run(id, atTop('RewriteRule ^ "/x?%{ NOPE }" [L]'));
    expect(other!.fixes).toBeUndefined();
  });

  it("names the prefixes for a prefix that does not exist", () => {
    const text = atTop(
      "RewriteCond %{SERVER:SERVER_NAME} =www.example.com",
      "RewriteRule ^ - [E=WWW:1]",
    );
    const [finding] = run(id, text);
    expect(finding!.message).toBe(
      "mod_rewrite has no variable named SERVER:SERVER_NAME, so %{SERVER:SERVER_NAME} is always empty. The only prefixes are ENV:, HTTP:, SSL:, LA-U: and LA-F:.",
    );
    expect(finding!.fixes).toBeUndefined();
  });

  it.each([
    ["HTTP_REFERRER", "HTTP_REFERER"],
    ["HTTP_REFER", "HTTP_REFERER"],
    ["HTTP_USERAGENT", "HTTP_USER_AGENT"],
    ["HTTP_HOSTNAME", "HTTP_HOST"],
    ["REMOTE_ADDRESS", "REMOTE_ADDR"],
    ["REQUEST_URL", "REQUEST_URI"],
  ])("takes %s for a slip of %s, not for a header", (name, meant) => {
    const text = atTop(`RewriteCond %{${name}} x`, "RewriteRule ^ - [F]");
    const [finding] = run(id, text);
    expect(finding!.message).toBe(
      `mod_rewrite has no variable named ${name}, so %{${name}} is always empty. Write %{${meant}} if you mean that variable.`,
    );
    const [fix] = finding!.fixes!;
    expect(fix!.applicability).toBe("manual");
    expect(run(id, apply(text, fix!))).toEqual([]);
  });

  it.each([
    ["HTTP_X_FORWARDED", "%{HTTP:X-Forwarded}"],
    ["HTTP_ORIGIN", "%{HTTP:Origin}"],
    ["HTTP_ACCEPT_LANGUAGE", "%{HTTP:Accept-Language}"],
    ["SERVER_HOST", "%{ENV:SERVER_HOST}"],
    ["MIME", "%{ENV:MIME}"],
  ])("does not take %s for a slip", (name, form) => {
    const text = atTop(`RewriteCond %{${name}} x`, "RewriteRule ^ - [F]");
    expect(run(id, text)[0]!.message).toContain(`is read with ${form}.`);
  });

  it("stays quick with very many unknown names on one line", () => {
    const line = `RewriteRule ^/a$ ${"%{a}e".repeat(60_000)} [L]`;
    const document = parse(atTop(line));
    const catalog = defaultCatalog();
    const model = analyze(document, catalog, WHOLE);
    const rule = rewriteRules.find((one) => one.meta.id === id)!;
    const places: number[] = [];
    const started = cpuMs();
    rule.check({
      document,
      catalog,
      model,
      options: WHOLE,
      report: ({ at }) => {
        if ("start" in at) places.push(at.start.character);
      },
    });
    const took = cpuMs() - started;
    expect(places).toHaveLength(60_000);
    expect(places.at(-1)).toBe(17 + 59_999 * 5);
    // Reading the line again for every name took over a second here.
    expect(took).toBeLessThan(400);
  });

  it("finds the place of a name on a continued line, also with CRLF", () => {
    for (const eol of ["\n", "\r\n"]) {
      const text = [
        "RewriteEngine On",
        "RewriteRule ^/a$ \\",
        "    /x?%{NOPE}&\\",
        "%{ALSO_NOPE} [L]",
        "",
      ].join(eol);
      const found = run(id, text);
      expect(found.map((finding) => marked(text, finding))).toEqual([
        "%{NOPE}",
        "%{ALSO_NOPE}",
      ]);
      expect(found.map(startOf)).toEqual(["3:8", "4:1"]);
    }
  });

  it("leaves what a template tag left behind when templates are off", () => {
    const text = atTop(
      "RewriteCond %{HTTP_{{header}}} =1",
      "RewriteRule ^ - [E=A:%{{{name}}}]",
    );
    expect(run(id, text, { ...WHOLE, templates: false })).toEqual([]);
  });
});

describe("rewrite-in-non-directory-section, drive letters and .htaccess", () => {
  const id = "rewrite-in-non-directory-section";

  // Moved out of the section, as the finding asks, such a rule would run for
  // every request.
  it.each([
    "RewriteRule ^ - [R=204,L]",
    "RewriteRule .* - [E=PROXY_USER:%{LA-U:REMOTE_USER},NS]",
    "RewriteRule ^(.*)$ https://www.example.com/ [R,L]",
    'RewriteRule "" /down.html',
  ])("leaves %s alone, which does the same for any path", (rule) => {
    const text = inside('<Location "/healthz">', "</Location>", rule);
    expect(run(id, text)).toEqual([]);
  });

  it.each([
    "RewriteRule ^(.*)$ /index.php?path=$1 [L]",
    "RewriteRule ^(.*)$ - [E=FILE:$1]",
    "RewriteRule !^ - [F]",
    "RewriteRule ^ index.html [L]",
  ])("still notes %s", (rule) => {
    const text = inside('<Location "/app">', "</Location>", rule);
    expect(run(id, text)).toHaveLength(1);
  });

  it("does not call a pattern with a drive letter hopeless", () => {
    const text = inside(
      '<Location "/app">',
      "</Location>",
      "RewriteRule ^C:/www/app/(.*)$ - [E=APP:1]",
      "RewriteRule ^c:/www/app/(.*)$ - [E=APP:1]",
      "RewriteRule ^css/(.*)$ - [E=APP:1]",
    );
    expect(run(id, text).map((d) => d.severity)).toEqual([
      "information",
      "information",
      "warning",
    ]);
  });

  it("says where the rule can go in a .htaccess file", () => {
    const files = conf(
      "RewriteEngine On",
      '<Files "admin.php">',
      "    RewriteRule ^(.*)$ /login.php?next=$1",
      "</Files>",
    );
    expect(run(id, files, HTACCESS)[0]!.message).toBe(
      "Inside <Files> the server tests a RewriteRule pattern against the whole file path, such as /srv/www/site/index.html, which the manual calls unsupported. Move the rule to the top level of this file, outside the <Files>, and put the file name of the <Files> into its pattern.",
    );
    const condition = files
      .replace('<Files "admin.php">', "<If \"%{HTTP_HOST} == 'a.example'\">")
      .replace("</Files>", "</If>");
    expect(run(id, condition, HTACCESS)[0]!.message).toContain(
      "Move the rule to the top level of this file, outside the <If>, with the test as a RewriteCond.",
    );
    expect(run(id, files)[0]!.message).toContain(
      "Move the rule to the virtual host or a <Directory>, and put the file name of the <Files> into its pattern.",
    );
  });
});

/** A parent directory with a rule and a child directory with the switch, by their path arguments. */
const two = (parent: string, child: string): string =>
  conf(
    `<Directory ${parent}>`,
    "    RewriteEngine On",
    "    RewriteRule \\.bak$ - [F]",
    "</Directory>",
    `<Directory ${child}>`,
    "    RewriteEngine On",
    "</Directory>",
  );

describe("rewrite-rules-dropped-by-nested-section, how parents are found", () => {
  const id = "rewrite-rules-dropped-by-nested-section";
  it.each([
    ["/", '"/srv/www"'],
    ['"/srv"', '"/srv/www/site/app/"'],
    ['"/srv/www/"', '"/srv/www/site"'],
    ['"C:/Apache24/htdocs"', '"C:/Apache24/htdocs/app"'],
  ])("takes %s as a parent of %s", (parent, child) => {
    expect(run(id, two(parent, child)).map(startOf)).toEqual(["6:5"]);
  });

  it.each([
    ['"/srv/www"', '"/srv/www/"'],
    ['"/srv/www"', '"/srv/wwwroot"'],
    ['"/srv/www/site"', '"/srv/www"'],
    ['"/srv/www/a"', '"/srv/www/b"'],
  ])("does not take %s as a parent of %s", (parent, child) => {
    expect(run(id, two(parent, child))).toEqual([]);
  });

  it("stays quick with many directories side by side", () => {
    const lines: string[] = [];
    for (let i = 0; i < 1500; i++) {
      lines.push(
        `<Directory "/srv/www/site${i}">`,
        "    RewriteEngine On",
        "    RewriteRule ^a$ b [L]",
        "</Directory>",
      );
    }
    lines.push(
      '<Directory "/srv/www/site7/app">',
      "    RewriteBase /app",
      "</Directory>",
    );
    const document = parse(lines.join("\n") + "\n");
    const catalog = defaultCatalog();
    const model = analyze(document, catalog, WHOLE);
    // The indexes are built once for all rules; their cost is not what is measured.
    model.directives("RewriteRule");
    const found: string[] = [];
    const started = cpuMs();
    for (const rule of rewriteRules) {
      if (rule.meta.id !== id && rule.meta.id !== "rewrite-without-engine") {
        continue;
      }
      rule.check({
        document,
        catalog,
        model,
        options: WHOLE,
        report: ({ message }) => found.push(`${rule.meta.id}: ${message}`),
      });
    }
    const took = cpuMs() - started;
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(`${id}: The mod_rewrite lines in this section`);
    // Comparing every directory with every other one takes about a second here.
    expect(took).toBeLessThan(250);
  });
});

/** A main-server rule without a switch, and one virtual host with the given lines. */
const mainRuleAndHost = (...lines: string[]): string =>
  conf(
    "RewriteRule ^/old$ /new [R=301,L]",
    "<VirtualHost *:80>",
    ...lines.map((line) => "    " + line),
    "</VirtualHost>",
  );

/** A condition followed by the use of a macro with the given body line. */
const condBeforeMacro = (body: string): string =>
  conf(
    "<Macro Extra>",
    "    " + body,
    "</Macro>",
    "<VirtualHost *:80>",
    "    RewriteEngine On",
    "    RewriteCond %{HTTPS} !=on",
    "    Use Extra",
    "</VirtualHost>",
  );

/** A condition followed by a template line. */
const condBeforeTag = (tag: string): string =>
  conf("RewriteEngine On", "RewriteCond %{HTTPS} !=on", tag);

/** A main-server rule with one option line there and one in a virtual host. */
const twoOptionLists = (main: string, host: string): string =>
  conf(
    "RewriteEngine On",
    main,
    "RewriteRule ^/old$ /new [R=301,L]",
    "<VirtualHost *:80>",
    "    " + host,
    "</VirtualHost>",
  );

const directoryLines = (path: string, ...lines: string[]): string[] => [
  `<Directory "${path}">`,
  ...lines.map((line) => "    " + line),
  "</Directory>",
];

const hostLines = (port: number, ...lines: string[]): string[] => [
  `<VirtualHost *:${port}>`,
  ...lines.map((line) => "    " + line),
  "</VirtualHost>",
];

/** The ids of the rules that report on one line (counted from 0). */
const rulesAt = (text: string, line: number, options = WHOLE): string[] =>
  lint(text, options)
    .diagnostics.filter((finding) => finding.range.start.line === line)
    .map((finding) => finding.rule);

/** The first fix of the first finding of a rule. */
const firstFix = (id: string, text: string, options = WHOLE): Fix =>
  run(id, text, options)[0]!.fixes![0]!;

describe("rewrite rules and the model's answers", () => {
  const ENGINE = "rewrite-without-engine";
  const COND = "rewrite-cond-without-rule";
  const HOSTS = "rewrite-vhost-rules-not-inherited";
  const NESTED = "rewrite-rules-dropped-by-nested-section";

  it("lets a virtual host that inherits run the main server's rules with its own switch", () => {
    expect(
      run(
        ENGINE,
        mainRuleAndHost("RewriteEngine On", "RewriteOptions Inherit"),
      ),
    ).toEqual([]);
    expect(run(ENGINE, mainRuleAndHost("RewriteEngine On"))).toHaveLength(1);
    expect(
      run(
        ENGINE,
        mainRuleAndHost("RewriteEngine Off", "RewriteOptions Inherit"),
      ),
    ).toHaveLength(1);
    expect(run(ENGINE, mainRuleAndHost("RewriteOptions Inherit"))).toHaveLength(
      1,
    );
    const handedDown =
      "RewriteOptions InheritDown\n" + mainRuleAndHost("RewriteEngine On");
    expect(run(ENGINE, handedDown)).toEqual([]);
  });

  it("looks at the macro that reaches the rule, not at every macro of the file", () => {
    const text = conf(
      "<Macro Rewriting>",
      "    RewriteEngine On",
      "</Macro>",
      "<VirtualHost *:80>",
      "    Use Rewriting",
      "    RewriteRule ^/a$ /b [L]",
      "</VirtualHost>",
      "<VirtualHost *:81>",
      "    RewriteRule ^/c$ /d [L]",
      "</VirtualHost>",
    );
    expect(run(ENGINE, text).map(startOf)).toEqual(["9:5"]);
    const off = text.replace("    RewriteEngine On", "    RewriteEngine Off");
    expect(run(ENGINE, off).map(startOf)).toEqual(["6:5", "9:5"]);
  });

  it("takes a macro as the carrier of the rule only when its body may hold one", () => {
    expect(
      run(COND, condBeforeMacro("RewriteRule ^ https://example.com/ [R]")),
    ).toEqual([]);
    expect(run(COND, condBeforeMacro("Include conf/rules.conf"))).toEqual([]);
    expect(
      run(COND, condBeforeMacro("Header set X-Extra 1")).map(startOf),
    ).toEqual(["6:5"]);
  });

  it("does not wait for a rule from a template comment", () => {
    const template = { ...WHOLE, templates: true };
    const comment = condBeforeTag("{{! the redirect went to the proxy }}");
    expect(run(COND, comment, template)).toHaveLength(1);
    expect(run(COND, condBeforeTag("{{#if redirect}}"), template)).toEqual([]);
    expect(run(COND, condBeforeTag("{{> redirect}}"), template)).toEqual([]);
  });

  it("follows the server's merge of the option lists of the two servers", () => {
    // A virtual host with options of its own does not take over the main server's.
    const own = twoOptionLists(
      "RewriteOptions Inherit",
      "RewriteOptions MergeBase",
    );
    expect(run(HOSTS, own)).toHaveLength(1);
    const none = twoOptionLists(
      "RewriteOptions Inherit",
      "ServerName a.example",
    );
    expect(run(HOSTS, none)).toEqual([]);
    const down = twoOptionLists(
      "RewriteOptions InheritDown",
      "RewriteOptions MergeBase",
    );
    expect(run(HOSTS, down)).toEqual([]);
    const refused = twoOptionLists(
      "RewriteOptions InheritDown",
      "RewriteOptions IgnoreInherit",
    );
    expect(run(HOSTS, refused)).toHaveLength(1);
  });

  it("places a part of an argument with an escaped space on a continued line", () => {
    const id = "rewrite-pattern-no-leading-slash-at-server-level";
    const text = atTop("RewriteRule ^a\\ b$ \\", "    /c [L]");
    const [finding] = run(id, text);
    expect(marked(text, finding!)).toBe("^a");
    expect(apply(text, finding!.fixes![0]!)).toBe(
      atTop("RewriteRule ^/a\\ b$ \\", "    /c [L]"),
    );
  });

  it("keeps the rules when a macro used in the section brings the inherit option", () => {
    const text = conf(
      "<Macro KeepRules>",
      "    RewriteOptions Inherit",
      "</Macro>",
      '<Directory "/srv/www/site">',
      "    RewriteEngine On",
      "    RewriteRule ^a$ b [L]",
      "</Directory>",
      '<Directory "/srv/www/site/app">',
      "    RewriteEngine On",
      "    Use KeepRules",
      "</Directory>",
    );
    expect(run(NESTED, text)).toEqual([]);
    expect(run(NESTED, text.replace("    Use KeepRules\n", ""))).toHaveLength(
      1,
    );
  });
});

describe("rewrite-rules-dropped-by-nested-section, one server after the other", () => {
  const id = "rewrite-rules-dropped-by-nested-section";
  const ruled = ["RewriteEngine On", "RewriteRule ^a$ b [L]"];

  it("takes the nearer section of the virtual host before a main-server one", () => {
    const text = conf(
      ...directoryLines("/srv/www", ...ruled),
      ...hostLines(
        80,
        ...directoryLines("/srv/www/site", "RewriteEngine On"),
        ...directoryLines("/srv/www/site/app", "RewriteBase /app"),
      ),
    );
    // "/srv/www/site" loses the rules; below it there are none left to lose.
    expect(run(id, text).map(startOf)).toEqual(["7:9"]);
  });

  it("takes a main-server section that is nearer than the virtual host's", () => {
    const text = conf(
      ...hostLines(
        80,
        ...directoryLines("/srv/www", ...ruled),
        ...directoryLines("/srv/www/site/app", "RewriteBase /app"),
      ),
      ...directoryLines("/srv/www/site", ...ruled),
    );
    const found = run(id, text);
    expect(found.map(startOf)).toEqual(["7:9", "11:5"]);
    expect(found[0]!.message).toContain(
      '<Directory "/srv/www/site"> (line 10)',
    );
    expect(found[1]!.message).toContain('<Directory "/srv/www"> (line 2)');
  });

  it("names the later of two sections for the same directory", () => {
    const text = conf(
      ...directoryLines("/srv/www", ...ruled),
      ...hostLines(
        80,
        ...directoryLines("/srv/www", ...ruled),
        ...directoryLines("/srv/www/app", "RewriteEngine On"),
      ),
    );
    expect(run(id, text)[0]!.message).toContain("(line 6)");
  });

  it("looks at each virtual host for a main-server section", () => {
    const text = conf(
      ...hostLines(80, ...directoryLines("/srv/www", "RewriteEngine On")),
      ...hostLines(81, ...directoryLines("/srv/www", ...ruled)),
      ...directoryLines("/srv/www/app", "RewriteEngine On"),
    );
    const found = run(id, text);
    expect(found.map(startOf)).toEqual(["13:5"]);
    expect(found[0]!.message).toContain("(line 7)");
  });

  it("does not count a virtual host whose rules a main-server section already replaced", () => {
    const text = conf(
      ...hostLines(80, ...directoryLines("/srv", ...ruled)),
      ...directoryLines("/srv/www", "RewriteEngine On"),
      ...directoryLines("/srv/www/app", "RewriteEngine On"),
    );
    expect(run(id, text).map(startOf)).toEqual(["8:5"]);
  });

  it("forgets a virtual host's rules above a main-server section, also after a side branch", () => {
    const text = conf(
      ...hostLines(
        80,
        ...directoryLines("/srv", ...ruled),
        ...directoryLines("/srv/www/a", "RewriteEngine On"),
      ),
      ...directoryLines("/srv/www", "RewriteEngine On"),
      ...directoryLines("/srv/www/b", "RewriteEngine On"),
    );
    // "/srv/www/a" and "/srv/www/b" stand below "/srv/www", which has no rules.
    expect(run(id, text).map(startOf)).toEqual(["11:5"]);
  });

  it("finds the virtual host that still has rules when another one has lost its own", () => {
    const text = conf(
      ...hostLines(
        80,
        ...directoryLines("/srv", ...ruled),
        ...directoryLines("/srv/www", "RewriteEngine On"),
      ),
      ...hostLines(81, ...directoryLines("/srv/www", ...ruled)),
      ...directoryLines("/srv/www/app", "RewriteEngine On"),
    );
    const found = run(id, text);
    expect(found.map(startOf)).toEqual(["7:9", "17:5"]);
    expect(found[1]!.message).toContain("(line 11)");
  });

  it("stays silent when the virtual host hands its rules down", () => {
    const parent = directoryLines("/srv/www", ...ruled);
    const child = directoryLines("/srv/www/app", "RewriteEngine On");
    const plain = conf(...hostLines(80, ...parent), ...child);
    expect(run(id, plain)).toHaveLength(1);
    const handedDown = conf(
      ...hostLines(80, "RewriteOptions InheritDown", ...parent),
      ...child,
    );
    expect(run(id, handedDown)).toEqual([]);
  });

  it("leaves a directory to rewrite-without-followsymlinks when every request there gets 403", () => {
    const text = conf(
      ...directoryLines("/srv/www", ...ruled, "Options None"),
      ...directoryLines("/srv/www/app", ...ruled),
    );
    const rules = (options: LintOptions): string[] =>
      lint(text, options)
        .diagnostics.filter((finding) => finding.range.start.line === 6)
        .map((finding) => finding.rule);
    expect(rules(WHOLE)).toEqual(["rewrite-without-followsymlinks"]);
    const off = { "rewrite-without-followsymlinks": "off" } as const;
    expect(rules({ ...WHOLE, rules: off })).toEqual([id]);
  });

  it("stays quick with directories nested many levels deep", () => {
    const lines: string[] = [];
    let path = "/srv";
    for (let i = 0; i < 1500; i++) {
      path += `/d${i}`;
      lines.push(
        ...directoryLines(path, "RewriteEngine On", "RewriteRule ^a$ b"),
      );
    }
    const text = lines.join("\n") + "\n";
    const document = parse(text);
    const catalog = defaultCatalog();
    const model = analyze(document, catalog, WHOLE);
    model.directives("RewriteRule");
    const rule = rewriteRules.find((one) => one.meta.id === id)!;
    let count = 0;
    const started = cpuMs();
    rule.check({
      document,
      catalog,
      model,
      options: { ...WHOLE, rules: { "rewrite-without-followsymlinks": "off" } },
      report: () => count++,
    });
    const took = cpuMs() - started;
    expect(count).toBe(1499);
    // Comparing each directory with every parent took about three seconds here.
    expect(took).toBeLessThan(400);
  });
});

describe("rewrite rules, one owner for one word", () => {
  const ENGINE = "rewrite-without-engine";

  it("reports a rule that runs nowhere as ignored, and not as left out by a virtual host", () => {
    const text = conf(
      "RewriteRule ^/old$ /new [L]",
      "<VirtualHost *:80>",
      "    ServerName a.example",
      "</VirtualHost>",
    );
    expect(rulesAt(text, 0)).toEqual([ENGINE]);
    const off = { ...WHOLE, rules: { [ENGINE]: "off" } } as const;
    expect(rulesAt(text, 0, off)).toEqual([
      "rewrite-vhost-rules-not-inherited",
    ]);
  });

  it("reports an ignored rule in <Location> as ignored only", () => {
    const text = conf(
      '<Location "/app">',
      "    RewriteRule ^old$ /new",
      "</Location>",
    );
    expect(rulesAt(text, 1)).toEqual([ENGINE]);
    const off = { ...WHOLE, rules: { [ENGINE]: "off" } } as const;
    expect(rulesAt(text, 1, off)).toEqual(["rewrite-in-non-directory-section"]);
    // In a piece of a configuration the switch may be in another file.
    expect(rulesAt(text, 1, FRAGMENT).toSorted()).toEqual([
      "rewrite-in-non-directory-section",
      ENGINE,
    ]);
  });

  it("leaves every line to module-not-loaded when the module list has no mod_rewrite", () => {
    const text = conf(
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
      "RewriteCond %{NOPE} =1",
      "RewriteRule ^old$ //%{REQUEST_URI} [R]",
      "RewriteCond %{REQUEST_FILENAME} -f",
      '<Location "/app">',
      "    RewriteRule ^x$ /y",
      "</Location>",
    );
    const all = (options: LintOptions): string[] => [
      ...new Set(lint(text, options).diagnostics.map(({ rule }) => rule)),
    ];
    const own = new Set(rewriteRules.map((rule) => rule.meta.id));
    const complete = { wholeConfig: true };
    expect(all(complete).filter((rule) => own.has(rule))).toEqual([]);
    expect(all(complete)).toContain("module-not-loaded");
    const off = {
      wholeConfig: true,
      rules: { "module-not-loaded": "off" },
    } as const;
    expect(
      all(off)
        .filter((rule) => own.has(rule))
        .toSorted(),
    ).toEqual([
      "rewrite-cond-without-rule",
      "rewrite-pattern-no-leading-slash-at-server-level",
      "rewrite-redirect-double-slash",
      "rewrite-request-filename-at-server-level",
      "rewrite-unknown-variable",
      ENGINE,
    ]);
    // In a piece of a configuration the module may be loaded elsewhere.
    expect(all({}).some((rule) => own.has(rule))).toBe(true);
  });
});

describe("rewrite rules, how far a fix can be trusted", () => {
  it("marks a fix that wakes up a line that did nothing as manual", () => {
    expect(
      firstFix(
        "rewrite-pattern-leading-slash-in-directory",
        inDirectory("RewriteRule ^/old$ new [L]"),
      ).applicability,
    ).toBe("manual");
    expect(
      firstFix(
        "rewrite-pattern-no-leading-slash-at-server-level",
        atTop("RewriteRule ^old$ /new [L]"),
      ).applicability,
    ).toBe("manual");
    expect(
      firstFix(
        "rewrite-unknown-variable",
        atTop("RewriteRule ^ - [E=A:%{HTTP_X_REAL_IP}]"),
      ).applicability,
    ).toBe("manual");
  });

  it("marks the fixes that choose for the writer as manual", () => {
    expect(
      firstFix("rewrite-without-engine", conf("RewriteRule ^/a$ /b [L]"))
        .applicability,
    ).toBe("manual");
    expect(
      firstFix(
        "rewrite-redirect-double-slash",
        atTop("RewriteRule ^ https://example.com/%{REQUEST_URI} [R]"),
      ).applicability,
    ).toBe("manual");
    const tests = run(
      "rewrite-request-filename-at-server-level",
      atTop("RewriteCond %{REQUEST_FILENAME} !-f", "RewriteRule ^ /index.html"),
    )[0]!.fixes!;
    expect(tests).toHaveLength(2);
    expect(tests.map((fix) => fix.applicability)).toEqual(["manual", "manual"]);
  });
});

/** The findings about the flags of one condition. */
const condFlags = (flags: string): Diagnostic[] =>
  run(
    "rewrite-invalid-flags",
    atTop(`RewriteCond %{HTTPS} on ${flags}`, "RewriteRule ^ -"),
  );

describe("rewrite-invalid-flags", () => {
  const id = "rewrite-invalid-flags";

  it("takes the spaces out of the flags", () => {
    const text = atTop("RewriteRule ^/a$ /b [R=301, L]");
    const [finding] = run(id, text);
    expect(finding!.severity).toBe("error");
    expect(marked(text, finding!)).toBe("[R=301, L]");
    expect(finding!.message).toBe(
      'An argument ends at a space, so the server reads "[R=301," as all of the flags and finds no closing "]". The server refuses to start. Write the flags without spaces: "[R=301,L]".',
    );
    expect(finding!.fixes![0]!.applicability).toBe("safe");
    const fixed = apply(text, finding!.fixes![0]!);
    expect(fixed).toBe(atTop("RewriteRule ^/a$ /b [R=301,L]"));
    expect(run(id, fixed)).toEqual([]);
  });

  it.each([
    ["[QSA,L", "[QSA,L]", "safe"],
    ["[R=301,]", "[R=301]", "safe"],
    ["[ R=301 , L ]", "[R=301,L]", "safe"],
    // The word may also be the end of a target with a space in it.
    ["last", "[last]", "manual"],
  ])("repairs %s to %s", (flags, better, trust) => {
    const text = atTop(`RewriteRule ^/a$ /b ${flags}`);
    const [fix] = run(id, text)[0]!.fixes!;
    expect(fix!.applicability).toBe(trust);
    expect(apply(text, fix!)).toBe(atTop(`RewriteRule ^/a$ /b ${better}`));
  });

  it.each([
    ["[R=301 L]", "Separate the flags with commas and no spaces"],
    ["[R=301, X]", 'finds no closing "]"'],
    ["[QSA,X", 'have no closing "]"'],
    ["document.html", "put quotes around the two"],
    ["[X]", 'RewriteRule has no flag named "X"'],
    ["[OR]", '"OR" is a flag of RewriteCond, not of RewriteRule'],
    ["[R=999]", '"999" is not an HTTP status code'],
    ["[]", "holds no flag"],
  ])("reports %s and offers no fix", (flags, words) => {
    const text = atTop(`RewriteRule ^/a$ /b ${flags}`);
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain(words);
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("knows the flags of a condition", () => {
    expect(condFlags("[NC,OR]")).toEqual([]);
    expect(condFlags("[NC")[0]!.fixes![0]!.applicability).toBe("safe");
    expect(condFlags("[L]")[0]!.message).toContain(
      '"L" is a flag of RewriteRule, not of RewriteCond. The server refuses to start. Its flags are NC, OR and NV.',
    );
  });

  it("is a warning in a block the server may skip, and says 500 for .htaccess", () => {
    const text = conf(
      "<IfDefine OLD>",
      "    RewriteRule ^/a$ /b [X]",
      "</IfDefine>",
    );
    expect(run(id, text)[0]!.severity).toBe("warning");
    const htaccess = run(id, atTop("RewriteRule ^a$ /b [X]"), HTACCESS);
    expect(htaccess[0]!.message).toContain("fails with an error 500.");
  });

  it("says nothing when a part of the line is filled in later", () => {
    for (const flags of ["{{flags}}", "[L,{{more}}]", "${FLAGS}", "[L ${M}"]) {
      expect(run(id, atTop(`RewriteRule ^/a$ /b ${flags}`))).toEqual([]);
    }
  });
});

describe("rewrite-invalid-pattern", () => {
  const id = "rewrite-invalid-pattern";

  it("underlines the character that is wrong", () => {
    const text = atTop("RewriteCond %{HTTP_HOST} !^(www\\.", "RewriteRule ^ -");
    const [finding] = run(id, text);
    expect(finding!.severity).toBe("error");
    expect(startOf(finding!)).toBe("2:28");
    expect(marked(text, finding!)).toBe("(");
    expect(finding!.message).toBe(
      '"^(www\\." is not a valid regular expression: a "(" has no ")" that closes it. The server refuses to start. Close the group, or write "\\(" for a plain bracket.',
    );
    expect(finding!.fixes).toBeUndefined();
  });

  it.each([
    ["*.php", "nothing before it to repeat"],
    ["a|+b", "nothing before it to repeat"],
    ["^js/**", "follows another repeat mark"],
    ["^(a|b))$", 'has no "(" before it'],
    ["^[a-z", 'has no "]" that closes it'],
    ["^[]", 'has no "]" that closes it'],
  ])("reports %s", (pattern, words) => {
    const found = run(id, atTop(`RewriteRule ${pattern} /b`));
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain(words);
  });

  // Each was given to httpd -t 2.4.67, which takes it.
  it.each([
    "^a++b*?c??$",
    "^a{2}+b{x}*$",
    "^[^]]*[[:alpha:]*]$",
    "^\\(\\*\\[$",
    "^(?!a)(?:b)(?<n>c)*$",
    "^a}*]$",
    "\\Q(*\\E",
  ])("takes %s", (pattern) => {
    expect(run(id, atTop(`RewriteRule ${pattern} /b`))).toEqual([]);
  });

  it("is a warning in a block the server may skip", () => {
    const text = conf("<IfDefine A>", "    RewriteRule ( /b", "</IfDefine>");
    expect(run(id, text)[0]!.severity).toBe("warning");
  });
});
