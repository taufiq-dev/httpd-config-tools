/**
 * What the fixture files cannot show for the rules of `modules.ts`: the
 * exact place of a finding, its words, what the one fix does to the text,
 * when the `LoadModule` lines of a file can be trusted, and when a rule
 * must keep quiet.
 */
import { describe, expect, it } from "vitest";
import { conf } from "../analysis/test-support.ts";
import type { Position } from "../ast.ts";
import type { Diagnostic } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";
import { rules } from "./modules.ts";

const REFUSED = "loadmodule-refused";
const MISSING = "module-not-loaded";
const NAME = "ifmodule-unknown-name";
const EARLY = "ifmodule-before-loadmodule";
const FILTER = "filter-module-not-loaded";
const HANDLER = "handler-module-not-loaded";
const PROXY = "proxy-scheme-module-not-loaded";

/** The findings of one rule on a text whose LoadModule lines are the whole module list. */
function run(
  id: string,
  text: string,
  options: LintOptions = {},
): Diagnostic[] {
  const result = lint(text, { wholeConfig: true, ...options });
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
  return {
    line: before.split("\n").length - 1,
    character: offset - (before.lastIndexOf("\n") + 1),
    offset,
  };
}

/** The text after the first fix of a finding, with the place of each edit checked. */
function applyFix(text: string, diagnostic: Diagnostic): string {
  const fix = diagnostic.fixes?.[0];
  if (!fix) throw new Error("the finding has no fix");
  let result = text;
  const edits = fix.edits.toSorted(
    (a, b) => b.range.start.offset - a.range.start.offset,
  );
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

const MPM = "LoadModule mpm_event_module modules/mod_mpm_event.so";
const load = (...names: string[]): string[] =>
  names.map((name) => `LoadModule ${name}_module modules/mod_${name}.so`);

/** Lines inside a block, in a file that loads an MPM and nothing else. */
const guarded = (open: string, close: string, ...lines: string[]): string =>
  conf(MPM, open, ...lines, close);

/** A PHP handler that passes requests to a FastCGI socket, after the given LoadModule lines. */
const php = (...modules: string[]): string =>
  conf(
    ...load(...modules),
    '<FilesMatch "\\.php$">',
    '    SetHandler "proxy:unix:/run/php-fpm.sock|fcgi://localhost"',
    "</FilesMatch>",
  );

describe("the rules of this group", () => {
  it("are the seven rules about modules", () => {
    expect(rules.map((rule) => rule.meta.id)).toEqual([
      REFUSED,
      MISSING,
      NAME,
      EARLY,
      FILTER,
      HANDLER,
      PROXY,
    ]);
  });

  it("each point at a page of the Apache manual", () => {
    for (const rule of rules) {
      expect(rule.meta.url).toMatch(
        /^https:\/\/httpd\.apache\.org\/docs\/2\.4\//,
      );
    }
  });
});

/** A module list with one more line, and a filter and a proxy scheme that no module of the server has. */
const withModuleLine = (line: string): string =>
  conf(
    MPM,
    ...load("proxy"),
    line,
    "SetOutputFilter FOO",
    'ProxyPass "/a" "foo://backend.example/a"',
  );

/** The ids of the three rules about a missing module of a filter, handler or scheme, on that text. */
const missingModuleIds = (line: string): string[] =>
  lint(withModuleLine(line), { wholeConfig: true })
    .diagnostics.map(({ rule }) => rule)
    .filter((rule) => rule.endsWith("-module-not-loaded"));

describe("when the LoadModule lines of a file count as the whole list", () => {
  const body = ["Header set X-Frame-Options DENY"];
  const main = conf(
    'ServerRoot "/usr/local/apache2"',
    "Listen 80",
    MPM,
    ...body,
  );
  const auto: LintOptions = { wholeConfig: undefined };

  it("they do in a main configuration that includes nothing", () => {
    expect(only(MISSING, main, auto).severity).toBe("error");
  });

  it("they do not in a file without a ServerRoot line", () => {
    // A file that loads its own module and then uses others, as packaged modules ship.
    const piece = conf("Listen 443", ...load("ssl"), ...body);
    expect(run(MISSING, piece, auto)).toEqual([]);
    expect(run(MISSING, piece)).toHaveLength(1);
  });

  it("they count one step less in a main configuration with Include lines", () => {
    const text = main + "IncludeOptional conf.d/*.conf\n";
    const found = only(MISSING, text, auto);
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      "Header needs mod_headers, which this file does not load. Unless an included file loads it, the server refuses to start.",
    );
  });

  it("they do not when the user says the file is a piece", () => {
    expect(run(MISSING, main, { wholeConfig: false })).toEqual([]);
  });

  it("they do not when the only lines load add-on modules, as on a server with its own modules compiled in", () => {
    const text = conf(
      'ServerRoot "/usr/local/apache2"',
      "LoadModule wsgi_module modules/mod_wsgi.so",
      ...body,
    );
    expect(run(MISSING, text, auto)).toEqual([]);
  });

  it("they do not when a LoadModule line takes the module's name from a variable", () => {
    const text = conf(
      'ServerRoot "/usr/local/apache2"',
      MPM,
      "LoadModule ${EXTRA}_module modules/mod_${EXTRA}.so",
      "Header set X-Frame-Options DENY",
      "SetOutputFilter DEFLATE",
      "SetHandler server-status",
      'ProxyPass "/app" "http://127.0.0.1:8080/"',
    );
    const result = lint(text, { wholeConfig: true });
    expect(result.failures).toEqual([]);
    const ours = new Set(rules.map((rule) => rule.meta.id));
    expect(result.diagnostics.filter(({ rule }) => ours.has(rule))).toEqual([]);
  });

  // The value of ${MODULES} may hold a space, and then the words after it
  // are read as another module and its file.
  it("a LoadModule line with a variable that is not set here makes the list unknown", () => {
    const line = "LoadModule mime_module ${MODULES}/mod_mime.so";
    const header = "Header set X-Frame-Options DENY";
    expect(run(MISSING, conf(MPM, line, header))).toEqual([]);
    expect(run(MISSING, conf(MPM, "LoadModule ${NAME} m.so", header))).toEqual(
      [],
    );
    const defined = conf("Define MODULES modules", MPM, line, header);
    expect(only(MISSING, defined).severity).toBe("error");
  });

  it("a LoadModule line that may load any module leaves unknown names alone", () => {
    expect(missingModuleIds("LoadModule ${NAME} modules/mod_x.so")).toEqual([]);
    expect(
      missingModuleIds("LoadModule mime_module modules/mod_mime.so"),
    ).toEqual(["filter-module-not-loaded", "proxy-scheme-module-not-loaded"]);
  });

  it("a LoadModule line with a template tag makes the list unknown", () => {
    const text = conf(
      MPM,
      "LoadModule {{ module }}_module modules/mod_{{ module }}.so",
      "Header set X-Frame-Options DENY",
    );
    expect(run(MISSING, text)).toEqual([]);
    const plain = conf(MPM, ...load("mime"), "Header set X-Frame-Options DENY");
    expect(run(MISSING, plain)).toHaveLength(1);
  });

  it("a file without any LoadModule line says nothing, whatever the options", () => {
    const text = conf('ServerRoot "/usr/local/apache2"', ...body);
    expect(run(MISSING, text)).toEqual([]);
    expect(run(MISSING, text, auto)).toEqual([]);
  });

  it("nothing is missing when the user says every module is loaded", () => {
    expect(run(MISSING, main, { assumeModulesLoaded: true })).toEqual([]);
  });

  it("the same holds for filters, handlers and proxy targets", () => {
    const lines = [
      "SetOutputFilter DEFLATE",
      "SetHandler server-status",
      ...load("proxy"),
      'ProxyPass "/api/" "http://127.0.0.1:8080/"',
    ];
    const piece = conf(...lines);
    const whole = conf('ServerRoot "/usr/local/apache2"', MPM, ...lines);
    for (const id of [FILTER, HANDLER, PROXY]) {
      expect(run(id, piece, auto)).toEqual([]);
      expect(run(id, piece, { wholeConfig: false })).toEqual([]);
      // Without its module a proxy target answers every request with 500; a
      // filter or handler only does nothing.
      const [alone, partly] =
        id === PROXY ? ["error", "warning"] : ["warning", "information"];
      expect(only(id, whole, auto).severity).toBe(alone);
      const partial = only(id, whole + "Include extra.conf\n", auto);
      expect(partial.severity).toBe(partly);
      expect(partial.message).toContain("Unless an included file loads it,");
    }
  });

  it("a .htaccess file says nothing about modules", () => {
    const text = conf(...load("mime"), "SetOutputFilter DEFLATE");
    expect(run(FILTER, text, { fileKind: "htaccess" })).toEqual([]);
  });
});

