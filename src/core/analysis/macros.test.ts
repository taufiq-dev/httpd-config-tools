import { describe, expect, it } from "vitest";
import { build, conf } from "./test-support.ts";

const SITE = [
  "<Macro Site $name $flag>",
  '  SetEnvIf Host "^www\\." is_www !no_www',
  "  SetEnv SITE_ROOT /srv/www",
  "  PassEnv LANG",
  "  UnsetEnv DEBUG",
  "  RewriteRule ^ - [E=FROM_RULE:1,L]",
  "  Header set X-Site $name",
  "</Macro>",
];

describe("Use lines", () => {
  it("lists the setters a macro body brings, with the names written out", () => {
    const { model, d } = build(conf(...SITE, "Use Site example on"));
    expect(model.macros.definitions.map((macro) => macro.macroName)).toEqual([
      "Site",
    ]);
    const [use] = model.macros.uses;
    expect(use).toMatchObject({
      directive: d("Use"),
      name: "Site",
      opaque: false,
      open: false,
    });
    expect(use!.macro?.section).toBe(model.macros.definitions[0]!.section);
    expect(
      use!.setters.map((setter) => [setter.kind, setter.name, setter.unset]),
    ).toEqual([
      ["SetEnvIf", "is_www", false],
      ["SetEnvIf", "no_www", true],
      ["SetEnv", "SITE_ROOT", false],
      ["PassEnv", "LANG", false],
      ["UnsetEnv", "DEBUG", true],
      ["RewriteRule", "FROM_RULE", false],
    ]);
    expect(use!.setters[0]!.key).toBe("is_www");
    expect(model.macros.use(d("Use"))).toBe(use);
    expect(model.macros.use(d("SetEnv"))).toBeUndefined();
  });

  it("finds the macro whatever the case of the name, and the last one above the line", () => {
    const { model, s } = build(
      conf(
        "<Macro Site>",
        "  SetEnv FIRST 1",
        "</Macro>",
        "<Macro SITE>",
        "  SetEnv SECOND 1",
        "</Macro>",
        "Use site",
        "<Macro Site>",
        "  SetEnv THIRD 1",
        "</Macro>",
      ),
    );
    const [use] = model.macros.uses;
    expect(use!.macro?.section).toBe(s("Macro", 1));
    expect(use!.setters.map((setter) => setter.name)).toEqual(["SECOND"]);
  });

  it("gives the lines of a body by name", () => {
    const { model } = build(conf(...SITE, "Use Site example on"));
    const [use] = model.macros.uses;
    expect(use!.lines("Header").map((line) => line.args[1]?.value)).toEqual([
      "X-Site",
    ]);
    expect(use!.lines("header", "SETENV").map((line) => line.name)).toEqual([
      "SetEnv",
      "Header",
    ]);
    expect(use!.lines("Options")).toEqual([]);
  });

  it("is opaque when a variable name is built from a parameter", () => {
    const { model } = build(
      conf(
        "<Macro Flag $flag>",
        "  SetEnv $flag 1",
        "  SetEnv FIXED 1",
        "</Macro>",
        "Use Flag debug",
      ),
    );
    const [use] = model.macros.uses;
    expect(use!.opaque).toBe(true);
    expect(use!.open).toBe(false);
    expect(use!.setters.map((setter) => setter.name)).toEqual(["FIXED"]);
  });

  it("is not opaque for a parameter in a place that names no variable", () => {
    const { model } = build(
      conf(
        "<Macro Root $path>",
        "  SetEnv SITE_ROOT $path",
        "  RewriteRule ^$path/(.*) /$1 [E=MOVED:1]",
        "</Macro>",
        "Use Root /old",
      ),
    );
    expect(model.macros.uses[0]).toMatchObject({ opaque: false });
    expect(model.macros.uses[0]!.setters.map((setter) => setter.name)).toEqual([
      "SITE_ROOT",
      "MOVED",
    ]);
  });

  it.each([
    ["a parameter among the SetEnvIf words", '  SetEnvIf Host "^a" $flags'],
    ["a parameter in the rewrite flags", "  RewriteRule ^ - [E=$flags:1]"],
    ["a template tag in a setter", "  SetEnv {{name}} 1"],
    ["an Include line", "  Include conf/$flags.conf"],
    ["a line whose name is a parameter", "  $flags On"],
    ["a setter of another module", "  SecRule ARGS x setenv:a=b"],
  ])("is opaque for %s", (_, line) => {
    const { model } = build(
      conf("<Macro M $flags>", line, "</Macro>", "Use M x"),
    );
    expect(model.macros.uses[0]!.opaque).toBe(true);
  });

  it("is opaque and open for a macro that is not in the file", () => {
    const { model } = build(conf("Use Elsewhere a b", "Use {{macro}}"));
    expect(model.macros.uses[0]).toMatchObject({
      name: "Elsewhere",
      macro: null,
      opaque: true,
      open: true,
    });
    expect(model.macros.uses[1]).toMatchObject({ name: null, macro: null });
  });

  it("follows a macro that uses another, and stops at one that uses itself", () => {
    const { model } = build(
      conf(
        "<Macro Inner>",
        "  SetEnv INNER 1",
        "</Macro>",
        "<Macro Outer>",
        "  Use Inner",
        "  SetEnv OUTER 1",
        "</Macro>",
        "<Macro Loop>",
        "  SetEnv LOOP 1",
        "  Use Loop",
        "</Macro>",
        "Use Outer",
        "Use Loop",
      ),
    );
    const [outer, loop] = model.macros.uses;
    expect(outer!.setters.map((setter) => setter.name)).toEqual([
      "INNER",
      "OUTER",
    ]);
    expect(outer!.opaque).toBe(false);
    expect(loop!.setters.map((setter) => setter.name)).toEqual(["LOOP"]);
    expect(loop!.opaque).toBe(true);
  });

  it("does not count a Use line inside a macro body as a use of the file", () => {
    const { model, d } = build(
      conf("<Macro A>", "  Use B", "</Macro>", "Use A"),
    );
    expect(model.macros.uses.map((use) => use.directive)).toEqual([
      d("Use", 1),
    ]);
  });
});

