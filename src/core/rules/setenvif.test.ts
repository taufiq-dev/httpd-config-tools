import { describe, expect, it } from "vitest";
import type { Diagnostic, Fix } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";

/** A whole configuration whose module list is not shown, as in the fixtures. */
const WHOLE: LintOptions = { wholeConfig: true, assumeModulesLoaded: true };

const conf = (...lines: string[]): string => lines.join("\n") + "\n";

/** The findings of one rule on a config text. */
function find(
  rule: string,
  text: string,
  options: LintOptions = {},
): Diagnostic[] {
  const result = lint(text, { ...WHOLE, ...options });
  expect(result.failures).toEqual([]);
  return result.diagnostics.filter((diagnostic) => diagnostic.rule === rule);
}

/** The one finding of a rule; fails when there is none or more than one. */
function only(
  rule: string,
  text: string,
  options: LintOptions = {},
): Diagnostic {
  const found = find(rule, text, options);
  expect(found).toHaveLength(1);
  return found[0]!;
}

/** The text a finding underlines. */
const under = (text: string, diagnostic: Diagnostic): string =>
  text.slice(diagnostic.range.start.offset, diagnostic.range.end.offset);

function applyFix(text: string, fix: Fix | undefined): string {
  if (!fix) throw new Error("the finding has no fix");
  let out = text;
  const edits = fix.edits.toSorted(
    (a, b) => b.range.start.offset - a.range.start.offset,
  );
  for (const edit of edits) {
    out =
      out.slice(0, edit.range.start.offset) +
      edit.newText +
      out.slice(edit.range.end.offset);
  }
  return out;
}

describe("setenvif-expr-attribute", () => {
  const RULE = "setenvif-expr-attribute";

  it("underlines the word Expr and says what the server does with it", () => {
    const text = conf('SetEnvIf Expr "true" CSP_NONCE=x');
    const found = only(RULE, text);
    expect(under(text, found)).toBe("Expr");
    expect(found.range.start).toEqual({ line: 0, character: 9, offset: 9 });
    // The line does nothing, and nothing else is harmed: a warning.
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'SetEnvIf Expr tests a request header named "Expr" with a regular expression; it does not evaluate an expression. Use SetEnvIfExpr.',
    );
    expect(found.url).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_setenvif.html#setenvifexpr",
    );
  });

  it("offers to join the two words into SetEnvIfExpr", () => {
    const text = conf(
      "<VirtualHost *:80>",
      '    SetEnvIf  Expr "%{REQUEST_URI} =~ m#^/api/#" IS_API',
      "</VirtualHost>",
    );
    const found = only(RULE, text);
    expect(found.fixes).toHaveLength(1);
    // The server refuses to start when the text is not a valid expression.
    expect(found.fixes?.[0]?.applicability).toBe("manual");
    expect(applyFix(text, found.fixes?.[0])).toBe(
      conf(
        "<VirtualHost *:80>",
        '    SetEnvIfExpr "%{REQUEST_URI} =~ m#^/api/#" IS_API',
        "</VirtualHost>",
      ),
    );
  });

  it("is an error when the variable it should set decides who gets in", () => {
    // Nobody gets in, except a client that sends a header named Expr.
    const direct = conf(
      "SetEnvIf Expr \"-R '10.0.0.0/8'\" internal",
      '<Location "/admin">',
      "  Require env internal",
      "</Location>",
    );
    const found = only(RULE, direct);
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      'SetEnvIf Expr tests a request header named "Expr" with a regular expression; it does not evaluate an expression. Use SetEnvIfExpr. An access rule reads internal, so who gets in depends on this line.',
    );
    // Also through a second line, and for the old access directives.
    const chained = conf(
      'SetEnvIf Expr "true" blocked',
      "SetEnvIf blocked 1 refuse",
      "<Directory /srv/www>",
      "  Deny from env=refuse",
      "</Directory>",
    );
    expect(only(RULE, chained).severity).toBe("error");
    // A variable that only a header or a log line reads harms nobody.
    const harmless = conf(
      'SetEnvIf Expr "true" dontlog',
      'CustomLog "logs/access.log" "%h" env=!dontlog',
    );
    expect(only(RULE, harmless).severity).toBe("warning");
  });

  it("is a note without a fix when the second argument is an ordinary regex", () => {
    const found = only(RULE, conf('SetEnvIf Expr "^on$" EXPR_ON'));
    // A header named Expr may be meant: one step below the certain case.
    expect(found.severity).toBe("information");
    expect(found.fixes).toBeUndefined();
    expect(found.message).toContain("If an expression was meant");
  });

  it("gives SetEnvIfNoCase no fix, since SetEnvIfExpr has no flag for case", () => {
    const found = only(RULE, conf("SetEnvIfNoCase expr \"-R '10.0.0.0/8'\" x"));
    expect(found.severity).toBe("warning");
    expect(found.fixes).toBeUndefined();
    expect(found.message).toContain('put the "i" flag on a regex');
  });

  it("gives no fix when the expression is spread over several arguments", () => {
    const found = only(RULE, conf("SetEnvIf Expr %{REQUEST_URI} =~ /x/ Y"));
    expect(found.severity).toBe("warning");
    expect(found.fixes).toBeUndefined();
  });

  it("gives no fix when no variable follows the expression", () => {
    expect(only(RULE, conf('SetEnvIf Expr "true"')).fixes).toBeUndefined();
  });

  it("stays silent when the attribute is not final or the line is not read", () => {
    expect(find(RULE, conf('SetEnvIf ${ATTR} "true" X'))).toEqual([]);
    expect(
      find(RULE, conf('SetEnvIf {{attr}} "true" X'), { templates: true }),
    ).toEqual([]);
    expect(
      find(
        RULE,
        conf("<Macro Tls $name>", '  SetEnvIf Expr "true" X', "</Macro>"),
      ),
    ).toEqual([]);
    expect(
      find(
        RULE,
        conf(
          "LoadModule setenvif_module modules/mod_setenvif.so",
          "<IfModule mod_rewrite.c>",
          '  SetEnvIf Expr "true" X',
          "</IfModule>",
        ),
        { assumeModulesLoaded: false },
      ),
    ).toEqual([]);
  });

  it("gives no fix when SetEnvIfExpr would refuse the text", () => {
    // Bare words are not an expression: with the fix the server would not start.
    const refused = ["foo==bar", "%{REQUEST_METHOD} == GET"];
    for (const test of refused) {
      const found = only(RULE, conf(`SetEnvIf Expr "${test}" MATCHED`));
      expect(found.severity).toBe("warning");
      expect(found.fixes).toBeUndefined();
    }
    const accepted = [
      "%{HTTP_HOST} -strmatch '*.example.com'",
      "%{REQUEST_METHOD} in { 'GET', 'HEAD' }",
      "tolower(req('X-Mode')) == 'debug' && -n reqenv('UNIQUE_ID')",
      "-R '10.0.0.0/8' || %{REMOTE_ADDR} -ipmatch '192.0.2.0/24'",
      "%{SERVER_PORT} -eq 443 && true",
      "%{HTTP:X-Forwarded-Proto} == 'https'",
      "%{REQUEST_URI} =~ m#^/GET words in a regex#",
    ];
    for (const test of accepted) {
      const text = conf(`SetEnvIf Expr "${test}" MATCHED`);
      expect(applyFix(text, only(RULE, text).fixes?.[0])).toBe(
        conf(`SetEnvIfExpr "${test}" MATCHED`),
      );
    }
  });

  it("can be turned off or given another severity", () => {
    const text = conf('SetEnvIf Expr "true" X');
    expect(find(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
    expect(only(RULE, text, { rules: { [RULE]: "hint" } }).severity).toBe(
      "hint",
    );
  });
});

