import { describe, expect, it } from "vitest";
import type { LintOptions } from "../lint.ts";
import {
  moduleNameForm,
  moduleOfFile,
  mpmOfIdentifier,
  mpmsFor,
  suggestModuleName,
} from "./modules.ts";
import { build, conf, testCatalog } from "./test-support.ts";

const LOAD_HEADERS = "LoadModule headers_module modules/mod_headers.so";
const LOAD_OTHER = "LoadModule rewrite_module modules/mod_rewrite.so";
/** The LoadModule lines of the file are the server's whole list. */
const WHOLE: LintOptions = { wholeConfig: true };

/** The result of `<IfModule test>` placed after the given lines. */
function ifModule(
  test: string,
  before: string[] = [],
  options: LintOptions = {},
) {
  const { model, s } = build(
    conf(...before, `<IfModule ${test}>`, "</IfModule>"),
    options,
  );
  const result = model.modules.ifModule(s("IfModule"));
  if (!result) throw new Error("no IfModule result");
  return result;
}

describe("small helpers", () => {
  it("tells the form of a module name", () => {
    expect(moduleNameForm("headers_module")).toBe("identifier");
    expect(moduleNameForm("mod_headers.c")).toBe("source-file");
    expect(moduleNameForm("event.c")).toBe("source-file");
    expect(moduleNameForm("mod_headers")).toBe("other");
    expect(moduleNameForm("mod_headers.so")).toBe("other");
  });

  it("reads the MPM out of an identifier", () => {
    expect(mpmOfIdentifier("mpm_event_module")).toBe("event");
    expect(mpmOfIdentifier("mpm_prefork_module")).toBe("prefork");
    expect(mpmOfIdentifier("headers_module")).toBeNull();
  });

  it("knows which MPMs each MPM-only directive needs", () => {
    // Measured with httpd -L under each MPM.
    expect(mpmsFor("ThreadsPerChild")).toEqual(["worker", "event"]);
    expect(mpmsFor("ThreadLimit")).toEqual(["worker", "event"]);
    expect(mpmsFor("MinSpareThreads")).toEqual(["worker", "event"]);
    expect(mpmsFor("maxsparethreads")).toEqual(["worker", "event"]);
    expect(mpmsFor("MinSpareServers")).toEqual(["prefork"]);
    expect(mpmsFor("MaxSpareServers")).toEqual(["prefork"]);
    expect(mpmsFor("AsyncRequestWorkerFactor")).toEqual(["event"]);
    expect(mpmsFor("PidFile")).toBeNull();
    expect(mpmsFor("MaxRequestWorkers")).toBeNull();
  });
});