/** A Header line inside an <IfVersion> block, with mod_version loaded and mod_headers not. */
const headerInIfVersion = (test: string): string =>
  conf(
    MPM,
    ...load("version"),
    `<IfVersion ${test}>`,
    "    Header set A b",
    "</IfVersion>",
  );

describe("module-not-loaded", () => {
  it("names the module and the line that loads it", () => {
    const text = conf(MPM, "Header set X-Frame-Options DENY");
    const found = only(MISSING, text);
    expect(found.severity).toBe("error");
    expect(underlined(text, found)).toBe("Header");
    expect(found.message).toBe(
      "Header needs mod_headers, which this configuration does not load, so the server refuses to start. " +
        'Load it with "LoadModule headers_module modules/mod_headers.so".',
    );
    expect(found.fixes).toBeUndefined();
  });

  it("uses the name as written, and angle brackets for a section", () => {
    const text = conf(MPM, "HEADER set A b", '<Proxy "*">', "</Proxy>");
    const [first, second] = run(MISSING, text);
    expect(first!.message).toContain("HEADER needs mod_headers,");
    expect(underlined(text, second!)).toBe("Proxy");
    expect(second!.message).toContain("<Proxy> needs mod_proxy,");
  });

  it("names both modules when either would do", () => {
    const text = conf(MPM, 'ScriptLog "logs/cgi.log"');
    expect(only(MISSING, text).message).toBe(
      "ScriptLog needs mod_cgi or mod_cgid, and this configuration loads neither, so the server refuses to start.",
    );
  });

  it("knows that mod_auth_digest provides AuthName too", () => {
    const digest = conf(MPM, ...load("auth_digest"), 'AuthName "private"');
    expect(run(MISSING, digest)).toEqual([]);
    const neither = conf(MPM, 'AuthName "private"');
    expect(only(MISSING, neither).message).toContain(
      "AuthName needs mod_authn_core or mod_auth_digest, and this configuration loads neither,",
    );
  });

  // mod_auth_digest had AuthName up to 2.4.68; the catalog gives the release.
  it("takes mod_auth_digest for AuthName only on a server that may be old enough", () => {
    const digest = conf(MPM, ...load("auth_digest"), 'AuthName "private"');
    expect(run(MISSING, digest, { serverVersion: "2.4.68" })).toEqual([]);
    const found = only(MISSING, digest, { serverVersion: "2.4.69" });
    expect(found.message).toBe(
      "AuthName needs mod_authn_core, which this configuration does not load, so the server refuses to start. " +
        'Load it with "LoadModule authn_core_module modules/mod_authn_core.so".',
    );
  });

  it("says nothing for a server of another release line, whose modules the catalog does not describe", () => {
    const text = conf(MPM, "Header set A b");
    expect(run(MISSING, text, { serverVersion: "2.2.34" })).toEqual([]);
    expect(run(MISSING, text, { serverVersion: "2.4.10" })).toHaveLength(1);
  });

  it("does not mind a directive that stands before its LoadModule line", () => {
    const text = conf("Header set A b", MPM, ...load("headers"));
    expect(run(MISSING, text)).toEqual([]);
  });

  describe("directives of one MPM", () => {
    it("names the MPMs that have the directive and the one that is loaded", () => {
      const text = conf(...load("mpm_prefork"), "ThreadsPerChild 25");
      const found = only(MISSING, text);
      expect(underlined(text, found)).toBe("ThreadsPerChild");
      expect(found.message).toBe(
        "ThreadsPerChild exists only with the event or worker MPM, and this configuration loads mpm_prefork_module, so the server refuses to start. " +
          "Remove the line or put it in an <IfModule> section for the MPM it belongs to.",
      );
    });

    it("knows the prefork and event directives", () => {
      const text = conf(
        ...load("mpm_worker"),
        "MaxSpareServers 10",
        "AsyncRequestWorkerFactor 2",
        "MaxSpareThreads 75",
        "StartServers 2",
      );
      const found = run(MISSING, text);
      expect(found.map((d) => underlined(text, d))).toEqual([
        "MaxSpareServers",
        "AsyncRequestWorkerFactor",
      ]);
      expect(found[0]!.message).toContain("only with the prefork MPM,");
      expect(found[1]!.message).toContain("only with the event MPM,");
    });

    it("keeps quiet when no MPM line is in the file, since the MPM is then compiled in", () => {
      const text = conf(...load("headers"), "ThreadsPerChild 25");
      expect(run(MISSING, text)).toEqual([]);
    });

    it("keeps quiet when two MPM lines are in the file", () => {
      const text = conf(
        ...load("mpm_prefork", "mpm_worker"),
        "AsyncRequestWorkerFactor 2",
      );
      expect(run(MISSING, text)).toEqual([]);
    });
  });

  describe("modules that are often compiled in", () => {
    const text = conf(MPM, 'CustomLog "logs/access_log" combined');

    it("are information, with the way to say so", () => {
      const found = only(MISSING, text);
      expect(found.severity).toBe("information");
      expect(found.message).toBe(
        "CustomLog needs mod_log_config, which this configuration does not load, so the server refuses to start unless the module is compiled in. " +
          "If it is, name it in the staticModules setting.",
      );
    });

    it("are not reported once the setting names them", () => {
      expect(
        run(MISSING, text, { staticModules: ["mod_log_config.c"] }),
      ).toEqual([]);
    });
  });

  describe("Require providers", () => {
    it("underlines the provider and names its module", () => {
      const text = conf(
        MPM,
        ...load("authz_core"),
        '<Directory "/srv/www/private">',
        "    Require not ip 192.0.2.0/24",
        "    Require valid-user",
        "</Directory>",
      );
      const [ip, user] = run(MISSING, text);
      expect(underlined(text, ip!)).toBe("ip");
      expect(ip!.message).toBe(
        'Require ip needs mod_authz_host, which this configuration does not load, so the server refuses to start ("Unknown Authz provider"). ' +
          'Load it with "LoadModule authz_host_module modules/mod_authz_host.so".',
      );
      expect(underlined(text, user!)).toBe("valid-user");
      expect(user!.message).toContain("needs mod_authz_user,");
    });

    it.each([
      ["user alice", "authz_user"],
      ["host example.com", "authz_host"],
      ["local", "authz_host"],
      ["forward-dns example.com", "authz_host"],
      ["group admins", "authz_groupfile"],
      ["file-group", "authz_groupfile"],
      ["file-owner", "authz_owner"],
      ["dbm-group admins", "authz_dbm"],
      ["dbd-group admins", "authz_dbd"],
      ["ldap-group cn=admins,dc=example,dc=com", "authnz_ldap"],
      ["ssl", "ssl"],
    ])("Require %s needs mod_%s", (words, module) => {
      const text = conf(MPM, ...load("authz_core"), `Require ${words}`);
      expect(only(MISSING, text).message).toContain(`needs mod_${module},`);
      const loaded = conf(
        MPM,
        ...load("authz_core", module),
        `Require ${words}`,
      );
      expect(run(MISSING, loaded)).toEqual([]);
    });

    it("leaves the providers of mod_authz_core and unknown ones alone", () => {
      const text = conf(
        MPM,
        ...load("authz_core"),
        "Require all granted",
        "Require env ALLOWED",
        "Require method GET",
        "Require expr \"%{HTTPS} == 'on'\"",
        "Require shib-session",
      );
      expect(run(MISSING, text)).toEqual([]);
    });

    it("reports the directive, not the provider, when mod_authz_core is missing", () => {
      const text = conf(MPM, "Require valid-user");
      const found = only(MISSING, text);
      expect(underlined(text, found)).toBe("Require");
      expect(found.message).toContain("Require needs mod_authz_core,");
    });

    it("leaves a name made with <AuthzProviderAlias> alone", () => {
      const text = conf(
        MPM,
        ...load("authz_core", "authz_host"),
        "<AuthzProviderAlias ip group 192.0.2.0/24>",
        "</AuthzProviderAlias>",
        "Require group",
      );
      expect(run(MISSING, text)).toEqual([]);
    });

    it("keeps quiet when the provider is a template tag", () => {
      const text = conf(MPM, ...load("authz_core"), "Require {{provider}} x");
      expect(run(MISSING, text, { templates: true })).toEqual([]);
    });
  });

  describe("keeps quiet", () => {
    it("inside a block the server skips because the module is missing", () => {
      const text = conf(
        MPM,
        "<IfModule mod_headers.c>",
        "    Header set A b",
        "</IfModule>",
        "<IfDirective Header>",
        "    Header set A b",
        "</IfDirective>",
        "<IfModule !headers_module>",
        "    Header set A b",
        "</IfModule>",
      );
      const found = only(MISSING, text);
      expect(found.range.start.line).toBe(8);
    });

    it("when the LoadModule line stands in a block that may be read", () => {
      const text = conf(
        MPM,
        "<IfDefine HEADERS>",
        ...load("headers"),
        "</IfDefine>",
        "Header set A b",
      );
      expect(run(MISSING, text)).toEqual([]);
    });

    it("when a LoadModule line holds a template tag", () => {
      const text = conf(
        MPM,
        "LoadModule {{name}}_module modules/mod_{{name}}.so",
        "Header set A b",
      );
      expect(run(MISSING, text, { templates: true })).toEqual([]);
    });

    it("inside a macro body", () => {
      const text = conf(
        MPM,
        ...load("macro"),
        "<Macro Secure>",
        "    Header set A b",
        "</Macro>",
      );
      expect(run(MISSING, text)).toEqual([]);
    });

    it("for core directives and for names the catalog does not know", () => {
      const text = conf(
        MPM,
        'ServerRoot "/usr/local/apache2"',
        "Listen 80",
        "KeepAlive On",
        "WSGIScriptAlias / /srv/app/app.wsgi",
      );
      expect(run(MISSING, text)).toEqual([]);
    });
  });

  describe("inside a block the server may skip", () => {
    it("is one step less serious and says on what it depends", () => {
      const blocks = [
        ["<IfDefine SECURITY_HEADERS>", "</IfDefine>"],
        ['<IfFile "/srv/www/maintenance">', "</IfFile>"],
      ];
      for (const [open, close] of blocks) {
        const text = guarded(open!, close!, "    Header set A b");
        const found = only(MISSING, text);
        expect(found.severity).toBe("warning");
        expect(found.message).toBe(
          "Header needs mod_headers, which this configuration does not load, " +
            "so if this section is read, the server refuses to start. " +
            'Load it with "LoadModule headers_module modules/mod_headers.so".',
        );
      }
    });

    it("is as serious as anywhere once the block is known to be read", () => {
      const text = guarded("<IfDefine PROD>", "</IfDefine>", "Header set A b");
      const found = only(MISSING, text, { knownDefines: ["PROD"] });
      expect(found.severity).toBe("error");
      expect(found.message).toContain(", so the server refuses to start.");
    });

    it("does not depend on the block for a section that is read at request time", () => {
      const text = guarded(
        "<If \"%{HTTPS} == 'on'\">",
        "</If>",
        "    Header set A b",
      );
      expect(only(MISSING, text).severity).toBe("error");
    });

    it("says so for a Require provider and for a directive of another MPM", () => {
      const text = guarded(
        "<IfDefine PRIVATE>",
        "</IfDefine>",
        ...load("authz_core"),
        "MaxSpareServers 10",
        '<Location "/private">',
        "    Require valid-user",
        "</Location>",
      );
      const [mpm, provider] = run(MISSING, text);
      expect(mpm!.severity).toBe("warning");
      expect(mpm!.message).toContain(
        "so the server refuses to start if it reads this section.",
      );
      expect(provider!.severity).toBe("warning");
      expect(provider!.message).toContain(
        'so if this section is read, the server refuses to start ("Unknown Authz provider").',
      );
    });

    it("names both conditions when included files may load the module", () => {
      const text = conf(
        'ServerRoot "/usr/local/apache2"',
        MPM,
        "Include conf/extra/*.conf",
        "<IfDefine SECURITY_HEADERS>",
        "    Header set A b",
        "</IfDefine>",
      );
      const found = only(MISSING, text, { wholeConfig: undefined });
      expect(found.severity).toBe("information");
      expect(found.message).toBe(
        "Header needs mod_headers, which this file does not load. " +
          "If this section is read and no included file loads it, the server refuses to start.",
      );
    });

    // Order and Allow in <IfVersion < 2.4> are the usual way to keep one
    // file for two server versions. httpd 2.4 skips the block: httpd -t
    // accepts it without mod_access_compat.
    it("keeps quiet inside <IfVersion>, which keeps the lines of two server versions apart", () => {
      const text = conf(
        MPM,
        ...load("authz_core", "version"),
        '<Directory "/srv/www">',
        "    <IfVersion < 2.4>",
        "        Order allow,deny",
        "        Allow from all",
        "    </IfVersion>",
        "    <IfVersion >= 2.4>",
        "        Require all granted",
        "    </IfVersion>",
        "</Directory>",
        "<IfDefine LEGACY>",
        "    <IfVersion < 2.4>",
        "        Satisfy Any",
        "    </IfVersion>",
        "</IfDefine>",
      );
      expect(run(MISSING, text)).toEqual([]);
    });

    it("checks an <IfVersion> block that the server checked reads", () => {
      expect(only(MISSING, headerInIfVersion(">= 2.4")).severity).toBe("error");
      expect(run(MISSING, headerInIfVersion("< 2.4"))).toEqual([]);
      // Only the release line is known by default, so 2.4.60 may be reached or not.
      const unsure = only(MISSING, headerInIfVersion(">= 2.4.60"));
      expect(unsure.severity).toBe("warning");
      expect(unsure.message).toContain(", so if this section is read, ");
      const reached = { serverVersion: "2.4.62" };
      expect(
        only(MISSING, headerInIfVersion(">= 2.4.60"), reached).severity,
      ).toBe("error");
      expect(run(MISSING, headerInIfVersion("< 2.4.60"), reached)).toEqual([]);
    });

    it("still reports <IfVersion> itself when mod_version is missing", () => {
      const text = conf(MPM, "<IfVersion >= 2.4>", "</IfVersion>");
      expect(underlined(text, only(MISSING, text))).toBe("IfVersion");
    });
  });

  it("can be switched off or given another severity", () => {
    const text = conf(MPM, "Header set A b");
    expect(run(MISSING, text, { rules: { [MISSING]: "off" } })).toEqual([]);
    expect(only(MISSING, text, { rules: { [MISSING]: "hint" } }).severity).toBe(
      "hint",
    );
  });

  it("can be silenced with a comment", () => {
    const text = conf(
      MPM,
      `# httpd-lint: disable-next-line ${MISSING}`,
      "Header set A b",
    );
    expect(run(MISSING, text)).toEqual([]);
  });
});