/** The Header lines of the file, without the one in the macro body. */
const header = (built: ReturnType<typeof build>, nth: number) =>
  built.d("Header", nth + 1);

describe("maySetVariable", () => {
  const config = conf(
    ...SITE,
    "<VirtualHost *:80>",
    "  Use Site example on",
    "  Header set X-A 1 env=is_www",
    '  <Directory "/srv/www">',
    "    Header set X-B 1 env=is_www",
    "  </Directory>",
    "</VirtualHost>",
    "<VirtualHost *:81>",
    "  Header set X-C 1 env=is_www",
    "</VirtualHost>",
    '<Directory "/srv/a">',
    "  Use Site a on",
    "</Directory>",
    '<Directory "/srv/b">',
    "  Header set X-D 1 env=is_www",
    "</Directory>",
    '<Directory "/srv/a/sub">',
    "  Header set X-E 1 env=is_www",
    "</Directory>",
  );

  it("is yes where a Use line of the same scope brings a setter", () => {
    const built = build(config);
    const { macros } = built.model;
    expect(macros.maySetVariable(header(built, 0), "is_www")).toBe("yes");
    expect(macros.maySetVariable(header(built, 0), "IS_WWW")).toBe("yes");
    // A section inside the host sees the host's macros too.
    expect(macros.maySetVariable(header(built, 1), "is_www")).toBe("yes");
    // A section below the one with the Use line.
    expect(macros.maySetVariable(header(built, 4), "is_www")).toBe("yes");
  });

  it("is no for another virtual host and for a sibling directory", () => {
    const built = build(config);
    const { macros } = built.model;
    expect(macros.maySetVariable(header(built, 3), "is_www")).toBe("no");
    expect(macros.usesReaching(header(built, 3))).toEqual([]);
  });

  it("is no for a name no body sets, and for one a body only removes", () => {
    const built = build(config);
    const { macros } = built.model;
    expect(macros.maySetVariable(header(built, 0), "other")).toBe("no");
    expect(macros.maySetVariable(header(built, 0), "no_www")).toBe("no");
    expect(macros.maySetVariable(header(built, 0), "DEBUG")).toBe("no");
  });

  it("is unknown when a body that reaches the node is opaque", () => {
    const { model, d } = build(
      conf(
        "<Macro Flag $flag>",
        "  SetEnv $flag 1",
        "</Macro>",
        "Use Flag debug",
        "Header set X-A 1 env=debug",
        "<VirtualHost *:80>",
        "  Header set X-B 1 env=debug",
        "</VirtualHost>",
      ),
    );
    expect(model.macros.maySetVariable(d("Header", 0), "debug")).toBe(
      "unknown",
    );
    // A main-server Use line reaches every virtual host.
    expect(model.macros.maySetVariable(d("Header", 1), "debug")).toBe(
      "unknown",
    );
  });
});

describe("mayBring and linesBrought", () => {
  it("tells whether a macro in scope brings a directive of a name", () => {
    const { model, d } = build(
      conf(
        ...SITE,
        "<VirtualHost *:80>",
        "  Use Site example on",
        "  ServerName a.example",
        "</VirtualHost>",
        "<VirtualHost *:81>",
        "  Use Elsewhere",
        "  ServerName b.example",
        "</VirtualHost>",
        "<VirtualHost *:82>",
        "  ServerName c.example",
        "</VirtualHost>",
      ),
    );
    const { macros } = model;
    expect(macros.mayBring(d("ServerName", 0), "Header")).toBe("yes");
    expect(macros.mayBring(d("ServerName", 0), "Options", "header")).toBe(
      "yes",
    );
    expect(macros.mayBring(d("ServerName", 0), "Options")).toBe("no");
    expect(macros.mayBring(d("ServerName", 1), "Options")).toBe("unknown");
    expect(macros.mayBring(d("ServerName", 2), "Header")).toBe("no");
    expect(
      macros
        .linesBrought(d("ServerName", 0), "Header")
        .map((line) => line.name),
    ).toEqual(["Header"]);
    expect(macros.linesBrought(d("ServerName", 2), "Header")).toEqual([]);
  });
});
