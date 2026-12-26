/**
 * What the fixture files cannot show for the rules of `paths.ts`: the exact
 * place of a finding, its words, what each fix does to the text, and when a
 * rule must keep quiet.
 */
import { describe, expect, it } from "vitest";
import { build, conf } from "../analysis/test-support.ts";
import type { Position } from "../ast.ts";
import type { Diagnostic } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";
import { coveringPaths, patternNeedsSlash, rules } from "./paths.ts";
import { cpuMs } from "../testing/cpu-time.ts";

/** The findings of one rule on a text that stands for a whole configuration. */
function run(
  id: string,
  text: string,
  options: LintOptions = {},
): Diagnostic[] {
  const result = lint(text, {
    wholeConfig: true,
    assumeModulesLoaded: true,
    ...options,
  });
  expect(result.failures).toEqual([]);
  return result.diagnostics.filter((diagnostic) => diagnostic.rule === id);
}

/** The only finding of a rule; fails when there is none or more than one. */
function only(id: string, text: string, options: LintOptions = {}): Diagnostic {
  const found = run(id, text, options);
  expect(found).toHaveLength(1);
  return found[0]!;
}

/** The text a finding underlines. */
const underlined = (text: string, diagnostic: Diagnostic): string =>
  text.slice(diagnostic.range.start.offset, diagnostic.range.end.offset);

function positionAt(text: string, offset: number): Position {
  const before = text.slice(0, offset);
  const line = before.split("\n").length - 1;
  return { line, character: offset - (before.lastIndexOf("\n") + 1), offset };
}

/**
 * The text after the nth fix of a finding. Every edit must name its place
 * by line and character as well as by offset, since editors use the former.
 */
function applyFix(text: string, diagnostic: Diagnostic, nth = 0): string {
  const fix = diagnostic.fixes?.[nth];
  if (!fix) throw new Error("the finding has no such fix");
  const edits = fix.edits.toSorted(
    (a, b) => b.range.start.offset - a.range.start.offset,
  );
  let result = text;
  for (const edit of edits) {
    expect(edit.range.start).toEqual(positionAt(text, edit.range.start.offset));
    expect(edit.range.end).toEqual(positionAt(text, edit.range.end.offset));
    result =
      result.slice(0, edit.range.start.offset) +
      edit.newText +
      result.slice(edit.range.end.offset);
  }
  return result;
}

const fixTitles = (diagnostic: Diagnostic): string[] =>
  (diagnostic.fixes ?? []).map((fix) => fix.title);

/** One snippet per rule that the rule reports. */
const FLAGGED: Record<string, string> = {
  "section-path-not-absolute": conf('<Directory "htdocs/app">', "</Directory>"),
  "files-section-with-slash": conf('<Files "private/secret.txt">', "</Files>"),
  "redirect-trailing-slash-mismatch": conf(
    "Redirect /docs/ https://docs.example.com/v2",
  ),
  "alias-trailing-slash-mismatch": conf('Alias "/static/" "/srv/www/static"'),
  "proxypass-trailing-slash-mismatch": conf(
    'ProxyPass "/api/" "http://127.0.0.1:8080/api"',
  ),
  "proxypass-shadowed": conf(
    'ProxyPass "/" "http://127.0.0.1:8080/"',
    'ProxyPass "/api/" "http://127.0.0.1:9090/"',
  ),
};

describe("the rules of this group", () => {
  it("are the six of the spec, each a warning with a page of the manual", () => {
    expect(rules.map((rule) => rule.meta.id).toSorted()).toEqual(
      Object.keys(FLAGGED).toSorted(),
    );
    for (const rule of rules) {
      expect(rule.meta.severity).toBe("warning");
      expect(rule.meta.url).toMatch(
        /^https:\/\/httpd\.apache\.org\/docs\/2\.4\//,
      );
      expect(rule.meta.description).toMatch(/\.$/);
    }
  });

  describe.each(Object.entries(FLAGGED))("%s", (id, text) => {
    it("reports its example as a warning", () => {
      expect(only(id, text).severity).toBe("warning");
    });

    it("is switched off and given another severity by options.rules", () => {
      expect(run(id, text, { rules: { [id]: "off" } })).toEqual([]);
      expect(only(id, text, { rules: { [id]: "error" } }).severity).toBe(
        "error",
      );
    });

    it("reports the same in a fragment: nothing it reads lies in another file", () => {
      expect(only(id, text, { wholeConfig: false }).severity).toBe("warning");
      expect(run(id, text, { wholeConfig: undefined })).toHaveLength(1);
    });

    it("leaves the body of a <Macro> alone", () => {
      const inMacro = conf("<Macro Site $name>", text.trimEnd(), "</Macro>");
      expect(run(id, inMacro)).toEqual([]);
    });

    it("leaves a section alone that the server skips", () => {
      const skipped = conf(
        "Define LIVE",
        "<IfDefine !LIVE>",
        text.trimEnd(),
        "</IfDefine>",
      );
      expect(run(id, skipped)).toEqual([]);
    });

    it("is silenced by a comment on the line above the finding", () => {
      const lines = text.trimEnd().split("\n");
      const at = only(id, text).range.start.line;
      lines.splice(at, 0, `# httpd-lint: disable-next-line ${id}`);
      expect(run(id, conf(...lines))).toEqual([]);
    });
  });
});

