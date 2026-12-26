import { describe, expect, it } from "vitest";
import { lint } from "./lint.ts";
import {
  CONFIG_KEYS,
  fileKindOf,
  isServerVersion,
  jsonFault,
  mergeConfig,
  parseConfig,
  toFormatOptions,
  toLintOptions,
} from "./config.ts";

describe("parseConfig", () => {
  it("reads every known key", () => {
    const { config, problems } = parseConfig(
      JSON.stringify({
        rules: { "a-rule": "off", "b-rule": "error" },
        templates: "auto",
        indent: "tab",
        wholeConfig: false,
        assumeModulesLoaded: true,
        knownVariables: ["A"],
        knownVariablePrefixes: ["X_"],
        knownDefines: ["SSL"],
        staticModules: ["log_config_module"],
        serverVersion: "2.4.58",
      }),
    );
    expect(problems).toEqual([]);
    expect(config.rules).toEqual({ "a-rule": "off", "b-rule": "error" });
    expect(config.indent).toBe("tab");
    expect(config.knownDefines).toEqual(["SSL"]);
    expect(config.serverVersion).toBe("2.4.58");
  });

  it.each(["2.4.58", "2.4", "2.4.0", "2.2.34", "2.5.1"])(
    "takes the server version %s",
    (version) => {
      expect(parseConfig(JSON.stringify({ serverVersion: version }))).toEqual({
        config: { serverVersion: version },
        problems: [],
      });
    },
  );

  // 2.4 without quotes is a number in JSON: 2.40 would arrive as 2.4.
  it.each([
    2.4,
    2,
    "2",
    "2.4.x",
    "v2.4.58",
    "2.4.58-dev",
    "2.4.58.1",
    " 2.4.58",
    "2.4.58\n",
    "",
    "latest",
    null,
    ["2.4.58"],
  ])("drops the server version %j and says what it must be", (version) => {
    expect(parseConfig(JSON.stringify({ serverVersion: version }))).toEqual({
      config: {},
      problems: [
        {
          key: "serverVersion",
          message:
            '"serverVersion" must be a release number such as "2.4.58" or "2.4", in quotes.',
        },
      ],
    });
  });

  it("drops a bad value, reports it and keeps the rest", () => {
    const { config, problems } = parseConfig(
      '{"indent": 0, "rules": {"a": "loud", "b": "hint"}, "nope": 1, "templates": true}',
    );
    expect(config).toEqual({ rules: { b: "hint" }, templates: true });
    expect(problems.map((problem) => problem.key)).toEqual([
      "indent",
      "rules.a",
      "nope",
    ]);
  });

  // The list is what the documentation is checked against. A key that the
  // reader takes and the list lacks, or the other way round, fails here.
  it("knows exactly the keys of CONFIG_KEYS", () => {
    const everyKey = {
      rules: {},
      indent: 2,
      templates: true,
      wholeConfig: true,
      assumeModulesLoaded: true,
      knownVariables: [],
      knownVariablePrefixes: [],
      knownDefines: [],
      staticModules: [],
      serverVersion: "2.4",
      inlineConfig: false,
      reportUnusedDisable: true,
    };
    expect(Object.keys(everyKey).toSorted()).toEqual(
      [...CONFIG_KEYS].toSorted(),
    );
    const { config, problems } = parseConfig(JSON.stringify(everyKey));
    expect(problems).toEqual([]);
    expect(Object.keys(config).toSorted()).toEqual([...CONFIG_KEYS].toSorted());
    for (const key of CONFIG_KEYS) {
      // A wrong value is a problem with the value, not an unknown key.
      const wrong = parseConfig(JSON.stringify({ [key]: null })).problems;
      expect(wrong).toHaveLength(1);
      expect(wrong[0]!.message).not.toMatch(/^Unknown setting/);
    }
    expect(parseConfig('{ "serverversion": "2.4" }').problems).toEqual([
      { key: "serverversion", message: 'Unknown setting "serverversion".' },
    ]);
  });

  it("reports text that is not JSON", () => {
    const { config, problems } = parseConfig("{nope");
    expect(config).toEqual({});
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toMatch(/^Not valid JSON/);
  });

  it("refuses a value that is not an object", () => {
    expect(parseConfig("[1]").problems).toHaveLength(1);
  });

  // Some editors on Windows save JSON with a byte-order mark. It cannot be
  // seen, so "not valid JSON" would leave the reader without a clue.
  it("reads text that starts with a byte-order mark", () => {
    expect(parseConfig('\uFEFF{"indent": 2}')).toEqual({
      config: { indent: 2 },
      problems: [],
    });
  });

  it("still refuses a byte-order mark anywhere else", () => {
    expect(parseConfig('{"indent": \uFEFF2}').problems).toHaveLength(1);
  });
});

