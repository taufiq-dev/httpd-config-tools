import { describe, expect, it } from "vitest";
import {
  applyOptionWords,
  DEFAULT_OPTIONS,
  mergeOptions,
  optionBits,
  UNSET_OPTIONS,
  type OptionBit,
  type OptionsState,
} from "./options.ts";
import { build, conf } from "./test-support.ts";

const sorted = (set: ReadonlySet<OptionBit>): OptionBit[] =>
  [...set].toSorted();
const section = (...lines: string[][]): OptionsState =>
  lines.reduce(applyOptionWords, UNSET_OPTIONS);

describe("optionBits", () => {
  it("maps each word, without case and with a sign", () => {
    expect(optionBits("Indexes")).toEqual(["Indexes"]);
    expect(optionBits("+includes")).toEqual(["Includes", "IncludesExec"]);
    expect(optionBits("INCLUDESNOEXEC")).toEqual(["Includes"]);
    expect(optionBits("-FollowSymLinks")).toEqual(["FollowSymLinks"]);
    expect(optionBits("SymLinksIfOwnerMatch")).toEqual([
      "SymLinksIfOwnerMatch",
    ]);
    expect(optionBits("ExecCGI")).toEqual(["ExecCGI"]);
    expect(optionBits("MultiViews")).toEqual(["MultiViews"]);
    expect(optionBits("None")).toEqual([]);
  });

  it("gives All everything except MultiViews", () => {
    const all = optionBits("All")!;
    expect(all).not.toContain("MultiViews");
    expect([...all].toSorted()).toEqual([
      "ExecCGI",
      "FollowSymLinks",
      "Includes",
      "IncludesExec",
      "Indexes",
    ]);
  });

  it("is null for a word the server rejects", () => {
    expect(optionBits("Index")).toBeNull();
    expect(optionBits("+Bogus")).toBeNull();
  });
});

describe("applyOptionWords", () => {
  it("resets on the first unsigned word and marks the section explicit", () => {
    const state = applyOptionWords(DEFAULT_OPTIONS, ["Indexes", "ExecCGI"]);
    expect(sorted(state.opts)).toEqual(["ExecCGI", "Indexes"]);
    expect(state.explicit).toBe(true);
  });

  it("records +word in add and -word in remove, each undoing the other", () => {
    const plus = applyOptionWords(UNSET_OPTIONS, ["+Indexes"]);
    expect(sorted(plus.add)).toEqual(["Indexes"]);
    expect(sorted(plus.opts)).toEqual(["Indexes"]);
    expect(plus.explicit).toBe(false);
    const minus = applyOptionWords(plus, ["-Indexes"]);
    expect(sorted(minus.add)).toEqual([]);
    expect(sorted(minus.remove)).toEqual(["Indexes"]);
    expect(sorted(minus.opts)).toEqual([]);
    const back = applyOptionWords(minus, ["+Indexes"]);
    expect(sorted(back.remove)).toEqual([]);
    expect(sorted(back.add)).toEqual(["Indexes"]);
  });

  it("accepts signed words after a leading None or All", () => {
    // httpd -t accepts "Options None +Includes" and "Options All -Includes".
    const none = applyOptionWords(UNSET_OPTIONS, ["None", "+Includes"]);
    expect(none.explicit).toBe(true);
    expect(none.opts.has("Includes")).toBe(true);
    const all = applyOptionWords(UNSET_OPTIONS, ["All", "-Includes"]);
    expect(all.opts.has("Includes")).toBe(false);
    expect(all.opts.has("Indexes")).toBe(true);
  });

  it("skips a word it does not know", () => {
    const state = applyOptionWords(UNSET_OPTIONS, ["Bogus", "+Indexes"]);
    expect(sorted(state.opts)).toEqual(["Indexes"]);
  });

  it("clears the SSI switch with -Includes and with -IncludesNOEXEC", () => {
    // Measured on a running server: parent "Options Includes", child "Options -IncludesNOEXEC": no SSI.
    const parent = section(["Includes"]);
    expect(
      mergeOptions(parent, section(["-IncludesNOEXEC"])).opts.has("Includes"),
    ).toBe(false);
    expect(
      mergeOptions(parent, section(["-Includes"])).opts.has("Includes"),
    ).toBe(false);
  });
});

