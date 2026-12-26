import { describe, expect, it } from "vitest";
import type { LintOptions } from "../lint.ts";
import { phaseRank, type EnvPhase } from "./env-data.ts";
import type { EnvReader, EnvResolution, SetterMatch } from "./env.ts";
import type { ConfigModel } from "./index.ts";
import { build, conf } from "./test-support.ts";

/** The resolution of the first reader of `name` in the config. */
function resolveFirst(
  lines: string[],
  name: string,
  options: LintOptions = {},
): { reader: EnvReader; resolution: EnvResolution } {
  const { model } = build(conf(...lines), options);
  const reader = model.env.readersOf(name)[0];
  if (!reader) throw new Error(`no reader of ${name}`);
  return { reader, resolution: model.env.resolve(reader) };
}

const statusOf = (lines: string[], name = "V", options: LintOptions = {}) =>
  resolveFirst(lines, name, options).resolution.status;

const inDirectory = (...lines: string[]): string[] => [
  '<Directory "/srv/www">',
  ...lines.map((line) => `  ${line}`),
  "</Directory>",
];

describe("setters", () => {
  it("lists the mod_env directives, which run in the fixups step", () => {
    const { model, d } = build(
      conf("SetEnv A one", "SetEnv B", "PassEnv C D", "UnsetEnv E"),
    );
    expect(
      model.env.setters.map((s) => [
        s.kind,
        s.name,
        s.value,
        s.unset,
        s.phase,
        s.conditional,
      ]),
    ).toEqual([
      ["SetEnv", "A", "one", false, "fixups-env", false],
      ["SetEnv", "B", null, false, "fixups-env", false],
      ["PassEnv", "C", null, false, "fixups-env", false],
      ["PassEnv", "D", null, false, "fixups-env", false],
      ["UnsetEnv", "E", null, true, "fixups-env", false],
    ]);
    expect(model.env.settersIn(d("PassEnv")).map((s) => s.name)).toEqual([
      "C",
      "D",
    ]);
    expect(model.env.settersOf("a")[0]?.directive).toBe(d("SetEnv", 0));
  });

  it("lists the SetEnvIf family: phase 1 at server level, phase 4 in a section", () => {
    const { model } = build(
      conf(
        'SetEnvIf Request_URI "\\.gif$" IMG=gif !NOLOG BARE',
        "SetEnvIfNoCase Host example SITE=1",
        'SetEnvIfExpr "%{REQUEST_URI} =~ m#^/a#" EXPR',
        "BrowserMatch bot IS_BOT",
        "BrowserMatchNoCase bot IS_BOT2",
        ...inDirectory("SetEnvIf Host . IN_DIR"),
      ),
    );
    expect(
      model.env.setters.map((s) => [
        s.kind,
        s.name,
        s.value,
        s.unset,
        s.phase,
        s.serverLevel,
      ]),
    ).toEqual([
      ["SetEnvIf", "IMG", "gif", false, "post-read-request", true],
      ["SetEnvIf", "NOLOG", null, true, "post-read-request", true],
      ["SetEnvIf", "BARE", null, false, "post-read-request", true],
      ["SetEnvIf", "SITE", "1", false, "post-read-request", true],
      ["SetEnvIf", "EXPR", null, false, "post-read-request", true],
      ["SetEnvIf", "IS_BOT", null, false, "post-read-request", true],
      ["SetEnvIf", "IS_BOT2", null, false, "post-read-request", true],
      ["SetEnvIf", "IN_DIR", null, false, "header-parser", false],
    ]);
    expect(model.env.setters.every((s) => s.conditional)).toBe(true);
  });

  it("takes a virtual host's own level as server level", () => {
    const { model } = build(
      conf(
        "<VirtualHost *:80>",
        "  SetEnvIf Host . A",
        "  RewriteRule ^ - [E=B:1]",
        "</VirtualHost>",
      ),
    );
    expect(
      model.env.setters.map((s) => [s.name, s.phase, s.serverLevel]),
    ).toEqual([
      ["A", "post-read-request", true],
      ["B", "translate-name", true],
    ]);
  });

  it("lists the E flags of RewriteRule: phase 2 at server level, phase 6 in a section", () => {
    // httpd -t accepts E=VAR:VAL, E=VAR, E=!VAR and the env= spelling.
    const text = conf(
      "RewriteRule ^ - [E=A:1,E=B,E=!C,env=D:%{ENV:UNIQUE_ID}]",
      ...inDirectory("RewriteRule ^ - [E=IN_DIR:1]"),
    );
    const { model } = build(text);
    expect(
      model.env.setters.map((s) => [s.kind, s.name, s.value, s.unset, s.phase]),
    ).toEqual([
      ["RewriteRule", "A", "1", false, "translate-name"],
      ["RewriteRule", "B", null, false, "translate-name"],
      ["RewriteRule", "C", null, true, "translate-name"],
      ["RewriteRule", "D", "%{ENV:UNIQUE_ID}", false, "translate-name"],
      ["RewriteRule", "IN_DIR", "1", false, "fixups-rewrite"],
    ]);
    const first = model.env.setters[0]!;
    expect(text.slice(first.range.start.offset, first.range.end.offset)).toBe(
      "E=A:1",
    );
  });

  it("treats everything in a .htaccess as per-directory", () => {
    const { model } = build(
      conf("SetEnvIf Host . A", "RewriteRule ^ - [E=B:1]"),
      {
        fileKind: "htaccess",
      },
    );
    expect(model.env.setters.map((s) => [s.phase, s.serverLevel])).toEqual([
      ["header-parser", false],
      ["fixups-rewrite", false],
    ]);
  });

  it("marks a per-directory rule that rewrites to another path", () => {
    const { model } = build(
      conf(
        ...inDirectory(
          "RewriteRule ^app/(.*)$ index.html [L,E=SPA:1]",
          "RewriteRule ^ - [E=KEPT:1]",
          "RewriteRule ^old$ /new [R=301,E=REDIRECTED:1]",
          "RewriteRule ^p$ http://127.0.0.1:8080/ [P,E=PROXIED:1]",
          "RewriteRule ^f$ x [F,E=FORBIDDEN:1]",
          "RewriteRule ^g$ x [G,E=GONE:1]",
          "RewriteRule ^u$ other.html [E=!UNSET]",
        ),
        "RewriteRule ^/app/(.*)$ /index.html [L,E=SERVER:1]",
      ),
    );
    expect(model.env.setters.map((s) => [s.name, s.renamedByRedirect])).toEqual(
      [
        ["SPA", true],
        ["KEPT", false],
        ["REDIRECTED", false],
        ["PROXIED", false],
        ["FORBIDDEN", false],
        ["GONE", false],
        ["UNSET", false],
        ["SERVER", false],
      ],
    );
  });

  it("marks a SetEnvIf that tests a variable by a plain name as forgeable", () => {
    // Measured: a request header named INTERNAL is read before the variable.
    const { model } = build(
      conf(
        'SetEnvIf Remote_Addr "^10\\." internal',
        "SetEnvIf internal 1 trusted",
        "SetEnvIfNoCase Host example site",
        "SetEnvIfExpr \"reqenv('internal') == '1'\" safe",
      ),
    );
    expect(model.env.setters.map((s) => [s.name, s.forgeable])).toEqual([
      ["internal", false],
      ["trusted", true],
      ["site", false],
      ["safe", false],
    ]);
  });

  it("notes a name it cannot know", () => {
    const templated = build(conf("SetEnv {{name}} x"));
    expect(templated.model.env.setters).toEqual([]);
    expect(templated.model.env.hasUnknownSetter).toBe(true);
    expect(build(conf("SetEnv A x")).model.env.hasUnknownSetter).toBe(false);
  });

  it("leaves out lines the server does not read", () => {
    const { model } = build(
      conf(
        "LoadModule env_module modules/mod_env.so",
        "<IfModule !mod_env.c>",
        "  SetEnv SKIPPED 1",
        "</IfModule>",
        "<Macro M>",
        "  SetEnv IN_MACRO 1",
        "</Macro>",
        "SetEnv READ 1",
      ),
    );
    expect(model.env.setters.map((s) => s.name)).toEqual(["READ"]);
  });
});

const kinds = (lines: string[], options: LintOptions = {}) =>
  build(conf(...lines), options).model.env.readers.map((r) => [
    r.kind,
    r.name,
    r.phase,
  ]);

