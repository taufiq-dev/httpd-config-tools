import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fileKindOf } from "../core/config.ts";
import { readEditorSettings } from "../server/settings.ts";
import {
  explicitSettings,
  isSetByUser,
  settingKeys,
  type SettingReader,
  type SettingValues,
} from "./explicit-settings.ts";

interface Manifest {
  contributes: {
    configuration: {
      properties: Record<
        string,
        {
          type?: unknown;
          default?: unknown;
          enum?: unknown[];
          enumDescriptions?: string[];
          pattern?: string;
          order?: number;
          description?: string;
          markdownDescription?: string;
        }
      >;
    };
    commands: { command: string; title: string; category?: string }[];
    languages: {
      id: string;
      filenames?: string[];
      filenamePatterns?: string[];
      extensions?: string[];
    }[];
    configurationDefaults: Record<string, Record<string, unknown>>;
  };
  main: string;
  bin: Record<string, string>;
  icon?: string;
  galleryBanner?: { color: string; theme: string };
  qna?: unknown;
  bugs: { url: string };
  private?: boolean;
  engines: { vscode: string };
  devDependencies: Record<string, string>;
  capabilities: {
    untrustedWorkspaces: { supported: unknown };
    virtualWorkspaces: unknown;
  };
}

const manifest = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as Manifest;
const properties = manifest.contributes.configuration.properties;

/** A reader over values set by hand: each key maps to where it is set and its value in force. */
function reader(
  set: Record<string, { where?: keyof SettingValues; value: unknown }>,
): SettingReader {
  return {
    inspect: (key) => {
      const entry = set[key];
      if (!entry) return undefined;
      return entry.where ? { [entry.where]: entry.value } : {};
    },
    get: (key) => set[key]?.value,
  };
}

describe("isSetByUser", () => {
  it("is true for a value at any place a user can set one", () => {
    const places: (keyof SettingValues)[] = [
      "globalValue",
      "workspaceValue",
      "workspaceFolderValue",
      "globalLanguageValue",
      "workspaceLanguageValue",
      "workspaceFolderLanguageValue",
    ];
    for (const place of places) {
      expect(isSetByUser({ [place]: false })).toBe(true);
    }
  });

  it("is false when only the default is there", () => {
    expect(isSetByUser({})).toBe(false);
    expect(isSetByUser(undefined)).toBe(false);
    expect(isSetByUser({ globalValue: undefined })).toBe(false);
  });
});

describe("explicitSettings", () => {
  const keys = [
    "lint.enable",
    "lint.run",
    "rules",
    "templates",
    "format.enable",
  ];

  it("sends nothing when the user has set nothing", () => {
    const defaults = reader({
      "lint.enable": { value: true },
      "lint.run": { value: "onType" },
      rules: { value: {} },
      templates: { value: "auto" },
    });
    expect(explicitSettings(keys, defaults)).toEqual({});
  });

  it("sends what the user set, nested by the dots in the name", () => {
    const some = reader({
      "lint.enable": { value: true },
      "lint.run": { where: "workspaceValue", value: "onSave" },
      rules: { where: "globalValue", value: { "listen-overlap": "off" } },
      templates: { value: "auto" },
      "format.enable": { where: "workspaceFolderValue", value: false },
    });
    expect(explicitSettings(keys, some)).toEqual({
      lint: { run: "onSave" },
      rules: { "listen-overlap": "off" },
      format: { enable: false },
    });
  });

  it("sends a value the user set to the same as the default", () => {
    // Set on purpose: it must win over the project's settings file.
    const same = reader({ templates: { where: "globalValue", value: "auto" } });
    expect(explicitSettings(keys, same)).toEqual({ templates: "auto" });
  });

  it("sends the value in force, not the one of a single place", () => {
    const merged: SettingReader = {
      inspect: () => ({
        globalValue: { a: "off" },
        workspaceValue: { b: "error" },
      }),
      get: () => ({ a: "off", b: "error" }),
    };
    expect(explicitSettings(["rules"], merged)).toEqual({
      rules: { a: "off", b: "error" },
    });
  });

  it("gives the server something it reads without a complaint", () => {
    const all = reader(
      Object.fromEntries(
        settingKeys(properties, "httpdConfig").map((key) => [
          key,
          {
            where: "globalValue" as const,
            value: properties[`httpdConfig.${key}`]!.default,
          },
        ]),
      ),
    );
    const sent = explicitSettings(settingKeys(properties, "httpdConfig"), all);
    expect(Object.keys(sent).length).toBeGreaterThan(5);
    expect(readEditorSettings(sent).problems).toEqual([]);
  });
});

describe("settingKeys", () => {
  it("lists the settings of a section without the section in front", () => {
    expect(
      settingKeys(
        {
          "httpdConfig.lint.run": {},
          "httpdConfig.rules": {},
          "other.thing": {},
        },
        "httpdConfig",
      ),
    ).toEqual(["lint.run", "rules"]);
  });

  it("gives nothing for a manifest without settings", () => {
    expect(settingKeys(undefined, "httpdConfig")).toEqual([]);
    expect(settingKeys(null, "httpdConfig")).toEqual([]);
  });
});