describe("mergeOptions", () => {
  it("lets an explicit section replace everything", () => {
    const base = section(["+Includes", "+Indexes"]);
    const merged = mergeOptions(
      mergeOptions(DEFAULT_OPTIONS, base),
      section(["ExecCGI"]),
    );
    expect(sorted(merged.opts)).toEqual(["ExecCGI"]);
    expect(sorted(merged.add)).toEqual([]);
  });

  it("folds + and - into what is inherited", () => {
    const merged = mergeOptions(
      mergeOptions(DEFAULT_OPTIONS, section(["+Indexes"])),
      section(["-FollowSymLinks", "+ExecCGI"]),
    );
    expect(sorted(merged.opts)).toEqual(["ExecCGI", "Indexes"]);
    expect(sorted(merged.remove)).toEqual(["FollowSymLinks"]);
    expect(sorted(merged.add)).toEqual(["ExecCGI", "Indexes"]);
  });

  it("drops the right to run commands when a section below asks for IncludesNOEXEC", () => {
    const merged = mergeOptions(
      section(["Includes"]),
      section(["+IncludesNOEXEC"]),
    );
    expect(merged.opts.has("Includes")).toBe(true);
    expect(merged.opts.has("IncludesExec")).toBe(false);
  });
});

/** Builds nested directories, one per level, and returns the SSI answer at each. */
function ssiAt(levels: string[][]): string[] {
  const lines: string[] = [];
  levels.forEach((options, i) => {
    const path = "/srv/www" + "/d".repeat(i);
    lines.push(`<Directory "${path}">`);
    for (const line of options) lines.push(`  ${line}`);
    lines.push(`  SetEnv LEVEL ${i}`, "</Directory>");
  });
  const { model, d } = build(conf(...lines));
  return levels.map((_, i) => model.optionsAt(d("SetEnv", i)).ssi);
}