it("reads %{VAR}e in Header and RequestHeader values", () => {
  expect(
    kinds([
      'Header set X-A "%{A}e"',
      'RequestHeader set X-B "%{B}e"',
      'Header set X-C "%{C}e" early',
      'RequestHeader set X-D "%{D}e" early',
      'Header edit X-E "^" "%{E}e"',
    ]),
  ).toEqual([
    ["header-format", "A", "response-headers"],
    ["header-format", "B", "fixups-request-header"],
    ["header-format", "C", "early-headers"],
    ["header-format", "D", "early-headers"],
    ["header-format", "E", "response-headers"],
  ]);
});

describe("readers", () => {
  it("does not take notes, headers, cookies or SSL lookups for the environment", () => {
    expect(
      kinds([
        'Header set X-A "%{A}s %t %D"',
        'LogFormat "%h %{ratio}n%% %{User-Agent}i %{sid}C %{B}x %{out}o" deflate',
      ]),
    ).toEqual([]);
  });

  it("reads %{VAR}e in LogFormat and CustomLog", () => {
    expect(
      kinds([
        'LogFormat "%h %{A}e" withenv',
        'CustomLog logs/a.log "%h %{B}e"',
        "CustomLog logs/b.log withenv",
      ]),
    ).toEqual([
      ["log-format", "A", "logging"],
      ["log-format", "B", "logging"],
    ]);
  });

  it("reads env= clauses, negated or not", () => {
    const { model } = build(
      conf(
        "Header set X y env=A",
        "RequestHeader set X y env=!B",
        "CustomLog logs/a.log common env=C",
        "CustomLog logs/b.log common env=!D",
      ),
    );
    expect(
      model.env.readers.map((r) => [r.kind, r.name, r.negated, r.phase]),
    ).toEqual([
      ["env-condition", "A", false, "response-headers"],
      ["env-condition", "B", true, "fixups-request-header"],
      ["env-condition", "C", false, "logging"],
      ["env-condition", "D", true, "logging"],
    ]);
  });

  it("reads the expression functions in every host, and tells them apart", () => {
    const { model } = build(
      conf(
        "<If \"reqenv('A') == '1'\">",
        "</If>",
        "<ElseIf \"%{reqenv:B} == '1'\">",
        "</ElseIf>",
        "SetEnvIfExpr \"env('C') == '1'\" X",
        "Require expr %{ENV:D} == '1'",
        "Header set X y \"expr=osenv('E') == '1'\"",
        'Header set X "expr=%{reqenv:F}"',
        "CustomLog logs/a.log common \"expr=reqenv('G') == '1'\"",
        "RewriteCond expr \"reqenv('H') == '1'\"",
        ...inDirectory("SetEnvIfExpr \"REQENV('I') == '1'\" Y"),
      ),
    );
    expect(
      model.env.readers.map((r) => [r.kind, r.name, r.phase, r.osFallback]),
    ).toEqual([
      ["reqenv", "A", "if-conditions", false],
      ["reqenv", "B", "if-conditions", false],
      ["env", "C", "post-read-request", true],
      ["env", "D", "access", true],
      ["osenv", "E", "response-headers", true],
      ["reqenv", "F", "response-headers", false],
      ["reqenv", "G", "logging", false],
      ["reqenv", "H", "translate-name", false],
      ["reqenv", "I", "header-parser", false],
    ]);
  });

  it("does not take a plain expression variable for an environment read", () => {
    // %{HTTPS} as an expression or mod_rewrite variable always works; it is not the environment.
    expect(
      kinds([
        "<If \"%{HTTPS} == 'on'\">",
        "</If>",
        "RewriteCond %{HTTPS} =on",
        "RewriteCond %{REMOTE_ADDR} ^10\\.",
        'Header set X "expr=%{REMOTE_ADDR}"',
      ]),
    ).toEqual([]);
  });

  it("reads %{ENV:VAR} in RewriteCond and RewriteRule, whatever the case of the prefix", () => {
    const text = conf(
      "RewriteCond %{ENV:A} =1",
      "RewriteCond %{env:B} =1",
      "RewriteRule ^ /x/%{Env:C} [E=COPY:%{ENV:D}]",
      ...inDirectory("RewriteCond %{ENV:E} =1"),
    );
    const { model } = build(text);
    expect(
      model.env.readers.map((r) => [r.kind, r.name, r.phase, r.osFallback]),
    ).toEqual([
      ["rewrite-env", "A", "translate-name", true],
      ["rewrite-env", "B", "translate-name", true],
      ["rewrite-env", "C", "translate-name", true],
      ["rewrite-env", "D", "translate-name", true],
      ["rewrite-env", "E", "fixups-rewrite", true],
    ]);
    const third = model.env.readers[2]!;
    expect(text.slice(third.range.start.offset, third.range.end.offset)).toBe(
      "%{Env:C}",
    );
  });

  it("reads Require env and the old Allow/Deny from env=", () => {
    const { model } = build(
      conf(
        ...inDirectory(
          "Require env A B",
          "Require not env C",
          "Allow from env=D",
          "Deny from env=!E",
          "Allow from 192.0.2.0/24",
        ),
      ),
    );
    expect(
      model.env.readers.map((r) => [
        r.kind,
        r.name,
        r.negated,
        r.phase,
        r.accessControl,
      ]),
    ).toEqual([
      ["require-env", "A", false, "access", true],
      ["require-env", "B", false, "access", true],
      ["require-env", "C", true, "access", true],
      ["access-compat-env", "D", false, "access", true],
      ["access-compat-env", "E", true, "access", true],
    ]);
  });

  it("marks the reads of Require expr as access control", () => {
    const { model } = build(conf("Require expr \"reqenv('A') == '1'\""));
    expect(model.env.readers[0]).toMatchObject({
      kind: "reqenv",
      accessControl: true,
    });
  });

  it("lists a SetEnvIf attribute as a read only when the name is used as a variable", () => {
    const { model } = build(
      conf(
        "SetEnvIf Host example site",
        "SetEnvIf site 1 chained",
        "SetEnvIf UNIQUE_ID (.+) id=$1",
        "SetEnvIf Request_URI ^/x special",
        "SetEnvIf ^X-Foo bar regex",
        "SetEnvIf Origin . has_origin",
      ),
    );
    expect(
      model.env.readers.map((r) => [r.kind, r.name, r.phase, r.forgeable]),
    ).toEqual([
      ["setenvif-attribute", "site", "post-read-request", true],
      ["setenvif-attribute", "UNIQUE_ID", "post-read-request", true],
    ]);
  });

  it("gives the place of each read", () => {
    const text = conf(
      'Header set X-Id "id=%{REQ_ID}e" env=REQ_ID',
      "<If \"-n reqenv('A')\">",
      "</If>",
    );
    const { model } = build(text);
    const slices = model.env.readers.map((r) =>
      text.slice(r.range.start.offset, r.range.end.offset),
    );
    expect(slices).toEqual(["%{REQ_ID}e", "env=REQ_ID", "reqenv('A')"]);
  });

  it("marks a read that the same line guards with env=VAR", () => {
    const { model } = build(
      conf(
        'Header set X "%{A}e" env=A',
        'Header set X "%{B}e" env=!B',
        'Header set X "%{C}e" env=OTHER',
      ),
    );
    expect(model.env.readers.map((r) => [r.kind, r.name, r.guarded])).toEqual([
      ["header-format", "A", true],
      ["env-condition", "A", false],
      ["header-format", "B", false],
      ["env-condition", "B", false],
      ["header-format", "C", false],
      ["env-condition", "OTHER", false],
    ]);
  });

  it("finds readers by name without case, and by node", () => {
    const { model, d, s } = build(
      conf(
        'Header set X "%{z_FiRsT}e"',
        "<If \"-n reqenv('Z_FIRST')\">",
        "</If>",
      ),
    );
    expect(model.env.readersOf("Z_First")).toHaveLength(2);
    expect(model.env.readersIn(d("Header"))).toHaveLength(1);
    expect(model.env.readersIn(s("If"))[0]?.node).toBe(s("If"));
  });
});