describe("section-path-not-absolute", () => {
  const id = "section-path-not-absolute";

  it("underlines the path of a <Directory> and says what to write", () => {
    const text = conf('<Directory "htdocs/app">', "</Directory>");
    const found = only(id, text);
    expect(underlined(text, found)).toBe('"htdocs/app"');
    expect(found.message).toBe(
      '"htdocs/app" is not a full path, so the server joins it to the directory it runs in, which is "/" when it runs as a service, and never to ServerRoot or DocumentRoot. Write the whole path, starting with "/".',
    );
    expect(found.fixes).toBeUndefined();
  });

  it("is an error for a <Location> whose access rules then protect nothing", () => {
    const text = conf(
      '<Location "admin">',
      "    Require ip 10.0.0.0/8",
      "</Location>",
    );
    const found = only(id, text);
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      '"admin" does not start with "/", so this section never applies to a request and its access rules protect nothing. Write "/admin".',
    );
    // The fix makes the rules apply, so a person chooses it.
    expect(found.fixes![0]!.applicability).toBe("manual");
    const open = conf(
      '<Location "status">',
      "    SetHandler server-status",
      "</Location>",
    );
    expect(only(id, open).severity).toBe("warning");
    // A <Directory> path that is not absolute may match by chance, so it stays a warning.
    const directory = conf(
      '<Directory "htdocs/app">',
      "    Require all denied",
      "</Directory>",
    );
    expect(only(id, directory).severity).toBe("warning");
  });

  it("adds the missing / to a quoted <Location> path", () => {
    const text = conf('<Location "server-status">', "</Location>");
    const found = only(id, text);
    expect(underlined(text, found)).toBe('"server-status"');
    expect(found.message).toBe(
      '"server-status" does not start with "/", so this section never applies to a request. Write "/server-status".',
    );
    expect(fixTitles(found)).toEqual(['Replace with "/server-status"']);
    expect(applyFix(text, found)).toBe(
      conf('<Location "/server-status">', "</Location>"),
    );
  });

  it("adds the missing / to an unquoted <Location> path", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "  <Location status>",
      "  </Location>",
      "</VirtualHost>",
    );
    const found = only(id, text);
    expect(underlined(text, found)).toBe("status");
    expect(applyFix(text, found)).toBe(
      conf(
        "<VirtualHost *:80>",
        "  <Location /status>",
        "  </Location>",
        "</VirtualHost>",
      ),
    );
  });

  it("judges the value of a ${...} reference, not its name", () => {
    const relative = conf(
      "Define APP htdocs/app",
      "<Directory ${APP}>",
      "</Directory>",
    );
    expect(underlined(relative, only(id, relative))).toBe("${APP}");
    const absolute = conf(
      "Define ROOT /srv/www",
      '<Directory "${ROOT}/app">',
      "</Directory>",
      '<Location "${ROOT}">',
      "</Location>",
    );
    expect(run(id, absolute)).toEqual([]);
  });

  it.each([
    ["a reference without a value", '<Directory "${DOCROOT}/app">'],
    ["a reference set after the section", '<Directory "${LATER}">'],
    ["a Windows path", '<Directory "C:/Apache24/htdocs">'],
    ["a Windows share", '<Directory "\\\\server\\share">'],
    ["a path that starts with a wildcard", "<Directory */public_html>"],
    ["a quoted ~", '<Directory "~" "public_html">'],
    ["the old way to write <Proxy>", "<Directory proxy:*>"],
    ["an empty path", '<Directory "">'],
    ["a full path", "<Directory />"],
  ])("leaves %s alone", (_why, tag) => {
    const text = conf(tag, "</Directory>", "Define LATER htdocs");
    expect(run(id, text)).toEqual([]);
  });

  it.each([
    ["a full URL", '<Location "http://www.example.com/">'],
    ["a proxy: URL", "<Location proxy:http://www.example.com/>"],
    ["the regex form", '<Location ~ "status$">'],
    ["a wildcard at the start", '<Location "*/status">'],
    ["a reference without a value", "<Location ${STATUS_PATH}>"],
  ])("leaves a <Location> with %s alone", (_why, tag) => {
    expect(run(id, conf(tag, "</Location>"))).toEqual([]);
  });

  it("leaves a path with a template tag alone", () => {
    const text = conf(
      "{{#sites}}",
      '<Directory "{{root}}/public">',
      "</Directory>",
      '<Location "{{statusPath}}">',
      "</Location>",
      "{{/sites}}",
    );
    expect(run(id, text, { templates: true })).toEqual([]);
  });

  it.each([
    ["no block tag, so the file is not read as a template", undefined],
    ["templates switched off", false],
  ] as const)(
    "leaves a path with a template tag alone with %s",
    (_why, templates) => {
      const text = conf(
        '<Directory "{{docroot}}/public">',
        "</Directory>",
        "<Directory {{ docroot }}>",
        "</Directory>",
        '<Location "{{statusPath}}">',
        "</Location>",
        "<Location status/{{name}}>",
        "</Location>",
      );
      expect(run(id, text, { templates })).toEqual([]);
    },
  );

  it.each([
    ["@exp_htdocsdir@"],
    ["@@ServerRoot@@/htdocs"],
    ["$DOCROOT/app"],
    ["%DOCROOT%/app"],
    ["{DOCROOT}/app"],
  ])("leaves the placeholder %s of a build or deploy tool alone", (path) => {
    const text = conf(
      `<Directory "${path}">`,
      "</Directory>",
      `<Location "${path}">`,
      "</Location>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("shows the value next to a ${...} reference", () => {
    const directory = conf(
      "Define APP_DIR htdocs/app",
      '<Directory "${APP_DIR}">',
      "</Directory>",
    );
    expect(only(id, directory).message).toBe(
      '"${APP_DIR}" (here "htdocs/app") is not a full path, so the server joins it to the directory it runs in, which is "/" when it runs as a service, and never to ServerRoot or DocumentRoot. Write the whole path, starting with "/".',
    );
    const location = conf(
      "Define STATUS server-status",
      "<Location ${STATUS}>",
      "</Location>",
    );
    const found = only(id, location);
    expect(found.message).toBe(
      '"${STATUS}" (here "server-status") does not start with "/", so this section never applies to a request. Write "/${STATUS}".',
    );
    expect(applyFix(location, found)).toBe(
      conf(
        "Define STATUS server-status",
        "<Location /${STATUS}>",
        "</Location>",
      ),
    );
  });

  it("says nothing about a tag with more words than the server accepts", () => {
    // "Multiple <Directory> arguments not (yet) supported": the server does not start.
    const text = conf(
      "<Directory htdocs extra>",
      "</Directory>",
      "<Location status extra>",
      "</Location>",
      'Define DOCS "my docs"',
      "<Directory ${DOCS}>",
      "</Directory>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("says nothing in a .htaccess file, where the server refuses both sections", () => {
    const text = conf('<Directory "htdocs/app">', "</Directory>");
    expect(run(id, text, { fileKind: "htaccess" })).toEqual([]);
  });

  it("leaves <DirectoryMatch>, <LocationMatch>, <Files> and <Proxy> alone", () => {
    const text = conf(
      '<DirectoryMatch "htdocs/(app|api)">',
      "</DirectoryMatch>",
      '<LocationMatch "status$">',
      "</LocationMatch>",
      '<Files "index.html">',
      "</Files>",
      '<Proxy "balancer://app">',
      "</Proxy>",
    );
    expect(run(id, text)).toEqual([]);
  });
});