describe("effective Options: the measured cases", () => {
  it("o1: no Options anywhere leaves only FollowSymLinks", () => {
    const { model, d } = build(
      conf('<Directory "/srv/www">', "  SetEnv A 1", "</Directory>"),
    );
    const options = model.optionsAt(d("SetEnv"));
    expect(options.ssi).toBe("no");
    expect(options.has("FollowSymLinks")).toBe("yes");
    expect(options.symlinks).toBe("yes");
    expect(options.inherited).toBe(true);
    expect(options.certain).toBe(true);
  });

  it.each([
    ["o2", "Options +Includes"],
    ["o3", "Options Includes"],
    ["o4", "Options IncludesNOEXEC"],
    ["o13", "Options All"],
  ])("%s: %s allows SSI", (_, line) => {
    expect(ssiAt([[line]])).toEqual(["yes"]);
  });

  it("o5: an absolute form in the child replaces the parent's", () => {
    expect(ssiAt([["Options Includes"], ["Options Indexes"]])).toEqual([
      "yes",
      "no",
    ]);
  });

  it("o6: a + form in the child keeps the parent's", () => {
    expect(ssiAt([["Options Includes"], ["Options +Indexes"]])).toEqual([
      "yes",
      "yes",
    ]);
  });

  it("o7: - in the child removes", () => {
    expect(ssiAt([["Options +Includes"], ["Options -Includes"]])).toEqual([
      "yes",
      "no",
    ]);
  });

  it("o8: -IncludesNOEXEC in the child also removes", () => {
    expect(ssiAt([["Options Includes"], ["Options -IncludesNOEXEC"]])).toEqual([
      "yes",
      "no",
    ]);
  });

  it("o9: a + word before an absolute line is lost there and comes back one level down", () => {
    expect(
      ssiAt([
        ["Options +Includes", "Options Indexes"],
        ["Options +FollowSymLinks"],
      ]),
    ).toEqual(["no", "yes"]);
  });

  it("o10: a + line after an absolute line adds", () => {
    expect(ssiAt([["Options Indexes", "Options +Includes"]])).toEqual(["yes"]);
  });

  it("o11: a <Files> nested in the directory can switch SSI on for one file", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/www">',
        "  Options None",
        "  SetEnv IN_DIR 1",
        '  <Files "a.shtml">',
        "    Options +Includes",
        "    SetEnv IN_FILES 1",
        "  </Files>",
        "</Directory>",
      ),
    );
    expect(model.optionsAt(d("SetEnv", 0)).ssi).toBe("no");
    expect(model.optionsAt(d("SetEnv", 1)).ssi).toBe("yes");
    // The directory-level answer comes with a pointer to the line that may differ.
    expect(
      model.optionsModel.enabledElsewhere(d("SetEnv", 0), "Includes"),
    ).toEqual([d("Options", 1)]);
  });

  it("o12: a <Location> with Options None is merged after the <Directory>", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/www">',
        "  Options Includes",
        "</Directory>",
        '<Location "/">',
        "  Options None",
        "  SetEnv IN_LOCATION 1",
        "</Location>",
      ),
    );
    expect(model.optionsAt(d("SetEnv")).ssi).toBe("no");
  });

  it("o14: a <DirectoryMatch> with +Includes beats a <Directory> with None", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/www">',
        "  Options None",
        "  SetEnv IN_DIR 1",
        "</Directory>",
        '<DirectoryMatch "^/srv/www">',
        "  Options +Includes",
        "  SetEnv IN_MATCH 1",
        "</DirectoryMatch>",
      ),
    );
    expect(model.optionsAt(d("SetEnv", 1)).ssi).toBe("yes");
    expect(model.optionsAt(d("SetEnv", 0)).ssi).toBe("no");
    expect(
      model.optionsModel.enabledElsewhere(d("SetEnv", 0), "Includes"),
    ).toEqual([d("Options", 1)]);
  });

  it("o15: a <Location> alone with +Includes allows SSI", () => {
    const { model, d } = build(
      conf(
        '<Location "/ssi">',
        "  Options +Includes",
        "  SetEnv A 1",
        "</Location>",
      ),
    );
    expect(model.optionsAt(d("SetEnv")).ssi).toBe("yes");
  });

  it("o16: the longer path is merged later, whatever the order in the file", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/www/o16/c">',
        "  Options -Includes",
        "  SetEnv CHILD 1",
        "</Directory>",
        '<Directory "/srv/www/o16">',
        "  Options +Includes",
        "  SetEnv PARENT 1",
        "</Directory>",
      ),
    );
    expect(model.optionsAt(d("SetEnv", 0)).ssi).toBe("no");
    expect(model.optionsAt(d("SetEnv", 1)).ssi).toBe("yes");
  });

  it("o17: an absolute line in the middle cuts the chain", () => {
    expect(
      ssiAt([
        ["Options +Includes"],
        ["Options Indexes"],
        ["Options +MultiViews"],
      ]),
    ).toEqual(["yes", "no", "no"]);
  });
});