describe("timing: the measured setter and reader pairs", () => {
  it.each([
    ["server-level SetEnvIf attribute", ["SetEnv V 1", "SetEnvIf V 1 SEEN"]],
    [
      "server-level SetEnvIfExpr reqenv()",
      ["SetEnv V 1", "SetEnvIfExpr \"reqenv('V') == '1'\" SEEN"],
    ],
    [
      "server-level RewriteCond %{ENV:}",
      ["SetEnv V 1", "RewriteCond %{ENV:V} =1"],
    ],
    [
      "SetEnvIf in <Directory>, server SetEnv",
      ["SetEnv V 1", ...inDirectory("SetEnvIf V 1 SEEN")],
    ],
    [
      "SetEnvIf in <Directory>, SetEnv there",
      inDirectory("SetEnv V 1", "SetEnvIf V 1 SEEN"),
    ],
    [
      "SetEnvIfExpr in <Directory>",
      [
        "SetEnv V 1",
        ...inDirectory("SetEnvIfExpr \"reqenv('V') == '1'\" SEEN"),
      ],
    ],
    [
      "RewriteCond in <Directory>",
      ["SetEnv V 1", ...inDirectory("RewriteCond %{ENV:V} =1")],
    ],
    [
      "<If> at server level",
      ["SetEnv V 1", "<If \"reqenv('V') == '1'\">", "</If>"],
    ],
    [
      "<If> in the same <Directory>",
      inDirectory("SetEnv V 1", "<If \"reqenv('V') == '1'\">", "</If>"),
    ],
    ["Require env", ["SetEnv V 1", ...inDirectory("Require env V")]],
    [
      "Require expr",
      ["SetEnv V 1", ...inDirectory("Require expr \"reqenv('V') == '1'\"")],
    ],
    ["Allow from env=", ["SetEnv V 1", ...inDirectory("Allow from env=V")]],
  ])("SetEnv is too late for %s", (_, lines) => {
    const { resolution } = resolveFirst(lines, "V");
    expect(resolution.status).toBe("too-late");
    expect(resolution.setters.map((m) => m.timing)).toEqual(["after"]);
    expect(resolution.visible).toEqual([]);
  });

  it("PassEnv is too late for a server-level SetEnvIf", () => {
    const { resolution } = resolveFirst(
      ["PassEnv V", "SetEnvIf V 1 SEEN"],
      "V",
    );
    expect(resolution.status).toBe("too-late");
    expect(resolution.passEnv).toBe(true);
  });

  it.each([
    ["Header %{V}e", ['Header set X "%{V}e"']],
    ["Header env=V", ["Header set X y env=V"]],
    ["Header expr=reqenv()", ['Header set X "expr=%{reqenv:V}"']],
    ["RequestHeader %{V}e", ['RequestHeader set X "%{V}e"']],
    ["RequestHeader env=V", ["RequestHeader set X y env=V"]],
    ["CustomLog env=V", ["CustomLog logs/a.log common env=V"]],
    ["LogFormat %{V}e", ['LogFormat "%h %{V}e" withenv']],
  ])("SetEnv is in time for %s", (_, lines) => {
    const { resolution } = resolveFirst(["SetEnv V 1", ...lines], "V");
    expect(resolution.status).toBe("set");
    expect(resolution.visible.map((m) => m.timing)).toEqual(["before"]);
  });

  it.each([
    ["server-level RewriteCond", ["RewriteCond %{ENV:V} =1"], "set"],
    ["<If>", ["<If \"reqenv('V') == '1'\">", "</If>"], "set"],
    ["Require env", inDirectory("Require env V"), "set"],
    ["RequestHeader early", ['RequestHeader set X "%{V}e" early'], "too-late"],
    ["Header early", ['Header set X "%{V}e" early'], "too-late"],
  ])("a server-level SetEnvIf seen from %s", (_, lines, expected) => {
    expect(statusOf(["SetEnvIf Host . V", ...lines])).toBe(expected);
  });

  it.each([
    ["a server-level SetEnvIf", ["SetEnvIf V 1 SEEN"], "too-late"],
    ["a SetEnvIf in <Directory>", inDirectory("SetEnvIf V 1 SEEN"), "set"],
    ["<If>", ["<If \"reqenv('V') == '1'\">", "</If>"], "set"],
  ])("a server-level RewriteRule [E=] seen from %s", (_, lines, expected) => {
    expect(statusOf(["RewriteRule ^ - [E=V:1]", ...lines])).toBe(expected);
  });

  it("a SetEnvIf in <Directory> is too late for a server-level RewriteCond", () => {
    const { resolution } = resolveFirst(
      [...inDirectory("SetEnvIf Host . V"), "RewriteCond %{ENV:V} =1"],
      "V",
    );
    expect(resolution.status).toBe("too-late");
    expect(resolution.setters[0]).toMatchObject({
      scope: "enclosed",
      timing: "after",
    });
  });

  it("a SetEnvIf in <Directory> is too late for an <If> in the same <Directory>", () => {
    expect(
      statusOf(
        inDirectory(
          "SetEnvIf Host . V",
          "<If \"reqenv('V') == '1'\">",
          "</If>",
        ),
      ),
    ).toBe("too-late");
  });

  it("a SetEnvIf in <Directory> is in time for Require expr and for RewriteCond there", () => {
    expect(
      statusOf(
        inDirectory("SetEnvIf Host . V", "Require expr \"reqenv('V') == '1'\""),
      ),
    ).toBe("set");
    expect(
      statusOf(inDirectory("SetEnvIf Host . V", "RewriteCond %{ENV:V} =1")),
    ).toBe("set");
  });

  it("orders two lines of the same step by their place in the file", () => {
    const chained = resolveFirst(
      ["SetEnvIf Host . V", "SetEnvIf V 1 NEXT"],
      "V",
    );
    expect(chained.resolution.status).toBe("set");
    const reversed = resolveFirst(
      ["SetEnvIf V 1 NEXT", "SetEnvIf Host . V"],
      "V",
    );
    expect(reversed.resolution.status).toBe("too-late");
    expect(
      statusOf(["RewriteRule ^ - [E=V:1]", "RewriteCond %{ENV:V} =1"]),
    ).toBe("set");
    expect(
      statusOf(["RewriteCond %{ENV:V} =1", "RewriteRule ^ - [E=V:1]"]),
    ).toBe("too-late");
  });

  it("runs an outer section's lines before an inner one's in the same step", () => {
    // The parent directory's SetEnvIf is merged first, wherever it is written.
    const { resolution } = resolveFirst(
      [
        '<Directory "/srv/www/app">',
        "  SetEnvIf V 1 NEXT",
        "</Directory>",
        '<Directory "/srv/www">',
        "  SetEnvIf Host . V",
        "</Directory>",
      ],
      "V",
    );
    expect(resolution.setters[0]).toMatchObject({
      scope: "enclosing",
      timing: "before",
    });
    expect(resolution.status).toBe("set");
  });
});