describe("files-section-with-slash", () => {
  const id = "files-section-with-slash";

  it("underlines the argument of <Files> and names what never matches", () => {
    const text = conf(
      '<Directory "/srv/www/site">',
      '    <Files "private/secret.txt">',
      "    </Files>",
      "</Directory>",
    );
    const found = only(id, text);
    expect(underlined(text, found)).toBe('"private/secret.txt"');
    expect(found.message).toBe(
      '<Files> sees only the file name, not the directories before it, so "private/secret.txt" never matches. Put the section inside a <Directory> and keep only the file name, or use <Location>.',
    );
    expect(found.fixes).toBeUndefined();
  });

  // A deny rule in a section that never matches leaves the file open. That
  // is the harm limit-method-spelling is an error for, so it is one here too.
  it("is an error when the section holds a rule that refuses requests", () => {
    for (const rule of [
      "Require all denied",
      "Require valid-user",
      "Require not ip 192.0.2.1",
      "Deny from all",
      "SSLRequireSSL",
      "<RequireAll>\n        Require ip 10.0.0.0/8\n    </RequireAll>",
      "<IfModule mod_authz_core.c>\n        Require all denied\n    </IfModule>",
    ]) {
      const text = conf(
        '<Files "/srv/www/site/config.php">',
        `    ${rule}`,
        "</Files>",
      );
      const found = only(id, text);
      expect(found.severity).toBe("error");
      expect(found.message).toBe(
        '<Files> sees only the file name, not the directories before it, so "/srv/www/site/config.php" never matches and the access rules in this section protect nothing. Put the section inside a <Directory> and keep only the file name, or use <Location>.',
      );
    }
    const pattern = conf(
      '<FilesMatch "^/admin/.*\\.php$">',
      "    Require all denied",
      "</FilesMatch>",
    );
    expect(only(id, pattern).severity).toBe("error");
    expect(only(id, pattern).message).toBe(
      '<FilesMatch> sees only the file name, not the directories before it, so a pattern that needs a "/" never matches and the access rules in this section protect nothing. Put the section inside a <Directory> and match the file name only, or use <LocationMatch>.',
    );
  });

  it("stays a warning when the section refuses nobody", () => {
    for (const rule of [
      'Header set Cache-Control "no-store"',
      "Require all granted",
      "Allow from all",
      "SetHandler application/x-httpd-php",
    ]) {
      const text = conf(
        '<Files "private/secret.txt">',
        `    ${rule}`,
        "</Files>",
      );
      const found = only(id, text);
      expect(found.severity).toBe("warning");
      expect(found.message).not.toContain("protect nothing");
    }
  });

  it("lets the user's own level for the rule win over the error", () => {
    const text = conf(
      '<Files "a/b.php">',
      "    Require all denied",
      "</Files>",
    );
    const found = only(id, text, { rules: { [id]: "information" } });
    expect(found.severity).toBe("information");
  });

  // "[:" used to start a search for ":]" to the end of the pattern, each
  // time: 60 KB of "[:" took 4 s, 240 KB took 65 s.
  it("reads a long pattern of unclosed [: in one pass", () => {
    for (const pattern of [
      "[:".repeat(120_000),
      "[[:a]".repeat(60_000),
      `${"[[:alpha:]]".repeat(30_000)}/x`,
    ]) {
      const text = `<FilesMatch "${pattern}">\n</FilesMatch>\n`;
      const started = cpuMs();
      const found = run(id, text);
      expect(cpuMs() - started).toBeLessThan(1500);
      expect(found).toHaveLength(pattern.endsWith("/x") ? 1 : 0);
    }
  });

  it("has its own words for a pattern", () => {
    const text = conf('<FilesMatch "^/admin/.*\\.php$">', "</FilesMatch>");
    const found = only(id, text);
    expect(underlined(text, found)).toBe('"^/admin/.*\\.php$"');
    expect(found.message).toBe(
      '<FilesMatch> sees only the file name, not the directories before it, so a pattern that needs a "/" never matches. Put the section inside a <Directory> and match the file name only, or use <LocationMatch>.',
    );
  });

  it("writes the section name as the user did", () => {
    const text = conf('<files "a/b">', "</files>");
    expect(only(id, text).message).toMatch(/^<files> sees only/);
  });

  it("reads the pattern of <Files ~> as a pattern", () => {
    const flagged = conf('<Files ~ "^conf/.*\\.ini$">', "</Files>");
    expect(underlined(flagged, only(id, flagged))).toBe('"^conf/.*\\.ini$"');
    expect(run(id, conf('<Files ~ "^[^/]+\\.ini$">', "</Files>"))).toEqual([]);
  });

  it("advises <LocationMatch> for the pattern of <Files ~> as well", () => {
    const text = conf('<Files ~ "^conf/.*\\.ini$">', "</Files>");
    expect(only(id, text).message).toBe(
      '<Files> sees only the file name, not the directories before it, so a pattern that needs a "/" never matches. Put the section inside a <Directory> and match the file name only, or use <LocationMatch>.',
    );
  });

  it("reports in a .htaccess file too, without advising sections it cannot hold", () => {
    const text = conf('<Files "includes/config.php">', "</Files>");
    expect(only(id, text, { fileKind: "htaccess" }).message).toBe(
      '<Files> sees only the file name, not the directories before it, so "includes/config.php" never matches. Keep only the file name, and put the section in the .htaccess file of that directory.',
    );
    const pattern = conf('<FilesMatch "^includes/.*\\.php$">', "</FilesMatch>");
    expect(only(id, pattern, { fileKind: "htaccess" }).message).toBe(
      '<FilesMatch> sees only the file name, not the directories before it, so a pattern that needs a "/" never matches. Match the file name only, and put the section in the .htaccess file of that directory.',
    );
  });

  it("shows the value next to a ${...} reference", () => {
    const text = conf(
      "Define SECRET conf/secret.ini",
      '<Files "${SECRET}">',
      "</Files>",
    );
    expect(only(id, text).message).toContain(
      'so "${SECRET}" (here "conf/secret.ini") never matches.',
    );
  });

  it.each([
    ["no block tag, so the file is not read as a template", undefined],
    ["templates switched off", false],
  ] as const)(
    "leaves an argument with a template tag alone with %s",
    (_why, templates) => {
      const text = conf(
        '<Files "{{dir}}/{{name}}">',
        "</Files>",
        '<FilesMatch "^{{dir}}/.*$">',
        "</FilesMatch>",
      );
      expect(run(id, text, { templates })).toEqual([]);
    },
  );

  it("says nothing about a tag with more words than the server accepts", () => {
    const text = conf(
      "<Files a/b extra>",
      "</Files>",
      '<FilesMatch "^a/b" extra>',
      "</FilesMatch>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("judges the value of a ${...} reference", () => {
    const text = conf(
      "Define DIR conf",
      '<Files "${DIR}/app.ini">',
      "</Files>",
    );
    expect(run(id, text)).toHaveLength(1);
    const unknown = conf('<Files "${NAME}">', "</Files>");
    expect(run(id, unknown)).toEqual([]);
  });

  it("leaves an argument with a template tag alone", () => {
    const text = conf(
      "{{#each files}}",
      '<Files "{{dir}}/{{name}}">',
      "</Files>",
      "{{/each}}",
    );
    expect(run(id, text, { templates: true })).toEqual([]);
  });

  it.each([
    ["^/admin/", true],
    ["fi/index\\.html$", true],
    ["^lib\\/x", true],
    ["^(admin|private)/.*", true],
    ["a/+b", true],
    ["\\.(gif|jpe?g)$", false],
    ["^[^/]+\\.php$", false],
    ["^[]/]x", false],
    ["^[[:alpha:]/]+$", false],
    ["(^|/)\\.ht", false],
    ["^/?index\\.php$", false],
    ["^/*index", false],
    ["^/{0,1}index", false],
    ["index|admin/login", false],
    ["^(sub/)?x\\.txt$", false],
    ["\\\\/x", true],
    ["", false],
    // A group that must match needs its slash as much as the text around it.
    ["^(/admin/.*\\.php)$", true],
    ["^(?:inc|lib)/", true],
    ["(a/|b/)c", true],
    ["((x/))", true],
    ["^/a/|^/b/", true],
    ["(?=.*/)x", true],
    ["(?<name>/x)", true],
    ["(/x)+", true],
    ["(/x){2}", true],
    // One way through without a slash is enough to match a file name.
    ["^/a/|^b$", false],
    ["(a/|b)c", false],
    ["(/x)?y", false],
    ["(/x)*y", false],
    ["(/x){0,2}y", false],
    ["(/x){,2}y", false],
    ["x(/.*)?$", false],
    ["\\.php(/|$)", false],
    ["^(?!.*/).*\\.php$", false],
    ["(?<!/)x", false],
    ["a/|", false],
    ["/{,3}x", false],
    // A comment, text taken as it is, a condition and the x option are not followed.
    ["x(?#a/b)y", false],
    ["(?#a/b)/", true],
    ["\\Qa/b\\E", false],
    ["(?(1)/a|b)", false],
    ["(?x) a/b # c", false],
    // The server refuses these patterns.
    ["(/x", false],
    ["/x)", false],
    ["(?#/", false],
  ])("patternNeedsSlash(%j) is %s", (pattern, expected) => {
    expect(patternNeedsSlash(pattern)).toBe(expected);
  });
});

describe("redirect-trailing-slash-mismatch", () => {
  const id = "redirect-trailing-slash-mismatch";

  it("underlines the target and shows where a request ends up", () => {
    const text = conf("Redirect permanent / https://www.example.com");
    const found = only(id, text);
    expect(underlined(text, found)).toBe("https://www.example.com");
    expect(found.message).toBe(
      'The rest of the request path is added to the target as it is, so "/foo" is redirected to "https://www.example.comfoo". End the target with "/" as well.',
    );
  });

  it("adds the / to the target, inside the quotes when there are any", () => {
    const bare = conf("Redirect /docs/ https://docs.example.com/v2");
    expect(fixTitles(only(id, bare))).toEqual([
      'Add "/" to the end of the target',
    ]);
    expect(applyFix(bare, only(id, bare))).toBe(
      conf("Redirect /docs/ https://docs.example.com/v2/"),
    );
    const quoted = conf('  RedirectTemp "/docs/" "https://docs.example.com"');
    expect(applyFix(quoted, only(id, quoted))).toBe(
      conf('  RedirectTemp "/docs/" "https://docs.example.com/"'),
    );
  });

  it("removes the / from the target when the URL path has none", () => {
    const text = conf('Redirect 301 "/shop" "https://shop.example.com/"');
    const found = only(id, text);
    expect(found.message).toBe(
      'The rest of the request path is added to the target as it is, so "/shop/foo" is redirected to "https://shop.example.com//foo", with two slashes. Remove the "/" at the end of the target.',
    );
    expect(fixTitles(found)).toEqual([
      'Remove the "/" at the end of the target',
    ]);
    expect(applyFix(text, found)).toBe(
      conf('Redirect 301 "/shop" "https://shop.example.com"'),
    );
  });

  it("offers no fix that would put a / after a file name", () => {
    const text = conf("Redirect /docs/ https://docs.example.com/index.html");
    const found = only(id, text);
    expect(found.message).toBe(
      'The rest of the request path is added to the target as it is, so "/docs/foo" is redirected to "https://docs.example.com/index.htmlfoo". End the target with "/" if it is a directory, or use RedirectMatch to send every path below "/docs/" to this one page.',
    );
    expect(found.fixes).toBeUndefined();
  });

  it("does not call a target a page when its last part may be a folder with a dot", () => {
    const text = conf("Redirect /docs/ https://docs.example.com/v2.0");
    const found = only(id, text);
    expect(found.message).toContain(
      'End the target with "/" if it is a directory',
    );
    expect(found.fixes).toBeUndefined();
  });

  it("offers no fix when the / comes from a ${...} reference", () => {
    const text = conf(
      "Define SHOP https://shop.example.com/",
      "Redirect /shop ${SHOP}",
    );
    const found = only(id, text);
    expect(found.message).toContain('"https://shop.example.com//foo"');
    expect(found.fixes).toBeUndefined();
  });

  it("adds the / after a ${...} reference whose value has none", () => {
    const text = conf(
      "Define DOCS https://docs.example.com/v2",
      'Redirect /docs/ "${DOCS}"',
    );
    expect(applyFix(text, only(id, text))).toBe(
      conf(
        "Define DOCS https://docs.example.com/v2",
        'Redirect /docs/ "${DOCS}/"',
      ),
    );
  });

  it("does not take a folder whose name starts with a dot for a page", () => {
    const text = conf("Redirect /.well-known https://www.example.com/known/");
    expect(only(id, text).message).toContain(
      '"/.well-known/foo" is redirected to "https://www.example.com/known//foo"',
    );
    const page = conf(
      "Redirect /.well-known/security.txt https://www.example.com/",
    );
    expect(run(id, page)).toEqual([]);
  });

  it("says nothing about three words of which the first is no status", () => {
    // "Redirect: invalid first argument (of three)": the server does not start.
    const text = conf("Redirect /a /b/ /c");
    expect(run(id, text)).toEqual([]);
  });

  it("reports inside sections and in a .htaccess file", () => {
    const section = conf(
      '<Location "/docs/">',
      "  Redirect /docs/ /manual",
      "</Location>",
    );
    expect(run(id, section)).toHaveLength(1);
    const htaccess = conf("Redirect /old/ /new");
    expect(run(id, htaccess, { fileKind: "htaccess" })).toHaveLength(1);
  });

  it.each([
    ["both end with /", "Redirect /docs/ https://docs.example.com/v2/"],
    ["neither ends with /", "Redirect /docs https://docs.example.com/v2"],
    ["one page to a folder", "Redirect /index.html https://www.example.com/"],
    ["one page to another", "Redirect /a.html https://www.example.com/b.html"],
    ["a target that is only /", "Redirect /old /"],
    ["a status alone", "Redirect gone /old/"],
    ["a status and a path", "Redirect 404 /old/"],
    [
      "a query string in the target",
      'Redirect /find/ "https://www.example.com/s?q="',
    ],
    [
      "a fragment in the target",
      'Redirect "/docs/" "https://www.example.com/manual#top"',
    ],
    ["an expression in the target", 'Redirect /a/ "https://%{HTTP_HOST}/b"'],
    ["a reference without a value", "Redirect /docs/ ${DOCS_URL}"],
    [
      "a URL path that does not start with /",
      "Redirect docs/ https://docs.example.com",
    ],
    [
      "RedirectMatch",
      'RedirectMatch "^/docs/(.*)" "https://docs.example.com/$1"',
    ],
    [
      "too many arguments",
      "Redirect permanent /docs/ https://docs.example.com extra",
    ],
  ])("leaves %s alone", (_why, line) => {
    expect(run(id, conf(line))).toEqual([]);
  });

  it("reads the lone argument inside a section as the target", () => {
    const text = conf(
      '<Location "/old/">',
      "  Redirect https://www.example.com",
      "  Redirect permanent https://www.example.com",
      "</Location>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it.each([
    ["no block tag, so the file is not read as a template", undefined],
    ["templates switched off", false],
  ] as const)(
    "leaves a line with a template tag alone with %s",
    (_why, templates) => {
      const text = conf(
        "Redirect / https://{{host}}",
        'Redirect permanent "/docs/" "{{docsUrl}}"',
        "Redirect {{from}}/ https://www.example.com",
      );
      expect(run(id, text, { templates })).toEqual([]);
    },
  );

  it("leaves a line with a template tag alone", () => {
    const text = conf(
      "{{#if redirectTo}}",
      'Redirect permanent "/" "{{redirectTo}}"',
      'Redirect "{{from}}" "https://www.example.com"',
      "{{/if}}",
    );
    expect(run(id, text, { templates: true })).toEqual([]);
  });
});

describe("alias-trailing-slash-mismatch", () => {
  const id = "alias-trailing-slash-mismatch";

  it.each([
    ["no block tag, so the file is not read as a template", undefined],
    ["templates switched off", false],
  ] as const)(
    "leaves a line with a template tag alone with %s",
    (_why, templates) => {
      const text = conf(
        "Alias /static/ {{root}}/static",
        'Alias "/media/" "{{mediaRoot}}"',
        'ScriptAlias "{{prefix}}/" "/srv/www/cgi-bin"',
      );
      expect(run(id, text, { templates })).toEqual([]);
    },
  );

  it("underlines the file path and shows the path that is looked up", () => {
    const text = conf('Alias "/static/" "/srv/www/static"');
    const found = only(id, text);
    expect(underlined(text, found)).toBe('"/srv/www/static"');
    expect(found.message).toBe(
      '"/static/" ends with "/" and "/srv/www/static" does not, so "/static/x" is looked up as "/srv/www/staticx". End both with "/" or neither.',
    );
  });

  it("adds the / to the file path", () => {
    const quoted = conf('ScriptAlias "/cgi-bin/" "/srv/www/cgi-bin"');
    expect(fixTitles(only(id, quoted))).toEqual([
      'Add "/" to the end of the file path',
    ]);
    expect(applyFix(quoted, only(id, quoted))).toBe(
      conf('ScriptAlias "/cgi-bin/" "/srv/www/cgi-bin/"'),
    );
    const bare = conf(
      "<VirtualHost *:80>",
      "\tAlias /icons/ /usr/share/httpd/icons",
      "</VirtualHost>",
    );
    expect(applyFix(bare, only(id, bare))).toBe(
      conf(
        "<VirtualHost *:80>",
        "\tAlias /icons/ /usr/share/httpd/icons/",
        "</VirtualHost>",
      ),
    );
  });

  it("adds the / after a ${...} reference", () => {
    const text = conf(
      "Define STATIC_ROOT /srv/www/static",
      'Alias "/static/" "${STATIC_ROOT}"',
    );
    const found = only(id, text);
    expect(found.message).toContain('"/srv/www/staticx"');
    expect(applyFix(text, found)).toBe(
      conf(
        "Define STATIC_ROOT /srv/www/static",
        'Alias "/static/" "${STATIC_ROOT}/"',
      ),
    );
  });

  it("offers no fix when the last part may be a file name", () => {
    const text = conf("Alias /site/ /var/www/example.com");
    const found = only(id, text);
    expect(found.message).toContain('"/var/www/example.comx"');
    expect(found.fixes).toBeUndefined();
  });

  it.each([
    ["both end with /", 'Alias "/static/" "/srv/www/static/"'],
    ["neither ends with /", 'Alias "/static" "/srv/www/static"'],
    ["only the file path ends with /", 'Alias "/static" "/srv/www/static/"'],
    [
      "a Windows path that ends with a backslash",
      'Alias /static/ "C:\\www\\static\\\\"',
    ],
    ["AliasMatch", 'AliasMatch "^/static/(.*)" "/srv/www/static/$1"'],
    ["ScriptAliasMatch", 'ScriptAliasMatch "^/cgi/(.*)" "/srv/www/cgi/$1"'],
    ["a reference without a value", 'Alias "/static/" "${STATIC_ROOT}"'],
    ["a reference whose value ends with /", 'Alias "/static/" "${SLASHED}"'],
    ["too many arguments", "Alias /static/ /srv/www/static extra"],
    ["a URL path that does not start with /", "Alias static/ /srv/www/static"],
    // The server fills the value in first, so this line has three words.
    ["a reference whose value has a space", "Alias /static/ ${SPACED}"],
  ])("leaves %s alone", (_why, line) => {
    const text = conf(
      "Define SLASHED /srv/www/static/",
      'Define SPACED "/srv/www/static files"',
      line,
    );
    expect(run(id, text)).toEqual([]);
  });

  it("leaves a file path alone whose quote is never closed", () => {
    expect(run(id, conf('Alias /static/ "/srv/www/static'))).toEqual([]);
  });

  it("leaves a value alone whose Define holds a quote", () => {
    // The server fills the value in first and then reads the quotes as quotes.
    const text = conf(
      "Define STATIC_DIR '\"/srv/www/static\"'",
      "Alias /static/ ${STATIC_DIR}",
    );
    expect(run(id, text)).toEqual([]);
    // The same value without the inner quotes is read and reported.
    expect(
      run(
        id,
        conf(
          "Define STATIC_DIR /srv/www/static",
          "Alias /static/ ${STATIC_DIR}",
        ),
      ),
    ).toHaveLength(1);
  });

  it("reads the lone argument inside <Location> as the file path", () => {
    const text = conf(
      '<Location "/static/">',
      '  Alias "/srv/www/static"',
      "</Location>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("leaves a line with a template tag alone", () => {
    const text = conf(
      "{{#each mounts}}",
      'Alias "/{{name}}/" "/srv/www/{{name}}"',
      'Alias "/static/" "{{staticRoot}}"',
      "{{/each}}",
    );
    expect(run(id, text, { templates: true })).toEqual([]);
  });
});

describe("proxypass-trailing-slash-mismatch", () => {
  const id = "proxypass-trailing-slash-mismatch";

  it("underlines the backend URL and shows a glued path", () => {
    const text = conf('ProxyPass "/api/" "http://127.0.0.1:8080/api"');
    const found = only(id, text);
    expect(underlined(text, found)).toBe('"http://127.0.0.1:8080/api"');
    expect(found.message).toBe(
      '"/api/" ends with "/" and the backend URL does not, so "/api/x" is sent to "http://127.0.0.1:8080/apix". End both with "/" or neither.',
    );
    expect(fixTitles(found)).toEqual(['Add "/" to the end of the backend URL']);
    expect(applyFix(text, found)).toBe(
      conf('ProxyPass "/api/" "http://127.0.0.1:8080/api/"'),
    );
  });

  it("shows a doubled slash and removes the / of the backend URL", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ProxyPass /api http://127.0.0.1:8080/api/ timeout=5",
      "</VirtualHost>",
    );
    const found = only(id, text);
    expect(underlined(text, found)).toBe("http://127.0.0.1:8080/api/");
    expect(found.message).toBe(
      'The backend URL ends with "/" and "/api" does not, so "/api/x" is sent to "http://127.0.0.1:8080/api//x". End both with "/" or neither.',
    );
    expect(fixTitles(found)).toEqual([
      'Remove the "/" at the end of the backend URL',
    ]);
    expect(applyFix(text, found)).toBe(
      conf(
        "<VirtualHost *:80>",
        "    ProxyPass /api http://127.0.0.1:8080/api timeout=5",
        "</VirtualHost>",
      ),
    );
  });

  it("counts a backend without a path as having no /", () => {
    const text = conf('ProxyPass "/" "http://127.0.0.1:8080"');
    const found = only(id, text);
    expect(found.message).toContain('"/x" is sent to "http://127.0.0.1:8080x"');
    expect(applyFix(text, found)).toBe(
      conf('ProxyPass "/" "http://127.0.0.1:8080/"'),
    );
  });

  it("says what ProxyPassReverse does to a redirect from the backend", () => {
    const glued = conf("ProxyPassReverse /api http://127.0.0.1:8080/api/");
    expect(only(id, glued).message).toBe(
      'The backend URL ends with "/" and "/api" does not, so a redirect from the backend to "http://127.0.0.1:8080/api/x" is rewritten to "/apix". End both with "/" or neither.',
    );
    const doubled = conf("ProxyPassReverse /api/ http://127.0.0.1:8080/api");
    expect(only(id, doubled).message).toBe(
      '"/api/" ends with "/" and the backend URL does not, so a redirect from the backend to "http://127.0.0.1:8080/api/x" is rewritten to "/api//x". End both with "/" or neither.',
    );
  });

  it("looks at the URL behind a Unix socket", () => {
    const text = conf(
      'ProxyPass "/app/" "unix:/run/app.sock|http://localhost/app"',
    );
    expect(applyFix(text, only(id, text))).toBe(
      conf('ProxyPass "/app/" "unix:/run/app.sock|http://localhost/app/"'),
    );
    const fine = conf(
      'ProxyPass "/app/" "unix:/run/app.sock|http://localhost/app/"',
    );
    expect(run(id, fine)).toEqual([]);
  });

  it("holds a balancer to the same rule for ProxyPass only", () => {
    const text = conf(
      'ProxyPass "/app/" "balancer://cluster"',
      'ProxyPassReverse "/app/" "balancer://cluster"',
    );
    const found = only(id, text);
    expect(found.range.start.line).toBe(0);
  });

  it("offers no fix that would put a / after a file name", () => {
    const text = conf(
      'ProxyPass "/php/" "fcgi://127.0.0.1:9000/srv/www/index.php"',
    );
    expect(only(id, text).fixes).toBeUndefined();
  });

  it("offers no fix that would leave a / at the end all the same", () => {
    const text = conf('ProxyPass "/app" "http://127.0.0.1:8080//"');
    expect(only(id, text).fixes).toBeUndefined();
  });

  it("offers no fix when the / comes from a ${...} reference", () => {
    const text = conf(
      "Define BACKEND http://127.0.0.1:8080/",
      'ProxyPass "/api" "${BACKEND}"',
    );
    const found = only(id, text);
    expect(found.message).toContain('"http://127.0.0.1:8080//x"');
    expect(found.fixes).toBeUndefined();
  });

  it.each([
    ["both end with /", 'ProxyPass "/api/" "http://127.0.0.1:8080/api/"'],
    ["neither ends with /", 'ProxyPass "/api" "http://127.0.0.1:8080"'],
    ["an exclusion", 'ProxyPass "/static/" "!"'],
    ["the regex form", 'ProxyPass ~ "^/api/(.*)" "http://127.0.0.1:8080/$1"'],
    [
      "ProxyPassMatch",
      'ProxyPassMatch "^/api/(.*)" "http://127.0.0.1:8080/$1"',
    ],
    [
      "a query string in the backend URL",
      'ProxyPass "/s/" "http://127.0.0.1:8080/s?q="',
    ],
    ["a reference without a value", 'ProxyPass "/api/" "${BACKEND}/api"'],
    [
      "a path that does not start with /",
      'ProxyPass "api/" "http://127.0.0.1:8080"',
    ],
    ["ProxyPassReverseCookiePath", 'ProxyPassReverseCookiePath "/app/" "/"'],
  ])("leaves %s alone", (_why, line) => {
    expect(run(id, conf(line))).toEqual([]);
  });

  it("leaves one page alone that is sent to a folder of the backend", () => {
    const text = conf(
      "ProxyPass /index.html http://127.0.0.1:8080/",
      "ProxyPassReverse /index.html http://127.0.0.1:8080/",
      'ProxyPass "/assets/app.js" "http://127.0.0.1:8080/static/"',
    );
    expect(run(id, text)).toEqual([]);
    // A folder whose name starts with a dot is no page.
    const folder = conf("ProxyPass /.well-known http://127.0.0.1:8080/known/");
    expect(run(id, folder)).toHaveLength(1);
    // The other way round every request gets the page name glued on.
    const glued = conf("ProxyPass /app/ http://127.0.0.1:8080/index.html");
    expect(only(id, glued).message).toContain(
      '"/app/x" is sent to "http://127.0.0.1:8080/index.htmlx"',
    );
  });

  it.each([
    ["no block tag, so the file is not read as a template", undefined],
    ["templates switched off", false],
  ] as const)(
    "leaves a line with a template tag alone with %s",
    (_why, templates) => {
      const text = conf(
        "ProxyPass /app/ http://{{host}}:{{port}}",
        'ProxyPass "/" "{{backend}}"',
        "ProxyPassReverse {{path}}/ http://127.0.0.1:8080",
      );
      expect(run(id, text, { templates })).toEqual([]);
      const shadowed = conf(
        "ProxyPass {{root}} http://127.0.0.1:8080/",
        "ProxyPass / http://127.0.0.1:8080/",
        "ProxyPass /{{name}}/ http://127.0.0.1:9090/",
      );
      expect(run("proxypass-shadowed", shadowed, { templates })).toEqual([]);
    },
  );

  it("leaves the one-argument form inside <Location> alone", () => {
    const text = conf(
      '<Location "/api/">',
      '    ProxyPass "http://127.0.0.1:8080/api"',
      '    ProxyPassReverse "http://127.0.0.1:8080/api"',
      "</Location>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("leaves a line with a template tag alone", () => {
    const text = conf(
      "{{#each routes}}",
      'ProxyPass "{{path}}" "{{target}}"{{#if timeout}} timeout={{timeout}}{{/if}}',
      'ProxyPass "/api/" "{{api}}"',
      "{{/each}}",
    );
    expect(run(id, text, { templates: true })).toEqual([]);
  });
});

describe("proxypass-shadowed", () => {
  const id = "proxypass-shadowed";

  it("underlines the path of the later line and names the line that wins", () => {
    const text = conf(
      "# proxy",
      'ProxyPass "/" "http://127.0.0.1:8080/"',
      'ProxyPass "/api/" "http://127.0.0.1:9090/"',
    );
    const found = only(id, text);
    expect(found.range.start.line).toBe(2);
    expect(underlined(text, found)).toBe('"/api/"');
    expect(found.message).toBe(
      '"/api/" is already matched by the ProxyPass for "/" on line 2, which comes first, so this line is never used. Move this line above it.',
    );
  });

  it("moves the later line above the earlier one", () => {
    const text = conf(
      "<VirtualHost *:80>",
      '    ProxyPass "/" "http://127.0.0.1:8080/"',
      "    ProxyPassReverse / http://127.0.0.1:8080/",
      '      ProxyPass "/static/" "!"',
      "</VirtualHost>",
    );
    const found = only(id, text);
    expect(fixTitles(found)).toEqual(["Move this line above line 2"]);
    const fixed = applyFix(text, found);
    expect(fixed).toBe(
      conf(
        "<VirtualHost *:80>",
        '      ProxyPass "/static/" "!"',
        '    ProxyPass "/" "http://127.0.0.1:8080/"',
        "    ProxyPassReverse / http://127.0.0.1:8080/",
        "</VirtualHost>",
      ),
    );
    expect(run(id, fixed)).toEqual([]);
  });

  it("moves a line that is continued over two lines as a whole", () => {
    const text = conf(
      "ProxyPass /app http://127.0.0.1:8080/app",
      "ProxyPass /app/ws \\",
      "    ws://127.0.0.1:8080/app/ws",
      "ProxyTimeout 30",
    );
    expect(applyFix(text, only(id, text))).toBe(
      conf(
        "ProxyPass /app/ws \\",
        "    ws://127.0.0.1:8080/app/ws",
        "ProxyPass /app http://127.0.0.1:8080/app",
        "ProxyTimeout 30",
      ),
    );
  });

  it("keeps the line ends of a file without a final line end", () => {
    const text =
      "ProxyPass / http://127.0.0.1:8080/\nProxyPass /api/ http://127.0.0.1:9090/";
    expect(applyFix(text, only(id, text))).toBe(
      "ProxyPass /api/ http://127.0.0.1:9090/\nProxyPass / http://127.0.0.1:8080/",
    );
    const windows =
      "Timeout 60\r\nProxyPass / http://127.0.0.1:8080/\r\nProxyPass /api/ http://127.0.0.1:9090/  ";
    expect(applyFix(windows, only(id, windows))).toBe(
      "Timeout 60\r\nProxyPass /api/ http://127.0.0.1:9090/  \r\nProxyPass / http://127.0.0.1:8080/",
    );
    const complete =
      "ProxyPass / http://127.0.0.1:8080/\r\nProxyPass /api/ http://127.0.0.1:9090/\r\n";
    expect(applyFix(complete, only(id, complete))).toBe(
      "ProxyPass /api/ http://127.0.0.1:9090/\r\nProxyPass / http://127.0.0.1:8080/\r\n",
    );
  });

  it("reports each later line once, against the first line that takes its requests", () => {
    const text = conf(
      "ProxyPass /app http://127.0.0.1:8080/app",
      "ProxyPass /app/v1 http://127.0.0.1:8081/v1",
      "ProxyPass /app/v1/users http://127.0.0.1:8082/users",
    );
    const found = run(id, text);
    expect(found.map((diagnostic) => diagnostic.range.start.line)).toEqual([
      1, 2,
    ]);
    expect(found[1]!.message).toContain('the ProxyPass for "/app" on line 1,');
  });

  it("says so when two lines have the same path, and offers no move", () => {
    const text = conf(
      "ProxyPass /api/ http://127.0.0.1:9090/",
      "ProxyPass //api// http://127.0.0.1:8080/",
    );
    const found = only(id, text);
    expect(found.message).toBe(
      'The ProxyPass on line 1 has the same path, "/api/", and comes first, so this line is never used. Remove one of the two.',
    );
    expect(found.fixes).toBeUndefined();
  });

  it("reports a virtual host's line that a main-server line covers, wherever that one stands", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ProxyPass /m/sub/ http://127.0.0.1:9090/",
      "</VirtualHost>",
      "ProxyPass /m/ http://127.0.0.1:8080/",
    );
    const found = only(id, text);
    expect(found.range.start.line).toBe(1);
    expect(underlined(text, found)).toBe("/m/sub/");
    expect(found.message).toBe(
      'The main server\'s ProxyPass for "/m/" on line 4 is tried first in every virtual host, so this line for "/m/sub/" is never used. Move that line out of the main server, into the virtual hosts that need it.',
    );
    expect(found.fixes).toBeUndefined();
  });

  it("does not compare the lines of two virtual hosts, or a virtual host's with the main server's later ones", () => {
    const text = conf(
      "ProxyPass /api/ http://127.0.0.1:7070/",
      "<VirtualHost *:80>",
      "    ProxyPass / http://127.0.0.1:8080/",
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "    ProxyPass /app/ http://127.0.0.1:9090/",
      "</VirtualHost>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it.each([
    [
      "the longer path first",
      [
        "ProxyPass /api/ http://a.example.com/",
        "ProxyPass / http://b.example.com/",
      ],
    ],
    [
      "the exact path after the one with /",
      [
        "ProxyPass /app/ http://a.example.com/app/",
        "ProxyPass /app http://b.example.com/app",
      ],
    ],
    [
      "a path that only starts with the same letters",
      [
        "ProxyPass /app http://a.example.com/app",
        "ProxyPass /application http://b.example.com/",
      ],
    ],
    [
      "an earlier ProxyPassMatch",
      [
        'ProxyPassMatch "^/(.*)" "http://a.example.com/$1"',
        "ProxyPass /api/ http://b.example.com/",
      ],
    ],
    [
      "an earlier regex form",
      [
        'ProxyPass ~ "^/" "http://a.example.com/"',
        "ProxyPass /api/ http://b.example.com/",
      ],
    ],
    [
      "an earlier path that is not known",
      [
        "ProxyPass ${PREFIX} http://a.example.com/",
        "ProxyPass /api/ http://b.example.com/",
      ],
    ],
    [
      "a later path that is not known",
      [
        "ProxyPass / http://a.example.com/",
        "ProxyPass ${PREFIX}/api/ http://b.example.com/",
      ],
    ],
    [
      "a ProxyPass inside <Location>",
      [
        '<Location "/">',
        "ProxyPass http://a.example.com/",
        "</Location>",
        "ProxyPass /api/ http://b.example.com/",
      ],
    ],
  ])("leaves %s alone", (_why, lines) => {
    expect(run(id, conf(...lines))).toEqual([]);
  });

  it("does not read a line inside a section as a path and a backend", () => {
    // The server refuses this ProxyPass; a second finding about order would only mislead.
    const text = conf(
      '<Location "/">',
      '    ProxyPass "/" "http://127.0.0.1:8080/"',
      "</Location>",
      'ProxyPass "/api/" "http://127.0.0.1:9090/"',
    );
    expect(run(id, text)).toEqual([]);
  });

  it("uses the value of a ${...} reference as the path", () => {
    const text = conf(
      "Define PREFIX /app",
      "ProxyPass ${PREFIX} http://127.0.0.1:8080/app",
      "ProxyPass ${PREFIX}/ws ws://127.0.0.1:8080/app/ws",
    );
    const found = only(id, text);
    expect(found.message).toBe(
      '"${PREFIX}/ws" (here "/app/ws") is already matched by the ProxyPass for "${PREFIX}" (here "/app") on line 2, which comes first, so this line is never used. Move this line above it.',
    );
  });

  it("offers no move to a place where a ${...} reference of the line has no value yet", () => {
    const text = conf(
      "ProxyPass / http://127.0.0.1:8080/",
      "Define API http://127.0.0.1:9090",
      "ProxyPass /api/ ${API}/",
    );
    const found = only(id, text);
    expect(found.range.start.line).toBe(2);
    // Above line 1 the server does not know ${API} yet and refuses the line.
    expect(found.fixes).toBeUndefined();
  });

  it("offers no move to a place where a ${...} reference has another value", () => {
    const text = conf(
      "Define API http://127.0.0.1:9090",
      "ProxyPass / http://127.0.0.1:8080/",
      "Define API http://127.0.0.1:9091",
      "ProxyPass /api/ ${API}/",
    );
    expect(only(id, text).fixes).toBeUndefined();
  });

  it("offers no move for a ${...} reference that this file gives no value", () => {
    // The included file may define it, and the line would then stand above that.
    const text = conf(
      "ProxyPass / http://127.0.0.1:8080/",
      "Include conf/backends.conf",
      "ProxyPass /api/ ${API}/",
    );
    expect(only(id, text).fixes).toBeUndefined();
  });

  it("moves a line whose ${...} references read the same at the new place", () => {
    const text = conf(
      "Define API http://127.0.0.1:9090",
      "ProxyPass / http://127.0.0.1:8080/",
      "Define OTHER 1",
      "ProxyPass /api/ ${API}/",
    );
    expect(applyFix(text, only(id, text))).toBe(
      conf(
        "Define API http://127.0.0.1:9090",
        "ProxyPass /api/ ${API}/",
        "ProxyPass / http://127.0.0.1:8080/",
        "Define OTHER 1",
      ),
    );
    const plain = conf(
      "ProxyPass / http://127.0.0.1:8080/",
      "Define LATER 1",
      "ProxyPass /api/ http://127.0.0.1:9090/",
    );
    expect(fixTitles(only(id, plain))).toEqual(["Move this line above line 1"]);
  });

  it("asks to remove an exclusion that an earlier exclusion covers", () => {
    const text = conf(
      "ProxyPass /static !",
      "ProxyPass /static/img !",
      "ProxyPass / http://127.0.0.1:8080/",
    );
    const found = only(id, text);
    expect(underlined(text, found)).toBe("/static/img");
    expect(found.message).toBe(
      'The ProxyPass for "/static" on line 1 already keeps "/static/img" from being proxied, so this line changes nothing. Remove it.',
    );
    expect(found.fixes).toBeUndefined();
  });

  it("still asks to move a backend line that an exclusion covers", () => {
    const text = conf(
      "ProxyPass /static/ !",
      "ProxyPass /static/app/ http://127.0.0.1:8080/",
    );
    const found = only(id, text);
    expect(found.message).toContain("Move this line above it.");
    expect(fixTitles(found)).toEqual(["Move this line above line 1"]);
  });

  it("leaves the two branches of a template block alone when the tags are not read as tags", () => {
    const text = conf(
      "{{#if catchAll}}",
      "ProxyPass / http://127.0.0.1:8080/",
      "{{else}}",
      "ProxyPass /app/ http://127.0.0.1:8081/",
      "{{/if}}",
      "ProxyPass /api/ http://127.0.0.1:9090/",
      "ProxyPass /api/v2/ http://127.0.0.1:9091/",
    );
    const found = only(id, text, { templates: false });
    // The two lines after the block are both written, whatever the block gives.
    expect(found.range.start.line).toBe(6);
    expect(found.message).toContain('the ProxyPass for "/api/" on line 6');
  });

  it("leaves two lines alone when only one of them may be read", () => {
    const text = conf(
      "<IfDefine STAGING>",
      "    ProxyPass / http://127.0.0.1:8081/",
      "</IfDefine>",
      "<IfDefine !STAGING>",
      "    ProxyPass / http://127.0.0.1:8080/",
      "</IfDefine>",
      "ProxyPass /late/ http://127.0.0.1:8082/",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("reports inside one conditional section, and moves the line there", () => {
    const text = conf(
      "<IfDefine STAGING>",
      "    ProxyPass / http://127.0.0.1:8081/",
      "    ProxyPass /api/ http://127.0.0.1:9091/",
      "</IfDefine>",
    );
    expect(applyFix(text, only(id, text))).toBe(
      conf(
        "<IfDefine STAGING>",
        "    ProxyPass /api/ http://127.0.0.1:9091/",
        "    ProxyPass / http://127.0.0.1:8081/",
        "</IfDefine>",
      ),
    );
  });

  it("offers no move out of or into a conditional section", () => {
    const text = conf(
      "ProxyPass / http://127.0.0.1:8080/",
      "<IfModule mod_proxy_wstunnel.c>",
      "    ProxyPass /ws/ ws://127.0.0.1:8080/ws/",
      "</IfModule>",
    );
    const found = only(id, text);
    expect(found.range.start.line).toBe(2);
    expect(found.fixes).toBeUndefined();
  });

  it("leaves the two branches of a template block alone", () => {
    const text = conf(
      "{{#if tls}}",
      'ProxyPass "/" "https://backend.example.com/"',
      "{{else}}",
      'ProxyPass "/" "http://backend.example.com/"',
      "{{/if}}",
      'ProxyPass "/late/" "http://late.example.com/"',
    );
    expect(run(id, text, { templates: true })).toEqual([]);
  });

  it("reports two lines of the same template block, and a line in a block after a line outside", () => {
    const text = conf(
      'ProxyPass "/app/" "http://app.example.com/"',
      "{{#if api}}",
      'ProxyPass "/api/" "http://api.example.com/"',
      'ProxyPass "/api/v2/" "http://v2.example.com/"',
      'ProxyPass "/app/admin/" "http://admin.example.com/"',
      "{{/if}}",
    );
    const found = run(id, text, { templates: true });
    expect(found.map((diagnostic) => diagnostic.range.start.line)).toEqual([
      3, 4,
    ]);
    expect(fixTitles(found[0]!)).toEqual(["Move this line above line 3"]);
    // Moving a line out of its block would change when it is written.
    expect(found[1]!.fixes).toBeUndefined();
  });

  it("leaves a path with a template tag alone", () => {
    const text = conf(
      "{{#each routes}}",
      'ProxyPass "{{path}}" "{{target}}"',
      "{{/each}}",
      'ProxyPass "/" "http://127.0.0.1:8080/"',
      'ProxyPass "{{extra}}" "http://127.0.0.1:9090/"',
    );
    expect(run(id, text, { templates: true })).toEqual([]);
  });

  it.each([
    ["/", ["/"]],
    ["/app", ["/app", "/"]],
    ["/app/", ["/app/", "/", "/app"]],
    ["/app/ws", ["/app/ws", "/", "/app/", "/app"]],
  ])("coveringPaths(%j)", (path, expected) => {
    expect(coveringPaths(path)).toEqual(expected);
  });

  it("stays fast on one very long path", () => {
    const deep = "/a".repeat(30_000);
    const text = conf(
      `ProxyPass ${deep} http://127.0.0.1:8080/`,
      `ProxyPass ${deep}/b http://127.0.0.1:9090/`,
    );
    const started = cpuMs();
    expect(run(id, text)).toHaveLength(1);
    // Looking up every leading part of the path takes about a second here.
    expect(cpuMs() - started).toBeLessThan(300);
  });

  it("stays fast on a long list", () => {
    const lines = ['ProxyPass "/" "http://127.0.0.1:8080/"'];
    for (let i = 0; i < 5000; i++) {
      lines.push(`ProxyPass "/a/b/c/d/e/f/g/${i}/" "http://127.0.0.1:${i}/"`);
    }
    const { document, model } = build(conf(...lines), { wholeConfig: true });
    const rule = rules.find((candidate) => candidate.meta.id === id)!;
    let reports = 0;
    const started = cpuMs();
    rule.check({
      document,
      model,
      catalog: model.catalog,
      options: {},
      report: () => reports++,
    });
    expect(reports).toBe(5000);
    // Comparing every pair of lines takes seconds here; the lookup by path takes a few milliseconds.
    expect(cpuMs() - started).toBeLessThan(500);
  });
});

describe("the fixes of the path rules", () => {
  it("are all for a person to choose, since each moves where a path leads", () => {
    const withFix = [
      conf('<Location "server-status">', "</Location>"),
      conf("Redirect /docs/ https://docs.example.com/v2"),
      conf("Redirect /docs https://docs.example.com/v2/"),
      conf('Alias "/static/" "/srv/www/static"'),
      conf('ProxyPass "/app/" "http://127.0.0.1:8080"'),
      conf('ProxyPass "/app" "http://127.0.0.1:8080/"'),
      conf(
        'ProxyPass "/app" "http://127.0.0.1:8080/app"',
        'ProxyPass "/app/ws" "ws://127.0.0.1:8080/app/ws"',
      ),
    ];
    const ids = new Set(rules.map((rule) => rule.meta.id));
    let fixes = 0;
    for (const text of withFix) {
      const result = lint(text, {
        wholeConfig: true,
        assumeModulesLoaded: true,
      });
      for (const diagnostic of result.diagnostics) {
        if (!ids.has(diagnostic.rule)) continue;
        for (const fix of diagnostic.fixes ?? []) {
          fixes++;
          // The title is in the pair so that a failure names the fix.
          expect([fix.title, fix.applicability]).toEqual([fix.title, "manual"]);
        }
      }
    }
    // One fix per snippet at least, so the loop above did look at them.
    expect(fixes).toBeGreaterThanOrEqual(withFix.length);
  });
});
