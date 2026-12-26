import { describe, expect, it } from "vitest";
import { parse } from "../parser.ts";
import { analyze } from "./index.ts";
import { build, conf, testCatalog } from "./test-support.ts";
import { cpuMs } from "../testing/cpu-time.ts";

describe("file facts", () => {
  it("takes a file with no ServerRoot, Listen or LoadModule line for a fragment", () => {
    const { model } = build(
      conf("<VirtualHost *:80>", "  ServerName a.example", "</VirtualHost>"),
    );
    expect(model.isFragment).toBe(true);
    expect(model.wholeConfig).toBe(false);
  });

  it("takes a file with a ServerRoot line for a whole configuration", () => {
    const { model } = build(conf("ServerRoot /usr/local/apache2"));
    expect(model.isFragment).toBe(false);
    expect(model.wholeConfig).toBe(true);
  });

  it("takes a file with Listen and the LoadModule line of an MPM for a whole configuration", () => {
    const { model } = build(
      conf(
        "LoadModule mpm_event_module modules/mod_mpm_event.so",
        "LoadModule headers_module modules/mod_headers.so",
        "Listen 80",
      ),
    );
    expect(model.wholeConfig).toBe(true);
  });

  it.each([
    ["a ports.conf", ["Listen 80", "Listen 443"]],
    [
      "a module file",
      [
        "LoadModule headers_module modules/mod_headers.so",
        "LoadModule mpm_event_module modules/mod_mpm_event.so",
      ],
    ],
    [
      "a virtual host file with its own Listen and a module",
      [
        "LoadModule ssl_module modules/mod_ssl.so",
        "Listen 8443",
        "<VirtualHost *:8443>",
        "  ServerName a.example",
        "</VirtualHost>",
      ],
    ],
  ])("takes %s for a part, though it is no fragment", (_, lines) => {
    const { model } = build(conf(...lines));
    expect(model.isFragment).toBe(false);
    expect(model.wholeConfig).toBe(false);
  });

  it("does not count a ServerRoot line the server never reads", () => {
    const skipped = build(
      conf(
        "LoadModule headers_module modules/mod_headers.so",
        "<IfModule !mod_headers.c>",
        "  ServerRoot /usr/local/apache2",
        "</IfModule>",
      ),
    );
    expect(skipped.model.wholeConfig).toBe(false);
    const inMacro = build(
      conf("<Macro Base>", "  ServerRoot /usr/local/apache2", "</Macro>"),
    );
    expect(inMacro.model.wholeConfig).toBe(false);
  });

  it("is never a whole configuration when linted as a .htaccess file", () => {
    const text = conf("ServerRoot /usr/local/apache2");
    expect(build(text, { fileKind: "htaccess" }).model.wholeConfig).toBe(false);
    expect(
      build(text, { fileKind: "htaccess", wholeConfig: true }).model
        .wholeConfig,
    ).toBe(true);
  });

  it("is partly unknown with an Include line, which is not followed", () => {
    const { model, d } = build(
      conf(
        "ServerRoot /usr/local/apache2",
        "Listen 80",
        "IncludeOptional conf.d/*.conf",
      ),
    );
    expect(model.isFragment).toBe(false);
    expect(model.wholeConfig).toBe(false);
    expect(model.includes).toEqual([d("IncludeOptional")]);
  });

  it("does not count an Include the server skips", () => {
    const { model } = build(
      conf(
        "ServerRoot /usr/local/apache2",
        "LoadModule headers_module modules/mod_headers.so",
        "<IfModule !mod_headers.c>",
        "  Include conf/extra.conf",
        "</IfModule>",
      ),
    );
    expect(model.includes).toEqual([]);
    expect(model.wholeConfig).toBe(true);
  });

  it("lets options.wholeConfig decide either way", () => {
    expect(
      build(conf("ServerName a"), { wholeConfig: true }).model.wholeConfig,
    ).toBe(true);
    expect(
      build(conf("ServerRoot /usr/local/apache2"), { wholeConfig: false }).model
        .wholeConfig,
    ).toBe(false);
    // The fragment fact itself does not change.
    expect(
      build(conf("ServerName a"), { wholeConfig: true }).model.isFragment,
    ).toBe(true);
  });

  it("carries the file kind", () => {
    expect(build(conf("ServerName a")).model.fileKind).toBe("server");
    expect(
      build(conf("Options +Indexes"), { fileKind: "htaccess" }).model.fileKind,
    ).toBe("htaccess");
  });
});