describe("<IfModule> names", () => {
  // Measured: mod_headers.c and headers_module match; the other spellings
  // silently skip the block.
  it.each([
    ["mod_headers.c", "yes"],
    ["headers_module", "yes"],
    ["MOD_HEADERS.C", "no"],
    ["Headers_Module", "no"],
    ["mod_headers", "no"],
    ["headers", "no"],
    ["mod_headers.so", "no"],
  ] as const)("%s with mod_headers loaded is %s", (name, expected) => {
    expect(ifModule(name, [LOAD_HEADERS]).result).toBe(expected);
  });

  it.each([
    // Loaded with: LoadModule mpm_prefork_module, LoadModule ldap_module
    ["prefork.c", "yes"],
    ["mpm_prefork_module", "yes"],
    ["mod_mpm_prefork.c", "no"],
    ["util_ldap.c", "yes"],
    ["ldap_module", "yes"],
    ["mod_ldap.c", "no"],
    // Built in.
    ["core.c", "yes"],
    ["core_module", "yes"],
    ["mod_core.c", "no"],
    ["http_core.c", "yes"],
    ["http_module", "yes"],
    ["mod_http.c", "no"],
    ["mod_so.c", "yes"],
    ["so_module", "yes"],
  ] as const)("%s is %s", (name, expected) => {
    const before = [
      "LoadModule mpm_prefork_module modules/mod_mpm_prefork.so",
      "LoadModule ldap_module modules/mod_ldap.so",
    ];
    expect(ifModule(name, before).result).toBe(expected);
  });

  it("says why a spelling can never match", () => {
    const wrongCase = ifModule("MOD_HEADERS.C", [LOAD_HEADERS]);
    expect(wrongCase.alwaysFalse).toBe(true);
    expect(wrongCase.misspelt).toMatchObject({
      suggestion: "mod_headers.c",
      reason: "case",
    });

    const noSuffix = ifModule("mod_headers", [LOAD_HEADERS]);
    expect(noSuffix.alwaysFalse).toBe(true);
    expect(noSuffix.misspelt).toMatchObject({
      suggestion: "mod_headers.c",
      reason: "form",
    });

    const mpm = ifModule("mod_mpm_event.c", [LOAD_HEADERS]);
    expect(mpm.alwaysFalse).toBe(true);
    expect(mpm.misspelt).toMatchObject({
      suggestion: "event.c",
      reason: "form",
    });
  });

  it("stays false for an always-false name even when every module is taken as loaded", () => {
    const result = ifModule("mod_headers", [], { assumeModulesLoaded: true });
    expect(result).toMatchObject({ alwaysFalse: true, result: "no" });
    expect(
      ifModule("!mod_headers", [], { assumeModulesLoaded: true }).result,
    ).toBe("yes");
  });

  it("suggests a name one character away but does not call it always false", () => {
    // mod_header.c is a slip of mod_headers.c, yet a module of that very
    // name could exist outside the catalog.
    const result = ifModule("mod_header.c", [LOAD_HEADERS]);
    expect(result.misspelt).toMatchObject({
      suggestion: "mod_headers.c",
      reason: "typo",
    });
    expect(result.alwaysFalse).toBe(false);
    expect(result.result).toBe("unknown");
  });

  it("does not take mod_fcgid.c for a slip that is always false", () => {
    const result = ifModule("mod_fcgid.c", [LOAD_HEADERS]);
    expect(result.alwaysFalse).toBe(false);
    expect(result.result).toBe("unknown");
  });

  it("knows a module the catalog lacks when a LoadModule line names it", () => {
    const before = ["LoadModule fcgid_module modules/mod_fcgid.so"];
    expect(ifModule("mod_fcgid.c", before)).toMatchObject({
      result: "yes",
      misspelt: null,
    });
    expect(ifModule("fcgid_module", before).result).toBe("yes");
    expect(ifModule("!fcgid_module", before).result).toBe("no");
  });

  it("reads only the first word", () => {
    // Measured: "<IfModule mod_headers.c nonsense>" is the same as "<IfModule mod_headers.c>".
    expect(ifModule("mod_headers.c nonsense", [LOAD_HEADERS])).toMatchObject({
      name: "mod_headers.c",
      result: "yes",
    });
  });

  it("allows a space after the !", () => {
    // Measured: "<IfModule ! mod_headers.c>" is skipped with mod_headers loaded.
    expect(ifModule("! mod_headers.c", [LOAD_HEADERS])).toMatchObject({
      negated: true,
      name: "mod_headers.c",
      result: "no",
    });
    expect(ifModule("!mod_headers.c", [LOAD_HEADERS]).result).toBe("no");
  });

  it("accepts a quoted name, and reads a quoted !x as a name", () => {
    expect(ifModule('"mod_headers.c"', [LOAD_HEADERS])).toMatchObject({
      negated: false,
      name: "mod_headers.c",
      result: "yes",
    });
    expect(ifModule('"!mod_headers.c"', [LOAD_HEADERS])).toMatchObject({
      negated: false,
      name: "!mod_headers.c",
    });
  });

  it("always skips a quoted !name: the ! is part of the name", () => {
    // httpd 2.4.67 skips the body of <IfModule "!mod_nosuch.c"> and of
    // <IfModule "!core.c">: it looks for a module called "!...".
    for (const test of ['"!mod_headers.c"', "'!mod_headers.c'"]) {
      for (const before of [[LOAD_HEADERS], [LOAD_OTHER]]) {
        expect(ifModule(test, before)).toMatchObject({
          negated: false,
          name: "!mod_headers.c",
          alwaysFalse: true,
          loaded: "no",
          result: "no",
        });
      }
    }
    expect(ifModule('"!nosuch_module"', [LOAD_HEADERS]).result).toBe("no");
    // Not even when every module is taken as loaded.
    expect(
      ifModule('"!mod_headers.c"', [], { assumeModulesLoaded: true }),
    ).toMatchObject({ result: "no", assumed: false });
    // In a file with no LoadModule line nothing else is known, but this is.
    expect(ifModule('"!mod_headers.c"').result).toBe("no");
  });

  it("always reads a body under ! and a name that starts with !", () => {
    // httpd 2.4.67 reads the body of <IfModule !"!core.c"> and of <IfModule !!mod_nosuch.c>.
    for (const test of ['!"!mod_headers.c"', "!!mod_headers.c"]) {
      expect(ifModule(test, [LOAD_HEADERS])).toMatchObject({
        negated: true,
        name: "!mod_headers.c",
        alwaysFalse: true,
        result: "yes",
      });
    }
  });

  it("marks the lines of a quoted !name body as not read", () => {
    const { model, d } = build(
      conf(
        LOAD_HEADERS,
        '<IfModule "!mod_headers.c">',
        "  Header set A b",
        "</IfModule>",
      ),
    );
    expect(model.context(d("Header"))).toMatchObject({
      live: "no",
      checked: false,
    });
    expect(model.directives("Header")).toEqual([]);
  });

  it("is false for a module the catalog lacks whose LoadModule line comes later", () => {
    const { model, s, d } = build(
      conf(
        "<IfModule mod_fcgid.c>",
        "</IfModule>",
        "LoadModule fcgid_module modules/mod_fcgid.so",
      ),
    );
    const result = model.modules.ifModule(s("IfModule"))!;
    expect(result.result).toBe("no");
    expect(result.loadedLater?.directive).toBe(d("LoadModule"));
  });

  it("is unknown for a templated name", () => {
    expect(ifModule("{{module}}", [LOAD_HEADERS])).toMatchObject({
      name: null,
      result: "unknown",
    });
  });
});