describe("the manifest", () => {
  it("has every setting the task names, each with a description", () => {
    expect(settingKeys(properties, "httpdConfig").toSorted()).toEqual(
      [
        "assumeModulesLoaded",
        "format.enable",
        "knownDefines",
        "knownVariablePrefixes",
        "knownVariables",
        "lint.enable",
        "lint.reportUnusedDisable",
        "lint.run",
        "rules",
        "serverVersion",
        "staticModules",
        "templates",
        "trace.server",
        "wholeConfig",
      ].toSorted(),
    );
    const undescribed = Object.entries(properties)
      .filter(([, property]) => {
        const text = property.markdownDescription ?? property.description ?? "";
        return text.length < 20;
      })
      .map(([name]) => name);
    expect(undescribed).toEqual([]);
  });

  it("has defaults the server reads as nothing set or as its own defaults", () => {
    const defaults: Record<string, unknown> = {};
    for (const key of settingKeys(properties, "httpdConfig")) {
      defaults[key] = properties[`httpdConfig.${key}`]!.default;
    }
    const { lint, format } = readEditorSettings({
      lint: { enable: defaults["lint.enable"], run: defaults["lint.run"] },
      format: { enable: defaults["format.enable"] },
    }).settings;
    expect(lint).toEqual({ enable: true, run: "onType" });
    expect(format).toEqual({ enable: true });
  });

  it("has only values the server takes, for every setting with a list of values", () => {
    // A value the settings page offers and the server refuses would be a
    // setting that silently does nothing.
    const refused: string[] = [];
    for (const key of settingKeys(properties, "httpdConfig")) {
      const property = properties[`httpdConfig.${key}`]!;
      if (key === "trace.server") continue;
      for (const value of [property.default, ...(property.enum ?? [])]) {
        const sent: Record<string, unknown> = {};
        const path = key.split(".");
        if (path.length === 1) sent[key] = value;
        else sent[path[0]!] = { [path[1]!]: value };
        const { problems } = readEditorSettings(sent);
        if (problems.length > 0) refused.push(`${key}: ${problems[0]}`);
      }
    }
    expect(refused).toEqual([]);
  });

  it("shows templates and wholeConfig as a list to pick from, not as text to edit", () => {
    // A setting of two types (true, false and "auto") is shown as a link to
    // settings.json. One type and a list of values gives a drop-down.
    for (const key of ["templates", "wholeConfig"]) {
      const property = properties[`httpdConfig.${key}`]!;
      expect(property.type).toBe("string");
      expect(property.enum).toEqual(["auto", "on", "off"]);
      expect(property.enumDescriptions).toHaveLength(3);
      expect(property.default).toBe("auto");
      for (const text of property.enumDescriptions!) {
        expect(text.length).toBeGreaterThan(20);
      }
      const meant = (value: unknown): unknown =>
        readEditorSettings({ [key]: value }).settings.shared[
          key as "templates" | "wholeConfig"
        ];
      expect(property.enum!.map(meant)).toEqual(["auto", true, false]);
      // What a user wrote before the change still means the same.
      expect([true, false].map(meant)).toEqual([true, false]);
    }
  });

  it("takes for the server release what the server takes, and an empty field", () => {
    const property = properties["httpdConfig.serverVersion"]!;
    expect(property.type).toBe("string");
    expect(property.default).toBe("");
    const shape = new RegExp(property.pattern!);
    for (const value of ["", "2.4", "2.4.58", "2.2.34", "2.4.x", "v2.4", "2"]) {
      const { problems } = readEditorSettings({ serverVersion: value });
      expect([value, shape.test(value)]).toEqual([
        value,
        problems.length === 0,
      ]);
    }
    expect(shape.test("2.4.58")).toBe(true);
    expect(shape.test("latest")).toBe(false);
    expect(readEditorSettings({ serverVersion: "" }).settings.shared).toEqual(
      {},
    );
  });

  it("is what the table of docs/editors.md says, setting by setting", () => {
    const page = readFileSync(
      new URL("../../docs/editors.md", import.meta.url),
      "utf8",
    );
    const table = page.slice(page.indexOf("\n| Setting "));
    const rows = table
      .slice(1, table.indexOf("\n\n"))
      .split("\n")
      .slice(2)
      .map((row) => row.split("|").map((cell) => cell.trim()));
    const documented = new Map(
      rows.map(([, name, values, standard]) => [
        name!.replaceAll("`", ""),
        { values: values!, standard: standard! },
      ]),
    );
    // "trace.server" is for the client only and has a sentence of its own.
    expect([...documented.keys()].toSorted()).toEqual(
      settingKeys(properties, "httpdConfig")
        .filter((key) => key !== "trace.server")
        .toSorted(),
    );
    for (const [key, { values, standard }] of documented) {
      const property = properties[`httpdConfig.${key}`]!;
      // The cell of a list or a free text is words, and is not compared.
      const choices =
        property.type === "boolean" ? [true, false] : property.enum;
      expect([key, values]).toEqual([
        key,
        choices?.map((value) => `\`${JSON.stringify(value)}\``).join(", ") ??
          values,
      ]);
      // An empty text and null stand for "not set" and the built-in list.
      const word = property.default === "" ? "not set" : "built-in";
      expect([key, standard]).toEqual([
        key,
        property.default === "" || property.default === null
          ? word
          : `\`${JSON.stringify(property.default)}\``,
      ]);
    }
  });

  it("numbers the settings in the order of the page, each number once", () => {
    const orders = Object.values(properties).map((property) => property.order);
    expect(orders).toEqual(orders.map((_, index) => index));
  });

  it("has what the page of the extension shows: an icon, a banner, and where to ask", () => {
    expect(manifest.icon).toBe("assets/icon.png");
    expect(manifest.galleryBanner?.theme).toBe("dark");
    expect(manifest.galleryBanner?.color).toMatch(/^#[0-9A-F]{6}$/);
    // Questions go to the issues of the repository, not to a page nobody reads.
    expect(manifest.qna).toBe(false);
    expect(manifest.bugs.url).toMatch(/^https:\/\/github\.com\/.+\/issues$/);
    expect(manifest.private).toBe(true);
  });

  it("declares the two commands under one category", () => {
    expect(manifest.contributes.commands).toEqual([
      {
        command: "httpdConfigTools.restartServer",
        title: "Restart Server",
        category: "httpd Config Tools",
      },
      {
        command: "httpdConfigTools.showOutput",
        title: "Show Output",
        category: "httpd Config Tools",
      },
    ]);
  });

  it("points at the built files", () => {
    expect(manifest.main).toBe("./dist/extension.cjs");
    expect(manifest.bin).toEqual({ "httpd-config-tools": "./dist/cli.cjs" });
  });

  it("builds against the oldest editor it says it supports", () => {
    expect(manifest.engines.vscode).toBe("^1.91.0");
    expect(manifest.devDependencies["@types/vscode"]).toBe("1.91.0");
  });

  it("never claims a plain *.conf file", () => {
    const [language] = manifest.contributes.languages;
    expect(language!.id).toBe("httpd-config");
    expect(language!.extensions).not.toContain(".conf");
    expect(language!.filenames).toContain("httpd.conf");
    expect(language!.filenames).toContain(".htaccess");
    const patterns = language!.filenamePatterns ?? [];
    expect(patterns.length).toBeGreaterThan(10);
    // A pattern for *.conf must name an Apache folder, or an Apache file name.
    const tooWide = patterns.filter(
      (pattern) =>
        !/^\*\*\/(apache2|apache24|httpd)\//.test(pattern) &&
        !/^(httpd-\*\.conf|\.htaccess[.-]\*)$/.test(pattern),
    );
    expect(tooWide).toEqual([]);
  });

  it("claims every name of a .htaccess file that the checker knows as one", () => {
    // The editor picks the language by these names, and the server picks the
    // rules by the name of the file. The two must agree.
    const [language] = manifest.contributes.languages;
    const names = [
      ...(language!.filenames ?? []).filter((name) => /htaccess/i.test(name)),
      ...(language!.extensions ?? []).map((extension) => `site${extension}`),
      ...(language!.filenamePatterns ?? [])
        .filter((pattern) => /htaccess/i.test(pattern))
        .map((pattern) => pattern.replace("*", "production")),
    ];
    expect(names.toSorted()).toEqual(
      [
        ".htaccess",
        ".htaccess-production",
        ".htaccess.production",
        "htaccess",
        "htaccess.txt",
        "site.apacheconf",
        "site.htaccess",
      ].toSorted(),
    );
    for (const name of names) {
      expect([name, fileKindOf(`/srv/www/${name}`)]).toEqual([
        name,
        name === "site.apacheconf" ? "server" : "htaccess",
      ]);
    }
    // And no server file is taken for one.
    for (const name of language!.filenames ?? []) {
      if (/htaccess/i.test(name)) continue;
      expect(fileKindOf(`/usr/local/apache2/conf/${name}`)).toBe("server");
    }
  });

  it("keeps - and . inside a word for this language", () => {
    const separators = manifest.contributes.configurationDefaults[
      "[httpd-config]"
    ]!["editor.wordSeparators"] as string;
    expect(separators).toBe("`!#$%^&*()=+[{]}\\|;:'\",<>?");
  });

  it("supports untrusted workspaces: nothing in a workspace is run", () => {
    expect(manifest.capabilities.untrustedWorkspaces.supported).toBe(true);
  });
});