describe("loadmodule-refused", () => {
  it("names what the file holds and repairs a slip in the name", () => {
    const text = conf("LoadModule alais_module modules/mod_alias.so");
    const found = only(REFUSED, text);
    expect(found.severity).toBe("error");
    expect(underlined(text, found)).toBe("alais_module");
    expect(found.message).toBe(
      'mod_alias.so holds the module alias_module, not "alais_module", so the server refuses to start ("Can\'t locate API module structure"). Write "alias_module".',
    );
    expect(found.fixes?.[0]?.applicability).toBe("safe");
    expect(applyFix(text, found)).toBe(
      conf("LoadModule alias_module modules/mod_alias.so"),
    );
  });

  // Each one is refused by httpd -t 2.4.67.
  it.each([
    ["status", "mod_status.so", "status_module"],
    ["mod_rewrite.c", "mod_rewrite.so", "rewrite_module"],
    ["Alias_module", "mod_alias.so", "alias_module"],
    ["mpm_worker_module", "mod_mpm_prefork.so", "mpm_prefork_module"],
    ["alias_module", "mod_headers.so", "headers_module"],
  ])("reports %s for %s", (name, file, right) => {
    const text = conf(`LoadModule ${name} modules/${file}`);
    expect(only(REFUSED, text).message).toContain(`Write "${right}"`);
  });

  it("leaves the choice to a person when the name fits another module", () => {
    const text = conf('LoadModule "alias_module" modules/mod_headers.so');
    const found = only(REFUSED, text);
    expect(found.message).toContain(
      'Write "headers_module", or name the file of mod_alias if that is the module you want.',
    );
    expect(found.fixes?.[0]?.applicability).toBe("manual");
    expect(applyFix(text, found)).toBe(
      conf('LoadModule "headers_module" modules/mod_headers.so'),
    );
  });

  it("offers a name that is not near the right one for a person to check", () => {
    const text = conf("LoadModule example_module modules/mod_alias.so");
    expect(only(REFUSED, text).fixes?.[0]?.applicability).toBe("manual");
  });

  it("is at work in a piece of a configuration too, with a variable in the folder", () => {
    const text = conf("LoadModule status ${MODULES}/mod_status.so");
    expect(only(REFUSED, text, { wholeConfig: false }).severity).toBe("error");
  });

  it("is a warning in a section the server may skip", () => {
    const text = conf(
      "<IfDefine STATUS>",
      "    LoadModule status modules/mod_status.so",
      "</IfDefine>",
    );
    const found = only(REFUSED, text);
    expect(found.severity).toBe("warning");
    expect(found.message).toContain("if it reads this section");
  });

  it.each([
    "LoadModule ${NAME} modules/mod_alias.so",
    "LoadModule alias_module modules/mod_${NAME}.so",
    "LoadModule my_module modules/mod_my.so",
    "LoadModule php_module modules/libphp.so",
    "LoadModule headers_module C:\\Apache\\modules\\mod_headers.so",
  ])("says nothing about %s", (line) => {
    expect(run(REFUSED, conf(line))).toEqual([]);
  });

  it("puts the finding on the wrong line, not on the lines that use the module", () => {
    const text = conf(
      MPM,
      "LoadModule alias modules/mod_alias.so",
      "LoadModule deflat_module modules/mod_deflate.so",
      "Alias /a /b",
      "SetOutputFilter DEFLATE",
    );
    expect(run(REFUSED, text)).toHaveLength(2);
    expect(run(MISSING, text)).toEqual([]);
    expect(run(FILTER, text)).toEqual([]);
    // A module that no line means to load is still reported.
    expect(run(MISSING, text + "Header set A b\n")).toHaveLength(1);
  });

  describe("a second MPM", () => {
    const PREFORK = "LoadModule mpm_prefork_module modules/mod_mpm_prefork.so";

    it("is reported on its line, also in a piece of a configuration", () => {
      const text = conf(PREFORK, MPM);
      const found = only(REFUSED, text, { wholeConfig: false });
      expect(found.severity).toBe("error");
      expect(found.range.start.line).toBe(1);
      expect(found.message).toBe(
        'Line 1 already loads mpm_prefork_module, and a server runs with one MPM only, so it refuses to start (AH00534, "More than one MPM loaded"). Keep one of the two lines.',
      );
    });

    it("counts a section that is certainly read", () => {
      const text = conf(MPM, "<IfDefine OLD>", PREFORK, "</IfDefine>");
      expect(run(REFUSED, text)).toEqual([]);
      expect(run(REFUSED, text, { knownDefines: ["OLD"] })).toHaveLength(1);
    });

    it.each([
      ["the same MPM twice", MPM],
      ["mod_mpm_itk", "LoadModule mpm_itk_module modules/mod_mpm_itk.so"],
      ["a comment", `# ${PREFORK}`],
    ])("does not count %s", (_what, line) => {
      expect(run(REFUSED, conf(MPM, line))).toEqual([]);
    });
  });
});