describe("setenvif-server-variable-attribute", () => {
  const RULE = "setenvif-server-variable-attribute";

  it("underlines the attribute and offers the header name for a CGI name", () => {
    const text = conf('SetEnvIf HTTP_USER_AGENT "bot" IS_BOT');
    const found = only(RULE, text);
    expect(under(text, found)).toBe("HTTP_USER_AGENT");
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      "SetEnvIf reads HTTP_USER_AGENT as the name of a request header, and browsers send no header with that name. Write the header name instead: User-Agent.",
    );
    expect(found.fixes?.[0]?.title).toBe(
      "Replace HTTP_USER_AGENT with User-Agent",
    );
    // With the fix the line starts to match, and IS_BOT is set where it never was.
    expect(found.fixes?.[0]?.applicability).toBe("manual");
    expect(applyFix(text, found.fixes?.[0])).toBe(
      conf('SetEnvIf User-Agent "bot" IS_BOT'),
    );
  });

  it("is an error when the variable it sets decides who gets in", () => {
    // Before the fix /admin is closed to all; after it, to all but 10.x.
    const text = conf(
      'SetEnvIf HTTP_X_FORWARDED_FOR "^10\\." internal',
      '<Location "/admin">',
      "  Require env internal",
      "</Location>",
    );
    const found = only(RULE, text);
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      "SetEnvIf reads HTTP_X_FORWARDED_FOR as the name of a request header, and browsers send no header with that name. Write the header name instead: X-Forwarded-For. An access rule reads internal, so who gets in depends on this line.",
    );
    expect(found.fixes?.[0]?.applicability).toBe("manual");
    for (const line of [
      "SetEnvIf QUERY_STRING token=secret internal",
      'SetEnvIf REMOTE_USER "^admin$" internal',
    ]) {
      const other = only(RULE, conf(line, "Require env internal"));
      expect(other.severity).toBe("error");
      expect(other.message).toContain("An access rule reads internal");
    }
    // Another file may set HTTPS early, so the claim is not certain.
    const unsure = only(
      RULE,
      conf("SetEnvIf HTTPS on internal", "Require env internal"),
      { wholeConfig: false },
    );
    expect(unsure.severity).toBe("information");
  });

  it("works out the header of any other HTTP_ name", () => {
    const text = conf('SetEnvIf HTTP_X_FORWARDED_FOR "^10\\." internal');
    expect(applyFix(text, only(RULE, text).fixes?.[0])).toBe(
      conf('SetEnvIf X-Forwarded-For "^10\\." internal'),
    );
  });

  it("knows CONTENT_TYPE and CONTENT_LENGTH as headers", () => {
    const text = conf('SetEnvIf CONTENT_LENGTH "^0$" EMPTY_BODY');
    expect(applyFix(text, only(RULE, text).fixes?.[0])).toBe(
      conf('SetEnvIf Content-Length "^0$" EMPTY_BODY'),
    );
  });

  it("rewrites a test of a server variable as SetEnvIfExpr", () => {
    const text = conf('SetEnvIf QUERY_STRING "debug=(\\d)" DEBUG=$1 !QUIET');
    const found = only(RULE, text);
    expect(found.message).toBe(
      'SetEnvIf reads QUERY_STRING as the name of a request header, so it sees only what a client sends under that name. To test the server\'s own value, use SetEnvIfExpr "%{QUERY_STRING} =~ /debug=(\\d)/".',
    );
    // The regex moves into an expression: a person checks the new line.
    expect(found.fixes?.[0]?.applicability).toBe("manual");
    expect(applyFix(text, found.fixes?.[0])).toBe(
      conf('SetEnvIfExpr "%{QUERY_STRING} =~ /debug=(\\d)/" DEBUG=$1 !QUIET'),
    );
  });

  it("carries SetEnvIfNoCase over as the i flag and an unquoted regex as it is", () => {
    const text = conf("SetEnvIfNoCase query_string ^debug IS_DEBUG");
    expect(applyFix(text, only(RULE, text).fixes?.[0])).toBe(
      conf('SetEnvIfExpr "%{QUERY_STRING} =~ /^debug/i" IS_DEBUG'),
    );
  });

  it("uses m#...# when the regex has a slash", () => {
    const text = conf('SetEnvIf THE_REQUEST "^GET /api/" IS_API');
    expect(applyFix(text, only(RULE, text).fixes?.[0])).toBe(
      conf('SetEnvIfExpr "%{THE_REQUEST} =~ m#^GET /api/#" IS_API'),
    );
  });

  it("gives no fix when SetEnvIfExpr would fill $0 differently, or the regex cannot be quoted", () => {
    // SetEnvIfExpr leaves $0 undefined for a regex without a group.
    const backref = only(RULE, conf("SetEnvIf SERVER_PORT 443 PORT=$0"));
    expect(backref.fixes).toBeUndefined();
    expect(backref.message).toContain('"%{SERVER_PORT} =~ /regex/"');
    expect(
      only(RULE, conf('SetEnvIf SERVER_NAME "a/b#c" X')).fixes,
    ).toBeUndefined();
    expect(
      only(RULE, conf("SetEnvIf SERVER_NAME 'a\\.b' X")).fixes,
    ).toBeUndefined();
    expect(
      only(RULE, conf('SetEnvIf QUERY_STRING "{{pattern}}" X'), {
        templates: true,
      }).fixes,
    ).toBeUndefined();
    expect(
      only(RULE, conf("SetEnvIf QUERY_STRING \\", '    "debug" X')).fixes,
    ).toBeUndefined();
  });

  it("explains values that no SetEnvIf line can see, without a fix", () => {
    const user = only(RULE, conf('SetEnvIf REMOTE_USER "." LOGGED_IN'));
    expect(user.severity).toBe("warning");
    expect(user.fixes).toBeUndefined();
    expect(user.message).toBe(
      'SetEnvIf reads REMOTE_USER as the name of a request header, so it sees only what a client sends under that name. The server sets its own REMOTE_USER after every SetEnvIf line has run, so test it in a line that runs later, such as Header with "expr=".',
    );
    const file = only(RULE, conf('SetEnvIf REQUEST_FILENAME "\\.php$" PHP'));
    expect(file.fixes).toBeUndefined();
    expect(file.message).toContain(
      "use SetEnvIfExpr with %{REQUEST_FILENAME} inside a section such as <Directory>",
    );
    const tls = only(RULE, conf('SetEnvIf SSL_PROTOCOL "TLSv1.3" MODERN'));
    expect(tls.fixes).toBeUndefined();
    expect(tls.message).toContain('"%{SSL_PROTOCOL} =~ /regex/"');
    const name = only(RULE, conf('SetEnvIf SCRIPT_NAME "x" Y'));
    expect(name.message).toContain(
      "The server's own SCRIPT_NAME does not exist when this line runs; to test the request path, use Request_URI.",
    );
  });

  it("is a warning for UNIQUE_ID and REDIRECT_ names, which a client header overrides", () => {
    const text = conf(
      "<Directory /srv/www>",
      '  SetEnvIf UNIQUE_ID "(.+)" REQ_ID=$1',
      "</Directory>",
      "SetEnvIf REDIRECT_STATUS 404 NOT_FOUND",
    );
    const found = find(RULE, text);
    expect(found.map((d) => [d.severity, under(text, d)])).toEqual([
      ["warning", "UNIQUE_ID"],
      ["warning", "REDIRECT_STATUS"],
    ]);
    expect(found[0]!.message).toBe(
      "SetEnvIf looks for a request header named UNIQUE_ID before the variable, so a client can choose the value. Read the variable only: SetEnvIfExpr \"reqenv('UNIQUE_ID') =~ /(.+)/\".",
    );
    expect(applyFix(text, found[1]!.fixes?.[0])).toContain(
      "SetEnvIfExpr \"reqenv('REDIRECT_STATUS') =~ /404/\" NOT_FOUND\n",
    );
  });

  it("says where the new UNIQUE_ID line has to stand when the old one is at server level", () => {
    // The advice must not lead to a line that env-unique-id-at-server-level reports.
    const text = conf('SetEnvIf UNIQUE_ID "(.+)" REQ_ID=$1');
    expect(only(RULE, text).message).toBe(
      'SetEnvIf looks for a request header named UNIQUE_ID before the variable, so a client can choose the value. Read the variable only, inside a section such as <Location "/">, where UNIQUE_ID is set by then: SetEnvIfExpr "reqenv(\'UNIQUE_ID\') =~ /(.+)/".',
    );
    const advised = conf(
      '<Location "/">',
      "  SetEnvIfExpr \"reqenv('UNIQUE_ID') =~ /(.+)/\" REQ_ID=$1",
      "</Location>",
    );
    expect(lint(advised, WHOLE).diagnostics).toEqual([]);
    // In a virtual host the line is at server level too.
    const inHost = conf(
      "<VirtualHost *:80>",
      "  ServerName www.example.com",
      '  SetEnvIf UNIQUE_ID "(.+)" REQ_ID=$1',
      "</VirtualHost>",
    );
    expect(only(RULE, inHost).message).toContain("inside a section such as");
    // A .htaccess file is read inside a section already.
    expect(only(RULE, text, { fileKind: "htaccess" }).message).not.toContain(
      "inside a section",
    );
  });

  it("leaves real headers, special attributes and the config's own variables alone", () => {
    const silent = [
      'SetEnvIf Time "^12" NOON',
      'SetEnvIf Https "on" X',
      'SetEnvIf REQUEST_URI "x" X',
      'SetEnvIf remote_addr "x" X',
      'SetEnvIf Content-Type "json" X',
      'SetEnvIf HTTP_SESSION "x" X',
      'SetEnvIf ${NAME} "x" X',
      'SetEnvIfExpr "%{QUERY_STRING} =~ /x/" X',
    ];
    for (const line of silent) expect(find(RULE, conf(line))).toEqual([]);
    // A variable of that name is set in the file: a chain, not a mistake.
    expect(
      find(
        RULE,
        conf(
          'SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on',
          "SetEnvIf HTTPS on SECURE",
        ),
      ),
    ).toEqual([]);
    expect(
      find(RULE, conf("SetEnvIf HTTPS on SECURE"), {
        knownVariables: ["https"],
      }),
    ).toEqual([]);
  });

  it("knows that mod_rewrite sets SCRIPT_URL before a SetEnvIf inside a section", () => {
    const inSection = conf(
      "RewriteEngine On",
      "<Directory /srv/www>",
      '  SetEnvIf SCRIPT_URL "^/shop/" IN_SHOP',
      "</Directory>",
    );
    expect(find(RULE, inSection)).toEqual([]);
    const text = conf("RewriteEngine On", 'SetEnvIf SCRIPT_URL "^/shop/" X');
    expect(under(text, only(RULE, text))).toBe("SCRIPT_URL");
  });

  it("does not need the whole configuration", () => {
    const found = only(RULE, conf('SetEnvIf HTTP_HOST "x" X'), {
      wholeConfig: false,
    });
    expect(found.severity).toBe("warning");
  });

  it("keeps reporting CGI names when another line has a variable name that is not known", () => {
    const text = conf(
      "SetEnvIf Origin . ${NAME}=1",
      'SetEnvIf HTTP_HOST "x" A',
      "SetEnvIf HTTPS on B",
    );
    // HTTPS may be what ${NAME} sets; HTTP_HOST is never set by hand.
    expect(find(RULE, text).map((d) => under(text, d))).toEqual(["HTTP_HOST"]);
  });

  it("reads a single word in one letter case as the server variable", () => {
    for (const name of ["https", "HTTPS", "ipv6", "HANDLER", "time"]) {
      const text = conf(`SetEnvIf ${name} "on" X`);
      expect(under(text, only(RULE, text))).toBe(name);
    }
    const text = conf('SetEnvIf https "on" TLS');
    expect(applyFix(text, only(RULE, text).fixes?.[0])).toBe(
      conf('SetEnvIfExpr "%{HTTPS} =~ /on/" TLS'),
    );
  });

  it("still reports when the line that sets the variable does not run first", () => {
    const later = conf(
      "SetEnvIf HTTPS on SECURE",
      'SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on',
    );
    const found = only(RULE, later);
    expect(under(later, found)).toBe("HTTPS");
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'The SetEnvIf on line 2 does not set HTTPS before this line runs, so SetEnvIf sees only a request header of that name, which a client can send. To test the server\'s own value, use SetEnvIfExpr "%{HTTPS} =~ /on/".',
    );
    // The writer means the variable of line 2, which %{HTTPS} would not read.
    expect(found.fixes).toBeUndefined();

    const otherHost = conf(
      "<VirtualHost *:80>",
      "  ServerName a.example.com",
      '  SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on',
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "  ServerName b.example.com",
      "  SetEnvIf HTTPS on SECURE",
      "</VirtualHost>",
    );
    const elsewhere = only(RULE, otherHost);
    expect(elsewhere.range.start.line).toBe(6);
    expect(elsewhere.message).toContain(
      "The SetEnvIf on line 3 does not set HTTPS before this line runs",
    );
    expect(elsewhere.fixes).toBeUndefined();

    const header = conf(
      'SetEnvIf HTTP_HOST "example" OURS',
      "SetEnvIf Origin . HTTP_HOST=1",
    );
    const named = only(RULE, header);
    expect(named.fixes).toBeUndefined();
    expect(named.message).toBe(
      "The SetEnvIf on line 2 does not set HTTP_HOST before this line runs, so SetEnvIf sees only a request header of that name, which a client can send. To test the request header, write its name: Host.",
    );
  });

  it("leaves a variable that SetEnv sets too late to the rule about SetEnv", () => {
    const text = conf("SetEnv HTTPS on", "SetEnvIf HTTPS on SECURE");
    expect(find(RULE, text)).toEqual([]);
    expect(find("env-setenv-too-late", text)).toHaveLength(1);
  });

  it("is a note without a fix for HTTPS when another file may set it", () => {
    const text = conf("SetEnvIf HTTPS on SECURE");
    for (const options of [
      { wholeConfig: false },
      { fileKind: "htaccess" },
    ] satisfies LintOptions[]) {
      const found = only(RULE, text, options);
      // One step below the certain case, as env-ssl-variable-too-late does.
      expect(found.severity).toBe("information");
      expect(
        only("env-ssl-variable-too-late", conf("RewriteCond %{ENV:HTTPS} on"), {
          ...options,
          rules: { "rewrite-cond-without-rule": "off" },
        }).severity,
      ).toBe("information");
      expect(found.fixes).toBeUndefined();
      expect(found.message).toBe(
        'Unless another file sets a variable named HTTPS earlier, SetEnvIf sees only a request header of that name, which a client can send. To test the server\'s own value, use SetEnvIfExpr "%{HTTPS} =~ /on/".',
      );
    }
    // No file sets a variable named QUERY_STRING by hand.
    const query = only(RULE, conf('SetEnvIf QUERY_STRING "x" X'), {
      wholeConfig: false,
    });
    expect(query.severity).toBe("warning");
    expect(query.fixes).toHaveLength(1);
  });

  it("stays silent when a macro that the file uses may set the variable", () => {
    const named = conf(
      "<Macro ProxyTls>",
      '  SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on',
      "</Macro>",
      "Use ProxyTls",
      "SetEnvIf HTTPS on SECURE",
    );
    expect(find(RULE, named)).toEqual([]);
    const parameter = conf(
      "<Macro Flag $name>",
      '  SetEnvIf Request_URI "^" $name=1',
      "</Macro>",
      "Use Flag HTTPS",
      "SetEnvIf HTTPS on SECURE",
      'SetEnvIf HTTP_HOST "example" OURS',
    );
    // HTTPS may be what $name stands for; HTTP_HOST is never set by hand.
    expect(find(RULE, parameter).map((d) => under(parameter, d))).toEqual([
      "HTTP_HOST",
    ]);
    // A macro that is not used, or that sets another name, changes nothing.
    const unused = named.replace("Use ProxyTls\n", "");
    expect(find(RULE, unused)).toHaveLength(1);
    const other = named.replace("HTTPS=on", "PROXIED");
    expect(find(RULE, other)).toHaveLength(1);
    // SetEnv in a macro runs as late as SetEnv outside one.
    const late = conf(
      "<Macro LateTls>",
      "  SetEnv HTTPS on",
      "</Macro>",
      "Use LateTls",
      "SetEnvIf HTTPS on SECURE",
    );
    expect(find(RULE, late)).toHaveLength(1);
  });

  it("can be turned off", () => {
    expect(
      find(RULE, conf('SetEnvIf HTTP_HOST "x" X'), {
        rules: { [RULE]: "off" },
      }),
    ).toEqual([]);
  });
});

