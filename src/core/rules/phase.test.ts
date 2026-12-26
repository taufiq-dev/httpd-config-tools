import { describe, expect, it } from "vitest";
import type { Diagnostic, Fix } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";

/** A whole configuration whose module list is not shown, as in the fixtures. */
const WHOLE: LintOptions = { wholeConfig: true, assumeModulesLoaded: true };

/** A whole configuration that lists its own modules. */
const OWN_MODULES: LintOptions = {
  wholeConfig: true,
  assumeModulesLoaded: false,
};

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

describe("env-setenv-too-late", () => {
  const RULE = "env-setenv-too-late";

  const MAIN = conf(
    "SetEnv allow_all 1",
    '<Directory "/srv/www/site">',
    "    Require env allow_all",
    "</Directory>",
  );

  it("underlines the name where it is read and says which line runs first", () => {
    const found = only(RULE, MAIN);
    expect(under(MAIN, found)).toBe("allow_all");
    expect(found.range.start).toEqual({ line: 2, character: 16, offset: 63 });
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      'Require env is evaluated before SetEnv runs, so allow_all is still unset here. Set it early instead: SetEnvIf Request_URI "^" allow_all=1.',
    );
    expect(found.url).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_env.html#setenv",
    );
  });

  it("offers to turn the SetEnv line into a SetEnvIf line that always matches", () => {
    const found = only(RULE, MAIN);
    expect(found.fixes).toHaveLength(1);
    // Every line that reads the variable then sees it earlier: a person decides.
    expect(found.fixes?.[0]?.applicability).toBe("manual");
    expect(applyFix(MAIN, found.fixes?.[0])).toBe(
      conf(
        'SetEnvIf Request_URI "^" allow_all=1',
        '<Directory "/srv/www/site">',
        "    Require env allow_all",
        "</Directory>",
      ),
    );
  });

  it("quotes the new argument when the value has a space", () => {
    const text = conf(
      'SetEnv BANNER "two words"',
      "SetEnvIfExpr \"reqenv('BANNER') == 'two words'\" HAS_BANNER",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("reqenv('BANNER')");
    expect(applyFix(text, found.fixes?.[0])).toBe(
      conf(
        'SetEnvIf Request_URI "^" "BANNER=two words"',
        "SetEnvIfExpr \"reqenv('BANNER') == 'two words'\" HAS_BANNER",
      ),
    );
  });

  it("is a warning when the file is only part of a configuration", () => {
    const found = only(RULE, MAIN, { wholeConfig: false });
    expect(found.severity).toBe("warning");
  });

  it("is an error only where the read decides who gets in", () => {
    // Measured on httpd 2.4.67: each of these answers 403 to everyone.
    const access = [
      conf(
        "SetEnv ok 1",
        "<Directory /srv/www>",
        "  Require env ok",
        "</Directory>",
      ),
      conf(
        "SetEnv ok 1",
        "<Directory /srv/www>",
        "  Require expr \"-n reqenv('ok')\"",
        "</Directory>",
      ),
      conf(
        "SetEnv ok 1",
        "<Directory /srv/www>",
        "  Order deny,allow",
        "  Deny from all",
        "  Allow from env=ok",
        "</Directory>",
      ),
    ];
    for (const text of access) {
      expect(only(RULE, text).severity).toBe("error");
      expect(only(RULE, text, { wholeConfig: false }).severity).toBe("warning");
    }
    // A condition that never holds, and nothing else: the level of
    // env-directory-setenvif-too-late, which has the same outcome.
    const dead = [
      conf("SetEnv APP_MODE debug", 'SetEnvIf APP_MODE "debug" VERBOSE'),
      conf(
        "SetEnv M 1",
        "RewriteCond %{ENV:M} =1",
        "RewriteRule ^ /m.html [L]",
      ),
      conf(
        "SetEnv STAGE test",
        "<If \"reqenv('STAGE') == 'test'\">",
        "  Header set X-Robots-Tag noindex",
        "</If>",
      ),
    ];
    for (const text of dead) {
      expect(only(RULE, text).severity).toBe("warning");
      expect(only(RULE, text, { wholeConfig: false }).severity).toBe(
        "information",
      );
    }
    const inIf = conf(
      "<Directory /srv/www>",
      "  SetEnvIf Origin example CORS_OK",
      "  <If \"-n reqenv('CORS_OK')\">",
      "    Header set X-Cors 1",
      "  </If>",
      "</Directory>",
    );
    const neighbour = "env-directory-setenvif-too-late";
    expect(only(neighbour, inIf).severity).toBe("warning");
    expect(only(neighbour, inIf, { wholeConfig: false }).severity).toBe(
      "information",
    );
  });

  it("gives no fix when a SetEnvIf line would not set the same value in time", () => {
    const noFix = [
      // SetEnvIf would replace $1.
      conf("SetEnv A pa$1", "RewriteCond %{ENV:A} =x", "RewriteRule ^ - [L]"),
      // "A=" sets 1, not an empty value.
      conf("SetEnv A", "RewriteCond %{ENV:A} =x", "RewriteRule ^ - [L]"),
      // Two lines set it; replacing one changes which one wins.
      conf(
        "SetEnv A 1",
        "SetEnv A 2",
        "RewriteCond %{ENV:A} =1",
        "RewriteRule ^ - [L]",
      ),
      // The value is not final.
      conf(
        "SetEnv A ${VALUE}",
        "RewriteCond %{ENV:A} =1",
        "RewriteRule ^ - [L]",
      ),
    ];
    for (const text of noFix) {
      const found = only(RULE, text);
      expect(found.severity).toBe("warning");
      expect(found.fixes).toBeUndefined();
    }
    // A SetEnvIf inside the section would still run after the <If>.
    const inSection = conf(
      "<Directory /srv/www>",
      "    SetEnv E 5",
      "    <If \"-n reqenv('E')\">",
      "        Header set X-E 1",
      "    </If>",
      "</Directory>",
    );
    const found = only(RULE, inSection);
    expect(found.fixes).toBeUndefined();
    expect(found.message).toBe(
      "<If> is evaluated before SetEnv runs, so E is still unset here. Set it with SetEnvIf at server level instead, outside every section.",
    );
  });

  it("gives no fix when mod_setenvif is not loaded", () => {
    const text = conf(
      "LoadModule env_module modules/mod_env.so",
      "LoadModule rewrite_module modules/mod_rewrite.so",
      "SetEnv A 1",
      "RewriteEngine On",
      "RewriteCond %{ENV:A} =1",
      "RewriteRule ^ - [L]",
    );
    const found = only(RULE, text, OWN_MODULES);
    expect(under(text, found)).toBe("%{ENV:A}");
    expect(found.fixes).toBeUndefined();
  });

  it("reports every early reader of one variable", () => {
    const text = conf(
      "SetEnv A 1",
      "SetEnvIf A 1 B",
      "RewriteCond %{ENV:A} =1",
      "RewriteRule ^ - [L]",
      "<Location /x>",
      "    Order allow,deny",
      "    Allow from env=A",
      "</Location>",
    );
    expect(find(RULE, text).map((d) => under(text, d))).toEqual([
      "A",
      "%{ENV:A}",
      "env=A",
    ]);
  });

  it("names the right way to read a PassEnv variable, without a fix", () => {
    const text = conf(
      "PassEnv DEPLOY_ENV",
      '<Directory "/srv/www/site">',
      "    Require env DEPLOY_ENV",
      "</Directory>",
    );
    const found = only(RULE, text);
    expect(found.fixes).toBeUndefined();
    expect(found.message).toBe(
      "Require env is evaluated before PassEnv runs, so DEPLOY_ENV is still unset here. Use Require expr \"-n env('DEPLOY_ENV')\" instead, which reads the server's own environment.",
    );
    const expr = only(
      RULE,
      conf("PassEnv P", "SetEnvIfExpr \"reqenv('P') == 'x'\" P2"),
    );
    expect(expr.message).toContain("Read it with env('P') instead");
  });

  it("stays silent where a PassEnv variable is found in the server's own environment", () => {
    const text = conf(
      "PassEnv DEPLOY_ENV",
      "RewriteEngine On",
      "RewriteCond %{ENV:DEPLOY_ENV} =staging",
      "RewriteRule ^ - [E=NOINDEX:1]",
      "SetEnvIfExpr \"env('DEPLOY_ENV') == 'staging'\" STAGING",
      "SetEnvIfExpr \"osenv('DEPLOY_ENV') == 'staging'\" STAGING2",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("stays silent for readers that run after SetEnv", () => {
    const text = conf(
      "SetEnv A 1",
      'Header set X-A "%{A}e"',
      "Header set X-B b env=A",
      'RequestHeader set X-A "%{A}e"',
      'LogFormat "%{A}e" withenv',
      'CustomLog "/var/log/access.log" withenv env=A',
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("stays silent when another line sets the variable in time, or the name is not known", () => {
    expect(
      find(
        RULE,
        conf(
          "SetEnv A 1",
          "SetEnvIf Host . A=2",
          "RewriteCond %{ENV:A} =1",
          "RewriteRule ^ - [L]",
        ),
      ),
    ).toEqual([]);
    expect(
      find(RULE, conf("SetEnv ${NAME} 1", "<If \"-n reqenv('A')\">", "</If>")),
    ).toEqual([]);
    expect(
      find(
        RULE,
        conf("SetEnv {{name}} 1", "<If \"-n reqenv('A')\">", "</If>"),
        { templates: true },
      ),
    ).toEqual([]);
    expect(find(RULE, MAIN, { knownVariables: ["allow_all"] })).toEqual([]);
  });

  it("does not read lines inside <Macro> or a false <IfModule>", () => {
    expect(
      find(
        RULE,
        conf(
          "<Macro Gate $name>",
          "    SetEnv $name 1",
          "    Require env $name",
          "</Macro>",
        ),
      ),
    ).toEqual([]);
    expect(
      find(
        RULE,
        conf(
          "LoadModule env_module modules/mod_env.so",
          "LoadModule authz_core_module modules/mod_authz_core.so",
          "<IfModule mod_rewrite.c>",
          "    SetEnv A 1",
          "</IfModule>",
          "<Location /x>",
          "    Require env A",
          "</Location>",
        ),
        OWN_MODULES,
      ),
    ).toEqual([]);
  });

  it("leaves a SetEnv for another directory to the rule about scope", () => {
    const text = conf(
      '<Directory "/srv/www/a">',
      "    SetEnv STAGE_A 1",
      "</Directory>",
      '<Directory "/srv/www/b">',
      "    Require env STAGE_A",
      "</Directory>",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("does not take a usual header name on a SetEnvIf line for the variable", () => {
    const text = conf(
      "SetEnv X-Request-Id none",
      'SetEnvIf X-Request-Id "." HAS_ID',
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it('adds one note for "Header always", which reaches responses made before SetEnv runs', () => {
    const text = conf(
      "SetEnv SITE_CLOSED 1",
      'Header always set Retry-After "3600" env=SITE_CLOSED',
      'Header always set X-Closed "%{SITE_CLOSED}e"',
      'Header set X-Closed-Too "%{SITE_CLOSED}e"',
    );
    const found = only(RULE, text);
    expect(found.severity).toBe("information");
    expect(under(text, found)).toBe("env=SITE_CLOSED");
    expect(found.message).toBe(
      "SetEnv has not run when the server answers early, as with a 403 from Require or a redirect, so SITE_CLOSED is unset on those responses and this line is skipped for them. Set SITE_CLOSED with SetEnvIf if they need it.",
    );
    expect(found.fixes).toBeUndefined();

    const format = conf("SetEnv A 1", 'Header always set X-A "%{A}e"');
    expect(only(RULE, format).message).toContain(
      '"always" sends "(null)" for A on those responses',
    );
    const negated = conf("SetEnv A 1", "Header always set X-A b env=!A");
    expect(only(RULE, negated).message).toContain(
      "this line always applies to them",
    );
    // A SetEnvIf line is there for the early responses.
    expect(
      find(RULE, conf("SetEnvIf Host . A=1", 'Header always set X-A "%{A}e"')),
    ).toEqual([]);
  });

  it("stays silent when a macro that the file uses may set the variable early", () => {
    const reader = [
      "SetEnv allow_all 1",
      "<Directory /srv/www>",
      "  Require env allow_all",
      "</Directory>",
    ];
    const early = conf(
      "<Macro EarlyVar $name $value>",
      '  SetEnvIf Request_URI "^" $name=$value',
      "</Macro>",
      "Use EarlyVar allow_all 1",
      ...reader,
    );
    expect(find(RULE, early)).toEqual([]);
    // The body is in another file: anything can be in it.
    expect(find(RULE, conf("Use EarlyVar allow_all 1", ...reader))).toEqual([]);
    // A macro without a line that sets a variable, or one that is not used.
    const plain = conf(
      "<Macro Site $dir>",
      '  <Directory "$dir">',
      "    Require all granted",
      "  </Directory>",
      "</Macro>",
      "Use Site /srv/www/other",
      ...reader,
    );
    expect(find(RULE, plain)).toHaveLength(1);
    expect(find(RULE, early.replace(/^Use .*\n/m, ""))).toHaveLength(1);
    // A macro that sets it with SetEnv is as late as the line outside.
    const late = conf(
      "<Macro LateVar>",
      "  SetEnv allow_all 2",
      "</Macro>",
      "Use LateVar",
      ...reader,
    );
    expect(find(RULE, late)).toHaveLength(1);
  });

  it("leaves a nonce in a Header always line to the rules about nonces", () => {
    const stage = conf(
      "SetEnv STAGE test",
      'Header always set X-Stage "%{STAGE}e"',
    );
    expect(only(RULE, stage).severity).toBe("information");
    const nonce = conf(
      "SetEnv CSP_NONCE abc",
      "Header always set Content-Security-Policy \"script-src 'nonce-%{CSP_NONCE}e'\"",
    );
    expect(find(RULE, nonce)).toEqual([]);
    expect(find("csp-nonce-not-in-page", nonce)).toHaveLength(1);
  });

  it("can be turned off or given another severity", () => {
    expect(find(RULE, MAIN, { rules: { [RULE]: "off" } })).toEqual([]);
    expect(only(RULE, MAIN, { rules: { [RULE]: "warning" } }).severity).toBe(
      "warning",
    );
  });
});

/** A line that reads the variable UNIQUE_ID and nothing else. */
const READS_ID = "SetEnvIfExpr \"reqenv('UNIQUE_ID') =~ /(.+)/\" REQ_ID=$1";

/** A server-level read of UNIQUE_ID after the given LoadModule lines, in that order. */
const loaded = (...modules: string[]): string =>
  conf(
    ...modules.map(
      (name) => `LoadModule ${name}_module modules/mod_${name}.so`,
    ),
    READS_ID,
  );

describe("env-unique-id-at-server-level", () => {
  const RULE = "env-unique-id-at-server-level";

  it("underlines the call and says what decides the result", () => {
    const text = conf(READS_ID);
    const found = only(RULE, text);
    expect(under(text, found)).toBe("reqenv('UNIQUE_ID')");
    expect(found.range.start).toEqual({ line: 0, character: 14, offset: 14 });
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'At server level UNIQUE_ID is empty here unless mod_unique_id is loaded before mod_setenvif. Move the line into a section such as <Location "/">, where it runs after mod_unique_id.',
    );
    expect(found.fixes).toBeUndefined();
    expect(found.url).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_unique_id.html",
    );
  });

  it("underlines the call in a SetEnvIfExpr line, also inside a virtual host", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ServerName www.example.com",
      "    SetEnvIfExpr \"reqenv('UNIQUE_ID') =~ /(.+)/\" REQ_ID=$1",
      "</VirtualHost>",
    );
    expect(under(text, only(RULE, text))).toBe("reqenv('UNIQUE_ID')");
  });

  it("is a warning that names the order when mod_setenvif is loaded first", () => {
    const found = only(RULE, loaded("setenvif", "unique_id"), OWN_MODULES);
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'mod_setenvif is loaded before mod_unique_id, so this line runs first and UNIQUE_ID is still empty. Move the line into a section such as <Location "/">, where it runs after mod_unique_id.',
    );
  });

  it("is only a note when mod_unique_id is loaded first", () => {
    const found = only(RULE, loaded("unique_id", "setenvif"), OWN_MODULES);
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      'UNIQUE_ID is set here only because mod_unique_id is loaded before mod_setenvif. Move the line into a section such as <Location "/">, where it does not depend on that order.',
    );
  });

  it("stays silent when mod_unique_id is not loaded at all", () => {
    expect(find(RULE, loaded("setenvif"), OWN_MODULES)).toEqual([]);
  });

  it("stays silent where the line runs after mod_unique_id", () => {
    const silent = [
      conf(
        '<Location "/">',
        '    SetEnvIf UNIQUE_ID "(.+)" REQ_ID=$1',
        "    SetEnvIfExpr \"reqenv('UNIQUE_ID') =~ /(.+)/\" REQ_ID2=$1",
        "</Location>",
      ),
      conf(
        "<If \"-n reqenv('UNIQUE_ID')\">",
        '    Header set X-Request-Id "%{UNIQUE_ID}e"',
        "</If>",
      ),
      conf(
        "RewriteEngine On",
        "RewriteCond %{ENV:UNIQUE_ID} .",
        "RewriteRule ^ - [E=REQ_ID:%{ENV:UNIQUE_ID}]",
      ),
      conf('RequestHeader set X-Request-Id "%{UNIQUE_ID}e"'),
    ];
    for (const text of silent) expect(find(RULE, text)).toEqual([]);
    expect(
      find(RULE, conf('SetEnvIf UNIQUE_ID "(.+)" REQ_ID=$1'), {
        fileKind: "htaccess",
      }),
    ).toEqual([]);
  });

  it("stays silent when the config or the user accounts for the variable", () => {
    expect(find(RULE, conf(READS_ID))).toHaveLength(1);
    expect(
      find(RULE, conf(READS_ID), { knownVariables: ["UNIQUE_ID"] }),
    ).toEqual([]);
    // An earlier line sets a variable of that name itself.
    expect(
      find(RULE, conf('SetEnvIf X-Request-Id "(.+)" UNIQUE_ID=$1', READS_ID)),
    ).toEqual([]);
  });

  it("still reports in a file that is only part of a configuration", () => {
    const found = only(RULE, conf(READS_ID), { wholeConfig: false });
    expect(found.severity).toBe("warning");
    expect(found.message).toContain("unless mod_unique_id is loaded before");
  });

  it("can be turned off", () => {
    expect(find(RULE, conf(READS_ID), { rules: { [RULE]: "off" } })).toEqual(
      [],
    );
  });

  it("leaves SetEnvIf UNIQUE_ID to the rule about attributes, which reports the same word", () => {
    const text = conf('SetEnvIf UNIQUE_ID "(.+)" REQ_ID=$1');
    expect(find(RULE, text)).toEqual([]);
    expect(find("setenvif-server-variable-attribute", text)).toHaveLength(1);
    // With that rule off, this one speaks.
    const alone = only(RULE, text, {
      rules: { "setenvif-server-variable-attribute": "off" },
    });
    expect(under(text, alone)).toBe("UNIQUE_ID");
  });
});

/** The level of the one finding, and whether it says that the condition always holds. */
const level = (...lines: string[]): [string, boolean] => {
  const found = only("env-ssl-variable-too-late", conf(...lines));
  return [found.severity, found.message.includes("true for every request")];
};

describe("env-ssl-variable-too-late", () => {
  const RULE = "env-ssl-variable-too-late";

  const MAIN = conf(
    "RewriteEngine On",
    "RewriteCond %{ENV:HTTPS} !=on",
    "RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]",
  );

  it("underlines the lookup and names the form that works", () => {
    const found = only(RULE, MAIN);
    expect(under(MAIN, found)).toBe("%{ENV:HTTPS}");
    expect(found.range.start).toEqual({ line: 1, character: 12, offset: 29 });
    // The redirect to https never stops: an error.
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      "mod_ssl sets the HTTPS environment variable only after RewriteCond is evaluated, so it is always empty here and this condition is true for every request, with TLS or without. Use %{HTTPS} instead.",
    );
    expect(found.url).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_ssl.html#envvars",
    );
  });

  it("is an error where the empty value makes a condition true or decides access, else a warning", () => {
    const rule = "RewriteRule ^ - [L]";
    // The condition holds for the empty value, so the rule runs for every request.
    for (const pattern of [
      "!=on",
      "!on",
      "!^on$",
      "^$",
      '=""',
      "!=on [NC]",
      "off|^$",
    ]) {
      expect(level(`RewriteCond %{ENV:HTTPS} ${pattern}`, rule)).toEqual([
        "error",
        true,
      ]);
    }
    // The condition never holds: a rule that never runs, and nothing more.
    for (const pattern of ["=on", "on", "^on$", "!^$", '!=""', "^(on|1)$"]) {
      expect(level(`RewriteCond %{ENV:HTTPS} ${pattern}`, rule)).toEqual([
        "warning",
        false,
      ]);
    }
    // Not followed: more than the variable is tested, or not with a regex.
    const unknown = [
      "RewriteCond x%{ENV:HTTPS} !=xon",
      "RewriteCond %{ENV:HTTPS} !=%{ENV:WANTED}",
      "RewriteCond %{ENV:HTTPS} <on",
      "RewriteCond %{ENV:HTTPS} -eq 1",
      "RewriteCond %{ENV:HTTPS} !([",
    ];
    for (const line of unknown) {
      expect(level(line, rule)).toEqual(["warning", false]);
    }
    expect(level("<If \"reqenv('HTTPS') == 'on'\">", "</If>")[0]).toBe(
      "warning",
    );
    // Access control: nobody gets in, or everybody does.
    expect(
      level("<Directory /srv/www>", "  Require env HTTPS", "</Directory>"),
    ).toEqual(["error", false]);
    expect(
      level(
        "<Directory /srv/www>",
        "  Require expr \"%{reqenv:HTTPS} == 'on'\"",
        "</Directory>",
      )[0],
    ).toBe("error");
  });

  it("replaces a comparison with on or off by %{HTTPS}", () => {
    // The condition then tells TLS requests from the others: a person agrees to that.
    expect(only(RULE, MAIN).fixes?.[0]?.applicability).toBe("manual");
    expect(applyFix(MAIN, only(RULE, MAIN).fixes?.[0])).toBe(
      conf(
        "RewriteEngine On",
        "RewriteCond %{HTTPS} !=on",
        "RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]",
      ),
    );
    // The usual short form: a regex that only "on" matches.
    const short = conf("RewriteCond %{ENV:HTTPS} !on", "RewriteRule ^ - [L]");
    expect(applyFix(short, only(RULE, short).fixes?.[0])).toBe(
      conf("RewriteCond %{HTTPS} !on", "RewriteRule ^ - [L]"),
    );
    const expression = conf("<If \"reqenv('HTTPS') != 'on'\">", "</If>");
    const found = only(RULE, expression);
    expect(under(expression, found)).toBe("reqenv('HTTPS')");
    expect(applyFix(expression, found.fixes?.[0])).toBe(
      conf("<If \"%{HTTPS} != 'on'\">", "</If>"),
    );
    const require = conf(
      "<Directory /srv/www>",
      "    Require expr \"%{reqenv:HTTPS} == 'on'\"",
      "</Directory>",
    );
    expect(applyFix(require, only(RULE, require).fixes?.[0])).toBe(
      conf(
        "<Directory /srv/www>",
        "    Require expr \"%{HTTPS} == 'on'\"",
        "</Directory>",
      ),
    );
  });

  it("gives no fix where %{HTTPS}, which is never empty, would change the test", () => {
    const noFix = [
      conf("RewriteCond %{ENV:HTTPS} ^$", "RewriteRule ^ - [L]"),
      conf("RewriteCond x%{ENV:HTTPS} =xon", "RewriteRule ^ - [L]"),
      conf("RewriteRule ^ - [E=PROTO:%{ENV:HTTPS}]"),
      conf("<If \"-n reqenv('HTTPS')\">", "</If>"),
      conf("<If \"reqenv('HTTPS') =~ /on/\">", "</If>"),
    ];
    for (const text of noFix) {
      expect(only(RULE, text).fixes).toBeUndefined();
    }
  });

  it("names the SSL lookup for the other variables, without a fix", () => {
    const rewrite = only(
      RULE,
      conf("RewriteCond %{ENV:SSL_PROTOCOL} =TLSv1.3", "RewriteRule ^ - [L]"),
    );
    expect(rewrite.fixes).toBeUndefined();
    expect(rewrite.message).toBe(
      "mod_ssl sets the SSL_PROTOCOL environment variable only after RewriteCond is evaluated, so it is always empty here. Use %{SSL:SSL_PROTOCOL} instead.",
    );
    const expr = only(
      RULE,
      conf("<If \"reqenv('SSL_CIPHER') != ''\">", "</If>"),
    );
    expect(expr.message).toContain(
      "Use %{SSL_CIPHER} instead, which the server fills in itself.",
    );
  });

  it("covers access control, which is decided before mod_ssl sets the variable", () => {
    const text = conf(
      '<Directory "/srv/www/site">',
      "    Require env HTTPS",
      "    Allow from env=SSL_CLIENT_VERIFY",
      "</Directory>",
    );
    const found = find(RULE, text);
    expect(found.map((d) => under(text, d))).toEqual([
      "HTTPS",
      "env=SSL_CLIENT_VERIFY",
    ]);
    expect(found[0]!.message).toBe(
      "mod_ssl sets the HTTPS environment variable only after Require env is evaluated, so it is always empty here. Use Require expr \"%{HTTPS} == 'on'\" instead.",
    );
    expect(found[1]!.message).toContain(
      "Use Require expr with %{SSL_CLIENT_VERIFY} instead.",
    );
  });

  it("is only a note without a fix when another file may set the variable", () => {
    const found = only(RULE, MAIN, { wholeConfig: false });
    expect(found.severity).toBe("information");
    expect(found.fixes).toBeUndefined();
    expect(found.message).toBe(
      "mod_ssl sets the HTTPS environment variable only after RewriteCond is evaluated, so it is empty here unless a line in another file sets it earlier. Use %{HTTPS} instead.",
    );
    const htaccess = only(RULE, MAIN, { fileKind: "htaccess" });
    expect(htaccess.severity).toBe("information");
  });

  it("stays silent when the file sets a variable of that name itself", () => {
    expect(
      find(
        RULE,
        conf('SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on', MAIN.trimEnd()),
      ),
    ).toEqual([]);
    expect(
      find(RULE, conf("RewriteRule ^ - [E=${NAME}:on]", MAIN.trimEnd())),
    ).toEqual([]);
    expect(find(RULE, MAIN, { knownVariables: ["HTTPS"] })).toEqual([]);
  });

  it("stays silent for readers that run after mod_ssl, and for the server's own %{HTTPS}", () => {
    const text = conf(
      'Header set X-Tls "%{HTTPS}e"',
      "Header set Strict-Transport-Security max-age=600 env=HTTPS",
      'LogFormat "%{SSL_PROTOCOL}e" tls',
      "RewriteCond %{HTTPS} !=on",
      "RewriteCond %{SSL:SSL_PROTOCOL} =TLSv1.3",
      "RewriteRule ^ - [L]",
      "<If \"%{HTTPS} == 'on'\">",
      "</If>",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("leaves SetEnvIf HTTPS to the rule about attributes, unless that rule is off", () => {
    const text = conf("SetEnvIf HTTPS on SECURE");
    expect(find(RULE, text)).toEqual([]);
    expect(find("setenvif-server-variable-attribute", text)).toHaveLength(1);
    const found = only(RULE, text, {
      rules: { "setenvif-server-variable-attribute": "off" },
    });
    expect(under(text, found)).toBe("HTTPS");
    expect(found.message).toBe(
      "mod_ssl sets the HTTPS environment variable only after SetEnvIf is evaluated, so it is always empty here. Use SetEnvIfExpr \"%{HTTPS} == 'on'\" instead.",
    );
    expect(found.fixes).toBeUndefined();
  });

  it("still reports when the file sets the variable for other requests only", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "  ServerName a.example.com",
      '  SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on',
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "  ServerName b.example.com",
      "  RewriteEngine On",
      "  RewriteCond %{ENV:HTTPS} !=on",
      "  RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]",
      "</VirtualHost>",
    );
    const found = only(RULE, text);
    expect(found.range.start.line).toBe(7);
    expect(found.severity).toBe("error");
    // The writer may want the proxy's answer here too, so nothing is rewritten.
    expect(found.fixes).toBeUndefined();
    // The same line in the reader's own virtual host is a setter in time.
    const same = text.replace(
      "  ServerName b.example.com\n",
      '  ServerName b.example.com\n  SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on\n',
    );
    expect(find(RULE, same)).toEqual([]);
  });

  it("stays silent when a macro that the file uses may set the variable", () => {
    const text = conf(
      "<Macro ProxyTls>",
      '  SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on',
      "</Macro>",
      "Use ProxyTls",
      "RewriteEngine On",
      "RewriteCond %{ENV:HTTPS} !=on",
      "RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]",
    );
    expect(find(RULE, text)).toEqual([]);
    expect(find(RULE, text.replace("HTTPS=on", "PROXIED"))).toHaveLength(1);
    expect(find(RULE, text.replace("Use ProxyTls\n", ""))).toHaveLength(1);
    const byRewrite = conf(
      "<Macro ProxyTls>",
      "  RewriteCond %{HTTP:X-Forwarded-Proto} =https",
      "  RewriteRule ^ - [E=HTTPS:on]",
      "</Macro>",
      "RewriteEngine On",
      "Use ProxyTls",
      "RewriteCond %{ENV:HTTPS} !=on",
      "RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]",
    );
    expect(find(RULE, byRewrite)).toEqual([]);
  });

  it("can be turned off", () => {
    expect(find(RULE, MAIN, { rules: { [RULE]: "off" } })).toEqual([]);
  });
});

describe("env-directory-setenvif-too-late", () => {
  const RULE = "env-directory-setenvif-too-late";

  const MAIN = conf(
    '<Location "/api">',
    '    SetEnvIf X-Api-Key "." HAS_KEY',
    "    <If \"-z reqenv('HAS_KEY')\">",
    "        Require all denied",
    "    </If>",
    "</Location>",
  );

  it("underlines the read and points at the line that runs too late", () => {
    const found = only(RULE, MAIN);
    expect(under(MAIN, found)).toBe("reqenv('HAS_KEY')");
    expect(found.range.start).toEqual({ line: 2, character: 12, offset: 65 });
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      "<If> conditions are evaluated before the SetEnvIf inside <Location> (line 2) runs, so HAS_KEY is still unset here. Move that line to server level, outside every section.",
    );
    expect(found.fixes).toBeUndefined();
    expect(found.url).toBe(
      "https://httpd.apache.org/docs/2.4/sections.html#merging",
    );
  });

  it("covers server-level rewrite rules and a RewriteRule that sets the variable", () => {
    const text = conf(
      '<Directory "/srv/www/site">',
      '    SetEnvIf User-Agent "bot" IS_BOT',
      "    RewriteRule ^x - [E=SEEN:1]",
      "</Directory>",
      "RewriteEngine On",
      "RewriteCond %{ENV:IS_BOT} =1",
      "RewriteRule ^ - [F]",
      "<ElseIf \"reqenv('SEEN') == '1'\">",
      "</ElseIf>",
    );
    const found = find(RULE, text);
    expect(found.map((d) => under(text, d))).toEqual([
      "%{ENV:IS_BOT}",
      "reqenv('SEEN')",
    ]);
    expect(found[0]!.message).toBe(
      "Server-level rewrite rules run before the SetEnvIf inside <Directory> (line 2), so IS_BOT is still unset here. Move that line to server level, outside every section.",
    );
    expect(found[1]!.message).toContain(
      "<ElseIf> conditions are evaluated before the RewriteRule inside <Directory> (line 3) runs",
    );
  });

  it("is a note in a file that is only part of a configuration", () => {
    expect(only(RULE, MAIN, { wholeConfig: false }).severity).toBe(
      "information",
    );
  });

  it("gives a .htaccess file a remedy that it can apply", () => {
    const text = conf(
      'SetEnvIf X-Api-Key "." HAS_KEY',
      "<If \"-z reqenv('HAS_KEY')\">",
      "    Require all denied",
      "</If>",
    );
    const found = only(RULE, text, { fileKind: "htaccess" });
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      "<If> conditions are evaluated before the SetEnvIf of a .htaccess file (line 1) runs, so HAS_KEY is still unset here. Test the request itself in the condition instead of the variable.",
    );
  });

  it("stays silent when the SetEnvIf is inside the <If> that tests the variable", () => {
    const text = conf(
      '<Directory "/srv/www/site">',
      "    <If \"-z reqenv('LANG_PREF')\">",
      '        SetEnvIf Accept-Language "^(..)" LANG_PREF=$1',
      "    </If>",
      "</Directory>",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("stays silent when a server-level line sets the variable too, or the read comes later", () => {
    expect(
      find(RULE, conf('SetEnvIf X-Api-Key "^test" HAS_KEY', MAIN.trimEnd())),
    ).toEqual([]);
    const later = conf(
      '<Location "/api">',
      '    SetEnvIf X-Api-Key "." HAS_KEY',
      "    Require env HAS_KEY",
      '    Header set X-Key "%{HAS_KEY}e"',
      "    RewriteCond %{ENV:HAS_KEY} =1",
      "    RewriteRule ^ - [L]",
      "</Location>",
    );
    expect(find(RULE, later)).toEqual([]);
    expect(find(RULE, MAIN, { knownVariables: ["HAS_KEY"] })).toEqual([]);
  });

  it("stays silent when the setter's variable name is not final", () => {
    const text = conf(
      '<Location "/api">',
      '    SetEnvIf X-Api-Key "." ${NAME}',
      "    <If \"-z reqenv('HAS_KEY')\">",
      "    </If>",
      "</Location>",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("stays silent when a macro that the file uses may set the variable at server level", () => {
    const section = [
      "<Directory /srv/www>",
      '  SetEnvIf Origin "admin" CORS_OK',
      "  <If \"reqenv('CORS_OK') == '1'\">",
      '    Header set Access-Control-Allow-Credentials "true"',
      "  </If>",
      "</Directory>",
    ];
    const text = conf(
      "<Macro Cors $pattern>",
      '  SetEnvIf Origin "$pattern" CORS_OK',
      "</Macro>",
      "Use Cors example",
      ...section,
    );
    expect(find(RULE, text)).toEqual([]);
    expect(find(RULE, text.replace("Use Cors example\n", ""))).toHaveLength(1);
  });

  it("can be turned off", () => {
    expect(find(RULE, MAIN, { rules: { [RULE]: "off" } })).toEqual([]);
  });
});

describe("header-early-env", () => {
  const RULE = "header-early-env";

  it("underlines the format and says what it prints", () => {
    const text = conf('RequestHeader set X-Request-Id "%{UNIQUE_ID}e" early');
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{UNIQUE_ID}e");
    expect(found.range.start).toEqual({ line: 0, character: 32, offset: 32 });
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'With "early" this line runs before any environment variable is set, so %{UNIQUE_ID}e prints "(null)". Remove "early".',
    );
    expect(found.url).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_headers.html#early",
    );
  });

  it("removes the word and the space before it, as the user wrote it", () => {
    const text = conf(
      "<VirtualHost *:80>",
      '    Header set X-Api "%{IS_API}e"   EARLY',
      "</VirtualHost>",
    );
    const found = only(RULE, text);
    expect(found.fixes?.[0]?.title).toBe('Remove "EARLY"');
    // The line then runs at another moment of the request.
    expect(found.fixes?.[0]?.applicability).toBe("manual");
    expect(applyFix(text, found.fixes?.[0])).toBe(
      conf(
        "<VirtualHost *:80>",
        '    Header set X-Api "%{IS_API}e"',
        "</VirtualHost>",
      ),
    );
  });

  it("reports each variable of the value", () => {
    const text = conf('Header set X-Trace "%{A}e-%{B}e %D" early');
    expect(find(RULE, text).map((d) => under(text, d))).toEqual([
      "%{A}e",
      "%{B}e",
    ]);
  });

  it("covers reqenv in an expression value", () => {
    const text = conf('Header set X-Trace "expr=%{reqenv:TRACE}" early');
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{reqenv:TRACE}");
    expect(found.message).toBe(
      'With "early" this line runs before any environment variable is set, so TRACE is empty here. Remove "early".',
    );
  });

  it("stays silent without early, without a variable, and for REDIRECT_ names", () => {
    const silent = [
      'RequestHeader set X-Request-Id "%{UNIQUE_ID}e"',
      'Header set X-Api "%{IS_API}e" env=IS_API',
      "RequestHeader unset Proxy early",
      'Header set X-Time "%D %t" early',
      'Header set X-Error "%{REDIRECT_STATUS}e" early',
      'Header set X-Tls "%{SSL_PROTOCOL}s" early',
      'Header set X-Home "expr=%{osenv:HOME}" early',
      'Header set X-Api "%{IS_API}e" ${CLAUSE}',
    ];
    for (const line of silent) expect(find(RULE, conf(line))).toEqual([]);
    expect(
      find(RULE, conf('Header set X-Api "{{value}}" early'), {
        templates: true,
      }),
    ).toEqual([]);
  });

  it("leaves a line inside a section to header-early-in-section", () => {
    const text = conf(
      '<Location "/api">',
      '    Header set X-Api "%{IS_API}e" early',
      "</Location>",
    );
    expect(find(RULE, text)).toEqual([]);
    expect(find("header-early-in-section", text)).toHaveLength(1);
  });

  it("does not need the whole configuration", () => {
    const found = only(RULE, conf('Header set X-Api "%{IS_API}e" early'), {
      wholeConfig: false,
    });
    expect(found.severity).toBe("warning");
  });

  it("can be turned off", () => {
    expect(
      find(RULE, conf('Header set X-Api "%{IS_API}e" early'), {
        rules: { [RULE]: "off" },
      }),
    ).toEqual([]);
  });
});

describe("header-early-in-section", () => {
  const RULE = "header-early-in-section";

  const MAIN = conf(
    '<Location "/api">',
    '    Header set X-Api-Version "2" early',
    "</Location>",
  );

  it("underlines the word early and names the section", () => {
    const found = only(RULE, MAIN);
    expect(under(MAIN, found)).toBe("early");
    expect(found.range.start).toEqual({ line: 1, character: 33, offset: 51 });
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'The server runs "early" lines only at server or virtual-host level, so inside <Location> this line does nothing. Remove "early", or move the line out of the section.',
    );
    expect(found.url).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_headers.html#early",
    );
  });

  it("removes the word", () => {
    expect(only(RULE, MAIN).fixes?.[0]?.applicability).toBe("manual");
    expect(applyFix(MAIN, only(RULE, MAIN).fixes?.[0])).toBe(
      conf(
        '<Location "/api">',
        '    Header set X-Api-Version "2"',
        "</Location>",
      ),
    );
  });

  it("names the innermost section, <If> and <Proxy> included", () => {
    const text = conf(
      '<Directory "/srv/www">',
      '    <FilesMatch "\\.php$">',
      "        RequestHeader unset Proxy early",
      "    </FilesMatch>",
      "</Directory>",
      '<If "%{REQUEST_URI} =~ m#^/api/#">',
      "    Header set X-Api 1 early",
      "</If>",
      '<Proxy "*">',
      "    RequestHeader unset Proxy early",
      "</Proxy>",
    );
    expect(
      find(RULE, text).map((d) => d.message.match(/inside (<\w+>)/)?.[1]),
    ).toEqual(["<FilesMatch>", "<If>", "<Proxy>"]);
  });

  it("says that a .htaccess file is never server level", () => {
    const text = conf("RequestHeader unset Proxy early");
    const found = only(RULE, text, { fileKind: "htaccess" });
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'The server runs "early" lines only at server or virtual-host level, so in a .htaccess file this line does nothing. Remove "early".',
    );
    expect(applyFix(text, found.fixes?.[0])).toBe(
      conf("RequestHeader unset Proxy"),
    );
  });

  it("stays silent at server and virtual-host level, also inside <IfModule>", () => {
    const text = conf(
      "RequestHeader unset Proxy early",
      "<VirtualHost *:80>",
      "    ServerName www.example.com",
      "    RequestHeader unset Proxy early",
      "    <IfModule mod_headers.c>",
      '        Header set X-Api-Version "2" early',
      "    </IfModule>",
      "</VirtualHost>",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("stays silent when the last word is not known to be early", () => {
    const text = conf(
      '<Location "/api">',
      "    Header set X-Api 1 ${WHEN}",
      "    Header set X-Early early",
      "    Header set X-Api 1 env=early",
      "</Location>",
    );
    expect(find(RULE, text)).toEqual([]);
    expect(
      find(
        RULE,
        conf(
          '<Location "/api">',
          "    Header set X-Api 1 {{when}}",
          "</Location>",
        ),
        { templates: true },
      ),
    ).toEqual([]);
  });

  it("gives no fix when early stands on a line of its own", () => {
    const text = conf(
      '<Location "/api">',
      '    Header set X-Api-Version "2" \\',
      "        early",
      "</Location>",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("early");
    expect(found.fixes).toBeUndefined();
  });

  it("can be turned off or given another severity", () => {
    expect(find(RULE, MAIN, { rules: { [RULE]: "off" } })).toEqual([]);
    expect(only(RULE, MAIN, { rules: { [RULE]: "error" } }).severity).toBe(
      "error",
    );
  });
});
