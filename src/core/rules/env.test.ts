import { describe, expect, it } from "vitest";
import type { Diagnostic, Fix } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";
import { rules as envRules } from "./env.ts";
import { cpuMs } from "../testing/cpu-time.ts";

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

describe("env-read-never-set", () => {
  const RULE = "env-read-never-set";

  it("underlines the reference and says what the header then holds", () => {
    const text = conf('Header set X-Request-Id "%{REQUEST_ID}e"');
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{REQUEST_ID}e");
    expect(found.range.start).toEqual({ line: 0, character: 25, offset: 25 });
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'Nothing in this configuration sets REQUEST_ID, so this prints "(null)". Set REQUEST_ID, or correct the name if it is misspelt.',
    );
    expect(found.url).toBe("https://httpd.apache.org/docs/2.4/env.html");
  });

  it("words the finding for each kind of reader", () => {
    const text = conf(
      'CustomLog "logs/api.log" common env=IS_API',
      'LogFormat "%h %{TRACE}e" traced',
      "<Directory /srv/www/private>",
      "    Require env LET_IN",
      "</Directory>",
      "<If \"-n reqenv('TENANT')\">",
      "    Header set X-Tenant 1",
      "</If>",
    );
    const found = find(RULE, text);
    expect(found.map((one) => [under(text, one), one.message])).toEqual([
      [
        "env=IS_API",
        "Nothing in this configuration sets IS_API, so this condition is never true and the line never applies. Set IS_API, or correct the name if it is misspelt.",
      ],
      [
        "%{TRACE}e",
        'Nothing in this configuration sets TRACE, so this logs "-". Set TRACE, or correct the name if it is misspelt.',
      ],
      [
        "LET_IN",
        "Nothing in this configuration sets LET_IN, so this never grants access. Set LET_IN, or correct the name if it is misspelt.",
      ],
      [
        "reqenv('TENANT')",
        "Nothing in this configuration sets TENANT, so this is always empty. Set TENANT, or read it with env('TENANT') if the server is started with it: reqenv() does not look there.",
      ],
    ]);
    expect(found.every((one) => one.severity === "warning")).toBe(true);
  });

  it("reports a guarded line once, on its condition, as information", () => {
    const text = conf(
      'Header set Access-Control-Allow-Origin "%{CORS_ORIGIN}e" env=CORS_ORIGIN',
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("env=CORS_ORIGIN");
    expect(found.severity).toBe("information");
  });

  it("is information for a negated test, which is then simply always true", () => {
    const text = conf('CustomLog "logs/access.log" common env=!dontlog');
    const found = only(RULE, text);
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      "Nothing in this configuration sets dontlog, so this condition is always true. Set dontlog, or correct the name if it is misspelt.",
    );
  });

  it("is information where the start-up environment may hold the variable", () => {
    const text = conf(
      "RewriteEngine On",
      "RewriteCond %{ENV:MAINTENANCE} =1",
      "RewriteRule ^ /maintenance.html [L]",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{ENV:MAINTENANCE}");
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      "No directive in this configuration sets MAINTENANCE, so this is empty unless MAINTENANCE is in the environment the server starts with. Set it there or with a directive.",
    );
  });

  it("trusts PassEnv and knownDefines for a variable of the start-up environment", () => {
    const read = conf(
      "RewriteEngine On",
      "RewriteCond %{ENV:DEPLOY_ENV} =staging",
      "RewriteRule ^ - [F]",
    );
    expect(find(RULE, read)).toHaveLength(1);
    expect(find(RULE, "PassEnv DEPLOY_ENV\n" + read)).toEqual([]);
    expect(find(RULE, read, { knownDefines: ["DEPLOY_ENV"] })).toEqual([]);
  });

  it("is information in a fragment, where another file may set the variable", () => {
    const text = conf('Header set X-Request-Id "%{REQUEST_ID}e"');
    const found = only(RULE, text, { wholeConfig: false });
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      'Nothing in this file sets REQUEST_ID. Unless another file sets it, this prints "(null)". Set REQUEST_ID, or correct the name if it is misspelt.',
    );
  });

  it("does not say in a .htaccess what only the server configuration can tell", () => {
    const text = conf(
      'Header set X-Env "prod" env=APP_PRODUCTION',
      "Require env APP_PRODUCTION",
      "RewriteEngine On",
      "RewriteCond %{ENV:APP_STAGE} =test",
      "RewriteRule ^ - [F]",
    );
    const found = find(RULE, text, { fileKind: "htaccess" });
    expect(found.map((one) => one.severity)).toEqual([
      "information",
      "information",
      "information",
    ]);
    expect(found.map((one) => one.message)).toEqual([
      "Nothing in this file sets APP_PRODUCTION. Unless the server configuration sets it, this condition is never true and the line never applies. Set APP_PRODUCTION, or correct the name if it is misspelt.",
      "Nothing in this file sets APP_PRODUCTION. Unless the server configuration sets it, this never grants access. Set APP_PRODUCTION, or correct the name if it is misspelt.",
      "No directive in this file sets APP_STAGE, so this is empty unless the server configuration sets it or APP_STAGE is in the environment the server starts with. Set it there or with a directive.",
    ]);
  });

  it("says why a variable the server sets by itself is missing", () => {
    const tls = conf('Header set X-Tls "%{SSL_PROTOCOL}e"');
    expect(only(RULE, tls).message).toBe(
      'SSL_PROTOCOL is only in the environment with "SSLOptions +StdEnvVars", so this prints "(null)". Use %{SSL_PROTOCOL}s, which asks mod_ssl directly.',
    );
    expect(find(RULE, "SSLOptions +StdEnvVars\n" + tls)).toEqual([]);

    const id = conf(
      "LoadModule headers_module modules/mod_headers.so",
      'Header set X-Request-Id "%{UNIQUE_ID}e"',
    );
    expect(only(RULE, id, { assumeModulesLoaded: false }).message).toBe(
      'UNIQUE_ID comes from mod_unique_id, which is not loaded, so this prints "(null)". Load mod_unique_id.',
    );
    expect(find(RULE, id)).toEqual([]);
  });

  it("is silent for names the user declares as set elsewhere", () => {
    const text = conf(
      'Header set X-Request-Id "%{REQUEST_ID}e"',
      'Header set X-Tenant "%{APP_TENANT}e"',
    );
    expect(find(RULE, text)).toHaveLength(2);
    expect(
      find(RULE, text, {
        knownVariables: ["REQUEST_ID"],
        knownVariablePrefixes: ["APP_"],
      }),
    ).toEqual([]);
  });

  it("is silent when a line that is not read may set the variable", () => {
    const macro = conf(
      "<Macro Tag $name>",
      "    SetEnv $name 1",
      "</Macro>",
      "Use Tag REQUEST_ID",
      'Header set X-Request-Id "%{REQUEST_ID}e"',
    );
    expect(find(RULE, macro)).toEqual([]);

    const partial = conf(
      "{{#if tracing}}",
      "{{> tracing}}",
      "{{/if}}",
      'Header set X-Request-Id "%{REQUEST_ID}e"',
    );
    expect(find(RULE, partial)).toEqual([]);
  });

  it("is silent for a name that is not final", () => {
    const template = conf(
      "{{#each sites}}",
      'Header set X-Site "%{SITE_{{id}}}e"',
      'Header set X-Mode "v" env={{flag}}',
      "{{/each}}",
    );
    expect(find(RULE, template)).toEqual([]);
    expect(find(RULE, conf('Header set X-Site "%{${VARNAME}}e"'))).toEqual([]);
  });

  it("still reads the plain lines of a template", () => {
    const text = conf(
      "{{#each sites}}",
      "<VirtualHost *:80>",
      "    ServerName {{domain}}",
      '    Header set X-Request-Id "%{REQUEST_ID}e"',
      "</VirtualHost>",
      "{{/each}}",
    );
    expect(under(text, only(RULE, text))).toBe("%{REQUEST_ID}e");
  });

  it("is silent for special variables, notes and removed variables", () => {
    const text = conf(
      'CustomLog "logs/access.log" common env=!nokeepalive',
      "<If \"-n reqenv('error-notes')\">",
      "    Header set X-Had-Error 1",
      "</If>",
      "UnsetEnv LEGACY_FLAG",
      "Header set X-Legacy 1 env=LEGACY_FLAG",
      "SetEnvIf X-Unknown-Header ^1$ seen",
      "Header set X-Seen 1 env=seen",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent when the setter is under <IfModule !...> and the module list is only assumed", () => {
    const text = conf(
      "<IfModule !mpm_prefork_module>",
      "    SetEnv THREADED 1",
      "</IfModule>",
      'Header set X-Threaded "%{THREADED}e"',
      "<IfModule !mod_remoteip.c>",
      '    SetEnvIf X-Forwarded-For "^(.+)$" CLIENT=$1',
      "</IfModule>",
      'CustomLog "logs/access.log" "%h %{CLIENT}e" env=CLIENT',
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("names the line that would set the variable when the server skips its section", () => {
    const define = conf(
      "Define PROD",
      "<IfDefine !PROD>",
      "    SetEnv DEBUG_ID 1",
      "</IfDefine>",
      'Header set X-Debug "%{DEBUG_ID}e"',
    );
    expect(only(RULE, define).message).toBe(
      'The only line that sets DEBUG_ID is line 3, inside <IfDefine !PROD> (line 2), which the server skips, so this prints "(null)". Set DEBUG_ID outside that section too.',
    );

    const loaded = conf(
      "LoadModule headers_module modules/mod_headers.so",
      "LoadModule env_module modules/mod_env.so",
      "LoadModule ssl_module modules/mod_ssl.so",
      "<IfModule !ssl_module>",
      "    SetEnv PLAIN_HTTP 1",
      "</IfModule>",
      "Header set X-Plain 1 env=PLAIN_HTTP",
    );
    const found = only(RULE, loaded, { assumeModulesLoaded: false });
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      "The only line that sets PLAIN_HTTP is line 5, inside <IfModule !ssl_module> (line 4), which the server skips, so this condition is never true and the line never applies. Set PLAIN_HTTP outside that section too.",
    );
  });

  it("leaves an early read of a mod_ssl variable to env-ssl-variable-too-late", () => {
    const text = conf(
      "RewriteEngine On",
      "RewriteCond %{ENV:SSL_PROTOCOL} !=TLSv1.3",
      "RewriteRule ^ - [F]",
      "<If \"reqenv('SSL_CIPHER') == 'x'\">",
      "    Header set X-Weak 1",
      "</If>",
    );
    expect(find(RULE, text)).toEqual([]);
    expect(find("env-ssl-variable-too-late", text)).toHaveLength(2);
    // With that rule off, this one speaks. A late read is this rule's in any case.
    expect(
      find(RULE, text, { rules: { "env-ssl-variable-too-late": "off" } }),
    ).toHaveLength(2);
    expect(
      find(RULE, conf('Header set X-Tls "%{SSL_PROTOCOL}e"')),
    ).toHaveLength(1);
  });

  it("is silent for a line under <IfModule !x> when the module list is not known", () => {
    const text = conf(
      "<IfModule !ssl_module>",
      "    SetEnv PLAIN_HTTP 1",
      "</IfModule>",
      "Header set X-Plain 1 env=PLAIN_HTTP",
    );
    // The server may read the section: nobody said that mod_ssl is loaded.
    expect(find(RULE, text)).toEqual([]);
    expect(
      find(RULE, text.replace("    SetEnv PLAIN_HTTP 1\n", "")),
    ).toHaveLength(1);
  });

  it("leaves a variable read inside a nonce to csp-nonce-unset-variable", () => {
    const text = conf(
      "Header set Content-Security-Policy \"script-src 'nonce-%{CSP_NONCE}e'\"",
    );
    expect(find(RULE, text)).toEqual([]);
    expect(find("csp-nonce-unset-variable", text)).toHaveLength(1);
  });

  it("leaves a read on an early line to header-early-env", () => {
    const text = conf(
      'Header set X-Request-Id "%{REQUEST_ID}e" early',
      'RequestHeader set X-Tenant "expr=%{reqenv:TENANT}" early',
    );
    expect(find(RULE, text)).toEqual([]);
    expect(find("header-early-env", text)).toHaveLength(2);
  });

  it("keeps the env= condition of a nonce line for itself", () => {
    const text = conf(
      "Header set Content-Security-Policy \"script-src 'nonce-%{CSP_NONCE}e'\" env=CSP_NONCE",
    );
    expect(under(text, only(RULE, text))).toBe("env=CSP_NONCE");
    expect(find("csp-nonce-unset-variable", text)).toEqual([]);
  });

  it("can be turned off, turned up, and silenced on one line", () => {
    const text = conf('Header set X-Request-Id "%{REQUEST_ID}e"');
    expect(find(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
    expect(only(RULE, text, { rules: { [RULE]: "error" } }).severity).toBe(
      "error",
    );
    expect(
      find(RULE, `# httpd-lint: disable-next-line ${RULE}\n${text}`),
    ).toEqual([]);
  });
});

/** A main-server rule sets REQ_ID and a virtual host reads it; each side gets one more line. */
const withOptions = (main: string, host: string): string =>
  conf(
    "RewriteEngine On",
    main,
    "RewriteRule ^ - [E=REQ_ID:%{ENV:UNIQUE_ID}]",
    "<VirtualHost *:80>",
    "    ServerName www.example.com",
    "    RewriteEngine On",
    host,
    '    Header set X-Request-Id "%{REQ_ID}e"',
    "</VirtualHost>",
  );

describe("env-read-out-of-scope", () => {
  const RULE = "env-read-out-of-scope";

  it("underlines the reference and names the section that sets the variable", () => {
    const text = conf(
      '<Directory "/srv/www/a">',
      '    SetEnvIf Origin "^https://app\\.example\\.com$" CORS_ORIGIN=$0',
      "</Directory>",
      '<Directory "/srv/www/b">',
      '    Header set Access-Control-Allow-Origin "%{CORS_ORIGIN}e"',
      "</Directory>",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{CORS_ORIGIN}e");
    expect(found.range.start.line).toBe(4);
    expect(found.range.start.character).toBe(44);
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'CORS_ORIGIN is only set inside <Directory "/srv/www/a"> (line 1), which does not cover this line, so here this prints "(null)". Set CORS_ORIGIN in a place that covers this line.',
    );
    expect(found.url).toBe("https://httpd.apache.org/docs/2.4/env.html");
  });

  it("counts the other places that set the variable, each section once", () => {
    const reads = conf(
      '<Directory "/srv/www/d">',
      '    Header set X-Shared "%{SHARED}e"',
      "</Directory>",
    );
    const sets = (folder: string, ...more: string[]): string =>
      conf(
        `<Directory "/srv/www/${folder}">`,
        "    SetEnv SHARED 1",
        ...more,
        "</Directory>",
      );
    // Two lines of one section are one place, and a line that removes it is none.
    const three =
      sets("a", '    SetEnvIf Request_URI "^/x" SHARED=2') +
      sets("b") +
      sets("c", "    UnsetEnv SHARED") +
      reads;
    expect(only(RULE, three).message).toBe(
      'SHARED is only set inside <Directory "/srv/www/a"> (line 1) and 2 other places, which does not cover this line, so here this prints "(null)". Set SHARED in a place that covers this line.',
    );
    expect(only(RULE, sets("a") + sets("b") + reads).message).toContain(
      "(line 1) and 1 other place, which",
    );
    // Many readers of one name: each gets the same count.
    const many =
      Array.from({ length: 30 }, (_, i) => sets(`a${i}`)).join("") +
      reads +
      reads.replace("/d", "/e");
    const found = find(RULE, many);
    expect(found).toHaveLength(2);
    for (const one of found) {
      expect(one.message).toContain("(line 1) and 29 other places, which");
    }
  });

  it("counts only the places that reach the line when the variable is there for some requests", () => {
    const text = conf(
      '<Directory "/srv/www/a">',
      '    <Files "*.html">',
      "        SetEnv SHARED 1",
      "    </Files>",
      '    <Files "*.css">',
      "        SetEnv SHARED 1",
      "    </Files>",
      '    Header set X-Shared "%{SHARED}e"',
      "</Directory>",
      '<Directory "/srv/www/b">',
      "    SetEnv SHARED 1",
      "</Directory>",
      '<Directory "/srv/www/c">',
      "    SetEnv SHARED 1",
      "</Directory>",
    );
    expect(only(RULE, text).message).toBe(
      'SHARED is only set inside <Files "*.html"> (line 2) and 1 other place, so for the other requests that reach this line, this prints "(null)". Add "env=SHARED" to skip the line for them.',
    );
  });

  it("names the other virtual host", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ServerName api.example.com",
      '    SetEnvIf Request_URI "^/v1/" IS_API',
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "    ServerName www.example.com",
      '    CustomLog "logs/api.log" common env=IS_API',
      "</VirtualHost>",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("env=IS_API");
    expect(found.message).toBe(
      "IS_API is only set in another virtual host, <VirtualHost *:80> (line 1), so here this condition is never true and the line never applies. Set IS_API in this virtual host too.",
    );
  });

  it("explains that a virtual host does not run the main server's rewrite rules", () => {
    const text = conf(
      "RewriteEngine On",
      "RewriteRule ^ - [E=REQ_ID:%{ENV:UNIQUE_ID}]",
      "<VirtualHost *:80>",
      "    ServerName www.example.com",
      '    Header set X-Request-Id "%{REQ_ID}e"',
      "</VirtualHost>",
    );
    expect(only(RULE, text).message).toBe(
      'REQ_ID is set by a RewriteRule of the main server (line 2), which a virtual host does not run, so here this prints "(null)". Set REQ_ID in the virtual host, or add "RewriteOptions Inherit" there.',
    );
  });

  it("is silent when the main server hands its rewrite rules down", () => {
    for (const main of [
      "RewriteOptions InheritDown",
      "RewriteOptions inheritdownbefore",
      "RewriteOptions AllowNoSlash InheritDown",
      // A virtual host with no RewriteOptions line takes over the main server's.
      "RewriteOptions Inherit",
      "RewriteOptions ${REWRITE_OPTIONS}",
    ]) {
      expect(find(RULE, withOptions(main, ""))).toEqual([]);
    }
    expect(
      find(
        RULE,
        withOptions("RewriteOptions InheritDown", "RewriteOptions MergeBase"),
      ),
    ).toEqual([]);
  });

  it("still reports when the virtual host does not take the main server's rules", () => {
    for (const [main, host] of [
      ["RewriteOptions InheritDown", "RewriteOptions IgnoreInherit"],
      // Its own line replaces the main server's options, Inherit included.
      ["RewriteOptions Inherit", "RewriteOptions AllowNoSlash"],
      ["RewriteOptions AllowNoSlash", ""],
    ] as const) {
      expect(only(RULE, withOptions(main, host)).message).toContain(
        'which a virtual host does not run, so here this prints "(null)". Set REQ_ID in the virtual host, or add "RewriteOptions Inherit" there.',
      );
    }
  });

  it("is information when the variable is set for part of the requests", () => {
    const text = conf(
      '<Directory "/srv/www">',
      '    Header set X-Tenant "%{TENANT}e"',
      "</Directory>",
      '<Directory "/srv/www/a">',
      "    SetEnv TENANT a",
      "</Directory>",
    );
    const found = only(RULE, text);
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      'TENANT is only set inside <Directory "/srv/www/a"> (line 4), so for the other requests that reach this line, this prints "(null)". Add "env=TENANT" to skip the line for them.',
    );
    // A line can have one condition only.
    const taken = text.replace(
      '"%{TENANT}e"',
      '"%{TENANT}e" "expr=-n %{HTTP_HOST}"',
    );
    expect(only(RULE, taken).message).toBe(
      'TENANT is only set inside <Directory "/srv/www/a"> (line 4), so for the other requests that reach this line, this prints "(null)". Set TENANT for those requests too.',
    );
  });

  it("leaves a condition alone when the variable is set for part of the requests", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "    Header set X-Tenant 1 env=TENANT",
      '    Header set X-Tenant-Name "%{TENANT}e" env=TENANT',
      "</Directory>",
      '<Directory "/srv/www/a">',
      "    SetEnv TENANT a",
      "</Directory>",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("treats a main-server line as reaching every virtual host", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ServerName api.example.com",
      '    SetEnvIf Request_URI "^/v1/" IS_API',
      "</VirtualHost>",
      'Header set X-Api "%{IS_API}e"',
      'CustomLog "logs/api.log" common env=IS_API',
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{IS_API}e");
    expect(found.severity).toBe("information");
  });

  it("is information in a fragment", () => {
    const text = conf(
      '<Directory "/srv/www/a">',
      "    SetEnv TENANT a",
      "</Directory>",
      '<Directory "/srv/www/b">',
      '    Header set X-Tenant "%{TENANT}e"',
      "</Directory>",
    );
    expect(only(RULE, text).severity).toBe("warning");
    expect(only(RULE, text, { wholeConfig: false }).severity).toBe(
      "information",
    );
  });

  it("is silent where the sections cannot be compared", () => {
    const text = conf(
      '<Location "/app">',
      "    SetEnv TENANT a",
      "</Location>",
      '<Directory "/srv/www/b">',
      '    Header set X-Tenant "%{TENANT}e"',
      "</Directory>",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent when the file calls a macro", () => {
    const text = conf(
      "<Macro Tenant $name>",
      "    SetEnv TENANT $name",
      "</Macro>",
      '<Directory "/srv/www/a">',
      "    SetEnv TENANT a",
      "</Directory>",
      '<Directory "/srv/www/b">',
      "    Use Tenant b",
      '    Header set X-Tenant "%{TENANT}e"',
      "</Directory>",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("leaves a variable read inside a nonce to csp-nonce-unset-variable", () => {
    const text = conf(
      '<Directory "/srv/www/a">',
      "    SetEnvIfExpr \"reqenv('UNIQUE_ID') =~ /(.+)/\" CSP_NONCE=$1",
      "</Directory>",
      '<Directory "/srv/www/b">',
      "    Header set Content-Security-Policy \"script-src 'nonce-%{CSP_NONCE}e'\"",
      "</Directory>",
    );
    expect(find(RULE, text)).toEqual([]);
    expect(find("csp-nonce-unset-variable", text)).toHaveLength(1);
  });

  it("can be turned off", () => {
    const text = conf(
      '<Directory "/srv/www/a">',
      "    SetEnv TENANT a",
      "</Directory>",
      '<Directory "/srv/www/b">',
      '    Header set X-Tenant "%{TENANT}e"',
      "</Directory>",
    );
    expect(find(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
    expect(
      only(RULE, text, { rules: { [RULE]: "information" } }).severity,
    ).toBe("information");
  });
});

describe("env-cgi-variable-not-set", () => {
  const RULE = "env-cgi-variable-not-set";

  it("underlines the reference and names the expression to use", () => {
    const text = conf('Header set X-Client-Ip "%{REMOTE_ADDR}e"');
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{REMOTE_ADDR}e");
    expect(found.range.start).toEqual({ line: 0, character: 24, offset: 24 });
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'REMOTE_ADDR is only in the environment for CGI and SSI requests, so for static files and proxied requests this prints "(null)". Use "expr=%{REMOTE_ADDR}".',
    );
    expect(found.url).toBe("https://httpd.apache.org/docs/2.4/expr.html#vars");
  });

  it("rewrites the value to an expression string", () => {
    const text = conf(
      '<Location "/">',
      '    Header set X-Client "%{REMOTE_ADDR}e via %{SERVER_NAME}e"',
      "</Location>",
    );
    const found = find(RULE, text);
    expect(found).toHaveLength(2);
    // The header held "(null)" and now holds the client's address: the response changes.
    expect(found[0]!.fixes?.[0]?.applicability).toBe("manual");
    expect(applyFix(text, found[0]!.fixes?.[0])).toBe(
      conf(
        '<Location "/">',
        '    Header set X-Client "expr=%{REMOTE_ADDR} via %{SERVER_NAME}"',
        "</Location>",
      ),
    );
    expect(found[1]!.fixes).toEqual(found[0]!.fixes);
  });

  it("rewrites an unquoted value and a RequestHeader value", () => {
    const bare = conf("Header set X-Port %{SERVER_PORT}e");
    expect(applyFix(bare, only(RULE, bare).fixes?.[0])).toBe(
      conf("Header set X-Port expr=%{SERVER_PORT}"),
    );
    const request = conf('RequestHeader set X-User "%{REMOTE_USER}e"');
    const found = only(RULE, request);
    expect(found.message).toBe(
      'CGI and SSI handlers put REMOTE_USER into the environment, and they run after RequestHeader, so this sends "(null)". Use "expr=%{REMOTE_USER}".',
    );
    expect(applyFix(request, found.fixes?.[0])).toBe(
      conf('RequestHeader set X-User "expr=%{REMOTE_USER}"'),
    );
  });

  it("stays fast on a value with thousands of variables, and rewrites only one a person can read", () => {
    const [short, long] = [50, 1500].map((count) =>
      conf(`Header set X-Client "${"%{REMOTE_ADDR}e".repeat(count)}"`),
    ) as [string, string];
    expect(find(RULE, short)[0]!.fixes).toHaveLength(1);
    let best = Infinity;
    for (let run = 0; run < 3 && best >= 1500; run++) {
      const rule = envRules.find((each) => each.meta.id === RULE)!;
      let spent = 0;
      const timed = {
        meta: rule.meta,
        check: (context: Parameters<typeof rule.check>[0]): void => {
          // The model reads the line first; its time is not this rule's.
          expect(context.model.env.readers).toHaveLength(1500);
          const start = cpuMs();
          rule.check(context);
          spent = cpuMs() - start;
        },
      };
      const result = lint(long, { ...WHOLE, ruleList: [timed] });
      expect(result.failures).toEqual([]);
      expect(result.diagnostics).toHaveLength(1500);
      expect(result.diagnostics[0]!.fixes ?? []).toEqual([]);
      best = Math.min(best, spent);
    }
    // About 10 ms. Working out the rewrite again for every variable took over a minute for 3,000.
    expect(best).toBeLessThan(1500);
  });

  it("offers no fix when the new value would not mean the same", () => {
    const cases = [
      // %t has no place in an expression string.
      'Header set X-A "%{REMOTE_ADDR}e at %t"',
      // A quote ends a string inside an expression.
      'Header set X-A "it\'s %{REMOTE_ADDR}e"',
      // The expression variable holds the path only after rewriting; the CGI one is the original.
      'Header set X-A "%{REQUEST_URI}e"',
      // Not an expression variable.
      'Header set X-A "%{SCRIPT_NAME}e"',
      // An expression has another name for a request header.
      'Header set X-A "%{HTTP_X_FORWARDED_FOR}e"',
      // The replacement of an edit is not a place for "expr=".
      'Header edit X-A "^" "%{REMOTE_ADDR}e "',
      // A value that the server fills in at start-up.
      'Header set X-A "${PREFIX}%{REMOTE_ADDR}e"',
    ];
    // Each line is reported once; the lines that still get a fix are listed.
    const fixed = cases.filter(
      (line) => (only(RULE, conf(line)).fixes ?? []).length > 0,
    );
    expect(fixed).toEqual([]);
    expect(
      only(RULE, conf('Header set X-A "%{HTTP_X_FORWARDED_FOR}e"')).message,
    ).toContain('Use "expr=%{req:X-Forwarded-For}".');
    // No expression variable has that name, so none is named.
    expect(only(RULE, conf('Header set X-A "%{SCRIPT_NAME}e"')).message).toBe(
      'SCRIPT_NAME is only in the environment for CGI and SSI requests, so for static files and proxied requests this prints "(null)". Build the value with "expr=" instead.',
    );
  });

  it("reports the condition, not the value, of a guarded line", () => {
    const text = conf('Header set X-Host "%{HTTP_HOST}e" env=HTTP_HOST');
    const found = only(RULE, text);
    expect(under(text, found)).toBe("env=HTTP_HOST");
    expect(found.message).toBe(
      'HTTP_HOST is only in the environment for CGI and SSI requests, so for other requests this condition is never true. Test it with an expression: "expr=-n %{HTTP_HOST}".',
    );
    expect(found.fixes ?? []).toEqual([]);
  });

  it("is information in a log format and names the field to use", () => {
    const text = conf('LogFormat "%{REMOTE_ADDR}e %{HTTP_USER_AGENT}e" short');
    const found = find(RULE, text);
    expect(found.map((one) => one.severity)).toEqual([
      "information",
      "information",
    ]);
    expect(found[0]!.message).toBe(
      'REMOTE_ADDR is only in the environment for CGI and SSI requests, so for other requests this logs "-". Use %a.',
    );
    expect(found[1]!.message).toContain("Use %{User-Agent}i.");
  });

  it("is silent where a CGI-style handler serves the section", () => {
    const text = conf(
      '<Directory "/srv/www/cgi-bin">',
      "    SetHandler cgi-script",
      '    Header set X-Client-Ip "%{REMOTE_ADDR}e"',
      "</Directory>",
      '<Location "/app">',
      '    ProxyPass "fcgi://127.0.0.1:9000/srv/www/app"',
      '    Header set X-Client-Ip "%{REMOTE_ADDR}e"',
      "</Location>",
      '<Files "*.shtml">',
      "    SetOutputFilter INCLUDES",
      '    Header set X-Client-Ip "%{REMOTE_ADDR}e"',
      "</Files>",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent when one handler or filter takes every request of the server", () => {
    const handler = conf(
      "SetHandler cgi-script",
      'Header set X-Client-Ip "%{REMOTE_ADDR}e"',
    );
    expect(find(RULE, handler)).toEqual([]);
    const filter = conf(
      "<VirtualHost *:80>",
      "    ServerName www.example.com",
      "    SetOutputFilter INCLUDES",
      '    <Location "/pages">',
      '        Header set X-Client-Ip "%{REMOTE_ADDR}e" env=REMOTE_ADDR',
      "    </Location>",
      "</VirtualHost>",
    );
    expect(find(RULE, filter)).toEqual([]);
    // Another virtual host's handler serves other requests.
    const elsewhere = conf(
      "<VirtualHost *:80>",
      "    ServerName cgi.example.com",
      "    SetHandler cgi-script",
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "    ServerName www.example.com",
      '    Header set X-Client-Ip "%{REMOTE_ADDR}e"',
      "</VirtualHost>",
    );
    expect(only(RULE, elsewhere).range.start.line).toBe(6);
  });

  it("still reports a line that also serves plain files", () => {
    const text = conf(
      "AddHandler cgi-script .cgi",
      '<Location "/api">',
      '    ProxyPass "http://127.0.0.1:8080/"',
      '    Header set X-Client-Ip "%{REMOTE_ADDR}e"',
      "</Location>",
      'Header set X-Served-By "%{SERVER_NAME}e"',
    );
    expect(find(RULE, text)).toHaveLength(2);
  });

  it("is silent when the name has a setter, is declared, or is not a CGI name", () => {
    const text = conf(
      'SetEnvIf Remote_Addr "(.*)" REMOTE_HOST=$1',
      'Header set X-A "%{REMOTE_HOST}e"',
      'Header set X-B "%{UNIQUE_ID}e"',
      'Header set X-C "%{HTTP_SESSION}e"',
      'Header set X-D "expr=%{REMOTE_ADDR}"',
    );
    expect(find(RULE, text)).toEqual([]);
    expect(
      find(RULE, conf('Header set X-Client-Ip "%{REMOTE_ADDR}e"'), {
        knownVariables: ["REMOTE_ADDR"],
      }),
    ).toEqual([]);
  });

  it("leaves an early line to header-early-env", () => {
    const text = conf('Header set X-Client-Ip "%{REMOTE_ADDR}e" early');
    expect(find(RULE, text)).toEqual([]);
  });

  it("stays a warning in a fragment: no other file can make the variable appear", () => {
    const text = conf('Header set X-Client-Ip "%{REMOTE_ADDR}e"');
    expect(only(RULE, text, { wholeConfig: false }).severity).toBe("warning");
    expect(only(RULE, text, { fileKind: "htaccess" }).severity).toBe("warning");
  });

  it("is silent for a value with a template tag and can be turned off", () => {
    const template = conf(
      "{{#each sites}}",
      'Header set X-Client "{{label}} %{REMOTE_ADDR}e"',
      'Header set X-Other "%{REMOTE_ADDR}e"',
      "{{/each}}",
    );
    expect(only(RULE, template).range.start.line).toBe(2);
    expect(
      find(RULE, conf('Header set X-Client-Ip "%{REMOTE_ADDR}e"'), {
        rules: { [RULE]: "off" },
      }),
    ).toEqual([]);
  });
});

/** Virtual hosts that each set one name and read it, as generated configurations do. */
const hosts = (count: number): string =>
  Array.from({ length: count }, (_, i) =>
    conf(
      "<VirtualHost *:80>",
      `    ServerName site${i}.example.com`,
      '    SetEnvIf Request_URI "^/health$" dontlog',
      `    CustomLog "logs/site${i}.log" "%h %U" env=!dontlog`,
      "</VirtualHost>",
    ),
  ).join("");

describe("the two rules about where a variable is set, on a long file", () => {
  it("do not compare every virtual host with every other one", () => {
    const text = hosts(8000);
    const ruleList = envRules.filter(
      (rule) =>
        rule.meta.id === "env-read-never-set" ||
        rule.meta.id === "env-read-out-of-scope",
    );
    let best = Infinity;
    for (let run = 0; run < 2; run++) {
      const start = cpuMs();
      const result = lint(text, { ...WHOLE, ruleList });
      best = Math.min(best, cpuMs() - start);
      expect(result.failures).toEqual([]);
      expect(result.diagnostics).toEqual([]);
    }
    // About 0.1 s when the time grows with the file, about 3 s when each
    // reader is compared with the lines of every host.
    expect(best).toBeLessThan(1000);
  });

  it("still report in such a file where the variable is missing", () => {
    const text =
      hosts(50) +
      conf(
        "<VirtualHost *:80>",
        "    ServerName last.example.com",
        '    CustomLog "logs/last.log" "%h %U" env=!dontlog',
        '    CustomLog "logs/none.log" "%h %U" env=!nolog',
        "</VirtualHost>",
      );
    const scope = only("env-read-out-of-scope", text);
    expect(under(text, scope)).toBe("env=!dontlog");
    const never = only("env-read-never-set", text);
    expect(under(text, never)).toBe("env=!nolog");
  });
});

describe("env-rewrite-redirect-prefix", () => {
  const RULE = "env-rewrite-redirect-prefix";

  const SPA = conf(
    '<Directory "/srv/www/site">',
    "    RewriteEngine On",
    "    RewriteRule ^app/ index.html [E=SPA:1,L]",
    '    Header set Cache-Control "no-store" env=SPA',
    "</Directory>",
  );

  it("underlines the flag and names the line that loses the variable", () => {
    const found = only(RULE, SPA);
    expect(under(SPA, found)).toBe("E=SPA:1");
    expect(found.range.start.line).toBe(2);
    expect(found.range.start.character).toBe(34);
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'This rule rewrites to another path, so the request starts again and SPA is renamed REDIRECT_SPA. Line 4 then finds SPA unset; read REDIRECT_SPA there, or set SPA in a rule that does not rewrite ("RewriteRule ^ - [E=SPA:...]").',
    );
    expect(found.url).toBe(
      "https://httpd.apache.org/docs/2.4/custom-error.html#variables",
    );
    expect(found.fixes).toBeUndefined();
  });

  it("is the same in a .htaccess and in a fragment: the rename happens there too", () => {
    const text = conf(
      "RewriteEngine On",
      "RewriteRule ^old$ new [E=MOVED:1]",
      "Header set X-Moved 1 env=MOVED",
    );
    const found = only(RULE, text, { fileKind: "htaccess" });
    expect(under(text, found)).toBe("E=MOVED:1");
    expect(found.severity).toBe("warning");
    expect(only(RULE, SPA, { wholeConfig: false }).severity).toBe("warning");
  });

  it("is silent when the prefixed name is read, or the rule does not rewrite", () => {
    const prefixed = SPA.replace("env=SPA", "env=REDIRECT_SPA");
    expect(find(RULE, prefixed)).toEqual([]);
    const noRewrite = SPA.replace("^app/ index.html", "^app/ -");
    expect(find(RULE, noRewrite)).toEqual([]);
  });

  /** A rule that renames the variable, and one line outside the section that reads it. */
  const logged = (reader: string): string =>
    conf(
      '<Directory "/srv/www/site">',
      "    RewriteEngine On",
      "    RewriteRule ^v1/ v2/index.html [E=API_V1:1,L]",
      "</Directory>",
      reader,
    );

  it("is silent for a CustomLog condition, which looks at the request as it first arrived", () => {
    // Measured on httpd 2.4.67: both conditions still find the variable under its own name.
    expect(
      find(RULE, logged('CustomLog "logs/v1.log" "%h %U" env=API_V1')),
    ).toEqual([]);
    expect(
      find(
        RULE,
        logged(
          'CustomLog "logs/v1.log" "%h %U" "expr=reqenv(\'API_V1\') == \'1\'"',
        ),
      ),
    ).toEqual([]);
  });

  it("goes by which request a log format field reads", () => {
    // "%<" reads the first request; a plain field and "%>" read the last one.
    expect(
      find(RULE, logged('CustomLog "logs/v1.log" "%h %U %<{API_V1}e"')),
    ).toEqual([]);
    for (const field of ["%{API_V1}e", "%>{API_V1}e"]) {
      const text = logged(`CustomLog "logs/v1.log" "%h %U ${field}"`);
      const found = only(RULE, text);
      expect(under(text, found)).toBe("E=API_V1:1");
      expect(found.message).toContain("Line 5 then finds API_V1 unset");
    }
  });

  it("does not take a log condition on the prefixed name as a sign that the writer knows", () => {
    // That condition never holds: on the first request nothing is renamed yet.
    const text = conf(
      '<Directory "/srv/www/site">',
      "    RewriteEngine On",
      "    RewriteRule ^v1/ v2/index.html [E=API_V1:1,L]",
      '    Header set X-Api "%{API_V1}e"',
      "</Directory>",
      'CustomLog "logs/v1.log" "%h %U" env=REDIRECT_API_V1',
    );
    expect(find(RULE, text)).toHaveLength(1);
    expect(
      find(
        RULE,
        text.replace(
          'CustomLog "logs/v1.log" "%h %U" env=REDIRECT_API_V1',
          "Header set X-Api-Seen 1 env=REDIRECT_API_V1",
        ),
      ),
    ).toEqual([]);
  });

  it("is silent for a redirect to another site: the request does not start again", () => {
    const text = SPA.replace(
      "index.html [E=SPA:1,L]",
      "https://www.example.com/ [E=SPA:1,R=302,L]",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent where RewriteEngine is off, and goes by the nearest line", () => {
    const off = SPA.replace("RewriteEngine On", "RewriteEngine Off");
    expect(find(RULE, off)).toEqual([]);
    expect(find(RULE, `RewriteEngine Off\n${SPA}`)).toHaveLength(1);
    const inherited = conf(
      "RewriteEngine off",
      '<Directory "/srv/www/site">',
      "    RewriteRule ^app/ index.html [E=SPA:1,L]",
      '    Header set Cache-Control "no-store" env=SPA',
      "</Directory>",
    );
    expect(find(RULE, inherited)).toEqual([]);
  });

  it("is silent when another line sets the variable again", () => {
    const text = "SetEnvIf Request_URI ^/app/ SPA\n" + SPA;
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent when nothing reads the variable where the rule applies", () => {
    const unread = SPA.replace(
      '    Header set Cache-Control "no-store" env=SPA\n',
      "",
    );
    expect(find(RULE, unread)).toEqual([]);
    const elsewhere = conf(
      '<Directory "/srv/www/a">',
      "    RewriteEngine On",
      "    RewriteRule ^app/ index.html [E=SPA:1,L]",
      "</Directory>",
      '<Directory "/srv/www/b">',
      '    Header set Cache-Control "no-store" env=SPA',
      "</Directory>",
    );
    expect(find(RULE, elsewhere)).toEqual([]);
  });

  it("is silent for a server-level rule and for a target that is not final", () => {
    const server = conf(
      "RewriteEngine On",
      "RewriteRule ^/app/ /index.html [E=SPA:1,L]",
      'Header set Cache-Control "no-store" env=SPA',
    );
    expect(find(RULE, server)).toEqual([]);
    const template = conf(
      "{{#each sites}}",
      '<Directory "/srv/www/site">',
      "    RewriteEngine On",
      "    RewriteRule ^app/ {{target}} [E=SPA:1,L]",
      '    Header set Cache-Control "no-store" env=SPA',
      "</Directory>",
      "{{/each}}",
    );
    expect(find(RULE, template)).toEqual([]);
  });

  it("reports each rule once in a long file", () => {
    const blocks: string[] = [];
    for (let index = 0; index < 300; index++) {
      blocks.push(
        `<Directory "/srv/www/site${index}">`,
        "    RewriteEngine On",
        "    RewriteRule ^app/ index.html [E=SPA:1,L]",
        '    Header set Cache-Control "no-store" env=SPA',
        "</Directory>",
      );
    }
    const text = conf(...blocks);
    const started = cpuMs();
    const found = find(RULE, text);
    expect(found).toHaveLength(300);
    expect(found[299]!.message).toContain("Line 1499 then finds SPA unset");
    expect(cpuMs() - started).toBeLessThan(5000);
  });

  it("can be turned off", () => {
    expect(find(RULE, SPA, { rules: { [RULE]: "off" } })).toEqual([]);
  });
});