describe("setenvif-attribute-not-a-name", () => {
  const RULE = "setenvif-attribute-not-a-name";

  it("underlines the attribute and offers the header a %{HTTP_...} form stands for", () => {
    const text = conf('SetEnvIf %{HTTP_HOST} "^www\\." HAS_WWW');
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{HTTP_HOST}");
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      "SetEnvIf takes %{HTTP_HOST} as a pattern for request header names, and no header name matches it, so this line never applies. Write the header name: Host.",
    );
    // With the fix the line starts to match, and HAS_WWW is set where it never was.
    expect(found.fixes?.[0]?.applicability).toBe("manual");
    expect(applyFix(text, found.fixes?.[0])).toBe(
      conf('SetEnvIf Host "^www\\." HAS_WWW'),
    );
  });

  it("is an error when the variable it never sets decides who gets in", () => {
    const text = conf(
      'SetEnvIf %{HTTP_HOST} "^admin\\." IS_ADMIN',
      "<Directory /srv/www/admin>",
      "  Require env IS_ADMIN",
      "</Directory>",
    );
    const found = only(RULE, text);
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      "SetEnvIf takes %{HTTP_HOST} as a pattern for request header names, and no header name matches it, so this line never applies. Write the header name: Host. An access rule reads IS_ADMIN, so who gets in depends on this line.",
    );
    expect(found.fixes?.[0]?.applicability).toBe("manual");
    const spaced = conf(
      'SetEnvIf "User Agent" "bot" bad',
      "<Directory /srv/www>",
      "  Require all granted",
      "  Require not env bad",
      "</Directory>",
    );
    expect(only(RULE, spaced).severity).toBe("error");
  });

  it("takes the name out of a %{Name}i form", () => {
    const text = conf('SetEnvIf "%{User-Agent}i" "bot" IS_BOT');
    const found = only(RULE, text);
    expect(under(text, found)).toBe('"%{User-Agent}i"');
    expect(applyFix(text, found.fixes?.[0])).toBe(
      conf('SetEnvIf User-Agent "bot" IS_BOT'),
    );
  });

  it("takes the colon off a header name", () => {
    const text = conf('SetEnvIf Host: "x" A');
    expect(applyFix(text, only(RULE, text).fixes?.[0])).toBe(
      conf('SetEnvIf Host "x" A'),
    );
  });

  it("points to SetEnvIfExpr for a server variable, an environment variable or a call", () => {
    const variable = only(RULE, conf('SetEnvIf %{QUERY_STRING} "x" A'));
    expect(variable.fixes).toBeUndefined();
    expect(variable.message).toContain(
      'Use SetEnvIfExpr "%{QUERY_STRING} =~ /regex/" instead.',
    );
    expect(only(RULE, conf('SetEnvIf %{APP_MODE}e "x" A')).message).toContain(
      "Use SetEnvIfExpr \"reqenv('APP_MODE') =~ /regex/\" instead.",
    );
    expect(only(RULE, conf("SetEnvIf \"req('Host')\" x A")).message).toContain(
      "Use SetEnvIfExpr \"req('Host') =~ /regex/\" instead.",
    );
  });

  it("suggests hyphens for a name with spaces, without a fix", () => {
    const text = conf('SetEnvIf "User Agent" "bot" IS_BOT');
    const found = only(RULE, text);
    expect(under(text, found)).toBe('"User Agent"');
    expect(found.fixes).toBeUndefined();
    expect(found.message).toBe(
      'SetEnvIf takes "User Agent" as a pattern for request header names, and no header name matches it, so this line never applies. Write the header name with hyphens: User-Agent.',
    );
  });

  it("leaves patterns over header names alone", () => {
    const silent = [
      'SetEnvIf ^TS "^[a-z]" HAVE_TS',
      'SetEnvIf ^X-Forwarded- "." FWD',
      'SetEnvIf X-.{3}-Id "." A',
      'SetEnvIf ^(Origin|Referer)$ "." A',
      'SetEnvIf ^(?i:x-request-id)$ "." A',
      'SetEnvIf ^(?=X-) "." A',
      'SetEnvIf ^X-[[:alnum:]]+$ "." A',
      'SetEnvIf "X-Foo[ -]Bar" "." A',
      'SetEnvIf Host:? "." A',
      'SetEnvIf OID("2.16.840.1.113730.1.13") "(.*)" Comment=$1',
      'SetEnvIf oid("2.5.29.17") "(.*)" San=$1',
      'SetEnvIf ${HEADER} "." A',
      'SetEnvIf X-Forwarded-Proto "^https$" A',
    ];
    for (const line of silent) expect(find(RULE, conf(line))).toEqual([]);
    expect(
      find(RULE, conf('SetEnvIf "{{a}} {{b}}" "." A'), { templates: true }),
    ).toEqual([]);
  });

  it("reports a pattern that needs a space, which no header name has", () => {
    for (const attribute of ['"Host "', '" Host"', '"^X-Forwarded .*$"']) {
      const text = conf(`SetEnvIf ${attribute} "example" X`);
      const found = only(RULE, text);
      expect(under(text, found)).toBe(attribute);
      expect(found.message).toBe(
        `SetEnvIf takes ${attribute} as a pattern for request header names, and no header name matches it, so this line never applies. Write a header name here; none has a space.`,
      );
      expect(found.fixes).toBeUndefined();
    }
    const silent = [
      '"^X-Forwarded ?For$"',
      '"^X[- ]Forwarded"',
      '"^(X Forwarded For|X-Forwarded-For)$"',
      '"(?x) ^X-Forwarded"',
      '"^X-Forwarded *"',
    ];
    for (const attribute of silent) {
      expect(find(RULE, conf(`SetEnvIf ${attribute} "." X`))).toEqual([]);
    }
  });

  it("can be turned off", () => {
    expect(
      find(RULE, conf('SetEnvIf %{HTTP_HOST} "x" A'), {
        rules: { [RULE]: "off" },
      }),
    ).toEqual([]);
  });
});