describe("effective Options: layers", () => {
  it("starts from the server-level lines", () => {
    const { model, d } = build(
      conf(
        "Options +Includes -FollowSymLinks",
        '<Directory "/srv/www">',
        "  SetEnv A 1",
        "</Directory>",
      ),
    );
    const options = model.optionsAt(d("SetEnv"));
    expect(options.ssi).toBe("yes");
    expect(options.symlinks).toBe("no");
    expect(model.optionsAt(d("Options")).ssi).toBe("yes");
  });

  it("merges a virtual host over the main server", () => {
    const { model, d } = build(
      conf(
        "Options Includes",
        "<VirtualHost *:80>",
        "  Options +Indexes",
        "  SetEnv A 1",
        "</VirtualHost>",
        "<VirtualHost *:81>",
        "  Options Indexes",
        "  SetEnv B 1",
        "</VirtualHost>",
      ),
    );
    const first = model.optionsAt(d("SetEnv", 0));
    expect([first.ssi, first.has("Indexes")]).toEqual(["yes", "yes"]);
    const second = model.optionsAt(d("SetEnv", 1));
    expect([second.ssi, second.has("Indexes")]).toEqual(["no", "yes"]);
    expect(second.inherited).toBe(false);
  });

  it("applies a main-server <Directory> inside a virtual host", () => {
    const { model, d, s } = build(
      conf(
        '<Directory "/srv/www">',
        "  Options +Includes",
        "</Directory>",
        "<VirtualHost *:80>",
        '  <Directory "/srv/www/app">',
        "    SetEnv A 1",
        "  </Directory>",
        "</VirtualHost>",
      ),
    );
    const options = model.optionsAt(d("SetEnv"));
    expect(options.ssi).toBe("yes");
    expect(options.chain.map((step) => step.scope)).toEqual([
      null,
      s("VirtualHost"),
      s("Directory", 0),
      s("Directory", 1),
    ]);
  });

  it("answers for a path of the file system", () => {
    const { model } = build(
      conf('<Directory "/srv/www">', "  Options +ExecCGI", "</Directory>"),
    );
    expect(
      model.optionsModel.optionsForPath("/srv/www/cgi", null).has("ExecCGI"),
    ).toBe("yes");
    expect(
      model.optionsModel.optionsForPath("/var/www", null).has("ExecCGI"),
    ).toBe("no");
  });

  it("is not certain when an Options word is a template tag", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/www">',
        "  Options {{options}}",
        "  SetEnv A 1",
        "</Directory>",
      ),
    );
    const options = model.optionsAt(d("SetEnv"));
    expect(options.certain).toBe(false);
    expect(options.ssi).toBe("unknown");
    expect(options.symlinks).toBe("unknown");
  });

  it("is certain again below an absolute line", () => {
    const { model, d } = build(
      conf(
        "Options {{options}}",
        '<Directory "/srv/www">',
        "  Options Indexes",
        "  SetEnv A 1",
        "</Directory>",
      ),
    );
    const options = model.optionsAt(d("SetEnv"));
    expect(options.certain).toBe(true);
    expect(options.ssi).toBe("no");
  });

  it("is not certain when a wildcard <Directory> with Options may also match", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/*/public">',
        "  Options +Includes",
        "</Directory>",
        '<Directory "/srv/www/public">',
        "  SetEnv A 1",
        "</Directory>",
      ),
    );
    expect(model.optionsAt(d("SetEnv")).ssi).toBe("unknown");
  });

  it("is not certain for an Options line inside a section that may be skipped", () => {
    const { model, d } = build(
      conf(
        "<IfDefine SSI>",
        "  Options +Includes",
        "</IfDefine>",
        "SetEnv A 1",
      ),
    );
    expect(model.optionsAt(d("SetEnv")).ssi).toBe("unknown");
  });

  it("does not know what a .htaccess inherits, unless it has an absolute line", () => {
    const relative = build(conf("Options +Indexes", "SetEnv A 1"), {
      fileKind: "htaccess",
    });
    expect(relative.model.optionsAt(relative.d("SetEnv")).ssi).toBe("unknown");
    const absolute = build(conf("Options Indexes", "SetEnv A 1"), {
      fileKind: "htaccess",
    });
    const options = absolute.model.optionsAt(absolute.d("SetEnv"));
    expect([options.ssi, options.has("Indexes"), options.certain]).toEqual([
      "no",
      "yes",
      true,
    ]);
  });

  it("lists every Options line elsewhere for a node outside a plain <Directory>", () => {
    const { model, d } = build(
      conf(
        "AddOutputFilter INCLUDES .shtml",
        '<Directory "/srv/www">',
        "  Options +Includes",
        "</Directory>",
        "<VirtualHost *:80>",
        '  <Directory "/srv/other">',
        "    Options Includes",
        "  </Directory>",
        "</VirtualHost>",
        '<Location "/x">',
        "  Options -Includes +Indexes",
        "</Location>",
      ),
    );
    // The filter is at main-server level: SSI is off there, but the main
    // server's directory switches it on. The virtual host's does not apply.
    expect(model.optionsAt(d("AddOutputFilter")).ssi).toBe("no");
    expect(
      model.optionsModel.enabledElsewhere(d("AddOutputFilter"), "Includes"),
    ).toEqual([d("Options", 0)]);
  });
});

describe("enabledElsewhere on a file with every kind of place", () => {
  const PATHS = [
    "/srv",
    "/srv/www",
    "/srv/www/app",
    "/srv/www/app/admin",
    "/srv/www/files",
    "/srv/www/a*",
    "/var/www",
  ];
  const body = (indent: string): string[] => [
    `${indent}Options +Indexes`,
    ...PATHS.flatMap((path, nth) => [
      `${indent}<Directory "${path}">`,
      `${indent}  Options ${nth % 3 === 1 ? "-Indexes" : "+Indexes"}`,
      `${indent}  <Files "a${nth}">`,
      `${indent}    Options ${nth % 2 ? "+Indexes" : "+Includes"}`,
      `${indent}  </Files>`,
      `${indent}</Directory>`,
    ]),
    `${indent}<Location "/app">`,
    `${indent}  Options +Indexes`,
    `${indent}</Location>`,
    `${indent}<IfDefine MAYBE>`,
    `${indent}  <Directory "/srv/www/app">`,
    `${indent}    Options +Indexes`,
    `${indent}  </Directory>`,
    `${indent}</IfDefine>`,
  ];
  const text = conf(
    ...body(""),
    "<VirtualHost *:80>",
    ...body("  "),
    "</VirtualHost>",
    "<VirtualHost *:81>",
    '  <Directory "/srv/www">',
    "    Options +Indexes",
    "  </Directory>",
    "</VirtualHost>",
  );

  it("lists the lines outside the merge chain that may apply, as a walk over every Options line does", () => {
    const { model } = build(text);
    const all = model.directives("Options");
    let listed = 0;
    for (const node of model.nodes) {
      if (node.type !== "directive" && node.type !== "section") continue;
      const where =
        node.type === "section" ? model.inside(node) : model.context(node);
      for (const bit of ["Indexes", "Includes", "ExecCGI"] as const) {
        const chain = new Set(
          model.optionsAt(node).chain.map((step) => step.scope),
        );
        const expected = all.filter((line) => {
          const on = line.args.some(
            (arg) =>
              !arg.value.startsWith("-") &&
              (optionBits(arg.value)?.includes(bit) ?? false),
          );
          const other = model.context(line);
          if (!on || chain.has(other.scope)) return false;
          if (other.directories.length === 0) return false;
          const relation = model.scope.relateContexts(other, where);
          return relation === "unknown" || relation === "enclosed";
        });
        const found = model.optionsModel.enabledElsewhere(node, bit);
        expect(found).toEqual(expected);
        listed += found.length;
        // The short question, asked of a model that has made no list yet.
        const fresh = build(text).model;
        const same = fresh.nodes.find(
          (other) => other.range.start.offset === node.range.start.offset,
        )!;
        expect(fresh.optionsModel.isEnabledElsewhere(same, bit)).toBe(
          expected.length > 0,
        );
        expect(model.optionsModel.isEnabledElsewhere(node, bit)).toBe(
          expected.length > 0,
        );
      }
    }
    expect(listed).toBeGreaterThan(300);
  });

  it("gives the nodes of one place one list", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/www">',
        "  SetEnv A 1",
        "  SetEnv B 2",
        "</Directory>",
        '<Directory "/srv/www/app">',
        "  Options +Indexes",
        "</Directory>",
      ),
    );
    const first = model.optionsModel.enabledElsewhere(
      d("SetEnv", 0),
      "Indexes",
    );
    expect(first).toEqual([d("Options")]);
    expect(model.optionsModel.enabledElsewhere(d("SetEnv", 1), "Indexes")).toBe(
      first,
    );
  });

  it("writes the chain of a place out once", () => {
    const { model, d } = build(
      conf(
        "Options +Indexes",
        '<Directory "/srv/www">',
        "  Options +Includes",
        "  SetEnv A 1",
        "  SetEnv B 2",
        "</Directory>",
      ),
    );
    const chain = model.optionsAt(d("SetEnv", 0)).chain;
    expect(chain.map((step) => step.scope?.name ?? null)).toEqual([
      null,
      "Directory",
    ]);
    expect(model.optionsAt(d("SetEnv", 1)).chain).toBe(chain);
  });
});

/** The AllowOverride facts of one line written inside a `<Directory>`. */
function overrideOf(line: string) {
  const { model, d } = build(
    conf('<Directory "/srv/www">', `  ${line}`, "</Directory>"),
  );
  return model.allowOverrideAt(d("AllowOverride"));
}

describe("AllowOverride", () => {
  it("is not set when no line applies: the server then answers 500 for any .htaccess line", () => {
    const { model, d } = build(
      conf('<Directory "/srv/www">', "  SetEnv A 1", "</Directory>"),
    );
    const info = model.allowOverrideAt(d("SetEnv"));
    expect(info).toMatchObject({
      set: false,
      none: false,
      all: false,
      directive: null,
    });
    expect(info.allows("fileinfo")).toBe("no");
  });

  it("tells an explicit None", () => {
    const { model, d } = build(
      conf('<Directory "/srv/www">', "  AllowOverride None", "</Directory>"),
    );
    expect(model.allowOverrideAt(d("AllowOverride"))).toMatchObject({
      set: true,
      none: true,
      all: false,
    });
  });

  it("grants everything with All", () => {
    const { model, d } = build(
      conf('<Directory "/srv/www">', "  AllowOverride All", "</Directory>"),
    );
    const info = model.allowOverrideAt(d("AllowOverride"));
    expect(info).toMatchObject({
      set: true,
      none: false,
      all: true,
      options: "any",
    });
    expect(info.allows("authconfig")).toBe("yes");
    expect(info.allowsOption("Includes")).toBe("yes");
  });

  it("lets a .htaccess change Options only with Options or Options=", () => {
    // Measured: "AllowOverride Options" lets a .htaccess say "Options +Includes";
    // "Options=Indexes" answers 500 "Option Includes not allowed here".
    expect(overrideOf("AllowOverride Options").allowsOption("Includes")).toBe(
      "yes",
    );
    expect(
      overrideOf("AllowOverride Options=Indexes").allowsOption("Includes"),
    ).toBe("no");
    expect(
      overrideOf("AllowOverride Options=Indexes").allowsOption("Indexes"),
    ).toBe("yes");
    expect(
      overrideOf("AllowOverride options=indexes,MultiViews").allowsOption(
        "MultiViews",
      ),
    ).toBe("yes");
    expect(overrideOf("AllowOverride FileInfo").allowsOption("Includes")).toBe(
      "no",
    );
    expect(
      overrideOf("AllowOverride FileInfo AuthConfig").allows("fileinfo"),
    ).toBe("yes");
    expect(
      overrideOf("AllowOverride FileInfo AuthConfig").allows("limit"),
    ).toBe("no");
    expect(overrideOf("AllowOverride {{classes}}").allows("fileinfo")).toBe(
      "unknown",
    );
  });

  it("takes the line of the longest matching path, main server included", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/www/app">',
        "  AllowOverride None",
        "</Directory>",
        '<Directory "/srv">',
        "  AllowOverride All",
        "</Directory>",
        "<VirtualHost *:80>",
        '  <Directory "/srv/www/app/admin">',
        "    SetEnv A 1",
        "  </Directory>",
        '  <Directory "/srv/www">',
        "    SetEnv B 1",
        "  </Directory>",
        "</VirtualHost>",
      ),
    );
    expect(model.allowOverrideAt(d("SetEnv", 0)).directive).toBe(
      d("AllowOverride", 0),
    );
    expect(model.allowOverrideAt(d("SetEnv", 1)).directive).toBe(
      d("AllowOverride", 1),
    );
    expect(model.optionsModel.allowOverrideForPath("/var/www", null).set).toBe(
      false,
    );
  });

  it("ignores a line inside a regex section, and says nothing outside a <Directory>", () => {
    // Measured: AllowOverride in <DirectoryMatch> is accepted and ignored.
    const { model, d } = build(
      conf(
        '<DirectoryMatch "^/srv/www">',
        "  AllowOverride All",
        "</DirectoryMatch>",
        '<Directory "/srv/www">',
        "  SetEnv A 1",
        "</Directory>",
        "SetEnv B 1",
      ),
    );
    expect(model.allowOverrideAt(d("SetEnv", 0)).set).toBe(false);
    expect(model.allowOverrideAt(d("AllowOverride")).set).toBe(false);
    expect(model.allowOverrideAt(d("SetEnv", 1)).set).toBe(false);
  });

  it("finds an AllowOverrideList line the same way", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/www">',
        "  AllowOverride None",
        "  AllowOverrideList Redirect RedirectMatch",
        "</Directory>",
      ),
    );
    expect(model.allowOverrideAt(d("AllowOverride")).listDirective).toBe(
      d("AllowOverrideList"),
    );
  });
});

