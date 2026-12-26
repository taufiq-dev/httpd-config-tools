import { describe, expect, it } from "vitest";
import { firstWord } from "./structure.ts";
import { build, conf } from "./test-support.ts";

describe("firstWord", () => {
  it("reads a bare word, a quoted word, and nothing", () => {
    expect(firstWord("mod_headers.c anything")).toBe("mod_headers.c");
    expect(firstWord('  "mod headers.c" x')).toBe("mod headers.c");
    expect(firstWord("'a b'")).toBe("a b");
    expect(firstWord("   ")).toBeNull();
  });

  it("undoes an escaped quote inside quotes", () => {
    expect(firstWord('"a\\"b" c')).toBe('a"b');
  });
});

describe("section kinds", () => {
  it("classifies each section of a file", () => {
    const { model, s } = build(
      conf(
        "<VirtualHost *:80>",
        '  <Directory "/srv/www/">',
        "    <Limit GET POST>",
        "    </Limit>",
        "    <RequireAll>",
        "    </RequireAll>",
        "  </Directory>",
        "  <MDomainSet example.com>",
        "  </MDomainSet>",
        "  <Whatever x>",
        "  </Whatever>",
        "</VirtualHost>",
        "<Macro Site $name $root>",
        "</Macro>",
        "<AuthnProviderAlias file one>",
        "</AuthnProviderAlias>",
        "<LuaHookFixups>",
        "</LuaHookFixups>",
        "<Perl>",
        "</Perl>",
      ),
    );
    expect(model.section(s("VirtualHost")).kind).toBe("virtual-host");
    expect(model.section(s("Directory"))).toMatchObject({
      kind: "directory-like",
      which: "Directory",
      regex: false,
      rawPath: "/srv/www/",
      path: "/srv/www",
      plainDirectory: true,
      wildcard: false,
    });
    const limit = model.section(s("Limit"));
    expect(limit).toMatchObject({ kind: "limit", except: false });
    expect(limit.kind === "limit" && limit.methods.map((m) => m.value)).toEqual(
      ["GET", "POST"],
    );
    expect(model.section(s("RequireAll"))).toMatchObject({
      kind: "require",
      which: "RequireAll",
    });
    expect(model.section(s("MDomainSet"))).toMatchObject({
      kind: "other",
      name: "MDomainSet",
    });
    expect(model.section(s("Whatever"))).toMatchObject({
      kind: "unknown",
      name: "Whatever",
    });
    expect(model.section(s("Macro"))).toMatchObject({
      kind: "macro",
      macroName: "Site",
      parameters: ["$name", "$root"],
    });
    expect(model.section(s("AuthnProviderAlias")).kind).toBe("provider-alias");
    expect(model.section(s("LuaHookFixups")).kind).toBe("raw");
    expect(model.section(s("Perl")).kind).toBe("raw");
  });

  it("takes a raw body from the catalog for a name it does not list itself", () => {
    const { model, s } = build(conf("<LuaHookFixups>", "</LuaHookFixups>"));
    expect(model.section(s("LuaHookFixups")).kind).toBe("raw");
  });

  it("reads the ~ form as a regex", () => {
    const { model, s } = build(
      conf(
        '<Directory ~ "^/srv/www/[a-z]+">',
        "</Directory>",
        '<Files ~ "\\.bak$">',
        "</Files>",
      ),
    );
    expect(model.section(s("Directory"))).toMatchObject({
      regex: true,
      plainDirectory: false,
      rawPath: "^/srv/www/[a-z]+",
      wildcard: false,
    });
    expect(model.section(s("Files"))).toMatchObject({
      regex: true,
      rawPath: "\\.bak$",
    });
  });

  it("flags shell wildcards in a plain path", () => {
    const { model, s } = build(
      conf('<Directory "/home/*/public_html">', "</Directory>"),
    );
    expect(model.section(s("Directory"))).toMatchObject({
      wildcard: true,
      plainDirectory: true,
      path: "/home/*/public_html",
    });
  });

  it("replaces ${...} in a path when the value is known, and gives null when not", () => {
    const { model, s } = build(
      conf(
        "Define ROOT /srv/www",
        '<Directory "${ROOT}/app">',
        "</Directory>",
        '<Directory "${OTHER}/app">',
        "</Directory>",
        "<Directory {{root}}>",
        "</Directory>",
      ),
    );
    expect(model.section(s("Directory", 0))).toMatchObject({
      path: "/srv/www/app",
    });
    expect(model.section(s("Directory", 1))).toMatchObject({
      path: null,
      rawPath: "${OTHER}/app",
    });
    expect(model.section(s("Directory", 2))).toMatchObject({ path: null });
  });

  it("gives <If> its expression and no path", () => {
    const { model, s } = build(
      conf("<If \"%{HTTPS} == 'on'\">", "</If>", "<Else>", "</Else>"),
    );
    expect(model.section(s("If"))).toMatchObject({
      which: "If",
      target: "expression",
      rawPath: "%{HTTPS} == 'on'",
      path: null,
    });
    expect(model.section(s("Else"))).toMatchObject({
      which: "Else",
      pathArg: null,
    });
  });
});