describe("setenvif-value-not-expanded", () => {
  const RULE = "setenvif-value-not-expanded";

  it("underlines the part that is not evaluated", () => {
    const text = conf('SetEnvIfExpr "true" CSP_NONCE=%{md5:%{UNIQUE_ID}}');
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{md5:%{UNIQUE_ID}}");
    // The same level as a Substitute rule that keeps its %{...} as text.
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'SetEnvIfExpr stores %{md5:%{UNIQUE_ID}} as literal text: only $0 to $9 are replaced in a value. Compute the value in the test of a SetEnvIfExpr line and capture it with a group, as in SetEnvIfExpr "... =~ /(.+)/" CSP_NONCE=$1.',
    );
    expect(found.fixes).toBeUndefined();
  });

  it("finds the part inside a quoted argument", () => {
    const text = conf('BrowserMatch "bot" "note=id %{UNIQUE_ID}e seen"');
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{UNIQUE_ID}e");
    expect(found.message).toContain(
      "To copy UNIQUE_ID, use RewriteRule ^ - [E=note:%{ENV:UNIQUE_ID}].",
    );
  });

  it("covers the value of SetEnv, where nothing at all is replaced", () => {
    const text = conf('SetEnv TRACE_ID "%{reqenv:UNIQUE_ID}"');
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{reqenv:UNIQUE_ID}");
    expect(found.message).toBe(
      "SetEnv stores %{reqenv:UNIQUE_ID} as literal text: nothing in the value is evaluated. To copy UNIQUE_ID, use RewriteRule ^ - [E=TRACE_ID:%{ENV:UNIQUE_ID}].",
    );
  });

  it("underlines a whole function call and names a header that was meant to be copied", () => {
    const call = conf('SetEnv HOST_LC "tolower(%{HTTP_HOST})"');
    expect(under(call, only(RULE, call))).toBe("tolower(%{HTTP_HOST})");
    const nested = conf("SetEnvIf Request_URI . N=md5(reqenv('UNIQUE_ID'))-x");
    expect(under(nested, only(RULE, nested))).toBe("md5(reqenv('UNIQUE_ID'))");
    const header = only(RULE, conf('SetEnv UA "%{User-Agent}i"'));
    expect(header.message).toContain(
      'To copy the header, use SetEnvIf User-Agent "(.*)" UA=$1.',
    );
  });

  it("reports each value of a line", () => {
    const text = conf("SetEnvIf Request_URI . A=%{X}e B=ok C=%{HTTP_HOST}");
    expect(find(RULE, text).map((d) => under(text, d))).toEqual([
      "%{X}e",
      "%{HTTP_HOST}",
    ]);
  });

  it("leaves literal text alone", () => {
    const silent = [
      'SetEnvIf Request_URI "\\.(.*)$" EXTENSION=$1',
      'SetEnvIf Request_URI "^/sale" DISCOUNT=100%',
      'SetEnvIf Request_URI "^/sale" DISCOUNT=100%{',
      'SetEnv DATE_FORMAT "%{%Y-%m-%d}t"',
      'SetEnvIf Request_URI "^/docs/" "NOTE=see file (2)"',
      'SetEnvIf Request_URI "^/docs/" NOTE=replace(d)',
      "SetEnvIf Request_URI . !%{X}e",
      "SetEnv PREFIX ${HOME}/%{x}",
      "SetEnv %{X}e",
      "PassEnv %{X}e",
      'Header set X-Id "%{UNIQUE_ID}e"',
      "RewriteRule ^ - [E=REQ_ID:%{ENV:UNIQUE_ID}]",
    ];
    for (const line of silent) expect(find(RULE, conf(line))).toEqual([]);
    expect(
      find(RULE, conf("SetEnv NONCE {{nonce}}%{X}e"), { templates: true }),
    ).toEqual([]);
  });

  it("names a lookup that works in a RewriteRule for mod_ssl's variables", () => {
    // %{ENV:HTTPS} is still empty when a RewriteRule runs.
    const cases: [string, string][] = [
      ["%{ENV:HTTPS}", "[E=COPY:%{HTTPS}]"],
      ["%{ENV:SSL_PROTOCOL}", "[E=COPY:%{SSL:SSL_PROTOCOL}]"],
      ["%{ENV:ORIGINAL}", "[E=COPY:%{ENV:ORIGINAL}]"],
    ];
    for (const [value, flag] of cases) {
      const found = only(RULE, conf(`SetEnv COPY ${value}`));
      expect(found.message).toContain(`use RewriteRule ^ - ${flag}.`);
    }
  });

  it("can be turned off", () => {
    expect(
      find(RULE, conf("SetEnv A %{B}e"), { rules: { [RULE]: "off" } }),
    ).toEqual([]);
  });
});