describe("timing: variables the server sets by itself", () => {
  const SSL = "LoadModule ssl_module modules/mod_ssl.so";
  const UNIQUE = "LoadModule unique_id_module modules/mod_unique_id.so";
  const SETENVIF = "LoadModule setenvif_module modules/mod_setenvif.so";

  it.each([
    ["SetEnvIf HTTPS", ["SetEnvIf HTTPS on SEEN"]],
    [
      "SetEnvIfExpr reqenv('HTTPS')",
      ["SetEnvIfExpr \"reqenv('HTTPS') == 'on'\" SEEN"],
    ],
    ["RewriteCond %{ENV:HTTPS}", ["RewriteCond %{ENV:HTTPS} =on"]],
    ["SetEnvIf HTTPS in <Directory>", inDirectory("SetEnvIf HTTPS on SEEN")],
    [
      "RewriteCond %{ENV:HTTPS} in <Directory>",
      inDirectory("RewriteCond %{ENV:HTTPS} =on"),
    ],
  ])("mod_ssl's HTTPS is too late for %s", (_, lines) => {
    const { resolution } = resolveFirst([SSL, ...lines], "HTTPS");
    expect(resolution.auto).toMatchObject({
      available: "yes",
      timing: "after",
    });
    expect(resolution.status).toBe("too-late");
  });

  it("mod_ssl's HTTPS is in time for Header", () => {
    expect(statusOf([SSL, 'Header set X "%{HTTPS}e"'], "HTTPS")).toBe("auto");
    expect(statusOf([SSL, "Header set X y env=HTTPS"], "HTTPS")).toBe("auto");
  });

  it.each([
    ["Header anywhere", ['Header set X "%{UNIQUE_ID}e"']],
    ["Header in <Directory>", inDirectory('Header set X "%{UNIQUE_ID}e"')],
    ["server-level RewriteCond", ["RewriteCond %{ENV:UNIQUE_ID} ."]],
    [
      "RewriteRule flag in <Directory>",
      inDirectory("RewriteRule ^ - [E=ID:%{ENV:UNIQUE_ID}]"),
    ],
    ["<If>", ["<If \"-n reqenv('UNIQUE_ID')\">", "</If>"]],
    ["SetEnvIf in <Directory>", inDirectory("SetEnvIf UNIQUE_ID (.+) ID=$1")],
    [
      "SetEnvIfExpr in <Directory>",
      inDirectory("SetEnvIfExpr \"reqenv('UNIQUE_ID') =~ /(.+)/\" ID=$1"),
    ],
    [
      "SetEnvIf in <Location>",
      ['<Location "/">', "SetEnvIf UNIQUE_ID (.+) ID=$1", "</Location>"],
    ],
    [
      "SetEnvIf in <Files>",
      ['<Files "x">', "SetEnvIf UNIQUE_ID (.+) ID=$1", "</Files>"],
    ],
    [
      "SetEnvIf in a server-level <If>",
      ['<If "true">', "SetEnvIf UNIQUE_ID (.+) ID=$1", "</If>"],
    ],
  ])("UNIQUE_ID works for %s, in both load orders", (_, lines) => {
    for (const order of [
      [SETENVIF, UNIQUE],
      [UNIQUE, SETENVIF],
    ]) {
      const { resolution } = resolveFirst([...order, ...lines], "UNIQUE_ID");
      expect(resolution.status).toBe("auto");
      expect(resolution.auto).toMatchObject({
        available: "yes",
        timing: "before",
      });
    }
  });

  it("UNIQUE_ID works for a SetEnvIf in a .htaccess", () => {
    const { resolution } = resolveFirst(
      ["SetEnvIf UNIQUE_ID (.+) ID=$1"],
      "UNIQUE_ID",
      {
        fileKind: "htaccess",
        assumeModulesLoaded: true,
      },
    );
    expect(resolution.auto?.timing).toBe("before");
  });

  it.each([
    ["SetEnvIf", "SetEnvIf UNIQUE_ID (.+) ID=$1"],
    ["SetEnvIfExpr", "SetEnvIfExpr \"reqenv('UNIQUE_ID') =~ /(.+)/\" ID=$1"],
  ])(
    "a server-level %s sees UNIQUE_ID only when mod_unique_id is loaded first",
    (_, line) => {
      const late = resolveFirst(
        [SETENVIF, UNIQUE, line],
        "UNIQUE_ID",
      ).resolution;
      expect(late.auto?.timing).toBe("after");
      expect(late.status).toBe("too-late");
      const early = resolveFirst(
        [UNIQUE, SETENVIF, line],
        "UNIQUE_ID",
      ).resolution;
      expect(early.auto?.timing).toBe("before");
      expect(early.status).toBe("auto");
    },
  );

  it("does not know the order when the LoadModule lines are not in the file", () => {
    const { resolution } = resolveFirst(
      ["SetEnvIf UNIQUE_ID (.+) ID=$1"],
      "UNIQUE_ID",
      {
        assumeModulesLoaded: true,
      },
    );
    expect(resolution.auto?.timing).toBe("unknown");
    expect(resolution.status).toBe("auto");
  });

  it("the same holds at a virtual host's own level", () => {
    const { resolution } = resolveFirst(
      [
        SETENVIF,
        UNIQUE,
        "<VirtualHost *:80>",
        "SetEnvIf UNIQUE_ID (.+) ID=$1",
        "</VirtualHost>",
      ],
      "UNIQUE_ID",
    );
    expect(resolution.auto?.timing).toBe("after");
  });

  it("early Header and RequestHeader lines never see UNIQUE_ID", () => {
    for (const line of [
      'Header set X "%{UNIQUE_ID}e" early',
      'RequestHeader set X "%{UNIQUE_ID}e" early',
    ]) {
      const { resolution } = resolveFirst(
        [UNIQUE, SETENVIF, line],
        "UNIQUE_ID",
      );
      expect(resolution.auto?.timing).toBe("after");
      expect(resolution.status).toBe("too-late");
    }
  });

  it("UNIQUE_ID is never set when the LoadModule lines are the whole list and none loads the module", () => {
    const { resolution } = resolveFirst(
      [SETENVIF, 'Header set X "%{UNIQUE_ID}e"'],
      "UNIQUE_ID",
      { wholeConfig: true },
    );
    expect(resolution.auto?.available).toBe("no");
    expect(resolution.status).toBe("never-set");
  });

  it("UNIQUE_ID is taken as possible when the LoadModule lines are only a part of the list", () => {
    // A file that loads one module says nothing about the others.
    const { resolution } = resolveFirst(
      [SETENVIF, 'Header set X "%{UNIQUE_ID}e"'],
      "UNIQUE_ID",
    );
    expect(resolution.auto?.available).toBe("unknown");
    expect(resolution.status).not.toBe("never-set");
  });

  it("UNIQUE_ID is taken as possible in a file with no LoadModule line", () => {
    const { resolution } = resolveFirst(
      ['Header set X "%{UNIQUE_ID}e"'],
      "UNIQUE_ID",
    );
    expect(resolution.auto?.available).toBe("unknown");
    expect(resolution.status).toBe("auto");
  });

  it("SSL_* needs SSLOptions +StdEnvVars in scope; SSL_TLS_SNI does not", () => {
    const header = 'Header set X "%{SSL_PROTOCOL}e"';
    const without = resolveFirst([SSL, header], "SSL_PROTOCOL").resolution;
    expect(without.auto?.available).toBe("no");
    expect(without.status).toBe("never-set");
    const withIt = resolveFirst(
      [SSL, "SSLOptions +StdEnvVars", header],
      "SSL_PROTOCOL",
    );
    expect(withIt.resolution.auto?.available).toBe("yes");
    expect(withIt.resolution.status).toBe("auto");
    const absolute = resolveFirst(
      [SSL, "SSLOptions StdEnvVars", header],
      "SSL_PROTOCOL",
    );
    expect(absolute.resolution.status).toBe("auto");
    const elsewhere = resolveFirst(
      [SSL, '<Location "/x">', "SSLOptions +StdEnvVars", "</Location>", header],
      "SSL_PROTOCOL",
    );
    expect(elsewhere.resolution.auto?.available).toBe("unknown");
    expect(
      statusOf([SSL, 'Header set X "%{SSL_TLS_SNI}e"'], "SSL_TLS_SNI"),
    ).toBe("auto");
  });

  it("SCRIPT_URL needs RewriteEngine On in effect", () => {
    const options = { assumeModulesLoaded: true };
    const header = 'Header set X "%{SCRIPT_URL}e"';
    expect(
      resolveFirst([header], "SCRIPT_URL", options).resolution.auto?.available,
    ).toBe("no");
    expect(
      resolveFirst(["RewriteEngine On", header], "SCRIPT_URL", options)
        .resolution.auto?.available,
    ).toBe("yes");
    expect(
      resolveFirst(["RewriteEngine Off", header], "SCRIPT_URL", options)
        .resolution.auto?.available,
    ).toBe("no");
  });

  it("REDIRECT_X exists when something sets X", () => {
    const header = 'Header set X "%{REDIRECT_SPA}e"';
    expect(resolveFirst([header], "REDIRECT_SPA").resolution.status).toBe(
      "never-set",
    );
    expect(
      resolveFirst(["SetEnvIf Host . SPA", header], "REDIRECT_SPA").resolution
        .status,
    ).toBe("auto");
    expect(
      resolveFirst(['Header set X "%{REDIRECT_STATUS}e"'], "REDIRECT_STATUS")
        .resolution.status,
    ).toBe("auto");
  });

  it("MATCH_<NAME> exists inside a regex section that has the named group", () => {
    const header = '  Header set X-Site "%{MATCH_SITENAME}e"';
    const inside = resolveFirst(
      [
        '<DirectoryMatch "^/srv/www/(?<sitename>[^/]+)/public">',
        header,
        "</DirectoryMatch>",
      ],
      "MATCH_SITENAME",
    ).resolution;
    expect(inside.auto).toMatchObject({ available: "yes", timing: "unknown" });
    expect(inside.status).toBe("auto");
    const wrongName = resolveFirst(
      [
        '<DirectoryMatch "^/srv/www/(?<other>[^/]+)/public">',
        header,
        "</DirectoryMatch>",
      ],
      "MATCH_SITENAME",
    ).resolution;
    expect(wrongName.auto?.available).toBe("no");
    expect(wrongName.status).toBe("never-set");
    const elsewhere = resolveFirst(
      ['<LocationMatch "^/(?<sitename>[^/]+)/">', "</LocationMatch>", header],
      "MATCH_SITENAME",
    ).resolution;
    expect(elsewhere.auto?.available).toBe("unknown");
    expect(elsewhere.status).toBe("auto");
  });

  it("CGI variables count as set by the server; the source says only for CGI-style requests", () => {
    const { resolution } = resolveFirst(
      ['Header set X "%{REMOTE_ADDR}e"'],
      "REMOTE_ADDR",
    );
    expect(resolution.status).toBe("auto");
    expect(resolution.auto?.variable.source).toBe("cgi");
    // An explicit setter wins.
    expect(
      statusOf(
        [
          'SetEnvIf Remote_Addr "(.*)" REMOTE_ADDR=$1',
          'Header set X "%{REMOTE_ADDR}e"',
        ],
        "REMOTE_ADDR",
      ),
    ).toBe("set");
  });
});