describe("virtual hosts and Listen lines", () => {
  it("describes each virtual host", () => {
    // httpd -t accepts all of these addresses on one line.
    const { model, s, d } = build(
      conf(
        "<VirtualHost *:80 _default_:81 [::1]:82 127.0.0.1 example.com:* *>",
        "  ServerName first.example",
        "  <IfModule mod_alias.c>",
        "    ServerName https://WWW.Example.com:443",
        "  </IfModule>",
        "  ServerAlias a.example *.B.example",
        "  ServerAlias c.example",
        '  <Directory "/srv/www">',
        "    ServerName ignored.example",
        "  </Directory>",
        "</VirtualHost>",
        "<VirtualHost {{address}}:443>",
        "</VirtualHost>",
      ),
      { assumeModulesLoaded: true },
    );
    expect(model.virtualHosts).toHaveLength(2);
    const first = model.virtualHosts[0]!;
    expect(first.section).toBe(s("VirtualHost", 0));
    expect(first.addresses.map((a) => [a.host, a.port])).toEqual([
      ["*", 80],
      ["_default_", 81],
      ["::1", 82],
      ["127.0.0.1", null],
      ["example.com", "*"],
      ["*", null],
    ]);
    expect(first.addressesUncertain).toBe(false);
    expect(first.serverNameDirective).toBe(d("ServerName", 1));
    expect(first.serverName).toEqual({
      scheme: "https",
      host: "www.example.com",
      port: 443,
    });
    expect(first.aliases).toEqual(["a.example", "*.b.example", "c.example"]);

    const second = model.virtualHost(s("VirtualHost", 1))!;
    expect(second.addresses).toEqual([]);
    expect(second.addressesUncertain).toBe(true);
    expect(second.serverName).toBeNull();
    expect(second.serverNameDirective).toBeNull();
  });

  it("lists the Listen lines", () => {
    const { model } = build(
      conf("Listen 80", "Listen 192.0.2.10:8443 https", "Listen {{port}}"),
    );
    expect(
      model.listens.map((l) => [l.address.host, l.port, l.effectiveProtocol]),
    ).toEqual([
      [null, 80, "http"],
      ["192.0.2.10", 8443, "https"],
    ]);
  });
});

describe("parsed lines", () => {
  it("parses a line once and keeps the result", () => {
    const { model, d } = build(
      conf(
        'Header set X "%{A}e"',
        "RewriteRule ^ - [E=A:1]",
        "RewriteCond %{ENV:A} =1",
        "SetEnvIf Host . A",
        "CustomLog logs/a.log common",
        "Require all granted",
      ),
    );
    expect(model.headerLine(d("Header"))?.name).toBe("X");
    expect(model.headerLine(d("Header"))).toBe(model.headerLine(d("Header")));
    expect(model.headerLine(d("SetEnvIf"))).toBeNull();
    expect(model.rewriteRule(d("RewriteRule"))?.env[0]?.name).toBe("A");
    expect(model.rewriteRule(d("RewriteRule"))).toBe(
      model.rewriteRule(d("RewriteRule")),
    );
    expect(model.rewriteCond(d("RewriteCond"))?.testString).toBe("%{ENV:A}");
    expect(model.setEnvIf(d("SetEnvIf"))?.variables[0]?.name).toBe("A");
    expect(model.customLog(d("CustomLog"))?.nickname).toBe("common");
    expect(model.require(d("Require"))?.provider).toBe("all");
  });
});