describe("setenvif-quoted-value-split", () => {
  const RULE = "setenvif-quoted-value-split";

  it("underlines from the variable name to the closing quote", () => {
    const text = conf('SetEnvIf Request_URI "^/admin" REALM="Admin area" x');
    const found = only(RULE, text);
    expect(under(text, found)).toBe('REALM="Admin area"');
    expect(found.severity).toBe("warning");
    // The two pieces stand in square brackets, each with its own quote mark.
    expect(found.message).toBe(
      'The server splits this at the space: REALM gets the value ["Admin], with the quote mark in it, and a second variable named [area"] is set. Quote the whole argument: "REALM=Admin area".',
    );
    // REALM gets another value and the variable area" is gone.
    expect(found.fixes?.[0]?.applicability).toBe("manual");
    expect(applyFix(text, found.fixes?.[0])).toBe(
      conf('SetEnvIf Request_URI "^/admin" "REALM=Admin area" x'),
    );
  });

  it("leaves the fix to a person when a word of the value may be a variable of its own", () => {
    const text = conf('SetEnvIf Request_URI "^/admin" REALM="Admin mode=on"');
    const found = only(RULE, text);
    expect(found.fixes?.[0]?.applicability).toBe("manual");
    expect(applyFix(text, found.fixes?.[0])).toBe(
      conf('SetEnvIf Request_URI "^/admin" "REALM=Admin mode=on"'),
    );
  });

  it("names every extra variable of a longer value", () => {
    const text = conf('BrowserMatch "MSIE" note="an old  browser" nokeepalive');
    const found = only(RULE, text);
    expect(under(text, found)).toBe('note="an old  browser"');
    expect(found.message).toContain(
      'note gets the value ["an], with the quote mark in it, and variables named [old] and [browser"] are set',
    );
    // The spaces between the words are kept as written.
    expect(applyFix(text, found.fixes?.[0])).toBe(
      conf('BrowserMatch "MSIE" "note=an old  browser" nokeepalive'),
    );
  });

  it("covers single quotes and SetEnvIfExpr", () => {
    const text = conf("SetEnvIfExpr \"-R '10.0.0.0/8'\" KIND='internal net'");
    expect(applyFix(text, only(RULE, text).fixes?.[0])).toBe(
      conf('SetEnvIfExpr "-R \'10.0.0.0/8\'" "KIND=internal net"'),
    );
  });

  it("reports two split values on one line separately", () => {
    const text = conf('SetEnvIf Request_URI x A="a b" B="c d"');
    expect(find(RULE, text).map((d) => under(text, d))).toEqual([
      'A="a b"',
      'B="c d"',
    ]);
  });

  it("gives no fix when a backslash or a line break is in the way", () => {
    const escaped = only(RULE, conf('SetEnvIf Request_URI x A="a\\ b c"'));
    expect(escaped.fixes).toBeUndefined();
    const text = conf('SetEnvIf Request_URI x A="a \\', '    b"');
    const continued = only(RULE, text);
    expect(continued.fixes).toBeUndefined();
    expect(continued.message).toContain('Quote the whole argument: "A=...".');
  });

  it("leaves values that are one argument alone", () => {
    const silent = [
      'SetEnvIf Request_URI "^/admin" "REALM=Admin area"',
      'SetEnvIf Request_URI "^/admin" REALM=Admin',
      'SetEnvIf Request_URI "^/admin" REALM="Admin"',
      'SetEnvIf Request_URI "^/admin" REALM="Admin other',
      'SetEnvIf Request_URI "^/admin" REALM="Admin "area"',
      'SetEnvIf Request_URI "^/admin" REALM="Admin ${REST}"',
      'SetEnvIf Request_URI "^/a b" X',
      'SetEnv REALM "Admin area"',
    ];
    for (const line of silent) expect(find(RULE, conf(line))).toEqual([]);
  });

  it("does not take the regex of a line for a variable", () => {
    // The second argument is the regex, whatever it looks like.
    expect(find(RULE, conf('SetEnvIf Cookie a="b c" SEEN'))).toEqual([]);
    const text = conf('BrowserMatch bot a="b c"');
    expect(under(text, only(RULE, text))).toBe('a="b c"');
  });

  it("takes the other kind of quote inside the value as plain text", () => {
    const text = conf('SetEnvIf Host "example" MSG="it\'s fine" OTHER=1');
    const found = only(RULE, text);
    expect(under(text, found)).toBe('MSG="it\'s fine"');
    expect(found.message).toBe(
      'The server splits this at the space: MSG gets the value ["it\'s], with the quote mark in it, and a second variable named [fine"] is set. Quote the whole argument: "MSG=it\'s fine".',
    );
    expect(applyFix(text, found.fixes?.[0])).toBe(
      conf('SetEnvIf Host "example" "MSG=it\'s fine" OTHER=1'),
    );

    // The new quotes must not end at a quote of the value.
    const single = conf('SetEnvIf Host "example" MSG=\'5" wide screen\'');
    expect(applyFix(single, only(RULE, single).fixes?.[0])).toBe(
      conf('SetEnvIf Host "example" \'MSG=5" wide screen\''),
    );

    const silent = [
      // A quoted word in the middle is an argument of its own.
      'SetEnvIf Host "example" MSG=\'say "hi" now\'',
      'SetEnvIf Host "example" MSG="a"b c"',
    ];
    for (const line of silent) expect(find(RULE, conf(line))).toEqual([]);
  });

  it("can be turned off", () => {
    expect(
      find(RULE, conf('SetEnvIf Request_URI x A="a b"'), {
        rules: { [RULE]: "off" },
      }),
    ).toEqual([]);
  });
});

