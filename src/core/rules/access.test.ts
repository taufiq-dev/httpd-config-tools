import { describe, expect, it } from "vitest";
import { conf } from "../analysis/test-support.ts";
import type { Diagnostic, Fix } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";
import { cpuMs } from "../testing/cpu-time.ts";

/** A whole configuration whose module list is not shown, as in the fixtures. */
const WHOLE: LintOptions = { wholeConfig: true, assumeModulesLoaded: true };

const run = (
  rule: string,
  text: string,
  options: LintOptions = {},
): Diagnostic[] => {
  const result = lint(text, { ...WHOLE, ...options });
  expect(result.failures).toEqual([]);
  return result.diagnostics.filter((diagnostic) => diagnostic.rule === rule);
};

/** The text a diagnostic underlines. */
const underlined = (text: string, diagnostic: Diagnostic): string =>
  text.slice(diagnostic.range.start.offset, diagnostic.range.end.offset);

const applyFix = (text: string, fix: Fix): string =>
  fix.edits
    .toSorted((a, b) => b.range.start.offset - a.range.start.offset)
    .reduce(
      (out, edit) =>
        out.slice(0, edit.range.start.offset) +
        edit.newText +
        out.slice(edit.range.end.offset),
      text,
    );

/** The one fix of the one diagnostic, applied. */
const fixed = (rule: string, text: string, options?: LintOptions): string => {
  const found = run(rule, text, options);
  expect(found).toHaveLength(1);
  expect(found[0]!.fixes).toHaveLength(1);
  return applyFix(text, found[0]!.fixes![0]!);
};

/** How many fixes each finding of the rule offers. */
const fixCounts = (
  rule: string,
  text: string,
  options?: LintOptions,
): number[] => run(rule, text, options).map((d) => d.fixes?.length ?? 0);

/** A directory with one <Limit> or <LimitExcept>, given by its opening tag. */
const limitBlock = (tag: string): string =>
  conf(
    '<Directory "/srv/www/private">',
    `    ${tag}`,
    "        Require all denied",
    `    </${/^<(\w+)/.exec(tag)![1]}>`,
    "</Directory>",
  );

/** A directory with an allow-all pair of old rules, a Require, and more lines between. */
const allowAllPair = (...extra: string[]): string =>
  conf(
    '<Directory "/srv/www/site">',
    "    Order allow,deny",
    "    Allow from all",
    ...extra,
    "    Require all granted",
    "</Directory>",
  );

/** A directory with a deny-all pair of old rules under a parent that has a Require. */
const denyAllPairBelowRequire = (...extra: string[]): string =>
  conf(
    '<Directory "/srv/www/site">',
    "    Require all granted",
    "</Directory>",
    '<Directory "/srv/www/site/private">',
    "    Order deny,allow",
    "    Deny from all",
    ...extra,
    "</Directory>",
  );

/** A directory with one line above a <Limit> that holds a Require. */
const limitBelow = (line: string): string =>
  conf(
    '<Directory "/srv/www/private">',
    `    ${line}`,
    "    <Limit GET POST>",
    "        Require valid-user",
    "    </Limit>",
    "</Directory>",
  );

const siteSection = (...lines: string[]): string =>
  conf('<Directory "/srv/www/site">', ...lines, "</Directory>");

const adminSection = (...lines: string[]): string =>
  conf('<Directory "/srv/www/admin">', ...lines, "</Directory>");

const privateSection = (...lines: string[]): string =>
  conf('<Directory "/srv/www/private">', ...lines, "</Directory>");

/** Twelve lines that give every access rule something to look at. */
const accessBlock = (i: number): string =>
  conf(
    `<Directory "/srv/www/site${i}">`,
    "    Order allow,deny",
    "    Allow from all",
    "    Require all granted",
    "    Require valid-user",
    "    <Limit get POST>",
    "        Require ip 10.0.0.0/8",
    "    </Limit>",
    "</Directory>",
    `<Location "/site${i}">`,
    "    AuthType Basic",
    "</Location>",
  );