/** A main-server rule that sets V, and a virtual host that reads it. */
const mainRuleReadInHost = (extra: string[]): string[] => [
  "RewriteEngine On",
  "RewriteRule ^ - [E=V:1]",
  "<VirtualHost *:80>",
  ...extra,
  '  Header set X "%{V}e"',
  "</VirtualHost>",
];

/** A `<Directory>` of that path whose Header line reads V. */
const headerIn = (path: string): string[] => [
  `<Directory "${path}">`,
  '  Header set X "%{V}e"',
  "</Directory>",
];

describe("scope of a setter", () => {
  it("main-server SetEnvIf and SetEnv apply in every virtual host", () => {
    // Measured: inside a vhost M_SEI=1 and M_SE=1.
    for (const setter of ["SetEnvIf Host . V", "SetEnv V 1"]) {
      const { resolution } = resolveFirst(
        [
          setter,
          "<VirtualHost *:80>",
          '  Header set X "%{V}e"',
          "</VirtualHost>",
        ],
        "V",
      );
      expect(resolution.setters[0]?.scope).toBe("enclosing");
      expect(resolution.status).toBe("set");
    }
  });

  it("a main-server RewriteRule [E=] does not, without RewriteOptions Inherit", () => {
    // Measured: inside a vhost M_RW=(null).
    const plain = resolveFirst(mainRuleReadInHost([]), "V").resolution;
    expect(plain.setters[0]?.scope).toBe("not-inherited");
    expect(plain.status).toBe("out-of-scope");
    const inherit = resolveFirst(
      mainRuleReadInHost(["  RewriteOptions Inherit"]),
      "V",
    ).resolution;
    expect(inherit.setters[0]?.scope).toBe("enclosing");
    expect(inherit.status).toBe("set");
    expect(
      resolveFirst(mainRuleReadInHost(["  RewriteOptions InheritBefore"]), "V")
        .resolution.status,
    ).toBe("set");
  });

  it("a RewriteRule in a main-server <Directory> does run for a virtual host", () => {
    const { resolution } = resolveFirst(
      [
        '<Directory "/srv/www">',
        "  RewriteRule ^ - [E=V:1]",
        "</Directory>",
        "<VirtualHost *:80>",
        '  <Directory "/srv/www/app">',
        '    Header set X "%{V}e"',
        "  </Directory>",
        "</VirtualHost>",
      ],
      "V",
    );
    expect(resolution.setters[0]?.scope).toBe("enclosing");
    expect(resolution.status).toBe("set");
  });

  it("a setter in one virtual host does not reach another, or the main server", () => {
    const host = [
      "<VirtualHost *:80>",
      "  SetEnvIf Request_URI ^/api/ V",
      "</VirtualHost>",
    ];
    const other = resolveFirst(
      [
        ...host,
        "<VirtualHost *:81>",
        "  Header set X yes env=V",
        "</VirtualHost>",
      ],
      "V",
    ).resolution;
    expect(other.setters[0]?.scope).toBe("other-virtual-host");
    expect(other.status).toBe("out-of-scope");
    expect(statusOf([...host, "Header set X yes env=V"])).toBe("out-of-scope");
  });

  it("a setter in <Directory A> applies to A and below, not to a sibling", () => {
    // Measured: IN_A=fromA under /sub and /sub/deep, (null) under /other.
    const setter = [
      '<Directory "/srv/www/sub">',
      "  SetEnvIf Host . V",
      "</Directory>",
    ];
    const below = resolveFirst(
      [...setter, ...headerIn("/srv/www/sub/deep")],
      "V",
    ).resolution;
    expect(below.setters[0]?.scope).toBe("enclosing");
    expect(below.status).toBe("set");
    const sibling = resolveFirst(
      [...setter, ...headerIn("/srv/www/other")],
      "V",
    ).resolution;
    expect(sibling.setters[0]?.scope).toBe("sibling");
    expect(sibling.status).toBe("out-of-scope");
    const same = resolveFirst(
      [...setter, ...headerIn("/srv/www/sub/")],
      "V",
    ).resolution;
    expect(same.setters[0]?.scope).toBe("same");
    expect(same.status).toBe("set");
  });

  it("a setter below the reader's place covers only part of its requests", () => {
    const setter = [
      '<Directory "/srv/www/sub">',
      "  SetEnvIf Host . V",
      "</Directory>",
    ];
    const parent = resolveFirst(
      [
        ...setter,
        '<Directory "/srv/www">',
        '  Header set X "%{V}e"',
        "</Directory>",
      ],
      "V",
    ).resolution;
    expect(parent.setters[0]?.scope).toBe("enclosed");
    expect(parent.status).toBe("partly");
    expect(statusOf([...setter, 'Header set X "%{V}e"'])).toBe("partly");
  });

  it("a server-level setter is visible inside every <Directory>", () => {
    expect(
      statusOf(["SetEnvIf Host . V", ...inDirectory('Header set X "%{V}e"')]),
    ).toBe("set");
    expect(
      statusOf(["SetEnv V 1", ...inDirectory('Header set X "%{V}e"')]),
    ).toBe("set");
  });

  it("takes <Location> and the like as in scope, since the text cannot decide", () => {
    const { resolution } = resolveFirst(
      [
        '<Location "/api">',
        "  SetEnvIf Origin . V",
        "</Location>",
        ...inDirectory("Header set Vary Origin env=V"),
      ],
      "V",
    );
    expect(resolution.setters[0]?.scope).toBe("unknown");
    expect(resolution.status).toBe("set");
  });

  it("prefers an in-scope setter when another is out of scope", () => {
    const { resolution } = resolveFirst(
      [
        "<VirtualHost *:80>",
        "  SetEnvIf Host . V",
        "</VirtualHost>",
        "<VirtualHost *:81>",
        "  SetEnvIf Host . V",
        '  Header set X "%{V}e"',
        "</VirtualHost>",
      ],
      "V",
    );
    expect(resolution.setters.map((m) => m.scope)).toEqual([
      "other-virtual-host",
      "same",
    ]);
    expect(resolution.status).toBe("set");
  });
});