describe("read order", () => {
  it("decides <IfModule> by the modules loaded so far", () => {
    // Measured: a block before the LoadModule line is skipped, after it is read.
    const { model, s, d } = build(
      conf(
        "<IfModule headers_module>",
        "  Header set X before",
        "</IfModule>",
        LOAD_HEADERS,
        "<IfModule headers_module>",
        "  Header set X after",
        "</IfModule>",
      ),
    );
    const early = model.modules.ifModule(s("IfModule", 0))!;
    expect(early.result).toBe("no");
    expect(early.loadedLater?.directive).toBe(d("LoadModule"));
    expect(model.modules.ifModule(s("IfModule", 1))).toMatchObject({
      result: "yes",
      loadedLater: null,
    });
    expect(model.context(d("Header", 0)).checked).toBe(false);
    expect(model.context(d("Header", 1)).checked).toBe(true);
  });

  it("lets an ordinary directive stand before its LoadModule line", () => {
    // Measured: "Header set X y" on the line before the LoadModule line is fine.
    const { model, d } = build(conf("Header set X y", LOAD_HEADERS));
    expect(model.modules.isLoaded("headers_module")).toBe("yes");
    expect(model.modules.isLoadedAt("headers_module", d("Header"))).toBe("no");
    expect(model.modules.isLoadedAt("headers_module", d("LoadModule"))).toBe(
      "no",
    );
  });

  it("loads a module from inside <IfModule !x>, and not from inside <IfModule x>", () => {
    const negated = build(
      conf(
        "LoadModule so_test_module x.so",
        "<IfModule !mod_headers.c>",
        LOAD_HEADERS,
        "</IfModule>",
      ),
    );
    expect(negated.model.modules.isLoaded("headers_module")).toBe("yes");

    const plain = build(
      conf(
        "LoadModule so_test_module x.so",
        "<IfModule mod_headers.c>",
        LOAD_HEADERS,
        "</IfModule>",
      ),
    );
    expect(plain.model.modules.isLoaded("headers_module")).toBe("no");
    expect(plain.model.modules.loadLines[1]).toMatchObject({
      identifier: "headers_module",
      active: "no",
    });
  });

  it("takes a LoadModule inside <IfDefine> as maybe loaded", () => {
    // Measured: without -D the LoadModule inside <IfDefine FOO> is skipped.
    const { model } = build(
      conf("<IfDefine FOO>", LOAD_HEADERS, "</IfDefine>"),
    );
    expect(model.modules.isLoaded("headers_module")).toBe("unknown");
    expect(model.modules.loadLines[0]?.active).toBe("unknown");
  });

  it("takes it as loaded once the name is defined above", () => {
    const { model } = build(
      conf("Define FOO", "<IfDefine FOO>", LOAD_HEADERS, "</IfDefine>"),
    );
    expect(model.modules.isLoaded("headers_module")).toBe("yes");
  });

  it("marks a duplicate LoadModule, which the server skips with a notice", () => {
    const { model } = build(conf(LOAD_HEADERS, LOAD_HEADERS));
    expect(model.modules.loadLines.map((line) => line.duplicate)).toEqual([
      false,
      true,
    ]);
    expect(model.modules.isLoaded("headers_module")).toBe("yes");
  });

  it("does not take LoadFile for a module", () => {
    const { model } = build(
      conf("LoadModule x_module x.so", "LoadFile modules/mod_headers.so"),
      WHOLE,
    );
    expect(model.modules.isLoaded("headers_module")).toBe("no");
  });
});

