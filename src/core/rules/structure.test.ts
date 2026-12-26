/**
 * What the fixtures in `fixtures/` cannot show for the structure rules: the
 * exact place of each finding, the wording of the main cases, every fix
 * applied to the text, and when a rule must keep quiet.
 */
import { describe, expect, it } from "vitest";
import { analyze, patternFault } from "../analysis/index.ts";
import { walk, type Section } from "../ast.ts";
import { createCatalog, type CatalogDirective } from "../catalog.ts";
import { fixApplicability, type Diagnostic, type Fix } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";
import { parse } from "../parser.ts";
import { mayStandAt, placeAnswer, rules } from "./structure.ts";
import { closeNames, editDistance } from "./structure/names.ts";
import { defaultCatalog } from "../catalog-data.ts";
import { cpuMs } from "../testing/cpu-time.ts";

const NBSP = "\u00a0";
const BOM = "\uFEFF";

const conf = (...lines: string[]): string => lines.join("\n") + "\n";

/** A whole configuration whose module list is not shown, as in the fixtures. */
const WHOLE: LintOptions = { wholeConfig: true, assumeModulesLoaded: true };

const ids = new Set(rules.map((rule) => rule.meta.id));

/** The findings of the structure rules; with `rule`, of that rule only. */
function find(
  text: string,
  rule?: string,
  options: LintOptions = WHOLE,
): Diagnostic[] {
  const { diagnostics, failures } = lint(text, options);
  expect(failures).toEqual([]);
  return diagnostics.filter((d) => (rule ? d.rule === rule : ids.has(d.rule)));
}

/** The one finding of a rule. */
function only(text: string, rule: string, options?: LintOptions): Diagnostic {
  const found = find(text, rule, options);
  expect(found).toHaveLength(1);
  return found[0]!;
}

/** The text a finding underlines. Also checks that line and column agree with the offset. */
function underlined(text: string, diagnostic: Diagnostic): string {
  const { start, end } = diagnostic.range;
  const before = text.slice(0, start.offset).split("\n");
  expect(start.line).toBe(before.length - 1);
  expect(start.character).toBe(before[before.length - 1]!.length);
  return text.slice(start.offset, end.offset);
}

function apply(text: string, fix: Fix): string {
  const edits = fix.edits.toSorted(
    (a, b) => b.range.start.offset - a.range.start.offset,
  );
  let result = text;
  for (const edit of edits) {
    result =
      result.slice(0, edit.range.start.offset) +
      edit.newText +
      result.slice(edit.range.end.offset);
  }
  return result;
}

/** The text after the finding's only fix. */
function fixed(text: string, diagnostic: Diagnostic): string {
  expect(diagnostic.fixes).toHaveLength(1);
  return apply(text, diagnostic.fixes![0]!);
}

describe("the structure rules", () => {
  it("have unique ids, a description that is one sentence, and a manual page", () => {
    expect(ids.size).toBe(rules.length);
    for (const { meta } of rules) {
      expect(meta.id).toMatch(/^[a-z]+(?:-[a-z]+)*$/);
      expect(meta.description).toMatch(/^[A-Z].*\.$/);
      expect(meta.url).toMatch(/^https:\/\/httpd\.apache\.org\/docs\/2\.4\//);
    }
  });

  it("find nothing in a small valid configuration", () => {
    const text = conf(
      'ServerRoot "/usr/local/apache2"',
      "Listen 80",
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
      "LoadModule authz_core_module modules/mod_authz_core.so",
      "ServerName www.example.com",
      'DocumentRoot "/srv/www"',
      '<Directory "/srv/www">',
      "    Options Indexes FollowSymLinks",
      "    AllowOverride None",
      "    Require all granted",
      "</Directory>",
    );
    expect(find(text, undefined, {})).toEqual([]);
  });

  it("can be switched off or given another severity one by one", () => {
    const text = conf("Timeout 30 60", "KeepAlive yes");
    const off = lint(text, {
      ...WHOLE,
      rules: { "wrong-argument-count": "off", "invalid-keyword": "warning" },
    }).diagnostics;
    expect(off.map((d) => [d.rule, d.severity])).toEqual([
      ["invalid-keyword", "warning"],
    ]);
  });

  it("are silenced by a comment on the line above", () => {
    const text = conf(
      "# httpd-lint: disable-next-line wrong-argument-count",
      "Timeout 30 60",
    );
    expect(find(text)).toEqual([]);
  });

  it("stay fast on a file of 5,000 lines", () => {
    const lines: string[] = [];
    for (let i = 0; i < 500; i++) {
      lines.push(
        `<VirtualHost *:80>`,
        `    ServerName site${i}.example.com`,
        `    DocumentRoot "/srv/www/site${i}"`,
        `    <Directory "/srv/www/site${i}">`,
        `        Options Indexes`,
        `        Require all granted`,
        `    </Directory>`,
        `    Timeout 30 # seconds`,
        `    KeepAlive On`,
        `</VirtualHost>`,
      );
    }
    const text = conf(...lines);
    const started = cpuMs();
    const found = find(text, "hash-not-a-comment");
    expect(found).toHaveLength(500);
    expect(cpuMs() - started).toBeLessThan(2000);
  });
});

describe("the parser's problems as findings", () => {
  it("underlines the opening tag of a section that is never closed", () => {
    const text = conf("<VirtualHost *:80>", "    ServerName a.example.com");
    const d = only(text, "unclosed-section");
    expect(underlined(text, d)).toBe("<VirtualHost *:80>");
    expect(d.severity).toBe("error");
    expect(d.message).toBe(
      "<VirtualHost> is never closed. The server refuses to start. Add </VirtualHost> where the section ends.",
    );
    expect(d.fixes).toBeUndefined();
  });

  it("underlines a closing tag with nothing to close", () => {
    const text = conf("ServerSignature Off", "</Directory>");
    const d = only(text, "stray-closing-tag");
    expect(underlined(text, d)).toBe("</Directory>");
    expect(d.message).toContain(
      "</Directory> closes a section that is not open here",
    );
  });

  it("names the section that is open when the closing tag is for another", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "</VirtualHosts>",
      "</VirtualHost>",
    );
    const d = only(text, "mismatched-closing-tag");
    expect(underlined(text, d)).toBe("</VirtualHosts>");
    expect(d.message).toBe(
      "</VirtualHosts> does not close <VirtualHost>, the section that is open here. The server expects </VirtualHost> and refuses to start. Correct the name, or close <VirtualHost> first.",
    );
  });

  it('adds the ">" an opening tag lacks', () => {
    const text = conf('<Directory "/srv/www"', "</Directory>");
    const d = only(text, "missing-closing-bracket");
    expect(underlined(text, d)).toBe('<Directory "/srv/www"');
    expect(d.message).toContain('<Directory has no ">" at the end of its line');
    expect(fixed(text, d)).toBe(conf('<Directory "/srv/www">', "</Directory>"));
  });

  it('adds the ">" a closing tag lacks', () => {
    const text = conf('<Directory "/srv/www">', "</Directory");
    const d = only(text, "missing-closing-bracket");
    expect(underlined(text, d)).toBe("</Directory");
    expect(fixed(text, d)).toBe(conf('<Directory "/srv/www">', "</Directory>"));
  });

  it('offers no fix when the line goes on after the ">"', () => {
    const text = conf(
      '<Directory "/srv/www">',
      "<RequireAll> Require all granted",
      "</RequireAll>",
      "</Directory>",
    );
    const d = only(text, "missing-closing-bracket");
    expect(d.message).toContain(
      'The line of <RequireAll> goes on after its ">"',
    );
    expect(d.fixes).toBeUndefined();
  });

  it('reports a "<" with no name after it', () => {
    const text = conf('< Directory "/srv/www">');
    const d = only(text, "empty-section-name");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe('< Directory "/srv/www">');
  });

  it("warns about a quote that is never closed, at the argument", () => {
    const text = conf('ServerAdmin "webmaster@example.com');
    const d = only(text, "unclosed-quote");
    expect(d.severity).toBe("warning");
    expect(underlined(text, d)).toBe('"webmaster@example.com');
  });

  it("leaves a lopsided section inside a macro alone", () => {
    const text = conf(
      "<Macro Open $path>",
      "    <Directory $path>",
      "</Macro>",
    );
    expect(find(text, "unclosed-section")).toEqual([]);
  });
});

describe("byte-order-mark", () => {
  it("underlines the mark and removes it", () => {
    const text = BOM + conf("ServerSignature Off");
    const d = only(text, "byte-order-mark");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe(BOM);
    expect(fixed(text, d)).toBe(conf("ServerSignature Off"));
  });

  it("is the only finding: the first name is not reported as unknown", () => {
    const text = BOM + conf("ServerSignature Off");
    expect(find(text).map((d) => d.rule)).toEqual(["byte-order-mark"]);
  });

  it("says nothing about the same character further down", () => {
    const text = conf("ServerSignature Off", `SetEnv MARK "${BOM}"`);
    expect(find(text, "byte-order-mark")).toEqual([]);
  });
});

/** A last line of exactly `length` bytes with no line break after it. */
const lastLine = (length: number, head = "SetEnv NOTE "): string =>
  head + "x".repeat(length - head.length);

describe("ignored-line", () => {
  it("underlines a line that starts with an empty quoted string", () => {
    const text = conf("ServerSignature Off", '"" Timeout 30');
    const d = only(text, "ignored-line");
    expect(d.severity).toBe("warning");
    expect(underlined(text, d)).toBe('"" Timeout 30');
  });

  it("reports a last line of 206 bytes with no line break, and adds the break", () => {
    const text = conf("ServerSignature Off") + lastLine(206);
    const d = only(text, "ignored-line");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe(lastLine(206));
    expect(d.message).toContain("exactly 206 bytes");
    expect(fixed(text, d)).toBe(text + "\n");
  });

  it("reports 414 bytes too, the size the server's buffer grows to", () => {
    const text = conf("ServerSignature Off") + lastLine(414);
    expect(only(text, "ignored-line").message).toContain("exactly 414 bytes");
  });

  it("counts bytes, not characters", () => {
    const head = "SetEnv NOTE é";
    // é is two bytes: 205 characters make 206 bytes.
    const text = head + "x".repeat(205 - head.length);
    expect(find(text, "ignored-line")).toHaveLength(1);
    expect(find(text + "x", "ignored-line")).toEqual([]);
  });

  it("counts a line joined by a backslash as one line", () => {
    const first = "SetEnv NOTE \\\n";
    const text = first + "x".repeat(206 - "SetEnv NOTE ".length);
    expect(find(text, "ignored-line")).toHaveLength(1);
  });

  it.each([205, 207, 413, 415])("says nothing at %i bytes", (length) => {
    expect(find(lastLine(length), "ignored-line")).toEqual([]);
  });

  it("says nothing when the file ends in a line break", () => {
    expect(find(lastLine(206) + "\n", "ignored-line")).toEqual([]);
  });

  it("says nothing when an earlier line of that length has grown the buffer", () => {
    const text = `# ${"c".repeat(204)}\n` + lastLine(206);
    expect(find(text, "ignored-line")).toEqual([]);
    // A buffer grown to 414 still drops a last line of 414 bytes.
    const grown = `# ${"c".repeat(204)}\n` + lastLine(414);
    expect(find(grown, "ignored-line")).toHaveLength(1);
  });

  it("says nothing when the last line is a comment", () => {
    expect(find(lastLine(206, "# note "), "ignored-line")).toEqual([]);
  });

  it("says nothing in a template, where the lengths are not final", () => {
    const text = conf("{{#each hosts}}", "{{/each}}") + lastLine(206);
    expect(find(text, "ignored-line")).toEqual([]);
  });

  it("is a warning in a .htaccess file", () => {
    const d = only(lastLine(206), "ignored-line", { fileKind: "htaccess" });
    expect(d.severity).toBe("warning");
  });
});

describe("comment-continuation", () => {
  it("underlines the backslash and names the line that is lost", () => {
    const text = conf(
      "# The old site was in C:\\sites\\",
      "ServerSignature Off",
    );
    const d = only(text, "comment-continuation");
    expect(d.severity).toBe("warning");
    expect(underlined(text, d)).toBe("\\");
    expect(d.range.start.line).toBe(0);
    expect(d.message).toContain("never reads the ServerSignature line below");
    expect(d.fixes).toBeUndefined();
  });

  it("reports a section tag that the comment takes with it", () => {
    const text = conf("# site \\", "</VirtualHost>");
    expect(only(text, "comment-continuation").message).toContain(
      "</VirtualHost line",
    );
  });

  it("says nothing when the next line is prose", () => {
    const text = conf("# A comment that goes on \\", "over two lines");
    expect(find(text, "comment-continuation")).toEqual([]);
  });
});

describe("backslash-before-whitespace", () => {
  it("underlines the backslash and removes the spaces after it", () => {
    const text = "Options Indexes \\  \n    FollowSymLinks\n";
    const d = only(text, "backslash-before-whitespace");
    expect(underlined(text, d)).toBe("\\");
    expect(d.message).toContain("does not join the next line to Options");
    expect(fixed(text, d)).toBe("Options Indexes \\\n    FollowSymLinks\n");
  });

  it("offers no fix when no line follows that could be joined", () => {
    const text = "SetEnv SHARE \\ \n\nServerSignature Off\n";
    expect(only(text, "backslash-before-whitespace").fixes).toBeUndefined();
  });

  it("keeps the line ending of a file with CRLF", () => {
    const text = "Options Indexes \\ \r\n    FollowSymLinks\r\n";
    const d = only(text, "backslash-before-whitespace");
    expect(fixed(text, d)).toBe("Options Indexes \\\r\n    FollowSymLinks\r\n");
  });
});

describe("name-trailing-bracket", () => {
  it('underlines the ">" after a directive name and removes it', () => {
    const text = conf("ServerAdmin> webmaster@example.com");
    const d = only(text, "name-trailing-bracket");
    expect(d.severity).toBe("warning");
    expect(underlined(text, d)).toBe(">");
    expect(d.range.start.character).toBe(11);
    expect(fixed(text, d)).toBe(conf("ServerAdmin webmaster@example.com"));
  });

  it('removes the ">" after a section name', () => {
    const text = conf('<Directory> "/srv/www">', "</Directory>");
    const d = only(text, "name-trailing-bracket");
    expect(d.message).toContain("as if it started with <Directory and a space");
    expect(fixed(text, d)).toBe(conf('<Directory "/srv/www">', "</Directory>"));
  });
});

describe("text-after-tag", () => {
  it("underlines a directive after the opening tag, as a warning without a fix", () => {
    const text = conf('<Directory "/srv/www"> Options None', "</Directory>");
    const d = only(text, "text-after-tag");
    expect(d.severity).toBe("warning");
    expect(underlined(text, d)).toBe("Options None");
    expect(d.fixes).toBeUndefined();
  });

  it("moves a comment after the opening tag to the line above", () => {
    const text = conf(
      "<VirtualHost *:80>",
      '    <Directory "/srv/www"> # the site',
      "    </Directory>",
      "</VirtualHost>",
    );
    const d = only(text, "text-after-tag");
    expect(d.severity).toBe("information");
    expect(underlined(text, d)).toBe("# the site");
    expect(fixed(text, d)).toBe(
      conf(
        "<VirtualHost *:80>",
        "    # the site",
        '    <Directory "/srv/www">',
        "    </Directory>",
        "</VirtualHost>",
      ),
    );
  });

  it("moves a comment after the closing tag to the line above", () => {
    const text = conf('<Directory "/srv/www">', "</Directory> # end");
    const d = only(text, "text-after-tag");
    expect(d.severity).toBe("information");
    expect(fixed(text, d)).toBe(
      conf('<Directory "/srv/www">', "# end", "</Directory>"),
    );
  });

  it("is an error after the closing tag of a conditional section the server reads", () => {
    const text = conf("<IfModule mod_so.c>", "</IfModule> # mod_so");
    const d = only(text, "text-after-tag");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe("# mod_so");
    expect(fixed(text, d)).toBe(
      conf("<IfModule mod_so.c>", "# mod_so", "</IfModule>"),
    );
  });

  it("is a warning when the server may or may not read the section", () => {
    const text = conf("<IfDefine STAGING>", "</IfDefine> # staging");
    expect(only(text, "text-after-tag").severity).toBe("warning");
  });

  it("is a note when the server skips the section", () => {
    const text = conf(
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
      "<IfModule mod_headers.c>",
      "</IfModule> # headers",
    );
    const d = only(text, "text-after-tag", { wholeConfig: true });
    expect(d.severity).toBe("information");
  });

  it("warns about text after the tags of a macro, which the server logs", () => {
    const text = conf("<Macro Site $name> first", "</Macro> last");
    const found = find(text, "text-after-tag");
    expect(found.map((d) => [d.severity, underlined(text, d)])).toEqual([
      ["warning", "first"],
      ["warning", "last"],
    ]);
  });
});

describe("conditional-section-end", () => {
  it("is an error for a section the server skips and that is never closed", () => {
    const text = conf(
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
      "<IfModule mod_headers.c>",
      '    Header set X-Frame-Options "DENY"',
    );
    const d = only(text, "conditional-section-end", { wholeConfig: true });
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe("IfModule");
    expect(d.message).toContain("<IfModule> is never closed");
  });

  it("is a warning when the condition is not known", () => {
    const text = conf("<IfDefine STAGING>", "    ServerSignature On");
    expect(only(text, "conditional-section-end").severity).toBe("warning");
  });

  it("is silent when the define is known to be set", () => {
    const text = conf("<IfDefine STAGING>", "    ServerSignature On");
    expect(
      find(text, "conditional-section-end", {
        ...WHOLE,
        knownDefines: ["STAGING"],
      }),
    ).toEqual([]);
  });

  it('removes the ">" that makes a skipped section fail', () => {
    const text = conf(
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
      "<IfModule mod_headers.c>",
      '<Directory> "/srv/www">',
      "</Directory>",
      "</IfModule>",
    );
    const d = only(text, "conditional-section-end", { wholeConfig: true });
    expect(underlined(text, d)).toBe(">");
    expect(d.range.start.line).toBe(2);
    expect(fixed(text, d)).toContain('\n<Directory "/srv/www">\n');
  });

  it("underlines a closing tag the server does not take as one", () => {
    const text = conf("<IfModule mod_so.c>", '"</IfModule>"');
    const d = only(text, "conditional-section-end");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe('"</IfModule>"');
  });
});