describe("the model as a whole", () => {
  it("does no work until a question is asked", () => {
    const document = parse(conf("Header set X y"));
    let lookups = 0;
    const real = testCatalog();
    const counting = {
      ...real,
      directive: (name: string, section?: boolean) => {
        lookups++;
        return real.directive(name, section);
      },
      definitions: (name: string) => {
        lookups++;
        return real.definitions(name);
      },
      module: (key: string) => {
        lookups++;
        return real.module(key);
      },
    };
    const model = analyze(document, counting, {});
    expect(lookups).toBe(0);
    expect(model.document).toBe(document);
    expect(model.catalog).toBe(counting);
    expect(model.isFragment).toBe(true);
  });

  it("gives the same objects on every call", () => {
    const { model, d } = build(conf("SetEnv A 1", 'Header set X "%{A}e"'));
    expect(model.env).toBe(model.env);
    expect(model.modules).toBe(model.modules);
    expect(model.scope).toBe(model.scope);
    expect(model.context(d("Header"))).toBe(model.context(d("SetEnv")));
    expect(model.optionsAt(d("Header"))).toBe(model.optionsAt(d("SetEnv")));
  });

  it("handles an empty file", () => {
    const { model } = build("");
    expect(model.virtualHosts).toEqual([]);
    expect(model.env.readers).toEqual([]);
    expect(model.modules.loadLines).toEqual([]);
    expect(model.directives("Header")).toEqual([]);
  });

  it("stays fast on a 5,000-line file", () => {
    const lines: string[] = [
      "LoadModule headers_module modules/mod_headers.so",
    ];
    for (let i = 0; i < 250; i++) {
      lines.push(
        `<VirtualHost *:${8000 + i}>`,
        `  ServerName site${i}.example.com`,
        `  SetEnvIf Host . SITE_${i}=1`,
        `  <Directory "/srv/www/site${i}">`,
        "    Options +Includes",
        `    Header set X-Site "%{SITE_${i}}e"`,
        "    RewriteEngine On",
        "    RewriteCond %{ENV:UNIQUE_ID} .",
        `    RewriteRule ^ - [E=REQ_${i}:1]`,
        "    <IfModule mod_headers.c>",
        `      Header set X-Req "%{REQ_${i}}e" env=REQ_${i}`,
        "    </IfModule>",
        "  </Directory>",
        `  <Directory "/srv/www/site${i}/app">`,
        "    Options -Includes",
        "    Require env ALLOWED",
        "  </Directory>",
        "  CustomLog logs/access.log combined",
        "</VirtualHost>",
        "",
      );
    }
    const text = conf(...lines);
    expect(text.split("\n").length).toBeGreaterThan(5000);
    const document = parse(text);
    const started = cpuMs();
    const model = analyze(document, testCatalog(), {});
    let checked = 0;
    for (const reader of model.env.readers) {
      model.env.resolve(reader);
      checked++;
    }
    for (const directive of model.directives("Header", "Require")) {
      model.optionsAt(directive);
      model.allowOverrideAt(directive);
      model.directivesInScope(directive, "RewriteEngine");
      checked++;
    }
    const elapsed = cpuMs() - started;
    expect(checked).toBeGreaterThan(1500);
    // Generous: the point is to catch a quadratic blow-up, not to time the machine.
    expect(elapsed).toBeLessThan(1500);
  });
});