describe("module-not-loaded, words that need a second module", () => {
  it("underlines the cache of SSLSessionCache and names its module", () => {
    const text = conf(
      ...load("ssl"),
      'SSLSessionCache "shmcb:logs/ssl_scache(512000)"',
    );
    const found = only(MISSING, text);
    expect(found.severity).toBe("error");
    expect(underlined(text, found)).toBe("shmcb");
    expect(found.message).toBe(
      "SSLSessionCache shmcb needs mod_socache_shmcb, which this configuration does not load, so the server refuses to start. " +
        'Load it with "LoadModule socache_shmcb_module modules/mod_socache_shmcb.so".',
    );
    expect(run(MISSING, conf(...load("socache_shmcb"), text))).toEqual([]);
  });

  it.each([
    ["ssl", "SSLStaplingCache dbm:logs/stapling", "socache_dbm"],
    ["cache_socache", "CacheSocache memcache:localhost", "socache_memcache"],
    ["authn_socache", "AuthnCacheSOCache redis:localhost", "socache_redis"],
    [
      "proxy",
      "ProxyPass /a balancer://a lbmethod=bytraffic",
      "lbmethod_bytraffic",
    ],
  ])("with %s loaded, %s needs mod_%s", (module, line, needed) => {
    const text = conf(...load(module), line);
    expect(only(MISSING, text).message).toContain(`needs mod_${needed},`);
    expect(run(MISSING, conf(...load(needed), text))).toEqual([]);
  });

  it.each([
    ["ssl", "SSLSessionCache none"],
    ["ssl", "SSLSessionCache nonenotnull"],
    ["ssl", "SSLSessionCache ${CACHE}"],
    ["ssl", "SSLSessionCache other:somewhere"],
    ["proxy", "ProxyPass /a balancer://a lbmethod=other"],
    ["log_config", 'LogFormat "%h %b %%O" plain'],
  ])("with %s loaded, says nothing about %s", (module, line) => {
    expect(run(MISSING, conf(...load(module), line))).toEqual([]);
  });

  // Each one is refused by httpd -t 2.4.67 without the module and accepted with it.
  it.each([
    ["ssl", "SSLSessionCache shmcb:${RUN_DIR}/scache(512000)", "socache_shmcb"],
    ["filter", "AddOutputFilterByType DEFLATE text/html", "deflate"],
    ["filter", "AddOutputFilterByType BYTERANGE;buffer text/html", "buffer"],
    ["filter", 'FilterProvider zip DEFLATE "true"', "deflate"],
    ["auth_basic", "AuthBasicProvider anon", "authn_anon"],
    ["auth_basic", "AuthBasicProvider ldap", "authnz_ldap"],
    ["auth_digest", "AuthDigestProvider file", "authn_file"],
    ["auth_form", "AuthFormProvider dbd", "authn_dbd"],
  ])("with %s loaded, the server refuses %s", (module, line, needed) => {
    const text = conf(...load(module), line);
    const found = only(MISSING, text);
    expect(found.severity).toBe("error");
    expect(found.message).toContain(`needs mod_${needed},`);
    expect(run(MISSING, conf(...load(needed), text))).toEqual([]);
  });

  it("looks at every provider of a line and at the tag of an alias", () => {
    const list = conf(...load("auth_basic"), "AuthBasicProvider file dbm");
    expect(run(MISSING, list).map((found) => underlined(list, found))).toEqual([
      "file",
      "dbm",
    ]);
    const alias = conf(
      ...load("authn_core", "authz_core"),
      "<AuthnProviderAlias file staff>",
      "</AuthnProviderAlias>",
      "<AuthzProviderAlias ip office 192.0.2.0/24>",
      "</AuthzProviderAlias>",
    );
    expect(
      run(MISSING, alias).map((found) => underlined(alias, found)),
    ).toEqual(["file", "ip"]);
  });

  it("knows the names that the file makes up itself", () => {
    const text = conf(
      ...load("authn_core", "authn_file", "auth_basic", "filter", "ext_filter"),
      "<AuthnProviderAlias file ldap>",
      "</AuthnProviderAlias>",
      "AuthBasicProvider ldap",
      "ExtFilterDefine DEFLATE mode=output cmd=/bin/cat",
      "AddOutputFilterByType DEFLATE text/html",
    );
    expect(run(MISSING, text)).toEqual([]);
  });

  it("gives information for %O, since mod_logio is often compiled in", () => {
    const text = conf(...load("log_config"), 'CustomLog logs/a.log "%h %>O"');
    const found = only(MISSING, text);
    expect(found.severity).toBe("information");
    expect(found.message).toContain("%>O in a log format needs mod_logio,");
    expect(found.message).toContain("unless the module is compiled in.");
    expect(run(MISSING, text, { staticModules: ["logio_module"] })).toEqual([]);
  });

  it("names a line once when the module of the directive is missing too", () => {
    const text = conf(MPM, "SSLSessionCache shmcb:logs/cache(512000)");
    expect(only(MISSING, text).message).toContain("needs mod_ssl,");
  });
});