describe("isLoaded", () => {
  it("accepts an identifier, a source file, the manual's name or a catalog entry", () => {
    const { model } = build(conf(LOAD_HEADERS), WHOLE);
    expect(model.modules.isLoaded("headers_module")).toBe("yes");
    expect(model.modules.isLoaded("mod_headers.c")).toBe("yes");
    expect(model.modules.isLoaded("mod_headers")).toBe("yes");
    expect(model.modules.isLoaded(testCatalog().module("mod_headers")!)).toBe(
      "yes",
    );
    expect(model.modules.isLoaded("rewrite_module")).toBe("no");
    expect(model.modules.isLoaded("mod_rewrite.c")).toBe("no");
  });

  it("is unknown in a file with no LoadModule line", () => {
    const { model } = build(conf("Header set X y"));
    expect(model.modules.hasLoadModule).toBe(false);
    expect(model.modules.isLoaded("headers_module")).toBe("unknown");
  });

  it("is yes for the built-in modules in any file", () => {
    const { model } = build(conf("Header set X y"));
    expect(model.modules.isLoaded("core_module")).toBe("yes");
    expect(model.modules.isLoaded("so_module")).toBe("yes");
    expect(model.modules.isLoaded("http_module")).toBe("yes");
    expect(model.modules.isLoaded("http_core.c")).toBe("yes");
  });

  it("is yes for everything with assumeModulesLoaded", () => {
    const { model } = build(conf("LoadModule x_module x.so"), {
      assumeModulesLoaded: true,
    });
    expect(model.modules.isLoaded("headers_module")).toBe("yes");
    expect(model.modules.isLoaded("not_in_catalog_module")).toBe("yes");
  });

  it("is yes for the modules named in staticModules", () => {
    const options = {
      staticModules: ["headers_module", "mod_rewrite.c"],
      wholeConfig: true,
    };
    const { model } = build(conf("LoadModule x_module x.so"), options);
    expect(model.modules.isLoaded("headers_module")).toBe("yes");
    expect(model.modules.isLoaded("rewrite_module")).toBe("yes");
    expect(model.modules.isLoaded("ssl_module")).toBe("no");
  });

  it("is unknown when a LoadModule line holds a template tag", () => {
    const { model } = build(
      conf("LoadModule {{name}}_module modules/{{file}}", LOAD_HEADERS),
    );
    expect(model.modules.loadLines[0]?.identifier).toBeNull();
    expect(model.modules.isLoaded("rewrite_module")).toBe("unknown");
    expect(model.modules.isLoaded("headers_module")).toBe("yes");
  });

  it("is unknown for an MPM when the file loads none: it is compiled in", () => {
    const { model } = build(conf(LOAD_HEADERS));
    expect(model.modules.isLoaded("mpm_event_module")).toBe("unknown");
    expect(model.modules.mpmLines).toEqual([]);
  });

  it("finds the LoadModule line of a module", () => {
    const { model, d } = build(conf("LoadModule x_module x.so", LOAD_HEADERS));
    expect(model.modules.loadLine("mod_headers.c")?.directive).toBe(
      d("LoadModule", 1),
    );
    expect(model.modules.loadLine("headers_module")?.file).toBe(
      "modules/mod_headers.so",
    );
    expect(model.modules.loadLine("rewrite_module")).toBeUndefined();
  });
});

const named = (file: string) => moduleOfFile(testCatalog(), file)?.name;