describe("setenvif-env-chain-spoofable", () => {
  const RULE = "setenvif-env-chain-spoofable";

  it("underlines the attribute of the second line and offers SetEnvIfExpr", () => {
    const text = conf(
      'SetEnvIf Remote_Addr "^10\\." internal',
      "SetEnvIf internal 1 trusted",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("internal");
    expect(found.range.start.line).toBe(1);
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      'A client can choose the result of this test by sending a request header named "internal", which SetEnvIf reads before the variable. Use SetEnvIfExpr "reqenv(\'internal\') =~ /1/", which reads the variable only.',
    );
    // A header of that name may be what the writer wants to accept.
    expect(found.fixes?.[0]?.applicability).toBe("manual");
    expect(applyFix(text, found.fixes?.[0])).toBe(
      conf(
        'SetEnvIf Remote_Addr "^10\\." internal',
        "SetEnvIfExpr \"reqenv('internal') =~ /1/\" trusted",
      ),
    );
  });

  it("is a warning when the result decides access, also through a further line", () => {
    const direct = conf(
      'SetEnvIf X-Forwarded-For "^192\\.168\\." from_lan',
      "SetEnvIf from_lan 1 allow_admin",
      '<Location "/admin">',
      "    Require env allow_admin",
      "</Location>",
    );
    const found = only(RULE, direct);
    expect(found.severity).toBe("warning");
    expect(found.message).toContain(
      "and the result is used for access control",
    );

    const indirect = conf(
      'SetEnvIf Remote_Addr "^10\\." internal',
      "SetEnvIf internal 1 staff",
      "SetEnvIf staff 1 may_edit",
      '<Location "/edit">',
      "    Order deny,allow",
      "    Deny from all",
      "    Allow from env=may_edit",
      "</Location>",
    );
    expect(find(RULE, indirect).map((d) => d.severity)).toEqual([
      "warning",
      "warning",
    ]);
  });

  it("keeps the case flag and the groups a value uses", () => {
    const text = conf(
      'BrowserMatch "(bot|spider)" crawler=$1',
      'SetEnvIfNoCase crawler "^(b)ot$" kind=$1',
      "SetEnvIf crawler bot whole=$0",
    );
    const found = find(RULE, text);
    expect(found).toHaveLength(2);
    expect(applyFix(text, found[0]!.fixes?.[0])).toContain(
      "SetEnvIfExpr \"reqenv('crawler') =~ /^(b)ot$/i\" kind=$1\n",
    );
    // Without a group SetEnvIfExpr would not fill $0, so the line stays.
    expect(found[1]!.fixes).toBeUndefined();
    expect(found[1]!.message).toContain("\"reqenv('crawler') =~ /regex/\"");
  });

  it("sees a main-server setter from a virtual host and a server-level RewriteRule", () => {
    const text = conf(
      'SetEnvIf Remote_Addr "^10\\." internal',
      "<VirtualHost *:80>",
      "    RewriteEngine On",
      "    RewriteRule ^/a - [E=in_a:1]",
      "    <Location /x>",
      "        SetEnvIf internal 1 trusted",
      "        SetEnvIf in_a 1 a_seen",
      "    </Location>",
      "</VirtualHost>",
    );
    expect(find(RULE, text).map((d) => under(text, d))).toEqual([
      "internal",
      "in_a",
    ]);
  });

  it("stays silent when no earlier line sets the variable for these requests", () => {
    // The setter comes later in the same step of the request.
    expect(
      find(
        RULE,
        conf("SetEnvIf internal 1 trusted", "SetEnvIf Remote_Addr . internal"),
      ),
    ).toEqual([]);
    // The setter is in another virtual host.
    expect(
      find(
        RULE,
        conf(
          "<VirtualHost *:80>",
          "    SetEnvIf Remote_Addr . internal",
          "</VirtualHost>",
          "<VirtualHost *:81>",
          "    SetEnvIf internal 1 trusted",
          "</VirtualHost>",
        ),
      ),
    ).toEqual([]);
    // A SetEnvIf inside a section runs after every server-level one.
    expect(
      find(
        RULE,
        conf(
          "<Directory /srv/www>",
          "    SetEnvIf Remote_Addr . internal",
          "</Directory>",
          "SetEnvIf internal 1 trusted",
        ),
      ),
    ).toEqual([]);
  });

  it("leaves expressions, special attributes and usual header names alone", () => {
    expect(
      find(
        RULE,
        conf(
          'SetEnvIf Remote_Addr "^10\\." internal',
          "SetEnvIfExpr \"reqenv('internal') == '1'\" trusted",
          'SetEnvIf Request_Method "^OPTIONS$" preflight',
        ),
      ),
    ).toEqual([]);
    // "Origin" on the second line is the request header of that name.
    expect(
      find(
        RULE,
        conf(
          'SetEnvIf Origin "^https://(a|b)\\.example\\.com$" ORIGIN=$0',
          'SetEnvIf Origin "\\.example\\.com$" SAME_SITE',
          "SetEnvIf Remote_Addr . X-Internal=1",
          "SetEnvIf X-Internal 1 trusted",
        ),
      ),
    ).toEqual([]);
  });

  it("can be turned off", () => {
    expect(
      find(
        RULE,
        conf("SetEnvIf Remote_Addr . internal", "SetEnvIf internal 1 trusted"),
        { rules: { [RULE]: "off" } },
      ),
    ).toEqual([]);
  });
});