describe("the words of the editor settings", () => {
  it.each([
    ["on", true],
    ["off", false],
    [true, true],
    [false, false],
  ])("takes %j for templates and wholeConfig as %j", (word, value) => {
    expect(
      parseConfig(JSON.stringify({ templates: word, wholeConfig: word })),
    ).toEqual({
      config: { templates: value, wholeConfig: value },
      problems: [],
    });
  });

  it('takes "auto" for both: for wholeConfig it is the same as no key', () => {
    expect(parseConfig('{"templates": "auto", "wholeConfig": "auto"}')).toEqual(
      { config: { templates: "auto" }, problems: [] },
    );
  });

  it.each(["yes", "ON", 1, null])("still refuses %j", (word) => {
    const { config, problems } = parseConfig(
      JSON.stringify({ templates: word, wholeConfig: word }),
    );
    expect(config).toEqual({});
    expect(problems).toEqual([
      {
        key: "templates",
        message: '"templates" must be true, false or "auto".',
      },
      { key: "wholeConfig", message: '"wholeConfig" must be true or false.' },
    ]);
  });

  it('takes "info", the word the report prints, for "information"', () => {
    expect(parseConfig('{"rules": {"a": "info"}}')).toEqual({
      config: { rules: { a: "information" } },
      problems: [],
    });
  });
});