describe("the file of a LoadModule line", () => {
  it("names the module it holds, whatever the folder is", () => {
    expect(named("modules/mod_headers.so")).toBe("mod_headers");
    expect(named("${MODULES}/mod_headers.so")).toBe("mod_headers");
    expect(named("C:\\httpd\\modules\\mod_ssl.so")).toBe("mod_ssl");
    // The file is called after the identifier, not after the source file.
    expect(named("mod_ldap.so")).toBe("mod_ldap");
    expect(named("modules/mod_mpm_event.so")).toBe("event");
    expect(named("modules/libphp.so")).toBeUndefined();
    expect(named("modules/mod_headers.c")).toBeUndefined();
    expect(named("mod_core.so")).toBeUndefined();
  });

  it("leaves the module unknown when the line gives a wrong name", () => {
    const { model } = build(
      conf("LoadModule header_module modules/mod_headers.so", LOAD_OTHER),
      WHOLE,
    );
    expect(model.modules.loadLines[0]!.module).toBeUndefined();
    expect(model.modules.loadLines[0]!.fileModule?.name).toBe("mod_headers");
    expect(model.modules.isLoaded("headers_module")).toBe("unknown");
    expect(model.modules.isAvailable("Header")).toBe("unknown");
    expect(model.modules.isLoaded("ssl_module")).toBe("no");
  });
});

describe("loadOrder", () => {
  const UNIQUE = "LoadModule unique_id_module modules/mod_unique_id.so";
  const SETENVIF = "LoadModule setenvif_module modules/mod_setenvif.so";

  it("follows the LoadModule lines", () => {
    const first = build(conf(UNIQUE, SETENVIF)).model.modules;
    expect(first.loadOrder("unique_id_module", "setenvif_module")).toBe(
      "first",
    );
    const second = build(conf(SETENVIF, UNIQUE)).model.modules;
    expect(second.loadOrder("unique_id_module", "setenvif_module")).toBe(
      "second",
    );
    expect(second.loadOrder("setenvif_module", "unique_id_module")).toBe(
      "first",
    );
  });

  it("is unknown when a line is missing or may be skipped", () => {
    expect(
      build(conf(SETENVIF)).model.modules.loadOrder(
        "unique_id_module",
        "setenvif_module",
      ),
    ).toBe("unknown");
    expect(
      build(
        conf("<IfDefine X>", UNIQUE, "</IfDefine>", SETENVIF),
      ).model.modules.loadOrder("unique_id_module", "setenvif_module"),
    ).toBe("unknown");
    expect(
      build(conf("Header set X y"), {
        assumeModulesLoaded: true,
      }).model.modules.loadOrder("unique_id_module", "setenvif_module"),
    ).toBe("unknown");
  });
});

describe("isAvailable", () => {
  const PREFORK = "LoadModule mpm_prefork_module modules/mod_mpm_prefork.so";
  const EVENT = "LoadModule mpm_event_module modules/mod_mpm_event.so";

  it("is yes when the directive's module is loaded, no when it is not", () => {
    const { model } = build(conf(LOAD_HEADERS), WHOLE);
    expect(model.modules.isAvailable("Header")).toBe("yes");
    expect(model.modules.isAvailable("header")).toBe("yes");
    expect(model.modules.isAvailable("RewriteEngine")).toBe("no");
    expect(model.modules.isAvailable("Options")).toBe("yes");
  });

  it("is unknown for a name the catalog does not have", () => {
    expect(
      build(conf(LOAD_HEADERS)).model.modules.isAvailable("FcgidMaxProcesses"),
    ).toBe("unknown");
  });

  it("is yes when any of several providers is loaded", () => {
    // ScriptLog comes from mod_cgi or mod_cgid.
    const cgid = build(conf("LoadModule cgid_module modules/mod_cgid.so"));
    expect(cgid.model.modules.isAvailable("ScriptLog")).toBe("yes");
    const cgi = build(conf("LoadModule cgi_module modules/mod_cgi.so"));
    expect(cgi.model.modules.isAvailable("ScriptLog")).toBe("yes");
    expect(
      build(conf(LOAD_HEADERS), WHOLE).model.modules.isAvailable("ScriptLog"),
    ).toBe("no");
  });

  it("follows the catalog's list of providers", () => {
    // KeepAlive is provided by the built-in http module.
    expect(
      build(conf(LOAD_HEADERS)).model.modules.isAvailable("KeepAlive"),
    ).toBe("yes");
    expect(build(conf(PREFORK)).model.modules.isAvailable("Listen")).toBe(
      "yes",
    );
    expect(build(conf(LOAD_HEADERS)).model.modules.isAvailable("Listen")).toBe(
      "unknown",
    );
  });

  it("answers the MPM-only directives by the MPM that is loaded", () => {
    // Measured: "ThreadsPerChild" under prefork and "MaxSpareServers" under
    // event are "Invalid command".
    const prefork = build(conf(PREFORK), WHOLE).model.modules;
    expect(prefork.isAvailable("ThreadsPerChild")).toBe("no");
    expect(prefork.isAvailable("MaxSpareServers")).toBe("yes");
    const event = build(conf(EVENT), WHOLE).model.modules;
    expect(event.isAvailable("ThreadsPerChild")).toBe("yes");
    expect(event.isAvailable("MaxSpareServers")).toBe("no");
    expect(event.mpmLines.map((line) => line.identifier)).toEqual([
      "mpm_event_module",
    ]);
  });

  it("is unknown for an MPM-only directive when no MPM line is in the file", () => {
    expect(
      build(conf(LOAD_HEADERS)).model.modules.isAvailable("ThreadsPerChild"),
    ).toBe("unknown");
  });

  it("is yes for the MPM directives every MPM has", () => {
    expect(build(conf(PREFORK)).model.modules.isAvailable("PidFile")).toBe(
      "yes",
    );
  });

  it("tells a section from a directive of the same kind", () => {
    const { model } = build(conf(LOAD_HEADERS), WHOLE);
    expect(model.modules.isAvailable("VirtualHost", true)).toBe("yes");
    expect(model.modules.isAvailable("VirtualHost", false)).toBe("unknown");
    expect(model.modules.isAvailable("MDomainSet", true)).toBe("no");
  });
});