describe("node context", () => {
  it("looks through conditionals", () => {
    const { model, d, s } = build(
      conf(
        "<VirtualHost *:80>",
        "  <IfModule mod_headers.c>",
        "    Header set X-A b",
        "  </IfModule>",
        "</VirtualHost>",
      ),
      { assumeModulesLoaded: true },
    );
    const context = model.context(d("Header"));
    expect(context.virtualHost).toBe(s("VirtualHost"));
    expect(context.perDirectory).toBe(false);
    expect(context.directories).toEqual([]);
    expect(context.scope).toBe(s("VirtualHost"));
    expect(context.container?.kind).toBe("virtual-host");
    expect(context.conditionals.map((c) => c.which)).toEqual(["IfModule"]);
    expect(context.checked).toBe(true);
  });

  it("is server level at the top of a server config", () => {
    const { model, d } = build(conf("ServerName a.example"));
    expect(model.context(d("ServerName"))).toMatchObject({
      fileKind: "server",
      virtualHost: null,
      perDirectory: false,
      scope: null,
      container: null,
      live: "yes",
      checked: true,
      inMacro: false,
      inRawBody: false,
    });
  });

  it("is per-directory everywhere in a .htaccess", () => {
    const { model, d } = build(conf("Header set X y"), {
      fileKind: "htaccess",
    });
    expect(model.context(d("Header"))).toMatchObject({
      fileKind: "htaccess",
      perDirectory: true,
      scope: null,
    });
  });

  it("lists the directory-like sections outermost first", () => {
    const { model, d, s } = build(
      conf(
        "<VirtualHost *:80>",
        '  <Directory "/srv/www">',
        '    <Files "a.html">',
        '      <If "true">',
        "        Header set X y",
        "      </If>",
        "    </Files>",
        "  </Directory>",
        "</VirtualHost>",
      ),
    );
    const context = model.context(d("Header"));
    expect(context.directories.map((info) => info.which)).toEqual([
      "Directory",
      "Files",
      "If",
    ]);
    expect(context.perDirectory).toBe(true);
    expect(context.scope).toBe(s("If"));
    expect(context.virtualHost).toBe(s("VirtualHost"));
  });

  it("gives the context of a section itself and of its body", () => {
    const { model, s } = build(conf('<Directory "/srv/www">', "</Directory>"));
    expect(model.context(s("Directory")).perDirectory).toBe(false);
    expect(model.inside(s("Directory")).perDirectory).toBe(true);
    expect(model.inside(null).perDirectory).toBe(false);
  });

  it("names the Limit, Require containers, provider alias and proxy around a node", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/www">',
        "  <LimitExcept GET>",
        "    <RequireAll>",
        "      <RequireAny>",
        "        Require all granted",
        "      </RequireAny>",
        "    </RequireAll>",
        "  </LimitExcept>",
        "</Directory>",
        "<AuthnProviderAlias file one>",
        "  AuthUserFile /srv/users",
        "</AuthnProviderAlias>",
        '<Proxy "balancer://app">',
        "  BalancerMember http://127.0.0.1:8080",
        "</Proxy>",
      ),
    );
    const require = model.context(d("Require"));
    expect(require.limit).toMatchObject({ except: true });
    expect(require.requireContainers.map((r) => r.which)).toEqual([
      "RequireAny",
      "RequireAll",
    ]);
    expect(require.container).toMatchObject({
      kind: "require",
      which: "RequireAny",
    });
    // Limit and Require containers do not make a new scope.
    expect(require.directories.map((info) => info.which)).toEqual([
      "Directory",
    ]);
    expect(model.context(d("AuthUserFile")).providerAlias?.which).toBe(
      "AuthnProviderAlias",
    );
    expect(model.context(d("BalancerMember")).inProxy).toBe(true);
    expect(model.context(d("Require")).inProxy).toBe(false);
  });

  it("does not check a Macro body", () => {
    const { model, d } = build(
      conf(
        "<Macro Site $name>",
        "  ServerName $name",
        "</Macro>",
        "Use Site a.example",
      ),
    );
    expect(model.context(d("ServerName"))).toMatchObject({
      inMacro: true,
      checked: false,
    });
    expect(model.context(d("Use")).checked).toBe(true);
    // Lines in a macro body are not in the index of lines the server reads.
    expect(model.directives("ServerName")).toEqual([]);
    expect(model.everyDirective("ServerName")).toHaveLength(1);
  });

  it("does not check a raw body", () => {
    const { model, s } = build(
      conf(
        "<LuaHookFixups>",
        "  local x = 1",
        "</LuaHookFixups>",
        "<Perl>",
        "</Perl>",
      ),
    );
    expect(model.inside(s("LuaHookFixups"))).toMatchObject({
      inRawBody: true,
      checked: false,
    });
    expect(model.inside(s("Perl"))).toMatchObject({
      inRawBody: true,
      checked: false,
    });
    expect(model.context(s("Perl"))).toMatchObject({
      inRawBody: false,
      checked: true,
    });
  });

  it("does not check the body of a conditional that is known false", () => {
    const { model, d } = build(
      conf(
        "LoadModule headers_module modules/mod_headers.so",
        "<IfModule !mod_headers.c>",
        "  Header set X y",
        "</IfModule>",
        "<IfModule mod_headers.c>",
        "  Header set X z",
        "</IfModule>",
        "<IfDefine MAYBE>",
        "  Header set X w",
        "</IfDefine>",
      ),
    );
    expect(model.context(d("Header", 0))).toMatchObject({
      live: "no",
      checked: false,
    });
    expect(model.context(d("Header", 1))).toMatchObject({
      live: "yes",
      checked: true,
    });
    expect(model.context(d("Header", 2))).toMatchObject({
      live: "unknown",
      checked: true,
    });
    expect(model.directives("Header")).toEqual([
      d("Header", 1),
      d("Header", 2),
    ]);
  });

  it("carries a false outer conditional into inner ones", () => {
    const { model, d } = build(
      conf(
        "LoadModule headers_module modules/mod_headers.so",
        "<IfModule !mod_headers.c>",
        "  <IfModule mod_headers.c>",
        "    Header set X y",
        "  </IfModule>",
        "</IfModule>",
      ),
    );
    expect(model.context(d("Header")).live).toBe("no");
  });
});

