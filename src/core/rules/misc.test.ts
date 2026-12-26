import { describe, expect, it } from "vitest";
import { conf } from "../analysis/test-support.ts";
import type { Diagnostic, Fix } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";
import { allRules } from "./index.ts";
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

/** An ExpiresDefault line between two other lines of the same section. */
const aroundExpiresDefault = (first: string, second: string): string =>
  conf(first, 'ExpiresDefault "access plus 1 hour"', second);

/** An ExpiresDefault line below an "ExpiresActive Off" that is read only with -D DEV. */
const belowOffForDev = (...before: string[]): string =>
  conf(
    ...before,
    "<IfDefine DEV>",
    "    ExpiresActive Off",
    "</IfDefine>",
    'ExpiresDefault "access plus 1 hour"',
  );

const staticSection = (...lines: string[]): string =>
  conf('<Directory "/srv/www/static">', ...lines, "</Directory>");

/** A Substitute rule below the LoadModule lines of the given modules. */
const substituteWithModules = (...modules: string[]): string =>
  conf(
    ...modules.map((m) => `LoadModule ${m}_module modules/mod_${m}.so`),
    'Substitute "s/foo/bar/ni"',
  );

/** A <Location> with one line above its Substitute rule. */
const substituteBelow = (line: string): string =>
  conf('<Location "/app">', line, 'Substitute "s/a/b/"', "</Location>");

/** Thirteen lines that give every rule of this group something to look at. */
const siteBlock = (i: number): string =>
  conf(
    "<VirtualHost *:80>",
    `    ServerName site${i}.example.com`,
    `    CustomLog "logs/site${i}_log" timed`,
    "    ErrorDocument 404 notfound.html",
    '    <Directory "${ROOT}/site">',
    '        ExpiresDefault "access plus 1 month"',
    '        Substitute "s|__ID__|%{UNIQUE_ID}e|"',
    "    </Directory>",
    '    <Location "/app">',
    "        ExpiresActive On",
    "        SetOutputFilter SUBSTITUTE",
    "    </Location>",
    "</VirtualHost>",
  );

describe("customlog-undefined-nickname", () => {
  const RULE = "customlog-undefined-nickname";
  const COMMON = 'LogFormat "%h %l %u %t \\"%r\\" %>s %b" common';

  it("underlines the nickname and says what is written to the log", () => {
    const text = conf('CustomLog "logs/access_log" combined');
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.range.start).toMatchObject({ line: 0, character: 28 });
    expect(underlined(text, found[0]!)).toBe("combined");
    expect(found[0]!.message).toBe(
      'No LogFormat defines the nickname "combined", so the server writes the text "combined" on every log line. Define it with LogFormat, or fix the name.',
    );
    expect(found[0]!.fixes).toBeUndefined();
    expect(found[0]!.url).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_log_config.html#customlog",
    );
  });

  it("points at a nickname that is nearly the same", () => {
    const text = conf(COMMON, 'CustomLog "logs/access_log" comon');
    expect(run(RULE, text)[0]!.message).toBe(
      'No LogFormat defines the nickname "comon", so the server writes the text "comon" on every log line. Did you mean "common"?',
    );
  });

  it("accepts a nickname defined anywhere, also in a section that may be skipped", () => {
    const later = conf(
      "<VirtualHost *:80>",
      '    CustomLog "logs/a_log" timed',
      "</VirtualHost>",
      "<IfModule logio_module>",
      '    LogFormat "%h %t %D" timed',
      "</IfModule>",
    );
    expect(run(RULE, later)).toEqual([]);
  });

  it("is a note in a fragment, and silent there for the usual names", () => {
    const text = conf(
      'CustomLog "logs/a_log" combined',
      'CustomLog "logs/b_log" vhost_combined',
      'CustomLog "logs/c_log" timed',
    );
    const found = run(RULE, text, { wholeConfig: false });
    expect(found.map((d) => underlined(text, d))).toEqual(["timed"]);
    expect(found[0]!.severity).toBe("information");
    expect(found[0]!.message).toBe(
      'No LogFormat in this file defines the nickname "timed", and if no other file does, the server writes the text "timed" on every log line. Define it with LogFormat, or fix the name.',
    );
    // Seen as a whole configuration, all three are missing.
    expect(run(RULE, text)).toHaveLength(3);
  });

  it("stays silent on formats, text, and values that are not final", () => {
    const text = conf(
      'CustomLog "logs/a_log" "%h %l %u"',
      'CustomLog "logs/b_log" "request done"',
      'CustomLog "logs/c_log" ${LOG_FORMAT}',
      'CustomLog "logs/d_log" @format@',
      'CustomLog "logs/e_log"',
    );
    expect(run(RULE, text)).toEqual([]);
    const template = conf(
      "{{#each sites}}",
      'CustomLog "logs/{{name}}_log" {{format}}',
      "{{/each}}",
    );
    expect(run(RULE, template)).toEqual([]);
  });

  it("stays silent when a LogFormat nickname is not final, or a template line may define one", () => {
    expect(
      run(RULE, conf('LogFormat "%h" ${NICK}', 'CustomLog "logs/a_log" timed')),
    ).toEqual([]);
    expect(
      run(
        RULE,
        conf(
          "{{#if x}}",
          "{{/if}}",
          "{{> formats}}",
          'CustomLog "logs/a_log" timed',
        ),
      ),
    ).toEqual([]);
  });

  it("stays silent when mod_log_config is not loaded", () => {
    const text = conf(
      "LoadModule headers_module modules/mod_headers.so",
      'CustomLog "logs/a_log" timed',
    );
    expect(run(RULE, text, { assumeModulesLoaded: false })).toEqual([]);
    expect(run(RULE, text)).toHaveLength(1);
  });

  it("can be switched off", () => {
    const text = conf('CustomLog "logs/a_log" timed');
    expect(run(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
  });
});