describe("unknown-directive", () => {
  it("underlines the name, offers the one close name and renames it", () => {
    const text = conf("ServerNmae www.example.com");
    const d = only(text, "unknown-directive");
    expect(d.severity).toBe("warning");
    expect(underlined(text, d)).toBe("ServerNmae");
    expect(d.message).toBe(
      "ServerNmae is not a directive of any Apache module. Did you mean ServerName? The server refuses to start unless a module from outside the Apache distribution provides it.",
    );
    expect(fixed(text, d)).toBe(conf("ServerName www.example.com"));
  });

  it("renames both tags of a misspelt section", () => {
    const text = conf('<Directroy "/srv/www">', "</Directroy>");
    const d = only(text, "unknown-directive");
    expect(underlined(text, d)).toBe("Directroy");
    expect(d.message).toContain("Did you mean <Directory>?");
    expect(fixed(text, d)).toBe(conf('<Directory "/srv/www">', "</Directory>"));
  });

  it("lists several close names and then offers no fix", () => {
    const two = only(conf("SetEnvI STAGE test"), "unknown-directive");
    expect(two.message).toContain("Did you mean SetEnv or SetEnvIf?");
    expect(two.fixes).toBeUndefined();
  });

  it("is a note when nothing is close and the module list is not known", () => {
    const d = only(conf("FooBarBaz 1"), "unknown-directive");
    expect(d.severity).toBe("information");
    expect(d.fixes).toBeUndefined();
  });

  it("is an error when the file lists every module, for then it is certain", () => {
    const text = conf(
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
      "php_value memory_limit 256M",
    );
    const d = only(text, "unknown-directive", { wholeConfig: true });
    expect(d.severity).toBe("error");
    expect(d.message).toContain("No module loaded in this file provides it");
  });

  it("only notes a name that is one slip away when the file loads a module from outside the distribution", () => {
    const text = conf(
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
      "LoadModule php_module modules/libphp.so",
      "php_value memory_limit 256M",
      "ServerNmae www.example.com",
    );
    const d = only(text, "unknown-directive", { wholeConfig: true });
    expect(d.severity).toBe("information");
    expect(d.message).toBe(
      "ServerNmae is not a directive of any Apache module. Did you mean ServerName? This file loads a module that this tool does not know, and that module may provide the name.",
    );
    expect(d.fixes!.map((fix) => fix.applicability)).toEqual(["manual"]);
  });

  it("is silent beside a module from outside about names that are not that close", () => {
    const text = conf(
      "LoadModule security2_module modules/mod_security2.so",
      "SecRuleEngine On",
      "SrverNmae www.example.com",
      "ModPagespeedEnable On",
      "server_name www.example.com",
      "<Section x>",
      "</Section>",
    );
    expect(find(text, "unknown-directive", {})).toEqual([]);
  });

  it("is silent for well-known outside names in a fragment", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    WSGIScriptAlias / /srv/www/app.wsgi",
      "    php_admin_value open_basedir /srv/www",
      "    SecRuleEngine On",
      "    PassengerRuby /usr/bin/ruby",
      "</VirtualHost>",
    );
    expect(find(text, "unknown-directive", {})).toEqual([]);
  });

  it("is silent for a name with a template tag or a variable in it", () => {
    const text = conf("{{#if x}}", "{{/if}}", "Foo{{name}} 1", "${NAME}Bar 1");
    expect(find(text, "unknown-directive")).toEqual([]);
  });

  it("is silent in a section the server skips, and inside <IfModule> for an unknown module", () => {
    const text = conf(
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
      "<IfModule mod_headers.c>",
      "    FooBarBaz 1",
      "</IfModule>",
      "<IfModule mod_foo.c>",
      "    FooBarBaz 1",
      "</IfModule>",
    );
    expect(find(text, "unknown-directive", { wholeConfig: true })).toEqual([]);
  });

  it("still reports a slip inside <IfModule> for a module the catalog knows", () => {
    const text = conf(
      "<IfModule mod_headers.c>",
      "    Haeder set X-A b",
      "</IfModule>",
    );
    expect(only(text, "unknown-directive").message).toContain(
      "Did you mean Header?",
    );
  });
});

describe("spelling suggestions", () => {
  it("counts a swap of two neighbours as one slip", () => {
    expect(editDistance("servernmae", "servername", 3)).toBe(1);
    expect(editDistance("optins", "options", 3)).toBe(1);
    expect(editDistance("abc", "xyz", 2)).toBe(3);
    expect(editDistance("a", "abcdef", 2)).toBe(3);
  });

  it("offers only the nearest names, and none for a far one", () => {
    const catalog = defaultCatalog();
    expect(closeNames(catalog, "DocumentRoto", false)).toEqual([
      "DocumentRoot",
    ]);
    expect(closeNames(catalog, "Directry", true)).toEqual(["Directory"]);
    expect(closeNames(catalog, "Directory", false)).toEqual([]);
    expect(closeNames(catalog, "WSGIScriptAlias", false)).toEqual([]);
    // A name the server only knows to refuse is never offered.
    expect(closeNames(catalog, "Prot", false)).not.toContain("Port");
  });
});

describe("section-directive-mixup", () => {
  it("underlines a section name written as a directive", () => {
    const text = conf('Directory "/srv/www"');
    const d = only(text, "section-directive-mixup");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe("Directory");
    expect(d.message).toContain("Directory is a section, not a directive");
    expect(find(text, "unknown-directive")).toEqual([]);
  });

  it("underlines a directive name written as a section", () => {
    const text = conf("<ServerName www.example.com>", "</ServerName>");
    const d = only(text, "section-directive-mixup");
    expect(underlined(text, d)).toBe("ServerName");
    expect(d.message).toContain("ServerName is a directive, not a section");
  });

  it("accepts a name that is both", () => {
    const text = conf(
      "MDomain example.com",
      "<MDomain example.org>",
      "</MDomain>",
    );
    expect(find(text, "section-directive-mixup")).toEqual([]);
  });

  it("is a warning in a section the server may skip", () => {
    const text = conf("<IfDefine OLD>", 'Directory "/srv/www"', "</IfDefine>");
    expect(only(text, "section-directive-mixup").severity).toBe("warning");
  });
});

/** The message for a deprecated name that has no fix. */
function adviceWithoutFix(line: string): string {
  const d = only(conf(line), "deprecated-directive");
  expect(d.fixes).toBeUndefined();
  return d.message;
}

describe("deprecated-directive and removed-directive", () => {
  it("renames a deprecated name to the one that replaced it", () => {
    const text = conf("MaxClients 150");
    const d = only(text, "deprecated-directive");
    expect(d.severity).toBe("information");
    expect(underlined(text, d)).toBe("MaxClients");
    expect(d.message).toBe(
      "MaxClients is the old name of MaxRequestWorkers and is deprecated. Use MaxRequestWorkers instead.",
    );
    expect(fixed(text, d)).toBe(conf("MaxRequestWorkers 150"));
  });

  it("renames MaxRequestsPerChild too", () => {
    const text = conf("MaxRequestsPerChild 1000");
    expect(fixed(text, only(text, "deprecated-directive"))).toBe(
      conf("MaxConnectionsPerChild 1000"),
    );
  });

  it("says what to do, without a fix, when there is no new name", () => {
    expect(adviceWithoutFix("NameVirtualHost *:80")).toBe(
      "NameVirtualHost is deprecated. It has no effect any more. Remove the line.",
    );
    expect(adviceWithoutFix("H2SerializeHeaders on")).toBe(
      "H2SerializeHeaders is deprecated. It has no effect any more. Remove the line.",
    );
    expect(adviceWithoutFix("DefaultType text/plain")).toBe(
      "DefaultType is deprecated. It has no effect any more. Remove the line, and set media types with AddType or ForceType.",
    );
    expect(
      adviceWithoutFix('SSLCertificateChainFile "/etc/ssl/chain.crt"'),
    ).toBe(
      "SSLCertificateChainFile is deprecated. Add the intermediate certificates to the file that SSLCertificateFile names, then remove the line.",
    );
  });

  it("renames MDDriveMode, which the manual calls the old name for MDRenewMode", () => {
    const text = conf("MDDriveMode always");
    const d = only(text, "deprecated-directive");
    expect(d.message).toBe(
      "MDDriveMode is the old name of MDRenewMode and is deprecated. Use MDRenewMode instead.",
    );
    expect(fixed(text, d)).toBe(conf("MDRenewMode always"));
  });

  it("says what to use in place of a name that is gone, in a few short sentences", () => {
    const text = conf("LockFile /var/lock/httpd.lock");
    const d = only(text, "removed-directive");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe("LockFile");
    expect(d.message).toBe(
      "LockFile was removed in httpd 2.4. The server refuses to start. Set the lock with Mutex instead, or remove the line.",
    );
    // No spelling hint, and nothing about its arguments or its place.
    expect(find(text).map((x) => x.rule)).toEqual(["removed-directive"]);
    expect(
      only(conf("AuthDigestNonceFormat x"), "removed-directive").message,
    ).toBe(
      "AuthDigestNonceFormat was removed in httpd 2.4.69. The server refuses to start. No release ever accepted it. Remove the line.",
    );
  });

  it("says the same for a name the server keeps only to refuse it", () => {
    const text = conf("Port 80");
    const d = only(text, "removed-directive");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe("Port");
    expect(d.message).toBe(
      "Port no longer exists. The server refuses to start. Use Listen instead.",
    );
    // Its arguments are not counted on top of that.
    expect(find(text).map((x) => x.rule)).toEqual(["removed-directive"]);
  });

  it("words a gone name for a .htaccess file", () => {
    const d = only("RewriteLog /var/log/rewrite.log\n", "removed-directive", {
      fileKind: "htaccess",
    });
    expect(d.message).toBe(
      "RewriteLog was removed in httpd 2.4. Every request for this folder fails with an error 500. Use LogLevel instead, such as LogLevel rewrite:trace3.",
    );
  });

  it("stays short for every name of the catalog", () => {
    for (const { name, removed, deprecated } of defaultCatalog().directives) {
      if (!removed && !deprecated) continue;
      const rule = removed ? "removed-directive" : "deprecated-directive";
      const { message } = only(conf(`${name} x`), rule);
      expect(message.length).toBeLessThan(200);
      expect(message).toMatch(/\.$/);
    }
  });
});

describe("no-break-space", () => {
  it("underlines the name and puts a normal space in", () => {
    const text = conf(`ServerSignature${NBSP}Off`);
    const d = only(text, "no-break-space");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe(`ServerSignature${NBSP}Off`);
    expect(d.message).toContain(
      "The space after ServerSignature is a no-break space",
    );
    expect(fixed(text, d)).toBe(conf("ServerSignature Off"));
    expect(find(text).map((x) => x.rule)).toEqual(["no-break-space"]);
  });

  it("underlines the one character inside an argument", () => {
    const text = conf(
      '<Directory "/srv/www">',
      `Require all${NBSP}granted`,
      "</Directory>",
    );
    const d = only(text, "no-break-space");
    expect(d.severity).toBe("warning");
    expect(underlined(text, d)).toBe(NBSP);
    expect(fixed(text, d)).toContain("\nRequire all granted\n");
  });

  it("leaves quoted values and comments alone", () => {
    const text = conf(`SetEnv DISTANCE "10${NBSP}km"`, `# 10${NBSP}km`);
    expect(find(text, "no-break-space")).toEqual([]);
  });
});

describe("directive-not-allowed-here", () => {
  it("names the section and says where the directive belongs", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "    ServerAdmin webmaster@example.com",
      "</Directory>",
    );
    const d = only(text, "directive-not-allowed-here");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe("ServerAdmin");
    expect(d.message).toBe(
      "ServerAdmin is not allowed inside <Directory>. The server refuses to start. It belongs at the top level of the server config or directly in a <VirtualHost>.",
    );
  });

  it("looks through conditional sections", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "    <IfModule mod_so.c>",
      "        ServerAdmin webmaster@example.com",
      "    </IfModule>",
      "</Directory>",
    );
    expect(only(text, "directive-not-allowed-here").message).toContain(
      "inside <Directory>",
    );
  });

  it("reports a misplaced section once, not everything in it", () => {
    const text = conf(
      '<Directory "/srv/www">',
      '    <Directory "/srv/www/private">',
      "        ServerAdmin webmaster@example.com",
      "    </Directory>",
      "</Directory>",
    );
    const d = only(text, "directive-not-allowed-here");
    expect(d.range.start.line).toBe(1);
    expect(underlined(text, d)).toBe("Directory");
  });

  it("reports a directive that its own code refuses in a virtual host", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    Listen 8080",
      "</VirtualHost>",
    );
    expect(only(text, "directive-not-allowed-here").message).toBe(
      "Listen cannot be used inside <VirtualHost>. The server refuses to start. Move it to the top level of the server config.",
    );
  });

  it("reports what is not allowed inside <Limit> and <RequireAll>", () => {
    const text = conf(
      '<Location "/a">',
      "    <Limit POST>",
      "        ProxyPassReverse http://backend.example.com/",
      "    </Limit>",
      "    <RequireAll>",
      "        Options None",
      "        Require all granted",
      "    </RequireAll>",
      "</Location>",
    );
    const found = find(text, "directive-not-allowed-here");
    expect(found.map((d) => d.message)).toEqual([
      "ProxyPassReverse cannot be used inside <Limit>. The server refuses to start. Move it out of <Limit>.",
      "Options is not allowed inside <RequireAll>, which takes authorization directives such as Require only. The server refuses to start. Move it out of <RequireAll>.",
    ]);
  });

  it("reports the places Alias and ProxyPass refuse in their own code", () => {
    const text = conf(
      '<Directory "/srv/www">',
      '    Alias "/icons" "/srv/www/icons"',
      "</Directory>",
      '<If "true">',
      '    ProxyPass "http://backend.example.com/"',
      "</If>",
      '<Location "/app">',
      '    ProxyPass "http://backend.example.com/app"',
      "</Location>",
      "<VirtualHost *:443>",
      "    SSLVHostSNIPolicy strict",
      "</VirtualHost>",
    );
    const found = find(text, "directive-not-allowed-here");
    expect(found.map((d) => [d.severity, d.message])).toEqual([
      [
        "error",
        "Alias cannot be used inside <Directory>. The server refuses to start. Move it out of <Directory>.",
      ],
      [
        "error",
        "ProxyPass cannot be used inside <If>. The server refuses to start. Move it out of <If>.",
      ],
      [
        "error",
        "SSLVHostSNIPolicy cannot be used inside <VirtualHost>. The server refuses to start. Move it to the top level of the server config.",
      ],
    ]);
  });

  it("reports ServerAlias outside a virtual host", () => {
    const d = only(
      conf("ServerAlias www.example.com"),
      "directive-not-allowed-here",
    );
    expect(d.message).toContain("ServerAlias only works inside <VirtualHost>");
  });

  it("does not judge the top level of a file that may be included in a section", () => {
    const text = conf(
      "AuthType Basic",
      "Require valid-user",
      "ServerAlias a.example.com",
    );
    expect(find(text, "directive-not-allowed-here", {})).toEqual([]);
    // Inside a section of that file the place is known again.
    const nested = conf(
      '<Location "/a">',
      "    ServerAdmin a@example.com",
      "</Location>",
    );
    expect(find(nested, "directive-not-allowed-here", {})).toHaveLength(1);
  });

  it("judges the top level of a file that has LoadModule or Listen lines", () => {
    const text = conf("Listen 80", "AuthType Basic");
    expect(find(text, "directive-not-allowed-here", {})).toHaveLength(1);
  });

  it("does not judge what stands in a macro or in a section it does not know", () => {
    const text = conf(
      "<Macro Site $name>",
      "    AuthType Basic",
      "</Macro>",
      "<MDomainSet example.com>",
      "    MDMember www.example.com",
      "</MDomainSet>",
    );
    expect(find(text, "directive-not-allowed-here")).toEqual([]);
  });

  it("does not judge a directive that is carried out while the file is read", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "    Define SITE_ROOT /srv/www",
      "    RemoteIPTrustedProxyList conf/trusted-proxies.lst",
      "</Directory>",
    );
    expect(find(text, "directive-not-allowed-here")).toEqual([]);
  });

  it("is a warning in a section the server may skip", () => {
    const text = conf("<IfDefine OLD>", "AuthType Basic", "</IfDefine>");
    expect(only(text, "directive-not-allowed-here").severity).toBe("warning");
  });

  it("is quiet about a directive whose module is not loaded", () => {
    const text = conf(
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
      "<Directory /srv/www>",
      "    ProxyRequests Off",
      "</Directory>",
    );
    expect(
      find(text, "directive-not-allowed-here", { wholeConfig: true }),
    ).toEqual([]);
  });

  it("notes a directive the manual lists for the server config only", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    BufferedLogs On",
      "</VirtualHost>",
    );
    const d = only(text, "directive-not-allowed-here");
    expect(d.severity).toBe("information");
    expect(d.message).toContain(
      "The manual lists BufferedLogs for the server config only",
    );
  });

  describe("in a .htaccess file", () => {
    const htaccess: LintOptions = { fileKind: "htaccess" };

    it("reports a server-level directive", () => {
      const d = only(
        conf("ServerAdmin a@example.com"),
        "directive-not-allowed-here",
        htaccess,
      );
      expect(d.severity).toBe("error");
      expect(d.message).toBe(
        "ServerAdmin is not allowed in a .htaccess file. Every request for this folder fails with an error 500. Set it in the server config.",
      );
    });

    it("warns about a directive made for <Directory> sections only", () => {
      const d = only(
        conf("AllowOverride All"),
        "directive-not-allowed-here",
        htaccess,
      );
      expect(d.severity).toBe("warning");
      expect(d.message).toContain("only when AllowOverrideList names it");
    });

    it("reports a directive whose own code refuses .htaccess files", () => {
      const text = conf("RewriteEngine On", "RewriteMap lower int:tolower");
      const found = find(text, "directive-not-allowed-here", htaccess);
      expect(found).toHaveLength(1);
      expect(found[0]!.range.start.line).toBe(1);
    });

    it("accepts what AllowOverride can permit", () => {
      const text = conf(
        "Options -Indexes",
        "AuthType Basic",
        "<Files secret.html>",
        "    Require all denied",
        "</Files>",
        "<IfModule mod_rewrite.c>",
        "    RewriteEngine On",
        "</IfModule>",
      );
      expect(find(text, "directive-not-allowed-here", htaccess)).toEqual([]);
    });
  });
});

