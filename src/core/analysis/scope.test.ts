import { describe, expect, it } from "vitest";
import type { Node, Section } from "../ast.ts";
import type { ConfigModel } from "./index.ts";
import { pathRelation } from "./paths.ts";
import { build, conf } from "./test-support.ts";

describe("indexes", () => {
  const text = conf(
    "Header set X-A 1",
    "<VirtualHost *:80>",
    "  header set X-B 2",
    '  <Directory "/srv/www">',
    "    HEADER set X-C 3",
    "    RequestHeader set X-D 4",
    "  </Directory>",
    "</VirtualHost>",
  );

  it("finds directives by name without case, in file order", () => {
    const { model, d } = build(text);
    expect(model.directives("Header")).toEqual([
      d("Header", 0),
      d("Header", 1),
      d("Header", 2),
    ]);
    expect(model.directives("HEADER")).toHaveLength(3);
    expect(model.directives("NoSuch")).toEqual([]);
  });

  it("merges several names in file order", () => {
    const { model, d } = build(text);
    expect(model.directives("RequestHeader", "Header")).toEqual([
      d("Header", 0),
      d("Header", 1),
      d("Header", 2),
      d("RequestHeader"),
    ]);
  });

  it("finds sections by name", () => {
    const { model, s } = build(text);
    expect(model.sectionsNamed("virtualhost")).toEqual([s("VirtualHost")]);
    expect(model.sectionsNamed("Directory", "VirtualHost")).toEqual([
      s("VirtualHost"),
      s("Directory"),
    ]);
  });

  it("lists the directives of one scope, conditionals and Limit looked through", () => {
    const { model, d, s } = build(
      conf(
        "Header set X-Top 1",
        "<IfModule mod_headers.c>",
        "  Header set X-Top 2",
        "</IfModule>",
        '<Directory "/srv/www">',
        "  <Limit GET>",
        "    Header set X-Dir 3",
        "  </Limit>",
        '  <Files "a">',
        "    Header set X-File 4",
        "  </Files>",
        "</Directory>",
      ),
      { assumeModulesLoaded: true },
    );
    expect(model.directivesOf(null, "Header")).toEqual([
      d("Header", 0),
      d("Header", 1),
    ]);
    expect(model.directivesOf(s("Directory"), "Header")).toEqual([
      d("Header", 2),
    ]);
    expect(model.directivesOf(s("Files"), "Header")).toEqual([d("Header", 3)]);
    expect(model.directivesOf(s("Files"), "Other")).toEqual([]);
  });
});