describe("ifmodule-unknown-name", () => {
  const assume: LintOptions = { assumeModulesLoaded: true };

  it("underlines the name and says what to write", () => {
    const text = conf(
      "<IfModule mod_headers>",
      "    Header set A b",
      "</IfModule>",
    );
    const found = only(NAME, text, assume);
    expect(found.severity).toBe("warning");
    expect(underlined(text, found)).toBe("mod_headers");
    expect(found.message).toBe(
      "<IfModule> knows a module only by its identifier or its source file name, " +
        'so "mod_headers" matches no module and the server always skips this section. Write "mod_headers.c".',
    );
  });

  it("says so when the difference is only upper and lower case", () => {
    const text = conf("<IfModule SSL_Module>", "</IfModule>");
    expect(only(NAME, text, assume).message).toBe(
      "<IfModule> compares names letter for letter, upper and lower case included, " +
        'so "SSL_Module" matches no module and the server always skips this section. Write "ssl_module".',
    );
  });

  it("says that a negated test is always true", () => {
    const text = conf("<IfModule !mod_ssl>", "</IfModule>");
    const found = only(NAME, text, assume);
    expect(underlined(text, found)).toBe("mod_ssl");
    expect(found.message).toContain(
      "and the server always reads this section.",
    );
    expect(found.fixes![0]!.applicability).toBe("manual");
    expect(applyFix(text, found)).toBe(
      conf("<IfModule !mod_ssl.c>", "</IfModule>"),
    );
  });

  it.each([
    ["<IfModule mod_rewrite.so>", "mod_rewrite.so", "<IfModule mod_rewrite.c>"],
    ["<IfModule headers>", "headers", "<IfModule headers_module>"],
    ["<IfModule ! MOD_SSL.C>", "MOD_SSL.C", "<IfModule ! mod_ssl.c>"],
    ['<IfModule "mod_deflate">', "mod_deflate", '<IfModule "mod_deflate.c">'],
    ["<IfModule mod_mpm_event.c>", "mod_mpm_event.c", "<IfModule event.c>"],
    ["<IfModule mod_core.c>", "mod_core.c", "<IfModule core.c>"],
    ["<IfModule mod_ldap.c>", "mod_ldap.c", "<IfModule util_ldap.c>"],
    [
      "<ifmodule mod_headers.C junk>",
      "mod_headers.C",
      "<ifmodule mod_headers.c junk>",
    ],
  ])("fixes %s", (tag, name, fixedTag) => {
    const text = conf(tag, "    ServerTokens Prod", "</IfModule>");
    const found = only(NAME, text, assume);
    expect(underlined(text, found)).toBe(name);
    expect(found.fixes).toHaveLength(1);
    const fixed = applyFix(text, found);
    expect(fixed).toBe(conf(fixedTag, "    ServerTokens Prod", "</IfModule>"));
    expect(run(NAME, fixed, assume)).toEqual([]);
  });

  it("only hints at a name that is one letter from a known one, and offers no fix", () => {
    const text = conf("<IfModule mod_header.c>", "</IfModule>");
    const found = only(NAME, text, assume);
    expect(found.severity).toBe("information");
    expect(underlined(text, found)).toBe("mod_header.c");
    expect(found.message).toBe(
      'No module known to this tool is called "mod_header.c". If no module has that name the server always skips this section, so write "mod_headers.c" if you mean mod_headers.',
    );
    expect(found.fixes).toBeUndefined();
  });

  it("knows common add-on modules whose names are one letter from a known one", () => {
    const text = conf(
      "<IfModule mod_fcgid.c>",
      "</IfModule>",
      "<IfModule fcgid_module>",
      "</IfModule>",
      "<IfModule mod_nss.c>",
      "</IfModule>",
      "<IfModule !nss_module>",
      "</IfModule>",
    );
    expect(run(NAME, text, assume)).toEqual([]);
  });

  it("offers no safe fix, because the block starts or stops to be read", () => {
    for (const name of ["mod_rewrite", "MOD_HEADERS.C", "!mod_ssl"]) {
      const text = conf(`<IfModule ${name}>`, "</IfModule>");
      const { fixes } = only(NAME, text, assume);
      expect(fixes!.map((fix) => fix.applicability)).toEqual(["manual"]);
    }
  });

  it.each([
    "lsapi_module",
    "mod_lsapi.c",
    "mod_removeip.c",
    "LiteSpeed",
    "litespeed",
  ])("says nothing about %s, which is right as it is", (name) => {
    const text = conf(`<IfModule ${name}>`, "</IfModule>");
    expect(run(NAME, text, assume)).toEqual([]);
  });

  it("leaves well-formed names of unknown modules alone", () => {
    const text = conf(
      "<IfModule mod_security2.c>",
      "</IfModule>",
      "<IfModule security2_module>",
      "</IfModule>",
      "<IfModule sapi_apache2.c>",
      "</IfModule>",
      "<IfModule mod_pagespeed.cpp>",
      "</IfModule>",
    );
    expect(run(NAME, text, assume)).toEqual([]);
  });

  it("hints at a name of an unknown module that has neither form", () => {
    const text = conf("<IfModule mod_php>", "</IfModule>");
    const found = only(NAME, text, assume);
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      '"mod_php" is neither a module identifier nor a source file name, so the server always skips this section. Write an identifier such as "php_module" or a file name such as "mod_php.c".',
    );
    expect(found.fixes).toBeUndefined();
  });

  it("accepts whatever name a LoadModule line of the file gives", () => {
    const text = conf(
      "LoadModule php modules/libphp.so",
      "<IfModule php>",
      "</IfModule>",
    );
    expect(run(NAME, text)).toEqual([]);
  });

  it("accepts both forms of the modules whose file is not mod_x.c", () => {
    const text = [
      "event.c",
      "mpm_event_module",
      "prefork.c",
      "util_ldap.c",
      "ldap_module",
      "core.c",
      "core_module",
      "http_core.c",
      "http_module",
      "mod_so.c",
      "so_module",
    ]
      .map((name) => `<IfModule ${name}>\n</IfModule>\n`)
      .join("");
    expect(run(NAME, text, assume)).toEqual([]);
  });

  it("keeps quiet for a template tag and inside a macro body", () => {
    expect(
      run(NAME, conf("<IfModule {{module}}>", "</IfModule>"), {
        templates: true,
      }),
    ).toEqual([]);
    const macro = conf(
      "<Macro M>",
      "    <IfModule mod_headers>",
      "    </IfModule>",
      "</Macro>",
    );
    expect(run(NAME, macro, assume)).toEqual([]);
  });

  it("keeps quiet for a name made with a variable, which the server fills in first", () => {
    const names = [
      "${SSL_MODULE}",
      "mod_${NAME}",
      "!${SSL_MODULE}",
      '"${M}.c"',
    ];
    for (const name of names) {
      const text = conf(`<IfModule ${name}>`, "</IfModule>");
      expect(run(NAME, text, assume)).toEqual([]);
    }
  });

  it("keeps quiet for an empty name, which the server refuses itself", () => {
    for (const name of ['""', "''", '!""']) {
      const text = conf(`<IfModule ${name}>`, "</IfModule>");
      expect(run(NAME, text, assume)).toEqual([]);
    }
  });

  it("reports in a file without LoadModule lines too: the name is wrong on every server", () => {
    const text = conf("<IfModule mod_headers>", "</IfModule>");
    expect(run(NAME, text, { wholeConfig: false })).toHaveLength(1);
  });

  it("can be switched off", () => {
    const text = conf("<IfModule mod_headers>", "</IfModule>");
    expect(run(NAME, text, { rules: { [NAME]: "off" } })).toEqual([]);
  });
});