describe("else-without-if", () => {
  it("underlines the name of an <Else> with no <If>", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "<Else>",
      "</Else>",
      "</Directory>",
    );
    const d = only(text, "else-without-if");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe("Else");
    expect(d.message).toBe(
      "<Else> needs an <If> or <ElseIf> before it in the same section. The server refuses to start. Put an <If> before it, or remove the section.",
    );
  });

  it("says so when the chain was already ended by an <Else>", () => {
    const text = conf(
      '<If "true">',
      "</If>",
      "<Else>",
      "</Else>",
      '<ElseIf "true">',
      "</ElseIf>",
    );
    const d = only(text, "else-without-if");
    expect(d.range.start.line).toBe(4);
    expect(d.message).toContain(
      "<ElseIf> follows an <Else>, which ends the chain",
    );
  });

  it("is silent at the top level of a fragment, where the <If> may be in the including file", () => {
    const text = conf("<Else>", "</Else>");
    expect(find(text, "else-without-if", {})).toEqual([]);
    expect(
      find(text, "else-without-if", { fileKind: "htaccess" }),
    ).toHaveLength(1);
  });

  it("is silent after an Include, a macro call or a template tag in the same section", () => {
    for (const line of [
      "Include conf/if.conf",
      "Use OpenIf",
      "{{> open_if}}",
    ]) {
      const text = conf("{{#if x}}", "{{/if}}", line, "<Else>", "</Else>");
      expect(find(text, "else-without-if")).toEqual([]);
    }
  });

  it("is silent when the <If> stands in a section the server may skip", () => {
    const text = conf(
      "<IfDefine A>",
      '<If "true">',
      "</If>",
      "</IfDefine>",
      "<Else>",
      "</Else>",
    );
    expect(find(text, "else-without-if")).toEqual([]);
  });

  it("does not count an <If> the server skips", () => {
    const text = conf(
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
      "<IfModule mod_headers.c>",
      '<If "true">',
      "</If>",
      "</IfModule>",
      "<Else>",
      "</Else>",
    );
    expect(find(text, "else-without-if", { wholeConfig: true })).toHaveLength(
      1,
    );
  });
});

describe("wrong-argument-count", () => {
  it.each([
    ["Order allow, deny", "allow,deny"],
    ["Order allow ,deny", "allow,deny"],
    ["Order allow , deny", "allow,deny"],
    ["Order Deny, Allow", "deny,allow"],
  ])("sees the word that a space splits in %s", (line, word) => {
    const text = conf("<Directory /srv>", line, "</Directory>");
    const d = only(text, "wrong-argument-count");
    expect(underlined(text, d)).toBe(line.slice("Order ".length));
    expect(d.message).toBe(
      `Order takes one word, and the space makes ${line.split(" ").length - 1} of it. The server refuses to start. Write "${word}" without a space.`,
    );
    expect(d.fixes?.map((fix) => fix.applicability)).toEqual(["manual"]);
    expect(fixed(text, d)).toBe(
      conf("<Directory /srv>", `Order ${word}`, "</Directory>"),
    );
  });

  it("keeps the general message for Order with two words", () => {
    expect(
      find(
        conf("<Directory /srv>", "Order allow,deny", "</Directory>"),
        "wrong-argument-count",
      ),
    ).toEqual([]);
    const d = only(
      conf("<Directory /srv>", "Order allow deny", "</Directory>"),
      "wrong-argument-count",
    );
    expect(d.message).toContain(
      "Order takes one argument, and this line has 2",
    );
  });

  it("underlines the arguments that are too many", () => {
    const text = conf("Timeout 30 60 90");
    const d = only(text, "wrong-argument-count");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe("60 90");
    expect(d.message).toBe(
      "Timeout takes one argument, and this line has 3. The server refuses to start. Syntax: TimeOut seconds",
    );
  });

  it("underlines the name when arguments are missing", () => {
    const text = conf("ServerAdmin");
    const d = only(text, "wrong-argument-count");
    expect(underlined(text, d)).toBe("ServerAdmin");
    expect(d.message).toContain("and this line has none");
  });

  it("underlines an empty string that stands for a required argument", () => {
    const text = conf('ServerAdmin ""');
    const d = only(text, "wrong-argument-count");
    expect(underlined(text, d)).toBe('""');
    expect(d.message).toContain('takes an empty "" as no argument');
  });

  it("is silent for arguments with a template tag or a variable", () => {
    const text = conf(
      "{{#if x}}",
      "{{/if}}",
      "Timeout {{a}} {{b}}",
      "Timeout ${A} ${B}",
    );
    expect(find(text, "wrong-argument-count")).toEqual([]);
  });

  it("is silent inside a macro and in a section the server skips", () => {
    const text = conf(
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
      "LoadModule macro_module modules/mod_macro.so",
      "<Macro Slow $a $b>",
      "    Timeout $a $b",
      "</Macro>",
      "<IfModule mod_headers.c>",
      "    Timeout 1 2",
      "</IfModule>",
    );
    expect(find(text, "wrong-argument-count", { wholeConfig: true })).toEqual(
      [],
    );
  });

  it("accepts the third argument that LoadModule takes on macOS, and no fourth", () => {
    const signed = conf(
      'LoadModule php_module modules/libphp.so "Developer ID Application: Example"',
    );
    expect(find(signed, "wrong-argument-count")).toEqual([]);
    const four = conf("LoadModule php_module modules/libphp.so a b");
    expect(find(four, "wrong-argument-count")).toHaveLength(1);
  });

  it("leaves a count that a trailing comment explains to hash-not-a-comment", () => {
    const text = conf("Timeout 30 # seconds");
    expect(find(text).map((d) => d.rule)).toEqual(["hash-not-a-comment"]);
  });
});

describe("invalid-keyword", () => {
  it("underlines the value and offers On for yes", () => {
    const text = conf("KeepAlive yes");
    const d = only(text, "invalid-keyword");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe("yes");
    expect(d.message).toBe(
      'KeepAlive takes On or Off, not "yes". The server refuses to start.',
    );
    expect(fixed(text, d)).toBe(conf("KeepAlive On"));
  });

  it("offers Off for false and no fix for a word with no clear meaning", () => {
    const text = conf("RewriteEngine false");
    expect(fixed(text, only(text, "invalid-keyword"))).toBe(
      conf("RewriteEngine Off"),
    );
    expect(
      only(conf("KeepAlive maybe"), "invalid-keyword").fixes,
    ).toBeUndefined();
  });

  it("underlines the name when the value is missing", () => {
    const text = conf("KeepAlive");
    expect(underlined(text, only(text, "invalid-keyword"))).toBe("KeepAlive");
  });

  it("is silent for a template tag", () => {
    const text = conf("{{#if x}}", "{{/if}}", "KeepAlive {{keepalive}}");
    expect(find(text, "invalid-keyword")).toEqual([]);
  });
});

describe("ignored-arguments", () => {
  it("underlines the words after On and removes them", () => {
    const text = conf("KeepAlive On 100 extra");
    const d = only(text, "ignored-arguments");
    expect(d.severity).toBe("warning");
    expect(underlined(text, d)).toBe("100 extra");
    expect(d.message).toBe(
      'KeepAlive reads On and nothing else. The server ignores "100 extra" without a message. Remove it.',
    );
    expect(fixed(text, d)).toBe(conf("KeepAlive On"));
  });

  it("removes the argument of a directive that takes none", () => {
    const text = conf(
      '<Location "/secure">',
      "    SSLRequireSSL always",
      "</Location>",
    );
    const d = only(text, "ignored-arguments");
    expect(underlined(text, d)).toBe("always");
    expect(fixed(text, d)).toContain("\n    SSLRequireSSL\n");
  });

  it("underlines what follows an empty string in a list, without a fix", () => {
    const text = conf('IndexIgnore README "" HEADER FOOTER');
    const d = only(text, "ignored-arguments");
    expect(underlined(text, d)).toBe("HEADER FOOTER");
    expect(d.fixes).toBeUndefined();
  });
});

describe("hash-not-a-comment", () => {
  it("underlines the comment and moves it to the line above", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    Timeout 30 # seconds",
      "</VirtualHost>",
    );
    const d = only(text, "hash-not-a-comment");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe("# seconds");
    expect(d.message).toBe(
      'Apache has no comments at the end of a line. The server reads "#" and what follows as arguments of Timeout, finds too many and refuses to start. Put the comment on a line of its own.',
    );
    expect(fixed(text, d)).toBe(
      conf(
        "<VirtualHost *:80>",
        "    # seconds",
        "    Timeout 30",
        "</VirtualHost>",
      ),
    );
  });

  it("is an error for a comment glued to its hash when the count goes wrong", () => {
    const text = conf("Timeout 30 #seconds");
    const d = only(text, "hash-not-a-comment");
    expect(d.severity).toBe("error");
    expect(fixed(text, d)).toBe(conf("#seconds", "Timeout 30"));
  });

  it("is a warning where the words become values of a list", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "ServerAlias www.example.com # the alias",
      '<Directory "/srv/www">',
      "Require user alice # the admin",
      "</Directory>",
      "</VirtualHost>",
    );
    const found = find(text, "hash-not-a-comment");
    expect(found.map((d) => [d.severity, underlined(text, d)])).toEqual([
      ["warning", "# the alias"],
      ["warning", "# the admin"],
    ]);
  });

  it("is a note where the directive ignores the rest of the line", () => {
    const text = conf(
      "KeepAlive On # keep",
      "RewriteEngine On",
      'RewriteRule "^/a$" "/b" [L] # moved',
    );
    const found = find(text, "hash-not-a-comment");
    expect(found.map((d) => d.severity)).toEqual([
      "information",
      "information",
    ]);
    expect(find(text, "ignored-arguments")).toEqual([]);
  });

  it("is an error where RewriteRule and RewriteCond expect their flags", () => {
    const text = conf(
      "RewriteEngine On",
      "RewriteCond %{HTTP_HOST} ^old # the old name",
      'RewriteRule "^/a$" "/b" # moved',
    );
    const found = find(text, "hash-not-a-comment");
    expect(found.map((d) => d.severity)).toEqual(["error", "error"]);
    expect(found[1]!.message).toContain(
      'reads "#" as the flags of RewriteRule',
    );
  });

  it("leaves a value that starts with a hash alone", () => {
    const text = conf(
      "SetEnv BRAND_COLOUR #ff8800",
      "SetEnv SEPARATOR #",
      "RewriteEngine On",
      "RewriteRule ^/a$ #top [NE,R]",
      'Header set X-Colour "#fff"',
      "Header set X-Sep #",
      'Error "# is not a comment here" # really',
      "<Directory /srv/www>",
      "Require expr %{REQUEST_URI} =~ m#^/a# # note",
      "</Directory>",
    );
    expect(find(text, "hash-not-a-comment")).toEqual([]);
  });

  it("offers no fix when the directive runs over several lines", () => {
    const text = "Timeout \\\n    30 # seconds\n";
    const d = only(text, "hash-not-a-comment");
    expect(d.fixes).toBeUndefined();
  });
});

describe("section-arguments", () => {
  it("underlines the name of a section that lacks its argument", () => {
    const text = conf("<Directory>", "</Directory>");
    const d = only(text, "section-arguments");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe("Directory");
    expect(d.message).toBe(
      "<Directory> needs an argument. The server refuses to start. Write it after the name.",
    );
  });

  it("underlines the words that are too many", () => {
    const text = conf("<Directory /srv/www/my site here>", "</Directory>");
    const d = only(text, "section-arguments");
    expect(underlined(text, d)).toBe("site here");
  });

  it("puts a bare expression in quotes", () => {
    const text = conf("<If %{SERVER_PORT} == 8080>", "</If>");
    const d = only(text, "section-arguments");
    expect(underlined(text, d)).toBe("== 8080");
    expect(fixed(text, d)).toBe(conf('<If "%{SERVER_PORT} == 8080">', "</If>"));
  });

  it("offers no fix for an expression that has quotes of its own", () => {
    const text = conf("<If %{HTTP_HOST} == 'a.example.com'>", "</If>");
    expect(only(text, "section-arguments").fixes).toBeUndefined();
  });

  it("reports words after the tag that <IfVersion> counts", () => {
    const text = conf("<IfVersion >= 2.4> and newer", "</IfVersion>");
    const d = only(text, "section-arguments");
    expect(underlined(text, d)).toBe("IfVersion");
    expect(find(text, "text-after-tag")).toEqual([]);
    // One word after the tag is ignored like after any other tag.
    const one = conf("<IfVersion >= 2.4> newer", "</IfVersion>");
    expect(find(one, "section-arguments")).toEqual([]);
    expect(find(one, "text-after-tag")).toHaveLength(1);
  });

  it("warns about the words a conditional section does not test", () => {
    const text = conf("<IfDefine STAGING TEST>", "</IfDefine>");
    const d = only(text, "section-arguments");
    expect(d.severity).toBe("warning");
    expect(underlined(text, d)).toBe("TEST");
  });

  it("accepts <Proxy> without an argument and a tag whose arguments hold a template tag", () => {
    const text = conf(
      "{{#if x}}",
      "{{/if}}",
      "<Proxy>",
      "</Proxy>",
      "<Directory {{root}} {{sub}}>",
      "</Directory>",
    );
    expect(find(text, "section-arguments")).toEqual([]);
  });
});

describe("lines the server reads differently from how they look", () => {
  it('reports a line that starts with ">"', () => {
    const text = conf("<VirtualHost *:80", ">", "</VirtualHost>");
    const d = only(text, "unknown-directive");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe(">");
    expect(d.message).toContain('This line starts with ">"');
  });

  it("finds a byte-order mark where a second file was joined on", () => {
    const text = conf("Timeout 5", `${BOM}KeepAlive On`);
    const d = only(text, "byte-order-mark");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe(BOM);
    expect(d.message).toContain("when files are joined");
    expect(fixed(text, d)).toBe(conf("Timeout 5", "KeepAlive On"));
    expect(find(text).map((x) => x.rule)).toEqual(["byte-order-mark"]);
    // The mark at the start of the file is still one finding of its own.
    const both = BOM + text;
    expect(find(both, "byte-order-mark")).toHaveLength(2);
  });

  it("finds a byte-order mark in front of a joined comment line", () => {
    const text = conf("Timeout 5", `${BOM}# the second file`, "KeepAlive On");
    const d = only(text, "byte-order-mark");
    expect(fixed(text, d)).toBe(
      conf("Timeout 5", "# the second file", "KeepAlive On"),
    );
  });

  it("reports the line a comment takes after an empty line", () => {
    // The server joins the empty line, then uses the first backslash for the next one.
    const text = conf("# note\\\\", "", "Timeout 5");
    const d = only(text, "comment-continuation");
    expect(d.message).toContain("never reads the Timeout line");
    const words = conf("# note\\\\", "", "more of the note", "Timeout 5");
    expect(find(words, "comment-continuation")).toEqual([]);
  });

  it("names the line each backslash of a comment takes", () => {
    const text = conf("# one \\", "two \\", "KeepAlive On", "Timeout 5");
    const d = only(text, "comment-continuation");
    expect(d.range.start.line).toBe(1);
    expect(d.message).toContain("never reads the KeepAlive line");
  });

  it("reports indentation made of no-break spaces once, in words that can be read", () => {
    const text = conf(
      "<VirtualHost *:80>",
      `${NBSP}${NBSP}ServerName www.example.com`,
      "</VirtualHost>",
    );
    const d = only(text, "no-break-space");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe(NBSP + NBSP);
    expect(d.message).toContain("This line starts with a no-break space");
    expect(d.message).not.toContain(NBSP);
    expect(fixed(text, d)).toBe(
      conf(
        "<VirtualHost *:80>",
        "  ServerName www.example.com",
        "</VirtualHost>",
      ),
    );
    expect(find(text).map((x) => x.rule)).toEqual(["no-break-space"]);
  });

  it("reports a no-break space in front of a comment, a closing tag and on a line of its own", () => {
    const comment = conf(`${NBSP}# a note`, "Timeout 5");
    expect(fixed(comment, only(comment, "no-break-space"))).toBe(
      conf(" # a note", "Timeout 5"),
    );
    const alone = conf(NBSP, "Timeout 5");
    expect(find(alone).map((x) => x.rule)).toEqual(["no-break-space"]);
    const tag = conf('<Directory "/srv/www">', `${NBSP}</Directory>`);
    const d = only(tag, "no-break-space");
    expect(fixed(tag, d)).toBe(conf('<Directory "/srv/www">', " </Directory>"));
    expect(find(tag, "name-trailing-bracket")).toEqual([]);
    expect(find(fixed(tag, d))).toEqual([]);
  });

  it("names a no-break space after a closing tag and takes it out", () => {
    const text = conf('<Directory "/srv/www">', `</Directory>${NBSP}`);
    const d = only(text, "missing-closing-bracket");
    expect(d.message).toContain("After </Directory> stands a no-break space");
    expect(d.message).not.toContain(NBSP);
    expect(fixed(text, d)).toBe(conf('<Directory "/srv/www">', "</Directory>"));
  });

  it("finds the other space characters the server does not split at", () => {
    const text = conf("Header set X-Frame-Options\u3000DENY");
    const d = only(text, "no-break-space");
    expect(d.severity).toBe("warning");
    expect(underlined(text, d)).toBe("\u3000");
    expect(d.message).toContain("an unusual space character (U+3000)");
    expect(fixed(text, d)).toBe(conf("Header set X-Frame-Options DENY"));
    const name = conf("Timeout\u202f5");
    expect(only(name, "no-break-space").message).toContain("(U+202F)");
  });
});