describe("resolution", () => {
  it("is never-set when nothing sets the variable", () => {
    const { resolution } = resolveFirst(
      ['Header set X-Request-Id "%{REQUEST_ID}e"'],
      "REQUEST_ID",
    );
    expect(resolution).toMatchObject({
      status: "never-set",
      setters: [],
      auto: null,
      known: false,
      opaque: false,
      passEnv: false,
      startup: false,
    });
  });

  it("looks names up without case", () => {
    // Measured: with "SetEnvIf Request_URI . Z_First=one", %{z_FiRsT}e saw "one".
    expect(
      statusOf(
        ["SetEnvIf Request_URI . Z_First=one", 'Header set X "%{z_FiRsT}e"'],
        "z_first",
      ),
    ).toBe("set");
  });

  it("does not count a line that only removes the variable", () => {
    const { resolution } = resolveFirst(
      [
        "SetEnvIf Host . !V",
        "RewriteRule ^ - [E=!V]",
        "UnsetEnv V",
        'Header set X "%{V}e"',
      ],
      "V",
    );
    expect(resolution.setters).toEqual([]);
    expect(resolution.unsetters).toHaveLength(3);
    expect(resolution.status).toBe("never-set");
  });

  it("is external for a name in knownVariables", () => {
    const { resolution } = resolveFirst(
      ['Header set X "%{DEPLOY}e"'],
      "DEPLOY",
      {
        knownVariables: ["deploy"],
      },
    );
    expect(resolution.known).toBe(true);
    expect(resolution.status).toBe("external");
  });

  it("is external when the file has setters this layer does not follow", () => {
    for (const line of [
      "PerlSetEnv OTHER 1",
      "JkEnvVar OTHER",
      'SecAction "id:1,setenv:V=1"',
      "<LuaHookFixups>\n</LuaHookFixups>",
      "SetEnv {{name}} 1",
    ]) {
      const { resolution } = resolveFirst([line, 'Header set X "%{V}e"'], "V");
      expect(resolution.opaque).toBe(true);
      expect(resolution.status).toBe("external");
    }
  });

  it("says when a PassEnv line or a usual start-up name is behind a read", () => {
    const passed = resolveFirst(
      ["PassEnv DEPLOY_ENV", "RewriteCond %{ENV:DEPLOY_ENV} =staging"],
      "DEPLOY_ENV",
    );
    expect(passed.reader.osFallback).toBe(true);
    expect(passed.resolution.passEnv).toBe(true);
    // The PassEnv setter itself runs too late; the reader's own fallback is what works.
    expect(passed.resolution.status).toBe("too-late");
    const home = resolveFirst(["RewriteCond %{ENV:HOME} ."], "HOME");
    expect(home.resolution.startup).toBe(true);
    expect(home.resolution.status).toBe("never-set");
  });

  it("answers for a name and phase the model did not collect", () => {
    const { model, d } = build(
      conf("SetEnv V 1", "SetEnvIf Host . W", "ErrorDocument 404 /e.html"),
    );
    const node = d("ErrorDocument");
    expect(model.env.resolveAt("V", node, "access").status).toBe("too-late");
    expect(model.env.resolveAt("V", node, "response-headers").status).toBe(
      "set",
    );
    expect(model.env.resolveAt("W", node, "access").status).toBe("set");
    expect(model.env.resolveAt("NOPE", node, "access").status).toBe(
      "never-set",
    );
  });

  it("takes a custom list of third-party prefixes", () => {
    const options = { knownVariablePrefixes: ["MYAPP_"] };
    expect(
      statusOf(['Header set X "%{MYAPP_USER}e"'], "MYAPP_USER", options),
    ).toBe("auto");
    expect(
      statusOf(
        ['Header set X "%{GEOIP_COUNTRY_CODE}e"'],
        "GEOIP_COUNTRY_CODE",
        options,
      ),
    ).toBe("never-set");
    expect(
      statusOf(['Header set X "%{GEOIP_COUNTRY_CODE}e"'], "GEOIP_COUNTRY_CODE"),
    ).toBe("auto");
  });
});

/** The inheritance of each virtual host of the config, in file order. */
const inheritance = (...lines: string[]) => {
  const { model } = build(conf(...lines));
  return model.virtualHosts.map(
    (host) => model.rewriteInheritance(host.section).inherits,
  );
};

const host = (port: number, ...lines: string[]): string[] => [
  `<VirtualHost *:${port}>`,
  ...lines.map((line) => `  ${line}`),
  "</VirtualHost>",
];

describe("rewrite rules of the main server inside a virtual host", () => {
  it("a main-server InheritDown reaches every host that does not refuse it", () => {
    const { model, s, d } = build(
      conf(
        "RewriteOptions InheritDown",
        ...host(80),
        ...host(81, "RewriteOptions IgnoreInherit"),
        ...host(82, "RewriteOptions AllowNoSlash"),
      ),
    );
    expect(model.rewriteInheritance(s("VirtualHost", 0))).toEqual({
      inherits: "yes",
      order: "after",
      line: d("RewriteOptions", 0),
    });
    expect(model.rewriteInheritance(s("VirtualHost", 1))).toEqual({
      inherits: "no",
      order: null,
      line: null,
    });
    expect(model.rewriteInheritance(s("VirtualHost", 2)).inherits).toBe("yes");
  });

  it("InheritDownBefore puts the main server's rules first", () => {
    const { model, s } = build(
      conf("RewriteOptions InheritDownBefore", ...host(80)),
    );
    expect(model.rewriteInheritance(s("VirtualHost"))).toMatchObject({
      inherits: "yes",
      order: "before",
    });
  });

  it("the host's own Inherit or InheritBefore decides without the main server", () => {
    const { model, s, d } = build(
      conf(
        ...host(80, "RewriteOptions Inherit"),
        ...host(81, "RewriteOptions InheritBefore"),
        ...host(82),
      ),
    );
    expect(model.rewriteInheritance(s("VirtualHost", 0))).toEqual({
      inherits: "yes",
      order: "after",
      line: d("RewriteOptions", 0),
    });
    expect(model.rewriteInheritance(s("VirtualHost", 1)).order).toBe("before");
    expect(model.rewriteInheritance(s("VirtualHost", 2)).inherits).toBe("no");
  });

  it("is unknown when the line that decides may be skipped, filled in or brought by a macro", () => {
    expect(
      inheritance(
        ...host(80, "<IfDefine X>", "  RewriteOptions Inherit", "</IfDefine>"),
        ...host(81, "RewriteOptions {{options}}"),
        "<Macro Rules>",
        "  RewriteOptions Inherit",
        "</Macro>",
        ...host(82, "Use Rules"),
        ...host(83, "Use DefinedElsewhere"),
      ),
    ).toEqual(["unknown", "unknown", "unknown", "unknown"]);
    expect(
      inheritance(
        "<IfDefine X>",
        "  RewriteOptions InheritDown",
        "</IfDefine>",
        ...host(80),
        ...host(81, "RewriteOptions IgnoreInherit"),
      ),
    ).toEqual(["unknown", "no"]);
  });

  it("a macro that brings no RewriteOptions line changes nothing", () => {
    expect(
      inheritance(
        "<Macro Log $name>",
        "  SetEnv SITE $name",
        "</Macro>",
        ...host(80, "Use Log a"),
      ),
    ).toEqual(["no"]);
  });

  it("is unknown for a main-server Inherit and a host without RewriteOptions", () => {
    // The server hands the main server's options down to such a host.
    expect(
      inheritance(
        "RewriteOptions Inherit",
        ...host(80),
        ...host(81, "RewriteOptions AllowNoSlash"),
      ),
    ).toEqual(["unknown", "no"]);
  });

  it("a main-server RewriteRule [E=] counts in a host that inherits down", () => {
    const down = resolveFirst(
      ["RewriteOptions InheritDown", ...mainRuleReadInHost([])],
      "V",
    ).resolution;
    expect(down.setters[0]?.scope).toBe("enclosing");
    expect(down.status).toBe("set");
    const refused = resolveFirst(
      [
        "RewriteOptions InheritDown",
        ...mainRuleReadInHost(["  RewriteOptions IgnoreInherit"]),
      ],
      "V",
    ).resolution;
    expect(refused.setters[0]?.scope).toBe("not-inherited");
    expect(refused.status).toBe("out-of-scope");
  });

  it("is not called out of scope while the inheritance is unknown", () => {
    const { resolution } = resolveFirst(
      mainRuleReadInHost(["  RewriteOptions {{options}}"]),
      "V",
    );
    expect(resolution.setters[0]?.scope).not.toBe("not-inherited");
    expect(resolution.status).not.toBe("out-of-scope");
  });
});

describe("variables a macro may set", () => {
  const MACRO = [
    "<Macro Site $name>",
    '  SetEnvIf Host "^www\\." V',
    "</Macro>",
  ];

  it("says so on the resolution, and leaves the status as it was", () => {
    const { resolution } = resolveFirst(
      [
        ...MACRO,
        "<VirtualHost *:80>",
        "  Use Site example",
        '  Header set X "%{V}e"',
        "</VirtualHost>",
      ],
      "V",
    );
    expect(resolution.macro).toBe("yes");
    expect(resolution.status).toBe("never-set");
  });

  it("is no without a Use line that reaches the reader", () => {
    const unused = resolveFirst(
      [
        ...MACRO,
        "<VirtualHost *:80>",
        '  Header set X "%{V}e"',
        "</VirtualHost>",
      ],
      "V",
    ).resolution;
    expect(unused.macro).toBe("no");
    const elsewhere = resolveFirst(
      [
        ...MACRO,
        "<VirtualHost *:80>",
        '  Header set X "%{V}e"',
        "</VirtualHost>",
        "<VirtualHost *:81>",
        "  Use Site example",
        "</VirtualHost>",
      ],
      "V",
    ).resolution;
    expect(elsewhere.macro).toBe("no");
  });

  it("is unknown for a macro that is not in the file", () => {
    const { resolution } = resolveFirst(
      ["Use Elsewhere", 'Header set X "%{V}e"'],
      "V",
    );
    expect(resolution.macro).toBe("unknown");
  });
});