describe("ifmodule-before-loadmodule", () => {
  it("underlines the name and gives the line of the LoadModule", () => {
    const text = conf(
      MPM,
      "<IfModule mod_headers.c>",
      "    Header set A b",
      "</IfModule>",
      "",
      ...load("headers"),
    );
    const found = only(EARLY, text);
    expect(found.severity).toBe("warning");
    expect(underlined(text, found)).toBe("mod_headers.c");
    expect(found.message).toBe(
      'The server decides this test before it reads "LoadModule headers_module" on line 6, so it skips the section. ' +
        "Move the LoadModule line above this section.",
    );
    expect(found.fixes).toBeUndefined();
  });

  it("says that a negated block is read", () => {
    const text = conf("<IfModule !ssl_module>", "</IfModule>", ...load("ssl"));
    expect(only(EARLY, text).message).toBe(
      'The server decides this test before it reads "LoadModule ssl_module" on line 3, so it reads the section although the module is loaded after it. ' +
        "Move the LoadModule line above this section.",
    );
  });

  it("works for an add-on module that the file loads", () => {
    const text = conf(
      "<IfModule mod_wsgi.c>",
      "</IfModule>",
      "LoadModule wsgi_module modules/mod_wsgi.so",
    );
    expect(underlined(text, only(EARLY, text))).toBe("mod_wsgi.c");
  });

  it("does not depend on the file being a whole configuration", () => {
    const text = conf(
      "<IfModule headers_module>",
      "</IfModule>",
      ...load("headers"),
    );
    expect(only(EARLY, text, { wholeConfig: false }).severity).toBe("warning");
  });

  it("is information when the later line may not run", () => {
    const text = conf(
      "<IfModule headers_module>",
      "</IfModule>",
      "<IfDefine HEADERS>",
      ...load("headers"),
      "</IfDefine>",
    );
    expect(only(EARLY, text).severity).toBe("information");
  });

  it("is information when an Include line above may have loaded the module", () => {
    const text = conf(
      "Include conf.modules.d/*.conf",
      "<IfModule headers_module>",
      "</IfModule>",
      ...load("headers"),
    );
    const found = only(EARLY, text);
    expect(found.severity).toBe("information");
    expect(found.message).toBe(
      'The server decides this test before it reads "LoadModule headers_module" on line 4, ' +
        "so it skips the section unless a file included above loads the module. " +
        "Move the LoadModule line above this section.",
    );
    const negated = conf(
      "Include conf.modules.d/*.conf",
      "<IfModule !headers_module>",
      "</IfModule>",
      ...load("headers"),
    );
    expect(only(EARLY, negated).message).toContain(
      "so it reads the section although the module is loaded after it unless a file included above loads the module.",
    );
    const below = conf(
      "<IfModule headers_module>",
      "</IfModule>",
      "Include conf.modules.d/*.conf",
      ...load("headers"),
    );
    const sure = only(EARLY, below);
    expect(sure.severity).toBe("warning");
    expect(sure.message).toContain("on line 4, so it skips the section.");
  });

  describe("keeps quiet", () => {
    it("for the block that loads a module when it is missing", () => {
      const text = conf(
        "<IfModule !mpm_prefork_module>",
        "    <IfDefine THREADS>",
        ...load("mpm_prefork"),
        "    </IfDefine>",
        "</IfModule>",
      );
      expect(run(EARLY, text)).toEqual([]);
    });

    it("when the module is loaded above as well", () => {
      const text = conf(
        ...load("headers"),
        "<IfModule headers_module>",
        "</IfModule>",
        ...load("headers"),
      );
      expect(run(EARLY, text)).toEqual([]);
    });

    it("when a line above may have loaded it", () => {
      const text = conf(
        "<IfDefine HEADERS>",
        ...load("headers"),
        "</IfDefine>",
        "<IfModule headers_module>",
        "</IfModule>",
        ...load("headers"),
      );
      expect(run(EARLY, text)).toEqual([]);
    });

    it("when the later line is in a block the server skips", () => {
      const text = conf(
        "<IfModule headers_module>",
        ...load("headers"),
        "</IfModule>",
      );
      expect(run(EARLY, text)).toEqual([]);
    });

    it("when every module counts as loaded, or the module is compiled in", () => {
      const text = conf(
        "<IfModule headers_module>",
        "</IfModule>",
        ...load("headers"),
      );
      expect(run(EARLY, text, { assumeModulesLoaded: true })).toEqual([]);
      expect(run(EARLY, text, { staticModules: ["headers_module"] })).toEqual(
        [],
      );
    });

    it("for a test on another module", () => {
      const text = conf(
        "<IfModule mod_ssl.c>",
        "</IfModule>",
        ...load("headers"),
      );
      expect(run(EARLY, text)).toEqual([]);
    });
  });

  it("can be switched off", () => {
    const text = conf(
      "<IfModule headers_module>",
      "</IfModule>",
      ...load("headers"),
    );
    expect(run(EARLY, text, { rules: { [EARLY]: "off" } })).toEqual([]);
  });
});

describe("filter-module-not-loaded", () => {
  it("names the module and what happens to the response", () => {
    const text = conf(...load("mime"), "SetOutputFilter DEFLATE");
    const found = only(FILTER, text);
    expect(found.severity).toBe("warning");
    expect(underlined(text, found)).toBe("DEFLATE");
    expect(found.message).toBe(
      "The DEFLATE filter comes from mod_deflate, which this configuration does not load, so the server logs AH00082 on every request and sends the response unfiltered. " +
        'Load it with "LoadModule deflate_module modules/mod_deflate.so".',
    );
    expect(found.fixes).toBeUndefined();
  });

  it("underlines each missing filter of a list, in any case", () => {
    const text = conf(
      ...load("mime", "deflate"),
      'AddOutputFilter "includes; Deflate;Substitute" .html',
    );
    const found = run(FILTER, text);
    expect(found.map((d) => underlined(text, d))).toEqual([
      "includes",
      "Substitute",
    ]);
    expect(found[1]!.message).toContain(
      "The Substitute filter comes from mod_substitute,",
    );
  });

  it("talks about the request body for an input filter", () => {
    const text = conf(...load("mime"), "SetInputFilter DEFLATE");
    expect(only(FILTER, text).message).toContain(
      "and passes the request body on unfiltered.",
    );
  });

  it.each([
    ["SetOutputFilter", "INFLATE", "deflate"],
    ["SetOutputFilter", "SED", "sed"],
    ["SetOutputFilter", "RATE_LIMIT", "ratelimit"],
    ["SetOutputFilter", "BUFFER", "buffer"],
    ["SetOutputFilter", "DATA", "data"],
    ["SetOutputFilter", "proxy-html", "proxy_html"],
    ["SetOutputFilter", "xml2enc", "xml2enc"],
    ["SetOutputFilter", "CACHE", "cache"],
    ["SetOutputFilter", "XLATEOUT", "charset_lite"],
    ["SetOutputFilter", "BROTLI_COMPRESS", "brotli"],
    ["SetInputFilter", "KEEP_BODY", "request"],
    ["AddInputFilter", "Sed", "sed"],
  ])("%s %s needs mod_%s", (directive, filter, module) => {
    const text = conf(...load("mime"), `${directive} ${filter} .x`.trim());
    expect(only(FILTER, text).message).toContain(`comes from mod_${module},`);
    const loaded = conf(...load("mime", module), `${directive} ${filter} .x`);
    expect(run(FILTER, loaded)).toEqual([]);
  });

  it("does not look an input filter up for an output directive", () => {
    // mod_request has no output filter of that name, loaded or not.
    const text = conf(...load("mime"), "SetOutputFilter KEEP_BODY");
    expect(run(FILTER, text)).toEqual([]);
  });

  it("knows the names the configuration defines itself", () => {
    const text = conf(
      ...load("mime", "ext_filter", "filter"),
      'ExtFilterDefine gzip mode=output cmd="/bin/gzip"',
      "FilterDeclare COMPRESS",
      "SetOutputFilter gzip;compress",
    );
    expect(run(FILTER, text)).toEqual([]);
  });

  describe("a name no module is known for", () => {
    const text = conf(...load("mime"), "SetOutputFilter NOSUCHFILTER");

    it("is information", () => {
      const found = only(FILTER, text);
      expect(found.severity).toBe("information");
      expect(underlined(text, found)).toBe("NOSUCHFILTER");
      expect(found.message).toBe(
        "No module that comes with the server has a filter named NOSUCHFILTER. Unless another module provides it, the server logs AH00082 on every request and sends the response unfiltered.",
      );
    });

    it("is not reported when the file loads an add-on module, which may provide it", () => {
      const withAddOn =
        "LoadModule pagespeed_module modules/mod_pagespeed.so\n" + text;
      expect(run(FILTER, withAddOn)).toEqual([]);
    });

    it("is not reported when included files may load more modules", () => {
      const main = conf(
        'ServerRoot "/usr/local/apache2"',
        "Include conf.d/*.conf",
        ...load("mime"),
        "SetOutputFilter NOSUCHFILTER;DEFLATE",
      );
      const found = only(FILTER, main, { wholeConfig: undefined });
      expect(underlined(main, found)).toBe("DEFLATE");
    });

    it("is not reported for a filter the server sets up itself", () => {
      const internal = conf(...load("mime"), "SetOutputFilter BYTERANGE");
      expect(run(FILTER, internal)).toEqual([]);
    });
  });

  it("leaves AddOutputFilterByType alone, which the server checks itself", () => {
    const text = conf(
      ...load("filter"),
      "AddOutputFilterByType SUBSTITUTE text/html",
    );
    expect(run(FILTER, text)).toEqual([]);
  });

  it("keeps quiet for a template tag, a variable and a module that may be loaded", () => {
    const text = conf(...load("mime"), "SetOutputFilter {{filter}}");
    expect(run(FILTER, text, { templates: true })).toEqual([]);
    expect(
      run(FILTER, conf(...load("mime"), "SetOutputFilter ${FILTER}")),
    ).toEqual([]);
    const maybe = conf(
      ...load("mime"),
      "<IfDefine GZIP>",
      ...load("deflate"),
      "</IfDefine>",
      "SetOutputFilter DEFLATE",
    );
    expect(run(FILTER, maybe)).toEqual([]);
  });

  it("is one step less serious in a block the server may skip, and quiet inside <IfVersion>", () => {
    const text = conf(
      MPM,
      ...load("version"),
      "<IfDefine COMPRESS>",
      "    SetOutputFilter DEFLATE",
      "</IfDefine>",
      "<IfVersion < 2.4>",
      "    SetOutputFilter DEFLATE",
      "</IfVersion>",
    );
    const found = only(FILTER, text);
    expect(found.range.start.line).toBe(3);
    expect(found.severity).toBe("information");
    expect(found.message).toContain(
      "which this configuration does not load, so if this section is read, the server logs AH00082",
    );
  });

  it("can be switched off", () => {
    const text = conf(...load("mime"), "SetOutputFilter DEFLATE");
    expect(run(FILTER, text, { rules: { [FILTER]: "off" } })).toEqual([]);
  });
});