describe("section tags that do not end in their bracket", () => {
  it('joins a ">" that a space keeps from its closing tag', () => {
    const text = conf('<Directory "/srv/www">', "</Directory >");
    const d = only(text, "missing-closing-bracket");
    expect(d.message).toContain(
      'A space stands between </Directory and its ">"',
    );
    expect(fixed(text, d)).toBe(conf('<Directory "/srv/www">', "</Directory>"));
    // The server does not see a tag there, so nothing is "ignored after it".
    expect(find(text).map((x) => x.rule)).toEqual(["missing-closing-bracket"]);
  });

  it('offers no way to remove the ">" of a name when the tag would still be wrong', () => {
    const text = conf(
      '<Directory "/srv/www">',
      "<RequireAll> all",
      "Require all granted",
      "</RequireAll>",
      "</Directory>",
    );
    expect(find(text, "name-trailing-bracket")).toEqual([]);
    expect(find(text, "missing-closing-bracket")).toHaveLength(1);
  });

  it("finds an opening tag without its bracket inside a conditional section the server reads", () => {
    const body = ['<Directory "/srv/www"', "</Directory>"];
    const load = "LoadModule headers_module modules/mod_headers.so";
    const read = conf(load, "<IfModule mod_headers.c>", ...body, "</IfModule>");
    const d = only(read, "missing-closing-bracket", { wholeConfig: true });
    expect(d.severity).toBe("error");
    expect(underlined(read, d)).toBe('<Directory "/srv/www"');
    expect(fixed(read, d)).toContain('<Directory "/srv/www">\n');
    // A section the server skips is not read, so the tag does no harm there.
    const skipped = conf(load, "<IfModule mod_ssl.c>", ...body, "</IfModule>");
    expect(find(skipped, undefined, { wholeConfig: true })).toEqual([]);
    // Whether -D STAGING is given is not known.
    const maybe = conf("<IfDefine STAGING>", ...body, "</IfDefine>");
    expect(only(maybe, "missing-closing-bracket").severity).toBe("warning");
  });

  it("reports a tag like <Name> words inside a conditional section once, as an error", () => {
    const text = conf(
      "<IfDefine STAGING>",
      '<Directory "/srv/www">',
      "<RequireAll> all",
      "Require all granted",
      "</RequireAll>",
      "</Directory>",
      "</IfDefine>",
    );
    const found = find(text);
    expect(found.map((x) => [x.rule, x.severity])).toEqual([
      ["missing-closing-bracket", "error"],
    ]);
    expect(underlined(text, found[0]!)).toBe("<RequireAll> all");
  });

  it("leaves a variable that may hold the bracket alone", () => {
    const text = conf(
      "<IfDefine STAGING>",
      "<Directory ${TAG}",
      "</Directory>",
      "</IfDefine>",
    );
    expect(find(text, "missing-closing-bracket")).toEqual([]);
  });
});

describe("template tags next to section tags", () => {
  const ON: LintOptions = { ...WHOLE, templates: true };
  const OFF: LintOptions = { ...WHOLE, templates: false };

  it("takes template tags after a section tag for no text at all", () => {
    const text = conf(
      "<VirtualHost *:80> {{! the plain host }}",
      "ServerName www.example.com",
      "</VirtualHost> {{! end }}",
    );
    expect(find(text, undefined, ON)).toEqual([]);
    expect(find(text, "text-after-tag", OFF)).toHaveLength(2);
    const more = conf(
      "<VirtualHost *:80> {{! note }} and words",
      "</VirtualHost>",
    );
    expect(find(more, "text-after-tag", ON)).toHaveLength(1);
  });

  it("accepts a block tag that closes right after a closing tag", () => {
    const text = conf(
      "{{#each hosts}}",
      "<VirtualHost *:80>",
      "ServerName {{name}}",
      "</VirtualHost>{{/each}}",
    );
    expect(find(text, undefined, ON)).toEqual([]);
    expect(find(text, "missing-closing-bracket", OFF)).toHaveLength(1);
  });
});

describe("names of modules from outside", () => {
  it("keeps quiet about a name that starts like an outside module's, however close an Apache name is", () => {
    // mod_nss: one swap and one letter away from SSLEngine.
    expect(find(conf("NSSEngine on"), "unknown-directive")).toEqual([]);
  });

  it("suggests no name that is three slips away", () => {
    const d = only(conf("TileEnable On"), "unknown-directive");
    expect(d.severity).toBe("information");
    expect(d.message).not.toContain("Did you mean");
  });

  it("offers a rename for one slip only", () => {
    const one = only(conf("Timeotu 5"), "unknown-directive");
    expect(one.fixes).toHaveLength(1);
    const two = only(conf("KeepAlvi On"), "unknown-directive");
    expect(two.message).toContain("Did you mean KeepAlive?");
    expect(two.fixes ?? []).toEqual([]);
  });
});

describe("what a conditional tag tests", () => {
  it('reads a "!" that stands apart as part of the test', () => {
    const text = conf(
      "<IfModule ! mod_ssl.c>",
      "</IfModule>",
      "<IfDefine ! A>",
      "</IfDefine>",
    );
    expect(find(text, "section-arguments")).toEqual([]);
    const extra = conf("<IfDefine ! STAGING TEST>", "</IfDefine>");
    const d = only(extra, "section-arguments");
    expect(d.severity).toBe("warning");
    expect(underlined(extra, d)).toBe("TEST");
    expect(d.message).toContain('tests "!STAGING" only');
  });

  it("reports a tag that has nothing to test", () => {
    for (const tag of ['<IfModule "">', "<IfModule !>", "<IfDefine ! >"]) {
      const text = conf(tag, "</" + tag.slice(1, 9).trim() + ">");
      const d = only(text, "section-arguments");
      expect(d.severity).toBe("error");
    }
    expect(
      only(conf("<IfFile !>", "</IfFile>"), "section-arguments").message,
    ).toContain('needs a name after the "!"');
  });

  it("reports a word after the URL of <Proxy> that is no setting", () => {
    const text = conf("<Proxy http://app.example.com/ backend>", "</Proxy>");
    const d = only(text, "section-arguments");
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe("backend");
    const fine = conf(
      '<Proxy "http://app.example.com/" retry=0 timeout=5>',
      "</Proxy>",
    );
    expect(find(fine, "section-arguments")).toEqual([]);
  });
});

describe("directives that count their arguments themselves", () => {
  it("counts the arguments of Listen and AddOutputFilterByType", () => {
    expect(only(conf("Listen"), "wrong-argument-count").severity).toBe("error");
    const three = conf("Listen 8080 http extra");
    expect(underlined(three, only(three, "wrong-argument-count"))).toBe(
      "extra",
    );
    expect(
      only(conf("AddOutputFilterByType DEFLATE"), "wrong-argument-count")
        .message,
    ).toContain("takes at least two arguments, and this line has 1");
    const fine = conf(
      "Listen 8080",
      "Listen 192.0.2.1:8443 https",
      "AddOutputFilterByType DEFLATE text/html text/css",
    );
    expect(find(fine, "wrong-argument-count")).toEqual([]);
  });

  it("leaves a Listen line with a comment to hash-not-a-comment", () => {
    const text = conf("Listen 8080 # the test port");
    expect(find(text).map((x) => x.rule)).toEqual(["hash-not-a-comment"]);
  });
});

describe("a URL path given by the line or by <Location>", () => {
  const rule = "directive-not-allowed-here";

  it("refuses Alias with two arguments inside <Location>, and with one outside", () => {
    const inside = conf(
      "<Location /docs>",
      "Alias /docs /srv/www/docs",
      "</Location>",
    );
    const d = only(inside, rule);
    expect(d.severity).toBe("error");
    expect(underlined(inside, d)).toBe("Alias");
    expect(d.message).toContain("With two arguments, Alias");
    const outside = conf(
      "<VirtualHost *:80>",
      "ScriptAlias /srv/cgi-bin",
      "</VirtualHost>",
    );
    expect(only(outside, rule).message).toContain(
      "ScriptAlias needs two arguments here",
    );
    const fine = conf(
      "Alias /docs /srv/www/docs",
      "<Location /manual>",
      "Alias /srv/www/manual",
      "</Location>",
    );
    expect(find(fine, rule)).toEqual([]);
  });

  it("refuses ProxyPass with a path inside <Location>, and without one outside", () => {
    const inside = conf(
      "<Location /app>",
      "ProxyPass /app http://127.0.0.1:8080/",
      "</Location>",
    );
    expect(only(inside, rule).message).toContain('Remove "/app"');
    const two = conf(
      "<Location /app>",
      "ProxyPass http://127.0.0.1:8080/ http://127.0.0.1:8081/",
      "</Location>",
    );
    expect(only(two, rule).message).toContain(
      'does not take "http://127.0.0.1:8081/" as a setting',
    );
    expect(
      only(conf("ProxyPass http://127.0.0.1:8080/"), rule).message,
    ).toContain("ProxyPass needs two arguments here");
    expect(find(conf("ProxyPassMatch ^/app"), rule)).toHaveLength(1);
    const fine = conf(
      "ProxyPass /app http://127.0.0.1:8080/ retry=0",
      "ProxyPass /static !",
      "ProxyPass ~ ^/old http://127.0.0.1:8080/",
      "<Location /api>",
      "ProxyPass http://127.0.0.1:8081/ retry=0 nocanon",
      "</Location>",
      "<Location /api/health>",
      "ProxyPass !",
      "</Location>",
    );
    expect(find(fine, rule)).toEqual([]);
  });

  it("does the same for ProxyPassReverse", () => {
    expect(
      find(conf("ProxyPassReverse http://127.0.0.1:8080/"), rule),
    ).toHaveLength(1);
    const inside = conf(
      "<Location /app>",
      "ProxyPassReverse /app http://127.0.0.1:8080/",
      "</Location>",
    );
    expect(find(inside, rule)).toHaveLength(1);
    const fine = conf(
      "ProxyPassReverse /app http://127.0.0.1:8080/",
      "<Location /api>",
      "ProxyPassReverse http://127.0.0.1:8081/ interpolate",
      "</Location>",
    );
    expect(find(fine, rule)).toEqual([]);
  });

  it("refuses RewriteBase outside of every section with a path", () => {
    const top = conf("RewriteEngine On", "RewriteBase /");
    expect(only(top, rule).message).toContain("It belongs inside <Directory>");
    const fine = conf(
      '<Directory "/srv/www">',
      "RewriteEngine On",
      "RewriteBase /",
      "</Directory>",
    );
    expect(find(fine, rule)).toEqual([]);
    expect(find(conf("RewriteBase /"), rule, { fileKind: "htaccess" })).toEqual(
      [],
    );
  });

  it("does not judge a file that may be included inside a section", () => {
    const text = conf(
      "ProxyPass http://127.0.0.1:8080/",
      "Alias /srv/www/docs",
      "RewriteBase /",
    );
    expect(find(text, rule, {})).toEqual([]);
  });
});

describe("in a .htaccess file", () => {
  it("says that requests fail, not that the server refuses to start", () => {
    const text = conf(
      "ErrorDocument 404",
      "RewriteEngine maybe",
      "Listen",
      "ServerSignature Off # quiet",
      "<Files>",
      "</Files>",
      "<Files a.html",
      "</Files>",
      "</IfModule>",
      "<Else>",
      "</Else>",
      "<IfModule !>",
      "</IfModule>",
      "Port 80",
      "Files a.html",
      "Foo bar",
      `Options${NBSP}None`,
      ">",
    );
    const found = find(text, undefined, { fileKind: "htaccess" });
    expect(found.length).toBeGreaterThanOrEqual(14);
    for (const d of found) {
      expect(d.message).not.toMatch(/refuses? to start/);
    }
    expect(found.some((d) => d.message.includes("error 500"))).toBe(true);
  });

  it("keeps the words about starting for the server config", () => {
    const d = only(conf("ErrorDocument 404"), "wrong-argument-count");
    expect(d.message).toContain("The server refuses to start.");
  });
});

describe("smaller corrections", () => {
  it("does not offer to join a line that is a statement of its own", () => {
    // A Windows path that ends in a backslash, with a space after it.
    const text = conf("DocumentRoot C:\\www\\ ", "ServerSignature Off");
    const d = only(text, "backslash-before-whitespace");
    expect(d.fixes ?? []).toEqual([]);
    const joined = conf(
      "CustomLog /var/log/access.log common \\ ",
      "    env=!dontlog",
    );
    expect(only(joined, "backslash-before-whitespace").fixes).toHaveLength(1);
  });

  it("says that a tag without its bracket only fails once the condition holds", () => {
    const text = conf(
      "<IfDefine STAGING>",
      '<Directory "/srv/www"',
      "</Directory>",
      "</IfDefine>",
    );
    expect(only(text, "missing-closing-bracket").message).toContain(
      "When the condition around it holds, the server refuses to start.",
    );
  });

  it("says that requests fail for a directive inside <RequireAll> in a .htaccess file", () => {
    const text = conf("<RequireAll>", "Options None", "</RequireAll>");
    const d = only(text, "directive-not-allowed-here", {
      fileKind: "htaccess",
    });
    expect(d.message).toContain("error 500");
    expect(d.message).not.toContain("refuses to start");
  });
});

/** The default catalog with some fields of one directive changed. */
const catalogWith = (name: string, change: Partial<CatalogDirective>) => {
  const { httpdVersion, modules, directives } = defaultCatalog();
  return createCatalog({
    httpdVersion,
    modules: [...modules],
    directives: directives.map((entry) =>
      entry.name === name ? { ...entry, ...change } : entry,
    ),
  });
};