describe("isGuarded", () => {
  it("is true inside an <IfModule> that names the module by either name", () => {
    const { model, d } = build(
      conf(
        "<IfModule mod_headers.c>",
        "  Header set X a",
        "</IfModule>",
        "<IfModule headers_module>",
        "  <Directory /srv/www>",
        "    Header set X b",
        "  </Directory>",
        "</IfModule>",
        "<IfModule !mod_headers.c>",
        "  Header set X c",
        "</IfModule>",
        "<IfModule mod_rewrite.c>",
        "  Header set X d",
        "</IfModule>",
        "Header set X e",
      ),
    );
    const guarded = (n: number) =>
      model.modules.isGuarded(d("Header", n), "headers_module");
    expect([0, 1, 2, 3, 4].map(guarded)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(model.modules.isGuarded(d("Header", 0), "mod_headers")).toBe(true);
  });
});

describe("suggestModuleName", () => {
  const catalog = testCatalog();

  it("is null for a right name and for a name that resembles nothing", () => {
    expect(suggestModuleName(catalog, "mod_headers.c")).toBeNull();
    expect(suggestModuleName(catalog, "headers_module")).toBeNull();
    expect(suggestModuleName(catalog, "core.c")).toBeNull();
    expect(suggestModuleName(catalog, "mod_security2.c")).toBeNull();
    expect(suggestModuleName(catalog, "")).toBeNull();
  });

  it.each([
    ["mod_headers", "mod_headers.c", "form"],
    ["headers", "headers_module", "form"],
    ["mod_headers.so", "mod_headers.c", "form"],
    ["Headers_Module", "headers_module", "case"],
    ["MOD_HEADERS.C", "mod_headers.c", "case"],
    ["mod_mpm_event.c", "event.c", "form"],
    ["mod_mpm_prefork.c", "prefork.c", "form"],
    ["mod_ldap.c", "util_ldap.c", "form"],
    ["mod_core.c", "core.c", "form"],
    ["mod_http.c", "http_core.c", "form"],
    ["mod_header.c", "mod_headers.c", "typo"],
    ["header_module", "headers_module", "typo"],
  ] as const)("%s -> %s (%s)", (name, suggestion, reason) => {
    expect(suggestModuleName(catalog, name)).toMatchObject({
      suggestion,
      reason,
    });
  });
});

describe("a negated test when every module is taken as loaded", () => {
  const assume = { assumeModulesLoaded: true };

  it("is unknown for a module that only the assumption brings", () => {
    // The assumption says "do not complain about missing modules". It does
    // not prove that mod_ssl is there, so the body may well be read.
    const result = ifModule("!mod_ssl.c", [], assume);
    expect(result).toMatchObject({
      negated: true,
      assumed: true,
      result: "unknown",
    });
  });

  it("keeps the lines of such a body checked", () => {
    const { model, d } = build(
      conf("<IfModule !mod_ssl.c>", "  Header set X-A b", "</IfModule>"),
      assume,
    );
    expect(model.context(d("Header"))).toMatchObject({
      live: "unknown",
      checked: true,
    });
    expect(model.directives("Header")).toEqual([d("Header")]);
  });

  it("is no for a module that is there for certain", () => {
    expect(ifModule("!core.c", [], assume)).toMatchObject({
      assumed: false,
      result: "no",
    });
    expect(ifModule("!mod_headers.c", [LOAD_HEADERS], assume)).toMatchObject({
      assumed: false,
      result: "no",
    });
    expect(
      ifModule("!mod_ssl.c", [], { ...assume, staticModules: ["ssl_module"] })
        .result,
    ).toBe("no");
  });

  it("still takes the plain test as true, and marks it as assumed", () => {
    expect(ifModule("mod_ssl.c", [], assume)).toMatchObject({
      assumed: true,
      result: "yes",
    });
    expect(ifModule("mod_headers.c", [LOAD_HEADERS], assume)).toMatchObject({
      assumed: false,
      result: "yes",
    });
  });

  it("treats <IfDirective !name> and <IfSection !name> the same way", () => {
    const { model, s } = build(
      conf(
        "<IfDirective !Header>",
        "</IfDirective>",
        "<IfSection !VirtualHost>",
        "</IfSection>",
      ),
      assume,
    );
    // Header needs mod_headers, which only the assumption brings.
    expect(model.section(s("IfDirective"))).toMatchObject({ state: "unknown" });
    // <VirtualHost> is part of the core.
    expect(model.section(s("IfSection"))).toMatchObject({ state: "no" });
  });
});

describe("a LoadModule line that cannot be read in full", () => {
  it("makes the list uncertain when the identifier holds an unset ${NAME}", () => {
    const { model, d } = build(
      conf("LoadModule ${MOD}_module modules/mod_x.so", LOAD_HEADERS),
    );
    expect(model.modules.loadLines[0]).toMatchObject({
      identifier: null,
      uncertain: true,
    });
    expect(model.modules.uncertainLines.map((line) => line.directive)).toEqual([
      d("LoadModule", 0),
    ]);
    // The line may load any module, so "not loaded" cannot be said.
    expect(model.modules.isLoaded("rewrite_module")).toBe("unknown");
    expect(model.modules.isLoaded("headers_module")).toBe("yes");
  });

  it("reads the identifier through a Define above the line", () => {
    const { model } = build(
      conf("Define MOD rewrite", "LoadModule ${MOD}_module modules/mod_x.so"),
      WHOLE,
    );
    expect(model.modules.loadLines[0]).toMatchObject({
      identifier: "rewrite_module",
      uncertain: false,
    });
    expect(model.modules.uncertainLines).toEqual([]);
    expect(model.modules.isLoaded("rewrite_module")).toBe("yes");
    expect(model.modules.isLoaded("headers_module")).toBe("no");
  });

  it.each([
    ["an unset ${NAME}", "${LIBDIR}/mod_headers.so"],
    ["a template tag", "{{libdir}}/mod_headers.so"],
  ])("makes the list uncertain when the path holds %s", (_, file) => {
    const { model } = build(conf(`LoadModule headers_module ${file}`));
    expect(model.modules.loadLines[0]).toMatchObject({
      identifier: "headers_module",
      uncertain: true,
    });
    expect(model.modules.isLoaded("headers_module")).toBe("yes");
    expect(model.modules.isLoaded("rewrite_module")).toBe("unknown");
  });

  it("is certain again when a Define settles the path", () => {
    const { model } = build(
      conf(
        "Define LIBDIR /usr/local/apache2/modules",
        "LoadModule headers_module ${LIBDIR}/mod_headers.so",
      ),
      WHOLE,
    );
    expect(model.modules.loadLines[0]?.uncertain).toBe(false);
    expect(model.modules.isLoaded("rewrite_module")).toBe("no");
  });
});

describe("LoadModule lines that are only a part of the server's list", () => {
  // The stock file that loads one module and then configures it. With
  // httpd 2.4.67 and the php line left out, "AddType text/html" below it is
  // refused for its arguments: the modules of the other files are there.
  const PHP = "LoadModule php_module modules/libphp.so";
  const MAIN = "ServerRoot /usr/local/apache2";

  it("says nothing about the modules the file does not name", () => {
    const { model } = build(conf(PHP, "Header set X y"));
    expect(model.modules.hasLoadModule).toBe(true);
    expect(model.modules.listIsPart).toBe(true);
    expect(model.modules.isLoaded("php_module")).toBe("yes");
    expect(model.modules.isLoaded("headers_module")).toBe("unknown");
    expect(model.modules.isAvailable("Header")).toBe("unknown");
    expect(model.modules.isAvailable("MDomainSet", true)).toBe("unknown");
  });

  it("does not call an <IfModule> block skipped for such a module", () => {
    const result = ifModule("mod_headers.c", [PHP]);
    expect(result.loaded).toBe("unknown");
    expect(result.result).toBe("unknown");
    expect(ifModule("!mod_headers.c", [PHP]).result).toBe("unknown");
  });

  it("is a part when it loads a module of the server and has no line of a main file", () => {
    const { model } = build(conf(LOAD_HEADERS, "Listen 443"));
    expect(model.modules.listIsPart).toBe(true);
    expect(model.modules.isLoaded("rewrite_module")).toBe("unknown");
  });

  it("is the list in a file with ServerRoot, also when it has Include lines", () => {
    for (const extra of [[], ["Include conf.d/*.conf"]]) {
      const { model } = build(conf(MAIN, ...extra, LOAD_HEADERS));
      expect(model.modules.listIsPart).toBe(false);
      expect(model.modules.isLoaded("rewrite_module")).toBe("no");
      expect(model.modules.isAvailable("RewriteEngine")).toBe("no");
    }
  });

  it("is the list in a file with Listen and an MPM, unless it has Include lines", () => {
    const lines = [
      "Listen 80",
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
    ];
    const whole = build(conf(...lines)).model.modules;
    expect(whole.listIsPart).toBe(false);
    expect(whole.isLoaded("headers_module")).toBe("no");
    const part = build(conf(...lines, "IncludeOptional sites/*.conf")).model
      .modules;
    expect(part.listIsPart).toBe(true);
    expect(part.isLoaded("headers_module")).toBe("unknown");
  });

  it("is a part when the list names no module of the server, whatever else the file has", () => {
    // A server with its modules built in needs LoadModule for an add-on only.
    const { model } = build(conf(MAIN, "Listen 80", PHP));
    expect(model.modules.listIsPart).toBe(true);
    expect(model.modules.isLoaded("headers_module")).toBe("unknown");
  });

  it("goes by the wholeConfig option when it is given", () => {
    const whole = build(conf(PHP), WHOLE).model.modules;
    expect(whole.listIsPart).toBe(false);
    expect(whole.isLoaded("headers_module")).toBe("no");
    const part = build(conf(MAIN, LOAD_HEADERS), { wholeConfig: false }).model
      .modules;
    expect(part.listIsPart).toBe(true);
    expect(part.isLoaded("rewrite_module")).toBe("unknown");
  });

  it("is always a part in a .htaccess file", () => {
    const { model } = build(conf(MAIN, LOAD_HEADERS), {
      fileKind: "htaccess",
      wholeConfig: true,
    });
    expect(model.modules.listIsPart).toBe(true);
    expect(model.modules.isLoaded("rewrite_module")).toBe("unknown");
  });

  it("still knows that a module the file loads is missing above its line", () => {
    const { model, s, d } = build(
      conf(
        PHP,
        "<IfModule headers_module>",
        "</IfModule>",
        LOAD_HEADERS,
        "<IfModule headers_module>",
        "</IfModule>",
      ),
    );
    const early = model.modules.ifModule(s("IfModule", 0))!;
    expect(early.result).toBe("no");
    expect(early.loadedLater?.directive).toBe(d("LoadModule", 1));
    expect(model.modules.ifModule(s("IfModule", 1))!.result).toBe("yes");
  });

  it("is not a part in a file with no LoadModule line: nothing is listed at all", () => {
    const { model } = build(conf("Header set X y"));
    expect(model.modules.listIsPart).toBe(false);
    expect(model.modules.isLoaded("headers_module")).toBe("unknown");
  });
});