describe("directivesInScope", () => {
  it("lists nearest first, and within one layer the last line first", () => {
    const { model, d, s } = build(
      conf(
        "RewriteEngine Off",
        "<VirtualHost *:80>",
        "  RewriteEngine On",
        "  RewriteEngine Off",
        '  <Directory "/srv/www">',
        "    RewriteEngine On",
        '    <Files "x">',
        "      RewriteRule ^ - [L]",
        "    </Files>",
        "  </Directory>",
        "</VirtualHost>",
      ),
    );
    const found = model.directivesInScope(d("RewriteRule"), "RewriteEngine");
    expect(
      found.map((f) => [f.directive, f.level, f.scope, f.distance]),
    ).toEqual([
      [d("RewriteEngine", 3), "section", s("Directory"), 1],
      [d("RewriteEngine", 2), "virtual-host", s("VirtualHost"), 2],
      [d("RewriteEngine", 1), "virtual-host", s("VirtualHost"), 2],
      [d("RewriteEngine", 0), "top-level", null, 3],
    ]);
  });

  it("includes plain <Directory> sections for the same or a parent directory", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/www/app/admin">',
        "  Header set X leaf",
        "</Directory>",
        '<Directory "/srv">',
        "  Header set X root",
        "</Directory>",
        '<Directory "/srv/www/app">',
        "  Header set X app",
        "</Directory>",
        '<Directory "/srv/www/other">',
        "  Header set X other",
        "</Directory>",
        '<Directory "/srv/www/app/admin/">',
        "  Header set X leaf-again",
        "</Directory>",
      ),
    );
    const found = model.directivesInScope(d("Header", 0), "Header");
    expect(found.map((f) => [f.directive.args[2]!.value, f.level])).toEqual([
      ["leaf", "section"],
      ["leaf-again", "directory"],
      ["app", "directory"],
      ["root", "directory"],
    ]);
  });

  it("includes main-server <Directory> sections for a node in a virtual host, not another host's", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/www">',
        "  Header set X main",
        "</Directory>",
        "<VirtualHost *:80>",
        '  <Directory "/srv/www">',
        "    Header set X other-host",
        "  </Directory>",
        "</VirtualHost>",
        "<VirtualHost *:81>",
        '  <Directory "/srv/www/app">',
        "    Header set X mine",
        "  </Directory>",
        "</VirtualHost>",
      ),
    );
    const found = model.directivesInScope(d("Header", 2), "Header");
    expect(found.map((f) => f.directive.args[2]!.value)).toEqual([
      "mine",
      "main",
    ]);
  });

  it("answers for the inside of a section when given the section", () => {
    const { model, d, s } = build(
      conf('<Directory "/srv/www">', "  AllowOverride None", "</Directory>"),
    );
    expect(
      model.directivesInScope(s("Directory"), "AllowOverride")[0]?.directive,
    ).toBe(d("AllowOverride"));
  });

  it("leaves out sections that may or may not apply, and lists them as maybe", () => {
    const { model, d } = build(
      conf(
        '<Location "/app">',
        "  Header set X location",
        "</Location>",
        '<DirectoryMatch "^/srv/">',
        "  Header set X match",
        "</DirectoryMatch>",
        '<Directory "/srv/*/public">',
        "  Header set X wild",
        "</Directory>",
        '<Directory "/var/www">',
        "  Header set X sibling",
        "</Directory>",
        '<Directory "/srv/www">',
        "  Header set X mine",
        "</Directory>",
      ),
    );
    const mine = d("Header", 4);
    expect(
      model.directivesInScope(mine, "Header").map((f) => f.directive),
    ).toEqual([mine]);
    expect(
      model.directivesMaybeInScope(mine, "Header").map((x) => x.args[2]!.value),
    ).toEqual(["location", "match", "wild"]);
  });

  it("leaves out lines the server does not read", () => {
    const { model, d } = build(
      conf(
        "LoadModule rewrite_module modules/mod_rewrite.so",
        "<IfModule !mod_rewrite.c>",
        "  RewriteEngine Off",
        "</IfModule>",
        "RewriteRule ^ - [L]",
      ),
    );
    expect(model.directivesInScope(d("RewriteRule"), "RewriteEngine")).toEqual(
      [],
    );
  });
});

describe("scopeRelation", () => {
  const text = conf(
    "SetEnv MAIN 1", // 0
    "<VirtualHost *:80>",
    "  SetEnv HOST_A 1", // 1
    '  <Directory "/srv/www/a">',
    "    SetEnv DIR_A 1", // 2
    '    <Files "x">',
    "      SetEnv FILES 1", // 3
    "    </Files>",
    "  </Directory>",
    '  <Directory "/srv/www/a/sub">',
    "    SetEnv SUB 1", // 4
    "  </Directory>",
    '  <Directory "/srv/www/b">',
    "    SetEnv DIR_B 1", // 5
    "  </Directory>",
    '  <Location "/app">',
    "    SetEnv LOC 1", // 6
    "  </Location>",
    '  <Directory "/srv/www/a/">',
    "    SetEnv DIR_A2 1", // 7
    "  </Directory>",
    "</VirtualHost>",
    "<VirtualHost *:81>",
    "  SetEnv HOST_B 1", // 8
    "</VirtualHost>",
    '<Directory "/srv/www">',
    "  SetEnv MAIN_DIR 1", // 9
    "</Directory>",
    '<Directory "/srv/*/a">',
    "  SetEnv WILD 1", // 10
    "</Directory>",
  );
  const relation = (a: number, b: number) => {
    const { model, d } = build(text);
    return model.scopeRelation(d("SetEnv", a), d("SetEnv", b));
  };

  it.each([
    // Server level.
    [0, 0, "same"],
    [1, 1, "same"],
    [0, 1, "enclosing"], // the main server covers every virtual host
    [1, 0, "other-virtual-host"],
    [1, 8, "other-virtual-host"],
    [0, 2, "enclosing"],
    [1, 2, "enclosing"],
    [1, 6, "enclosing"],
    // Section and what is nested in it.
    [2, 2, "same"],
    [2, 3, "enclosing"],
    [3, 2, "enclosed"],
    // Two <Directory> sections compared by path.
    [2, 4, "enclosing"], // parent sets, child reads
    [4, 2, "enclosed"], // only set below the child
    [2, 5, "sibling"],
    [5, 2, "sibling"],
    [2, 7, "same"], // the same directory written twice
    [7, 3, "enclosing"],
    // A directory against the server level.
    [2, 1, "enclosed"],
    [9, 0, "enclosed"],
    // Main-server directories also apply in a virtual host.
    [9, 2, "enclosing"],
    [9, 1, "enclosed"],
    [2, 9, "other-virtual-host"],
    // What cannot be decided from the text.
    [6, 2, "unknown"],
    [2, 6, "unknown"],
    [10, 2, "unknown"],
    [3, 4, "unknown"],
  ] as const)("SetEnv #%i seen from SetEnv #%i is %s", (a, b, expected) => {
    expect(relation(a, b)).toBe(expected);
  });

  it("takes the body of a section as its place", () => {
    const { model, d, s } = build(
      conf(
        '<Directory "/srv/www">',
        "  SetEnv A 1",
        "</Directory>",
        "SetEnv B 1",
      ),
    );
    expect(model.scopeRelation(s("Directory"), d("SetEnv", 0))).toBe("same");
    expect(model.scopeRelation(d("SetEnv", 1), s("Directory"))).toBe(
      "enclosing",
    );
  });
});