describe("a settings file that is not JSON", () => {
  // JSON.parse quotes the text in its message, and a settings file can be a
  // link to any file on the disk.
  it("is reported by its place, without a piece of its text", () => {
    for (const text of [
      "TOKEN=abcd1234",
      '{"a": TOKEN}',
      '{"a": "x"} TOKEN',
      "##\n# User Database\n",
    ]) {
      const [problem] = parseConfig(text).problems;
      expect(problem!.message).toMatch(
        /^Not valid JSON: line \d+, column \d+\. /,
      );
      expect(problem!.message).not.toMatch(/TOKEN|abcd|User/);
    }
  });

  it.each([
    ["", 1, 1, "The text ends too early."],
    ["{nope", 1, 2, "A key in double quotes belongs here."],
    [
      '{\n  "a": 1,\n}',
      3,
      1,
      "There is a comma before this bracket. JSON takes none after the last entry.",
    ],
    [
      "[1,]",
      1,
      4,
      "There is a comma before this bracket. JSON takes none after the last entry.",
    ],
    ['{"a" 1}', 1, 6, 'A ":" belongs here.'],
    ["[1 2]", 1, 4, 'A "," or a "]" belongs here.'],
    ['{ // why\n"a": 1}', 1, 3, "JSON has no comments."],
    ['"a', 1, 3, "The text ends inside a string."],
    ['"\\x"', 1, 3, "JSON does not know this escape."],
    ["{} x", 1, 4, "The text goes on after the value has ended."],
  ])("%j is wrong at line %i, column %i", (text, line, column, reason) => {
    expect(jsonFault(text)).toEqual({ line, column, reason });
  });

  it("finds a fault exactly where JSON.parse refuses the text", () => {
    const base = '{"a": [1, -2.5e3, true, null], "\\u00e9\\n": {"c": "d"}}';
    const wrong: string[] = [];
    for (const extra of ["", ",", '"', "]", "{", "0", "\\", "\n", ":"]) {
      for (let at = 0; at <= base.length; at++) {
        const text = base.slice(0, at) + extra + base.slice(at + 1);
        let valid = true;
        try {
          JSON.parse(text);
        } catch {
          valid = false;
        }
        if ((jsonFault(text) === undefined) !== valid) wrong.push(text);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("gives an answer for lists that are nested without end", () => {
    expect(jsonFault("[".repeat(100_000))?.reason).toBe(
      "The lists and objects are nested too deep.",
    );
  });

  it("cuts a key that is as long as the file", () => {
    const [problem] = parseConfig(`{"${"k".repeat(5000)}": 1}`).problems;
    expect(problem!.message).toBe(`Unknown setting "${"k".repeat(80)}...".`);
  });
});

describe("isServerVersion", () => {
  it("takes two or three numbers with dots", () => {
    expect(["2.4", "2.4.58", "10.0.1"].filter(isServerVersion)).toEqual([
      "2.4",
      "2.4.58",
      "10.0.1",
    ]);
  });

  it("refuses everything else", () => {
    const wrong = ["2", "2.", ".4", "2..4", "2.4.", "2.4.5.6", "2.4a", "a.b"];
    expect(wrong.filter(isServerVersion)).toEqual([]);
  });

  // A version the settings take must be one the checker understands. On a
  // 2.4.9 server <IfVersion >= 2.4.10> is skipped, and on 2.4.58 it is read.
  it("takes only what the checker reads as a version", () => {
    const text =
      "<IfVersion >= 2.4.10>\n    NoSuchDirectiveAtAll on\n</IfVersion>\n";
    const found = (serverVersion: string) =>
      lint(text, { serverVersion }).diagnostics.some(
        (diagnostic) => diagnostic.rule === "unknown-directive",
      );
    expect(isServerVersion("2.4.9") && isServerVersion("2.4.58")).toBe(true);
    expect(found("2.4.9")).toBe(false);
    expect(found("2.4.58")).toBe(true);
  });
});

describe("mergeConfig", () => {
  it("lets later settings win and merges rules", () => {
    expect(
      mergeConfig(
        { indent: 2, rules: { a: "off", b: "error" } },
        { indent: "tab", rules: { b: "hint" } },
      ),
    ).toEqual({ indent: "tab", rules: { a: "off", b: "hint" } });
  });
});

describe("fileKindOf", () => {
  it.each([
    ["/srv/www/.htaccess", "htaccess"],
    ["C:\\www\\.htaccess", "htaccess"],
    ["site.htaccess", "htaccess"],
    [".htaccess.dist", "htaccess"],
    ["/etc/apache2/httpd.conf", "server"],
    ["htaccess.conf", "server"],
    // The other names the editor extension claims for .htaccess content.
    ["htaccess", "htaccess"],
    ["/srv/www/htaccess.txt", "htaccess"],
    ["HTACCESS.TXT", "htaccess"],
    [".htaccess-production", "htaccess"],
    ["C:\\www\\.htaccess-old", "htaccess"],
    // Near misses.
    ["htaccess.txt.conf", "server"],
    ["nohtaccess", "server"],
    ["my-htaccess.txt", "server"],
    [".htaccessible", "server"],
    ["/srv/htaccess/site.conf", "server"],
  ])("%s is %s", (path, kind) => {
    expect(fileKindOf(path)).toBe(kind);
  });
});

describe("options", () => {
  it("turns the indent setting into text", () => {
    expect(toFormatOptions({ indent: 2 })).toEqual({ indent: "  " });
    expect(toFormatOptions({ indent: "tab", templates: false })).toEqual({
      indent: "\t",
      templates: false,
    });
    expect(toFormatOptions({})).toEqual({});
  });

  it("leaves the indent out of the lint options and adds the file kind", () => {
    expect(
      toLintOptions({ indent: 2, wholeConfig: true }, "a/.htaccess"),
    ).toEqual({ wholeConfig: true, fileKind: "htaccess" });
    expect(toLintOptions({ knownVariables: ["A"] })).toEqual({
      knownVariables: ["A"],
    });
  });

  it("passes the server version on to the checker, not to the formatter", () => {
    expect(toLintOptions({ serverVersion: "2.4.41" })).toEqual({
      serverVersion: "2.4.41",
    });
    expect(toFormatOptions({ serverVersion: "2.4.41" })).toEqual({});
  });
});