/** What the removing lines do to the setters the first reader of `name` sees. */
const removal = (lines: string[], name = "V", options: LintOptions = {}) => {
  const { resolution } = resolveFirst(lines, name, options);
  return {
    removed: resolution.removed,
    each: resolution.visible.map((match) => match.removed),
    status: resolution.status,
  };
};

const ALWAYS = 'SetEnvIf Request_URI "^"';

/** A SetEnv of the server, an UnsetEnv in a directory, and readers at both places. */
const unsetInDirectory = (outside: string[], inside: string[]): string[] => [
  "SetEnv V 1",
  ...outside,
  '<Directory "/srv/www">',
  "  UnsetEnv V",
  ...inside,
  "</Directory>",
];

/** UnsetEnv in a directory, a new SetEnv in one below it, and a reader at `path`. */
const setBelowUnset = (path: string): string[] => [
  "SetEnv V 1",
  '<Directory "/srv/www">',
  "  UnsetEnv V",
  "</Directory>",
  '<Directory "/srv/www/sub">',
  "  SetEnv V 2",
  "</Directory>",
  `<Directory "${path}">`,
  '  Header set X "%{V}e"',
  "</Directory>",
];

/** Two sections for the same directory and a reader below them. */
const twoBlocks = (first: string, second: string): string[] => [
  ...inDirectory(first),
  ...inDirectory(second),
  '<Directory "/srv/www/sub">',
  '  Header set X "%{V}e"',
  "</Directory>",
];

/** A value from SetEnvIf, a rule in a directory that takes it away, and a reader beside the rule. */
const removedByRule = (reader: string): string[] => [
  `${ALWAYS} V=1`,
  ...inDirectory("RewriteEngine On", "RewriteRule ^ - [E=!V]", reader),
];

describe("lines that take a variable away", () => {
  it("says what each kind of removing line can take away", () => {
    const { model } = build(
      conf(
        "SetEnv V 1",
        "UnsetEnv V",
        "SetEnvIf Host . !V",
        "RewriteRule ^ - [E=!V]",
      ),
    );
    expect(model.env.setters.map((s) => [s.kind, s.unset, s.removes])).toEqual([
      ["SetEnv", false, null],
      ["UnsetEnv", true, "mod-env"],
      ["SetEnvIf", true, "request"],
      ["RewriteRule", true, "request"],
    ]);
  });

  // The cases below were measured with httpd 2.4.67: the value a response
  // header got from "%{V}e". (null) means the variable was not there.

  it("UnsetEnv leaves a value that SetEnvIf gave", () => {
    // Measured: 1.
    expect(
      removal([`${ALWAYS} V=1`, "UnsetEnv V", 'Header set X "%{V}e"']),
    ).toEqual({
      removed: "no",
      each: ["no"],
      status: "set",
    });
  });

  it("UnsetEnv leaves a value that a RewriteRule gave", () => {
    // Measured: 1.
    expect(
      removal([
        "RewriteEngine On",
        "RewriteRule ^ - [E=V:1]",
        "UnsetEnv V",
        'Header set X "%{V}e"',
      ]),
    ).toEqual({ removed: "no", each: ["no"], status: "set" });
  });

  it("UnsetEnv leaves a SetEnvIf value of the virtual host in a <Directory>", () => {
    // Measured: 1.
    expect(
      removal([
        "<VirtualHost *:80>",
        `  ${ALWAYS} V=1`,
        '  <Directory "/srv/www">',
        "    UnsetEnv V",
        '    Header set X "%{V}e"',
        "  </Directory>",
        "</VirtualHost>",
      ]),
    ).toEqual({ removed: "no", each: ["no"], status: "set" });
  });

  it("UnsetEnv cancels a SetEnv or PassEnv line above it", () => {
    // Measured: (null) for both.
    for (const line of ["SetEnv V 1", "PassEnv V"]) {
      expect(removal([line, "UnsetEnv V", 'Header set X "%{V}e"'])).toEqual({
        removed: "yes",
        each: ["yes"],
        // The status is about the setting lines alone.
        status: "set",
      });
    }
  });

  it("UnsetEnv does not cancel a SetEnv line below it", () => {
    // Measured: 1.
    expect(
      removal(["UnsetEnv V", "SetEnv V 1", 'Header set X "%{V}e"']).removed,
    ).toBe("no");
  });

  it("UnsetEnv in a section cancels the SetEnv of the server around it", () => {
    // Measured: (null) for a request in the directory.
    const header = 'Header set X "%{V}e"';
    expect(removal(unsetInDirectory([], [header])).removed).toBe("yes");
    // A reader at server level also sees the requests outside the directory.
    expect(removal(unsetInDirectory([header], [])).removed).toBe("unknown");
  });

  it("UnsetEnv in a virtual host cancels the SetEnv of the main server there only", () => {
    // Measured: (null) in the virtual host, 1 in the main server.
    const lines = [
      "SetEnv V 1",
      "<VirtualHost *:80>",
      "  UnsetEnv V",
      '  Header set X "%{V}e"',
      "</VirtualHost>",
    ];
    expect(removal(lines).removed).toBe("yes");
    expect(removal(['Header set Y "%{V}e"', ...lines]).removed).toBe("no");
  });

  it("UnsetEnv at server level does not cancel the SetEnv of a section", () => {
    // Measured: 1.
    expect(
      removal([
        "UnsetEnv V",
        ...inDirectory("SetEnv V 1", 'Header set X "%{V}e"'),
      ]).removed,
    ).toBe("no");
  });

  it("a SetEnv below the section with UnsetEnv stays", () => {
    // Measured: 2 under /srv/www/sub, (null) elsewhere under /srv/www.
    expect(removal(setBelowUnset("/srv/www/sub/deep"))).toMatchObject({
      removed: "no",
      each: ["yes", "no"],
    });
    expect(removal(setBelowUnset("/srv/www/other"))).toMatchObject({
      removed: "yes",
      each: ["yes"],
    });
  });

  it("two sections for one directory count in file order", () => {
    // Measured: (null) with SetEnv in the first one, 1 with SetEnv in the second.
    expect(removal(twoBlocks("SetEnv V 1", "UnsetEnv V")).removed).toBe("yes");
    expect(removal(twoBlocks("UnsetEnv V", "SetEnv V 1")).removed).toBe("no");
  });

  it("is unknown for an UnsetEnv the server may skip", () => {
    expect(
      removal([
        "SetEnv V 1",
        "<IfDefine MAYBE>",
        "  UnsetEnv V",
        "</IfDefine>",
        'Header set X "%{V}e"',
      ]).removed,
    ).toBe("unknown");
  });

  it("is unknown when the order of the two sections cannot be told", () => {
    // Measured: <Directory> SetEnv with <Location> UnsetEnv gave (null),
    // <Location> SetEnv with <Directory> UnsetEnv gave 1.
    expect(
      removal([
        ...inDirectory("SetEnv V 1"),
        '<Location "/">',
        "  UnsetEnv V",
        "</Location>",
        'Header set X "%{V}e"',
      ]).removed,
    ).toBe("unknown");
  });

  it("!VAR takes away what an earlier SetEnvIf gave, when its test matches", () => {
    // Measured: (null), with a test that always matches.
    expect(
      removal([`${ALWAYS} V=1`, `${ALWAYS} !V`, 'Header set X "%{V}e"']),
    ).toEqual({ removed: "unknown", each: ["unknown"], status: "set" });
    // Measured: 1.
    expect(
      removal([`${ALWAYS} !V`, `${ALWAYS} V=1`, 'Header set X "%{V}e"'])
        .removed,
    ).toBe("no");
  });

  it("!VAR leaves a SetEnv value, which is added later in the request", () => {
    // Measured: 1, at server level and with the !VAR line in a <Directory>.
    expect(
      removal(["SetEnv V 1", `${ALWAYS} !V`, 'Header set X "%{V}e"']).removed,
    ).toBe("no");
    expect(
      removal([
        "SetEnv V 1",
        ...inDirectory(`${ALWAYS} !V`, 'Header set X "%{V}e"'),
      ]).removed,
    ).toBe("no");
  });

  it("E=!VAR takes away what SetEnvIf gave before the rule ran", () => {
    // Measured: (null).
    expect(
      removal([
        `${ALWAYS} V=1`,
        "RewriteEngine On",
        "RewriteRule ^ - [E=!V]",
        'Header set X "%{V}e"',
      ]).removed,
    ).toBe("unknown");
  });

  it("a removing line that runs after the reader takes nothing away from it", () => {
    // Access is decided before the rules of a <Directory> run.
    expect(removal(removedByRule("Require env V")).removed).toBe("no");
    expect(removal(removedByRule('Header set X "%{V}e"')).removed).toBe(
      "unknown",
    );
  });

  it("is no when nothing sets the variable in time", () => {
    const { resolution } = resolveFirst(
      ["UnsetEnv V", 'Header set X "%{V}e"'],
      "V",
    );
    expect(resolution.removed).toBe("no");
    expect(resolution.unsetters.map((match) => match.removed)).toEqual(["no"]);
  });
});