describe("Options in a .htaccess file", () => {
  const htaccess = { fileKind: "htaccess" } as const;

  it("knows the switches the file itself turns off or on", () => {
    const { model, d } = build(
      conf("Options -Includes +Indexes", "RewriteRule ^a$ b"),
      htaccess,
    );
    const options = model.optionsAt(d("RewriteRule"));
    // What the server configuration gives is in another file.
    expect(options.certain).toBe(false);
    expect(options.has("Includes")).toBe("no");
    expect(options.ssi).toBe("no");
    expect(options.has("Indexes")).toBe("yes");
    expect(options.has("ExecCGI")).toBe("unknown");
  });

  it("needs both symlink switches off to say that symlinks are not followed", () => {
    const one = build(conf("Options -FollowSymLinks"), htaccess);
    const options = one.model.optionsAt(one.d("Options"));
    expect(options.has("FollowSymLinks")).toBe("no");
    // SymLinksIfOwnerMatch may still come from the server configuration.
    expect(options.symlinks).toBe("unknown");

    const both = build(
      conf("Options -FollowSymLinks -SymLinksIfOwnerMatch"),
      htaccess,
    );
    expect(both.model.optionsAt(both.d("Options")).symlinks).toBe("no");

    const swapped = build(
      conf("Options -FollowSymLinks +SymLinksIfOwnerMatch"),
      htaccess,
    );
    expect(swapped.model.optionsAt(swapped.d("Options")).symlinks).toBe("yes");
  });

  it("takes the last word for a switch", () => {
    const { model, d } = build(
      conf("Options -Includes", "Options +Includes", "Header set A b"),
      htaccess,
    );
    expect(model.optionsAt(d("Header")).has("Includes")).toBe("yes");
  });

  it("stays unknown when a line of the file cannot be trusted", () => {
    const templated = build(
      conf("Options -Includes -{{more}}", "Header set A b"),
      htaccess,
    );
    expect(
      templated.model.optionsAt(templated.d("Header")).has("Includes"),
    ).toBe("unknown");
    const conditional = build(
      conf(
        "<IfDefine X>",
        "  Options -Includes",
        "</IfDefine>",
        "Header set A b",
      ),
      htaccess,
    );
    expect(
      conditional.model.optionsAt(conditional.d("Header")).has("Includes"),
    ).toBe("unknown");
  });

  it("knows a switch only inside the section that sets it", () => {
    const { model, d } = build(
      conf(
        '<Files "a.html">',
        "  Options -Includes",
        "</Files>",
        "Header set A b",
      ),
      htaccess,
    );
    expect(model.optionsAt(d("Options")).has("Includes")).toBe("no");
    expect(model.optionsAt(d("Header")).has("Includes")).toBe("unknown");
  });

  it("is certain after an absolute line, as before", () => {
    const { model, d } = build(conf("Options Indexes"), htaccess);
    const options = model.optionsAt(d("Options"));
    expect(options.certain).toBe(true);
    expect(options.has("Includes")).toBe("no");
    expect(options.has("Indexes")).toBe("yes");
  });

  it("does not guess in a server file, where the start is known", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/www">',
        "  Options -Includes +{{more}}",
        "</Directory>",
      ),
    );
    expect(model.optionsAt(d("Options")).has("Includes")).toBe("unknown");
  });
});