describe("errordocument-text-looks-like-path", () => {
  const RULE = "errordocument-text-looks-like-path";

  it("underlines the argument and adds the slash", () => {
    const text = conf("ErrorDocument 404 notfound.html");
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.range.start).toMatchObject({ line: 0, character: 18 });
    expect(underlined(text, found[0]!)).toBe("notfound.html");
    expect(found[0]!.message).toBe(
      'Without a leading "/" the server sends the text "notfound.html" as the error page. Write "/notfound.html" to serve the file.',
    );
    expect(found[0]!.fixes![0]!.title).toBe('Add the leading "/"');
    // The error page changes from a text to a file, which may not be there.
    expect(found[0]!.fixes![0]!.applicability).toBe("manual");
    expect(fixed(RULE, text)).toBe(conf("ErrorDocument 404 /notfound.html"));
  });

  it("puts the slash inside the quotes", () => {
    const text = conf('ErrorDocument 500 "errors/500.html"');
    expect(underlined(text, run(RULE, text)[0]!)).toBe('"errors/500.html"');
    expect(fixed(RULE, text)).toBe(
      conf('ErrorDocument 500 "/errors/500.html"'),
    );
  });

  it("puts the slash in the right place when the text has an escape", () => {
    const text = conf('ErrorDocument 404 "errors\\\\404.html"');
    expect(fixed(RULE, text)).toBe(
      conf('ErrorDocument 404 "/errors\\\\404.html"'),
    );
  });

  it('turns "./page" into "/page"', () => {
    const text = conf("ErrorDocument 404 ./notfound.html");
    const found = run(RULE, text);
    expect(found[0]!.message).toBe(
      'Without a leading "/" the server sends the text "./notfound.html" as the error page. Write "/notfound.html" to serve the file.',
    );
    expect(found[0]!.fixes![0]!.title).toBe('Write "/notfound.html"');
    expect(found[0]!.fixes![0]!.applicability).toBe("manual");
    expect(fixed(RULE, text)).toBe(conf("ErrorDocument 404 /notfound.html"));
    expect(fixed(RULE, conf('ErrorDocument 404 "./a/b.html"'))).toBe(
      conf('ErrorDocument 404 "/a/b.html"'),
    );
  });

  it('offers no fix for "../", where the page cannot be told', () => {
    const found = run(RULE, conf("ErrorDocument 404 ../errors/404.html"));
    expect(found).toHaveLength(1);
    expect(found[0]!.fixes).toBeUndefined();
    expect(found[0]!.message).toBe(
      'Without a leading "/" the server sends the text "../errors/404.html" as the error page. Write the URL path of the page, starting with "/".',
    );
  });

  it("works in a .htaccess file and in a fragment", () => {
    const text = conf("ErrorDocument 403 forbidden.php");
    expect(
      run(RULE, text, { fileKind: "htaccess", wholeConfig: false }).map(
        (d) => d.severity,
      ),
    ).toEqual(["warning"]);
  });

  it("stays silent on paths, URLs, messages and values that are not final", () => {
    const text = conf(
      "ErrorDocument 404 /notfound.html",
      "ErrorDocument 404 http://example.com/notfound.html",
      "ErrorDocument 404 https://example.com/notfound.html",
      'ErrorDocument 503 "Down for maintenance."',
      'ErrorDocument 404 "See index.html for more"',
      "ErrorDocument 404 default",
      "ErrorDocument 410 Gone",
      "ErrorDocument 404 %{REQUEST_URI}.html",
      "ErrorDocument 404 ${PAGES}/404.html",
      "ErrorDocument 404 {{page}}.html",
      "ErrorDocument 404",
    );
    expect(run(RULE, text)).toEqual([]);
  });

  it("can be switched off", () => {
    const text = conf("ErrorDocument 404 notfound.html");
    expect(run(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
  });
});

describe("expires-without-active", () => {
  const RULE = "expires-without-active";

  it("reports the first line of each section and adds the switch above it", () => {
    const text = conf(
      'ExpiresByType image/png "access plus 1 year"',
      'ExpiresDefault "access plus 1 day"',
      '<Directory "/srv/www/static">',
      '    ExpiresDefault "access plus 1 month"',
      "</Directory>",
    );
    const found = run(RULE, text);
    expect(found.map((d) => d.range.start.line)).toEqual([0, 3]);
    expect(found[1]!.severity).toBe("warning");
    expect(found[1]!.range.start).toMatchObject({ line: 3, character: 4 });
    expect(underlined(text, found[1]!)).toBe("ExpiresDefault");
    expect(found[1]!.message).toBe(
      'ExpiresActive is not On here, so the server adds no Expires or Cache-Control header and this line does nothing. Add "ExpiresActive On".',
    );
    expect(found[1]!.fixes![0]!.title).toBe(
      'Add "ExpiresActive On" above this line',
    );
    // The line makes the server send headers it did not send before, so a
    // person chooses it: httpd accepts the file as it is.
    expect(found[1]!.fixes![0]!.applicability).toBe("manual");
    expect(applyFix(text, found[1]!.fixes![0]!)).toBe(
      conf(
        'ExpiresByType image/png "access plus 1 year"',
        'ExpiresDefault "access plus 1 day"',
        '<Directory "/srv/www/static">',
        "    ExpiresActive On",
        '    ExpiresDefault "access plus 1 month"',
        "</Directory>",
      ),
    );
    expect(applyFix(text, found[0]!.fixes![0]!)).toMatch(
      /^ExpiresActive On\nExpiresByType /,
    );
  });

  it("keeps tabs and CRLF line ends in the added line", () => {
    const text = [
      '<Directory "/srv/www/static">',
      '\tExpiresDefault "access plus 1 month"',
      "</Directory>",
      "",
    ].join("\r\n");
    expect(fixed(RULE, text)).toBe(
      [
        '<Directory "/srv/www/static">',
        "\tExpiresActive On",
        '\tExpiresDefault "access plus 1 month"',
        "</Directory>",
        "",
      ].join("\r\n"),
    );
  });

  it("names the line that switches it off, and then offers no fix", () => {
    const text = conf(
      "ExpiresActive Off",
      '<Directory "/srv/www/static">',
      '    ExpiresDefault "access plus 1 hour"',
      "</Directory>",
    );
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toBe(
      '"ExpiresActive Off" on line 1 applies here, so the server adds no Expires or Cache-Control header and this line does nothing. Set ExpiresActive to On.',
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("does not let an Off that may be skipped decide", () => {
    const withOff = belowOffForDev;
    // Without -D DEV the On line applies.
    expect(run(RULE, withOff("ExpiresActive On"))).toEqual([]);
    // With no On line the rule does nothing either way. The fix is left
    // out: the Off line may be read too.
    const found = run(RULE, withOff());
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toBe(
      'ExpiresActive is not On here, so the server adds no Expires or Cache-Control header and this line does nothing. Add "ExpiresActive On".',
    );
    expect(found[0]!.fixes).toBeUndefined();
    // An Off in the same block as the line is read whenever the line is.
    const together = conf(
      "ExpiresActive On",
      "<IfDefine DEV>",
      "    ExpiresActive Off",
      '    ExpiresDefault "access plus 1 hour"',
      "</IfDefine>",
    );
    expect(run(RULE, together)[0]!.message).toContain(
      '"ExpiresActive Off" on line 3 applies here',
    );
  });

  it("does not take the Off of another template block for the one that applies", () => {
    const text = conf(
      "ExpiresActive On",
      "{{#if dev}}",
      "ExpiresActive Off",
      "{{/if}}",
      'ExpiresDefault "access plus 1 hour"',
    );
    expect(run(RULE, text, { templates: true })).toEqual([]);
  });

  it("offers no fix in a template with blocks, where the new line may be repeated", () => {
    const text = conf(
      "{{#each types}}",
      'ExpiresByType {{mime}} "access plus 1 year"',
      "{{/each}}",
    );
    const found = run(RULE, text, { templates: true });
    expect(found).toHaveLength(1);
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("lets the last ExpiresActive line of a section decide", () => {
    const lines = aroundExpiresDefault;
    expect(run(RULE, lines("ExpiresActive Off", "ExpiresActive On"))).toEqual(
      [],
    );
    expect(
      run(RULE, lines("ExpiresActive On", "ExpiresActive Off")),
    ).toHaveLength(1);
  });

  it("stays silent when a section that inherits the line switches it on", () => {
    const inVirtualHost = conf(
      'ExpiresDefault "access plus 1 hour"',
      "<VirtualHost *:80>",
      "    ExpiresActive On",
      "</VirtualHost>",
    );
    expect(run(RULE, inVirtualHost)).toEqual([]);
    const inFiles = conf(
      '<Directory "/srv/www/static">',
      '    ExpiresDefault "access plus 1 hour"',
      "</Directory>",
      '<FilesMatch "\\.png$">',
      "    ExpiresActive On",
      "</FilesMatch>",
    );
    expect(run(RULE, inFiles)).toEqual([]);
  });

  it("does not take another virtual host or a sibling directory as cover", () => {
    const text = conf(
      "<VirtualHost *:80>",
      '    ExpiresDefault "access plus 1 hour"',
      "</VirtualHost>",
      "<VirtualHost *:81>",
      "    ExpiresActive On",
      "</VirtualHost>",
    );
    expect(run(RULE, text)).toHaveLength(1);
  });

  it("is a note without a fix in a fragment and in a .htaccess file", () => {
    const text = conf('ExpiresDefault "access plus 1 hour"');
    for (const options of [
      { wholeConfig: false },
      { fileKind: "htaccess" as const },
    ]) {
      const found = run(RULE, text, options);
      expect(found).toHaveLength(1);
      expect(found[0]!.severity).toBe("information");
      expect(found[0]!.fixes).toBeUndefined();
      expect(found[0]!.message).toBe(
        'This file does not set "ExpiresActive On" for this line, and without it the server adds no Expires or Cache-Control header and this line does nothing. Add it unless another file does.',
      );
    }
  });

  it("stays silent when the switch is not final or the module is not loaded", () => {
    expect(
      run(
        RULE,
        conf("ExpiresActive ${EXPIRES}", 'ExpiresDefault "access plus 1 hour"'),
      ),
    ).toEqual([]);
    expect(
      run(
        RULE,
        conf(
          "{{#if x}}",
          "{{/if}}",
          "ExpiresActive {{expires}}",
          'ExpiresDefault "access plus 1 hour"',
        ),
      ),
    ).toEqual([]);
    expect(
      run(
        RULE,
        conf(
          "LoadModule headers_module modules/mod_headers.so",
          'ExpiresDefault "access plus 1 hour"',
        ),
        { assumeModulesLoaded: false },
      ),
    ).toEqual([]);
  });

  it("stays silent when a macro in use may switch it on", () => {
    const macro = conf("<Macro Caching>", "    ExpiresActive On", "</Macro>");
    const section = staticSection;
    const line = '    ExpiresDefault "access plus 1 hour"';
    expect(run(RULE, macro + section("    Use Caching", line))).toEqual([]);
    // A macro that is never used switches nothing on.
    expect(run(RULE, macro + section(line))).toHaveLength(1);
  });

  it("offers no fix when the line does not start its line", () => {
    const text = conf(
      "{{#if cache}}",
      "{{/if}}",
      '{{#each types}}ExpiresDefault "access plus 1 hour"',
      "{{/each}}",
    );
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("can be switched off", () => {
    const text = conf('ExpiresDefault "access plus 1 hour"');
    expect(run(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
  });
});

describe("substitute-without-filter", () => {
  const RULE = "substitute-without-filter";

  it("reports the first rule of a section and adds the filter line", () => {
    const text = conf(
      '<Location "/app">',
      '    Substitute "s|http://old.example.com|https://new.example.com|n"',
      '    Substitute "s/foo/bar/ni"',
      "</Location>",
    );
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.range.start).toMatchObject({ line: 1, character: 4 });
    expect(underlined(text, found[0]!)).toBe("Substitute");
    expect(found[0]!.message).toBe(
      'No directive switches the SUBSTITUTE filter on here, so the server never applies this rule. Add "AddOutputFilterByType SUBSTITUTE text/html" or "SetOutputFilter SUBSTITUTE".',
    );
    expect(found[0]!.fixes![0]!.title).toBe(
      'Add "AddOutputFilterByType SUBSTITUTE text/html" above this line',
    );
    // Which content types to filter is for a person to choose.
    expect(found[0]!.fixes![0]!.applicability).toBe("manual");
    expect(fixed(RULE, text)).toBe(
      conf(
        '<Location "/app">',
        "    AddOutputFilterByType SUBSTITUTE text/html",
        '    Substitute "s|http://old.example.com|https://new.example.com|n"',
        '    Substitute "s/foo/bar/ni"',
        "</Location>",
      ),
    );
  });

  it("offers no fix in a template with blocks", () => {
    const text = conf(
      "{{#each sites}}",
      '<Location "/{{path}}">',
      '    Substitute "s/foo/bar/ni"',
      "</Location>",
      "{{/each}}",
    );
    const found = run(RULE, text, { templates: true });
    expect(found).toHaveLength(1);
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("offers the fix only when mod_filter is loaded", () => {
    const text = substituteWithModules;
    const without = run(RULE, text("substitute"), {
      assumeModulesLoaded: false,
    });
    expect(without).toHaveLength(1);
    expect(without[0]!.fixes).toBeUndefined();
    const withFilter = run(RULE, text("substitute", "filter"), {
      assumeModulesLoaded: false,
    });
    expect(withFilter[0]!.fixes).toHaveLength(1);
    // Without mod_substitute the line does not load, which is not this rule's business.
    expect(run(RULE, text("filter"), { assumeModulesLoaded: false })).toEqual(
      [],
    );
  });

  it("accepts every directive that can switch the filter on, in any case", () => {
    const withSwitch = substituteBelow;
    const switches = [
      "SetOutputFilter SUBSTITUTE",
      "SetOutputFilter INCLUDES;substitute",
      "AddOutputFilter Substitute html",
      "AddOutputFilterByType SUBSTITUTE text/html",
      'FilterProvider rewrite SUBSTITUTE "%{CONTENT_TYPE} =~ m#^text/#"',
      "SetOutputFilter ${FILTERS}",
    ];
    // The lines that are still reported, so a failure names them.
    const reported = switches.filter(
      (line) => run(RULE, withSwitch(line)).length > 0,
    );
    expect(reported).toEqual([]);
    expect(run(RULE, withSwitch("SetOutputFilter DEFLATE"))).toHaveLength(1);
  });

  it("looks at enclosing sections and at sections that inherit the rule", () => {
    const serverLevel = conf(
      "AddOutputFilterByType SUBSTITUTE text/html",
      "<VirtualHost *:80>",
      '    <Directory "/srv/www/b">',
      '        Substitute "s/foo/bar/ni"',
      "    </Directory>",
      "</VirtualHost>",
    );
    expect(run(RULE, serverLevel)).toEqual([]);
    const inherited = conf(
      'Substitute "s/foo/bar/ni"',
      '<Location "/app">',
      "    SetOutputFilter SUBSTITUTE",
      "</Location>",
    );
    expect(run(RULE, inherited)).toEqual([]);
    const sibling = conf(
      '<Directory "/srv/www/a">',
      "    SetOutputFilter SUBSTITUTE",
      "</Directory>",
      '<Directory "/srv/www/b">',
      '    Substitute "s/foo/bar/ni"',
      "</Directory>",
    );
    expect(run(RULE, sibling)).toHaveLength(1);
  });

  it("stays silent when a macro in use may switch the filter on", () => {
    const text = conf(
      "<Macro Rewriting>",
      "    SetOutputFilter SUBSTITUTE",
      "</Macro>",
      '<Location "/app">',
      "    Use Rewriting",
      '    Substitute "s/foo/bar/ni"',
      "</Location>",
    );
    expect(run(RULE, text)).toEqual([]);
    expect(run(RULE, text.replace("    Use Rewriting\n", ""))).toHaveLength(1);
  });

  it("is a note without a fix in a fragment and in a .htaccess file", () => {
    const text = conf('Substitute "s/foo/bar/ni"');
    for (const options of [
      { wholeConfig: false },
      { fileKind: "htaccess" as const },
    ]) {
      const found = run(RULE, text, options);
      expect(found).toHaveLength(1);
      expect(found[0]!.severity).toBe("information");
      expect(found[0]!.fixes).toBeUndefined();
      expect(found[0]!.message).toBe(
        'Nothing in this file switches the SUBSTITUTE filter on for this rule, and without that the server never applies it. Add "AddOutputFilterByType SUBSTITUTE text/html" unless another file does.',
      );
    }
  });

  it("can be switched off", () => {
    const text = conf('Substitute "s/foo/bar/ni"');
    expect(run(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
  });
});

describe("substitute-variable-not-expanded", () => {
  const RULE = "substitute-variable-not-expanded";

  it("underlines the %{...} of the replacement", () => {
    const text = conf('Substitute "s|__NONCE__|nonce-%{CSP_NONCE}e|n"');
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.range.start).toMatchObject({ line: 0, character: 30 });
    expect(underlined(text, found[0]!)).toBe("%{CSP_NONCE}e");
    expect(found[0]!.message).toBe(
      'Substitute does not fill in "%{CSP_NONCE}e": the server puts that text into the page as it is. To print a variable in a page, use a server-side include, <!--#echo var="CSP_NONCE" -->.',
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("reads the delimiter from the rule", () => {
    const text = conf("Substitute s#/%{a}#%{REMOTE_USER}e#");
    expect(run(RULE, text).map((d) => underlined(text, d))).toEqual([
      "%{REMOTE_USER}e",
    ]);
  });

  it("names no include of its own for a name that is not a plain variable", () => {
    const text = conf('Substitute "s/@HOST@/%{ENV:SITE}/"');
    expect(run(RULE, text)[0]!.message).toBe(
      'Substitute does not fill in "%{ENV:SITE}": the server puts that text into the page as it is. Use a server-side include to print a variable in a page.',
    );
  });

  it("underlines the %{...} also when the rule has escaped quotes", () => {
    const text = conf(
      'Substitute "s|<a href=\\"x\\"|<a href=\\"%{BASE}e/x\\"|"',
    );
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(underlined(text, found[0]!)).toBe("%{BASE}e");
    expect(found[0]!.range.start).toMatchObject({ line: 0, character: 38 });
    // A doubled backslash is one character of the value too.
    const backslash = conf("Substitute s|a\\\\b|c\\\\%{X}e|");
    expect(underlined(backslash, run(RULE, backslash)[0]!)).toBe("%{X}e");
  });

  it("finds the variable in an argument that runs over two lines", () => {
    const text = 'Substitute "s|a|\\\n%{B}e|"\n';
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(underlined(text, found[0]!)).toBe("%{B}e");
    expect(found[0]!.range.start).toMatchObject({ line: 1, character: 0 });
  });

  it("does not take the first letter of a following word for a format letter", () => {
    const text = conf('Substitute "s|__URL__|https://%{HTTP_HOST}example/|"');
    const found = run(RULE, text);
    expect(underlined(text, found[0]!)).toBe("%{HTTP_HOST}");
    expect(found[0]!.message).toContain('does not fill in "%{HTTP_HOST}":');
  });

  it("stays silent on %{ in the pattern or the flags, and on other rules", () => {
    const text = conf(
      'Substitute "s/%{PLACEHOLDER}/value/n"',
      'Substitute "s/100%/all/n"',
      'Substitute "s|(.*)\\.htm|$1.html|"',
      'Substitute "s|a|${REPLACEMENT}%{x}|"',
      "Substitute",
    );
    expect(run(RULE, text)).toEqual([]);
  });

  it("works the same in a fragment and can be switched off", () => {
    const text = conf('Substitute "s|a|%{B}e|"');
    expect(
      run(RULE, text, { wholeConfig: false }).map((d) => d.severity),
    ).toEqual(["warning"]);
    expect(run(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
  });
});

describe("undefined-config-variable", () => {
  const RULE = "undefined-config-variable";

  it("underlines the reference and says what the server keeps", () => {
    const text = conf('Alias "/static" "${SITE_ROOT}/static"');
    const found = run(RULE, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.range.start).toMatchObject({ line: 0, character: 17 });
    expect(underlined(text, found[0]!)).toBe("${SITE_ROOT}");
    expect(found[0]!.message).toBe(
      'No Define line above gives ${SITE_ROOT} a value. Unless the environment the server starts with sets SITE_ROOT, the server keeps the text "${SITE_ROOT}" in this value and warns AH00111. Add "Define SITE_ROOT value" above this line, or name SITE_ROOT in the knownDefines setting (--known-define on the command line) if the environment sets it.',
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  // httpd also fills ${NAME} in from the environment it is started with,
  // the usual form in container images. With PUBLIC_HOSTNAME, BACKEND_HOST
  // and BACKEND_PORT set there, httpd -t accepts these lines and prints no
  // AH00111. No file shows the environment, so this is a note, never a
  // warning, and the message names the environment.
  it("is a note when nothing in the file shows a mistake, since the environment may set the name", () => {
    const text = conf(
      'ServerRoot "/usr/local/apache2"',
      "Listen 80",
      "ServerName ${PUBLIC_HOSTNAME}",
      'ProxyPass "/api/" "http://${BACKEND_HOST}:${BACKEND_PORT}/api/"',
    );
    const found = run(RULE, text);
    expect(found.map((d) => underlined(text, d))).toEqual([
      "${PUBLIC_HOSTNAME}",
      "${BACKEND_HOST}",
      "${BACKEND_PORT}",
    ]);
    for (const finding of found) {
      expect(finding.severity).toBe("information");
      expect(finding.message).not.toContain("is not defined");
      expect(finding.message).toContain(
        "Unless the environment the server starts with sets",
      );
      expect(finding.message).toContain("knownDefines");
      expect(finding.message).toContain("--known-define");
    }
    expect(
      run(RULE, text, {
        knownDefines: ["PUBLIC_HOSTNAME", "BACKEND_HOST", "BACKEND_PORT"],
      }),
    ).toEqual([]);
  });

  it("reports every use, in directives and in section tags", () => {
    const text = conf(
      '<Directory "${ROOT}/htdocs">',
      '    Header set X-Root "${ROOT} ${STAGE}"',
      "</Directory>",
    );
    expect(run(RULE, text).map((d) => underlined(text, d))).toEqual([
      "${ROOT}",
      "${ROOT}",
      "${STAGE}",
    ]);
  });

  it("points at a defined name that is nearly the same", () => {
    const text = conf(
      "Define APP_HOST app.example.net",
      'RequestHeader set X-Forwarded-Host "${APP_HOTS}"',
    );
    const [found] = run(RULE, text);
    // A Define for a name one letter away is a sign of a slip: a warning.
    expect(found!.severity).toBe("warning");
    expect(found!.message).toBe(
      'No Define line above gives ${APP_HOTS} a value. Did you mean ${APP_HOST}? Unless the environment the server starts with sets APP_HOTS, the server keeps the text "${APP_HOTS}" in this value and warns AH00111.',
    );
  });

  it("advises a Define line only for a name that Define can set", () => {
    const text = conf('Header set X-A "${first name}"', 'Header set X-B "${}"');
    const found = run(RULE, text);
    expect(found.map((d) => d.message)).toEqual([
      'No Define line above gives ${first name} a value, so the server keeps the text "${first name}" in this value and warns AH00111.',
      'No Define line above gives ${} a value, so the server keeps the text "${}" in this value and warns AH00111.',
    ]);
    // No environment holds a name like these, so nothing is left in doubt.
    expect(found.map((d) => d.severity)).toEqual(["warning", "warning"]);
  });

  it("says so when the Define stands below the use", () => {
    const text = conf(
      'Header set X-Env "${DEPLOY_ENV}"',
      "Define DEPLOY_ENV production",
      'Header set X-Env2 "${DEPLOY_ENV}"',
    );
    const found = run(RULE, text, { wholeConfig: false });
    expect(found).toHaveLength(1);
    // The file itself shows the mistake, so it is a warning in a fragment too.
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      '${DEPLOY_ENV} is defined on line 2, below this line, and the server reads the file from the top. Here the server keeps the text "${DEPLOY_ENV}" in this value and warns AH00111, so move the Define line up.',
    );
  });

  it("follows Define and UnDefine in reading order, wherever they stand", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    Define INSIDE yes",
      "</VirtualHost>",
      'Header set X-A "${INSIDE}"',
      "UnDefine INSIDE",
      'Header set X-B "${INSIDE}"',
      "Define FLAG_ONLY",
      'Header set X-C "${FLAG_ONLY}"',
    );
    expect(run(RULE, text).map((d) => d.range.start.line)).toEqual([5, 7]);
  });

  it("is a note in a fragment and in a .htaccess file", () => {
    const text = conf('Header set X-Env "${DEPLOY_ENV}"');
    for (const options of [
      { wholeConfig: false },
      { fileKind: "htaccess" as const },
    ]) {
      const found = run(RULE, text, options);
      expect(found).toHaveLength(1);
      expect(found[0]!.severity).toBe("information");
      expect(found[0]!.message).toBe(
        'No Define line above gives ${DEPLOY_ENV} a value in this file. Unless another file or the environment the server starts with sets it, the server keeps the text "${DEPLOY_ENV}" in this value and warns AH00111. Define it above this line or in the file that includes this one, or name it in the knownDefines setting (--known-define on the command line).',
      );
    }
  });

  it("underlines a reference in an argument that is continued on the next line", () => {
    const text = 'Header set X-Env "a \\\n ${DEPLOY_ENV} b"\n';
    const [found] = run(RULE, text);
    expect(underlined(text, found!)).toBe("${DEPLOY_ENV}");
  });

  // One range per reference used to read the whole argument again: 5,000
  // references on a line took 2 s, and 15,000 took 19 s.
  it("stays fast with thousands of references on one line", () => {
    const text = `Header set X-A "${"${a}".repeat(15_000)}"\n`;
    const started = cpuMs();
    const result = lint(text, WHOLE);
    const elapsed = cpuMs() - started;
    expect(result.failures).toEqual([]);
    const found = result.diagnostics.filter((d) => d.rule === RULE);
    expect(found).toHaveLength(15_000);
    expect(underlined(text, found[14_999]!)).toBe("${a}");
    expect(found[14_999]!.range.start.character).toBe(16 + 4 * 14_999);
    expect(elapsed).toBeLessThan(1500);
  });

  it("takes names from options.knownDefines as defined", () => {
    const text = conf('Header set X-Env "${DEPLOY_ENV}"');
    expect(run(RULE, text, { knownDefines: ["DEPLOY_ENV"] })).toEqual([]);
    expect(run(RULE, text, { knownDefines: ["OTHER"] })).toHaveLength(1);
  });

  it("stays silent when the value may come from somewhere else", () => {
    const text = conf(
      // The environment the server starts with.
      'ErrorLog "${APACHE_LOG_DIR}/error.log"',
      // A Define that may or may not be read.
      "<IfDefine STAGING>",
      "    Define BACKEND staging.example.net",
      "</IfDefine>",
      'ProxyPass "/api/" "http://${BACKEND}/"',
      // A mod_rewrite map lookup, which httpd keeps without a warning.
      'RewriteRule "^/(.*)$" "/${lc:$1}" [L]',
      // mod_proxy fills these in for each request.
      'ProxyPass "/app/" "http://${app_host}/" interpolate',
      // Not a reference at all.
      'RewriteRule "^/([a-z]{2})/(.*)$" "/$2?lang=$1" [L]',
    );
    expect(run(RULE, text)).toEqual([]);
  });

  it("leaves a macro alone: its parameters and its body", () => {
    const text = conf(
      "<Macro Site $name ${port}>",
      "    Listen ${port}",
      '    Header set X-Site "$name ${other}"',
      "</Macro>",
      "Use Site a 8080",
    );
    expect(run(RULE, text)).toEqual([]);
  });

  it("leaves a section that is skipped alone", () => {
    const text = conf(
      "<IfModule !core.c>",
      '    Header set X-Env "${DEPLOY_ENV}"',
      "</IfModule>",
    );
    expect(run(RULE, text)).toEqual([]);
  });

  it("stays silent in a template with a line that may hold the Define", () => {
    const withPartial = conf(
      "{{#if x}}",
      "{{/if}}",
      "{{> defines}}",
      'Header set X-Env "${DEPLOY_ENV}"',
    );
    expect(run(RULE, withPartial)).toEqual([]);
    const blocksOnly = conf(
      "{{#each sites}}",
      'Header set X-Env "${DEPLOY_ENV}"',
      "{{/each}}",
    );
    expect(run(RULE, blocksOnly)).toHaveLength(1);
  });

  it("can be switched off", () => {
    const text = conf('Header set X-Env "${DEPLOY_ENV}"');
    expect(run(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
  });
});

describe("the small rules on a large file", () => {
  it("stay fast on 5,000 lines", () => {
    const text = Array.from({ length: 400 }, (_, i) => siteBlock(i)).join("");
    expect(text.split("\n").length).toBeGreaterThan(5000);
    const rules = [
      "customlog-undefined-nickname",
      "errordocument-text-looks-like-path",
      "expires-without-active",
      "substitute-without-filter",
      "substitute-variable-not-expanded",
      "undefined-config-variable",
    ];
    const started = cpuMs();
    const result = lint(text, WHOLE);
    const elapsed = cpuMs() - started;
    expect(result.failures).toEqual([]);
    const mine = result.diagnostics.filter((d) => rules.includes(d.rule));
    // Four findings per block; the two "switched on elsewhere" rules stay silent.
    expect(mine).toHaveLength(400 * 4);
    // All rules of the tool ran, so this bound is generous for six of them.
    expect(elapsed).toBeLessThan(5000);
  });

  it("stay fast when thousands of names could be compared for a hint", () => {
    const formats = Array.from({ length: 2500 }, (_, i) =>
      conf(`LogFormat "%h" fmt${i}`, `CustomLog "logs/a_log" fmx${i}`),
    ).join("");
    const defines = Array.from({ length: 2500 }, (_, i) =>
      conf(
        `Define NAME_${i} x`,
        `Header set X-A "\${NAME_${i + 1}} \${NAMEX_${i}}"`,
      ),
    ).join("");
    const rules = ["customlog-undefined-nickname", "undefined-config-variable"];
    // Only these two run, so the time is theirs.
    const others = Object.fromEntries(
      allRules
        .map((rule) => rule.meta.id)
        .filter((id) => !rules.includes(id))
        .map((id) => [id, "off" as const]),
    );
    const started = cpuMs();
    const result = lint(formats + defines, { ...WHOLE, rules: others });
    const elapsed = cpuMs() - started;
    expect(result.failures).toEqual([]);
    // One per CustomLog, two per Header line.
    expect(result.diagnostics).toHaveLength(2500 + 5000);
    // A hint for every name took more than twenty seconds here.
    expect(elapsed).toBeLessThan(3000);
  });

  it("stop giving hints when a file has too many unknown names", () => {
    const text =
      Array.from({ length: 1000 }, (_, i) => `Define SITE_${i} x\n`).join("") +
      Array.from(
        { length: 30 },
        (_, i) => `Header set X-A "\${SYTE_${100 + i}}"\n`,
      ).join("");
    const found = run("undefined-config-variable", text);
    expect(found).toHaveLength(30);
    expect(found[0]!.message).toContain("Did you mean ${SITE_100}?");
    expect(found[29]!.message).toContain('Add "Define SYTE_129 value"');
  });
});

const section = (line: string): string =>
  conf('<Location "/x">', line, "</Location>");
const messages = (text: string, options?: LintOptions): string[] =>
  run("invalid-value", text, options).map((d) => d.message);
const applicability = (line: string) =>
  run("invalid-value", conf(line))[0]?.fixes?.map((f) => f.applicability);
const severity = (text: string, options?: LintOptions) =>
  run("invalid-value", text, options).map((d) => d.severity);

describe("invalid-value", () => {
  // Each of these lines was tried with httpd -t 2.4.67, which refuses it.
  it.each([
    ["Require all allow", "Require all granted"],
    ["Require all Grant", "Require all granted"],
    ['Require all "denied"', "Require all denied"],
    ["Require granted", "Require all granted"],
    ["Require ALL granted", "Require all granted"],
    ["Require Valid-User", "Require valid-user"],
    ["Require validuser", "Require valid-user"],
    ["Require users ann", "Require user ann"],
    ["Require method GET post", "Require method GET POST"],
    ["Order deny,allowed", "Order deny,allow"],
    ["Allow form 10.0.0.1", "Allow from 10.0.0.1"],
    ["AuthBasicProvider files", "AuthBasicProvider file"],
    ["SSLVerifyClient optional-no-ca", "SSLVerifyClient optional_no_ca"],
  ])("offers a manual fix for the access line %s", (wrong, right) => {
    const text = section(wrong);
    const [found] = run("invalid-value", text);
    expect(found?.severity).toBe("error");
    // An access line says who gets in, so a person decides.
    expect(found?.fixes?.[0]?.applicability).toBe("manual");
    expect(fixed("invalid-value", text)).toBe(section(right));
    expect(messages(section(right))).toEqual([]);
  });

  it.each([
    ["Header apend Vary Origin", "Header append Vary Origin"],
    ["Header always sett X-A b", "Header always set X-A b"],
    ["Header alway set X-A b", "Header always set X-A b"],
    ["Header remove X-Powered-By", "Header unset X-Powered-By"],
    ["RequestHeader unst Proxy", "RequestHeader unset Proxy"],
    ["SSLProtocol TLSv1_2", "SSLProtocol TLSv1.2"],
    ["SSLProtocol all -TLSv1.0", "SSLProtocol all -TLSv1"],
    ["SSLProtocol TLSv1.1,+TLSv1.2", "SSLProtocol TLSv1.1 +TLSv1.2"],
    ['SSLProxyProtocol "all -SSLv3"', "SSLProxyProtocol all -SSLv3"],
    ["Redirect permanant /a /b", "Redirect permanent /a /b"],
    [
      "ProxyPass /a http://127.0.0.1/a connecttimeout=5",
      "ProxyPass /a http://127.0.0.1/a connectiontimeout=5",
    ],
    [
      'ProxyPass /a http://127.0.0.1/a "disablereuse=true"',
      'ProxyPass /a http://127.0.0.1/a "disablereuse=On"',
    ],
    [
      "ProxyPass /a balancer://b lbmethod=byrequest",
      "ProxyPass /a balancer://b lbmethod=byrequests",
    ],
  ])("repairs %s", (wrong, right) => {
    const text = conf(wrong);
    expect(fixed("invalid-value", text)).toBe(conf(right));
    expect(messages(conf(right))).toEqual([]);
  });

  it("knows the actions of Header and of RequestHeader", () => {
    for (const line of ["note X-A b", "echo X-A", "always set X-A b"]) {
      expect(messages(conf(`Header ${line}`))).toEqual([]);
      expect(messages(conf(`RequestHeader ${line}`))).toHaveLength(1);
    }
    for (const line of ["SET X-A b", "edit* X-A b c", "setifempty X-A b"]) {
      expect(messages(conf(`RequestHeader ${line}`, `Header ${line}`))).toEqual(
        [],
      );
    }
    expect(messages(conf("Header ${ACTION} X-A b"))).toEqual([]);
  });

  it("marks only a repair with one reading as safe", () => {
    expect(applicability("SSLProtocol TLS1.2")).toEqual(["safe"]);
    expect(applicability("Header apend Vary a")).toEqual(["safe"]);
    expect(applicability("Header delete Vary")).toEqual(["manual"]);
    expect(applicability("ProxyPass /a http://b/a timout=3")).toEqual(["safe"]);
    expect(applicability("Redirect permanant /a /b")).toEqual(["safe"]);
    // Two slips away: likely, not certain.
    expect(applicability("Redirect permannant /a /b")).toEqual(["manual"]);
    // Which path was meant is not known.
    expect(applicability("Redirect 301 https://www.example.com/")).toEqual([
      "manual",
    ]);
    expect(applicability("SSLProtocol SSLv2")).toBeUndefined();
  });

  it.each([
    "Require ip 300.1.1.1",
    "Require ip 10/8",
    "Require ip 10.0.0.0/0",
    "Require ip 10.0.0.0/33",
    "Require ip 10.0.0.0/255.255.0",
    "Require ip 10.0.0.1-10.0.0.9",
    "Require ip 10.0.0.1,10.0.0.2",
    "Require ip 10.0.*",
    "Require ip localhost",
    "Require ip 1.2.3.4.5",
    "Require ip 2001:db8::/129",
    "Require ip",
    "Require all",
    "Require all granted now",
    "Allow from 256.1.1.1",
    "Deny from 10.1/16",
    "Satisfy both",
  ])("reports %s", (line) => {
    expect(messages(section(line))).toHaveLength(1);
  });

  it.each([
    "Require ip 10",
    "Require ip 10.1.",
    "Require ip 10.0.0.1/32",
    "Require ip 172.16.0.0/255.240.0.0",
    "Require ip ::1 2001:db8::/32",
    "Require all GRANTED",
    // Names that may come from a module outside the server distribution.
    "Require claim iss:example",
    "Require ldaps",
    "Require method BREW",
    "AuthBasicProvider ldap1 dbm2 pam",
    // A host name may start with a digit.
    "Allow from 3com.example",
    "Allow from env=ok 10.1",
    // What the server reads is not known.
    "Require ip %{ADDRESS} @OFFICE@ OFFICE_IP",
    "Require ip ${OFFICE}",
    "Require all ${ACCESS}",
    // hash-not-a-comment reports this one.
    "Require all denied # for now",
  ])("leaves %s alone", (line) => {
    expect(messages(section(line))).toEqual([]);
  });

  it.each([
    "ErrorDocument 418 /e.html",
    "ErrorDocument 511 /e.html",
    "Redirect seeother /a /b",
    "Redirect 410 /a",
    "Redirect /a mailto:web@example.com",
    "RedirectMatch 301 ^/a$ $1",
    "SSLProtocol -all +TLSv1.2 +TLSv1.3",
    "SSLProtocol all -SSLv2 -SSLv3",
    "SSLVerifyClient off",
    "ProxyPass /a http://127.0.0.1/a TimeOut=5 flushpackets=auto nocanon",
    "ProxyPass /a !",
    "ProxyPass /a http://127.0.0.1/a ${PARAMETERS}",
    "ProxyPass /a http://127.0.0.1/a somethingnew=1",
    "BalancerMember balancer://b http://127.0.0.1:1 route=a",
  ])("leaves the server line %s alone", (line) => {
    expect(messages(conf(line))).toEqual([]);
  });

  // Every line below was given to httpd -t 2.4.67.
  it.each([
    ["ProxyPass /api/ localhost:3000/", '"http://localhost:3000/"'],
    ["ProxyPass / 127.0.0.1:3000/ retry=0", '"http://127.0.0.1:3000/"'],
    ["ProxyPass /api /other", "is a path"],
    ["ProxyPass /api connectiontimeout=5 timeout=60", "no backend URL"],
    ["ProxyPass /a http:/host/", "only one slash"],
    ["ProxyPass / http:localhost:3000", 'Write "http://localhost:3000"'],
    ["ProxyPass / unix:/run/a.sock", '"unix:/run/a.sock|http://localhost/"'],
    ["ProxyPass /a unix:/run/a.sock|", '"unix:/run/a.sock|http://localhost"'],
    ["ProxyPass /a http://h/ extra", '"extra" is no setting'],
    ["ProxyPass /a http://h/ extra words here", '"extra" is no setting'],
    ["ProxyPass /a http://h/ retry = 5", '"retry" needs a value'],
    ["ProxyPassMatch ^/a http://h/ extra", '"extra" is no setting'],
    ["ProxyPass /a http://h/ retries=0", '"retry=0"'],
    ["BalancerMember balancer://b http://h extra", '"extra" is no setting'],
    [
      "<Location /api>\nProxyPass 127.0.0.1:3000\n</Location>",
      '"http://127.0.0.1:3000"',
    ],
    [
      "<Location /api>\nProxyPass http://h/ retry=0 extra\n</Location>",
      '"extra" is no setting',
    ],
    [
      "<Proxy balancer://b>\nBalancerMember localhost:3000/\n</Proxy>",
      '"http://localhost:3000/"',
    ],
    [
      "<Proxy balancer://b>\nBalancerMember http://h extra\n</Proxy>",
      '"extra" is no setting',
    ],
    [
      "<Proxy balancer://b>\nProxySet lbmethod=byrequests nocanon\n</Proxy>",
      '"nocanon" is no setting',
    ],
  ])("reports %s once", (line, words) => {
    const found = messages(conf(line));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(words);
  });

  it.each([
    "ProxyPass /a !",
    "ProxyPass /a balancer://x",
    "ProxyPass /a unix:/run/a.sock|http://h/",
    "ProxyPass /a http://[::1]:80/",
    "ProxyPass /a http://h/ NOCANON interpolate",
    "ProxyPassReverse /a/ localhost:3000/",
    "ProxyPass /a ${BACKEND}",
    "ProxyPass /a http://h/ ${SETTINGS}",
    "<Proxy balancer://b>\nBalancerMember route=a http://h\n</Proxy>",
    // directive-not-allowed-here reports these two.
    "<Location /api>\nProxyPass /x/ http://h/\n</Location>",
    "<Location /api>\nProxyPass http://h/ extra\n</Location>",
  ])("says nothing about the proxy line %s", (line) => {
    expect(messages(conf(line))).toEqual([]);
  });

  it("offers a scheme as a guess and a missing slash as a repair", () => {
    expect(applicability("ProxyPass /a localhost:3000/")).toEqual(["manual"]);
    expect(applicability("ProxyPass /a http:/host/")).toEqual(["safe"]);
    expect(applicability("ProxyPass /a http://h/ retries=0")).toEqual([
      "manual",
    ]);
    expect(applicability("ProxyPass /a http://h/ extra")).toBeUndefined();
  });

  it("takes a provider of three letters for a longer name cut short", () => {
    expect(messages(section("AuthDigestProvider fil"))[0]).toContain('"file"');
    expect(messages(section("AuthBasicProvider fil"))[0]).toContain('"file"');
    for (const name of ["pam", "dbx", "fob"]) {
      expect(messages(section(`AuthBasicProvider ${name}`))).toEqual([]);
    }
  });

  it("knows which of the two kinds of proxy setting a line takes", () => {
    expect(messages(conf("ProxyPass /a balancer://b min=5"))[0]).toContain(
      "a setting of one backend server",
    );
    expect(messages(conf("ProxyPass /a http://b/a growth=5"))[0]).toContain(
      "a setting of a balancer",
    );
    // What ${BACKEND} stands for is not known, so both kinds pass.
    expect(messages(conf("ProxyPass /a ${BACKEND} min=5 growth=5"))).toEqual(
      [],
    );
    // Inside a section the line has no path.
    expect(
      messages(section("ProxyPass http://127.0.0.1/ timout=5")),
    ).toHaveLength(1);
    expect(
      messages(conf("<Proxy balancer://b>", "ProxySet min=5", "</Proxy>")),
    ).toHaveLength(1);
  });

  it("is a warning where the file does not settle it", () => {
    expect(
      severity(conf("<IfDefine X>", "SSLProtocol TLS1.2", "</IfDefine>")),
    ).toEqual(["warning"]);
    // Another file may define a provider with this name.
    const text = section("Require valid_user");
    expect(severity(text, { wholeConfig: false })).toEqual(["warning"]);
    expect(messages(text, { wholeConfig: false })[0]).toContain(
      "unless <AuthzProviderAlias> in another file",
    );
  });

  it("names the error page as the effect in a .htaccess file", () => {
    const [message] = messages("Require all deny\n", { fileKind: "htaccess" });
    expect(message).toContain("fails with an error 500");
    // There a target alone is enough.
    expect(
      messages("Redirect 301 https://www.example.com/\n", {
        fileKind: "htaccess",
      }),
    ).toEqual([]);
  });

  it("reads the provider names of a file once", () => {
    const text = Array.from({ length: 4000 }, (_, i) =>
      conf(
        `<AuthzProviderAlias ip office${i} 10.0.0.1>`,
        "</AuthzProviderAlias>",
        "<Location /x>",
        "Require valid_user",
        "</Location>",
      ),
    ).join("");
    const others = Object.fromEntries(
      allRules
        .map((rule) => rule.meta.id)
        .filter((id) => id !== "invalid-value")
        .map((id) => [id, "off" as const]),
    );
    const started = cpuMs();
    const result = lint(text, { ...WHOLE, rules: others });
    expect(result.diagnostics).toHaveLength(4000);
    expect(cpuMs() - started).toBeLessThan(1500);
  });
});

describe("invalid-value: patterns", () => {
  const settings: LintOptions = {
    wholeConfig: true,
    assumeModulesLoaded: true,
  };

  // Each was tried with httpd -t 2.4.67, which refuses it.
  it.each([
    ['Header edit A "(" b', "("],
    ['Header always edit* A "[a" b', "[a"],
    ['RequestHeader edit A "a)" b', "a)"],
    ['SetEnvIf Host "(" a', "("],
    ['SetEnvIfNoCase Host "*" a', "*"],
    ['BrowserMatch "*a" b', "*a"],
    ['BrowserMatchNoCase "*a" b', "*a"],
    ['RedirectMatch 301 "(a" /b', "(a"],
    ['RedirectMatch "(a" /b', "(a"],
    ['RedirectMatch gone "(a"', "(a"],
    ['AliasMatch "(a" /b', "(a"],
    ['ScriptAliasMatch "a[" /b', "a["],
    ['ProxyPassMatch "^/(a" http://b/$1', "^/(a"],
    ['ProxyRemoteMatch "(a" http://b', "(a"],
  ])("reports the pattern of %s", (line, pattern) => {
    const text = `${line}\n`;
    const found = run("invalid-value", text, settings);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("error");
    expect(underlined(text, found[0]!)).toBe(`"${pattern}"`);
    expect(found[0]!.message).toContain(
      `"${pattern}" is not a valid regular expression: `,
    );
    expect(found[0]!.fixes ?? []).toEqual([]);
  });

  it.each([
    'Header edit A "(?i)^a(b)$" "$1"',
    'Header set A "("',
    'Header edit A "" b',
    'SetEnvIf Host "^(www\\.)?a" a',
    'BrowserMatch "MSIE [2-6]" b',
    "RedirectMatch 301 ^/a(.*)$ /b$1",
    'RedirectMatch gone "\\.bak$"',
    'AliasMatch "^/a/(.*)" "/srv/$1"',
    "Define P (\nAliasMatch ${P} /b",
    // Inside a section the word is the target, not a pattern.
    '<Location "/a">\nProxyPassMatch http://b/(\n</Location>',
    '<Location "/a">\nRedirectMatch 301 "/(a"\n</Location>',
  ])("leaves %j alone", (text) => {
    expect(run("invalid-value", `${text}\n`, settings)).toEqual([]);
  });
});

const inDirectory = (...lines: string[]): string =>
  ["<Directory /srv/a>", ...lines, "</Directory>", ""].join("\n");

describe("invalid-value: Require not", () => {
  const settings: LintOptions = {
    wholeConfig: true,
    assumeModulesLoaded: true,
  };

  it("is refused where one matching line is enough", () => {
    for (const lines of [
      ["Require not ip 10.0.0.1"],
      ["Require all granted", "Require not ip 10.0.0.1"],
      ["<RequireAny>", "Require not ip 10.0.0.1", "</RequireAny>"],
      ["<Limit GET>", "Require not ip 10.0.0.1", "</Limit>"],
      ["<RequireAll>", "Require all granted", "<RequireAny>"].concat([
        "Require not ip 10.0.0.1",
        "</RequireAny>",
        "</RequireAll>",
      ]),
    ]) {
      const text = inDirectory(...lines);
      const found = run("invalid-value", text, settings);
      expect(found).toHaveLength(1);
      expect(found[0]!.severity).toBe("error");
      expect(underlined(text, found[0]!)).toContain("Require");
      expect(found[0]!.message).toBe(
        'A "Require not" line cannot let anyone in, so the server does not take it where one matching line is enough. The server refuses to start. Put it in <RequireAll> together with a line that allows, such as "Require all granted".',
      );
    }
  });

  it("is refused inside <RequireNone>, with other advice", () => {
    const text = inDirectory(
      "<RequireNone>",
      "Require not ip 10.0.0.1",
      "</RequireNone>",
    );
    const [found] = run("invalid-value", text, settings);
    expect(found!.message).toContain('Remove the "not"');
  });

  it("is refused in a .htaccess file", () => {
    const [found] = run("invalid-value", "Require not ip 10.0.0.1\n", {
      fileKind: "htaccess",
    });
    expect(found?.message).toContain("Every request for this folder fails");
  });

  it("is fine in <RequireAll>, and in a part that may be included there", () => {
    const text = inDirectory(
      "<RequireAll>",
      "Require all granted",
      "<IfModule ssl_module>",
      "Require not ip 10.0.0.1",
      "</IfModule>",
      "</RequireAll>",
    );
    expect(run("invalid-value", text, settings)).toEqual([]);
    expect(run("invalid-value", "Require not ip 10.0.0.1\n", {})).toEqual([]);
  });

  it("gets a misspelt provider reported first", () => {
    const text = inDirectory("Require not methods GET");
    const found = run("invalid-value", text, settings);
    expect(found).toHaveLength(1);
    expect(found[0]!.fixes?.[0]?.applicability).toBe("manual");
    expect(fixed("invalid-value", text)).toBe(
      inDirectory("Require not method GET"),
    );
  });
});

describe("invalid-value: ports, formats, times and numbers", () => {
  const settings: LintOptions = {
    wholeConfig: true,
    assumeModulesLoaded: true,
  };

  // Each was tried with httpd -t 2.4.67, which refuses it. The second word
  // is what the finding underlines.
  const REFUSED: [string, string][] = [
    ["Listen 80x", "80x"],
    ["Listen 0", "0"],
    ["Listen 65536", "65536"],
    ["Listen 127.0.0.1:99999", "127.0.0.1:99999"],
    ["Listen 0.0.0.0", "0.0.0.0"],
    ["Listen localhost", "localhost"],
    ["Listen [::1]", "[::1]"],
    ["Listen 80,81", "80,81"],
    ["Listen 127.0.0.1 80", "127.0.0.1"],
    ["<VirtualHost *:80800>\nServerName a\n</VirtualHost>", "*:80800"],
    ["<VirtualHost *:80 [::1]:0>\nServerName a\n</VirtualHost>", "[::1]:0"],
    ['LogFormat "%h %{Referer}" x', "%{Referer}"],
    ['LogFormat "%h %{Referer} %u" x', "%{Referer}"],
    ['LogFormat "{\\"r\\":\\"%{Referer}\\"}" x', "%{Referer}"],
    ['LogFormat "%{Referer" x', "%{Referer"],
    ['LogFormat "100% %h" x', "%"],
    ['LogFormat "%{a}%" x', "%{a}"],
    ['CustomLog /tmp/x "%h %{a}"', "%{a}"],
    ['CustomLog /tmp/x "%h" extra', "extra"],
    ["CustomLog /tmp/x %h %l", "%l"],
    ['GlobalLog /tmp/x "%{a}"', "%{a}"],
    ['ErrorLogFormat "[%t]"', '"[%t]"'],
    ['ErrorLogFormat "\\%M"', '"\\%M"'],
    ['ErrorLogFormat "%M %{a}"', "%{a}"],
    ['ErrorLogFormat connection "%M"', '"%M"'],
    ["ErrorLogFormat [%t] %M", "[%t]"],
    ['Header set X-A "%{FOO}"', "%{FOO}"],
    ['Header always append X-A "%{FOO}E"', "%{FOO}E"],
    ['Header set X-A "/a%2Fb"', "%"],
    ['Header edit X-A "a" "50% b"', "%"],
    ['Header note X-A "%h"', "%h"],
    ['RequestHeader set X-A "50% b"', "%"],
    ['ExpiresDefault "1 day"', '"1 day"'],
    ['ExpiresDefault "access plus day"', '"access plus day"'],
    ['ExpiresDefault "access plus 1"', '"access plus 1"'],
    ['ExpiresDefault "access plus 1day"', '"access plus 1day"'],
    ['ExpiresDefault "access plus 1 fortnight"', '"access plus 1 fortnight"'],
    ['ExpiresByType text/css "plus 1 day"', '"plus 1 day"'],
    ['ExpiresByType css "access plus 1 day"', "css"],
    ["LimitRequestBody 10X", "10X"],
    ["LimitRequestLine -1", "-1"],
    ["DeflateCompressionLevel 12", "12"],
    ["DeflateCompressionLevel 0", "0"],
    ["DeflateWindowSize 16", "16"],
    ["ProxyTimeout 0", "0"],
    ["DBDMax 5s", "5s"],
    ["RemoteIPInternalProxy 10.0.0.0/33", "10.0.0.0/33"],
    ["RemoteIPTrustedProxy 10.0.0.1 10.0.0.2:80", "10.0.0.2:80"],
    ["RemoteIPProxyProtocolExceptions localhost", "localhost"],
    ['VirtualDocumentRoot "Sites/%1"', '"Sites/%1"'],
    ["VirtualDocumentRoot /srv/%0.html", "%0."],
    ["VirtualScriptAlias /srv/%q", "%q"],
    ["<IfVersion =~ 2.4>\n</IfVersion>", "=~"],
    ["<IfVersion ! 2.4>\n</IfVersion>", "!"],
    ["<IfVersion >= 2.4.x>\n</IfVersion>", "2.4.x"],
    [inDirectory("Require ip 10.0.0.1:80"), "10.0.0.1:80"],
    [inDirectory("Require method GET,POST"), "GET,POST"],
  ];
  it.each(REFUSED)("reports %j", (line, part) => {
    const text = `${line}\n`;
    const found = run("invalid-value", text, settings);
    expect(found.map((d) => d.severity)).toEqual(["error"]);
    expect(underlined(text, found[0]!)).toBe(part);
    expect(
      found[0]!.fixes?.map((fix) => fix.applicability) ?? [],
    ).not.toContain("safe");
  });

  // The server takes each of these, tried the same way.
  it.each([
    "Listen 65535",
    'Listen "080"',
    "Listen *:81",
    "Listen [::1]:80",
    "Listen ::1:80",
    "Listen 127.0.0.1:8443 https",
    // What stands there is filled in later.
    "Listen PORT",
    "Listen @PORT@",
    "Listen ${PORT}",
    "<VirtualHost *:65535 [::1] *:* _default_:80>\nServerName a\n</VirtualHost>",
    // The server drops such an address and starts.
    "<VirtualHost *:80x>\nServerName a\n</VirtualHost>",
    'LogFormat "%h %>s %!200,304{Referer}i %{%Y-%m}t %{a}^ti %^FB 100%% \\%h" x',
    'LogFormat "%{a}}i %{a}<{b}i %{}t %5h" x',
    "LogFormat combined",
    'CustomLog /tmp/x "%h" env=!a',
    'CustomLog /tmp/x "%h" "expr=%{HTTPS} == \'on\'"',
    'ErrorLogFormat "[%{cu}t] [%-m:%l] %7F: %E:% %M% ,\\ referer\\ %{Referer}i"',
    'ErrorLogFormat "\\%{a} %% %M"',
    'ErrorLogFormat request "[%t] %{c}L"',
    'Header set X-A "%{FOO}e %{FOO}s %t %D %l %i %b 100%% 5%"',
    'Header edit X-A "50% b" "$1"',
    'Header set X-A "expr=50% b"',
    'Header set X-A "%FOO_BAR%"',
    'Header echo "%y"',
    "Header unset X-%y",
    "ExpiresDefault A3600",
    "ExpiresDefault now",
    'ExpiresDefault "access plus 1 month 15 days 2 hours"',
    'ExpiresDefault "modification 4 min"',
    'ExpiresByType text/* "Access Plus 1 Year"',
    "LimitRequestBody 0",
    "LimitRequestLine 8k",
    "DeflateCompressionLevel 9",
    "ProxyTimeout 60s",
    "RemoteIPInternalProxy 10.1 10.0.0.0/8 2001:db8::/32 localhost",
    "RemoteIPProxyProtocolExceptions 10.0.0.0/8",
    "VirtualDocumentRoot /srv/%0/%-1/%2+/%1.1.x/%1.-1/%p/%%",
    "VirtualDocumentRoot None",
    "<IfVersion !> 2.4>\n</IfVersion>",
    "<IfVersion 2.4>\n</IfVersion>",
    "<IfVersion ~ ^2>\n</IfVersion>",
    inDirectory("Require method GET MERGE VERSION-CONTROL"),
  ])("leaves %j alone", (text) => {
    expect(run("invalid-value", `${text}\n`, settings)).toEqual([]);
  });

  it.each([
    ["Listen 80;", "Listen 80", "safe"],
    ["Listen :80", "Listen 80", "safe"],
    ["Listen 80, 443", "Listen 80 443", "manual"],
    [
      "<IfVersion => 2.4>\n</IfVersion>",
      "<IfVersion >= 2.4>\n</IfVersion>",
      "safe",
    ],
    [
      "<IfVersion >=2.4>\n</IfVersion>",
      "<IfVersion >= 2.4>\n</IfVersion>",
      "safe",
    ],
    [
      "<VirtualHost 80>\n</VirtualHost>",
      "<VirtualHost *:80>\n</VirtualHost>",
      "manual",
    ],
    ["LimitRequestBody 10M", "LimitRequestBody 10485760", "manual"],
    ['CustomLog /tmp/x "%h" !a', 'CustomLog /tmp/x "%h" env=!a', "manual"],
    [
      "ExpiresDefault 310",
      'ExpiresDefault "access plus 310 seconds"',
      "manual",
    ],
    [
      inDirectory("Require granted all"),
      inDirectory("Require all granted"),
      "manual",
    ],
    [
      inDirectory("Require valid user"),
      inDirectory("Require valid-user"),
      "manual",
    ],
    [
      inDirectory("Require lal granted"),
      inDirectory("Require all granted"),
      "manual",
    ],
    [
      inDirectory("Require any denied"),
      inDirectory("Require all denied"),
      "manual",
    ],
    [
      inDirectory("Require 10.0.0.0/8 ::1"),
      inDirectory("Require ip 10.0.0.0/8 ::1"),
      "manual",
    ],
    [inDirectory("Require ::1"), inDirectory("Require ip ::1"), "manual"],
    [
      inDirectory("Require method GET OPTIOS"),
      inDirectory("Require method GET OPTIONS"),
      "manual",
    ],
  ])("repairs %j", (wrong, right, kind) => {
    const [found] = run("invalid-value", `${wrong}\n`, settings);
    expect(found?.severity).toBe("error");
    expect(found?.fixes?.[0]?.applicability).toBe(kind);
    expect(fixed("invalid-value", `${wrong}\n`, settings)).toBe(`${right}\n`);
    expect(run("invalid-value", `${right}\n`, settings)).toEqual([]);
  });

  it("warns about a letter that a module may add to a log format", () => {
    for (const line of [
      'LogFormat "%h %Y" x',
      'CustomLog /tmp/x "%h %{a}y"',
      'ErrorLogFormat "%y %M"',
    ]) {
      const [found] = run("invalid-value", `${line}\n`, settings);
      expect(found?.severity).toBe("warning");
      expect(found?.message).toContain("unless a module");
    }
  });

  it("knows the providers and the methods that the file adds itself", () => {
    for (const lines of [
      "<AuthzProviderAlias ip 10.0.0.0/8 10.0.0.0/8>\n</AuthzProviderAlias>\n" +
        inDirectory("Require 10.0.0.0/8"),
      "<AuthzProviderAlias ip al 10.0.0.0/8>\n</AuthzProviderAlias>\n" +
        inDirectory("Require al granted"),
      "RegisterHttpMethod GETS\n" + inDirectory("Require method GETS"),
    ]) {
      expect(run("invalid-value", lines, settings)).toEqual([]);
    }
    // In a part of a configuration another file may add them.
    const [found] = run("invalid-value", inDirectory("Require method GETS"), {
      wholeConfig: false,
    });
    expect(found?.severity).toBe("warning");
  });

  it("says nothing about a provider or a method it has not heard of", () => {
    for (const line of [
      "Require example.com",
      "Require claim granted",
      "Require group valid user",
      "Require method TRACK PURGE",
    ]) {
      expect(run("invalid-value", inDirectory(line), settings)).toEqual([]);
    }
  });
});

describe("expires-without-active below a refused ExpiresActive", () => {
  it("leaves the line to the rule about On and Off", () => {
    const text = aroundExpiresDefault("ExpiresActive true", "");
    expect(run("expires-without-active", text)).toEqual([]);
    expect(run("invalid-keyword", text)).toHaveLength(1);
    expect(
      run(
        "expires-without-active",
        aroundExpiresDefault("ExpiresActive off", ""),
      ),
    ).toHaveLength(1);
  });
});

describe("a name in braces with a second closing brace", () => {
  // Tried with httpd 2.4.67: "%{User}}i" loses the brace, "%{User}i}" keeps it.
  it.each([
    [String.raw`LogFormat "{\"u\":%{User}}" x`, '"%{User}i}"'],
    ['LogFormat "{%{User}}" x', '"%{User}i}"'],
    ['LogFormat "%{User}},%h" x', '"%{User}i},"'],
    ['Header set X-J "{%{User}}"', '"%{User}e}"'],
    ['Header set X-J "%{User}"', '"%{User}e"'],
  ])("puts the letter after the first one in %s", (line, advice) => {
    for (const templates of [undefined, false] as const) {
      const { diagnostics } = lint(`${line}\n`, {
        wholeConfig: true,
        assumeModulesLoaded: true,
        ...(templates === false ? { templates } : {}),
      });
      const found = diagnostics.filter((d) => d.rule === "invalid-value");
      expect(found).toHaveLength(1);
      expect(found[0]!.message).toContain(`Write ${advice} for a`);
    }
  });

  it.each([
    'LogFormat "{%{User}i}" x',
    'Header set X-J "{%{User}e}"',
    'LogFormat "{% if a %}%{User}{% endif %}" x',
  ])("leaves %s alone", (line) => {
    expect(run("invalid-value", `${line}\n`)).toEqual([]);
  });
});