describe("addresses with ${NAME} filled in", () => {
  const text = conf(
    "Define PORT 8443",
    "Define ADDR 192.0.2.10",
    'Define TWO "a b"',
    "Listen ${PORT}",
    "Listen ${ADDR}:${PORT} https",
    "Listen 80",
    "<VirtualHost *:${PORT} _default_:80>",
    "</VirtualHost>",
    "<VirtualHost ${UNSET}:80>",
    "</VirtualHost>",
    "<VirtualHost ${TWO}>",
    "</VirtualHost>",
  );

  it("fills them in on hostAddresses and leaves addresses as written", () => {
    const { model } = build(text);
    const [first, second, third] = model.virtualHosts;
    expect(first!.hostAddresses?.map((address) => address.key)).toEqual([
      "*:8443",
      "*:80",
    ]);
    // The old field keeps what the tag says.
    expect(first!.addresses.map((address) => address.port)).toEqual([null, 80]);
    expect(second!.hostAddresses).toBeNull();
    // A value with a space would turn one address into two.
    expect(third!.hostAddresses).toBeNull();
  });

  it("gives the Listen lines as the server reads them", () => {
    const { model, d } = build(text);
    expect(model.listenFacts.complete).toBe(true);
    expect(
      model.listenFacts.lines.map((line) => [
        line.host,
        line.port,
        line.protocol,
      ]),
    ).toEqual([
      [null, 8443, "http"],
      ["192.0.2.10", 8443, "https"],
      [null, 80, "http"],
    ]);
    expect(model.listenFacts.lines[0]!.directive).toBe(d("Listen", 0));
    // The old list is as it was: three lines, the port not filled in.
    expect(model.listens).toHaveLength(3);
  });

  it("says when a Listen line cannot be read", () => {
    const { model } = build(
      conf("Listen 80", "Listen ${UNSET}", "Listen {{port}}"),
    );
    expect(model.listenFacts.complete).toBe(false);
    expect(model.listenFacts.lines.map((line) => line.port)).toEqual([80]);
  });

  it("leaves out a Listen line the server skips", () => {
    const { model } = build(
      conf(
        "Listen 80",
        "<IfDefine !X>",
        "</IfDefine>",
        "<IfVersion < 2.4>",
        "  Listen 81",
        "</IfVersion>",
      ),
    );
    expect(model.listenFacts.lines.map((line) => line.port)).toEqual([80]);
  });

  it("answers finalValue with the Define lines above the node only", () => {
    const { model, d } = build(
      conf(
        "Listen ${PORT}",
        "Define PORT 8080",
        "Listen ${PORT}",
        "Listen {{p}}",
      ),
    );
    expect(model.finalValue(d("Listen", 0).args[0], d("Listen", 0))).toBeNull();
    expect(model.finalValue(d("Listen", 1).args[0], d("Listen", 1))).toBe(
      "8080",
    );
    expect(model.finalValue(d("Listen", 2).args[0], d("Listen", 2))).toBeNull();
    expect(model.finalValue(undefined, d("Listen", 0))).toBeNull();
    expect(model.finalValue(d("Define").args[0], d("Define"))).toBe("PORT");
  });

  it("answers null for an argument whose quote is never closed", () => {
    const { model, d } = build(conf('Listen "8080', 'ServerName "a.example"'));
    const listen = d("Listen");
    expect(listen.args[0]).toMatchObject({ value: "8080", closed: false });
    expect(model.finalValue(listen.args[0], listen)).toBeNull();
    expect(model.listenFacts).toEqual({ lines: [], complete: false });
    const name = d("ServerName");
    expect(model.finalValue(name.args[0], name)).toBe("a.example");
  });

  it("answers null for a value that holds {{ when template tags are switched off", () => {
    const listens = conf(
      "Listen {{port}}",
      "Listen 127.0.0.1:{{port",
      "Listen 80",
    );
    const off = parse(listens, { templates: false });
    const model = analyze(off, testCatalog(), {});
    const [first, second, third] = model.directives("Listen");
    // The parser did not mark the word, so only the model can tell.
    expect(first!.args[0]).toMatchObject({
      value: "{{port}}",
      templated: false,
    });
    expect(model.finalValue(first!.args[0], first!)).toBeNull();
    expect(model.finalValue(second!.args[0], second!)).toBeNull();
    expect(model.finalValue(third!.args[0], third!)).toBe("80");
    expect(model.listenFacts.complete).toBe(false);
    expect(model.listenFacts.lines.map((line) => line.port)).toEqual([80]);
  });

  it("answers null for a ${NAME} whose Define value holds a quote", () => {
    // Measured: after 'Define V a"b', 'ServerName "${V}"' is refused with
    // "ServerName takes one argument": the quote from the value ends the word.
    const { model, d } = build(
      conf(
        'Define DOUBLE a"b',
        "Define SINGLE a'b",
        "Define PLAIN ab",
        'ServerName "${DOUBLE}"',
        "ServerName x${SINGLE}",
        "ServerName ${PLAIN}.example",
      ),
    );
    expect(model.defines.valueAt("DOUBLE", d("ServerName")).value).toBe('a"b');
    const value = (n: number): string | null =>
      model.finalValue(d("ServerName", n).args[0], d("ServerName", n));
    expect(value(0)).toBeNull();
    expect(value(1)).toBeNull();
    expect(value(2)).toBe("ab.example");
  });

  it("reads a LoadModule line with such a word as uncertain", () => {
    const { model } = build(
      conf(
        'Define M headers"_module',
        "LoadModule ${M} modules/mod_headers.so",
        'LoadModule "rewrite_module modules/mod_rewrite.so',
      ),
    );
    expect(model.modules.loadLines).toMatchObject([
      { identifier: null, uncertain: true },
      { identifier: null, uncertain: true },
    ]);
    expect(model.modules.isLoaded("headers_module")).toBe("unknown");
  });
});