describe("the layers of plain directories", () => {
  it("gives the chain of every layer, in merge order, only when asked", () => {
    const { model, s, d } = build(
      conf(
        '<Directory "/srv/www/app">',
        "  Options +Includes",
        "</Directory>",
        '<Directory "/srv">',
        "  Options Indexes",
        "</Directory>",
        '<Directory "/srv/www">',
        "  SetEnv A 1",
        "</Directory>",
      ),
    );
    const options = model.optionsAt(d("Options", 0));
    expect(options.chain.map((step) => step.scope)).toEqual([
      null,
      s("Directory", 1),
      s("Directory", 2),
      s("Directory", 0),
    ]);
    expect(options.has("Indexes")).toBe("yes");
    expect(options.has("Includes")).toBe("yes");
    expect(options.has("FollowSymLinks")).toBe("no");
    // The same object on every call.
    expect(model.optionsAt(d("Options", 0))).toBe(options);
  });

  it("answers allowOverrideAt from the nearest layer that has a line", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv">',
        "  AllowOverride FileInfo",
        "  AllowOverrideList Header",
        "</Directory>",
        '<Directory "/srv/www">',
        "  AllowOverride None",
        "</Directory>",
        '<Directory "/srv/www/app">',
        "  SetEnv A 1",
        "</Directory>",
        '<Directory "/var/www">',
        "  SetEnv B 1",
        "</Directory>",
      ),
    );
    const info = model.allowOverrideAt(d("SetEnv", 0));
    expect(info.directive).toBe(d("AllowOverride", 1));
    expect(info.none).toBe(true);
    expect(model.allowOverrideAt(d("SetEnv", 1)).set).toBe(false);
    expect(model.allowOverrideAt(d("AllowOverride", 0)).directive).toBe(
      d("AllowOverride", 0),
    );
  });

  it("lists enabledElsewhere for the host of the node only", () => {
    const { model, d } = build(
      conf(
        '<Directory "/srv/www">',
        "  Options -Indexes",
        "</Directory>",
        '<Directory "/srv/www/pub">',
        "  Options +Indexes",
        "</Directory>",
        "<VirtualHost *:80>",
        '  <Directory "/srv/www/files">',
        "    Options +Indexes",
        "  </Directory>",
        "</VirtualHost>",
        "<VirtualHost *:81>",
        '  <Directory "/srv/www">',
        "    Header set A b",
        "  </Directory>",
        '  <Directory "/srv/www/other">',
        "    Options +Indexes",
        "  </Directory>",
        "</VirtualHost>",
      ),
    );
    expect(model.optionsModel.enabledElsewhere(d("Header"), "Indexes")).toEqual(
      [d("Options", 1), d("Options", 3)],
    );
    expect(
      model.optionsModel.enabledElsewhere(d("Options", 0), "Indexes"),
    ).toEqual([d("Options", 1)]);
  });
});