describe("where the catalog says a directive may stand", () => {
  it("reads the checks of helper functions from the catalog", () => {
    const proxy = conf(
      '<Directory "/srv/www">',
      "    ProxyPass http://127.0.0.1:8080/",
      "</Directory>",
    );
    expect(only(proxy, "directive-not-allowed-here").message).toBe(
      "ProxyPass cannot be used inside <Directory>. The server refuses to start. Move it out of <Directory>.",
    );
    // The rule has no list of its own: without the fact, it has no finding.
    const bare = catalogWith("ProxyPass", { forbidden: [] });
    expect(
      find(proxy, "directive-not-allowed-here", { ...WHOLE, catalog: bare }),
    ).toEqual([]);

    const policy = conf(
      "<VirtualHost *:443>",
      "    ServerName www.example.com",
      "    SSLVHostSNIPolicy strict",
      "</VirtualHost>",
    );
    expect(only(policy, "directive-not-allowed-here").message).toBe(
      "SSLVHostSNIPolicy cannot be used inside <VirtualHost>. The server refuses to start. Move it to the top level of the server config.",
    );
  });

  it("refuses Alias and ScriptAlias with a target alone inside <Directory> and <Files>", () => {
    for (const name of ["Alias", "ScriptAlias"]) {
      const text = conf(
        '<Directory "/srv/www">',
        `    ${name} /srv/www/docs`,
        "</Directory>",
        '<Files "a.html">',
        `    ${name} /srv/www/docs`,
        "</Files>",
      );
      expect(
        find(text, "directive-not-allowed-here").map((d) => d.message),
      ).toEqual([
        `${name} cannot be used inside <Directory>. The server refuses to start. Move it out of <Directory>.`,
        `${name} cannot be used inside <Files>. The server refuses to start. Move it out of <Files>.`,
      ]);
    }
  });

  it("lets into <AuthnProviderAlias> what AuthConfig covers or the table names for directory sections", () => {
    const text = conf(
      "<AuthnProviderAlias file staff>",
      "    Options None",
      "    SetHandler none",
      "    ServerAdmin admin@example.com",
      '    AuthUserFile "/usr/local/apache2/conf/staff.htpasswd"',
      "    ServerSignature Off",
      "    AllowOverride None",
      "</AuthnProviderAlias>",
    );
    const found = find(text, "directive-not-allowed-here");
    expect(found.map((d) => underlined(text, d))).toEqual([
      "Options",
      "SetHandler",
      "ServerAdmin",
    ]);
    expect(found[0]!.message).toBe(
      "Options is not allowed inside <AuthnProviderAlias>, which takes the settings of an authentication or authorization provider only. The server refuses to start. Move it out of <AuthnProviderAlias>.",
    );
    // Without the flag for directory sections, AllowOverride has no way in.
    const allowOverride = defaultCatalog().directive("AllowOverride")!;
    expect(allowOverride.allowed).toMatchObject({
      accessConf: true,
      allowOverride: [],
    });
    const without = catalogWith("AllowOverride", {
      allowed: { ...allowOverride.allowed!, accessConf: false },
    });
    expect(
      find(text, "directive-not-allowed-here", {
        ...WHOLE,
        catalog: without,
      }).map((d) => underlined(text, d)),
    ).toContain("AllowOverride");
  });

  it("refuses a directive for a whole server where the place has a path", () => {
    const text = conf(
      'SSLCACertificateFile "/usr/local/apache2/conf/ca.pem"',
      "<VirtualHost *:443>",
      "    ServerName www.example.com",
      '    SSLCACertificatePath "/usr/local/apache2/conf/ca"',
      '    <Location "/secure">',
      '        SSLCACertificatePath "/usr/local/apache2/conf/ca"',
      "    </Location>",
      "    <If \"%{HTTPS} == 'on'\">",
      '        SSLCACertificateFile "/usr/local/apache2/conf/ca.pem"',
      "    </If>",
      "</VirtualHost>",
    );
    expect(
      find(text, "directive-not-allowed-here").map((d) => [
        d.range.start.line,
        d.message,
      ]),
    ).toEqual([
      [
        5,
        "SSLCACertificatePath is not allowed inside <Location>: it is set for a whole server only. The server refuses to start. Move it to the top level of the server config or directly into a <VirtualHost>.",
      ],
      [
        8,
        "SSLCACertificateFile is not allowed inside <If>: it is set for a whole server only. The server refuses to start. Move it to the top level of the server config or directly into a <VirtualHost>.",
      ],
    ]);
    const htaccess = only(
      'SSLCACertificateFile "/usr/local/apache2/conf/ca.pem"\n',
      "directive-not-allowed-here",
      { fileKind: "htaccess" },
    );
    expect(htaccess.message).toContain("is not allowed in a .htaccess file:");
    // The fact is the catalog's.
    const bare = catalogWith("SSLCACertificatePath", { pathCheck: undefined });
    expect(
      find(text, "directive-not-allowed-here", { ...WHOLE, catalog: bare }),
    ).toHaveLength(1);
  });

  it("reports RewriteBase where there is no path, whatever its argument is", () => {
    const text = conf(
      "RewriteBase ${BASE}",
      "<VirtualHost *:80>",
      "    ServerName www.example.com",
      "    RewriteBase /",
      '    <Location "/app">',
      "        RewriteBase /app",
      "    </Location>",
      "</VirtualHost>",
    );
    expect(
      find(text, "directive-not-allowed-here").map((d) => d.message),
    ).toEqual([
      "RewriteBase is not allowed at the top level of the server config. The server refuses to start. It belongs inside <Directory> or in a .htaccess file.",
      "RewriteBase is not allowed directly in <VirtualHost>. The server refuses to start. It belongs inside <Directory> or in a .htaccess file.",
    ]);
    // A file that may be included inside <Directory> has a path there.
    expect(
      find("RewriteBase /\n", "directive-not-allowed-here", {
        wholeConfig: false,
        assumeModulesLoaded: true,
      }),
    ).toEqual([]);
  });

  it("knows the two forms of CacheEnable and CacheDisable", () => {
    const text = conf(
      "CacheEnable disk",
      "CacheEnable disk /",
      "CacheDisable on",
      "CacheDisable assets",
      "CacheDisable /private",
      "CacheDisable http://www.example.com/private",
      '<Location "/api">',
      "    CacheEnable disk",
      "    CacheEnable disk /api/v1",
      "    CacheEnable disk /other",
      "    CacheDisable ON",
      "    CacheDisable /api",
      "</Location>",
      '<LocationMatch "^/img">',
      "    CacheEnable disk /img",
      "</LocationMatch>",
    );
    expect(
      find(text, "directive-not-allowed-here").map((d) => [
        d.range.start.line,
        d.message,
      ]),
    ).toEqual([
      [
        0,
        "CacheEnable needs two arguments here: the kind of cache and the URL path to cache. With the kind alone it only works inside <Location>. The server refuses to start. Give both.",
      ],
      [
        2,
        '"CacheDisable on" only works inside <Location>. Here CacheDisable needs the URL path to keep out of the cache. The server refuses to start. Write that path.',
      ],
      [
        3,
        'CacheDisable takes a URL path that starts with "/", or a full URL, and "assets" is neither. The server refuses to start. Correct it.',
      ],
      [
        9,
        'Inside <Location>, the URL of CacheEnable must start with "/api", the path of the section. The server refuses to start. Leave the URL out to cache what the section covers.',
      ],
      [
        11,
        'Inside <Location>, CacheDisable takes the word "on" and nothing else, because the section gives the URL path. The server refuses to start. Write "CacheDisable on".',
      ],
    ]);
  });

  it("judges the place of a directive that older releases ran at read time only for a release the user names", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "    RemoteIPTrustedProxyList conf/trusted-proxies.lst",
      "    RemoteIPHeader X-Forwarded-For",
      "</Directory>",
    );
    const lines = (serverVersion?: string) =>
      find(text, "directive-not-allowed-here", {
        ...WHOLE,
        ...(serverVersion ? { serverVersion } : {}),
      }).map((d) => underlined(text, d));
    expect(lines()).toEqual(["RemoteIPHeader"]);
    expect(lines("2.4.70")).toEqual(["RemoteIPHeader"]);
    expect(lines("2.4.71")).toEqual([
      "RemoteIPTrustedProxyList",
      "RemoteIPHeader",
    ]);
    const d = find(text, "directive-not-allowed-here", {
      ...WHOLE,
      serverVersion: "2.4.72",
    })[0]!;
    expect(d.message).toBe(
      "RemoteIPTrustedProxyList is not allowed inside <Directory>. The server refuses to start. It belongs at the top level of the server config or directly in a <VirtualHost>. Releases before 2.4.71 accept it there.",
    );
  });
});

