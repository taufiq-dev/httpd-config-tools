import { describe, expect, it } from "vitest";
import {
  combineSettings,
  DEFAULT_SETTINGS,
  lintOptionsFor,
  readEditorSettings,
  readSwitch,
} from "./settings.ts";

describe("readEditorSettings", () => {
  it("gives the defaults when nothing is sent", () => {
    for (const nothing of [undefined, null, {}]) {
      expect(readEditorSettings(nothing)).toEqual({
        settings: DEFAULT_SETTINGS,
        problems: [],
      });
    }
  });

  it("reads every setting", () => {
    const { settings, problems } = readEditorSettings({
      lint: { enable: false, run: "onSave", reportUnusedDisable: true },
      format: { enable: false },
      rules: { "listen-overlap": "off", "env-read-never-set": "hint" },
      templates: "on",
      wholeConfig: "off",
      serverVersion: "2.4.41",
      assumeModulesLoaded: true,
      knownVariables: ["APP_ENV"],
      knownVariablePrefixes: ["GEOIP_"],
      knownDefines: ["SSL"],
      staticModules: ["log_config_module"],
      trace: { server: "verbose" },
    });
    expect(problems).toEqual([]);
    expect(settings).toEqual({
      lint: { enable: false, run: "onSave" },
      format: { enable: false },
      shared: {
        rules: { "listen-overlap": "off", "env-read-never-set": "hint" },
        templates: true,
        wholeConfig: false,
        serverVersion: "2.4.41",
        assumeModulesLoaded: true,
        knownVariables: ["APP_ENV"],
        knownVariablePrefixes: ["GEOIP_"],
        knownDefines: ["SSL"],
        staticModules: ["log_config_module"],
        reportUnusedDisable: true,
      },
    });
  });

  it("lets the editor win over the file for comments that silence nothing", () => {
    const off = readEditorSettings({ lint: { reportUnusedDisable: false } });
    expect(off.problems).toEqual([]);
    const file = { reportUnusedDisable: true };
    expect(combineSettings(file, off.settings.shared)).toEqual({
      reportUnusedDisable: false,
    });
    expect(
      combineSettings(file, readEditorSettings({}).settings.shared),
    ).toEqual(file);
    expect(
      readEditorSettings({ lint: { reportUnusedDisable: "yes" } }).problems,
    ).toEqual([
      '"httpdConfig.lint.reportUnusedDisable" must be true or false.',
    ]);
  });

  it("reads the three values of templates and wholeConfig, and the old true and false", () => {
    const cases: [unknown, boolean | "auto"][] = [
      ["auto", "auto"],
      ["on", true],
      ["off", false],
      [true, true],
      [false, false],
    ];
    for (const [written, meant] of cases) {
      expect(
        readEditorSettings({ templates: written, wholeConfig: written }),
      ).toEqual({
        settings: {
          ...DEFAULT_SETTINGS,
          shared: { templates: meant, wholeConfig: meant },
        },
        problems: [],
      });
      expect(readSwitch(written)).toBe(meant);
    }
    for (const wrong of ["On", "yes", 1, 0, "", "true", [], {}]) {
      expect(readSwitch(wrong)).toBeUndefined();
    }
  });

  it("reads the release of the server, and takes an empty text as not set", () => {
    for (const version of ["2.4", "2.4.41", "2.2.34"]) {
      expect(readEditorSettings({ serverVersion: version })).toEqual({
        settings: { ...DEFAULT_SETTINGS, shared: { serverVersion: version } },
        problems: [],
      });
    }
    expect(readEditorSettings({ serverVersion: "" })).toEqual({
      settings: DEFAULT_SETTINGS,
      problems: [],
    });
    for (const wrong of ["latest", "v2.4", "2.4.x", "Apache/2.4.41", 2.4]) {
      expect(readEditorSettings({ serverVersion: wrong })).toEqual({
        settings: DEFAULT_SETTINGS,
        problems: [
          '"httpdConfig.serverVersion" must be a release number such as "2.4.58" or "2.4", in quotes.',
        ],
      });
    }
  });

  it("takes null as not set", () => {
    const { settings, problems } = readEditorSettings({
      knownVariablePrefixes: null,
      templates: null,
      lint: { run: null },
    });
    expect(problems).toEqual([]);
    expect(settings).toEqual(DEFAULT_SETTINGS);
  });

  it("keeps wholeConfig auto apart from not set", () => {
    expect(readEditorSettings({ wholeConfig: "auto" }).settings.shared).toEqual(
      {
        wholeConfig: "auto",
      },
    );
    expect(readEditorSettings({}).settings.shared).toEqual({});
  });

  it("names a wrong value and keeps the rest", () => {
    const { settings, problems } = readEditorSettings({
      lint: { enable: "yes", run: "always" },
      format: { enable: 1 },
      templates: "sometimes",
      wholeConfig: "maybe",
      knownDefines: ["SSL"],
      rules: { "listen-overlap": "loud", "limit-method-spelling": "error" },
    });
    expect(problems).toEqual([
      '"httpdConfig.lint.enable" must be true or false.',
      '"httpdConfig.lint.run" must be "onType" or "onSave".',
      '"httpdConfig.format.enable" must be true or false.',
      '"httpdConfig.templates" must be "auto", "on" or "off".',
      '"httpdConfig.wholeConfig" must be "auto", "on" or "off".',
      '"httpdConfig.rules.listen-overlap" must be "off", "error", "warning", "information" or "hint".',
    ]);
    expect(settings.lint).toEqual(DEFAULT_SETTINGS.lint);
    expect(settings.shared).toEqual({
      knownDefines: ["SSL"],
      rules: { "limit-method-spelling": "error" },
    });
  });

  it("reports a setting it does not know, and indent with the reason", () => {
    expect(readEditorSettings({ colour: "red", indent: 2 }).problems).toEqual([
      '"httpdConfig.indent" is not a setting. The formatter uses the indentation of the editor.',
      'Unknown setting "httpdConfig.colour".',
    ]);
  });

  it("does not throw on a value that is not an object", () => {
    expect(readEditorSettings("on").problems).toEqual([
      '"httpdConfig" must be an object.',
    ]);
    expect(readEditorSettings([]).settings).toEqual(DEFAULT_SETTINGS);
  });
});