/** A straight walk over every line of the name: what `resolve` has to agree with. */
function plainLists(model: ConfigModel, reader: EnvReader) {
  const rank = {
    setter: (setter: { phase: EnvPhase }) => phaseRank(setter.phase),
    reader: phaseRank(reader.phase),
  };
  const lists = { setters: [] as string[], unsetters: [] as string[] };
  for (const setter of model.env.settersOf(reader.name)) {
    let scope: string = model.scope.relateContexts(
      setter.context,
      reader.context,
    );
    const readerHost = reader.context.virtualHost;
    if (
      setter.kind === "RewriteRule" &&
      setter.serverLevel &&
      setter.context.virtualHost === null &&
      readerHost !== null &&
      model.env.rewriteInheritance(readerHost).inherits === "no"
    ) {
      scope = "not-inherited";
    }
    let timing: string;
    if (rank.setter(setter) !== rank.reader) {
      timing = rank.setter(setter) < rank.reader ? "before" : "after";
    } else if (scope === "enclosing") timing = "before";
    else if (scope === "enclosed") timing = "after";
    else if (scope === "unknown") timing = "unknown";
    else {
      const first =
        setter.directive.range.start.offset < reader.node.range.start.offset;
      timing = first ? "before" : "after";
    }
    const line = setter.directive.range.start.line;
    (setter.unset ? lists.unsetters : lists.setters).push(
      `${line} ${setter.name} ${scope} ${timing}`,
    );
  }
  return lists;
}

const printed = (matches: readonly SetterMatch[]): string[] =>
  matches.map(
    (match) =>
      `${match.setter.directive.range.start.line} ${match.setter.name} ${match.scope} ${match.timing}`,
  );

describe("the lists of a resolution", () => {
  // One name set and removed in many kinds of places, and read in as many.
  const PLACES: [open: string, close: string][] = [
    ["", ""],
    ['<Directory "/srv/www">', "</Directory>"],
    ['<Directory "/srv/www/a">', "</Directory>"],
    ['<Directory "/srv/www/a/b">', "</Directory>"],
    ['<Directory "/srv/www/c">', "</Directory>"],
    ['<Directory "/srv/*/a">', "</Directory>"],
    ['<Directory "/srv/www/a">\n<Files "*.php">', "</Files>\n</Directory>"],
    ['<Location "/app">', "</Location>"],
    ['<If "true">', "</If>"],
    ["<IfDefine MAYBE>", "</IfDefine>"],
  ];
  const LINES = [
    "SetEnv V 1",
    "SetEnvIf Host . V=1",
    "SetEnvIf Host . !V",
    "UnsetEnv V",
    "RewriteRule ^ - [E=V:1]",
    "RewriteRule ^ - [E=!V]",
    'Header set X "%{V}e"',
    "Require env V",
    "RewriteCond %{ENV:V} =1",
    'CustomLog logs/a "%{V}e"',
  ];
  const body = (): string => {
    let text = "";
    for (const [open, close] of PLACES) {
      text += `${open}\n${LINES.join("\n")}\n${close}\n`;
    }
    return text;
  };
  const hostOf = (port: number, options: string): string =>
    `<VirtualHost *:${port}>\n${options}\n${body()}</VirtualHost>\n`;
  const text = [
    "LoadModule rewrite_module modules/mod_rewrite.so",
    "LoadModule headers_module modules/mod_headers.so",
    body(),
    hostOf(80, "RewriteOptions Inherit"),
    hostOf(81, "RewriteOptions IgnoreInherit"),
    hostOf(82, ""),
  ].join("\n");

  it("are what a walk over every line of the name gives", () => {
    const { model } = build(text);
    const readers = model.env.readersOf("V");
    expect(readers.length).toBeGreaterThan(150);
    const scopes = new Set<string>();
    for (const reader of readers) {
      const resolution = model.env.resolve(reader);
      const plain = plainLists(model, reader);
      expect(printed(resolution.setters)).toEqual(plain.setters);
      expect(printed(resolution.unsetters)).toEqual(plain.unsetters);
      const inReach = resolution.setters.filter((match) =>
        ["same", "enclosing", "enclosed", "unknown"].includes(match.scope),
      );
      expect(resolution.reaching).toEqual(inReach);
      expect(resolution.visible).toEqual(
        inReach.filter((match) => match.timing !== "after"),
      );
      expect(resolution.notInherited).toEqual(
        resolution.setters.filter((match) => match.scope === "not-inherited"),
      );
      expect(resolution.setterCount).toBe(resolution.setters.length);
      for (const match of resolution.setters) scopes.add(match.scope);
    }
    // Every kind of scope was among them.
    expect([...scopes].toSorted()).toEqual([
      "enclosed",
      "enclosing",
      "not-inherited",
      "other-virtual-host",
      "same",
      "sibling",
      "unknown",
    ]);
  });

  it("are the same when asked for again", () => {
    const { model } = build(text);
    const reader = model.env.readersOf("V")[5]!;
    const resolution = model.env.resolve(reader);
    expect(resolution.setters).toBe(resolution.setters);
    expect(resolution.visible).toBe(resolution.visible);
    // A second resolution of the same place builds its own lists.
    const again = model.env.resolveAt("V", reader.node, reader.phase);
    expect(again.setters).toEqual(resolution.setters);
    expect(again.status).toBe(resolution.status);
  });

  it("keeps one long list at a time, and gives the same entries when it is made again", () => {
    let lines = "";
    for (let i = 0; i < 200; i++) {
      lines += `<Directory "/srv/www/set${i}">\n  SetEnv V ${i}\n</Directory>\n`;
    }
    lines += 'Header set X "%{V}e"\nHeader set Y "%{V}e"\n';
    const { model } = build(lines);
    const [first, second] = model.env.readersOf("V").map(model.env.resolve);
    const list = first!.setters;
    expect(list).toHaveLength(200);
    expect(first!.setters).toBe(list);
    // Reading the long list of another reader lets go of this one.
    expect(second!.setters).toHaveLength(200);
    expect(first!.setters).not.toBe(list);
    expect(first!.setters).toEqual(list);
  });

  it("counts the setters of a reader no line reaches without making the list", () => {
    const { resolution } = resolveFirst(
      [
        '<Directory "/srv/www/a">',
        "  SetEnv V 1",
        "</Directory>",
        '<Directory "/srv/www/b">',
        '  Header set X "%{V}e"',
        "</Directory>",
      ],
      "V",
    );
    expect(resolution.status).toBe("out-of-scope");
    expect(resolution.setterCount).toBe(1);
    expect(resolution.reaching).toEqual([]);
    expect(resolution.setters.map((match) => match.scope)).toEqual(["sibling"]);
  });
});

describe("resolving twice", () => {
  it("gives the same object for the same reader", () => {
    const { model } = build(conf("SetEnv V 1", 'Header set X "%{V}e"'));
    const reader = model.env.readersOf("V")[0]!;
    expect(model.env.resolve(reader)).toBe(model.env.resolve(reader));
  });
});