describe("handler-module-not-loaded", () => {
  describe("ScriptAlias", () => {
    const wanted = conf(
      "ScriptAlias /cgi-bin/ /srv/www/cgi-bin/",
      "<Directory /srv/www/cgi-bin>",
      "    Options +ExecCGI",
      "</Directory>",
    );

    it("says that the source of the scripts goes out", () => {
      const text = conf(...load("alias")) + wanted;
      const found = only(HANDLER, text);
      expect(found.severity).toBe("warning");
      expect(found.message).toBe(
        "ScriptAlias needs mod_cgi or mod_cgid, and this configuration loads neither, so the server does not run the scripts and sends the files themselves, source code included.",
      );
    });

    it("counts in a virtual host without an Options line", () => {
      const text = conf(
        ...load("alias"),
        "<VirtualHost *:80>",
        "    ScriptAliasMatch ^/run/(.*) /srv/www/run/$1",
        "</VirtualHost>",
      );
      expect(only(HANDLER, text).message).toContain("ScriptAliasMatch needs");
    });

    it("leaves the line of a fresh installation alone", () => {
      const text = conf(
        ...load("alias"),
        "ScriptAlias /cgi-bin/ /srv/www/cgi-bin/",
        "<Directory /srv/www/cgi-bin>",
        "    Options None",
        "</Directory>",
      );
      expect(run(HANDLER, text)).toEqual([]);
    });

    it.each([
      ["mod_cgi", conf(...load("alias", "cgi"))],
      ["mod_cgid", conf(...load("alias", "cgid"))],
      // Without mod_alias the server refuses the line.
      ["no mod_alias", conf(MPM)],
      [
        "an add-on",
        conf(...load("alias"), "LoadModule fcgid_module modules/mod_fcgid.so"),
      ],
      [
        "another handler",
        conf(
          ...load("alias", "proxy", "proxy_fcgi"),
          "SetHandler proxy:fcgi://127.0.0.1:9000",
        ),
      ],
      [
        "Action for the handler",
        conf(...load("alias", "actions"), "Action cgi-script /run.php"),
      ],
    ])("says nothing with %s", (_what, before) => {
      expect(run(HANDLER, before + wanted)).toEqual([]);
    });
  });

  it("names the module and what happens to the requests", () => {
    const text = conf(
      ...load("authz_host"),
      '<Location "/server-status">',
      "    SetHandler server-status",
      "</Location>",
    );
    const found = only(HANDLER, text);
    expect(found.severity).toBe("warning");
    expect(underlined(text, found)).toBe("server-status");
    expect(found.message).toBe(
      "The server-status handler comes from mod_status, which this configuration does not load, so the server ignores the handler and the page is not there (404). " +
        'Load it with "LoadModule status_module modules/mod_status.so".',
    );
    expect(found.fixes).toBeUndefined();
  });

  it.each([
    ["server-info", "the page is not there (404)"],
    ["balancer-manager", "the page is not there (404)"],
    ["lua-script", "sends the file itself, source code included"],
    ["send-as-is", "sends the file as it is"],
  ])("says what a request gets without %s", (handler, result) => {
    const text = conf(...load("mime"), `SetHandler ${handler}`);
    expect(only(HANDLER, text).message).toContain(result);
  });

  it("accepts either CGI module", () => {
    const none = conf(...load("mime"), "AddHandler cgi-script .cgi");
    expect(only(HANDLER, none).message).toBe(
      "The cgi-script handler comes from mod_cgi or mod_cgid, and this configuration loads neither, so the server ignores the handler and sends the file itself, source code included.",
    );
    for (const module of ["cgi", "cgid"]) {
      const text = conf(...load("mime", module), "AddHandler cgi-script .cgi");
      expect(run(HANDLER, text)).toEqual([]);
    }
  });

  it.each([
    ["server-info", "info"],
    ["server-parsed", "include"],
    ["send-as-is", "asis"],
    ["imap-file", "imagemap"],
    ["type-map", "negotiation"],
    ["balancer-manager", "proxy_balancer"],
    ["ldap-status", "ldap"],
    ["lua-script", "lua"],
    ["heartbeat", "heartmonitor"],
    ["form-login-handler", "auth_form"],
    ["dav-handler", "dav"],
    ["reflector", "reflector"],
  ])("%s needs mod_%s", (handler, module) => {
    const text = conf(...load("mime"), `SetHandler ${handler}`);
    expect(only(HANDLER, text).message).toContain(`comes from mod_${module},`);
    const loaded = conf(...load("mime", module), `SetHandler ${handler}`);
    expect(run(HANDLER, loaded)).toEqual([]);
  });

  describe("a proxy handler", () => {
    it("is an error when mod_proxy is there but the scheme's module is not", () => {
      const text = php("proxy");
      const found = only(HANDLER, text);
      expect(found.severity).toBe("error");
      expect(underlined(text, found)).toBe("fcgi");
      expect(found.message).toBe(
        'The "fcgi" scheme needs mod_proxy_fcgi, which this configuration does not load, so the server does not pass these requests on and sends the file itself, source code included. ' +
          'Load it with "LoadModule proxy_fcgi_module modules/mod_proxy_fcgi.so".',
      );
    });

    it("is a warning when mod_proxy itself is missing", () => {
      const text = php("mime");
      const found = only(HANDLER, text);
      expect(found.severity).toBe("warning");
      expect(underlined(text, found)).toBe(
        '"proxy:unix:/run/php-fpm.sock|fcgi://localhost"',
      );
      expect(found.message).toContain(
        "The proxy: handler comes from mod_proxy, which this configuration does not load,",
      );
    });

    it("is fine with both modules", () => {
      expect(run(HANDLER, php("proxy", "proxy_fcgi"))).toEqual([]);
    });

    it("is one step less serious when included files may load the module", () => {
      const text =
        'ServerRoot "/usr/local/apache2"\nInclude extra.conf\n' + php("proxy");
      const found = only(HANDLER, text, { wholeConfig: undefined });
      expect(found.severity).toBe("warning");
    });

    it("keeps quiet for a scheme it does not know", () => {
      const text = conf(...load("proxy"), 'SetHandler "proxy:zzz://localhost"');
      expect(run(HANDLER, text)).toEqual([]);
    });
  });

  it("keeps quiet for None, default-handler, add-on handlers and names made with Action", () => {
    const text = conf(
      ...load("mime", "actions"),
      "SetHandler None",
      "SetHandler default-handler",
      "AddHandler application/x-httpd-php .php",
      "AddHandler fcgid-script .fcgi",
      "Action type-map /cgi-bin/map.cgi",
      "AddHandler type-map .var",
    );
    expect(run(HANDLER, text)).toEqual([]);
  });

  it("keeps quiet for a template tag and a variable", () => {
    const text = conf(...load("mime"), "SetHandler {{handler}}");
    expect(run(HANDLER, text, { templates: true })).toEqual([]);
    expect(
      run(HANDLER, conf(...load("mime"), "SetHandler ${HANDLER}")),
    ).toEqual([]);
  });

  it("is one step less serious in a block the server may skip, and quiet inside <IfVersion>", () => {
    const text = conf(
      ...load("proxy", "version"),
      "<IfDefine PHP>",
      '    <FilesMatch "\\.php$">',
      '        SetHandler "proxy:fcgi://127.0.0.1:9000"',
      "    </FilesMatch>",
      "    SetHandler server-status",
      "</IfDefine>",
      "<IfVersion < 2.4>",
      "    SetHandler server-status",
      "</IfVersion>",
    );
    const [scheme, status, ...rest] = run(HANDLER, text);
    expect(rest).toEqual([]);
    expect(scheme!.severity).toBe("warning");
    expect(scheme!.message).toContain(
      "so if this section is read, the server does not pass these requests on",
    );
    expect(status!.severity).toBe("information");
    expect(status!.range.start.line).toBe(6);
  });

  it("can be switched off", () => {
    const text = conf(...load("mime"), "SetHandler server-status");
    expect(run(HANDLER, text, { rules: { [HANDLER]: "off" } })).toEqual([]);
  });
});