describe("combineSettings", () => {
  it("lets the editor win where both set a key", () => {
    expect(
      combineSettings(
        { templates: false, knownDefines: ["A"], assumeModulesLoaded: true },
        { templates: true, knownDefines: ["B"] },
      ),
    ).toEqual({
      templates: true,
      knownDefines: ["B"],
      assumeModulesLoaded: true,
    });
  });

  it("keeps the file's value for a key the editor does not set", () => {
    expect(combineSettings({ templates: false }, {})).toEqual({
      templates: false,
    });
  });

  it("combines rules rule by rule", () => {
    expect(
      combineSettings(
        { rules: { a: "off", b: "error" } },
        { rules: { b: "hint", c: "warning" } },
      ).rules,
    ).toEqual({ a: "off", b: "hint", c: "warning" });
  });

  it("drops the file's indent: the editor sends the indentation", () => {
    expect(combineSettings({ indent: "tab", templates: true }, {})).toEqual({
      templates: true,
    });
  });

  it("lets wholeConfig auto in the editor undo the file's value", () => {
    expect(
      combineSettings({ wholeConfig: true }, { wholeConfig: "auto" }),
    ).toEqual({});
    expect(combineSettings({ wholeConfig: true }, {})).toEqual({
      wholeConfig: true,
    });
    expect(
      combineSettings({ wholeConfig: true }, { wholeConfig: false }),
    ).toEqual({
      wholeConfig: false,
    });
  });

  it("lets templates auto in the editor win over the file's value", () => {
    expect(
      combineSettings({ templates: false }, { templates: "auto" }),
    ).toEqual({ templates: "auto" });
  });

  it("takes the release of the server from the editor, or else from the file", () => {
    expect(
      combineSettings({ templates: true }, { serverVersion: "2.4.41" }),
    ).toEqual({ templates: true, serverVersion: "2.4.41" });
    expect(
      combineSettings({ serverVersion: "2.4.37" }, { serverVersion: "2.4.41" }),
    ).toEqual({ serverVersion: "2.4.41" });
    expect(combineSettings({ serverVersion: "2.4.37" }, {})).toEqual({
      serverVersion: "2.4.37",
    });
  });
});

describe("lintOptionsFor", () => {
  it("checks a .htaccess file as one", () => {
    expect(lintOptionsFor({}, {}, "/srv/www/.htaccess")).toEqual({
      fileKind: "htaccess",
    });
    expect(
      lintOptionsFor({}, {}, "/usr/local/apache2/conf/httpd.conf"),
    ).toEqual({
      fileKind: "server",
    });
  });

  it("passes the release of the server on to the checker", () => {
    expect(
      lintOptionsFor({}, { serverVersion: "2.4.41" }, "/srv/www/.htaccess"),
    ).toEqual({ fileKind: "htaccess", serverVersion: "2.4.41" });
    expect(
      lintOptionsFor({ serverVersion: "2.4.37" }, {}, "/srv/www/.htaccess"),
    ).toEqual({ fileKind: "htaccess", serverVersion: "2.4.37" });
    expect(lintOptionsFor({}, {}, "/srv/www/.htaccess")).not.toHaveProperty(
      "serverVersion",
    );
  });

  it("knows the names a .htaccess file is kept under", () => {
    for (const name of [
      ".htaccess",
      "htaccess",
      "htaccess.txt",
      ".htaccess-production",
      ".htaccess.dist",
      "site.htaccess",
    ]) {
      expect(lintOptionsFor({}, {}, `/srv/www/${name}`).fileKind).toBe(
        "htaccess",
      );
    }
    for (const name of ["httpd.conf", "htaccess.conf", "my-htaccess-notes"]) {
      expect(lintOptionsFor({}, {}, `/srv/www/${name}`).fileKind).toBe(
        "server",
      );
    }
  });

  it("leaves the kind open for a document without a file", () => {
    expect(lintOptionsFor({ templates: true }, {}, undefined)).toEqual({
      templates: true,
    });
  });
});