describe("limit-leaves-methods-open", () => {
  const RULE = "limit-leaves-methods-open";
  const text = conf(
    '<Directory "/srv/www/private">',
    "    <Limit GET POST>",
    "        Require ip 10.0.0.0/8",
    "        Require ip 192.0.2.0/24",
    "    </Limit>",
    "</Directory>",
  );

  it("reports the <Limit> once, at its name", () => {
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.range.start).toMatchObject({ line: 1, character: 5 });
    expect(underlined(text, found[0]!)).toBe("Limit");
    expect(found[0]!.message).toBe(
      "Inside <Limit GET POST> the access rules apply only to the listed methods, and every other method is left open. Use <LimitExcept>, or remove the <Limit>.",
    );
    expect(found[0]!.fixes).toBeUndefined();
    expect(found[0]!.url).toBe(
      "https://httpd.apache.org/docs/2.4/mod/core.html#limit",
    );
  });

  it("judges each section by its own lines", () => {
    const two = conf(
      '<Directory "/srv/www/a">',
      "    Require all denied",
      "    <Limit GET>",
      "        Require ip 10.0.0.0/8",
      "    </Limit>",
      "</Directory>",
      '<Directory "/srv/www/b">',
      "    <Limit PUT>",
      "        Require ip 10.0.0.0/8",
      "    </Limit>",
      "</Directory>",
    );
    const found = run(RULE, two);
    expect(found.map((d) => d.range.start.line)).toEqual([7]);
  });

  it("does not take a Satisfy line outside the <Limit> as a rule that covers the other methods", () => {
    expect(run(RULE, limitBelow("Satisfy Any"))).toHaveLength(1);
    // A rule does cover them.
    expect(run(RULE, limitBelow("Order allow,deny"))).toEqual([]);
  });

  it("reports the content of a .htaccess file too", () => {
    const htaccess = conf("<Limit POST>", "    Deny from all", "</Limit>");
    expect(run(RULE, htaccess, { fileKind: "htaccess" })).toHaveLength(1);
  });

  it("leaves a macro body and a section that is skipped alone", () => {
    const macro = conf(
      "<Macro guard $path>",
      '    <Directory "$path">',
      "        <Limit GET>",
      "            Require all denied",
      "        </Limit>",
      "    </Directory>",
      "</Macro>",
    );
    expect(run(RULE, macro)).toEqual([]);
    const skipped = conf(
      '<Directory "/srv/www">',
      "    <IfModule !core.c>",
      "        <Limit GET>",
      "            Order deny,allow",
      "        </Limit>",
      "    </IfModule>",
      "</Directory>",
    );
    expect(run(RULE, skipped)).toEqual([]);
  });

  it("can be switched off or given another severity", () => {
    expect(run(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
    expect(run(RULE, text, { rules: { [RULE]: "error" } })[0]!.severity).toBe(
      "error",
    );
  });
});

describe("limit-method-spelling", () => {
  const RULE = "limit-method-spelling";
  const limit = limitBlock;

  it("reports each wrong name at the name, with a fix that writes it in upper case", () => {
    const text = limit("<Limit get POST Put>");
    const found = run(RULE, text);
    expect(found.map((d) => underlined(text, d))).toEqual(["get", "Put"]);
    expect(found[0]!.severity).toBe("error");
    expect(found[0]!.range.start).toMatchObject({ line: 1, character: 11 });
    expect(found[0]!.message).toBe(
      'Method names are case-sensitive: "get" does not match GET requests, so this <Limit> does not restrict them. Write GET.',
    );
    expect(found[0]!.fixes![0]!.title).toBe("Replace with GET");
    expect(applyFix(text, found[0]!.fixes![0]!)).toBe(
      limit("<Limit GET POST Put>"),
    );
    expect(applyFix(text, found[1]!.fixes![0]!)).toBe(
      limit("<Limit get POST PUT>"),
    );
  });

  it("says what a wrong name does in <LimitExcept>", () => {
    const text = limit("<LimitExcept Get>");
    expect(run(RULE, text)[0]!.message).toBe(
      'Method names are case-sensitive: "Get" does not match GET requests, so they are restricted like every method this <LimitExcept> does not list. Write GET.',
    );
    expect(fixed(RULE, text)).toBe(limit("<LimitExcept GET>"));
  });

  it("keeps the quotes of a quoted name", () => {
    expect(fixed(RULE, limit('<Limit "post">'))).toBe(limit('<Limit "POST">'));
  });

  it("offers no fix for trace in <Limit>, where TRACE would not load", () => {
    const found = run(RULE, limit("<Limit trace>"));
    expect(found).toHaveLength(1);
    expect(found[0]!.fixes).toBeUndefined();
    expect(found[0]!.message).toBe(
      'Method names are case-sensitive: "trace" does not match TRACE requests. TRACE cannot be limited with <Limit>, so leave it out and use "TraceEnable off".',
    );
  });

  it("fixes trace in <LimitExcept>, where TRACE loads", () => {
    expect(fixed(RULE, limit("<LimitExcept GET trace>"))).toBe(
      limit("<LimitExcept GET TRACE>"),
    );
  });

  it("reports a comma list and splits it", () => {
    const text = limit("<Limit GET,POST>");
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(underlined(text, found[0]!)).toBe("GET,POST");
    expect(found[0]!.message).toBe(
      'Methods are separated by spaces, so the server reads "GET,POST" as one method of that name and this <Limit> does not restrict GET and POST. Write them with spaces between.',
    );
    expect(fixed(RULE, text)).toBe(limit("<Limit GET POST>"));
  });

  it("splits a quoted comma list into bare words", () => {
    expect(fixed(RULE, limit('<LimitExcept "GET,HEAD">'))).toBe(
      limit("<LimitExcept GET HEAD>"),
    );
    expect(run(RULE, limit("<LimitExcept GET,HEAD>"))[0]!.message).toBe(
      'Methods are separated by spaces, so the server reads "GET,HEAD" as one method of that name and this <LimitExcept> does not exempt GET and HEAD. Write them with spaces between.',
    );
  });

  it("names only the methods of the word with the comma", () => {
    // GET is still exempt here; only "POST," is not a real method.
    const text = limit("<LimitExcept GET POST,>");
    const found = run(RULE, text);
    expect(found.map((d) => underlined(text, d))).toEqual(["POST,"]);
    expect(found[0]!.message).toBe(
      'Methods are separated by spaces, so the server reads "POST," as one method of that name and this <LimitExcept> does not exempt POST. Remove the comma.',
    );
    expect(fixed(RULE, text)).toBe(limit("<LimitExcept GET POST>"));
  });

  const applicability = (tag: string): (string | undefined)[] =>
    run(RULE, limit(tag)).flatMap((d) =>
      (d.fixes ?? []).map((fix) => fix.applicability),
    );

  // httpd -t accepts the file before and after, and the answer to a request
  // changes. Measured on a server: with "Require ip 10.0.0.0/8" around
  // <Limit get post> that holds "Require all granted", GET from another
  // address was answered 403 before the fix and 200 after it. With "Require
  // all denied" inside, a directory that was served is refused after it.
  it("never marks a fix as safe, because each one changes who gets in", () => {
    // The rules of the section start to apply to the method they name.
    expect(applicability("<Limit get>")).toEqual(["manual"]);
    expect(applicability("<Limit get post>")).toEqual(["manual", "manual"]);
    expect(applicability("<Limit GET,POST>")).toEqual(["manual"]);
    expect(applicability("<Limit get,post>")).toEqual(["manual"]);
    // Here the fix takes the method out of the rules, which lets requests in.
    expect(applicability("<LimitExcept get>")).toEqual(["manual"]);
    expect(applicability("<LimitExcept GET,HEAD>")).toEqual(["manual"]);
  });

  it("offers no safe fix for the block that opens a closed directory", () => {
    const text = conf(
      '<Directory "/srv/www/private">',
      "    Require ip 10.0.0.0/8",
      "    <Limit get post>",
      "        Require all granted",
      "    </Limit>",
      "</Directory>",
    );
    const found = run(RULE, text);
    expect(found).toHaveLength(2);
    const fixes = found.flatMap((d) => d.fixes ?? []);
    expect(fixes.map((fix) => fix.title)).toEqual([
      "Replace with GET",
      "Replace with POST",
    ]);
    expect(fixes.some((fix) => fix.applicability === "safe")).toBe(false);
  });

  it("writes the names of a split list in upper case, so the result is clean", () => {
    const after = fixed(RULE, limit("<LimitExcept get,Post,purge>"));
    expect(after).toBe(limit("<LimitExcept GET POST purge>"));
    expect(run(RULE, after)).toEqual([]);
  });

  it("offers no fix when nothing but commas is written", () => {
    // "<LimitExcept >" would not load.
    const found = run(RULE, limit("<LimitExcept ,>"));
    expect(found).toHaveLength(1);
    expect(found[0]!.fixes).toBeUndefined();
    expect(found[0]!.message).toBe(
      'Methods are separated by spaces, so the server reads "," as one method of that name. Remove it.',
    );
  });

  it("handles a comma that is followed by a space", () => {
    const text = limit("<Limit GET, POST>");
    const found = run(RULE, text);
    expect(found.map((d) => underlined(text, d))).toEqual(["GET,"]);
    expect(applyFix(text, found[0]!.fixes![0]!)).toBe(
      limit("<Limit GET POST>"),
    );
  });

  it("does not split a list into <Limit ... TRACE>, which would not load", () => {
    const found = run(RULE, limit("<Limit GET,TRACE>"));
    expect(found).toHaveLength(1);
    expect(found[0]!.fixes).toBeUndefined();
    expect(found[0]!.message).toContain('use "TraceEnable off"');
    // The same for trace in lower case: the split would write TRACE.
    const lower = run(RULE, limit("<Limit get,trace>"));
    expect(lower).toHaveLength(1);
    expect(lower[0]!.fixes).toBeUndefined();
    expect(lower[0]!.message).toContain('use "TraceEnable off"');
    // In <LimitExcept> the split is safe.
    expect(fixed(RULE, limit("<LimitExcept GET,TRACE>"))).toBe(
      limit("<LimitExcept GET TRACE>"),
    );
    expect(fixed(RULE, limit("<LimitExcept GET,trace>"))).toBe(
      limit("<LimitExcept GET TRACE>"),
    );
  });

  it("leaves upper case, custom methods and values that are not final alone", () => {
    expect(run(RULE, limit("<Limit GET POST REPORT report Foo>"))).toEqual([]);
    expect(run(RULE, limit("<Limit ${METHOD}>"))).toEqual([]);
    const template = conf("{{#if x}}", "{{/if}}") + limit("<Limit {{m}}>");
    expect(run(RULE, template)).toEqual([]);
  });

  it("can be switched off", () => {
    const text = limit("<Limit get>");
    expect(run(RULE, text)).toHaveLength(1);
    expect(run(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
  });
});

/** A folder, and a folder below it that takes over its settings. */
const parent = (...lines: string[]): string =>
  conf('<Directory "/srv/www/site">', ...lines, "</Directory>");
const child = (...lines: string[]): string =>
  conf('<Directory "/srv/www/site/private">', ...lines, "</Directory>");

describe("access-compat-mixed-with-require", () => {
  const RULE = "access-compat-mixed-with-require";

  it("reports a section with both kinds of rule and removes an allow-all pair", () => {
    const text = conf(
      '<Directory "/srv/www/site">',
      "    Order allow,deny",
      "    Allow from all",
      "    Require all granted",
      "</Directory>",
    );
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    // Both sets of rules let everyone in, so the result is what it looks like: a note.
    expect(found[0]!.severity).toBe("information");
    expect(found[0]!.range.start).toMatchObject({ line: 1, character: 4 });
    expect(underlined(text, found[0]!)).toBe("Order");
    expect(found[0]!.message).toBe(
      "The server checks the Order and Allow lines and the Require lines separately here, and a request must pass both. Use Require lines only.",
    );
    expect(found[0]!.fixes![0]!.title).toBe("Remove the Order and Allow lines");
    // Taking access rules out is for a person to decide.
    expect(found[0]!.fixes![0]!.applicability).toBe("manual");
    expect(fixed(RULE, text)).toBe(
      conf(
        '<Directory "/srv/www/site">',
        "    Require all granted",
        "</Directory>",
      ),
    );
  });

  // "A request must pass both" is true in each of these, and it is also
  // what the lines look like: one side lets everyone in, the old lines only
  // refuse, or "Satisfy All" asks for both in so many words. A note, then.
  it("is a note when both sets of rules give the result they look like", () => {
    const cases: string[] = [
      // The Require above lets everyone in: the old lines decide alone.
      conf(
        '<Directory "/var/www/multi">',
        "    Require all granted",
        "</Directory>",
        '<Directory "/var/www/multi/cache">',
        "    Order allow,deny",
        "    Deny from all",
        "</Directory>",
      ),
      // The same with a bare Deny line.
      conf(
        '<Directory "/var/www/wiki">',
        "    Require all granted",
        "</Directory>",
        '<Directory "/var/www/wiki/cache">',
        "    Deny from all",
        "</Directory>",
      ),
      // Old lines that only refuse, below a Require that refuses too.
      conf(
        '<Directory "/usr/share/app">',
        "    Require ip 10.20.0.0/16",
        "</Directory>",
        '<Directory "/usr/share/app/libraries">',
        "    Order Deny,Allow",
        "    Deny from All",
        "    Allow from None",
        "</Directory>",
      ),
      // "Satisfy All" is written out.
      conf(
        '<Directory "/srv/www/site">',
        "    AuthType Basic",
        '    AuthName "Editors"',
        '    AuthUserFile "/srv/www/.htpasswd"',
        "    Require valid-user",
        "    Order deny,allow",
        "    Deny from all",
        "    Allow from 127.0.0.1 ::1",
        "    Satisfy All",
        "</Directory>",
      ),
    ];
    for (const text of cases) {
      const found = run(RULE, text);
      expect(found.map((d) => d.severity)).toEqual(["information"]);
      expect(found[0]!.message).toContain("must pass both");
    }
  });

  // A .htaccess file of the corpus: the Require line stands in a <Limit>
  // at the top, the old lines with "Satisfy All" in <Files>.
  it("is a note for old lines with Satisfy All below a Require of the same file", () => {
    const text = conf(
      '<Files "config.php">',
      "    <IfModule mod_access_compat.c>",
      "        Order Deny,Allow",
      "        Deny from all",
      "        Allow from 127.0.0.1 ::1",
      "        Satisfy All",
      "    </IfModule>",
      "</Files>",
      "<Limit POST PUT DELETE>",
      "    Require valid-user",
      "</Limit>",
      "AuthType Basic",
      'AuthName "Editors"',
      "AuthUserFile /srv/www/secrets/editors.htpasswd",
    );
    const found = run(RULE, text, { fileKind: "htaccess" });
    expect(found.map((d) => d.severity)).toEqual(["information"]);
  });

  it("stays a warning when an Allow line opens what a Require may refuse", () => {
    const cases: string[] = [
      // The classic after an upgrade: the old lines open the directory, and
      // the Require of the directory above still refuses everyone.
      conf(
        "<Directory />",
        "    Require all denied",
        "</Directory>",
        '<Directory "/var/www/app">',
        "    Order allow,deny",
        "    Allow from all",
        "</Directory>",
      ),
      // One address list in each set of rules: a request must be on both.
      conf(
        '<Directory "/srv/www/site">',
        "    Require ip 10.0.0.0/8",
        "    Order deny,allow",
        "    Deny from all",
        "    Allow from 192.0.2.0/24",
        "</Directory>",
      ),
    ];
    for (const text of cases) {
      expect(run(RULE, text).map((d) => d.severity)).toEqual(["warning"]);
    }
  });

  it("names the inherited Require and replaces a deny-all pair", () => {
    const text = conf(
      '<Directory "/srv/www/site">',
      "    Require all granted",
      "</Directory>",
      '<Directory "/srv/www/site/private">',
      "    Deny from all",
      "    Order Deny,Allow",
      "</Directory>",
    );
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(underlined(text, found[0]!)).toBe("Deny");
    expect(found[0]!.message).toBe(
      '"Require all granted" on line 2 still applies here, and the server checks it and the Deny and Order lines separately, so a request must pass both. Use Require lines only.',
    );
    expect(found[0]!.fixes![0]!.title).toBe(
      'Replace the two lines with "Require all denied"',
    );
    expect(found[0]!.fixes![0]!.applicability).toBe("manual");
    expect(fixed(RULE, text)).toBe(
      conf(
        '<Directory "/srv/www/site">',
        "    Require all granted",
        "</Directory>",
        '<Directory "/srv/www/site/private">',
        "    Require all denied",
        "</Directory>",
      ),
    );
  });

  it("keeps CRLF line ends intact when it removes lines", () => {
    const text = [
      '<Directory "/srv/www/site">',
      "    Order allow,deny",
      "    Allow from all",
      "    Require all granted",
      "</Directory>",
      "",
    ].join("\r\n");
    expect(fixed(RULE, text)).toBe(
      [
        '<Directory "/srv/www/site">',
        "    Require all granted",
        "</Directory>",
        "",
      ].join("\r\n"),
    );
  });

  /** One finding, and no fix with it. */
  const NO_FIX = [0];

  it("offers no fix for an inherited Require with an allow-all pair: the section needs its own Require", () => {
    expect(
      fixCounts(
        RULE,
        conf(
          "<Directory />",
          "    Require all denied",
          "</Directory>",
          '<Directory "/srv/www/site">',
          "    Order allow,deny",
          "    Allow from all",
          "</Directory>",
        ),
      ),
    ).toEqual(NO_FIX);
  });

  it("offers no fix when other old rules would take the place of the removed pair", () => {
    expect(
      fixCounts(
        RULE,
        conf(
          '<Directory "/srv/www">',
          "    Order deny,allow",
          "    Deny from 192.0.2.7",
          "</Directory>",
          '<Directory "/srv/www/site">',
          "    Order allow,deny",
          "    Allow from all",
          "    Require all granted",
          "</Directory>",
        ),
      ),
    ).toEqual(NO_FIX);
  });

  it("offers no fix when a section inside has access rules of its own", () => {
    const text = conf(
      '<Directory "/srv/www/site">',
      "    Require all granted",
      "</Directory>",
      '<Directory "/srv/www/site/private">',
      "    Order deny,allow",
      "    Deny from all",
      "</Directory>",
      '<Directory "/srv/www/site/private/open">',
      "    Require all granted",
      "</Directory>",
    );
    expect(fixCounts(RULE, text)).toEqual(NO_FIX);
    // A <Location> may match the same files.
    expect(
      fixCounts(
        RULE,
        text
          .replace(
            '<Directory "/srv/www/site/private/open">',
            '<Location "/open">',
          )
          .replace(/<\/Directory>\n$/, "</Location>\n"),
      ),
    ).toEqual(NO_FIX);
  });

  it("offers no fix in a fragment, in a template, with Satisfy, in <Limit> or for other patterns", () => {
    const pair = allowAllPair;
    // The same lines as a whole plain configuration do get the fix.
    expect(fixCounts(RULE, pair())).toEqual([1]);
    expect(fixCounts(RULE, pair(), { wholeConfig: false })).toEqual(NO_FIX);
    expect(
      fixCounts(RULE, conf("{{#each sites}}") + pair() + conf("{{/each}}")),
    ).toEqual(NO_FIX);
    expect(fixCounts(RULE, pair("    Deny from 192.0.2.7"))).toEqual(NO_FIX);
    expect(fixCounts(RULE, pair("    Use SomeMacro"))).toEqual(NO_FIX);
    expect(fixCounts(RULE, pair("    Satisfy Any"))).toEqual(NO_FIX);
    expect(run(RULE, pair("    Satisfy Any"))[0]!.message).toBe(
      'With "Satisfy Any", a request that passes the Order and Allow lines is let in and the Require lines are not checked. Use Require lines only, so the result is clear.',
    );
    // A value that is not final could be either word.
    expect(run(RULE, pair("    Satisfy ${MODE}"))[0]!.message).toBe(
      "Require is in use here together with the Order and Allow lines, and Satisfy changes how the server combines the two. Use Require lines only, so the result is clear.",
    );
    expect(
      fixCounts(
        RULE,
        conf(
          '<Directory "/srv/www/site">',
          "    <Limit GET>",
          "        Order allow,deny",
          "        Allow from all",
          "    </Limit>",
          "    Require all granted",
          "</Directory>",
        ),
      ),
    ).toEqual(NO_FIX);
  });

  it("offers no fix when the line shares its line with something else", () => {
    expect(
      fixCounts(
        RULE,
        conf(
          '<Directory "/srv/www/site">',
          "    Order allow,deny",
          "    Allow from all",
          "    Require all granted",
          "</Directory>",
        ).replace("Allow from all\n", "Allow from all \\\n\n"),
      ),
    ).toEqual(NO_FIX);
  });

  it('reports "Satisfy Any" next to Require lines alone as an error', () => {
    // httpd 2.4.67: with no Deny line the old host check passes everyone,
    // and "Require all denied", "Require ip" and "Require valid-user" all
    // answered 200.
    for (const require of [
      "Require all denied",
      "Require ip 10.0.0.0/8",
      "Require valid-user",
    ]) {
      const text = siteSection("    Satisfy Any", `    ${require}`);
      const found = run(RULE, text);
      expect(found).toHaveLength(1);
      expect(found[0]!.severity).toBe("error");
      expect(underlined(text, found[0]!)).toBe("Satisfy");
      expect(found[0]!.message).toBe(
        '"Satisfy Any" lets every request in here, because no Order, Allow or Deny line refuses anyone. The Require lines are never checked, so remove the Satisfy line.',
      );
      expect(found[0]!.fixes).toBeUndefined();
    }
    // The same in a <Location>.
    const location = conf(
      '<Location "/admin">',
      "    Satisfy any",
      "    Require all denied",
      "</Location>",
    );
    expect(run(RULE, location).map((d) => d.severity)).toEqual(["error"]);
  });

  it('keeps "Satisfy Any" a warning when the outcome is less certain', () => {
    const severityAndStart = (text: string, options?: LintOptions): string[] =>
      run(RULE, text, options).map(
        (d) => `${d.severity}: ${d.message.slice(0, 32)}`,
      );
    const alone = siteSection("    Satisfy Any", "    Require ip 10.0.0.0/8");
    // Another file may hold the Deny lines.
    expect(severityAndStart(alone, { wholeConfig: false })).toEqual([
      'warning: "Satisfy Any" lets a request in ',
    ]);
    expect(run(RULE, alone, { wholeConfig: false })[0]!.message).toBe(
      '"Satisfy Any" lets a request in as soon as the Order, Allow and Deny lines pass it, and this file has none that refuses anyone. The Require lines are then never checked, so remove the Satisfy line.',
    );
    // Old rules in a section around it may refuse some hosts.
    expect(
      severityAndStart(
        conf(
          '<Directory "/srv/www">',
          "    Deny from 192.0.2.7",
          "</Directory>",
        ) + alone,
      ),
    ).toEqual(["warning: Satisfy belongs to the old Order"]);
    // Nothing is lost when the Require lines let everyone in anyway.
    expect(
      severityAndStart(
        siteSection("    Satisfy Any", "    Require all granted"),
      ),
    ).toEqual(["warning: Satisfy belongs to the old Order"]);
    // Inside <Limit> the line holds for the listed methods only.
    expect(
      severityAndStart(
        siteSection(
          "    <Limit GET>",
          "        Satisfy Any",
          "    </Limit>",
          "    Require all denied",
        ),
      ),
    ).toEqual(["warning: Satisfy belongs to the old Order"]);
    // The address-or-password form works as its author expects.
    expect(
      severityAndStart(
        siteSection(
          "    Order deny,allow",
          "    Deny from all",
          "    Allow from 10.0.0.0/8",
          "    Satisfy Any",
          "    Require valid-user",
        ),
      ),
    ).toEqual(['warning: With "Satisfy Any", a request th']);
  });

  it('reports a section that inherits "Satisfy Any" and has only Require lines', () => {
    // httpd 2.4.67: "Satisfy Any" in the parent directory and
    // "Require all denied" in the one below it answered 200.
    const text = conf(
      '<Directory "/srv/www/site">',
      "    Satisfy Any",
      "</Directory>",
      '<Directory "/srv/www/site/private">',
      "    Require all denied",
      "</Directory>",
    );
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("error");
    expect(found[0]!.range.start.line).toBe(4);
    expect(underlined(text, found[0]!)).toBe("Require");
    expect(found[0]!.message).toBe(
      '"Satisfy Any" on line 2 also applies here, and no Order, Allow or Deny line refuses anyone, so the Require lines of this section are never checked. Remove that line, or add "Satisfy All" here.',
    );
    // Nested sections are the same.
    const nested = conf(
      '<Directory "/srv/www/site">',
      "    Satisfy Any",
      '    <Files "secret.txt">',
      "        Require all denied",
      "        Require ip 10.0.0.0/8",
      "    </Files>",
      "</Directory>",
    );
    expect(run(RULE, nested).map((d) => d.range.start.line)).toEqual([3]);
  });

  it('stays silent on an inherited "Satisfy Any" that is cancelled or harmless', () => {
    // "Satisfy All" in the section itself switches it back (403 on a server).
    expect(
      run(
        RULE,
        parent("    Satisfy Any") +
          child("    Satisfy All", "    Require all denied"),
      ),
    ).toEqual([]);
    expect(
      run(
        RULE,
        parent("    Satisfy Any") +
          child("    Satisfy Any", "    Satisfy All", "    Require all denied"),
      ),
    ).toEqual([]);
    // Everyone is let in by the Require line anyway.
    expect(
      run(RULE, parent("    Satisfy Any") + child("    Require all granted")),
    ).toEqual([]);
    // A sibling directory does not inherit the line.
    expect(
      run(
        RULE,
        parent("    Satisfy Any") +
          conf(
            '<Directory "/srv/www/other">',
            "    Require all denied",
            "</Directory>",
          ),
      ),
    ).toEqual([]);
    // Old rules around it may refuse some hosts, so the Require lines can still decide.
    expect(
      run(
        RULE,
        parent("    Order deny,allow", "    Deny from all", "    Satisfy Any") +
          child("    Require valid-user"),
      ),
    ).toEqual([]);
    // "Satisfy All" and values that are not final.
    expect(
      run(RULE, parent("    Satisfy All") + child("    Require all denied")),
    ).toEqual([]);
    expect(
      run(
        RULE,
        parent("    Satisfy ${MODE}") + child("    Require all denied"),
      ),
    ).toEqual([]);
    // Part of a configuration: the old rules may be in another file.
    expect(
      run(RULE, parent("    Satisfy Any") + child("    Require all denied"), {
        wholeConfig: false,
      }),
    ).toEqual([]);
    // A line under a condition may not be read.
    expect(
      run(
        RULE,
        parent(
          "    <IfDefine OPEN>",
          "        Satisfy Any",
          "    </IfDefine>",
        ) + child("    Require all denied"),
      ),
    ).toEqual([]);
    // Without mod_access_compat the Satisfy line does not load at all.
    expect(
      run(
        RULE,
        conf("LoadModule authz_core_module modules/mod_authz_core.so") +
          parent("    Satisfy Any") +
          child("    Require all denied"),
        { assumeModulesLoaded: false },
      ),
    ).toEqual([]);
  });

  it('takes "Satisfy All" for what it is: the default', () => {
    const section = siteSection;
    // Alone next to Require it changes nothing.
    expect(
      run(RULE, section("    Satisfy All", "    Require ip 10.0.0.0/8")),
    ).toEqual([]);
    // With old rules both sets must pass, as without the line.
    const found = run(
      RULE,
      section(
        "    Satisfy all",
        "    Order deny,allow",
        "    Deny from 192.0.2.0/24",
        "    Require ip 10.0.0.0/8",
      ),
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toBe(
      "The server checks the Order and Deny lines and the Require lines separately here, and a request must pass both. Use Require lines only.",
    );
  });

  it("offers no deny-all fix when a line that may be skipped stands in the section too", () => {
    const withExtra = denyAllPairBelowRequire;
    // Alone the pair is replaced.
    expect(fixCounts(RULE, withExtra())).toEqual([1]);
    // An Allow would be left behind next to the new Require.
    expect(
      fixCounts(
        RULE,
        withExtra(
          "    <IfDefine OFFICE>",
          "        Allow from 10.0.0.0/8",
          "    </IfDefine>",
        ),
      ),
    ).toEqual([0]);
    // A Require would become an alternative to "Require all denied".
    expect(
      fixCounts(
        RULE,
        withExtra(
          "    <IfVersion >= 2.4>",
          "        Require ip 10.0.0.0/8",
          "    </IfVersion>",
        ),
      ),
    ).toEqual([0]);
  });

  it("stays silent on a pair of blocks of which only one is read", () => {
    const text = conf(
      '<Directory "/srv/www/site">',
      "    <IfModule mod_authz_core.c>",
      "        Require all granted",
      "    </IfModule>",
      "    <IfModule !mod_authz_core.c>",
      "        Order allow,deny",
      "        Allow from all",
      "    </IfModule>",
      "</Directory>",
    );
    expect(run(RULE, text)).toEqual([]);
    // Nothing is known about the modules of a lone fragment.
    expect(
      run(RULE, text, { wholeConfig: false, assumeModulesLoaded: false }),
    ).toEqual([]);
    const byVersion = conf(
      '<Directory "/srv/www/site">',
      "    <IfVersion >= 2.4>",
      "        Require all granted",
      "    </IfVersion>",
      "    <IfVersion < 2.4>",
      "        Order allow,deny",
      "        Allow from all",
      "    </IfVersion>",
      "</Directory>",
    );
    expect(run(RULE, byVersion)).toEqual([]);
  });

  it("stays silent when mod_access_compat is not loaded", () => {
    const text = conf(
      "LoadModule authz_core_module modules/mod_authz_core.so",
      '<Directory "/srv/www/site">',
      "    Order allow,deny",
      "    Allow from all",
      "    Require all granted",
      "</Directory>",
    );
    expect(run(RULE, text, { assumeModulesLoaded: false })).toEqual([]);
    expect(run(RULE, text)).toHaveLength(1);
  });

  it("stays silent when the Require cannot be tied to the section", () => {
    expect(
      run(
        RULE,
        conf(
          '<Location "/site">',
          "    Require all granted",
          "</Location>",
          '<Directory "/srv/www/site">',
          "    Order deny,allow",
          "    Deny from all",
          "</Directory>",
        ),
      ),
    ).toEqual([]);
  });

  it("stays silent in a template whose blocks keep the two kinds apart", () => {
    const text = conf(
      '<Directory "/srv/www/site">',
      "    {{#if legacy}}",
      "    Order allow,deny",
      "    Allow from all",
      "    {{else}}",
      "    Require all granted",
      "    {{/if}}",
      "</Directory>",
    );
    expect(run(RULE, text)).toEqual([]);
  });

  it("can be switched off", () => {
    const text = conf("Order allow,deny", "Require all granted");
    expect(run(RULE, text, { fileKind: "htaccess" })).toHaveLength(1);
    expect(
      run(RULE, text, { fileKind: "htaccess", rules: { [RULE]: "off" } }),
    ).toEqual([]);
  });
});

describe("require-all-granted-with-others", () => {
  const RULE = "require-all-granted-with-others";

  it('underlines "all granted" and says what happens', () => {
    const text = conf(
      '<Directory "/srv/www/admin">',
      "    Require ip 10.0.0.0/8",
      "    Require  all   granted",
      "    Require valid-user",
      "</Directory>",
    );
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.range.start).toMatchObject({ line: 2, character: 13 });
    expect(underlined(text, found[0]!)).toBe("all   granted");
    expect(found[0]!.message).toBe(
      'Require lines in one section are alternatives, so "Require all granted" lets every request in and the other conditions have no effect. Put them in <RequireAll>, or remove this line.',
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("looks at each <RequireAny> by itself", () => {
    const text = conf(
      '<Directory "/srv/www/admin">',
      "    <RequireAll>",
      "        <RequireAny>",
      "            Require all granted",
      "            Require host example.org",
      "        </RequireAny>",
      "        Require all granted",
      "        Require ip 10.0.0.0/8",
      "    </RequireAll>",
      "</Directory>",
    );
    const found = run(RULE, text);
    expect(found.map((d) => d.range.start.line)).toEqual([3]);
    expect(found[0]!.message).toBe(
      'One match is enough inside <RequireAny>, so "Require all granted" lets every request in and the other conditions have no effect. Put them in <RequireAll>, or remove this line.',
    );
  });

  it("does not count a repeated line, a negated line or a line in <Limit> as another condition", () => {
    const section = adminSection;
    expect(
      run(RULE, section("Require all granted", "Require all granted")),
    ).toEqual([]);
    expect(
      run(
        RULE,
        section(
          "Require all granted",
          "<Limit PUT>",
          "Require ip 10.0.0.0/8",
          "</Limit>",
        ),
      ),
    ).toEqual([]);
    expect(
      run(
        RULE,
        section(
          "<RequireAll>",
          "Require all granted",
          "Require not ip 192.0.2.66",
          "</RequireAll>",
        ),
      ),
    ).toEqual([]);
  });

  it("reports lines of one conditional block, not lines of two blocks", () => {
    const together = conf(
      "<IfDefine OPEN>",
      "    Require all granted",
      "    Require ip 10.0.0.0/8",
      "</IfDefine>",
    );
    expect(run(RULE, together, { fileKind: "htaccess" })).toHaveLength(1);
    const apart = conf(
      "<IfDefine OPEN>",
      "    Require all granted",
      "</IfDefine>",
      "Require ip 10.0.0.0/8",
    );
    expect(run(RULE, apart, { fileKind: "htaccess" })).toEqual([]);
  });

  it("stays silent when template blocks decide which line is rendered", () => {
    const text = conf(
      '<Location "/app">',
      "    {{#allowFrom}}",
      "    Require ip {{.}}",
      "    {{/allowFrom}}",
      "    {{^allowFrom}}",
      "    Require all granted",
      "    {{/allowFrom}}",
      "</Location>",
    );
    expect(run(RULE, text)).toEqual([]);
    const sameBlock = conf(
      "{{#each sites}}",
      '<Location "/app">',
      "    Require all granted",
      "    Require ip 10.0.0.0/8",
      "</Location>",
      "{{/each}}",
    );
    expect(run(RULE, sameBlock)).toHaveLength(1);
  });

  it("can be switched off", () => {
    const text = conf("Require all granted", "Require ip 10.0.0.0/8");
    expect(run(RULE, text, { fileKind: "htaccess" })).toHaveLength(1);
    expect(
      run(RULE, text, { fileKind: "htaccess", rules: { [RULE]: "off" } }),
    ).toEqual([]);
  });
});

/** A macro named Common with the given lines as its body. */
const macro = (...body: string[]): string =>
  conf("<Macro Common>", ...body, "</Macro>");

describe("require-user-without-authtype", () => {
  const RULE = "require-user-without-authtype";
  const section = privateSection;

  it("underlines the provider and says what the server answers", () => {
    const text = section("    Require valid-user");
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    // Every request is answered 500: the same harm, and so the same level,
    // as an https backend without SSLProxyEngine.
    expect(found[0]!.severity).toBe("error");
    expect(found[0]!.range.start).toMatchObject({ line: 1, character: 12 });
    expect(underlined(text, found[0]!)).toBe("valid-user");
    expect(found[0]!.message).toBe(
      '"Require valid-user" needs a logged-in user, but no AuthType applies here, so the server answers 500 (AH00027) and never asks for a password. Add AuthType and its settings to this section.',
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("reports one line per section", () => {
    const text = section(
      "    <RequireAny>",
      "        Require user alice",
      "        Require group admins",
      "    </RequireAny>",
    );
    const found = run(RULE, text);
    expect(found.map((d) => underlined(text, d))).toEqual(["user"]);
  });

  it("names the AuthType None line that switches authentication off", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "    AuthType Basic",
      "</Directory>",
      '<Directory "/srv/www/private">',
      "    AuthType none",
      "    Require user alice",
      "</Directory>",
    );
    expect(run(RULE, text)[0]!.message).toBe(
      '"Require user alice" needs a logged-in user, but "AuthType none" on line 5 switches authentication off here, so the server answers 500 (AH00027) and never asks for a password. Set another AuthType here, or remove the Require line.',
    );
  });

  it("reports one line per section, the first that needs a user", () => {
    const text = section(
      "    <RequireAny>",
      "        Require ip 10.0.0.0/8",
      "        Require ldap-group cn=admins",
      "        Require valid-user",
      "    </RequireAny>",
    );
    const found = run(RULE, text);
    expect(found.map((d) => underlined(text, d))).toEqual(["ldap-group"]);
    expect(found[0]!.severity).toBe("error");
  });

  it('looks past an "AuthType None" that may not be read with the Require', () => {
    // Skipped or not, no AuthType applies.
    const maybe = section(
      "    <IfDefine OPEN>",
      "        AuthType None",
      "    </IfDefine>",
      "    Require valid-user",
    );
    expect(run(RULE, maybe)[0]!.message).toBe(
      '"Require valid-user" needs a logged-in user, but no AuthType applies here, so the server answers 500 (AH00027) and never asks for a password. Add AuthType and its settings to this section.',
    );
    // Read together with the Require, it is the line that switches it off.
    const together = section(
      "    <IfDefine OPEN>",
      "        AuthType None",
      "        Require valid-user",
      "    </IfDefine>",
    );
    expect(run(RULE, together)[0]!.message).toContain(
      '"AuthType None" on line 3 switches authentication off here',
    );
    // The real type further out still counts.
    const inherited = conf(
      '<Directory "/srv/www">',
      "    AuthType Basic",
      "</Directory>",
      maybe,
    );
    expect(run(RULE, inherited)).toEqual([]);
  });

  it('does not take the "AuthType None" of another template block for the one that applies', () => {
    const template = section(
      "    AuthType Basic",
      '    AuthName "Private"',
      "    {{#if open}}",
      "    AuthType None",
      "    Require all granted",
      "    {{else}}",
      "    Require valid-user",
      "    {{/if}}",
    );
    expect(run(RULE, template, { templates: true })).toEqual([]);
    // In one block the two are rendered together.
    const oneBlock = section(
      "    {{#if open}}",
      "    AuthType None",
      "    Require valid-user",
      "    {{/if}}",
    );
    expect(run(RULE, oneBlock, { templates: true })).toHaveLength(1);
  });

  it("is a note in a fragment and in a .htaccess file", () => {
    const text = section("    Require valid-user");
    const fragment = run(RULE, text, { wholeConfig: false });
    expect(fragment).toHaveLength(1);
    expect(fragment[0]!.severity).toBe("information");
    expect(fragment[0]!.message).toBe(
      '"Require valid-user" needs a logged-in user, and without an AuthType the server answers 500 (AH00027) and never asks for a password. This file sets none, so add one unless another file does.',
    );
    const htaccess = run(RULE, "Require valid-user\n", {
      fileKind: "htaccess",
    });
    expect(htaccess.map((d) => d.severity)).toEqual(["information"]);
  });

  it("is a note when a .htaccess file may set the AuthType", () => {
    const found = run(
      RULE,
      section("    AllowOverride AuthConfig", "    Require valid-user"),
    );
    expect(found[0]!.severity).toBe("information");
    expect(found[0]!.message).toBe(
      '"Require valid-user" needs a logged-in user, and without an AuthType the server answers 500 (AH00027) and never asks for a password. None applies here, so add one unless a .htaccess file does.',
    );
    expect(
      run(
        RULE,
        section("    AllowOverride FileInfo", "    Require valid-user"),
      )[0]!.severity,
    ).toBe("error");
  });

  it("warns for every provider that was seen to answer 500 without a user", () => {
    // httpd 2.4.67, no AuthType anywhere: each of these gave 500 with AH00027.
    for (const provider of [
      "valid-user",
      "user alice",
      "group staff",
      "dbm-group staff",
      "dbm-file-group",
      "dbd-group staff",
      "dbd-login",
      "dbd-logout",
      "file-owner",
      "file-group",
      "ldap-user alice",
      "ldap-group cn=admins,dc=example,dc=com",
      "ldap-dn cn=alice,dc=example,dc=com",
      "ldap-attribute employeeType=active",
      "ldap-filter (objectClass=person)",
    ]) {
      const found = run(RULE, section(`    Require ${provider}`));
      // The provider is in the list so that a failure names it.
      expect([provider, ...found.map((d) => d.severity)]).toEqual([
        provider,
        "error",
      ]);
    }
  });

  it("leaves ldap-search alone, which needs no user", () => {
    // The same server answered 403, not 500.
    expect(
      run(RULE, section("    Require ldap-search (cn=%{REMOTE_USER})")),
    ).toEqual([]);
  });

  it("follows the severity the user sets", () => {
    const found = run(RULE, section("    Require valid-user"), {
      wholeConfig: false,
      rules: { [RULE]: "error" },
    });
    expect(found.map((d) => d.severity)).toEqual(["error"]);
    expect(
      run(RULE, section("    Require valid-user"), {
        rules: { [RULE]: "off" },
      }),
    ).toEqual([]);
  });

  it("stays silent when an AuthType may reach the section another way", () => {
    // A value that is not final.
    expect(
      run(RULE, section("    AuthType ${AUTH}", "    Require valid-user")),
    ).toEqual([]);
    // A file or a macro pulled into the section.
    expect(
      run(
        RULE,
        section("    Include conf/auth.conf", "    Require valid-user"),
      ),
    ).toEqual([]);
    expect(
      run(RULE, section("    Use BasicAuth", "    Require valid-user")),
    ).toEqual([]);
    // A <Files> section elsewhere may match the same files.
    expect(
      run(
        RULE,
        section("    Require valid-user") +
          conf('<Files "*.php">', "    AuthType Basic", "</Files>"),
      ),
    ).toEqual([]);
    // A template line that is filled with text.
    expect(
      run(
        RULE,
        conf("{{#if auth}}", "{{/if}}") +
          section("    {{> auth}}", "    Require valid-user"),
      ),
    ).toEqual([]);
    // A module that sets the user name without an AuthType.
    expect(
      run(
        RULE,
        section("    SSLUserName SSL_CLIENT_S_DN_CN", "    Require valid-user"),
      ),
    ).toEqual([]);
  });

  it("does not take an AuthType of a section inside as cover", () => {
    const text = section(
      '    <Files "*.php">',
      "        AuthType Basic",
      "    </Files>",
      "    Require valid-user",
    );
    expect(run(RULE, text)).toHaveLength(1);
  });

  it("leaves a macro use elsewhere as a reason for a note only", () => {
    const text = conf("Use Common") + section("    Require valid-user");
    expect(run(RULE, text).map((d) => d.severity)).toEqual(["information"]);
  });

  it("reads the body of a macro that is in view", () => {
    // The body has no AuthType: the macro changes nothing.
    const plain = macro("    ServerSignature Off");
    expect(
      run(RULE, plain + conf("Use Common") + section("    Require valid-user")),
    ).toMatchObject([{ severity: "error" }]);
    expect(
      run(RULE, plain + section("    Use Common", "    Require valid-user")),
    ).toMatchObject([{ severity: "error" }]);
    // The body brings the AuthType to the section.
    const auth = macro("    AuthType Basic", "    AuthName site");
    expect(
      run(RULE, auth + section("    Use Common", "    Require valid-user")),
    ).toEqual([]);
  });

  it("ignores negated lines and providers that need no user", () => {
    expect(
      run(
        RULE,
        section(
          "    <RequireAll>",
          "        Require not user mallory",
          "        Require ip 10.0.0.0/8",
          "    </RequireAll>",
        ),
      ),
    ).toEqual([]);
  });
});

describe("the access rules on a large file", () => {
  it("stay fast on 5,000 lines", () => {
    const text = Array.from({ length: 420 }, (_, i) => accessBlock(i)).join("");
    expect(text.split("\n").length).toBeGreaterThan(5000);
    const rules = [
      "limit-leaves-methods-open",
      "limit-method-spelling",
      "access-compat-mixed-with-require",
      "require-all-granted-with-others",
      "require-user-without-authtype",
    ];
    const started = cpuMs();
    const result = lint(text, WHOLE);
    const elapsed = cpuMs() - started;
    expect(result.failures).toEqual([]);
    const mine = result.diagnostics.filter((d) => rules.includes(d.rule));
    expect(mine.length).toBeGreaterThanOrEqual(420 * 3);
    // All rules of the tool ran, so this bound is generous for five of them.
    expect(elapsed).toBeLessThan(5000);
  });
});