describe("proxy-scheme-module-not-loaded", () => {
  it("underlines the scheme and names the module", () => {
    const text = conf(
      ...load("proxy"),
      'ProxyPass "/api/" "http://127.0.0.1:8080/"',
    );
    const found = only(PROXY, text);
    expect(found.severity).toBe("error");
    expect(underlined(text, found)).toBe("http");
    expect(found.message).toBe(
      'The "http" scheme needs mod_proxy_http, which this configuration does not load, so the server answers these requests with 500 (AH01144). ' +
        'Load it with "LoadModule proxy_http_module modules/mod_proxy_http.so".',
    );
    expect(found.fixes).toBeUndefined();
  });

  it("takes the first argument as the target inside <Location>", () => {
    const text = conf(
      ...load("proxy"),
      '<Location "/app/">',
      "    ProxyPass ajp://127.0.0.1:8009/app/ retry=0",
      "</Location>",
    );
    expect(underlined(text, only(PROXY, text))).toBe("ajp");
  });

  it("reads the scheme after the | of a Unix socket target", () => {
    const text = conf(
      ...load("proxy"),
      'ProxyPassMatch "^/(.*\\.php)$" "unix:/run/php.sock|fcgi://localhost/srv/www/$1"',
    );
    const found = only(PROXY, text);
    expect(underlined(text, found)).toBe("fcgi");
    expect(found.message).toContain('The "fcgi" scheme needs mod_proxy_fcgi,');
  });

  it("finds the target of BalancerMember inside and outside <Proxy>", () => {
    const text = conf(
      ...load("proxy", "proxy_balancer"),
      '<Proxy "balancer://app">',
      '    BalancerMember "http://127.0.0.1:8081"',
      "</Proxy>",
      'BalancerMember "balancer://app" "ajp://127.0.0.1:8009"',
    );
    const found = run(PROXY, text);
    expect(found.map((d) => underlined(text, d))).toEqual(["http", "ajp"]);
  });

  it("finds the remote proxy of ProxyRemote", () => {
    const text = conf(
      ...load("proxy"),
      'ProxyRemote "*" "http://proxy.example.com:3128"',
    );
    expect(underlined(text, only(PROXY, text))).toBe("http");
  });

  it.each([
    ["https", "proxy_http"],
    ["scgi", "proxy_scgi"],
    ["uwsgi", "proxy_uwsgi"],
    ["h2", "proxy_http2"],
    ["h2c", "proxy_http2"],
    ["ftp", "proxy_ftp"],
    ["balancer", "proxy_balancer"],
  ])("%s needs mod_%s", (scheme, module) => {
    const line = `ProxyPass "/x/" "${scheme}://backend.example.com/"`;
    const text = conf(...load("proxy"), line);
    expect(only(PROXY, text).message).toContain(`needs mod_${module},`);
    expect(run(PROXY, conf(...load("proxy", module), line))).toEqual([]);
  });

  it("accepts either module for WebSocket targets", () => {
    const line = 'ProxyPass "/ws/" "WS://127.0.0.1:9000/"';
    expect(only(PROXY, conf(...load("proxy"), line)).message).toBe(
      'The "ws" scheme needs mod_proxy_wstunnel or mod_proxy_http, and this configuration loads neither, so the server answers these requests with 500 (AH01144).',
    );
    for (const module of ["proxy_wstunnel", "proxy_http"]) {
      expect(run(PROXY, conf(...load("proxy", module), line))).toEqual([]);
    }
  });

  describe("a scheme no module is known for", () => {
    const line = 'ProxyPass "/x/" "zzz://127.0.0.1:9000/"';

    it("is a warning", () => {
      const text = conf(...load("proxy"), line);
      const found = only(PROXY, text);
      expect(found.severity).toBe("warning");
      expect(underlined(text, found)).toBe("zzz");
      expect(found.message).toBe(
        'No proxy module that comes with the server handles the "zzz" scheme. Unless another module does, the server answers these requests with 500 (AH01144).',
      );
    });

    it("is not reported when the file loads an add-on module, which may handle it", () => {
      const text = conf(
        ...load("proxy"),
        "LoadModule proxy_zzz_module modules/mod_proxy_zzz.so",
        line,
      );
      expect(run(PROXY, text)).toEqual([]);
    });
  });

  describe("RewriteRule with the P flag", () => {
    it("underlines the scheme of the substitution", () => {
      const text = conf(
        ...load("rewrite", "proxy"),
        "RewriteEngine On",
        'RewriteRule "^/api/(.*)$" "http://127.0.0.1:8080/$1" [P,L]',
      );
      const found = only(PROXY, text);
      expect(underlined(text, found)).toBe("http");
      expect(found.message).toContain(
        'The "http" scheme needs mod_proxy_http,',
      );
    });

    it("underlines the flag when mod_proxy itself is missing", () => {
      const text = conf(
        ...load("rewrite"),
        "RewriteEngine On",
        "RewriteRule ^/api/(.*)$ http://127.0.0.1:8080/$1 [L,proxy]",
      );
      const found = only(PROXY, text);
      expect(found.severity).toBe("error");
      expect(underlined(text, found)).toBe("proxy");
      expect(found.message).toBe(
        "The proxy flag needs mod_proxy, which this configuration does not load, so the server answers these requests with 403 (AH00669). " +
          'Load it with "LoadModule proxy_module modules/mod_proxy.so".',
      );
    });

    it("leaves a rule without the flag and a substitution without a scheme alone", () => {
      const text = conf(
        ...load("rewrite", "proxy"),
        "RewriteEngine On",
        "RewriteRule ^/a$ http://www.example.com/ [R=301,L]",
        "RewriteRule ^/b/(.*)$ %{ENV:BACKEND}/$1 [P]",
        "RewriteRule ^/c$ - [P]",
      );
      expect(run(PROXY, text)).toEqual([]);
    });

    it("finds the scheme and the flag on a continued line", () => {
      const text = conf(
        ...load("rewrite", "proxy"),
        "RewriteRule ^/api/(.*)$ \\",
        "    http://127.0.0.1:8080/$1 [P]",
      );
      expect(underlined(text, only(PROXY, text))).toBe("http");
      const flag = conf(
        ...load("rewrite"),
        "RewriteRule ^/api/(.*)$ \\",
        "    http://127.0.0.1:8080/$1 [L,P]",
      );
      const found = only(PROXY, flag);
      expect(underlined(flag, found)).toBe("P");
      expect(found.range.start.line).toBe(2);
    });
  });

  describe("keeps quiet", () => {
    it("for an exclusion, which has no target", () => {
      const text = conf(...load("proxy"), 'ProxyPass "/static/" "!"');
      expect(run(PROXY, text)).toEqual([]);
    });

    it("for a target with a variable or a template tag", () => {
      const text = conf(
        ...load("proxy"),
        'ProxyPass "/a/" "${BACKEND}/"',
        'ProxyPass "/b/" "http://${BACKEND_HOST}/"',
      );
      expect(run(PROXY, text)).toEqual([]);
      const template = conf(...load("proxy"), 'ProxyPass "/a/" "{{backend}}"');
      expect(run(PROXY, template, { templates: true })).toEqual([]);
    });

    it("for ProxyPass without mod_proxy, which module-not-loaded reports", () => {
      const text = conf(
        ...load("mime"),
        'ProxyPass "/api/" "http://127.0.0.1:8080/"',
      );
      expect(run(PROXY, text)).toEqual([]);
      expect(only(MISSING, text).message).toContain(
        "ProxyPass needs mod_proxy,",
      );
    });

    it("when the module's LoadModule line may be read", () => {
      const text = conf(
        ...load("proxy"),
        "<IfDefine BACKEND>",
        ...load("proxy_http"),
        "</IfDefine>",
        'ProxyPass "/api/" "http://127.0.0.1:8080/"',
      );
      expect(run(PROXY, text)).toEqual([]);
    });

    it("inside a block the server skips", () => {
      const text = conf(
        ...load("proxy"),
        "<IfModule proxy_http_module>",
        '    ProxyPass "/api/" "http://127.0.0.1:8080/"',
        "</IfModule>",
      );
      expect(run(PROXY, text)).toEqual([]);
    });
  });

  it("is one step less serious in a block the server may skip, and quiet inside <IfVersion>", () => {
    const text = conf(
      ...load("proxy", "rewrite", "version"),
      "<IfDefine BACKEND>",
      '    ProxyPass "/api/" "http://127.0.0.1:8080/"',
      "</IfDefine>",
      "<IfVersion < 2.4>",
      '    ProxyPass "/old/" "http://127.0.0.1:8081/"',
      '    RewriteRule "^/x$" "http://127.0.0.1:8081/x" [P]',
      "</IfVersion>",
    );
    const found = only(PROXY, text);
    expect(found.range.start.line).toBe(4);
    expect(found.severity).toBe("warning");
    expect(found.message).toContain(", so if this section is read, ");
  });

  it("can be switched off", () => {
    const text = conf(
      ...load("proxy"),
      'ProxyPass "/api/" "http://127.0.0.1:8080/"',
    );
    expect(run(PROXY, text, { rules: { [PROXY]: "off" } })).toEqual([]);
  });
});