describe("setenvifexpr-backref-without-match", () => {
  const RULE = "setenvifexpr-backref-without-match";

  it("underlines the backreference and says what the server may do", () => {
    const text = conf('SetEnvIfExpr "true" A=1 "CSP_NONCE=n-$1-$2"');
    const found = only(RULE, text);
    expect(under(text, found)).toBe("$1");
    expect(found.range.start.character).toBe(text.indexOf("$1"));
    expect(found.range.start.character).toBe(37);
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      "$1 has no value here: the expression has no =~ match with a group. The server answers 500 (AH01505) or stores leftover data; capture the value with a group, as in =~ /(.+)/.",
    );
    expect(found.fixes).toBeUndefined();
  });

  it("says that a regex without a group does not even fill $0", () => {
    const found = only(
      RULE,
      conf('SetEnvIfExpr "%{REQUEST_URI} =~ m#^/api/#" API_PATH=$0'),
    );
    expect(found.severity).toBe("error");
    expect(found.message).toContain(
      "the regular expression of =~ has no group, so not even $0 is filled in",
    );
  });

  const ALWAYS_LITERAL =
    "Whenever this expression is true, the last =~ match with a group has failed, so the server stores the literal text $1. Join a =~ match that has a group with && and put it last.";

  it("is an error when the expression is only true after the match with the group has failed", () => {
    // Measured on httpd 2.4.67: a failed match, and a !~ that holds, store the text "$1".
    const never = [
      '"%{REQUEST_URI} !~ m#^/(zz)/#"',
      '"!(%{REQUEST_URI} =~ m#^/(app)/#)"',
      '"-n %{HTTP_HOST} && ! %{REQUEST_URI} =~ m#^/(app)/#"',
      // The last match with a group decides, and here it must not match.
      '"%{REQUEST_URI} =~ m#^/(app)/# && %{HTTP_HOST} !~ /^(www)/"',
    ];
    for (const expression of never) {
      const text = conf(`SetEnvIfExpr ${expression} APP=$1`);
      const found = only(RULE, text);
      expect(found.severity).toBe("error");
      expect(under(text, found)).toBe("$1");
      expect(found.message).toBe(ALWAYS_LITERAL);
    }
  });

  it("is a warning when the expression can be true after the match has failed", () => {
    const optional = [
      "\"%{REQUEST_URI} =~ m#^/(app)/# || %{REQUEST_METHOD} == 'POST'\"",
      // The last match with a group decides, and this one may fail.
      '"%{REQUEST_URI} =~ m#^/(app)/# && (%{HTTP_HOST} =~ /^(www)\\./ || -n %{HTTP_HOST})"',
    ];
    for (const expression of optional) {
      const text = conf(`SetEnvIfExpr ${expression} APP=$1`);
      const found = only(RULE, text);
      expect(found.severity).toBe("warning");
      expect(under(text, found)).toBe("$1");
      expect(found.message).toBe(
        "This expression can be true after the =~ match with the group has failed, and $1 is then stored as the literal text $1. Join a =~ match that has a group with && and put it last.",
      );
    }
  });

  it("is a warning when the expression can be true before any match with a group has run", () => {
    // "||" stops at the first part that is true, so the match is never tried.
    const skipped = only(
      RULE,
      conf(
        'SetEnvIfExpr "-n %{HTTP_COOKIE} || %{HTTP_HOST} =~ /^(www)\\./" V=$1',
      ),
    );
    expect(skipped.severity).toBe("warning");
    expect(skipped.message).toBe(
      "This expression can be true before any =~ match with a group has run, and the server then answers 500 (AH01505) or stores leftover data. Join a =~ match that has a group with && and put it last.",
    );
    const either = only(
      RULE,
      conf(
        "SetEnvIfExpr \"(-n %{HTTP_HOST} && %{REQUEST_URI} =~ m#^/(app)/#) || %{REQUEST_METHOD} == 'POST'\" V=$1",
      ),
    );
    expect(either.severity).toBe("warning");
    expect(either.message).toBe(
      "This expression can be true before any =~ match with a group has run, and the server then answers 500 (AH01505) or stores leftover data; after a failed match it stores the literal text $1. Join a =~ match that has a group with && and put it last.",
    );
  });

  it("stays silent when every way to be true ends with a match that filled the groups", () => {
    // Measured on httpd 2.4.67: whichever side of "||" matched has filled $1.
    const silent = [
      'SetEnvIfExpr "%{HTTP_HOST} =~ /^(www)\\./ || %{REQUEST_URI} =~ m#^/(app)/#" APP=$1',
      'SetEnvIfExpr "%{HTTP_HOST} =~ /^(a)/ || %{HTTP_HOST} =~ /^(b)/ || %{HTTP_HOST} =~ /^(c)/" SITE=$1',
    ];
    for (const line of silent) expect(find(RULE, conf(line))).toEqual([]);
    // One side without a group is enough for a finding again.
    expect(
      find(
        RULE,
        conf(
          'SetEnvIfExpr "%{HTTP_HOST} =~ /^www\\./ || %{REQUEST_URI} =~ m#^/(app)/#" APP=$1',
        ),
      ),
    ).toHaveLength(1);
  });

  it("stays silent when the match with the group is required", () => {
    const silent = [
      'SetEnvIfExpr "%{REQUEST_URI} =~ m#^/([^/]+)/#" APP=$1',
      "SetEnvIfExpr \"%{REQUEST_URI} =~ m#^/(app)/# && %{REQUEST_METHOD} != 'POST'\" APP=$1",
      'SetEnvIfExpr "%{REQUEST_URI} =~ m#^/(app)/# && %{HTTP_HOST} !~ /^www/" APP=$1',
      // "||" and "!" inside a regex or a string are not operators.
      'SetEnvIfExpr "%{REQUEST_URI} =~ m#^/(a||b!)/#" APP=$1',
      "SetEnvIfExpr \"%{REQUEST_URI} =~ m#^/(app)/# && %{HTTP_HOST} == 'a||!b'\" APP=$1",
      'SetEnvIfExpr "%{HTTP_HOST} =~ /^(?<site>[a-z]+)\\./" SITE=$1',
    ];
    for (const line of silent) expect(find(RULE, conf(line))).toEqual([]);
  });

  it("leaves values without a backreference alone", () => {
    const silent = [
      "SetEnvIfExpr \"-R '10.0.0.0/8'\" rfc1918",
      'SetEnvIfExpr "true" PRICE=\\$1',
      'SetEnvIfExpr "true" PRICE=5$',
      'SetEnvIfExpr "true" PRICE=$x',
      'SetEnvIfExpr "true" !$1',
      'SetEnvIf Request_URI "^/" A=$1',
      'SetEnvIfExpr "${TEST}" A=$1',
    ];
    for (const line of silent) expect(find(RULE, conf(line))).toEqual([]);
    expect(
      find(RULE, conf('SetEnvIfExpr "{{test}}" A=$1'), { templates: true }),
    ).toEqual([]);
  });

  it("looks at where the ! and the || stand, not only whether there is one", () => {
    const required = [
      '"! -z %{HTTP_HOST} && %{HTTP_HOST} =~ /^(.+)\\.example\\.com$/"',
      "\"!(%{REQUEST_METHOD} == 'OPTIONS') && %{HTTP_HOST} =~ /^(.+)\\.example\\.com$/\"",
      "\"(%{REQUEST_METHOD} == 'GET' || %{REQUEST_METHOD} == 'HEAD') && %{REQUEST_URI} =~ m#^/dl/(.+)#\"",
      "\"%{REQUEST_URI} =~ m#^/dl/(.+)# && !(%{REQUEST_METHOD} == 'POST' || %{REQUEST_METHOD} == 'PUT')\"",
      '"((%{REQUEST_URI} =~ m#^/dl/(.+)#) && -n %{HTTP_HOST})"',
      // The later match is required and fills $1 again.
      '"(%{HTTP_HOST} =~ /^(www)\\./ || -n %{HTTP_HOST}) && %{REQUEST_URI} =~ m#^/dl/(.+)#"',
      '"%{HTTP_HOST} !~ /^(www)\\./ && %{REQUEST_URI} =~ m#^/dl/(.+)#"',
    ];
    for (const expression of required) {
      expect(find(RULE, conf(`SetEnvIfExpr ${expression} V=$1`))).toEqual([]);
    }
    const optional = [
      '"-n %{HTTP_HOST} && !(-n %{HTTP_HOST} && %{REQUEST_URI} =~ m#^/(app)/#)"',
      "\"(-n %{HTTP_HOST} && %{REQUEST_URI} =~ m#^/(app)/#) || %{REQUEST_METHOD} == 'POST'\"",
      // The last match with a group decides, and this one may fail.
      '"%{REQUEST_URI} =~ m#^/(app)/# && (%{HTTP_HOST} =~ /^(www)\\./ || -n %{HTTP_HOST})"',
    ];
    for (const expression of optional) {
      const found = only(RULE, conf(`SetEnvIfExpr ${expression} V=$1`));
      expect(found.severity).toBe("warning");
    }
    // Only true when the match has failed: that is certain, so an error.
    expect(
      only(
        RULE,
        conf(
          'SetEnvIfExpr "-n %{HTTP_HOST} && ! %{REQUEST_URI} =~ m#^/(app)/#" V=$1',
        ),
      ).severity,
    ).toBe("error");
  });

  it("can be turned off", () => {
    expect(
      find(RULE, conf('SetEnvIfExpr "true" A=$1'), {
        rules: { [RULE]: "off" },
      }),
    ).toEqual([]);
  });
});
