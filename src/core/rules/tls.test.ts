import { describe, expect, it } from "vitest";
import { conf } from "../analysis/test-support.ts";
import type { Range } from "../ast.ts";
import type { Diagnostic, Fix } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";
import { rules as tlsRules } from "./tls.ts";
import { timedLint } from "../../../test/timed-lint.ts";

/** Lints as the fixtures do: a whole configuration whose modules are all loaded. */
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

const textAt = (text: string, range: Range): string =>
  text.slice(range.start.offset, range.end.offset);

function applyFix(text: string, fix: Fix): string {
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

const lines = (diagnostics: Diagnostic[]): number[] =>
  diagnostics.map((diagnostic) => diagnostic.range.start.line + 1);

/** The line a fix puts its new line on, as an editor counts. */
const inserted = (fix: Fix): number => fix.edits[0]!.range.start.line + 1;

/** A module list without mod_ssl. */
const NO_SSL = [
  "LoadModule proxy_module modules/mod_proxy.so",
  "LoadModule proxy_http_module modules/mod_proxy_http.so",
];
const SSL = "LoadModule ssl_module modules/mod_ssl.so";

/** The lines of a virtual host with a name and the given body. */
const host = (address: string, ...body: string[]): string[] => [
  `<VirtualHost ${address}>`,
  "    ServerName a.example.com",
  ...body,
  "</VirtualHost>",
];

describe("proxy-https-without-sslproxyengine", () => {
  const id = "proxy-https-without-sslproxyengine";

  it("underlines the backend and adds the switch above the first one", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      '    ProxyPass "/api/" "https://api.example.com/"',
      '    ProxyPass "/ws/" "wss://api.example.com/ws/"',
      "</VirtualHost>",
    );
    const found = run(id, text);
    expect(found.map((d) => d.severity)).toEqual(["error", "error"]);
    expect(found.map((d) => textAt(text, d.range))).toEqual([
      '"https://api.example.com/"',
      '"wss://api.example.com/ws/"',
    ]);
    expect(found[0]!.message).toBe(
      'Nothing switches SSLProxyEngine on here, so every request for this https:// backend fails with an error 500 (AH01961). Add "SSLProxyEngine on".',
    );
    expect(found[1]!.message).toContain("for this wss:// backend");
    const fixed = conf(
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "    SSLProxyEngine on",
      '    ProxyPass "/api/" "https://api.example.com/"',
      '    ProxyPass "/ws/" "wss://api.example.com/ws/"',
      "</VirtualHost>",
    );
    expect(found[0]!.fixes).toHaveLength(1);
    expect(applyFix(text, found[0]!.fixes![0]!)).toBe(fixed);
    expect(applyFix(text, found[1]!.fixes![0]!)).toBe(fixed);
    expect(run(id, fixed)).toEqual([]);
    // httpd -t accepts the file as it is, and with the line a path that
    // answered 500 starts to reach the backend. A person chooses that.
    expect(found[0]!.fixes![0]!.applicability).toBe("manual");
  });

  it("offers the switch as a manual fix in every case", () => {
    const text = conf(
      "<VirtualHost *:80>",
      '    ProxyPass "/" "https://one.example.com/"',
      "</VirtualHost>",
    );
    const applicability = (options: LintOptions): (string | undefined)[] =>
      run(id, text, options).map((d) => d.fixes?.[0]?.applicability);
    // The line turns a path that fails into one that passes requests on.
    expect(applicability({})).toEqual(["manual"]);
    // Another file may switch it on already.
    expect(applicability({ wholeConfig: false })).toEqual(["manual"]);
    // No module list: without mod_ssl the new line would stop the server.
    expect(applicability({ assumeModulesLoaded: false })).toEqual(["manual"]);
  });

  it("puts the switch above the section that holds the backend", () => {
    const text = conf(
      "<VirtualHost *:80>",
      '\t<Proxy "balancer://pool">',
      '\t\tBalancerMember "https://one.example.com"',
      "\t</Proxy>",
      "</VirtualHost>",
    ).replaceAll("\n", "\r\n");
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(textAt(text, found[0]!.range)).toBe('"https://one.example.com"');
    expect(applyFix(text, found[0]!.fixes![0]!)).toBe(
      conf(
        "<VirtualHost *:80>",
        "\tSSLProxyEngine on",
        '\t<Proxy "balancer://pool">',
        '\t\tBalancerMember "https://one.example.com"',
        "\t</Proxy>",
        "</VirtualHost>",
      ).replaceAll("\n", "\r\n"),
    );
  });

  it("does not put the switch under a condition that the backend is not under", () => {
    const text = conf(
      "<IfDefine BLUE>",
      '    ProxyPass "/a/" "https://blue.example.com/"',
      "</IfDefine>",
      'ProxyPass "/b/" "https://green.example.com/"',
      "<IfDefine BLUE>",
      '    ProxyPass "/c/" "https://blue.example.com/c/"',
      "</IfDefine>",
    );
    const found = run(id, text);
    expect(lines(found)).toEqual([2, 4, 6]);
    // Inside <IfDefine BLUE> the new line would do nothing for line 4 when BLUE is not defined.
    const above4 = conf(
      "<IfDefine BLUE>",
      '    ProxyPass "/a/" "https://blue.example.com/"',
      "</IfDefine>",
      "SSLProxyEngine on",
      'ProxyPass "/b/" "https://green.example.com/"',
      "<IfDefine BLUE>",
      '    ProxyPass "/c/" "https://blue.example.com/c/"',
      "</IfDefine>",
    );
    expect(applyFix(text, found[1]!.fixes![0]!)).toBe(above4);
    expect(run(id, above4)).toEqual([]);
    // For a backend under the condition, the first place that is always read with it will do.
    const above2 = conf(
      "<IfDefine BLUE>",
      "    SSLProxyEngine on",
      '    ProxyPass "/a/" "https://blue.example.com/"',
      "</IfDefine>",
      'ProxyPass "/b/" "https://green.example.com/"',
      "<IfDefine BLUE>",
      '    ProxyPass "/c/" "https://blue.example.com/c/"',
      "</IfDefine>",
    );
    expect(applyFix(text, found[0]!.fixes![0]!)).toBe(above2);
    expect(applyFix(text, found[2]!.fixes![0]!)).toBe(above4);
  });

  it("keeps the switch of a backend under a condition inside that condition", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "    <IfModule mod_rewrite.c>",
      "        RewriteEngine On",
      '        RewriteRule "^/svc/(.*)$" "https://svc.example.com/$1" [P]',
      "    </IfModule>",
      "    <IfModule mod_proxy.c>",
      '        ProxyPass "/b/" "https://green.example.com/"',
      "    </IfModule>",
      "</VirtualHost>",
    );
    const found = run(id, text);
    expect(lines(found)).toEqual([5, 8]);
    expect(found.map((d) => inserted(d.fixes![0]!))).toEqual([5, 8]);
    expect(found[1]!.fixes![0]!.edits[0]!.newText).toBe(
      "        SSLProxyEngine on\n",
    );
  });

  it("finds the backend in every directive that can proxy", () => {
    const text = conf(
      '<Location "/a/">',
      '    ProxyPass "https://a.example.com/"',
      "</Location>",
      'ProxyPassMatch "^/b/(.*)$" "https://b.example.com/$1"',
      "RewriteEngine On",
      'RewriteRule "^/c/(.*)$" "https://c.example.com/$1" [proxy,L]',
      '<Location "/d/">',
      '    SetHandler "proxy:https://d.example.com/"',
      "</Location>",
      'ProxyPass "/e/" "unix:/run/e.sock|https://localhost/"',
      'BalancerMember "balancer://pool" "https://f.example.com"',
    );
    expect(lines(run(id, text))).toEqual([2, 4, 6, 8, 10, 11]);
  });

  it("ignores https where nothing is proxied", () => {
    const text = conf(
      'ProxyPass "/api/" "http://backend.example.com/"',
      'ProxyPassReverse "/api/" "https://backend.example.com/"',
      'Redirect "/old" "https://www.example.com/new"',
      "RewriteEngine On",
      'RewriteRule "^/x$" "https://www.example.com/x" [R=302,L]',
      'ProxyPass "/static/" "!"',
      'Header set Link "<https://www.example.com/>; rel=canonical"',
      'SetHandler "proxy:fcgi://localhost:9000"',
    );
    expect(run(id, text)).toEqual([]);
  });

  it("takes the main server's switch into a virtual host", () => {
    const block = [
      "<VirtualHost *:80>",
      '    ProxyPass "/" "https://one.example.com/"',
      "</VirtualHost>",
    ];
    expect(run(id, conf("SSLProxyEngine on", ...block))).toEqual([]);
    expect(run(id, conf("SSLProxyEngine off", ...block))).toHaveLength(1);
  });

  it("says which line switches it off, and offers no fix then", () => {
    const text = conf(
      "SSLProxyEngine on",
      "<VirtualHost *:80>",
      "    SSLProxyEngine off",
      '    ProxyPass "/" "https://one.example.com/"',
      "</VirtualHost>",
    );
    const found = run(id, text, { wholeConfig: false });
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("error");
    expect(found[0]!.message).toBe(
      "Line 3 switches SSLProxyEngine off, so every request for this https:// backend fails with an error 500 (AH01961). Set it to on.",
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("accepts the switch inside a <Proxy> section", () => {
    const text = conf(
      '<Proxy "https://one.example.com/*">',
      "    SSLProxyEngine on",
      "</Proxy>",
      "<VirtualHost *:80>",
      '    ProxyPass "/" "https://one.example.com/"',
      "</VirtualHost>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("leaves main-server backends alone when a virtual host has the switch", () => {
    const text = conf(
      '<Proxy "balancer://pool">',
      '    BalancerMember "https://one.example.com"',
      "</Proxy>",
      "<VirtualHost *:80>",
      "    SSLProxyEngine on",
      '    ProxyPass "/" "balancer://pool/"',
      "</VirtualHost>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("is a warning with other words when the main server is not in view", () => {
    const text = conf(
      "<VirtualHost *:80>",
      '    ProxyPass "/" "https://one.example.com/"',
      "</VirtualHost>",
    );
    const found = run(id, text, { wholeConfig: false });
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      'This file does not set "SSLProxyEngine on" for this https:// backend, and without it every request fails with an error 500 (AH01961). Add the line unless another file has it.',
    );
    expect(found[0]!.fixes).toHaveLength(1);
    // The same for a whole configuration that pulls in another file at the top level.
    const including = conf('Include "conf/extra/proxy.conf"', text);
    expect(run(id, including)[0]!.severity).toBe("warning");
  });

  const severities = (...above: string[]): string[] =>
    lint(conf(...above, 'ProxyPass "/" "https://one.example.com/"'), {
      assumeModulesLoaded: true,
    })
      .diagnostics.filter((diagnostic) => diagnostic.rule === id)
      .map((diagnostic) => diagnostic.severity);

  it("decides by itself whether a file is the whole configuration", () => {
    expect(severities('ServerRoot "/usr/local/apache2"', "Listen 80")).toEqual([
      "error",
    ]);
    expect(
      severities(
        "Listen 80",
        "LoadModule mpm_event_module modules/mod_mpm_event.so",
      ),
    ).toEqual(["error"]);
    // A ports file has a Listen line too, so that line alone says nothing.
    expect(severities("Listen 80")).toEqual(["warning"]);
  });

  it("stays silent when the virtual host pulls in lines from elsewhere", () => {
    for (const line of ['Include "conf/tls-backend.conf"', "Use TlsBackend"]) {
      const text = conf(
        "<VirtualHost *:80>",
        `    ${line}`,
        '    ProxyPass "/" "https://one.example.com/"',
        "</VirtualHost>",
      );
      expect(run(id, text)).toEqual([]);
    }
  });

  it("fills in Define values and skips targets it cannot know", () => {
    const known = conf(
      'Define BACKEND "https://one.example.com"',
      'ProxyPass "/api/" "${BACKEND}/api/"',
    );
    expect(lines(run(id, known))).toEqual([2]);
    expect(run(id, conf('ProxyPass "/api/" "${BACKEND}/api/"'))).toEqual([]);
  });

  it("stays silent on template values and inside templated hosts", () => {
    const value = conf('ProxyPass "/api/" "{{backend}}"');
    expect(run(id, value, { templates: true })).toEqual([]);
    const inHost = conf(
      "<VirtualHost *:80>",
      "    {{#if tlsBackend}}",
      "    SSLProxyEngine on",
      "    {{/if}}",
      "    {{> proxy-options}}",
      '    ProxyPass "/" "https://one.example.com/"',
      "</VirtualHost>",
    );
    expect(run(id, inHost)).toEqual([]);
    const top = conf(
      "{{#each extraLines}}",
      "{{this}}",
      "{{/each}}",
      'ProxyPass "/" "https://one.example.com/"',
    );
    expect(run(id, top)).toEqual([]);
  });

  it("stays silent in a .htaccess file", () => {
    const text = conf(
      "RewriteEngine On",
      'RewriteRule "^svc/(.*)$" "https://svc.example.com/$1" [P]',
    );
    expect(run(id, text, { fileKind: "htaccess" })).toEqual([]);
  });

  it("stays silent when another TLS module has its own switch", () => {
    const text = conf(
      "TLSProxyEngine on",
      'ProxyPass "/" "https://one.example.com/"',
    );
    expect(run(id, text)).toEqual([]);
  });

  it("offers no fix when mod_ssl is not loaded, and says to load it", () => {
    const text = conf(...NO_SSL, 'ProxyPass "/" "https://one.example.com/"');
    const found = run(id, text, { assumeModulesLoaded: false });
    expect(found).toHaveLength(1);
    expect(found[0]!.fixes).toBeUndefined();
    // The server does not know SSLProxyEngine without the module, so the line alone would stop it.
    expect(found[0]!.message).toBe(
      'Nothing switches SSLProxyEngine on here, so every request for this https:// backend fails with an error 500 (AH01961). Load mod_ssl and add "SSLProxyEngine on".',
    );
    const loaded = run(id, conf(SSL, text), { assumeModulesLoaded: false });
    expect(loaded[0]!.message).toMatch(
      /\(AH01961\)\. Add "SSLProxyEngine on"\.$/,
    );
    expect(loaded[0]!.fixes).toHaveLength(1);
  });

  // The LoadModule lines of a part say nothing about a module they do not
  // name: another file may load mod_ssl. So the line is offered there, as
  // a choice, and never applied without asking.
  it("offers the switch as a choice in a part of the configuration, whatever its module lines name", () => {
    const text = conf(...NO_SSL, 'ProxyPass "/" "https://one.example.com/"');
    const part = { assumeModulesLoaded: false, wholeConfig: false };
    for (const written of [text, conf(SSL, text)]) {
      const found = run(id, written, part);
      expect(found).toHaveLength(1);
      expect(found[0]!.severity).toBe("warning");
      expect(found[0]!.message).toContain("unless another file has it");
      expect(found[0]!.fixes!.map((fix) => fix.applicability)).toEqual([
        "manual",
      ]);
    }
  });

  it("can be switched off", () => {
    const text = conf('ProxyPass "/" "https://one.example.com/"');
    expect(run(id, text)).toHaveLength(1);
    expect(run(id, text, { rules: { [id]: "off" } })).toEqual([]);
  });
});

describe("ssl-engine-without-certificate", () => {
  const id = "ssl-engine-without-certificate";

  it("reports the SSLEngine line of a host without a certificate", () => {
    const text = conf(...host("*:8443", "    SSLEngine on"));
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("error");
    expect(found[0]!.range.start.line).toBe(2);
    expect(textAt(text, found[0]!.range)).toBe("SSLEngine");
    expect(found[0]!.message).toBe(
      "SSLEngine is on, but no SSLCertificateFile applies to this virtual host, so the server refuses to start (AH02572). Add SSLCertificateFile and SSLCertificateKeyFile.",
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("reports SSLEngine on for the main server without a certificate", () => {
    // httpd 2.4.67: "httpd -t" passes and the start fails with AH02572, also
    // when every virtual host has its own certificate or has TLS off.
    const withOwn = conf(
      "SSLEngine on",
      ...host(
        "*:8443",
        '    SSLCertificateFile "/etc/ssl/site.crt"',
        '    SSLCertificateKeyFile "/etc/ssl/site.key"',
      ),
    );
    const found = run(id, withOwn);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("error");
    expect(found[0]!.range.start.line).toBe(0);
    expect(textAt(withOwn, found[0]!.range)).toBe("SSLEngine");
    expect(found[0]!.message).toBe(
      "SSLEngine is on for the main server, which has no SSLCertificateFile, so the server refuses to start (AH02572). Move this line into the virtual hosts that use TLS, or add a certificate at server level.",
    );
    const off = conf("SSLEngine on", ...host("*:8080", "    SSLEngine off"));
    expect(lines(run(id, off))).toEqual([1]);
    expect(lines(run(id, "SSLEngine on\n"))).toEqual([1]);
  });

  it("leaves the main server alone when it has a certificate or TLS is not on", () => {
    for (const text of [
      conf("SSLEngine on", 'SSLCertificateFile "/etc/ssl/site.crt"'),
      conf(
        "SSLEngine on",
        "<IfDefine LIVE>",
        '    SSLCertificateFile "/etc/ssl/site.crt"',
        "</IfDefine>",
      ),
      conf("SSLEngine on", 'SSLOpenSSLConfCmd Certificate "/etc/ssl/site.crt"'),
      conf("SSLEngine on", "MDomain example.com"),
      conf("SSLEngine off"),
      conf("SSLEngine optional"),
      conf("SSLEngine ${TLS}"),
      // Alternatives under conditions: which one is read is not known.
      conf("<IfDefine TLS>", "    SSLEngine on", "</IfDefine>"),
    ]) {
      expect(run(id, text)).toEqual([]);
    }
  });

  it("does not judge the main server when part of it is out of view", () => {
    const line = "SSLEngine on";
    // A file with TLS settings is often pulled into a virtual host.
    expect(run(id, conf(line), { wholeConfig: false })).toEqual([]);
    expect(run(id, conf(line, 'Include "conf/extra/tls.conf"'))).toEqual([]);
    expect(run(id, conf(line, "Use TlsCertificate"))).toEqual([]);
    expect(run(id, conf(line, "{{> certificate}}"))).toEqual([]);
    expect(run(id, conf(line), { fileKind: "htaccess" })).toEqual([]);
  });

  it("is a warning with other words in a fragment", () => {
    const found = run(id, conf(...host("*:8443", "    SSLEngine on")), {
      wholeConfig: false,
    });
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      "SSLEngine is on, but this file gives the virtual host no SSLCertificateFile, and without one the server refuses to start (AH02572). Add it here unless the main server has one.",
    );
  });

  it("is a warning when a template tag may add main-server lines", () => {
    const text = conf(
      "{{> shared-tls}}",
      ...host("*:8443", "    SSLEngine on"),
    );
    expect(run(id, text).map((d) => d.severity)).toEqual(["warning"]);
  });

  it("accepts a certificate in the host, under a condition, or in the main server", () => {
    const own = host(
      "*:8443",
      "    SSLEngine on",
      "    <IfDefine LIVE>",
      '        SSLCertificateFile "/etc/ssl/site.crt"',
      "    </IfDefine>",
    );
    expect(run(id, conf(...own))).toEqual([]);
    const inherited = conf(
      'SSLCertificateFile "/etc/ssl/site.crt"',
      ...host("*:8443", "    SSLEngine on"),
    );
    expect(run(id, inherited)).toEqual([]);
  });

  it("does not take the certificate of another virtual host", () => {
    const text = conf(
      ...host(
        "*:8443",
        "    SSLEngine on",
        '    SSLCertificateFile "/etc/ssl/a.crt"',
      ),
      ...host("*:8443", "    SSLEngine on"),
    );
    expect(lines(run(id, text))).toEqual([8]);
  });

  it("only reports a switch that is certainly on", () => {
    for (const value of ["off", "optional", "${TLS}", "{{tls}}"]) {
      expect(
        run(id, conf(...host("*:8443", `    SSLEngine ${value}`)), {
          templates: true,
        }),
      ).toEqual([]);
    }
    expect(run(id, conf(...host("*:8443", "    SSLEngine ON")))).toHaveLength(
      1,
    );
  });

  it("stays silent when mod_md manages certificates", () => {
    const withLine = conf(
      "MDomain a.example.com",
      ...host("*:8443", "    SSLEngine on"),
    );
    expect(run(id, withLine)).toEqual([]);
    const withSection = conf(
      "<MDomainSet a.example.com>",
      "    MDRenewMode always",
      "</MDomainSet>",
      ...host("*:8443", "    SSLEngine on"),
    );
    expect(run(id, withSection)).toEqual([]);
    const loaded = conf(
      SSL,
      "LoadModule md_module modules/mod_md.so",
      ...host("*:8443", "    SSLEngine on"),
    );
    expect(run(id, loaded, { assumeModulesLoaded: false })).toEqual([]);
  });

  it("stays silent when the host pulls in lines or has template tags", () => {
    for (const line of [
      'Include "/etc/letsencrypt/options-ssl-apache.conf"',
      "Use Certificate a.example.com",
      "{{> certificate}}",
    ]) {
      expect(
        run(id, conf(...host("*:8443", "    SSLEngine on", `    ${line}`))),
      ).toEqual([]);
    }
  });

  it("stays silent when mod_ssl is not loaded", () => {
    const text = conf(...NO_SSL, ...host("*:8443", "    SSLEngine on"));
    expect(run(id, text, { assumeModulesLoaded: false })).toEqual([]);
    expect(
      run(id, conf(SSL, ...host("*:8443", "    SSLEngine on")), {
        assumeModulesLoaded: false,
      }),
    ).toHaveLength(1);
  });

  it("can be switched off", () => {
    const text = conf(...host("*:8443", "    SSLEngine on"));
    expect(run(id, text, { rules: { [id]: "off" } })).toEqual([]);
  });
});

describe("ssl-without-engine", () => {
  const id = "ssl-without-engine";
  const CERT = '    SSLCertificateFile "/etc/ssl/site.crt"';
  const KEY = '    SSLCertificateKeyFile "/etc/ssl/site.key"';

  it("reports a host with a certificate and adds the switch above it", () => {
    const text = conf("Listen 8443", ...host("*:8443", CERT, KEY));
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.range.start.line).toBe(1);
    expect(textAt(text, found[0]!.range)).toBe("VirtualHost");
    expect(found[0]!.message).toBe(
      'This virtual host has a certificate, but nothing switches TLS on, so it serves plain HTTP. Add "SSLEngine on".',
    );
    const fixed = conf(
      "Listen 8443",
      ...host("*:8443", "    SSLEngine on", CERT, KEY),
    );
    expect(found[0]!.fixes).toHaveLength(1);
    expect(applyFix(text, found[0]!.fixes![0]!)).toBe(fixed);
    expect(run(id, fixed)).toEqual([]);
    // Whether the host is meant for TLS is for the user to say.
    expect(found[0]!.fixes![0]!.applicability).toBe("manual");
  });

  it("does not speak of a port that no Listen line opens", () => {
    const two = (listen: string): string =>
      conf("Listen 80", listen, ...host("*:443 *:8443"));
    // Port 443 is closed, so nothing is served there, plain or not.
    expect(run(id, two("Listen 8443"))).toEqual([]);
    expect(run(id, two("Listen 443"))[0]!.message).toContain(
      "This virtual host uses port 443",
    );
    // The certificate is for the port that is open.
    const text = conf("Listen 8443", ...host("*:443 *:8443", CERT, KEY));
    expect(run(id, text)[0]!.message).toContain(
      "nothing switches TLS on, so it serves plain HTTP",
    );
  });

  it("puts the switch above a certificate that stands under no condition", () => {
    const text = conf(
      "Listen 8443",
      ...host(
        "*:8443",
        "    <IfDefine ECDSA>",
        '        SSLCertificateFile "/etc/ssl/site-ecdsa.crt"',
        "    </IfDefine>",
        CERT,
        KEY,
      ),
    );
    const found = run(id, text);
    expect(found).toHaveLength(1);
    // Inside <IfDefine ECDSA> the new line would leave TLS off when ECDSA is not defined.
    const fixed = conf(
      "Listen 8443",
      ...host(
        "*:8443",
        "    <IfDefine ECDSA>",
        '        SSLCertificateFile "/etc/ssl/site-ecdsa.crt"',
        "    </IfDefine>",
        "    SSLEngine on",
        CERT,
        KEY,
      ),
    );
    expect(applyFix(text, found[0]!.fixes![0]!)).toBe(fixed);
    expect(run(id, fixed)).toEqual([]);
  });

  it("does not count a condition around the whole host against a certificate", () => {
    const text = conf(
      "<IfModule mod_ssl.c>",
      ...host(
        "*:8443",
        "    <IfDefine ECDSA>",
        `    ${CERT}`,
        "    </IfDefine>",
        CERT,
      ),
      "</IfModule>",
    );
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(applyFix(text, found[0]!.fixes![0]!)).toBe(
      conf(
        "<IfModule mod_ssl.c>",
        ...host(
          "*:8443",
          "    <IfDefine ECDSA>",
          `    ${CERT}`,
          "    </IfDefine>",
          "    SSLEngine on",
          CERT,
        ),
        "</IfModule>",
      ),
    );
  });

  it("puts the switch beside certificates that all stand under one condition", () => {
    const text = conf(
      "<IfModule mod_ssl.c>",
      ...host("*:8443", "    <IfDefine TLS>", `    ${CERT}`, "    </IfDefine>"),
      "</IfModule>",
    );
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(applyFix(text, found[0]!.fixes![0]!)).toBe(
      conf(
        "<IfModule mod_ssl.c>",
        ...host(
          "*:8443",
          "    <IfDefine TLS>",
          "        SSLEngine on",
          `    ${CERT}`,
          "    </IfDefine>",
        ),
        "</IfModule>",
      ),
    );
  });

  it("offers no fix when the certificates stand under different conditions", () => {
    const text = conf(
      ...host(
        "*:8443",
        "    <IfDefine RSA>",
        `    ${CERT}`,
        "    </IfDefine>",
        "    <IfDefine ECDSA>",
        `    ${CERT}`,
        "    </IfDefine>",
      ),
    );
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("reports a host on port 443 without any TLS line, with no fix", () => {
    const found = run(id, conf("Listen 443", ...host("*:443")));
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      'This virtual host uses port 443 but has no "SSLEngine on" and no certificate, so it serves plain HTTP there. Add SSLEngine, SSLCertificateFile and SSLCertificateKeyFile, or use another port.',
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("leaves a plain host alone, also beside a main-server certificate", () => {
    const text = conf(
      'SSLCertificateFile "/etc/ssl/site.crt"',
      ...host("*:80"),
    );
    expect(run(id, text)).toEqual([]);
  });

  it("gives a note when a wildcard Listen with https may switch TLS on", () => {
    for (const listen of [
      "Listen 443",
      "Listen 8443 https",
      "Listen [::]:443",
    ]) {
      const port = listen.includes("8443") ? 8443 : 443;
      const text = conf(listen, ...host(`_default_:${port}`, CERT, KEY));
      const found = run(id, text);
      expect(found).toHaveLength(1);
      expect(found[0]!.severity).toBe("information");
      expect(found[0]!.message).toBe(
        'This virtual host has no SSLEngine line and relies on the https protocol of a Listen line to switch TLS on, which does not work on every system. Add "SSLEngine on" to make it certain.',
      );
      expect(found[0]!.fixes).toHaveLength(1);
    }
  });

  it("accepts a Listen with https on the very same address", () => {
    for (const address of ["192.0.2.10", "0.0.0.0", "[2001:DB8::1]"]) {
      const text = conf(
        `Listen ${address.toLowerCase()}:8443 https`,
        ...host(`${address}:8443`, CERT, KEY),
      );
      expect(run(id, text)).toEqual([]);
    }
    // Port 443 is https without the word.
    expect(
      run(id, conf("Listen 192.0.2.10:443", ...host("192.0.2.10:443", CERT))),
    ).toEqual([]);
  });

  it("warns when the https Listen is for another address form", () => {
    const text = conf(
      "Listen 192.0.2.10:8443 https",
      ...host("*:8443", CERT, KEY),
    );
    expect(run(id, text).map((d) => d.severity)).toEqual(["warning"]);
    const other = conf("Listen 8443 https", ...host("192.0.2.10:8443", CERT));
    expect(run(id, other).map((d) => d.severity)).toEqual(["warning"]);
  });

  it("gives a note when a host name is involved, since DNS decides", () => {
    const text = conf(
      "Listen 192.0.2.10:8443 https",
      ...host("www.example.com:8443", CERT),
    );
    expect(run(id, text).map((d) => d.severity)).toEqual(["information"]);
  });

  it("does not say that a Listen line is relied on when it cannot be read", () => {
    for (const listen of [
      "Listen ${TLS_PORT}",
      "Listen 8443 ${PROTOCOL}",
      "Listen 192.0.2.10:8443 ${PROTOCOL}",
    ]) {
      const found = run(id, conf(listen, ...host("*:8443", CERT, KEY)));
      expect(found).toHaveLength(1);
      expect(found[0]!.severity).toBe("information");
      expect(found[0]!.message).toBe(
        'This virtual host has a certificate but no SSLEngine line, so it serves plain HTTP unless a Listen line or the main server switches TLS on. Add "SSLEngine on" to make it certain.',
      );
      expect(found[0]!.fixes).toHaveLength(1);
    }
  });

  it("does not count on a Listen with https when no certificate is there", () => {
    const text = conf("Listen 192.0.2.10:443", ...host("192.0.2.10:443"));
    expect(run(id, text).map((d) => d.severity)).toEqual(["warning"]);
  });

  it("accepts port 443 when a Listen line says it is plain http", () => {
    expect(run(id, conf("Listen 443 http", ...host("*:443")))).toEqual([]);
  });

  it("follows Protocol from the host or the main server", () => {
    const inherited = conf("Protocol https", ...host("*:8443", CERT));
    expect(run(id, inherited)).toEqual([]);
    const overridden = conf(
      "Protocol https",
      ...host("*:8443", "    Protocol http", CERT),
    );
    expect(run(id, overridden)).toHaveLength(1);
    // Without a certificate the protocol switches nothing on.
    expect(run(id, conf(...host("*:443", "    Protocol https")))).toHaveLength(
      1,
    );
  });

  it("follows SSLEngine of the main server", () => {
    const text = host("*:8443", CERT);
    expect(run(id, conf("SSLEngine on", ...text))).toEqual([]);
    expect(run(id, conf("SSLEngine ${TLS}", ...text))).toEqual([]);
    expect(run(id, conf("SSLEngine off", ...text))).toHaveLength(1);
  });

  it("accepts any SSLEngine line in the host", () => {
    for (const value of ["on", "off", "optional", "${TLS}"]) {
      const text = conf(...host("*:443", `    SSLEngine ${value}`, CERT));
      expect(run(id, text)).toEqual([]);
    }
  });

  // "Serves plain HTTP there" and "never receives a request" cannot both be
  // true of one host. When no Listen line opens its port, the port rule
  // has the finding and this rule says nothing.
  it("leaves a host to vhost-port-not-listened when no Listen line opens its port", () => {
    const all = (text: string): string[] =>
      lint(text, { wholeConfig: true, assumeModulesLoaded: true })
        .diagnostics.filter(
          (d) => d.rule === id || d.rule === "vhost-port-not-listened",
        )
        .map((d) => d.rule);
    const bare = conf("Listen 80", ...host("*:443"));
    expect(all(bare)).toEqual(["vhost-port-not-listened"]);
    const withCertificate = conf("Listen 80", ...host("*:8443", CERT, KEY));
    expect(all(withCertificate)).toEqual(["vhost-port-not-listened"]);
    const mainCertificate = conf(
      'SSLCertificateFile "/etc/ssl/site.crt"',
      "Listen 8080",
      ...host("*:443"),
    );
    expect(all(mainCertificate)).toEqual(["vhost-port-not-listened"]);
    // With the port open, or with the Listen lines out of view, it reports as before.
    expect(all(conf("Listen 80", "Listen 443 http", ...host("*:443")))).toEqual(
      [],
    );
    expect(all(conf("Listen 80", ...host("*:80", CERT, KEY)))).toEqual([id]);
    expect(all(conf(...host("*:443")))).toEqual([id]);
    expect(
      all(
        conf("Listen 80", "Include conf/ports.conf", ...host("*:8443", CERT)),
      ),
    ).toEqual([id]);
  });

  it("reports a main-server certificate on a port 443 host without a fix", () => {
    const text = conf(
      'SSLCertificateFile "/etc/ssl/site.crt"',
      "Listen 443 http",
      ...host("*:443"),
    );
    const found = run(id, text);
    expect(found.map((d) => d.severity)).toEqual(["warning"]);
    expect(found[0]!.message).toContain("has a certificate, but nothing");
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("is a note with other words in a fragment", () => {
    const withCertificate = run(id, conf(...host("*:443", CERT, KEY)), {
      wholeConfig: false,
    });
    expect(withCertificate).toHaveLength(1);
    expect(withCertificate[0]!.severity).toBe("information");
    expect(withCertificate[0]!.message).toBe(
      'This virtual host has a certificate but no SSLEngine line, so it serves plain HTTP unless a Listen line or the main server switches TLS on. Add "SSLEngine on" to make it certain.',
    );
    expect(withCertificate[0]!.fixes).toHaveLength(1);
    const bare = run(id, conf(...host("*:443")), { wholeConfig: false });
    expect(bare).toHaveLength(1);
    expect(bare[0]!.severity).toBe("information");
    expect(bare[0]!.message).toBe(
      'This virtual host uses port 443 but has no SSLEngine line and no certificate, so it serves plain HTTP there unless the main server sets both. Add "SSLEngine on" and a certificate here.',
    );
  });

  it("stays silent when the host pulls in lines or has template tags", () => {
    for (const line of [
      'Include "/etc/letsencrypt/options-ssl-apache.conf"',
      "Use Tls a.example.com",
      "{{#if tls}}",
    ]) {
      const text = conf(...host("*:443", `    ${line}`, CERT));
      expect(run(id, text)).toEqual([]);
    }
    expect(
      run(id, conf(...host("*:{{port}}", CERT)), { templates: true }),
    ).toEqual([]);
  });

  it("stays silent when mod_ssl is not loaded or another TLS module is used", () => {
    const text = conf(...NO_SSL, ...host("*:443"));
    expect(run(id, text, { assumeModulesLoaded: false })).toEqual([]);
    expect(run(id, conf("GnuTLSEnable on", ...host("*:443", CERT)))).toEqual(
      [],
    );
  });

  it("can be switched off", () => {
    const text = conf(...host("*:443", CERT));
    expect(run(id, text)).toHaveLength(1);
    expect(run(id, text, { rules: { [id]: "off" } })).toEqual([]);
  });
});

/** Lints with only the rules of this file and measures their time. */
const timed = (text: string) =>
  timedLint(
    text,
    tlsRules,
    { wholeConfig: true, assumeModulesLoaded: true },
    600,
  );

/** One address per number, so that many lines can each have their own. */
const address = (i: number): string =>
  `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`;

describe("the TLS rules on a large file", () => {
  it("do not read every SSLProxyEngine line once per virtual host", () => {
    const parts: string[] = [];
    const hosts = 8000;
    for (let i = 0; i < hosts; i++) {
      parts.push(
        ...host(
          "*:80",
          `    SSLProxyEngine ${i % 2 === 0 ? "off" : "on"}`,
          `    ProxyPass "/app${i}/" "https://backend${i}.example.com/"`,
        ),
      );
    }
    const { diagnostics, elapsed } = timed(conf(...parts));
    // Every second host switches it off.
    expect(diagnostics).toHaveLength(hosts / 2);
    expect(elapsed).toBeLessThan(1200);
  });

  it("do not compare every virtual host with every Listen line of its port", () => {
    const parts: string[] = [];
    const count = 20000;
    for (let i = 0; i < count; i++) {
      parts.push(`Listen ${address(i)}:443 https`);
    }
    // Every second host has a Listen line with https for its own address.
    for (let i = 0; i < count; i++) {
      parts.push(
        ...host(
          `${address(2 * i)}:443`,
          `    SSLCertificateFile "/etc/ssl/s${i}.crt"`,
        ),
      );
    }
    const { diagnostics, elapsed } = timed(conf(...parts));
    expect(diagnostics).toHaveLength(count / 2);
    expect(elapsed).toBeLessThan(1200);
  });

  it("do not search the whole text once per fix", () => {
    const parts: string[] = [];
    const hosts = 40000;
    for (let i = 0; i < hosts; i++) {
      parts.push(
        `<VirtualHost *:${8000 + (i % 50000)}>`,
        `    SSLCertificateFile "/etc/ssl/s${i}.crt"`,
        "</VirtualHost>",
      );
    }
    // Too many lines to pass as arguments.
    const { diagnostics, elapsed } = timed(`${parts.join("\n")}\n`);
    expect(diagnostics).toHaveLength(hosts);
    expect(diagnostics.every((d) => d.fixes?.length === 1)).toBe(true);
    expect(elapsed).toBeLessThan(1200);
  });
});