describe("mayStandAt", () => {
  const catalog = defaultCatalog();
  const entry = (name: string, section = false): CatalogDirective => {
    const found = catalog.directive(name, section);
    if (!found) throw new Error(`no entry ${name}`);
    return found;
  };
  /** The place inside the first section of that name; the top of the file for null. */
  const inside = (
    text: string,
    name: string | null,
    options: LintOptions = WHOLE,
  ) => {
    const document = parse(text);
    const model = analyze(document, catalog, options);
    let section: Section | null = null;
    for (const node of walk(document.nodes)) {
      if (node.type === "section" && node.name === name) {
        section = node;
        break;
      }
    }
    if (name !== null && !section) throw new Error(`no <${name}>`);
    return model.inside(section);
  };
  const TEXT = conf(
    "<VirtualHost *:80>",
    '    <Directory "/srv/www">',
    "        <RequireAll>",
    "        </RequireAll>",
    "        <Limit GET>",
    "        </Limit>",
    "    </Directory>",
    '    <Location "/app">',
    "    </Location>",
    "    <Proxy *>",
    "    </Proxy>",
    "</VirtualHost>",
    "<AuthnProviderAlias file staff>",
    "</AuthnProviderAlias>",
    "<Macro Site $name>",
    "</Macro>",
  );
  const known = { topKnown: true };
  const at = (name: string, place: string | null, section = false) =>
    mayStandAt(entry(name, section), inside(TEXT, place), known);

  it("goes by the flags of the command table", () => {
    expect(at("Listen", null)).toBe("yes");
    expect(at("Listen", "Directory")).toBe("no");
    expect(at("Options", "Directory")).toBe("yes");
    expect(at("Options", "RequireAll")).toBe("no");
    expect(at("Require", "RequireAll")).toBe("yes");
    expect(at("SSLProxyVerify", "Directory")).toBe("no");
    expect(at("SSLProxyVerify", "Proxy")).toBe("yes");
    expect(at("Options", "AuthnProviderAlias")).toBe("no");
    expect(at("AuthUserFile", "AuthnProviderAlias")).toBe("yes");
    expect(at("Directory", "Location", true)).toBe("no");
    expect(at("Files", "Directory", true)).toBe("yes");
  });

  it("goes by the checks in the directive's own code", () => {
    expect(at("ExtendedStatus", null)).toBe("yes");
    expect(at("ExtendedStatus", "VirtualHost")).toBe("no");
    expect(at("ProxyPass", "Location")).toBe("yes");
    expect(at("ProxyPass", "Directory")).toBe("no");
    expect(at("Alias", "Directory")).toBe("no");
    expect(at("Options", "Limit")).toBe("yes");
    expect(at("Directory", "Limit", true)).toBe("no");
    expect(at("RewriteBase", null)).toBe("no");
    expect(at("RewriteBase", "VirtualHost")).toBe("no");
    expect(at("RewriteBase", "Directory")).toBe("yes");
    expect(at("SSLCACertificateFile", "VirtualHost")).toBe("yes");
    expect(at("SSLCACertificateFile", "Location")).toBe("no");
    expect(at("ServerAlias", null)).toBe("no");
    expect(at("ServerAlias", "VirtualHost")).toBe("yes");
  });

  it("says unknown where the file does not show the place", () => {
    expect(mayStandAt(entry("Listen"), inside(TEXT, null))).toBe("unknown");
    expect(mayStandAt(entry("RewriteBase"), inside(TEXT, null))).toBe(
      "unknown",
    );
    expect(at("Timeout", "Macro")).toBe("unknown");
    // Inside a section of the file the place is known all the same.
    expect(mayStandAt(entry("Listen"), inside(TEXT, "Directory"))).toBe("no");
  });

  it("knows a .htaccess file", () => {
    const top = inside("", null, { fileKind: "htaccess" });
    expect(mayStandAt(entry("RewriteBase"), top)).toBe("yes");
    expect(mayStandAt(entry("Listen"), top)).toBe("no");
    expect(mayStandAt(entry("SSLCACertificateFile"), top)).toBe("no");
    expect(mayStandAt(entry("Directory", true), top)).toBe("no");
  });

  it("tells what a .htaccess file takes only with AllowOverrideList", () => {
    const top = inside("", null, { fileKind: "htaccess" });
    // Made for <Directory> sections, with no AllowOverride class of its own.
    expect(placeAnswer(entry("ProxyPassReverse"), top)).toEqual({
      stands: "yes",
      needsOverrideList: true,
    });
    expect(mayStandAt(entry("ProxyPassReverse"), top)).toBe("yes");
    expect(placeAnswer(entry("RewriteBase"), top)).toEqual({
      stands: "yes",
      needsOverrideList: false,
    });
    expect(placeAnswer(entry("Listen"), top)).toEqual({
      stands: "no",
      needsOverrideList: false,
    });
    expect(
      placeAnswer(entry("ProxyPassReverse"), inside(TEXT, "Location"), known),
    ).toEqual({ stands: "yes", needsOverrideList: false });
  });

  it("lets a name the server refuses stand nowhere, and judges a name without a table entry by the manual", () => {
    expect(at("Port", null)).toBe("no");
    expect(at("LockFile", null)).toBe("no");
    const manualOnly = entry("MDCertificateMonitor");
    expect(manualOnly.allowed).toBeNull();
    expect(mayStandAt(manualOnly, inside(TEXT, null), known)).toBe("yes");
    expect(mayStandAt(manualOnly, inside(TEXT, "Directory"), known)).toBe("no");
  });

  it("rules out a place that only newer releases refuse when told the release", () => {
    const list = entry("RemoteIPTrustedProxyList");
    const place = inside(TEXT, "Directory");
    expect(mayStandAt(list, place, known)).toBe("yes");
    expect(
      mayStandAt(list, place, { ...known, serverAtLeast: () => true }),
    ).toBe("no");
    expect(
      mayStandAt(list, place, { ...known, serverAtLeast: () => false }),
    ).toBe("yes");
  });

  it("agrees with the rule about places for every directive at every place", () => {
    // The rule reports an error exactly where the answer is "no".
    const places = [
      null,
      "VirtualHost",
      "Directory",
      "RequireAll",
      "Limit",
      "Location",
      "Proxy",
      "AuthnProviderAlias",
    ];
    const lines = TEXT.split("\n");
    let compared = 0;
    // These also test their arguments, which a bare name does not have.
    const byArguments = new Set([
      "Alias",
      "ScriptAlias",
      "ProxyPass",
      "ProxyPassMatch",
      "ProxyPassReverse",
      "CacheEnable",
      "CacheDisable",
    ]);
    for (const item of catalog.directives) {
      if (item.section || item.removed || !item.allowed) continue;
      if (catalog.definitions(item.name).length !== 1) continue;
      if (byArguments.has(item.name)) continue;
      for (const place of places) {
        const index =
          place === null ? -1 : lines.findIndex((l) => l.includes(`<${place}`));
        const text = [
          ...lines.slice(0, index + 1),
          item.name,
          ...lines.slice(index + 1),
        ].join("\n");
        const found = lint(text, {
          ...WHOLE,
          rules: Object.fromEntries(
            rules
              .filter((rule) => rule.meta.id !== "directive-not-allowed-here")
              .map((rule) => [rule.meta.id, "off" as const]),
          ),
          ruleList: rules,
        }).diagnostics.filter((d) => d.severity === "error");
        const answer = mayStandAt(item, inside(TEXT, place), known);
        expect([item.name, place, found.length > 0]).toEqual([
          item.name,
          place,
          answer === "no",
        ]);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(5000);
  });
});

describe("the cost of unknown names", () => {
  it("remembers the answer for a name", () => {
    const catalog = defaultCatalog();
    const first = closeNames(catalog, "ServerNmae", false);
    expect(first).toEqual(["ServerName"]);
    // The same list, not one worked out again.
    expect(closeNames(catalog, "servernmae", false)).toBe(first);
    expect(closeNames(catalog, "ServerNmae", true)).not.toBe(first);
  });

  it("gives every line of a repeated name the same finding", () => {
    const text = conf(...Array.from({ length: 50 }, () => "Timeotu 5"));
    const found = find(text, "unknown-directive", {
      ...WHOLE,
      ruleList: rules,
    });
    expect(found).toHaveLength(50);
    expect(new Set(found.map((d) => d.message)).size).toBe(1);
    expect(found[49]!.fixes).toHaveLength(1);
  });

  it("stops looking for spelling slips after 200 different unknown names", () => {
    // Each name is two letters away from KeepAlive.
    const letters = "abcdefghijklmnopqrstuwxyz";
    const names: string[] = [];
    for (const a of letters) {
      for (const b of letters) {
        if (names.length < 260) names.push(`KeepAli${a}${b}`);
      }
    }
    const text = conf(...names.map((name) => `${name} On`));
    const found = find(text, "unknown-directive", {
      ...WHOLE,
      ruleList: rules,
    });
    expect(found).toHaveLength(260);
    const hinted = found.map((d) => d.message.includes("Did you mean"));
    expect(hinted.slice(0, 200)).not.toContain(false);
    expect(hinted.slice(200)).not.toContain(true);
    expect(found[200]!.severity).toBe("information");
    // A name seen before the limit keeps its hint after it.
    const again = conf(...names.map((name) => `${name} On`), "KeepAliaa On");
    expect(
      find(again, "unknown-directive", { ...WHOLE, ruleList: rules }).at(-1)!
        .message,
    ).toContain("Did you mean KeepAlive?");
  });

  it("looks at 40,000 unknown lines without a search for each", () => {
    const text = conf(
      ...Array.from({ length: 40000 }, (_, i) => `Unknwon${i % 7}Name x`),
    );
    const started = cpuMs();
    const found = lint(text, {
      ...WHOLE,
      ruleList: rules.filter((rule) => rule.meta.id === "unknown-directive"),
    }).diagnostics;
    const took = cpuMs() - started;
    expect(found).toHaveLength(40000);
    // A search for each line took over seven seconds.
    expect(took).toBeLessThan(3000);
  });
});

describe("a first word in quotes", () => {
  it("names a quoted space as what it is", () => {
    const text = conf('" " ServerSignature Off');
    const d = only(text, "unknown-directive");
    expect(d.severity).toBe("error");
    expect(d.message).toBe(
      "The first word of this line is a quoted string that holds only spaces. The server takes it as a directive name, knows none like it and refuses to start. Remove the quotes, or the line.",
    );
    expect(only(conf('"\t" x'), "unknown-directive").message).toContain(
      "holds only white space",
    );
  });

  it("shows a name with a space in it in quotes", () => {
    const d = only(conf('"Lis ten" 8080'), "unknown-directive");
    expect(d.message).toMatch(/^"Lis ten" is not a directive of any Apache/);
  });

  it("accepts a known name in quotes", () => {
    expect(find(conf('"ServerSignature" Off'))).toEqual([]);
  });
});

describe('a "!" inside the quotes of a conditional tag', () => {
  it("is reported for each of the five sections, with the tag as it should be", () => {
    for (const [name, word] of [
      ["IfModule", "mod_ssl.c"],
      ["IfDefine", "STAGING"],
      ["IfFile", "/usr/local/apache2/conf/extra.conf"],
      ["IfDirective", "SSLEngine"],
      ["IfSection", "VirtualHost"],
    ] as const) {
      const text = conf(`<${name} "!${word}">`, `</${name}>`);
      const d = only(text, "section-arguments");
      expect(d.severity).toBe("warning");
      expect(underlined(text, d)).toBe(`"!${word}"`);
      expect(d.message).toBe(
        `The "!" stands inside the quotes, so the server takes it as part of the name and not as "not". Nothing is called "!${word}", so the server always skips this section. Put the "!" before the quotes: !"${word}".`,
      );
      const after = fixed(text, d);
      expect(after).toBe(conf(`<${name} !"${word}">`, `</${name}>`));
      expect(find(after, "section-arguments")).toEqual([]);
    }
  });

  it("keeps the kind of quote", () => {
    const text = conf("<IfDefine '!STAGING'>", "</IfDefine>");
    expect(fixed(text, only(text, "section-arguments"))).toBe(
      conf("<IfDefine !'STAGING'>", "</IfDefine>"),
    );
  });

  it("is not reported outside of quotes, or for a lone quoted mark", () => {
    const text = conf(
      "<IfModule !mod_ssl.c>",
      "</IfModule>",
      '<IfDefine !"STAGING">',
      "</IfDefine>",
    );
    expect(find(text, "section-arguments")).toEqual([]);
  });
});

describe("an empty condition", () => {
  it("is an error for <If> and <ElseIf>", () => {
    const text = conf(
      '<Location "/">',
      '    <If "">',
      "    </If>",
      '    <ElseIf "  ">',
      "    </ElseIf>",
      '    <If "true">',
      "    </If>",
      "</Location>",
    );
    const found = find(text, "section-arguments");
    expect(found.map((d) => [d.severity, underlined(text, d)])).toEqual([
      ["error", "If"],
      ["error", "ElseIf"],
    ]);
    expect(found[0]!.message).toBe(
      "<If> has an empty condition. The server cannot read it and refuses to start. Write the test between the quotes, such as \"%{HTTPS} == 'on'\".",
    );
  });
});

describe("words after the flags of a rewrite line", () => {
  it("are reported as ignored, with a fix that takes them out", () => {
    const text = conf(
      "RewriteEngine On",
      "RewriteCond %{HTTPS} off [NC] always now",
      'RewriteRule "^/old$" "/new" [R=301,L] permanent',
    );
    const found = find(text, "ignored-arguments");
    expect(found.map((d) => underlined(text, d))).toEqual([
      "always now",
      "permanent",
    ]);
    expect(found[1]!.message).toBe(
      'RewriteRule reads three words: the pattern, the target and the flags. The server ignores "permanent" without a message. Remove it.',
    );
    expect(found[0]!.message).toContain(
      "RewriteCond reads three words: the test string, the pattern and the flags.",
    );
    expect(fixed(text, found[1]!)).toBe(
      conf(
        "RewriteEngine On",
        "RewriteCond %{HTTPS} off [NC] always now",
        'RewriteRule "^/old$" "/new" [R=301,L]',
      ),
    );
  });

  it("are left alone when the third word is no flags list, or a comment follows the flags", () => {
    const text = conf(
      "RewriteEngine On",
      'RewriteRule "^/old$" /new path [L]',
      'RewriteRule "^/a$" "/b" [L] # moved',
      'RewriteRule "^/c$" "/d" [L]',
    );
    expect(find(text, "ignored-arguments")).toEqual([]);
  });
});

describe("a trailing comment on Listen", () => {
  it("is an error when the words are too many for Listen", () => {
    const text = conf("Listen 8080 # the test port");
    const d = only(text, "hash-not-a-comment");
    expect(d.severity).toBe("error");
    expect(d.message).toBe(
      'Apache has no comments at the end of a line. The server reads "#" and what follows as arguments of Listen, finds too many and refuses to start. Put the comment on a line of its own.',
    );
    expect(find(text).map((x) => x.rule)).toEqual(["hash-not-a-comment"]);
    expect(
      only(conf("Listen 8080 http #x y"), "hash-not-a-comment").severity,
    ).toBe("error");
  });

  it("is a warning when the server takes the word as the protocol", () => {
    for (const word of ["#", "#internal"]) {
      const d = only(conf(`Listen 8080 ${word}`), "hash-not-a-comment");
      expect(d.severity).toBe("warning");
      expect(d.message).toContain(
        `The server reads "${word}" as the protocol of this port, which no module serves.`,
      );
    }
  });
});

/** The titles of the fixes that missing-closing-bracket offers for a text. */
const bracketFixTitles = (text: string) =>
  find(text, "missing-closing-bracket").flatMap((d) =>
    (d.fixes ?? []).map((fix) => fix.title),
  );

describe('the fix that adds a ">"', () => {
  it("is offered where it makes the tag whole", () => {
    const text = conf('<Directory "/srv/www"', "</Directory>");
    const d = only(text, "missing-closing-bracket");
    const after = fixed(text, d);
    expect(after).toBe(conf('<Directory "/srv/www">', "</Directory>"));
    expect(find(after)).toEqual([]);
  });

  it('is not offered when the ">" stands on the next line', () => {
    const text = conf("<VirtualHost *:80", ">", "</VirtualHost>");
    expect(find(text, "missing-closing-bracket")).toHaveLength(1);
    expect(bracketFixTitles(text)).toEqual([]);
  });

  it("is not offered when the line ends in a backslash that joins nothing", () => {
    const text = conf("<Directory \\ ", ' "/srv/www">', "</Directory>");
    expect(find(text, "missing-closing-bracket")).toHaveLength(1);
    expect(bracketFixTitles(text)).toEqual([]);
  });

  it('is not offered for a quoted "<", which starts no tag', () => {
    const text = conf('"<" foo');
    expect(find(text, "missing-closing-bracket")).toHaveLength(1);
    expect(bracketFixTitles(text)).toEqual([]);
  });

  it("follows the same test inside a conditional section", () => {
    const text = conf(
      "<IfModule mod_ssl.c>",
      "<VirtualHost *:443",
      ">",
      "</VirtualHost>",
      "</IfModule>",
    );
    expect(bracketFixTitles(text)).toEqual([]);
  });
});

describe("how far each fix can be trusted", () => {
  const cases: [text: string, rule: string, title: string, trust: string][] = [
    [
      conf('<Directory "/srv/www"', "</Directory>"),
      "missing-closing-bracket",
      'Add the missing ">"',
      "safe",
    ],
    [
      conf('<Directory "/srv/www">', `</Directory>${NBSP}`),
      "missing-closing-bracket",
      "Remove the character after the tag",
      "safe",
    ],
    [
      conf('<Directory "/srv/www">', "</Directory >"),
      "missing-closing-bracket",
      'Remove the space before the ">"',
      "safe",
    ],
    [
      `${BOM}ServerSignature Off\n`,
      "byte-order-mark",
      "Remove the byte-order mark",
      "safe",
    ],
    [
      conf("ServerSignature Off", `${BOM}ServerTokens Prod`),
      "byte-order-mark",
      "Remove the byte-order mark",
      "safe",
    ],
    [
      conf(String.raw`Alias "/img" "D:\www\img\"`),
      "unclosed-quote",
      "Remove the backslash before the last quote",
      "manual",
    ],
    [
      `# ${"x".repeat(100)}\nServerAdmin ${"a".repeat(194)}`,
      "ignored-line",
      "End the file with a line break",
      "safe",
    ],
    [
      conf("CustomLog /var/log/access.log common \\ ", "    env=!dontlog"),
      "backslash-before-whitespace",
      "Remove the spaces after the backslash",
      "manual",
    ],
    [conf("Listen> 80"), "name-trailing-bracket", 'Remove the ">"', "safe"],
    [
      conf(
        "<IfDefine X>",
        "<Directory> /srv/www>",
        "</Directory>",
        "</IfDefine>",
      ),
      "conditional-section-end",
      'Remove the ">"',
      "safe",
    ],
    [
      conf('<Directory "/srv/www"> # docs', "</Directory>"),
      "text-after-tag",
      "Move the comment to its own line",
      "safe",
    ],
    [
      conf('<Directory "/srv/www">', "</Directory> # docs"),
      "text-after-tag",
      "Move the comment to its own line",
      "safe",
    ],
    [conf("Timeotu 5"), "unknown-directive", "Replace with TimeOut", "safe"],
    [
      conf("MaxClients 150"),
      "deprecated-directive",
      "Replace with MaxRequestWorkers",
      "safe",
    ],
    [
      conf(`${NBSP}ServerSignature Off`),
      "no-break-space",
      "Replace with a normal space",
      "safe",
    ],
    [
      conf(`ServerSignature${NBSP}Off`),
      "no-break-space",
      "Replace with a normal space",
      "safe",
    ],
    [
      conf(`ServerAlias a.example.com${NBSP}b.example.com`),
      "no-break-space",
      "Replace with a normal space",
      "manual",
    ],
    [conf("KeepAlive yes"), "invalid-keyword", "Replace with On", "safe"],
    [
      conf("KeepAlive On 100"),
      "ignored-arguments",
      "Remove the ignored words",
      "manual",
    ],
    [
      conf("Timeout 30 # seconds"),
      "hash-not-a-comment",
      "Move the comment to its own line",
      "safe",
    ],
    [
      conf("KeepAlive On # yes"),
      "hash-not-a-comment",
      "Move the comment to its own line",
      "safe",
    ],
    [
      conf(
        "<VirtualHost *:80>",
        "ServerAlias www.example.com # the usual alias",
        "</VirtualHost>",
      ),
      "hash-not-a-comment",
      "Move the comment to its own line",
      "manual",
    ],
    [
      conf("<If %{HTTPS} == on>", "</If>"),
      "section-arguments",
      "Put the expression in quotes",
      "safe",
    ],
    [
      conf("<If -n %{HTTPS} == on>", "</If>"),
      "section-arguments",
      "Put the expression in quotes",
      "manual",
    ],
    [
      conf("Header set X-Test one two"),
      "wrong-argument-count",
      "Put the value in quotes",
      "manual",
    ],
    [conf("LogLevel warning"), "invalid-keyword", "Replace with warn", "safe"],
    [
      conf("Listen>>> 80"),
      "name-trailing-bracket",
      'Remove every ">" after the name',
      "safe",
    ],
    [
      conf("<Macro Site $a>", "</Macro>", "Use Sit x"),
      "unknown-directive",
      "Replace with Site",
      "manual",
    ],
    [
      conf("Header set always X-A b"),
      "wrong-argument-count",
      "Move always before the action",
      "manual",
    ],
    [
      conf("<VirtualHost *:80 # main", "</VirtualHost>"),
      "missing-closing-bracket",
      'Add the missing ">"',
      "manual",
    ],
    [
      conf("server_name www.example.com"),
      "unknown-directive",
      "Replace with ServerName",
      "manual",
    ],
    [
      conf("Listen 80", "User www;", "Grop www;"),
      "unknown-directive",
      "Replace with Group",
      "manual",
    ],
    [
      conf('<IfDefine "!STAGING">', "</IfDefine>"),
      "section-arguments",
      'Move the "!" before the quotes',
      "manual",
    ],
  ];

  it.each(cases)("%j of %s: %s is %s", (text, rule, title, trust) => {
    const fixes = find(text, rule).flatMap((d) => d.fixes ?? []);
    expect(fixes.map((fix) => fix.title)).toEqual([title]);
    // Said by the rule, not left to the default.
    expect(fixes[0]!.applicability).toBe(trust);
    expect(fixApplicability(fixes[0]!)).toBe(trust);
  });

  it("covers every fix title the rules have", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const folder = new URL("./structure/", import.meta.url);
    const source = readdirSync(folder)
      .map((file) => readFileSync(new URL(file, folder), "utf8"))
      .join("\n");
    const inSource = [
      ...source.matchAll(/title:\s*\n?\s*(["'`])(.*?)\1,/g),
    ].map((match) => match[2]!.replace(/\$\{.*$/, ""));
    expect(inSource.length).toBeGreaterThan(15);
    for (const start of inSource) {
      expect(cases.some(([, , title]) => title.startsWith(start))).toBe(true);
    }
    // And each of them says how far it can be trusted.
    expect(source.match(/\btitle:/g)).toHaveLength(
      // Not the parameters of the helpers that make a fix.
      source.match(/\bapplicability(?:,|:(?! FixApplicability))/g)!.length,
    );
  });
});

const rulesOf = (text: string, options?: LintOptions): string[] =>
  find(text, undefined, options).map((d) => d.rule);

describe("one finding for one mistake", () => {
  it("is what a directive in angle brackets, a tag without a name and a wrong closing tag get", () => {
    expect(
      rulesOf(
        conf(
          "<VirtualHost *:80>",
          '    <DocumentRoot "/srv/www">',
          "</VirtualHost>",
        ),
      ),
    ).toEqual(["section-directive-mixup"]);
    expect(
      rulesOf(
        conf(
          '< Directory "/srv/www">',
          "    Require all granted",
          "</Directory>",
        ),
      ),
    ).toEqual(["empty-section-name"]);
    expect(
      rulesOf(
        conf(
          '<Directory "/srv/www">',
          "    Require all granted",
          "</Location>",
        ),
      ),
    ).toEqual(["mismatched-closing-tag"]);
  });

  it("does not hide another section that is never closed", () => {
    const text = conf(
      '<Directory "/srv/a">',
      '<Files "a">',
      "</Location>",
      "</Files>",
      "",
    );
    // The section open at the wrong tag is closed; the one around it is not.
    expect(rulesOf(text)).toEqual([
      "unclosed-section",
      "mismatched-closing-tag",
    ]);
  });

  it("finds the open section of thousands of wrong closing tags in one pass", () => {
    const pairs = '<Files "a">\n</Location>\n</Files>\n'.repeat(8000);
    const text = `<Directory "/srv/www">\n${pairs}</Directory>\n`;
    const start = cpuMs();
    const found = find(text, "mismatched-closing-tag");
    expect(cpuMs() - start).toBeLessThan(3000);
    expect(found).toHaveLength(8000);
    expect(found.at(-1)!.message).toContain("does not close <Files>");
  });

  it('is what the ">" of a section name gets in a block the server skips', () => {
    const lines = [
      "<IfModule mod_headers.c>",
      '    <Directory> "/srv/www">',
      "    </Directory>",
      "</IfModule>",
    ];
    const skipped = conf(
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
      ...lines,
    );
    expect(rulesOf(skipped, { wholeConfig: true })).toEqual([
      "conditional-section-end",
    ]);
    // Not known whether it is skipped: still one.
    expect(rulesOf(conf(...lines), {})).toEqual(["conditional-section-end"]);
    // Read: the server removes the ">".
    expect(rulesOf(conf(...lines.slice(1, 3)))).toEqual([
      "name-trailing-bracket",
    ]);
  });

  it("is what a missing closing tag gets, not one for every line after it", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "    <Location />",
      "        Require all granted",
      "    DocumentRoot /var/www/a",
      "    ErrorLog logs/a_error.log",
      "    ProxyPass / http://127.0.0.1:8080/",
      "</VirtualHost>",
    );
    expect(rulesOf(text)).toEqual(["unclosed-section"]);
  });
});

describe("a merge conflict left in the file", () => {
  const text = conf(
    "RewriteEngine On",
    "<<<<<<< HEAD",
    "RewriteBase /a",
    "||||||| base",
    "RewriteBase /",
    "=======",
    "RewriteBase /b",
    ">>>>>>> feature/router",
  );

  it("gives one finding for each marker line, and no fix", () => {
    const found = find(text, undefined, { fileKind: "htaccess" });
    expect(found.map((d) => [d.range.start.line, d.rule, d.severity])).toEqual(
      [1, 3, 5, 7].map((line) => [line, "unknown-directive", "error"]),
    );
    for (const d of found) {
      expect(d.message).toContain("merge conflict marker");
      expect(d.fixes).toBeUndefined();
    }
  });

  it("does not blame a section tag that the conflict splits", () => {
    const split = conf(
      "<VirtualHost *:80>",
      "<<<<<<< HEAD",
      "    ServerName a.example.com",
      ">>>>>>> x",
      "</VirtualHost>",
    );
    expect(find(split).map((d) => d.rule)).toEqual([
      "unknown-directive",
      "unknown-directive",
    ]);
  });
});

describe('more than one ">" after a name', () => {
  it("is one finding with a fix that takes all of them out", () => {
    const text = conf("Listen>>> 80");
    const [d, ...rest] = find(text);
    expect(rest).toEqual([]);
    expect(d!.rule).toBe("name-trailing-bracket");
    expect(d!.severity).toBe("error");
    expect(underlined(text, d!)).toBe(">>>");
    expect(fixed(text, d!)).toBe(conf("Listen 80"));
    expect(find(conf(">> x")).map((x) => x.rule)).toEqual([
      "unknown-directive",
    ]);
  });
});

describe("the words of Header and SetEnvIf lines", () => {
  const RULE = "wrong-argument-count";

  it.each([
    ["RequestHeader set X-Forwarded-Proto", "RequestHeader"],
    ["Header always merge Vary", "Header"],
    ["Header set", "Header"],
    ["Header edit X-Test a", "Header"],
    ["Header note X-Test", "Header"],
    ["Header set X-Test y z", "z"],
    ["Header set X-Test y env=A z", "z"],
    ["Header edit X-Test a b c", "c"],
    ["Header unset X-Test y", "y"],
    ["Header echo ^X env=A y", "y"],
    ["Header always set X-Test default-src 'self'", "'self'"],
    ['SetEnvIf Origin "^https://example"', "SetEnvIf"],
    ['SetEnvIf Origin "" A', "SetEnvIf"],
    ["BrowserMatch MSIE", "BrowserMatch"],
    ["SetEnvIfExpr true", "SetEnvIfExpr"],
  ])("%s is refused, at %s", (line, at) => {
    const text = conf(line);
    const d = only(text, RULE);
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe(at);
  });

  // Each of these is "Syntax OK" with httpd -t 2.4.67.
  it.each([
    "Header unset",
    "Header unset X-Test",
    "Header unset X-Test early",
    'Header set X-Test ""',
    'Header set X-Test "a b" env=A',
    "Header set X-Test y EARLY",
    "Header merge X-Test y expr=true",
    'Header edit X-Test a ""',
    "Header edit* X-Test a b early",
    "Header note X-Test y",
    "SetEnvIf A b c d=e !f",
    "BrowserMatch a b",
    'SetEnvIfExpr "true" a',
    "Header set X-Test ${VALUE}",
  ])("%s is left alone", (line) => {
    expect(find(conf(line), RULE)).toEqual([]);
  });

  it("puts a value with spaces in quotes, and leaves the condition outside", () => {
    const csp = conf(
      "Header always set Content-Security-Policy default-src 'self'; object-src 'none'",
    );
    expect(fixed(csp, only(csp, RULE))).toBe(
      conf(
        "Header always set Content-Security-Policy \"default-src 'self'; object-src 'none'\"",
      ),
    );
    const early = conf("Header set X-Test a b env=OK");
    expect(fixed(early, only(early, RULE))).toBe(
      conf('Header set X-Test "a b" env=OK'),
    );
  });

  it("leaves a line that a comment breaks to hash-not-a-comment, as an error", () => {
    const text = conf("Header set X-Test y # note");
    expect(find(text).map((d) => [d.rule, d.severity])).toEqual([
      ["hash-not-a-comment", "error"],
    ]);
    // SetEnvIf takes the words as names of variables.
    expect(
      find(conf("SetEnvIf A b c # note")).map((d) => [d.rule, d.severity]),
    ).toEqual([["hash-not-a-comment", "warning"]]);
  });
});

const inDirectory = (line: string): string =>
  conf('<Directory "/srv/www">', line, "</Directory>");

describe("words from a fixed list", () => {
  const RULE = "invalid-keyword";
  it.each([
    ["LogLevel information", "information", "info"],
    ["LogLevel warn ssl:warnn", "warnn", "warn"],
    ["AllowEncodedSlashes NoDecod", "NoDecod", "NoDecode"],
    ["TraceEnable no", "no", "Off"],
    ["SSLEngine yes", "yes", "On"],
    ["UseCanonicalName Of", "Of", null],
    ["H2Push maybe", "maybe", null],
    ["ServerSignature Maybe", "Maybe", null],
    ["FileETag +Bogus", "Bogus", null],
    ["ServerTokens Setting", "Setting", null],
    ["HostnameLookups yes", "yes", "On"],
    ["LogLevel trace9", "trace9", null],
    ["ProxyErrorOverride yes 500", "yes", "On"],
  ])("%s is refused", (line, at, meant) => {
    const text = conf(line);
    const d = only(text, RULE);
    expect(d.severity).toBe("error");
    expect(underlined(text, d)).toBe(at);
    expect(d.message).toContain(`not "${at}". The server refuses to start.`);
    const after = d.fixes?.map((fix) => apply(text, fix)) ?? [];
    expect(after).toEqual(meant === null ? [] : [text.replace(at, meant)]);
  });

  // Each of these is "Syntax OK" with httpd -t 2.4.67.
  it.each([
    "LogLevel Warn ssl:trace3 mod_ssl.c:info http2_module:debug",
    "FileETag INode -Size +mtime",
    "SSLEngine optional",
    "ServerTokens ProductOnly",
    "UseCanonicalName dns",
    "ServerSignature EMail",
    "ProxyVia block",
    "AcceptPathInfo Default",
    "HttpProtocolOptions Unsafe LenientMethods Allow0.9",
    "ForceLanguagePriority Prefer Fallback",
    "ProxyErrorOverride On 500 502",
    "TraceEnable ${TRACE}",
  ])("%s is left alone", (line) => {
    expect(find(conf(line), RULE)).toEqual([]);
  });

  it("checks the words of AllowOverride, not what follows their =", () => {
    const d = only(inDirectory("AllowOverride FileInfo Limits"), RULE);
    expect(d.fixes![0]!.title).toBe("Replace with Limit");
    for (const words of [
      "All",
      "none",
      "Options=Indexes Limit",
      "Nonfatal=All",
    ]) {
      expect(find(inDirectory(`AllowOverride ${words}`), RULE)).toEqual([]);
    }
  });

  it("leaves a comment after a good word to hash-not-a-comment, as an error", () => {
    expect(
      find(conf("LogLevel warn # quiet")).map((d) => [d.rule, d.severity]),
    ).toEqual([["hash-not-a-comment", "error"]]);
  });
});

describe("the pattern of a section", () => {
  it.each([
    "a(",
    "a)",
    "a[b",
    "a[]b",
    "a[^]b",
    "a[[:alpha:]",
    "a[\\]",
    "*.php",
    "+a",
    "^*a",
    "a|*b",
    "(+a)",
  ])("%s is one the server cannot read", (pattern) => {
    const text = conf(`<FilesMatch "${pattern}">`, "</FilesMatch>");
    const d = only(text, "section-arguments");
    expect(d.severity).toBe("error");
    expect(d.message).toContain(
      "The pattern of this <FilesMatch> is not a valid regular expression: ",
    );
    expect(underlined(text, d)).toBe(`"${pattern}"`);
  });

  it.each([
    "\\(a",
    "\\Q(a\\E",
    "a[]b]",
    "a[[:alpha:]]",
    "a(?#x(y)b",
    "a]",
    "a[b[c]",
    "\\.(?i:php|inc)$",
    "^/(?<name>a|b)[^/]+$",
    "(?i)a(?!b)",
    "(?x) a # (",
    "a*?b++",
    "(?:a|)+",
  ])("%s is left alone", (pattern) => {
    expect(patternFault(pattern)).toBeNull();
  });

  it("is looked at after ~ too, and not where the server takes a path", () => {
    const tilde = conf('<Files ~ "*.php">', "</Files>");
    expect(underlined(tilde, only(tilde, "section-arguments"))).toBe('"*.php"');
    expect(find(conf('<Files "*.php">', "</Files>"))).toEqual([]);
  });
});

describe("the lines of mod_macro", () => {
  const SITE = [
    "<Macro Site $domain $dir>",
    "    Alias /$domain /srv/$dir",
    "</Macro>",
  ];

  it("reports a Use line with another number of arguments than the macro takes", () => {
    const text = conf(...SITE, "Use site example.org");
    const d = only(text, "wrong-argument-count", {});
    expect(d.severity).toBe("error");
    expect(d.message).toBe(
      "The macro site, defined on line 1, takes 2 arguments, and this line gives one. The server refuses to start. Give one value for each.",
    );
    expect(find(conf(...SITE, 'Use Site a ""'), undefined, {})).toEqual([]);
  });

  it("is less sure when the macro stands in a section that may be skipped", () => {
    const text = conf("<IfDefine X>", ...SITE, "</IfDefine>", "Use Site a");
    expect(only(text, "wrong-argument-count", {}).severity).toBe("warning");
    // One of the two definitions fits.
    const two = conf(
      "<IfDefine X>",
      ...SITE,
      "</IfDefine>",
      "<IfDefine !X>",
      "<Macro Site $domain>",
      "</Macro>",
      "</IfDefine>",
      "Use Site a b",
    );
    expect(find(two, "wrong-argument-count", {})).toEqual([]);
  });

  it("names the macro that a slip in the name stands for", () => {
    const text = conf(...SITE, "Use Sit example.org web");
    const part = only(text, "unknown-directive", {});
    expect(underlined(text, part)).toBe("Sit");
    expect(part.severity).toBe("warning");
    expect(part.message).toContain("Did you mean Site?");
    expect(fixApplicability(part.fixes![0]!)).toBe("manual");
    const whole = only(text, "unknown-directive");
    expect(whole.severity).toBe("error");
    expect(fixed(text, whole)).toBe(conf(...SITE, "Use Site example.org web"));
  });

  it("is silent about a macro that another file may define", () => {
    expect(find(conf(...SITE, "Use Backend a"), undefined, {})).toEqual([]);
    expect(find(conf("Use Backend a"), undefined, {})).toEqual([]);
    expect(
      find(conf("Include macros.conf", "Use Backend a"), "unknown-directive"),
    ).toEqual([]);
    expect(only(conf("Use Backend a"), "unknown-directive").severity).toBe(
      "error",
    );
  });

  it("reports a macro that is defined below the line that uses it", () => {
    const text = conf("Use Site a b", ...SITE);
    expect(only(text, "unknown-directive").message).toContain(
      "defined further down only",
    );
  });
});

describe("AllowOverride where the server does not use it", () => {
  it.each([
    ["<Location /app>", "</Location>"],
    ['<Files "x.php">', "</Files>"],
    ['<If "true">', "</If>"],
  ])("is a warning in %s", (open, close) => {
    const d = only(
      conf(open, "AllowOverride All", close),
      "directive-not-allowed-here",
    );
    expect(d.severity).toBe("warning");
    expect(d.message).toContain("Move it into a <Directory> section.");
  });

  it("is a warning in <Files> inside <Directory> too, and fine in <Directory>", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "    AllowOverride None",
      '    <Files "a">',
      "        AllowOverrideList Redirect",
      "    </Files>",
      "</Directory>",
    );
    const d = only(text, "directive-not-allowed-here");
    expect(d.range.start.line).toBe(3);
  });

  it("names <Directory> alone as the place it belongs", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    AllowOverride All",
      "</VirtualHost>",
    );
    expect(only(text, "directive-not-allowed-here").message).toBe(
      "AllowOverride is not allowed inside <VirtualHost>. The server refuses to start. It belongs inside <Directory>.",
    );
  });
});