describe("directoriesCovering", () => {
  it("lists the covering sections shortest path first, main server before a host of the same path", () => {
    const { model, s } = build(
      conf(
        "<VirtualHost *:80>",
        '  <Directory "/srv/www">',
        "  </Directory>",
        "</VirtualHost>",
        '<Directory "/srv/www/app">',
        "</Directory>",
        '<Directory "/srv/www">',
        "</Directory>",
        '<Directory "/">',
        "</Directory>",
        '<Directory "/srv/w*">',
        "</Directory>",
        '<Directory "${UNSET}/x">',
        "</Directory>",
        '<Directory "/var/www">',
        "</Directory>",
      ),
    );
    const host = s("VirtualHost");
    const cover = model.directoriesCovering("/srv/www/app/admin", host);
    expect(cover.sections.map((info) => info.section)).toEqual([
      s("Directory", 3), // "/"
      s("Directory", 2), // main "/srv/www"
      s("Directory", 0), // the host's "/srv/www"
      s("Directory", 1), // "/srv/www/app"
    ]);
    expect(cover.uncertain.map((info) => info.section)).toEqual([
      s("Directory", 4),
      s("Directory", 5),
    ]);
    // From the main server the host's section does not count.
    expect(
      model
        .directoriesCovering("/srv/www", null)
        .sections.map((info) => info.section),
    ).toEqual([s("Directory", 3), s("Directory", 2)]);
  });
});