/** The state of one `<IfVersion>` tag, and whether the line in its body is read. */
const ifVersionState = (tag: string, serverVersion?: string) => {
  const { model, s, d } = build(
    conf(tag, "  Header set X-A b", "</IfVersion>"),
    serverVersion === undefined ? {} : { serverVersion },
  );
  const info = model.section(s("IfVersion"));
  if (info.kind !== "conditional") throw new Error("not a condition");
  return { info, live: model.context(d("Header")).live };
};

describe("conditions decided while reading", () => {
  it("decides <IfDefine> by the Define lines above it", () => {
    // Measured: "<IfDefine LATER> Bogus </IfDefine>" followed by "Define LATER" passes;
    // the same after the Define fails with "Invalid command 'Bogus'".
    const { model, s } = build(
      conf(
        "<IfDefine LATER>",
        "</IfDefine>",
        "Define LATER",
        "<IfDefine LATER>",
        "</IfDefine>",
        "<IfDefine !LATER>",
        "</IfDefine>",
        "UnDefine LATER",
        "<IfDefine LATER>",
        "</IfDefine>",
      ),
    );
    const state = (n: number) => {
      const info = model.section(s("IfDefine", n));
      return info.kind === "conditional" ? info.state : null;
    };
    // Before the Define the name may still come from -D.
    expect(state(0)).toBe("unknown");
    expect(state(1)).toBe("yes");
    expect(state(2)).toBe("no");
    expect(state(3)).toBe("no");
  });

  it("reads <IfDefine> like <IfModule>: first word, quotes, a space after the !", () => {
    // httpd -t after "Define X": "<IfDefine ! X>" is skipped; "<IfDefine X extra>"
    // and "<IfDefine "X">" are read; "<IfDefine x>" is not (names have case).
    const { model, s } = build(
      conf(
        "Define X",
        "<IfDefine ! X>",
        "</IfDefine>",
        "<IfDefine X extra>",
        "</IfDefine>",
        '<IfDefine "X">',
        "</IfDefine>",
        "<IfDefine x>",
        "</IfDefine>",
      ),
    );
    const info = (n: number) => model.section(s("IfDefine", n));
    expect(info(0)).toMatchObject({ negated: true, test: "X", state: "no" });
    expect(info(1)).toMatchObject({ negated: false, test: "X", state: "yes" });
    expect(info(2)).toMatchObject({ negated: false, test: "X", state: "yes" });
    expect(info(3)).toMatchObject({ test: "x", state: "unknown" });
  });

  it("decides <IfDirective> and <IfSection> by the modules loaded so far", () => {
    // Measured: "<IfDirective header>" (lower case) is true after the LoadModule line
    // and false before it; "<IfSection VirtualHost>" true, "<IfSection <VirtualHost>>" false.
    const { model, s } = build(
      conf(
        "<IfDirective header>",
        "</IfDirective>",
        "LoadModule headers_module modules/mod_headers.so",
        "<IfDirective header>",
        "</IfDirective>",
        "<IfDirective !header>",
        "</IfDirective>",
        "<IfSection VirtualHost>",
        "</IfSection>",
        "<IfSection <VirtualHost>>",
        "</IfSection>",
        "<IfDirective NoSuchThing>",
        "</IfDirective>",
        "<IfSection Header>",
        "</IfSection>",
      ),
    );
    const info = (name: string, n: number) => {
      const found = model.section(s(name, n));
      if (found.kind !== "conditional") throw new Error("not a conditional");
      return found;
    };
    expect(info("IfDirective", 0).state).toBe("no");
    expect(info("IfDirective", 1).state).toBe("yes");
    expect(info("IfDirective", 2)).toMatchObject({
      state: "no",
      negated: true,
      test: "header",
    });
    expect(info("IfSection", 0).state).toBe("yes");
    expect(info("IfSection", 1).state).toBe("no");
    // A name the catalog does not have may come from a module it does not know.
    expect(info("IfDirective", 3).state).toBe("unknown");
    // Header is a directive, not a section.
    expect(info("IfSection", 2).state).toBe("unknown");
  });

  it("skips <IfDefine>, <IfDirective>, <IfSection> and <IfFile> with a quoted !name", () => {
    // httpd 2.4.67 skips each of these bodies, and reads each under a "!"
    // in front of the quote. Inside quotes the "!" is part of the name.
    const tests: [name: string, quoted: string, plain: string][] = [
      ["IfDefine", '"!NOSUCH"', "!NOSUCH"],
      ["IfDirective", '"!Header"', "!Header"],
      ["IfSection", '"!VirtualHost"', "!VirtualHost"],
      ["IfFile", '"!/srv/www/flag"', "!/srv/www/flag"],
    ];
    for (const [name, quoted, plain] of tests) {
      const { model, s, d } = build(
        conf(
          "LoadModule headers_module modules/mod_headers.so",
          `<${name} ${quoted}>`,
          "  Header set A b",
          `</${name}>`,
          `<${name} !${quoted}>`,
          `</${name}>`,
          `<${name} !${plain}>`,
          `</${name}>`,
        ),
      );
      expect(model.section(s(name, 0))).toMatchObject({
        negated: false,
        state: "no",
      });
      expect(model.context(d("Header")).live).toBe("no");
      expect(model.section(s(name, 1))).toMatchObject({ state: "yes" });
      expect(model.section(s(name, 2))).toMatchObject({ state: "yes" });
    }
    // The test is the name with its "!".
    const { model, s } = build(conf('<IfDefine "!X">', "</IfDefine>"));
    expect(model.section(s("IfDefine"))).toMatchObject({ test: "!X" });
  });

  it('reads <IfDefine "!NAME"> when a Define line gives that very name', () => {
    // Measured: after "Define !FOO 1" the body of <IfDefine "!FOO"> is read.
    const { model, s } = build(
      conf(
        'Define "!FOO" 1',
        '<IfDefine "!FOO">',
        "</IfDefine>",
        '<IfDefine !"!FOO">',
        "</IfDefine>",
      ),
    );
    expect(model.section(s("IfDefine", 0))).toMatchObject({ state: "yes" });
    expect(model.section(s("IfDefine", 1))).toMatchObject({ state: "no" });
    const known = build(conf('<IfDefine "!FOO">', "</IfDefine>"), {
      knownDefines: ["!FOO"],
    });
    expect(known.model.section(known.s("IfDefine"))).toMatchObject({
      state: "yes",
    });
  });

  it("leaves <IfFile> unknown", () => {
    const { model, s } = build(conf('<IfFile "/srv/www/flag">', "</IfFile>"));
    expect(model.section(s("IfFile"))).toMatchObject({
      kind: "conditional",
      state: "unknown",
      version: null,
    });
  });

  describe("<IfVersion>", () => {
    it("is decided against options.serverVersion", () => {
      expect(ifVersionState("<IfVersion >= 2.4.50>", "2.4.58")).toMatchObject({
        info: { state: "yes" },
        live: "yes",
      });
      expect(ifVersionState("<IfVersion >= 2.4.50>", "2.4.41")).toMatchObject({
        info: { state: "no" },
        live: "no",
      });
      expect(ifVersionState("<IfVersion !>= 2.4.50>", "2.4.41").live).toBe(
        "yes",
      );
      expect(ifVersionState("<IfVersion < 2.4>", "2.4.41").live).toBe("no");
    });

    it("knows only the release line without the option", () => {
      // The test catalog is for 2.4.0, but the server may be any 2.4 release.
      expect(ifVersionState("<IfVersion >= 2.4>").live).toBe("yes");
      expect(ifVersionState("<IfVersion < 2.4>").live).toBe("no");
      expect(ifVersionState("<IfVersion >= 2.4.50>").live).toBe("unknown");
      expect(ifVersionState("<IfVersion = 2.4.0>").live).toBe("unknown");
    });

    it("counts a missing part of the version as 0, as mod_version does", () => {
      // Checked with httpd -t on 2.4.67: "> 2.4" is true, "= 2.4" is false.
      expect(ifVersionState("<IfVersion > 2.4>", "2.4.67").live).toBe("yes");
      expect(ifVersionState("<IfVersion = 2.4>", "2.4.67").live).toBe("no");
      expect(ifVersionState("<IfVersion 2.4>", "2.4.67").live).toBe("no");
      expect(ifVersionState("<IfVersion == 2.4.67>", "2.4.67").live).toBe(
        "yes",
      );
    });

    it("matches a regular expression against the full version", () => {
      expect(ifVersionState("<IfVersion ~ ^2\\.4\\.6>", "2.4.67").live).toBe(
        "yes",
      );
      expect(ifVersionState("<IfVersion = /^2\\.2/>", "2.4.67").live).toBe(
        "no",
      );
      expect(ifVersionState("<IfVersion !~ ^2\\.2>", "2.4.67").live).toBe(
        "yes",
      );
      // Without a patch level the text to match is not known.
      expect(ifVersionState("<IfVersion ~ ^2\\.4\\.6>").live).toBe("unknown");
    });

    it("stays unknown for a tag it cannot read or the server refuses", () => {
      expect(
        ifVersionState("<IfVersion >= {{version}}>", "2.4.67"),
      ).toMatchObject({
        info: { state: "unknown", version: null },
      });
      expect(ifVersionState("<IfVersion >= ${VERSION}>", "2.4.67").live).toBe(
        "unknown",
      );
      const refused = ifVersionState("<IfVersion => 2.4>", "2.4.67");
      expect(refused.info.version).toMatchObject({ valid: false });
      expect(refused.live).toBe("unknown");
      expect(
        ifVersionState("<IfVersion >= 2.4.x>", "2.4.67").info.version,
      ).toMatchObject({ valid: false, result: "unknown" });
    });

    it("fills in ${NAME} from a Define above", () => {
      const { model, d } = build(
        conf(
          "Define MIN 2.4.50",
          "<IfVersion >= ${MIN}>",
          "  Header set X-A b",
          "</IfVersion>",
        ),
        { serverVersion: "2.4.41" },
      );
      expect(model.context(d("Header")).live).toBe("no");
    });
  });

  describe("the regex form with a quoted tilde", () => {
    it.each([
      ['<Directory "~" "^/srv/(a|b)">', "Directory", "^/srv/(a|b)"],
      ["<Directory '~' ^/srv/www>", "Directory", "^/srv/www"],
      ['<Files "~" "\\.(gif|png)$">', "Files", "\\.(gif|png)$"],
      ['<Location "~" "^/app">', "Location", "^/app"],
    ])("reads %s as a regular expression", (tag, name, pattern) => {
      const { model, s } = build(conf(tag, `</${name}>`));
      expect(model.section(s(name))).toMatchObject({
        kind: "directory-like",
        regex: true,
        plainDirectory: false,
        rawPath: pattern,
      });
    });

    it("keeps a lone tilde and a tilde inside a path as a path", () => {
      const lone = build(conf('<Directory "~">', "</Directory>"));
      expect(lone.model.section(lone.s("Directory"))).toMatchObject({
        regex: false,
        plainDirectory: true,
      });
      const inPath = build(conf('<Directory "/srv/~user">', "</Directory>"));
      expect(inPath.model.section(inPath.s("Directory"))).toMatchObject({
        regex: false,
        path: "/srv/~user",
      });
    });
  });

  it("is unknown for a templated test", () => {
    const { model, s } = build(conf("<IfDefine {{flag}}>", "</IfDefine>"));
    expect(model.section(s("IfDefine"))).toMatchObject({
      test: null,
      state: "unknown",
    });
  });
});