describe("<Else> inside a conditional section", () => {
  it("is reported when no <If> stands before it", () => {
    const text = conf(
      "<IfModule mod_headers.c>",
      "<Else>",
      "</Else>",
      "</IfModule>",
    );
    const d = only(text, "else-without-if", { fileKind: "htaccess" });
    expect(d.severity).toBe("warning");
    expect(d.message).toContain("When the condition around it holds");
    expect(find(text, "else-without-if", {})).toEqual([]);
  });

  it("is left alone when the <If> stands in the same or an earlier one", () => {
    const text = conf(
      "<IfModule mod_headers.c>",
      '<If "true">',
      "</If>",
      "<Else>",
      "</Else>",
      "</IfModule>",
    );
    expect(find(text, "else-without-if")).toEqual([]);
  });
});

describe("the fix that quotes a bare expression", () => {
  it("quotes the word it compares with too, which the server asks for", () => {
    const text = conf("<If %{HTTPS} == on && %{SERVER_PORT} == 443>", "</If>");
    const d = only(text, "section-arguments");
    expect(fixed(text, d)).toBe(
      conf("<If \"%{HTTPS} == 'on' && %{SERVER_PORT} == 443\">", "</If>"),
    );
    expect(d.fixes![0]!.applicability).toBe("safe");
  });
});

describe("the fix that moves a comment", () => {
  it("is not offered when the comment would take the next line with it", () => {
    const text = conf("KeepAlive On # C:\\logs\\ ", "Timeout 5");
    expect(only(text, "hash-not-a-comment").fixes).toBeUndefined();
  });
});

describe("the cost of deep nesting", () => {
  it.each([
    ["<IfDefine !X>", "</IfDefine>"],
    ['<If "true">', "</If>"],
    ["<RequireAll>", "</RequireAll>"],
  ])("does not grow with the square of the depth: %s", (open, close) => {
    const depth = 10_000;
    const text = `${open}\n`.repeat(depth) + `${close}\n`.repeat(depth);
    const start = cpuMs();
    find(text);
    expect(cpuMs() - start).toBeLessThan(3000);
  });
});

describe("macro names", () => {
  const rule = "unknown-directive";

  it("never renames a macro call on its own", () => {
    // Site2 may be a slip, or the macro that is missing.
    const text = conf("<Macro Site1 $x>", "Alias /$x /srv", "</Macro>").concat(
      "Use Site2 a\n",
    );
    const found = only(text, rule);
    expect(found.severity).toBe("error");
    expect(found.message).toContain("Did you mean Site1?");
    expect(found.fixes![0]!.applicability).toBe("manual");
    expect(fixed(text, found)).toContain("Use Site1 a");
  });

  it("offers the nearest macros above the line, in the order of the file", () => {
    const macros = ["SiteC", "SiteA", "Other", "sitea", "SiteB", "SiteD"];
    const text = conf(
      ...macros.flatMap((name) => [`<Macro ${name} $x>`, "</Macro>"]),
      "Use SiteX a",
      "<Macro SiteY $x>",
      "</Macro>",
    );
    expect(only(text, rule).message).toContain(
      "Did you mean SiteC, SiteA or SiteB?",
    );
  });

  it.each([
    ["short", (i: number): string => `A${i}`],
    ["long", (i: number): string => `Site${"x".repeat(60)}${i}`],
  ])(
    "stays fast with thousands of %s names that nothing defines",
    (_, name) => {
      const parts: string[] = [];
      const count = 10_000;
      for (let i = 0; i < count; i++) {
        parts.push(`<Macro ${name(i)} $x>`, "</Macro>", `Use ${name(i + 1)} b`);
      }
      const text = `${parts.join("\n")}\n`;
      const unknown = rules.filter(({ meta }) => meta.id === rule);
      const start = cpuMs();
      const { diagnostics } = lint(text, { ...WHOLE, ruleList: unknown });
      expect(cpuMs() - start).toBeLessThan(2000);
      // Every call is still reported, with or without a name to offer.
      expect(diagnostics).toHaveLength(count);
    },
  );
});

describe("the fix for a missing bracket", () => {
  const rule = "missing-closing-bracket";
  const fixesOf = (open: string, close: string): [string, string][] => {
    const text = conf(open, close);
    return (only(text, rule).fixes ?? []).map((fix) => [
      fixApplicability(fix),
      apply(text, fix).split("\n")[0]!,
    ]);
  };

  it.each([
    ["<VirtualHost *:80", "</VirtualHost>"],
    ["<VirtualHost 192.0.2.1:80 [2001:db8::1]:80", "</VirtualHost>"],
    ['<Directory "/srv/a b"', "</Directory>"],
    ["<Files ~ \\.php$", "</Files>"],
    ["<Macro Site $name $port", "</Macro>"],
    ["<IfModule !mod_ssl.c", "</IfModule>"],
  ])("is safe for %s", (open, close) => {
    expect(fixesOf(open, close)).toEqual([["safe", `${open}>`]]);
  });

  it.each([
    ["<VirtualHost *:80 # c", "</VirtualHost>", "<VirtualHost *:80> # c"],
    ["<Location /x # c", "</Location>", "<Location /x> # c"],
    ['<Files "a.php" # php', "</Files>", '<Files "a.php"> # php'],
  ])("goes before the comment in %s, and is manual", (open, close, after) => {
    expect(fixesOf(open, close)).toEqual([["manual", after]]);
  });

  it.each([
    ["<Directory /srv/x Require all granted", "</Directory>"],
    ["<VirtualHost *:80 ServerName a.example", "</VirtualHost>"],
    ["<IfModule ssl_module Listen 443", "</IfModule>"],
    ["<Location # all", "</Location>"],
  ])("is not offered for %s", (open, close) => {
    expect(fixesOf(open, close)).toEqual([]);
  });
});

describe("Header with always after the action", () => {
  const rule = "wrong-argument-count";

  it("says where the word belongs", () => {
    const text = conf("Header set always X-Frame-Options DENY");
    const found = only(text, rule);
    expect(underlined(text, found)).toBe("always");
    expect(found.message).toBe(
      'The server reads "always" as the name of the header here, and then finds a word too many. The server refuses to start. Write it before the action, as in "Header always set X-Frame-Options".',
    );
    expect(found.fixes![0]!.applicability).toBe("manual");
    expect(fixed(text, found)).toBe(
      conf("Header always set X-Frame-Options DENY"),
    );
  });

  it.each([
    ["Header add onsuccess X-A b", "Header onsuccess add X-A b"],
    ["Header unset always X-A", "Header always unset X-A"],
    ["Header edit always X-A a b", "Header always edit X-A a b"],
    ["Header append always X-A b env=C", "Header always append X-A b env=C"],
  ])("repairs %s", (wrong, right) => {
    expect(fixed(conf(wrong), only(conf(wrong), rule))).toBe(conf(right));
    expect(find(conf(right))).toEqual([]);
  });

  it("offers no fix where the word has no place at all", () => {
    for (const line of [
      "RequestHeader set always X-A b",
      "Header always set always X-A b",
    ]) {
      const found = only(conf(line), rule);
      expect(found.message).toContain("Remove ");
      expect(found.fixes ?? []).toEqual([]);
    }
  });
});

describe("a section name with brackets behind it", () => {
  it("is one finding, not two", () => {
    expect(rulesOf(conf("<Directory>> /srv>", "</Directory>"))).toEqual([
      "name-trailing-bracket",
    ]);
    // Another closing tag is a mistake of its own.
    expect(rulesOf(conf("<Directory>> /srv>", "</Location>"))).toContain(
      "mismatched-closing-tag",
    );
  });
});

const place = (line: string): string =>
  line.startsWith("AllowOverride")
    ? conf('<Directory "/srv">', line, "</Directory>")
    : conf(line);

describe("words from a fixed list, tried with httpd -t 2.4.67", () => {
  const rule = "invalid-keyword";

  it.each([
    ["IndexOptions FancyIndexin", "IndexOptions FancyIndexing"],
    ["IndexOptions +HTMLTabel -XHTML", "IndexOptions +HTMLTable -XHTML"],
    ["IndexOrderDefault Ascendin Name", "IndexOrderDefault Ascending Name"],
    ["IndexOrderDefault Descending Dat", "IndexOrderDefault Descending Date"],
    ["DirectoryIndexRedirect yes", "DirectoryIndexRedirect On"],
    ["SSLOptions +StdEnvVar", "SSLOptions +StdEnvVars"],
    [
      "AllowOverride Options=Indexes,MultiView",
      "AllowOverride Options=Indexes,MultiViews",
    ],
    ["AllowOverride Options=+Indexes", "AllowOverride Options=Indexes"],
  ])("reports and repairs %s", (wrong, right) => {
    const found = only(place(wrong), rule);
    expect(found.severity).toBe("error");
    expect(found.fixes![0]!.applicability).toBe("safe");
    expect(fixed(place(wrong), found)).toBe(place(right));
    expect(find(place(right), rule)).toEqual([]);
  });

  it.each([
    "IndexOptions Default",
    "IndexOptions + FancyIndexing",
    "IndexOptions FancyIndexing=2",
    "IndexOrderDefault Name Ascending",
    "DirectoryIndexRedirect maybe",
    "DirectoryIndexRedirect 200",
    "DirectoryIndexRedirect 3015",
    "SSLOptions All",
    "AllowOverride Options=Bogus",
  ])("reports %s", (line) => {
    expect(only(place(line), rule).fixes ?? []).toEqual([]);
  });

  it.each([
    "IndexOptions fancyindexing IconHeight=3 IconWidth NameWidth=* Charset=UTF-8 Type=text/html",
    "IndexOptions -NameWidth +DescriptionWidth=40",
    "IndexOptions None",
    "IndexOrderDefault descending size",
    "DirectoryIndexRedirect 399",
    "DirectoryIndexRedirect SeeOther",
    "SSLOptions +StdEnvVars -exportcertdata",
    "AllowOverride Options=indexes,INCLUDES,FollowSymLinks FileInfo",
    "AllowOverride Options=All",
    "AllowOverride Options= Nonfatal=Override",
  ])("leaves %s alone", (line) => {
    expect(find(place(line), rule)).toEqual([]);
  });
});