describe("the path index", () => {
  it("links the covering sections as layers, the same objects on every call", () => {
    const { model, s } = build(
      conf(
        '<Directory "/srv/www/app">',
        "</Directory>",
        '<Directory "/srv">',
        "</Directory>",
        '<Directory "/srv/www/app/">',
        "</Directory>",
        '<Directory "/var/www">',
        "</Directory>",
      ),
    );
    const cover = model.directoriesCovering("/srv/www/app/admin", null);
    const { layer } = cover;
    expect(layer?.path).toBe("/srv/www/app");
    // Two sections for one directory share a layer, in file order.
    expect(layer?.sections.map((info) => info.section)).toEqual([
      s("Directory", 0),
      s("Directory", 2),
    ]);
    expect(layer?.sectionsAbove).toBe(1);
    expect(layer?.parent?.sections.map((info) => info.section)).toEqual([
      s("Directory", 1),
    ]);
    expect(layer?.parent?.parent).toBeNull();
    expect(cover.sections.map((info) => info.section)).toEqual([
      s("Directory", 1),
      s("Directory", 0),
      s("Directory", 2),
    ]);
    expect(model.directoriesCovering("/srv/www/app/admin", null)).toBe(cover);
    expect(model.directoriesCovering("/srv/www/app", null).layer).toBe(layer);
    expect(model.directoriesCovering("/srv/www", null).layer).toBe(
      layer?.parent,
    );
    expect(model.directoriesCovering("/opt", null).layer).toBeNull();
  });

  it("keeps the layers of two virtual hosts apart", () => {
    const { model, s } = build(
      conf(
        '<Directory "/srv/www">',
        "</Directory>",
        "<VirtualHost *:80>",
        '  <Directory "/srv/www">',
        "  </Directory>",
        "</VirtualHost>",
        "<VirtualHost *:81>",
        '  <Directory "/srv/www/app">',
        "  </Directory>",
        "</VirtualHost>",
      ),
    );
    const sections = (virtualHost: Section | null) =>
      model
        .directoriesCovering("/srv/www/app", virtualHost)
        .sections.map((info) => info.section);
    expect(sections(null)).toEqual([s("Directory", 0)]);
    expect(sections(s("VirtualHost", 0))).toEqual([
      s("Directory", 0),
      s("Directory", 1),
    ]);
    expect(sections(s("VirtualHost", 1))).toEqual([
      s("Directory", 0),
      s("Directory", 2),
    ]);
  });

  it("gives the wildcard sections that may match a path as uncertain", () => {
    const { model, s } = build(
      conf(
        '<Directory "/srv/*/public">',
        "</Directory>",
        '<Directory "/srv/www/app/*">',
        "</Directory>",
        '<Directory "/var/*">',
        "</Directory>",
        '<Directory "/srv/www">',
        "</Directory>",
      ),
    );
    const uncertain = (path: string) =>
      model
        .directoriesCovering(path, null)
        .uncertain.map((info) => info.section);
    // A pattern below the path matches no parent of it.
    expect(uncertain("/srv/www")).toEqual([s("Directory", 0)]);
    expect(uncertain("/srv/www/app/admin")).toEqual([
      s("Directory", 0),
      s("Directory", 1),
    ]);
    expect(uncertain("/var/www")).toEqual([s("Directory", 2)]);
    expect(uncertain("/opt")).toEqual([]);
    expect(
      model
        .directoriesCovering("/srv/www/app/admin", null)
        .sections.map((info) => info.section),
    ).toEqual([s("Directory", 3)]);
  });

  it("answers coverOf for the outermost plain <Directory> around a node", () => {
    const { model, s, d } = build(
      conf(
        '<Directory "/srv">',
        "</Directory>",
        '<Directory "/srv/www">',
        '  <Files "a.html">',
        "    Header set A b",
        "  </Files>",
        "</Directory>",
        '<Location "/app">',
        "  Header set C d",
        "</Location>",
        "<Directory ~ ^/srv/x>",
        "  Header set E f",
        "</Directory>",
      ),
    );
    expect(
      model.coverOf(d("Header", 0))?.sections.map((info) => info.section),
    ).toEqual([s("Directory", 0), s("Directory", 1)]);
    expect(model.coverOf(s("Directory", 1))).toBe(
      model.coverOf(d("Header", 0)),
    );
    expect(model.coverOf(d("Header", 1))).toBeNull();
    expect(model.coverOf(d("Header", 2))).toBeNull();
  });

  it("relates two sections as comparing their paths would", () => {
    const paths = [
      "/",
      "/srv",
      "/srv/",
      "/srv/www",
      "/srv/www/app",
      "/srv/wwwroot",
      "/var/www",
      "/srv/*/public",
      "/srv/www/*",
      "/srv/www/a?c",
      "/srv/w*",
      "srv/www",
      "*",
    ];
    const { model, d } = build(
      conf(
        ...paths.flatMap((path, nth) => [
          `<Directory "${path}">`,
          `  Header set X-${nth} b`,
          "</Directory>",
        ]),
      ),
    );
    const expected = {
      same: "same",
      ancestor: "enclosing",
      descendant: "enclosed",
      unrelated: "sibling",
      unknown: "unknown",
    } as const;
    const wrong: string[] = [];
    for (const [i, first] of paths.entries()) {
      for (const [j, second] of paths.entries()) {
        if (i === j) continue;
        const got = model.scopeRelation(d("Header", i), d("Header", j));
        const want = expected[pathRelation(first, second)];
        if (got !== want) {
          wrong.push(`${first} against ${second}: ${got}, not ${want}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe("nearestInScope", () => {
  const config = conf(
    "RewriteEngine Off",
    "<VirtualHost *:80>",
    "  RewriteEngine On",
    '  <Directory "/srv/www">',
    "    RewriteEngine Off",
    "    RewriteEngine On",
    "  </Directory>",
    '  <Directory "/srv/www/app">',
    "    RewriteRule ^a$ b",
    '    <Files "x">',
    "      RewriteRule ^c$ d",
    "    </Files>",
    "  </Directory>",
    "  RewriteRule ^e$ f",
    "</VirtualHost>",
    "RewriteRule ^g$ h",
  );

  it("is the first entry of directivesInScope, at every place", () => {
    const { model, d } = build(config);
    for (const nth of [0, 1, 2, 3]) {
      const rule = d("RewriteRule", nth);
      expect(model.scope.nearestInScope(rule, "RewriteEngine")).toEqual(
        model.directivesInScope(rule, "RewriteEngine")[0],
      );
    }
    expect(
      model.scope.nearestInScope(d("RewriteRule", 0), "RewriteEngine"),
    ).toMatchObject({ directive: d("RewriteEngine", 3), level: "directory" });
    expect(
      model.scope.nearestInScope(d("RewriteRule", 3), "RewriteEngine"),
    ).toMatchObject({ directive: d("RewriteEngine", 0), level: "top-level" });
  });

  it("is undefined when no line applies", () => {
    const { model, d } = build(config);
    expect(
      model.scope.nearestInScope(d("RewriteRule", 0), "RewriteBase"),
    ).toBeUndefined();
  });
});

/** A file with many layers, most of them without the line asked about. */
const LAYERS = conf(
  "Header set X top",
  '<Directory "/srv">',
  "  Header set X srv-1",
  "  Header set X srv-2",
  "</Directory>",
  '<Directory "/srv/www">',
  "  SetEnv IN_WWW 1",
  "</Directory>",
  '<Directory "/srv/www/app">',
  "  SetEnv IN_APP 1",
  "</Directory>",
  '<Directory "/srv/www/app/">',
  "  Header set X app-again",
  "</Directory>",
  '<Directory "/srv/www/app/admin">',
  "  SetEnv IN_ADMIN 1",
  '  <Files "*.php">',
  "    SetEnv IN_FILES 1",
  "    <If \"-n req('X')\">",
  "      SetEnv IN_IF 1",
  "    </If>",
  "  </Files>",
  "</Directory>",
  '<Directory "/srv/www/app/admin">',
  "  Header set X admin-again",
  "</Directory>",
  '<Directory "/srv/www/other">',
  "  Header set X other",
  "</Directory>",
  "<VirtualHost *:80>",
  "  Header set X host",
  '  <Directory "/srv/www">',
  "    Header set X host-www",
  '    <Files "*.txt">',
  "      SetEnv IN_HOST_FILES 1",
  "    </Files>",
  "  </Directory>",
  '  <Directory "/srv/www/app/admin/deep">',
  "    SetEnv IN_HOST_DEEP 1",
  "  </Directory>",
  "</VirtualHost>",
  '<Location "/app">',
  "  SetEnv IN_LOCATION 1",
  "</Location>",
);

/** The list as a plain walk over every layer gives it, with or without lines. */
function walked(model: ConfigModel, node: Node, ...names: string[]) {
  const where =
    node.type === "section" ? model.inside(node) : model.context(node);
  const found: unknown[] = [];
  let distance = 0;
  const layer = (scope: Section | null, level: string): void => {
    const lines = model.scope.directivesOf(scope, ...names);
    for (const directive of lines.toReversed()) {
      found.push({ directive, level, scope, distance });
    }
    distance++;
  };
  for (const info of where.directories.toReversed()) {
    layer(info.section, "section");
  }
  const outermost = where.directories[0];
  if (outermost?.plainDirectory && outermost.path !== null) {
    const cover = model.scope.directoriesCovering(
      outermost.path,
      where.virtualHost,
    );
    for (const other of cover.sections.toReversed()) {
      if (other.section !== outermost.section) {
        layer(other.section, "directory");
      }
    }
  }
  if (where.virtualHost) layer(where.virtualHost, "virtual-host");
  layer(null, "top-level");
  return found;
}

describe("eachInScope", () => {
  it("gives what a walk over every layer gives, with the layers without a line counted", () => {
    const { model, d } = build(LAYERS);
    let entries = 0;
    for (const node of model.nodes) {
      if (node.type !== "directive" && node.type !== "section") continue;
      for (const names of [["Header"], ["SetEnv"], ["Header", "SetEnv"]]) {
        const expected = walked(model, node, ...names);
        expect([...model.scope.eachInScope(node, ...names)]).toEqual(expected);
        expect(model.directivesInScope(node, ...names)).toEqual(expected);
        expect(model.scope.nearestInScope(node, ...names)).toEqual(expected[0]);
        entries += expected.length;
      }
    }
    expect(entries).toBeGreaterThan(200);
    // Seen from the <If>: two sections and three layers of directories
    // have no Header line, and each still counts as a step.
    expect(
      model
        .directivesInScope(d("SetEnv", 4), "Header")
        .map((found) => [found.directive.args[2]!.value, found.distance]),
    ).toEqual([
      ["admin-again", 3],
      ["app-again", 4],
      ["srv-2", 7],
      ["srv-1", 7],
      ["top", 8],
    ]);
  });

  it("hands out one entry at a time", () => {
    const { model, d } = build(LAYERS);
    const entries = model.scope.eachInScope(d("SetEnv", 4), "Header");
    expect(entries.next().value?.directive).toBe(d("Header", 4));
    expect(entries.next().value?.directive).toBe(d("Header", 3));
    expect(entries.return?.(undefined).done).toBe(true);
  });
});

describe("placeIndex", () => {
  it("sorts every line into the group its relation to the place says", () => {
    const { model } = build(LAYERS);
    const lines = model.directives("Header", "SetEnv");
    const index = model.scope.placeIndex(lines, model.context);
    const wrong: string[] = [];
    const seen = new Set<string>();
    for (const at of lines) {
      const where = model.context(at);
      const groups = {
        covering: new Set(index.covering(where)),
        below: new Set(index.below(where)),
        other: new Set(index.other(where)),
      };
      expect(new Set(index.near(where)).size).toBe(
        groups.covering.size + groups.below.size + groups.other.size,
      );
      expect(index.hasBelow(where)).toBe(groups.below.size > 0);
      for (const line of lines) {
        const relation = model.scope.relateContexts(model.context(line), where);
        let group = "none";
        if (groups.covering.has(line)) group = "covering";
        else if (groups.below.has(line)) group = "below";
        else if (groups.other.has(line)) group = "other";
        seen.add(`${group} ${relation}`);
        const fits =
          group === "covering"
            ? relation === "same" || relation === "enclosing"
            : group === "below"
              ? relation === "enclosed" || relation === "unknown"
              : group === "other" ||
                relation === "sibling" ||
                relation === "other-virtual-host";
        if (!fits) {
          wrong.push(
            `${line.args.at(-1)?.value} from ${at.args.at(-1)?.value}: ${group}, ${relation}`,
          );
        }
      }
    }
    expect(wrong).toEqual([]);
    for (const pair of [
      "covering same",
      "covering enclosing",
      "below enclosed",
      "below unknown",
      "other unknown",
      "none sibling",
      "none other-virtual-host",
    ]) {
      expect(seen).toContain(pair);
    }
  });

  it("gives every line for a place outside the plain <Directory> sections", () => {
    const { model, d } = build(LAYERS);
    const lines = model.directives("Header", "SetEnv");
    const index = model.scope.placeIndex(lines, model.context);
    // Seen from <Location>: all of the main server, nothing of the virtual host.
    const near = index.near(model.context(d("SetEnv", 7)));
    expect(near).toHaveLength(
      lines.filter((line) => model.context(line).virtualHost === null).length,
    );
    expect(index.below(model.context(d("SetEnv", 7)))).toEqual([]);
  });
});

describe("directivesMaybeInScope", () => {
  it("is every line whose relation to the place is unknown, in file order, one list per place", () => {
    const { model } = build(LAYERS);
    const lines = model.directives("Header", "SetEnv");
    for (const at of lines) {
      const where = model.context(at);
      const expected = lines.filter(
        (line) =>
          model.scope.relateContexts(model.context(line), where) === "unknown",
      );
      const found = model.directivesMaybeInScope(at, "Header", "SetEnv");
      expect(found).toEqual(expected);
      expect(model.directivesMaybeInScope(at, "Header", "SetEnv")).toBe(found);
    }
  });
});

describe("directivesInHost", () => {
  it("gives the lines of one virtual host, or those outside every host", () => {
    const { model, s, d } = build(
      conf(
        "Header set A 1",
        "<VirtualHost *:80>",
        "  Header set B 2",
        '  <Directory "/srv/www">',
        "    Header set C 3",
        "    SetEnv D 4",
        "  </Directory>",
        "</VirtualHost>",
        "<VirtualHost *:81>",
        "  <IfDefine !X>",
        "  </IfDefine>",
        "  Header set E 5",
        "</VirtualHost>",
        '<Directory "/srv">',
        "  Header set F 6",
        "</Directory>",
      ),
    );
    const { scope } = model;
    expect(scope.directivesInHost(null, "Header")).toEqual([
      d("Header", 0),
      d("Header", 4),
    ]);
    expect(scope.directivesInHost(s("VirtualHost", 0), "header")).toEqual([
      d("Header", 1),
      d("Header", 2),
    ]);
    expect(
      scope.directivesInHost(s("VirtualHost", 0), "SetEnv", "Header"),
    ).toEqual([d("Header", 1), d("Header", 2), d("SetEnv")]);
    expect(scope.directivesInHost(s("VirtualHost", 1), "SetEnv")).toEqual([]);
    expect(scope.directivesInHost(s("VirtualHost", 1), "Header")).toBe(
      scope.directivesInHost(s("VirtualHost", 1), "Header"),
    );
  });

  it("looks only at the node's own host and the main server in directivesMaybeInScope", () => {
    const { model, d } = build(
      conf(
        '<Location "/a">',
        "  Header set A 1",
        "</Location>",
        "<VirtualHost *:80>",
        '  <Location "/b">',
        "    Header set B 2",
        "  </Location>",
        '  <Directory "/srv/www">',
        "    Header set C 3",
        "  </Directory>",
        "</VirtualHost>",
        "<VirtualHost *:81>",
        '  <Location "/c">',
        "    Header set D 4",
        "  </Location>",
        "</VirtualHost>",
      ),
    );
    expect(model.directivesMaybeInScope(d("Header", 2), "Header")).toEqual([
      d("Header", 0),
      d("Header", 1),
    ]);
  });
});

describe("directivesNear", () => {
  it("leaves out lines of sibling directories, and no other line", () => {
    const paths = [
      "/srv/www",
      "/srv/www/app",
      "/srv/www/app/admin",
      "/srv/www/files",
      "/srv",
      "/var/www",
      "/srv/www/a*",
      "/",
    ];
    const { model, d } = build(
      conf(
        "Header set X-Top 1",
        ...paths.flatMap((path, nth) => [
          `<Directory "${path}">`,
          `  Header set X-${nth} b`,
          '  <Files "a">',
          `    Header set X-File-${nth} c`,
          "  </Files>",
          "</Directory>",
        ]),
        '<Location "/app">',
        "  Header set X-Location 1",
        "</Location>",
      ),
    );
    const all = model.directives("Header");
    const wrong: string[] = [];
    for (const line of all) {
      const where = model.context(line);
      const near = new Set(model.scope.directivesNear(where, null, "Header"));
      for (const other of all) {
        const relation = model.scope.relateContexts(
          model.context(other),
          where,
        );
        // Only a sibling may be left out.
        if (!near.has(other) && relation !== "sibling") {
          wrong.push(
            `${other.args[1]?.value} seen from ${line.args[1]?.value}: ${relation}`,
          );
        }
      }
    }
    expect(wrong).toEqual([]);
    // From /srv/www/app the lines of /srv/www/files and /var/www are left out.
    const fromApp = model.scope.directivesNear(
      model.context(d("Header", 3)),
      null,
      "Header",
    );
    expect(fromApp).not.toContain(d("Header", 7));
    expect(fromApp).not.toContain(d("Header", 11));
    expect(fromApp).toContain(d("Header", 1));
    expect(fromApp).toContain(d("Header", 5));
  });
});
