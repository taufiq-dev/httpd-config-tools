import { describe, expect, it } from "vitest";
import type { Diagnostic, Fix } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";
import { rules as cspRules } from "./csp-headers.ts";
import { timedLint } from "../../../test/timed-lint.ts";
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

const HEADER_URL =
  "https://httpd.apache.org/docs/2.4/mod/mod_headers.html#header";

/** A policy line whose nonce reads one variable. */
const policy = (variable: string): string =>
  `Header set Content-Security-Policy "script-src 'nonce-%{${variable}}e'"`;

describe("csp-nonce-static", () => {
  const RULE = "csp-nonce-static";

  it("underlines the nonce and says why a fixed one is of no use", () => {
    const text = conf(
      "Header set Content-Security-Policy \"script-src 'self' 'nonce-2726c7f26c'\"",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("'nonce-2726c7f26c'");
    expect(found.range.start).toEqual({ line: 0, character: 54, offset: 54 });
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      "This nonce is fixed text, so every response carries the same one and an attacker can reuse it. Use a new nonce for each response, or a hash such as 'sha256-...' for fixed scripts.",
    );
    expect(found.url).toBe(HEADER_URL);
    expect(found.fixes).toBeUndefined();
  });

  it("reports each fixed nonce of a policy, and the report-only header too", () => {
    const text = conf(
      "Header always append Content-Security-Policy-Report-Only \"script-src 'NONCE-abc'; style-src 'nonce-def'\"",
    );
    expect(find(RULE, text).map((one) => under(text, one))).toEqual([
      "'NONCE-abc'",
      "'nonce-def'",
    ]);
  });

  it("stays fast on a policy with thousands of nonces", () => {
    const nonces = Array.from({ length: 6000 }, (_, i) => `'nonce-a${i}'`);
    const text = conf(
      `Header set Content-Security-Policy "script-src ${nonces.join(" ")}"`,
    );
    const rule = cspRules.find((each) => each.meta.id === RULE)!;
    let best = Infinity;
    for (let run = 0; run < 3 && best >= 1500; run++) {
      const start = cpuMs();
      const { diagnostics } = lint(text, { ruleList: [rule] });
      best = Math.min(best, cpuMs() - start);
      expect(diagnostics).toHaveLength(6000);
      expect(under(text, diagnostics[5999]!)).toBe("'nonce-a5999'");
    }
    // About 30 ms. Walking the whole value for each nonce took 7 seconds.
    expect(best).toBeLessThan(1500);
  });

  it("says that a Define is filled in once, at start-up", () => {
    const text = conf(
      "Define CSP_NONCE 8f3a",
      "Header set Content-Security-Policy \"script-src 'nonce-${CSP_NONCE}'\"",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("'nonce-${CSP_NONCE}'");
    expect(found.message).toBe(
      "The server fills in this nonce once, when it starts, so every response carries the same one and an attacker can reuse it. Use a new nonce for each response, or a hash such as 'sha256-...' for fixed scripts.",
    );
  });

  it("is silent when the Define holds a per-request variable", () => {
    const text = conf(
      'Define CSP_NONCE "%{UNIQUE_ID}e"',
      "Header set Content-Security-Policy \"script-src 'nonce-${CSP_NONCE}'\"",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent in a fragment when the Define is in another file", () => {
    const text = conf(
      "Header set Content-Security-Policy \"script-src 'nonce-${CSP_NONCE}'\"",
    );
    expect(find(RULE, text)).toHaveLength(1);
    expect(find(RULE, text, { wholeConfig: false })).toEqual([]);
  });

  it("stays a warning in a fragment for plain text: no other file changes it", () => {
    const text = conf(
      "Header set Content-Security-Policy \"script-src 'nonce-abc123'\"",
    );
    expect(only(RULE, text, { wholeConfig: false }).severity).toBe("warning");
    expect(only(RULE, text, { fileKind: "htaccess" }).severity).toBe("warning");
  });

  it("is silent for a template tag, with or without block tags in the file", () => {
    const tag =
      "Header set Content-Security-Policy \"script-src 'nonce-{{nonce}}'\"";
    expect(find(RULE, conf(tag))).toEqual([]);
    expect(find(RULE, conf("{{#if csp}}", tag, "{{/if}}"))).toEqual([]);
  });

  it("is silent for per-request nonces, hashes, an empty nonce and other headers", () => {
    const text = conf(
      policy("CSP_NONCE"),
      "Header set Content-Security-Policy \"expr=script-src 'nonce-%{base64:%{reqenv:UNIQUE_ID}}'\"",
      "Header set Content-Security-Policy \"script-src 'sha256-B2yPHKaXnvFWtRChIbabYmUBFZdVfKKXHbWtWidDVF8='\"",
      "Header set Content-Security-Policy \"script-src 'nonce-'\"",
      "Header set X-Note \"script-src 'nonce-abc123'\"",
      "Header echo Content-Security-Policy",
      "RequestHeader set Content-Security-Policy \"script-src 'nonce-abc123'\"",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("can be turned off", () => {
    const text = conf(
      "Header set Content-Security-Policy \"script-src 'nonce-abc123'\"",
    );
    expect(find(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
    expect(
      only(RULE, text, { rules: { [RULE]: "information" } }).severity,
    ).toBe("information");
  });
});

/** A main-server rule sets CSP_NONCE and a virtual host reads it; each side gets one more line. */
const withOptions = (main: string, host: string): string =>
  conf(
    "RewriteEngine On",
    main,
    "RewriteRule ^ - [E=CSP_NONCE:%{ENV:UNIQUE_ID}]",
    "<VirtualHost *:80>",
    "    ServerName www.example.com",
    "    RewriteEngine On",
    host,
    `    ${policy("CSP_NONCE")}`,
    "</VirtualHost>",
  );

describe("csp-nonce-unset-variable", () => {
  const RULE = "csp-nonce-unset-variable";

  it("underlines the reference and says what the policy then holds", () => {
    const text = conf(policy("CSP_NONCE"));
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{CSP_NONCE}e");
    expect(found.range.start).toEqual({ line: 0, character: 54, offset: 54 });
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      "Nothing in this configuration sets CSP_NONCE, so the policy has 'nonce-(null)' and browsers block the scripts that need it. Set CSP_NONCE for these requests.",
    );
    expect(found.url).toBe(HEADER_URL);
    expect(found.fixes).toBeUndefined();
  });

  it("says the nonce is empty for the expression form", () => {
    const text = conf(
      "Header set Content-Security-Policy \"expr=script-src 'nonce-%{base64:%{reqenv:CSP_NONCE}}'\"",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{reqenv:CSP_NONCE}");
    expect(found.message).toBe(
      "Nothing in this configuration sets CSP_NONCE, so the policy has an empty nonce and browsers block the scripts that need it. Set CSP_NONCE for these requests.",
    );
  });

  it("reports a variable once when the policy uses it twice", () => {
    const text = conf(
      "Header set Content-Security-Policy \"script-src 'nonce-%{CSP_NONCE}e'; style-src 'nonce-%{CSP_NONCE}e'\"",
    );
    expect(find(RULE, text)).toHaveLength(1);
  });

  it("is an error when UNIQUE_ID is read and mod_unique_id is not loaded", () => {
    const text = conf(
      "LoadModule headers_module modules/mod_headers.so",
      policy("UNIQUE_ID"),
    );
    const found = only(RULE, text, { assumeModulesLoaded: false });
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      "UNIQUE_ID comes from mod_unique_id, which is not loaded, so the policy has 'nonce-(null)' and browsers block the scripts that need it. Load mod_unique_id.",
    );
    expect(
      find(
        RULE,
        "LoadModule unique_id_module modules/mod_unique_id.so\n" + text,
        { assumeModulesLoaded: false },
      ),
    ).toEqual([]);
  });

  it("is an error when the variable is set in a section that does not cover the line", () => {
    const text = conf(
      '<Directory "/srv/www/a">',
      "    RewriteEngine On",
      "    RewriteRule ^ - [E=CSP_NONCE:%{ENV:UNIQUE_ID}]",
      "</Directory>",
      '<Directory "/srv/www/b">',
      `    ${policy("CSP_NONCE")}`,
      "</Directory>",
    );
    const found = only(RULE, text);
    // The policy is as dead as when nothing sets the variable.
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      "CSP_NONCE is only set inside <Directory \"/srv/www/a\"> (line 1), which does not cover this line, so the policy here has 'nonce-(null)' and browsers block the scripts that need it. Set CSP_NONCE in a place that covers this line.",
    );
  });

  it("is silent when the main server hands its rewrite rules down", () => {
    expect(find(RULE, withOptions("RewriteOptions InheritDown", ""))).toEqual(
      [],
    );
    expect(
      find(RULE, withOptions("RewriteOptions InheritDownBefore", "")),
    ).toEqual([]);
    const refused = only(
      RULE,
      withOptions("RewriteOptions InheritDown", "RewriteOptions IgnoreInherit"),
    );
    expect(refused.severity).toBe("error");
    expect(refused.message).toBe(
      "CSP_NONCE is set by a RewriteRule of the main server (line 3), which a virtual host does not run, so the policy here has 'nonce-(null)' and browsers block the scripts that need it. Set CSP_NONCE in the virtual host, or add \"RewriteOptions Inherit\" there.",
    );
  });

  it("is silent when the setter is under <IfModule !...> and the module list is only assumed", () => {
    const text = conf(
      "<IfModule !mod_app_nonce.c>",
      "    SetEnvIf X-App-Nonce (.+) CSP_NONCE=$1",
      "</IfModule>",
      policy("CSP_NONCE"),
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("names the line that would set the variable when the server skips its section", () => {
    const text = conf(
      "Define STATIC_SITE",
      "<IfDefine !STATIC_SITE>",
      "    SetEnvIf X-App-Nonce (.+) CSP_NONCE=$1",
      "</IfDefine>",
      policy("CSP_NONCE"),
    );
    const found = only(RULE, text);
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      "The only line that sets CSP_NONCE is line 3, inside <IfDefine !STATIC_SITE> (line 2), which the server skips, so the policy has 'nonce-(null)' and browsers block the scripts that need it. Set CSP_NONCE for these requests.",
    );
  });

  it("is information when the variable is set for part of the requests", () => {
    const text = conf(
      policy("CSP_NONCE"),
      '<Directory "/srv/www/a">',
      "    RewriteEngine On",
      "    RewriteRule ^ - [E=CSP_NONCE:%{ENV:UNIQUE_ID}]",
      "</Directory>",
    );
    const found = only(RULE, text);
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      "CSP_NONCE is only set inside <Directory \"/srv/www/a\"> (line 2), so for other requests the policy has 'nonce-(null)' and browsers block the scripts that need it. Set CSP_NONCE for every request that gets this header.",
    );
  });

  it('does not count "SetEnvIf Expr", which tests a header named Expr', () => {
    const text = conf(
      'SetEnvIf Expr "true" CSP_NONCE=%{md5:%{UNIQUE_ID}}',
      policy("CSP_NONCE"),
    );
    const found = only(RULE, text);
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      "The only line that sets CSP_NONCE is \"SetEnvIf Expr\" on line 1, which tests a request header named Expr, so CSP_NONCE stays unset and the policy has 'nonce-(null)'. Use SetEnvIfExpr on that line.",
    );
    // The same test written as an expression does set the variable.
    const working = conf(
      "<Directory /srv/www>",
      "    SetEnvIfExpr \"reqenv('UNIQUE_ID') =~ /(.+)/\" CSP_NONCE=$1",
      `    ${policy("CSP_NONCE")}`,
      "</Directory>",
    );
    expect(find(RULE, working)).toEqual([]);
  });

  it("keeps the other nonce rules quiet when the only setter does not work", () => {
    const text = conf(
      'SetEnvIf Expr "true" CSP_NONCE=%{md5:%{UNIQUE_ID}}',
      "SetEnvIf Expr \"reqenv('UNIQUE_ID') =~ /(.+)/\" OTHER_NONCE=$1",
      policy("CSP_NONCE"),
      policy("OTHER_NONCE"),
    );
    expect(find(RULE, text)).toHaveLength(2);
    expect(find("csp-nonce-not-in-page", text)).toEqual([]);
    expect(find("csp-nonce-predictable", text)).toEqual([]);
  });

  it("reports a server-level copy of UNIQUE_ID runs before the id exists", () => {
    const modules = (first: string, second: string): string =>
      conf(
        "LoadModule headers_module modules/mod_headers.so",
        `LoadModule ${first}_module modules/mod_${first}.so`,
        `LoadModule ${second}_module modules/mod_${second}.so`,
        'SetEnvIf UNIQUE_ID "(.+)" CSP_NONCE=$1',
        policy("CSP_NONCE"),
      );
    const options: LintOptions = { assumeModulesLoaded: false };
    const found = only(RULE, modules("setenvif", "unique_id"), options);
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      'Line 4 copies UNIQUE_ID into CSP_NONCE, but mod_setenvif is loaded before mod_unique_id, so the id does not exist yet and CSP_NONCE stays empty. Set CSP_NONCE inside a <Directory>, or with "RewriteRule ^ - [E=CSP_NONCE:%{ENV:UNIQUE_ID}]".',
    );
    expect(find(RULE, modules("unique_id", "setenvif"), options)).toEqual([]);
    // The order of modules that are not listed cannot be known.
    expect(
      find(
        RULE,
        conf('SetEnvIf UNIQUE_ID "(.+)" CSP_NONCE=$1', policy("CSP_NONCE")),
      ),
    ).toEqual([]);
  });

  it("is silent when the line's own condition tests the variable", () => {
    const text = conf(
      policy("CSP_NONCE") + " env=CSP_NONCE",
      "Header set Content-Security-Policy \"expr=script-src 'nonce-%{reqenv:APP_NONCE}'\" \"expr=-n reqenv('APP_NONCE')\"",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("leaves a read on an early line to header-early-env", () => {
    const text = conf(policy("CSP_NONCE") + " early");
    expect(find(RULE, text)).toEqual([]);
    expect(find("header-early-env", text)).toHaveLength(1);
  });

  it("is information in a fragment and in a .htaccess", () => {
    const text = conf(policy("CSP_NONCE"));
    const found = only(RULE, text, { wholeConfig: false });
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      "Nothing in this file sets CSP_NONCE. Unless another file sets it, the policy has 'nonce-(null)' and browsers block the scripts that need it. Set CSP_NONCE for these requests.",
    );
    const htaccess = only(RULE, text, { fileKind: "htaccess" });
    expect(htaccess.severity).toBe("information");
    expect(htaccess.message).toContain(
      ". Unless the server configuration sets it, the policy has 'nonce-(null)'",
    );
  });

  it("is silent when a line that is not read may set the variable", () => {
    const macro = conf(
      "<Macro Nonce>",
      "    RewriteRule ^ - [E=CSP_NONCE:%{ENV:UNIQUE_ID}]",
      "</Macro>",
      "Use Nonce",
      policy("CSP_NONCE"),
    );
    expect(find(RULE, macro)).toEqual([]);
    expect(
      find(RULE, conf(policy("CSP_NONCE")), { knownVariables: ["CSP_NONCE"] }),
    ).toEqual([]);
  });

  it("counts a variable that lines only remove as one that nothing sets", () => {
    // Measured on httpd 2.4.67: the header carries 'nonce-(null)' for all three.
    const removers = [
      "UnsetEnv CSP_NONCE",
      'SetEnvIf Request_URI "^" !CSP_NONCE',
      "RewriteEngine On\nRewriteRule ^ - [E=!CSP_NONCE]",
    ];
    for (const remover of removers) {
      const text = conf(remover, policy("CSP_NONCE"));
      const found = only(RULE, text);
      expect(under(text, found)).toBe("%{CSP_NONCE}e");
      expect(found.severity).toBe("error");
      expect(found.message).toBe(
        "Nothing in this configuration sets CSP_NONCE; the lines that name it only remove it, so the policy has 'nonce-(null)' and browsers block the scripts that need it. Set CSP_NONCE for these requests.",
      );
      // In a part of a configuration another file may set it.
      expect(only(RULE, text, { wholeConfig: false }).severity).toBe(
        "information",
      );
    }
  });

  it("reports a variable that SetEnv sets and UnsetEnv removes again", () => {
    const text = conf(
      "SetEnv CSP_NONCE 8f3a",
      "UnsetEnv CSP_NONCE",
      policy("CSP_NONCE"),
    );
    const found = only(RULE, text);
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      "CSP_NONCE is set on line 1 and removed again on line 2, so the policy has 'nonce-(null)' and browsers block the scripts that need it. Take out the line that removes it.",
    );
    expect(find("csp-nonce-not-in-page", text)).toEqual([]);
    // Measured: UnsetEnv leaves alone what SetEnvIf set, and a later SetEnv.
    const kept = [
      conf(
        'SetEnvIf X-App-Nonce "(.+)" CSP_NONCE=$1',
        "UnsetEnv CSP_NONCE",
        policy("CSP_NONCE"),
      ),
      conf("UnsetEnv CSP_NONCE", "SetEnv CSP_NONCE 8f3a", policy("CSP_NONCE")),
    ];
    for (const each of kept) expect(find(RULE, each)).toEqual([]);
  });

  it("is information for a main-server policy when one virtual host sets the variable", () => {
    // The main server's Header line also runs in that virtual host, and is right there.
    const text = conf(
      policy("CSP_NONCE"),
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      '    SetEnvIf X-App-Nonce "(.+)" CSP_NONCE=$1',
      "</VirtualHost>",
    );
    const found = only(RULE, text);
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      "CSP_NONCE is only set inside <VirtualHost *:80> (line 2), so for other requests the policy has 'nonce-(null)' and browsers block the scripts that need it. Set CSP_NONCE for every request that gets this header.",
    );
  });

  it("is silent for a name or a value that is not final", () => {
    const text = conf(
      "{{#each sites}}",
      policy("NONCE_{{id}}"),
      'Header set Content-Security-Policy "{{{policy}}}"',
      "{{/each}}",
      policy("${NONCE_VARIABLE}"),
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is information when the value can only come from the start-up environment", () => {
    const text = conf(
      "Header set Content-Security-Policy \"expr=script-src 'nonce-%{env:BUILD_NONCE}'\"",
    );
    const found = only(RULE, text);
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      "No directive sets BUILD_NONCE, so the policy has an empty nonce unless BUILD_NONCE is in the environment the server starts with. Such a value is the same on every response; set a new one for each request.",
    );
    expect(find(RULE, "PassEnv BUILD_NONCE\n" + text)).toEqual([]);
  });

  it("can be turned off, turned down, and silenced on one line", () => {
    const text = conf(policy("CSP_NONCE"));
    expect(find(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
    expect(only(RULE, text, { rules: { [RULE]: "warning" } }).severity).toBe(
      "warning",
    );
    expect(
      find(RULE, `# httpd-lint: disable-next-line ${RULE}\n${text}`),
    ).toEqual([]);
  });
});

describe("csp-unsafe-inline-with-nonce", () => {
  const RULE = "csp-unsafe-inline-with-nonce";

  it("underlines 'unsafe-inline' and names the directive", () => {
    const text = conf(
      "Header set Content-Security-Policy \"default-src 'self'; script-src 'self' 'unsafe-inline' 'nonce-%{CSP_NONCE}e'\"",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("'unsafe-inline'");
    expect(found.range.start.character).toBe(74);
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      "Browsers ignore 'unsafe-inline' in script-src when a nonce or hash stands next to it, so inline code without the nonce or hash is blocked. Keep it only as a fallback for very old browsers.",
    );
    expect(found.url).toBe(HEADER_URL);
    expect(found.fixes).toBeUndefined();
  });

  it("looks at each directive of the policy by itself", () => {
    const text = conf(
      "Header set Content-Security-Policy \"script-src 'nonce-%{CSP_NONCE}e'; style-src 'unsafe-inline'; style-src-elem 'UNSAFE-INLINE' 'sha256-abc='; img-src 'unsafe-inline' 'nonce-x'\"",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("'UNSAFE-INLINE'");
    expect(found.message).toContain("in style-src-elem");
  });

  it("takes a comma as the end of a policy", () => {
    const first = conf(
      "Header set Content-Security-Policy \"script-src 'nonce-%{CSP_NONCE}e' 'unsafe-inline', default-src 'self'\"",
    );
    expect(under(first, only(RULE, first))).toBe("'unsafe-inline'");
    const second = conf(
      "Header set Content-Security-Policy \"default-src 'self', script-src 'unsafe-inline' 'sha256-abc='\"",
    );
    const found = only(RULE, second);
    expect(under(second, found)).toBe("'unsafe-inline'");
    expect(found.range.start.character).toBe(67);
    expect(found.message).toContain("in script-src");
    const apart = conf(
      "Header set Content-Security-Policy \"script-src 'unsafe-inline', script-src 'nonce-%{CSP_NONCE}e'\"",
    );
    expect(find(RULE, apart)).toEqual([]);
  });

  it("finds it in an expression value and in the report-only header", () => {
    const text = conf(
      "Header set Content-Security-Policy-Report-Only \"expr=script-src 'unsafe-inline' 'nonce-%{reqenv:CSP_NONCE}'\"",
    );
    expect(under(text, only(RULE, text))).toBe("'unsafe-inline'");
  });

  it("is the same in a fragment: the finding needs nothing but the line", () => {
    const text = conf(
      "Header set Content-Security-Policy \"script-src 'unsafe-inline' 'sha256-abc='\"",
    );
    expect(only(RULE, text, { wholeConfig: false }).severity).toBe(
      "information",
    );
    expect(find(RULE, text, { fileKind: "htaccess" })).toHaveLength(1);
  });

  it("is silent where part of the directive is not final", () => {
    const text = conf(
      "{{#each sites}}",
      "Header set Content-Security-Policy \"script-src 'unsafe-inline' {{sources}} 'nonce-%{CSP_NONCE}e'\"",
      "{{/each}}",
      // The Define may hold "; style-src", which ends the directive before the nonce.
      "Header set Content-Security-Policy \"script-src 'unsafe-inline' ${MORE} 'nonce-%{CSP_NONCE}e'\"",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent without a nonce or hash, and for other headers", () => {
    const text = conf(
      "Header set Content-Security-Policy \"script-src 'self' 'unsafe-inline'\"",
      "Header set X-Other \"script-src 'unsafe-inline' 'nonce-abc'\"",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("can be turned off", () => {
    const text = conf(
      "Header set Content-Security-Policy \"script-src 'unsafe-inline' 'sha256-abc='\"",
    );
    expect(find(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
  });
});

describe("csp-nonce-predictable", () => {
  const RULE = "csp-nonce-predictable";

  /** A filter that can write the nonce into the page, so that this rule is the one that speaks. */
  const SSI = "AddOutputFilter INCLUDES .html";

  it("underlines the reference and says why the id is no secret", () => {
    const text = conf(SSI, policy("UNIQUE_ID"));
    const found = only(RULE, text);
    expect(under(text, found)).toBe("%{UNIQUE_ID}e");
    expect(found.range.start).toEqual({ line: 1, character: 54, offset: 85 });
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      "This nonce comes from UNIQUE_ID, which is unique but can be guessed: it is made of the time, ten bytes that a server process picks once, a counter and a connection number. Let the application create a random nonce, or use hashes.",
    );
    expect(found.url).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_unique_id.html",
    );
  });

  it("follows copies and hashes of the id", () => {
    const copies = [
      conf(
        SSI,
        "RewriteEngine On",
        "RewriteRule ^ - [E=CSP_NONCE:%{ENV:UNIQUE_ID}]",
        policy("CSP_NONCE"),
      ),
      conf(
        SSI,
        "<Directory /srv/www>",
        '    SetEnvIf UNIQUE_ID "(.*)" CSP_NONCE=$1',
        `    ${policy("CSP_NONCE")}`,
        "</Directory>",
      ),
      conf(
        SSI,
        "<Directory /srv/www>",
        "    SetEnvIfExpr \"md5(reqenv('UNIQUE_ID')) =~ /(.+)/\" CSP_NONCE=$1",
        `    ${policy("CSP_NONCE")}`,
        "</Directory>",
      ),
      conf(
        SSI,
        "RewriteEngine On",
        "RewriteRule ^ - [E=REQ_ID:%{ENV:UNIQUE_ID}]",
        "RewriteRule ^ - [E=CSP_NONCE:%{ENV:REQ_ID}]",
        policy("CSP_NONCE"),
      ),
      conf(
        SSI,
        "Header set Content-Security-Policy \"expr=script-src 'nonce-%{base64:%{reqenv:UNIQUE_ID}}'\"",
      ),
    ];
    expect(copies.map((text) => find(RULE, text).length)).toEqual([
      1, 1, 1, 1, 1,
    ]);
  });

  it("follows a copy with fixed text around it", () => {
    const rewrite = conf(
      SSI,
      "RewriteEngine On",
      "RewriteRule ^ - [E=CSP_NONCE:n-%{ENV:UNIQUE_ID}-x]",
      policy("CSP_NONCE"),
    );
    expect(under(rewrite, only(RULE, rewrite))).toBe("%{CSP_NONCE}e");
    const setEnvIf = conf(
      SSI,
      "<Directory /srv/www>",
      '    SetEnvIf UNIQUE_ID "^(.{8})(.*)$" CSP_NONCE=n$2$1',
      `    ${policy("CSP_NONCE")}`,
      "</Directory>",
    );
    expect(under(setEnvIf, only(RULE, setEnvIf))).toBe("%{CSP_NONCE}e");
    // A part of the URL in the value is something else than the id.
    const mixed = conf(
      SSI,
      "RewriteEngine On",
      "RewriteRule ^(.*)$ - [E=CSP_NONCE:$1%{ENV:UNIQUE_ID}]",
      policy("CSP_NONCE"),
    );
    expect(find(RULE, mixed)).toEqual([]);
  });

  it("reports a line once when the policy repeats the nonce", () => {
    const text = conf(
      SSI,
      "Header set Content-Security-Policy \"script-src 'nonce-%{UNIQUE_ID}e'; style-src 'nonce-%{UNIQUE_ID}e'\"",
    );
    expect(find(RULE, text)).toHaveLength(1);
  });

  it("leaves a nonce that cannot reach the page to csp-nonce-not-in-page", () => {
    // Nothing here can write the value into the HTML, so how it is made does not matter yet.
    const text = conf(policy("UNIQUE_ID"));
    expect(find(RULE, text)).toEqual([]);
    expect(find("csp-nonce-not-in-page", text)).toHaveLength(1);
    // With that rule off, or in a file that is not the whole configuration, this one speaks.
    expect(
      find(RULE, text, { rules: { "csp-nonce-not-in-page": "off" } }),
    ).toHaveLength(1);
    expect(find(RULE, text, { wholeConfig: false })).toHaveLength(1);
  });

  it("is a warning for a server older than 2.4.47, whose ids can hold an @", () => {
    const text = conf(SSI, policy("UNIQUE_ID"));
    const old = only(RULE, text, { serverVersion: "2.4.41" });
    expect(old.severity).toBe("warning");
    expect(old.message).toBe(
      'This nonce comes from UNIQUE_ID, which can be guessed, and before httpd 2.4.47 the id can hold "@", which browsers refuse in a nonce. Let the application create a random nonce, or use hashes.',
    );
    for (const serverVersion of ["2.4.47", "2.4.67", undefined]) {
      expect(only(RULE, text, { serverVersion }).severity).toBe("information");
    }
    // A copy holds the same characters; a hash of the id never holds "@".
    const copy = conf(
      SSI,
      "RewriteEngine On",
      "RewriteRule ^ - [E=CSP_NONCE:%{ENV:UNIQUE_ID}]",
      policy("CSP_NONCE"),
    );
    expect(only(RULE, copy, { serverVersion: "2.4.41" }).severity).toBe(
      "warning",
    );
    const hashed = conf(
      SSI,
      "<Directory /srv/www>",
      "    SetEnvIfExpr \"md5(reqenv('UNIQUE_ID')) =~ /(.+)/\" CSP_NONCE=$1",
      `    ${policy("CSP_NONCE")}`,
      "</Directory>",
    );
    expect(only(RULE, hashed, { serverVersion: "2.4.41" }).severity).toBe(
      "information",
    );
  });

  it("is silent when anything else goes into the value", () => {
    const text = conf(
      SSI,
      "RewriteEngine On",
      "RewriteRule ^ - [E=MIXED:%{ENV:UNIQUE_ID}%{TIME}]",
      policy("MIXED"),
      'SetEnvIf X-App-Nonce "^([A-Za-z0-9+/=]{22,})$" APP_NONCE=$1',
      policy("APP_NONCE"),
      "RewriteRule ^ - [E=EITHER:%{ENV:UNIQUE_ID}]",
      "SetEnvIf X-App-Nonce (.+) EITHER=$1",
      policy("EITHER"),
      "Header set Content-Security-Policy \"script-src 'nonce-%{UNIQUE_ID}e%t'\"",
      'Header set X-Request-Id "%{UNIQUE_ID}e"',
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent when the id is not there at all", () => {
    const text = conf(
      "LoadModule headers_module modules/mod_headers.so",
      policy("UNIQUE_ID"),
    );
    expect(find(RULE, text, { assumeModulesLoaded: false })).toEqual([]);
    const elsewhere = conf(
      '<Directory "/srv/www/a">',
      "    RewriteRule ^ - [E=CSP_NONCE:%{ENV:UNIQUE_ID}]",
      "</Directory>",
      '<Directory "/srv/www/b">',
      `    ${policy("CSP_NONCE")}`,
      "</Directory>",
    );
    expect(find(RULE, elsewhere)).toEqual([]);
  });

  it("is the same in a fragment and can be turned off", () => {
    const text = conf(policy("UNIQUE_ID"));
    expect(only(RULE, text, { wholeConfig: false }).severity).toBe(
      "information",
    );
    expect(find(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
  });

  it("is silent in a template when the name is not final", () => {
    const text = conf("{{#each sites}}", policy("ID_{{name}}"), "{{/each}}");
    expect(find(RULE, text)).toEqual([]);
  });
});

describe("csp-nonce-not-in-page", () => {
  const RULE = "csp-nonce-not-in-page";

  const SITE = conf(
    '<Directory "/srv/www/site">',
    "    RewriteEngine On",
    "    RewriteRule ^ - [E=CSP_NONCE:%{ENV:UNIQUE_ID}]",
    `    ${policy("CSP_NONCE")}`,
    "</Directory>",
  );

  /** SITE with one more line inside the section. */
  const withLine = (line: string): string =>
    SITE.replace(
      "    RewriteEngine On\n",
      `    RewriteEngine On\n    ${line}\n`,
    );

  it("underlines the whole nonce and says what is missing", () => {
    const found = only(RULE, SITE);
    expect(under(SITE, found)).toBe("'nonce-%{CSP_NONCE}e'");
    expect(found.range.start.line).toBe(3);
    expect(found.range.start.character).toBe(51);
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      "No SSI filter, script or backend here can put CSP_NONCE into the page. If nothing else does, the nonce in the HTML cannot match and browsers block the scripts. Let the application that makes the page set the nonce, or use hashes.",
    );
    expect(found.url).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_include.html",
    );
  });

  it("does not take Substitute for a way to insert the variable", () => {
    const text = withLine("AddOutputFilterByType SUBSTITUTE text/html");
    expect(find(RULE, text)).toHaveLength(1);
  });

  it("is silent when something can write the value into the page", () => {
    const ways = [
      "AddOutputFilter INCLUDES .html",
      "SetOutputFilter INCLUDES;DEFLATE",
      "SetHandler cgi-script",
      "AddHandler server-parsed .shtml",
      "XBitHack on",
      'ProxyPass "http://127.0.0.1:8080/"',
      "RewriteRule ^(.*)$ http://127.0.0.1:8080/$1 [P]",
      "AddType application/x-httpd-php .php",
      "PassengerEnabled on",
    ];
    // The ways that are not recognised are listed.
    const missed = ways.filter((way) => find(RULE, withLine(way)).length > 0);
    expect(missed).toEqual([]);
    expect(
      find(RULE, 'RequestHeader set X-Csp-Nonce "%{CSP_NONCE}e"\n' + SITE),
    ).toEqual([]);
    expect(
      find(RULE, "LoadModule php_module modules/libphp.so\n" + SITE),
    ).toEqual([]);
  });

  it("does not count a way that serves other requests only", () => {
    const text =
      SITE +
      conf(
        '<Directory "/srv/www/other">',
        "    SetHandler cgi-script",
        "</Directory>",
      );
    expect(find(RULE, text)).toHaveLength(1);
  });

  it("is silent when the nonce arrives in a request header", () => {
    const text = conf(
      'SetEnvIf X-App-Nonce "^([A-Za-z0-9+/=]{22,})$" APP_NONCE=$1',
      policy("APP_NONCE"),
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent in a fragment and in a .htaccess: the filter may be set elsewhere", () => {
    expect(find(RULE, SITE, { wholeConfig: false })).toEqual([]);
    const htaccess = conf(
      "RewriteEngine On",
      "RewriteRule ^ - [E=CSP_NONCE:%{ENV:UNIQUE_ID}]",
      policy("CSP_NONCE"),
    );
    expect(find(RULE, htaccess, { fileKind: "htaccess" })).toEqual([]);
  });

  it("is silent when the variable is not set: that is another finding", () => {
    const text = conf(policy("CSP_NONCE"));
    expect(find(RULE, text)).toEqual([]);
    expect(find("csp-nonce-unset-variable", text)).toHaveLength(1);
  });

  it("leaves a CGI variable in a nonce to env-cgi-variable-not-set", () => {
    // For a static file the variable is missing, and that rule says so on the same words.
    const text = conf(policy("REQUEST_URI"));
    expect(find(RULE, text)).toEqual([]);
    expect(find("env-cgi-variable-not-set", text)).toHaveLength(1);
  });

  it("is silent when a macro or a template partial may bring the filter", () => {
    // The body is in another file: anything can be in it.
    expect(find(RULE, conf("Use Ssi") + SITE)).toEqual([]);
    const filter = conf(
      "<Macro Ssi>",
      "    AddOutputFilter INCLUDES .html",
      "</Macro>",
      "Use Ssi",
    );
    expect(find(RULE, filter + SITE)).toEqual([]);
    const partial = conf("{{#if ssi}}", "{{> ssi}}", "{{/if}}") + SITE;
    expect(find(RULE, partial)).toEqual([]);
    // A macro whose body is here and brings nothing of the kind changes nothing.
    const other = filter.replace(
      "AddOutputFilter INCLUDES .html",
      "ServerSignature Off",
    );
    expect(find(RULE, other + SITE)).toHaveLength(1);
    expect(
      find(RULE, conf("<Macro Ssi>", "</Macro>", "Use Ssi") + SITE),
    ).toHaveLength(1);
  });

  it("can be turned off", () => {
    expect(find(RULE, SITE, { rules: { [RULE]: "off" } })).toEqual([]);
    expect(only(RULE, SITE, { rules: { [RULE]: "warning" } }).severity).toBe(
      "warning",
    );
  });
});

describe("header-set-and-always-duplicate", () => {
  const RULE = "header-set-and-always-duplicate";

  it("underlines the name on the later line and names both lines", () => {
    const text = conf(
      'Header set X-Frame-Options "DENY"',
      'Header always set X-Frame-Options "DENY"',
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("X-Frame-Options");
    expect(found.range.start).toEqual({ line: 1, character: 18, offset: 52 });
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'X-Frame-Options is set with "Header" on line 1 and with "Header always" on line 2, so normal responses carry it twice. Keep the "always" line and put "Header onsuccess unset X-Frame-Options" before it.',
    );
    expect(found.url).toBe(HEADER_URL);
    expect(found.fixes).toBeUndefined();
  });

  it("says that browsers enforce both policies", () => {
    const text = conf(
      "Header always set Content-Security-Policy \"script-src 'self'\"",
      '<Directory "/srv/www/site">',
      "    Header set content-security-policy \"script-src 'self' https://cdn.example.com\"",
      "</Directory>",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("content-security-policy");
    expect(found.message).toBe(
      'content-security-policy is set with "Header" on line 3 and with "Header always" on line 1, so normal responses carry it twice and browsers enforce both policies. Keep the "always" line and put "Header onsuccess unset content-security-policy" before it.',
    );
  });

  it("is the same in a fragment and in a .htaccess: both lines are in view", () => {
    const text = conf(
      "Header set X-Frame-Options DENY",
      "Header always set X-Frame-Options DENY",
    );
    expect(only(RULE, text, { wholeConfig: false }).severity).toBe("warning");
    expect(only(RULE, text, { fileKind: "htaccess" }).severity).toBe("warning");
  });

  it("reports each later line once, with the first line of the other table", () => {
    const text = conf(
      "Header set X-Frame-Options DENY",
      "Header always set X-Frame-Options DENY",
      "Header set X-Frame-Options SAMEORIGIN",
      "Header always set X-Frame-Options SAMEORIGIN",
    );
    const found = find(RULE, text);
    expect(found.map((one) => one.range.start.line)).toEqual([1, 2, 3]);
    expect(
      found.map((one) =>
        /line (\d+) and .* line (\d+)/.exec(one.message)!.slice(1),
      ),
    ).toEqual([
      ["1", "2"],
      ["3", "2"],
      ["1", "4"],
    ]);
  });

  it("stays fast when one header is set thousands of times", () => {
    const lines: string[] = [];
    for (let i = 0; i < 1500; i++) {
      lines.push(
        "Header set X-Frame-Options DENY",
        "Header always set X-Frame-Options DENY",
      );
    }
    const text = conf(...lines);
    const started = cpuMs();
    const found = find(RULE, text);
    // Each pair used to be weighed against every unset line again: minutes for this file.
    expect(cpuMs() - started).toBeLessThan(5000);
    expect(found).toHaveLength(2999);
  });

  it("pairs a main-server line with a virtual host's and keeps virtual hosts apart", () => {
    const text = conf(
      "Header always set X-Frame-Options DENY",
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "    Header set X-Frame-Options DENY",
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "    ServerName b.example.com",
      "    Header always set Referrer-Policy no-referrer",
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "    ServerName c.example.com",
      "    Header set Referrer-Policy no-referrer",
      "</VirtualHost>",
    );
    const found = only(RULE, text);
    expect(found.range.start.line).toBe(3);
    expect(found.message).toContain(
      '"Header" on line 4 and with "Header always" on line 1',
    );
  });

  it("is silent for the documented way to keep one copy", () => {
    const text = conf(
      "Header onsuccess unset X-Frame-Options",
      "Header always set X-Frame-Options DENY",
      "Header set X-Content-Type-Options nosniff",
      "Header always set X-Content-Type-Options nosniff",
      "Header unset X-Content-Type-Options",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent when the two lines cannot both apply", () => {
    const text = conf(
      '<Directory "/srv/www/a">',
      "    Header set X-Frame-Options DENY",
      "</Directory>",
      '<Directory "/srv/www/b">',
      "    Header always set X-Frame-Options SAMEORIGIN",
      "</Directory>",
      "<IfDefine PRODUCTION>",
      "    Header set Referrer-Policy no-referrer",
      "</IfDefine>",
      "<IfDefine !PRODUCTION>",
      "    Header always set Referrer-Policy no-referrer",
      "</IfDefine>",
      "Header set X-Robots-Tag noindex env=STAGING",
      "Header always set X-Robots-Tag noindex env=!STAGING",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent for headers that are meant to have several values", () => {
    const text = conf(
      "Header set Vary Origin",
      "Header always append Vary Accept-Encoding",
      "Header add Set-Cookie a=1",
      "Header always add Set-Cookie b=2",
      "Header setifempty X-Frame-Options DENY",
      "Header always set X-Frame-Options DENY",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent when a name or the word always is not final", () => {
    const text = conf(
      "{{#each sites}}",
      "Header set {{name}} DENY",
      "Header always set {{name}} DENY",
      "Header {{table}} set X-Frame-Options DENY",
      "Header set X-Frame-Options DENY",
      "{{/each}}",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("reports the plain lines of a template", () => {
    const text = conf(
      "{{#each sites}}",
      'Header set X-Frame-Options "{{policy}}"',
      'Header always set X-Frame-Options "{{policy}}"',
      "{{/each}}",
    );
    expect(only(RULE, text).range.start.line).toBe(2);
  });

  it("can be turned off", () => {
    const text = conf(
      "Header set X-Frame-Options DENY",
      "Header always set X-Frame-Options DENY",
    );
    expect(find(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
  });
});

/** Folders side by side that each hold the same lines. */
const folders = (count: number, ...lines: string[]): string =>
  Array.from({ length: count }, (_, i) =>
    conf(
      `<Directory "/srv/www/site${i}">`,
      ...lines.map((line) => `    ${line}`),
      "</Directory>",
    ),
  ).join("");

describe("the rules about the two header tables, on many sections", () => {
  it("do not compare the lines of every folder with those of every other one", () => {
    // Each shape is the one that costs its rule the most.
    const shapes: [string, string[], number][] = [
      [
        "header-set-and-always-duplicate",
        [
          "Header set X-Robots-Tag noindex",
          "Header always set X-Robots-Tag noindex",
        ],
        3000,
      ],
      [
        "header-table-mismatch",
        [
          "Header always set X-Powered-By example",
          "Header always unset X-Powered-By",
          "Header unset X-Other",
        ],
        0,
      ],
      [
        "header-security-onsuccess-only",
        [
          "Header set X-Frame-Options DENY",
          "Header always set X-Frame-Options DENY",
        ],
        0,
      ],
    ];
    for (const [id, lines, count] of shapes) {
      const text = folders(3000, ...lines);
      const ruleList = cspRules.filter((rule) => rule.meta.id === id);
      const { diagnostics, elapsed } = timedLint(text, ruleList, WHOLE, 100);
      expect(diagnostics).toHaveLength(count);
      // About 40 ms when the time grows with the file, 500 ms or more when
      // each line is compared with the lines of every folder.
      expect({ id, fast: elapsed < 200 }).toEqual({ id, fast: true });
    }
  });

  it("pair the lines of one folder, and not those of the folder beside it", () => {
    const text = folders(
      12,
      "Header set X-Robots-Tag noindex",
      "Header always set X-Robots-Tag noindex",
    );
    const found = find("header-set-and-always-duplicate", text);
    expect(found.map((one) => one.range.start.line)).toEqual(
      Array.from({ length: 12 }, (_, i) => i * 4 + 2),
    );
    // Each finding names the two lines of its own folder.
    expect(found[11]!.message).toContain("on line 46 and");
    expect(found[11]!.message).toContain("on line 47,");
  });

  it("still see a line of the folder above and a line outside every section", () => {
    const below = folders(12, "Header set X-Robots-Tag noindex");
    const above = conf(
      '<Directory "/srv/www">',
      "    Header always set X-Robots-Tag noindex",
      "</Directory>",
    );
    expect(find("header-set-and-always-duplicate", above + below)).toHaveLength(
      12,
    );
    expect(
      find(
        "header-set-and-always-duplicate",
        "Header always set X-Robots-Tag noindex\n" + below,
      ),
    ).toHaveLength(12);
    // Another folder tree is not above them.
    expect(
      find(
        "header-set-and-always-duplicate",
        above.replace("/srv/www", "/var/www") + below,
      ),
    ).toEqual([]);
  });

  it("find the line of the other table in the same folder only", () => {
    const text =
      folders(12, "Header always set X-Powered-By example") +
      conf(
        '<Directory "/srv/www/site3">',
        "    Header unset X-Powered-By",
        "</Directory>",
        '<Directory "/srv/www/other">',
        "    Header unset X-Powered-By",
        "</Directory>",
      );
    const found = only("header-table-mismatch", text);
    expect(found.range.start.line).toBe(37);
    expect(found.message).toContain("line 11 sets it");
  });

  it("count a security header as covered by the always line of its own folder only", () => {
    const text =
      folders(12, "Header set X-Frame-Options DENY") +
      conf(
        '<Directory "/srv/www/site5">',
        "    Header always set X-Frame-Options DENY",
        "</Directory>",
      );
    const found = find("header-security-onsuccess-only", text);
    expect(found).toHaveLength(11);
    expect(found.map((one) => one.range.start.line)).not.toContain(16);
  });
});

describe("header-table-mismatch", () => {
  const RULE = "header-table-mismatch";

  it("underlines always and offers to remove it", () => {
    const text = conf(
      'Header set X-Powered-By "example"',
      "Header always unset X-Powered-By",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("always");
    expect(found.range.start).toEqual({ line: 1, character: 7, offset: 41 });
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'This removes X-Powered-By only where it was set with "always", but line 1 sets it without "always". The header stays as it is; remove "always" here.',
    );
    expect(found.url).toBe(HEADER_URL);
    expect(found.fixes).toHaveLength(1);
    expect(found.fixes![0]!.title).toBe('Remove "always"');
    // A backend may send its own copy, which the line would then remove too.
    expect(found.fixes![0]!.applicability).toBe("manual");
    expect(applyFix(text, found.fixes![0])).toBe(
      conf('Header set X-Powered-By "example"', "Header unset X-Powered-By"),
    );
  });

  it("underlines the action and offers to add always", () => {
    const text = conf(
      'Header always set Cache-Control "no-store"',
      '<Directory "/srv/www/static">',
      "    Header unset Cache-Control",
      "</Directory>",
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("unset");
    expect(found.message).toBe(
      'This removes Cache-Control only where it was set without "always", but line 1 sets it with "always". The header stays as it is; write "Header always unset" here.',
    );
    expect(found.fixes![0]!.title).toBe('Add "always"');
    // A backend's copy in the default table would then be left alone.
    expect(found.fixes![0]!.applicability).toBe("manual");
    expect(applyFix(text, found.fixes![0])).toBe(
      conf(
        'Header always set Cache-Control "no-store"',
        '<Directory "/srv/www/static">',
        "    Header always unset Cache-Control",
        "</Directory>",
      ),
    );
  });

  it("keeps the spacing of the line when it removes always from an edit", () => {
    const text = conf(
      'Header set Set-Cookie "a=1; Path=/"',
      'Header  ALWAYS   edit*  Set-Cookie "^(.*)$" "$1; Secure"',
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("ALWAYS");
    expect(found.message).toBe(
      'This edits Set-Cookie only where it was set with "always", but line 1 sets it without "always". The header stays as it is; remove "always" here.',
    );
    expect(applyFix(text, found.fixes![0])).toBe(
      conf(
        'Header set Set-Cookie "a=1; Path=/"',
        'Header  edit*  Set-Cookie "^(.*)$" "$1; Secure"',
      ),
    );
  });

  it("is silent when the header may come from somewhere else", () => {
    const text = conf(
      // Set nowhere: a backend sends it.
      "Header always unset X-Powered-By",
      "Header unset X-Powered-By",
      // Removed first, then set: the line is meant for a backend's copy.
      "Header unset X-Frame-Options",
      "Header always set X-Frame-Options DENY",
      // The documented idiom, with the table spelled out.
      "Header always set Referrer-Policy no-referrer",
      "Header onsuccess unset Referrer-Policy",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent when the header is set in the same table too", () => {
    const text = conf(
      "Header set Cache-Control no-store",
      "Header always set Cache-Control no-store",
      "Header always unset Cache-Control",
      "Header unset Cache-Control",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent when the setter is in a place that does not cover the line", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ServerName one.example.com",
      "    Header set X-Powered-By one",
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "    ServerName two.example.com",
      "    Header always unset X-Powered-By",
      "</VirtualHost>",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is the same in a fragment, and silent when hidden lines may set the header", () => {
    const text = conf(
      "Header set X-Powered-By example",
      "Header always unset X-Powered-By",
    );
    expect(only(RULE, text, { wholeConfig: false }).severity).toBe("warning");
    expect(only(RULE, text, { fileKind: "htaccess" }).fixes).toHaveLength(1);
    // A macro whose body is in another file may set the header with "always".
    expect(find(RULE, conf("Use Extra") + text)).toEqual([]);
    const setsIt = conf(
      "<Macro Extra>",
      "    Header always set X-Powered-By other",
      "</Macro>",
      "Use Extra",
    );
    expect(find(RULE, setsIt + text)).toEqual([]);
    // A macro whose body is here and has no Header line changes nothing.
    const other = setsIt.replace(
      "Header always set X-Powered-By other",
      "ServerSignature Off",
    );
    expect(find(RULE, other + text)).toHaveLength(1);
  });

  it("is silent when the name or the table is not final", () => {
    const text = conf(
      "{{#each sites}}",
      "Header set {{name}} example",
      "Header always unset {{name}}",
      "Header set X-Powered-By example",
      "Header {{table}} unset X-Powered-By",
      "{{/each}}",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("can be turned off", () => {
    const text = conf(
      "Header set X-Powered-By example",
      "Header always unset X-Powered-By",
    );
    expect(find(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
  });
});

describe("header-security-onsuccess-only", () => {
  const RULE = "header-security-onsuccess-only";

  it("underlines the action and says where the header is missing", () => {
    const text = conf(
      'Header set Strict-Transport-Security "max-age=31536000; includeSubDomains"',
    );
    const found = only(RULE, text);
    expect(under(text, found)).toBe("set");
    expect(found.range.start).toEqual({ line: 0, character: 7, offset: 7 });
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      'Without "always" the server leaves Strict-Transport-Security off the error pages and redirects it makes itself, such as a 404 page or the redirect from http to https. Write "Header always set".',
    );
    expect(found.url).toBe(HEADER_URL);
  });

  it("adds always when nothing else can send the header", () => {
    const text = conf(
      "<VirtualHost *:443>",
      "    ServerName www.example.com",
      '    Header set X-Frame-Options "DENY" env=!embeddable',
      "</VirtualHost>",
    );
    const found = only(RULE, text);
    expect(found.fixes).toHaveLength(1);
    expect(found.fixes![0]!.title).toBe('Add "always"');
    // Error pages and redirects then carry a header they did not have.
    expect(found.fixes![0]!.applicability).toBe("manual");
    expect(applyFix(text, found.fixes![0])).toBe(
      conf(
        "<VirtualHost *:443>",
        "    ServerName www.example.com",
        '    Header always set X-Frame-Options "DENY" env=!embeddable',
        "</VirtualHost>",
      ),
    );
  });

  it("also removes the default table's copy when a backend may send the header", () => {
    const text = conf(
      '<Location "/app">',
      '    ProxyPass "http://127.0.0.1:8080/"',
      '    Header set X-Frame-Options "DENY"',
      "</Location>",
    );
    const found = only(RULE, text);
    expect(found.fixes![0]!.title).toBe(
      'Add "always", and remove the header a backend sends',
    );
    // The new line removes a header that the backend sends.
    expect(found.fixes![0]!.applicability).toBe("manual");
    expect(applyFix(text, found.fixes![0])).toBe(
      conf(
        '<Location "/app">',
        '    ProxyPass "http://127.0.0.1:8080/"',
        "    Header onsuccess unset X-Frame-Options",
        '    Header always set X-Frame-Options "DENY"',
        "</Location>",
      ),
    );
  });

  it("uses the two-line fix in a fragment and keeps its line endings", () => {
    const text = "Header set X-Content-Type-Options nosniff\r\n";
    const found = only(RULE, text, { wholeConfig: false });
    expect(found.severity).toBe("information");
    expect(applyFix(text, found.fixes![0])).toBe(
      "Header onsuccess unset X-Content-Type-Options\r\n" +
        "Header always set X-Content-Type-Options nosniff\r\n",
    );
    const htaccess = conf("Header set X-Content-Type-Options nosniff");
    expect(
      applyFix(
        htaccess,
        only(RULE, htaccess, { fileKind: "htaccess" }).fixes![0],
      ),
    ).toBe(
      conf(
        "Header onsuccess unset X-Content-Type-Options",
        "Header always set X-Content-Type-Options nosniff",
      ),
    );
  });

  it("offers no fix when the change could alter something else", () => {
    const cases = [
      // An unset for every response would drop a backend's header when the condition is false.
      conf(
        'ProxyPass "/" "http://127.0.0.1:8080/"',
        "Header set X-Frame-Options DENY env=!embeddable",
      ),
      // append and merge add to what is there; the other table starts empty.
      conf('Header merge Permissions-Policy "geolocation=()"'),
      conf("Header setifempty Referrer-Policy no-referrer"),
      // A later line counts on the header being in the default table.
      conf(
        "Header set Cross-Origin-Resource-Policy same-site",
        "Header unset Cross-Origin-Resource-Policy env=public_asset",
      ),
    ];
    // One finding for each case, and none of them with a fix.
    expect(
      cases.map((text) => find(RULE, text).map((one) => one.fixes ?? [])),
    ).toEqual([[[]], [[]], [[]], [[]]]);
  });

  it("is silent when the header is also set with always", () => {
    const text = conf(
      "Header set Referrer-Policy no-referrer",
      'Header always set Referrer-Policy no-referrer "expr=%{REQUEST_STATUS} >= 400"',
      "Header always set X-Frame-Options DENY",
      "Header onsuccess set X-Content-Type-Options nosniff",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent for a policy with a per-request nonce, and for other headers", () => {
    const text = conf(
      policy("CSP_NONCE") + " env=CSP_NONCE",
      'SetEnvIf X-App-Nonce "(.+)" CSP_NONCE=$1',
      'Header set Cache-Control "public, max-age=31536000, immutable"',
      'Header set Access-Control-Allow-Origin "https://app.example.com"',
      'RequestHeader set X-Frame-Options "DENY"',
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent when a policy may hold a nonce that cannot be seen", () => {
    const text = conf(
      "{{#each sites}}",
      'Header set Content-Security-Policy "{{{policy}}}"',
      "{{/each}}",
      'Header set Content-Security-Policy "${SITE_POLICY}"',
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("is silent when a line under <IfModule !...> may set the header and the module list is only assumed", () => {
    const text = conf(
      "<IfModule !mod_proxy.c>",
      "    Header always set X-Frame-Options DENY",
      "</IfModule>",
      "Header set X-Frame-Options DENY",
      "Header set Referrer-Policy no-referrer",
    );
    expect(only(RULE, text).range.start.line).toBe(4);
    const mismatch = conf(
      "<IfModule !mod_proxy.c>",
      "    Header always set X-Powered-By none",
      "</IfModule>",
      "Header set X-Powered-By none",
      "Header always unset X-Powered-By",
    );
    expect(find("header-table-mismatch", mismatch)).toEqual([]);
    // With the module list in view the section is known to be skipped.
    const loaded = `LoadModule headers_module modules/mod_headers.so\nLoadModule proxy_module modules/mod_proxy.so\n${text}`;
    expect(find(RULE, loaded, { assumeModulesLoaded: false })).toHaveLength(2);
    expect(
      find(
        "header-table-mismatch",
        `LoadModule headers_module modules/mod_headers.so\nLoadModule proxy_module modules/mod_proxy.so\n${mismatch}`,
        { assumeModulesLoaded: false },
      ),
    ).toHaveLength(1);
  });

  it("is silent when a hidden line may set the header with always", () => {
    const text = conf(
      "<Macro Security>",
      "    Header always set X-Frame-Options DENY",
      "</Macro>",
      "Use Security",
      "Header set X-Frame-Options DENY",
    );
    expect(find(RULE, text)).toEqual([]);
  });

  it("reports the plain lines of a template", () => {
    const text = conf(
      "{{#if hsts}}",
      'Header set Strict-Transport-Security "max-age={{maxAge}}"',
      "{{/if}}",
    );
    const found = only(RULE, text);
    expect(applyFix(text, found.fixes![0])).toBe(
      conf(
        "{{#if hsts}}",
        'Header always set Strict-Transport-Security "max-age={{maxAge}}"',
        "{{/if}}",
      ),
    );
  });

  it("can be turned off", () => {
    const text = conf("Header set X-Frame-Options DENY");
    expect(find(RULE, text, { rules: { [RULE]: "off" } })).toEqual([]);
    expect(only(RULE, text, { rules: { [RULE]: "warning" } }).severity).toBe(
      "warning",
    );
  });
});