describe("the added whole-file facts", () => {
  it("lists every node once, parents before children", () => {
    const { model, document, s, d } = build(
      conf(
        "# note",
        "<VirtualHost *:80>",
        '  <Directory "/srv/www">',
        "    Header set A b",
        "  </Directory>",
        "  ServerName a.example",
        "</VirtualHost>",
        "Listen 80",
      ),
    );
    expect(model.nodes).toEqual([
      document.nodes[0],
      s("VirtualHost"),
      s("Directory"),
      d("Header"),
      d("ServerName"),
      d("Listen"),
    ]);
    expect(model.nodes).toBe(model.nodes);
  });

  it("takes the target version from the option, else the release line of the catalog", () => {
    const named = build(conf("Listen 80"), { serverVersion: "2.4.41" }).model
      .serverVersion;
    expect(named).toMatchObject({
      text: "2.4.41",
      patch: 41,
      source: "option",
    });
    expect(named.atLeast("2.4.41")).toBe("yes");
    expect(named.atLeast("2.4.47")).toBe("no");

    // The test catalog says 2.4.0; the server may be any 2.4 release.
    const guessed = build(conf("Listen 80")).model.serverVersion;
    expect(guessed).toMatchObject({
      text: "2.4",
      patch: null,
      source: "catalog",
    });
    expect(guessed.atLeast("2.4")).toBe("yes");
    expect(guessed.atLeast("2.4.47")).toBe("unknown");
    expect(guessed.atLeast("2.6")).toBe("no");

    const bad = build(conf("Listen 80"), { serverVersion: "latest" }).model
      .serverVersion;
    expect(bad.source).toBe("catalog");
  });

  it("places a part of a continued argument with rangeIn", () => {
    const text = 'Header set X-Id "one \\\ntwo %{V}e"\n';
    const { model, d } = build(text);
    const argument = d("Header").args[2]!;
    const range = model.rangeIn(argument, 8, 13);
    expect(text.slice(range.start.offset, range.end.offset)).toBe("%{V}e");
    expect(model.exactRangeIn(argument, 8, 13)).toEqual(range);
  });

  it("forwards nearestInScope and coverOf", () => {
    const { model, d, s } = build(
      conf(
        "RewriteEngine Off",
        '<Directory "/srv/www">',
        "  RewriteEngine On",
        "</Directory>",
        '<Directory "/srv/www/app">',
        "  RewriteRule ^a$ b",
        "</Directory>",
      ),
    );
    expect(
      model.nearestInScope(d("RewriteRule"), "RewriteEngine"),
    ).toMatchObject({ directive: d("RewriteEngine", 1), level: "directory" });
    expect(
      model.coverOf(d("RewriteRule"))?.sections.map((info) => info.section),
    ).toEqual([s("Directory", 0), s("Directory", 1)]);
    expect(model.coverOf(d("RewriteEngine", 0))).toBeNull();
  });
});