const dav = (word: string): string =>
  conf('<Directory "/srv/dav">', `    Dav ${word}`, "</Directory>");

describe("values in a form of their own, tried with httpd -t 2.4.67", () => {
  const rule = "invalid-keyword";

  it.each([
    ["RequestReadTimeout heade=20", "RequestReadTimeout header=20", "heade"],
    ["RequestReadTimeout body=5 HEADERS=20", null, "HEADERS"],
    [
      "SSLSessionCache shmbc:/run/x(512000)",
      "SSLSessionCache shmcb:/run/x(512000)",
      "shmbc",
    ],
    [
      "SSLSessionCache shm:/run/x(512000)",
      "SSLSessionCache shmcb:/run/x(512000)",
      "shm",
    ],
    ["SSLStaplingCache SHMCB:/run/x", "SSLStaplingCache shmcb:/run/x", "SHMCB"],
    ["AuthnCacheSOCache memcached", "AuthnCacheSOCache memcache", "memcached"],
    [
      "SSLPassPhraseDialog exe:/bin/x",
      "SSLPassPhraseDialog exec:/bin/x",
      "exe",
    ],
    ["SSLPassPhraseDialog buildin", "SSLPassPhraseDialog builtin", "buildin"],
    ["SSLRandomSeed start builtin", null, "start"],
    ["SSLRandomSeed starup builtin", "SSLRandomSeed startup builtin", "starup"],
    ["RewriteMap low int:lower", "RewriteMap low int:tolower", "lower"],
    ["RewriteMap up int:ToUpper", "RewriteMap up int:toupper", "ToUpper"],
    ["RewriteOptions inherits", "RewriteOptions Inherit", "inherits"],
  ])("reports %s", (wrong, right, part) => {
    const text = conf(wrong);
    const found = only(text, rule);
    expect(found.severity).toBe("error");
    expect(underlined(text, found)).toBe(part);
    if (right === null) return;
    expect(found.fixes![0]!.applicability).toBe("safe");
    expect(fixed(text, found)).toBe(conf(right));
    expect(find(conf(right), rule)).toEqual([]);
  });

  it.each([
    "RequestReadTimeout header",
    "RequestReadTimeout header=",
    "RequestReadTimeout header=20s",
    "RequestReadTimeout header=1.5",
    "RequestReadTimeout header=20-40",
    "RequestReadTimeout header=20,Rate=500",
    "RequestReadTimeout header=20, MinRate=500",
    "RequestReadTimeout header=20-40,MinRate=0",
    "RequestReadTimeout header=20-20,MinRate=5",
    "RequestReadTimeout header=40-20,MinRate=5",
    "RequestReadTimeout header=20-40-60,MinRate=5",
    "RequestReadTimeout header=20,MinRate=500,x",
    'RequestReadTimeout "header=20 body=30"',
    "SSLSessionCache shmcb:/run/x(512000",
    "SSLSessionCache shmcb:/run/x512000)",
    "SSLSessionCache shmcb:/run/x(8191)",
    "SSLSessionCache shmcb:/run/x(512K)",
    "SSLSessionCache shmcb:/run/x()",
    "SSLSessionCache /run/x(512000)",
    "SSLPassPhraseDialog /bin/x",
    "SSLPassPhraseDialog exec:",
    "SSLRandomSeed builtin startup",
    "SSLRandomSeed startup builtin 512",
    "AddIcon (TXT, /icons/text.gif) .txt",
    "AddIconByEncoding (CMP,/icons/c.gif x-compress",
    "RewriteOptions MaxRedirects",
  ])("reports %s, with no fix", (line) => {
    const found = only(conf(line), rule);
    expect(found.severity).toBe("error");
    expect(found.fixes ?? []).toEqual([]);
  });

  it.each([
    "RequestReadTimeout",
    "RequestReadTimeout HEADER=+20 BODY=0",
    "RequestReadTimeout handshake=0 header=20-40,MinRate=500 body=20,minrate=500",
    "RequestReadTimeout header=0-20,MinRate=5",
    "RequestReadTimeout header=20-0,MinRate=5",
    "RequestReadTimeout @STAGE@=20",
    "SSLSessionCache none",
    "SSLSessionCache None",
    "SSLSessionCache nonenotnull",
    "SSLSessionCache shmcb",
    "SSLSessionCache shmcb:",
    "SSLSessionCache shmcb:/run/x",
    "SSLSessionCache shmcb:/run/x(8192)",
    'SSLSessionCache "shmcb:/run/x (512000)"',
    "SSLSessionCache dbm:/run/x",
    "SSLSessionCache memcache:127.0.0.1:11211",
    "SSLSessionCache mycache:x",
    "SSLSessionCache shmcb:/run/x(@SIZE@)",
    "SSLPassPhraseDialog Builtin",
    "SSLPassPhraseDialog exec:/bin/x",
    'SSLPassPhraseDialog "|/bin/x y"',
    "SSLRandomSeed Startup builtin",
    "SSLRandomSeed connect file:/dev/urandom 512",
    "AddIcon (,/icons/text.gif) .txt",
    'AddIcon "(TXT, /icons/text.gif)" .txt',
    "AddIcon /icons/text.gif .txt",
    "RewriteOptions Inherit allownoslash MaxRedirects=5",
    'RewriteOptions "inherit allownoslash"',
    "RewriteMap up INT:toupper",
    "RewriteMap up int:unescape",
    "RewriteMap up txt:/srv/map.txt",
  ])("leaves %s alone", (line) => {
    expect(find(conf(line), rule)).toEqual([]);
  });

  it("offers On for a Dav line with yes, for a person to decide", () => {
    const found = only(dav("yes"), rule);
    expect(found.fixes![0]!.applicability).toBe("manual");
    expect(fixed(dav("yes"), found)).toBe(dav("On"));
    for (const word of ["On", "off", "filesystem", "svn"]) {
      expect(find(dav(word), rule)).toEqual([]);
    }
  });

  it("only warns about an internal map that a module may add", () => {
    const found = only(conf("RewriteMap enc int:urlencode"), rule);
    expect(found.severity).toBe("warning");
    expect(found.message).toContain("unless a module from outside");
  });

  it("leaves a comment after a right value to hash-not-a-comment", () => {
    const text = conf("RequestReadTimeout header=20 #seconds");
    const found = find(text);
    expect(found.map((d) => [d.rule, d.severity])).toEqual([
      ["hash-not-a-comment", "error"],
    ]);
  });
});

describe("the number of words on a line with a variable", () => {
  const rule = "wrong-argument-count";

  it.each([
    ["ErrorLog ${LOGS}/error.log combined", "combined"],
    ["CustomLog ${LOGS}/access.log", "CustomLog"],
    ['CustomLog "${LOGS}/access.log"', "CustomLog"],
    ["Listen ${LOGS} http extra", "extra"],
  ])("is an error in %s when a Define gives the value", (line, at) => {
    const text = conf("Define LOGS /var/log", line);
    const found = only(text, rule);
    expect(found.severity).toBe("error");
    expect(underlined(text, found)).toBe(at);
  });

  it.each([
    "ErrorLog ${APACHE_LOG_DIR}/error.log combined",
    "CustomLog ${APACHE_LOG_DIR}/access.log",
    "PidFile ${APACHE_PID_FILE} x",
  ])("is a warning in %s, whose value comes from outside", (line) => {
    expect(only(conf(line), rule).severity).toBe("warning");
  });

  it.each([
    // The value is split where it has a space, unless quotes hold it.
    ['Define V "/tmp/a combined"', "CustomLog ${V}"],
    ['Define V "text/html .x"', "AddType ${V}"],
    ['Define V "/tmp/a b"', 'ErrorLog "${V}"'],
    // An empty value leaves the reference as it is.
    ['Define V ""', "ServerAdmin ${V}"],
    ["Define V /tmp", "ErrorLog ${V}/x.log"],
    ["Define V 8080", "Listen 127.0.0.1:${V} http"],
    // Values nobody knows here.
    ["ServerSignature Off", "CustomLog ${LOG_ARGUMENTS}"],
    ["ServerSignature Off", "AddOutputFilterByType ${FILTER_AND_TYPES}"],
    ["ServerSignature Off", "AddType ${TYPE}x"],
    ["ServerSignature Off", "CustomLog ${APACHE_LOG_DIR}/access.log common"],
    ["ServerSignature Off", 'LoadModule x_module ${DIR}/mod_x.so "Signer"'],
  ])("is left alone in %s / %s", (define, line) => {
    expect(find(conf(define, line), rule)).toEqual([]);
  });

  it("counts the words a value brings", () => {
    const text = conf('Define V "/tmp/a combined"', "ErrorLog ${V}");
    const found = only(text, rule);
    expect(underlined(text, found)).toBe("${V}");
    expect(found.message).toContain("this line has 2");
  });

  it("leaves a comment after a right line to hash-not-a-comment", () => {
    const text = conf("Define V /tmp", "ErrorLog ${V}/x.log # main log");
    const [found, ...others] = find(text);
    expect(others).toEqual([]);
    expect([found!.rule, found!.severity]).toEqual([
      "hash-not-a-comment",
      "error",
    ]);
    expect(fixed(text, found!)).toBe(
      conf("Define V /tmp", "# main log", "ErrorLog ${V}/x.log"),
    );
  });
});

describe("rewrite lines and UserDir with too few words", () => {
  const rule = "wrong-argument-count";

  it.each([
    "RewriteRule",
    "RewriteRule ^/a",
    String.raw`RewriteRule ^/a\ b`,
    "RewriteCond",
    "RewriteCond %{HTTPS}",
    "UserDir",
    'UserDir ""',
  ])("reports %s", (line) => {
    expect(only(conf(line), rule).severity).toBe("error");
  });

  it.each([
    "RewriteRule ^/a -",
    // After a closing quote mod_rewrite takes the target as empty.
    'RewriteRule "^/a"',
    'RewriteRule ^/a ""',
    'RewriteCond "%{HTTPS}"',
    "UserDir disabled",
    "UserDir public_html",
  ])("leaves %s alone", (line) => {
    expect(find(conf(line), rule)).toEqual([]);
  });
});

/** The message for a line that stands in <Directory> and must not. */
const misplaced = (line: string): string =>
  only(
    conf('<Directory "/srv/www">', line, "</Directory>"),
    "directive-not-allowed-here",
  ).message;

describe("where a directive belongs", () => {
  it.each([
    "Listen 80",
    "User www",
    "MaxRequestWorkers 10",
    "MaxConnectionsPerChild 5",
    "<VirtualHost *:80>\n</VirtualHost>",
  ])("does not send %s to <VirtualHost>, which refuses it", (line) => {
    const message = misplaced(line);
    expect(message).toMatch(
      / It belongs at the top level of the server config\.$/,
    );
  });

  it("sends ServerAlias to <VirtualHost> only", () => {
    expect(misplaced("ServerAlias a.example.com")).toMatch(
      / It belongs directly in a <VirtualHost>\.$/,
    );
  });
});

describe("a macro that is never closed inside a conditional section", () => {
  it.each(["IfModule mod_macro.c", "IfModule mod_nosuch.c", "IfDefine X"])(
    "is one error inside <%s>",
    (tag) => {
      const name = tag.split(" ")[0]!;
      const text = conf(
        `<${tag}>`,
        "    <Macro Site $name>",
        "        ServerAdmin $name",
        `</${name}>`,
      );
      const [found, ...others] = find(text);
      expect(others).toEqual([]);
      expect([found!.rule, found!.severity]).toEqual([
        "unclosed-section",
        "error",
      ]);
      expect(underlined(text, found!)).toBe("<Macro Site $name>");
    },
  );

  it("does not hide a closed macro in a section that stays open", () => {
    const text = conf(
      "<IfDefine X>",
      "    <Macro Site $name>",
      "        ServerAdmin $name",
      "    </Macro>",
    );
    expect(find(text).map((d) => d.rule)).toEqual(["conditional-section-end"]);
  });
});

describe("a quote after a backslash at the end of a line", () => {
  it("says what the backslash does to a Windows path, and takes it out", () => {
    const text = conf(String.raw`DocumentRoot "D:\www\shop\"`);
    const found = only(text, "unclosed-quote");
    expect(found.message).toBe(
      'The backslash before the last quote makes that quote part of the path, so the server takes a path that ends in ". Remove that backslash, or write the path with "/".',
    );
    expect(fixed(text, found)).toBe(
      conf(String.raw`DocumentRoot "D:\www\shop"`),
    );
  });

  it("reads a section tag the same way", () => {
    const text = conf(String.raw`<Directory "D:\www\shop\">`, "</Directory>");
    const found = only(text, "unclosed-quote");
    expect(fixed(text, found)).toBe(
      conf(String.raw`<Directory "D:\www\shop">`, "</Directory>"),
    );
  });

  it("asks for the closing quote when the last quote is one of a pair", () => {
    const found = only(
      conf(String.raw`SetEnv GREETING "say \"hi\"`),
      "unclosed-quote",
    );
    expect(found.message).toContain("Add the closing quote.");
    expect(found.fixes ?? []).toEqual([]);
  });

  // With more words on the line, one more quote at its end would keep all
  // of it as one argument.
  it.each([
    [
      String.raw`CustomLog "D:\logs\" combined`,
      String.raw`CustomLog "D:\logs" combined`,
      "path",
    ],
    [
      String.raw`ScriptAlias /cgi "D:\cgi\" # x`,
      String.raw`ScriptAlias /cgi "D:\cgi" # x`,
      "path",
    ],
    [
      String.raw`Header set X-A "abc\" env=x`,
      `Header set X-A "abc" env=x`,
      "value",
    ],
  ])("names the backslash when words follow: %s", (line, repaired, what) => {
    const text = conf(line);
    const found = only(text, "unclosed-quote");
    expect(found.message).toContain(
      `makes that quote part of the ${what}, so the server takes the rest of the line as one argument. Remove that backslash`,
    );
    expect(fixApplicability(found.fixes![0]!)).toBe("manual");
    expect(fixed(text, found)).toBe(conf(repaired));
  });

  it.each([
    String.raw`Header set X-A "say \" x`,
    String.raw`Header set X-A "say\"x y`,
    String.raw`Header set X-A "a\" b\" c`,
  ])("asks for the closing quote in %s", (line) => {
    expect(only(conf(line), "unclosed-quote").message).toContain(
      "Add the closing quote.",
    );
  });
});

/** The finding about a virtual host with TLS and no certificate. */
const findingIn = (text: string): Diagnostic | undefined =>
  lint(text, WHOLE).diagnostics.find(
    (d) => d.rule === "ssl-engine-without-certificate",
  );

describe("a line in a section the server may skip", () => {
  const IF_READ = "The server refuses to start if it reads this section.";

  // httpd -t accepts all of these, because it skips the section.
  it.each([
    ["Listen abc", "invalid-value"],
    ["Alias /a", "directive-not-allowed-here"],
    ["KeepAlive maybe", "invalid-keyword"],
    ["Options Nothing", "invalid-options"],
    ["ServerTokens Prod x", "wrong-argument-count"],
  ])("says what happens when the server reads %s", (line, rule) => {
    const skipped = lint(conf("<IfDefine NOPE>", line, "</IfDefine>"), WHOLE);
    const messages = skipped.diagnostics
      .filter((d) => d.rule === rule)
      .map((d) => d.message);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(IF_READ);
    const read = lint(conf(line), WHOLE).diagnostics.find(
      (d) => d.rule === rule,
    );
    expect(read?.message).toContain("The server refuses to start.");
  });

  it("lowers a virtual host with TLS and no certificate to a warning", () => {
    const host = ["<VirtualHost *:80>", "SSLEngine on", "</VirtualHost>"];
    const skipped = findingIn(conf("<IfDefine NOPE>", ...host, "</IfDefine>"));
    expect(skipped?.severity).toBe("warning");
    expect(skipped?.message).toContain(
      "refuses to start if it reads this section (AH02572)",
    );
    const read = findingIn(conf(...host));
    expect(read?.severity).toBe("error");
    expect(read?.message).toContain("refuses to start (AH02572)");
  });

  it("says it in the middle of a sentence and in a .htaccess file too", () => {
    const text = conf("<IfDefine NOPE>", "Directory /srv", "</IfDefine>");
    expect(only(text, "section-directive-mixup").message).toContain(
      "and refuses to start if it reads this section. Write",
    );
    expect(
      only(
        conf(
          "<IfDefine NOPE>",
          "FileETag Nothing x",
          "</IfDefine>",
          "<IfDefine NOPE>",
          "KeepAlive On",
          "</IfDefine>",
        ),
        "directive-not-allowed-here",
        { fileKind: "htaccess" },
      ).message,
    ).toContain("with an error 500 if the server reads this section.");
  });
});

describe("a word that is filled in later", () => {
  it.each([
    "KeepAlive @K@",
    "KeepAlive __K__",
    "KeepAlive %K%",
    "ServerTokens @T@",
    "ServerSignature @S@",
    "LogLevel @L@",
    "LogLevel warn ssl:@LEVEL@",
    "Options @O@",
    "Options -Indexes +__EXTRA__",
    "<Directory /srv>\nAllowOverride @A@\n</Directory>",
    "<Directory /srv>\nAllowOverride Options=@A@\n</Directory>",
  ])("is no wrong word in %s", (text) => {
    const { diagnostics, failures } = lint(conf(text), WHOLE);
    expect(failures).toEqual([]);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });

  it.each(["KeepAlive K", "KeepAlive @K", "KeepAlive _K_", "KeepAlive 5%"])(
    "does not cover %s",
    (line) => {
      expect(find(conf(line), "invalid-keyword")).toHaveLength(1);
    },
  );
});
