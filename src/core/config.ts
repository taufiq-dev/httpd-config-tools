/**
 * The settings file, `httpd-config-tools.json`, shared by the command-line
 * tool and the editor. Every key is optional.
 *
 *     {
 *       "rules": { "vhost-without-servername": "off", "undefined-config-variable": "error" },
 *       "indent": "tab",
 *       "templates": "auto",
 *       "knownVariables": ["APP_ENV"],
 *       "knownDefines": ["SSL"],
 *       "staticModules": ["log_config_module"],
 *       "serverVersion": "2.4.58"
 *     }
 */
import type { Severity } from "./diagnostic.ts";
import type { FormatOptions } from "./format.ts";
import type { LintOptions } from "./lint.ts";

export const CONFIG_FILE_NAME = "httpd-config-tools.json";

export interface ToolConfig {
  /** Per rule id: "off", or the severity to report it with. */
  rules?: Record<string, Severity | "off">;
  /** Read `{{...}}` as template tags. "auto" decides from the text. */
  templates?: boolean | "auto";
  /** One indent level for the formatter: "tab", or a number of spaces. */
  indent?: "tab" | number;
  /** Treat every file as a whole server configuration (true) or as a fragment (false). */
  wholeConfig?: boolean;
  /** Take every module as loaded, whatever the LoadModule lines say. */
  assumeModulesLoaded?: boolean;
  /** Request environment variables that are set outside the checked files. */
  knownVariables?: string[];
  /** Prefixes of variables that third-party modules set. Replaces the built-in list. */
  knownVariablePrefixes?: string[];
  /** Names given with `-D NAME` or set in the server's environment. */
  knownDefines?: string[];
  /** Modules compiled into the server binary. */
  staticModules?: string[];
  /** The httpd release the configuration is written for, such as "2.4.58". */
  serverVersion?: string;
  /** Read the comments that switch rules off (`# httpd-lint: disable`). Default true. */
  inlineConfig?: boolean;
  /** Report a comment that switches rules off and silences nothing. Default false. */
  reportUnusedDisable?: boolean;
}

/** Every key of the settings file, in the order the documentation lists them. */
export const CONFIG_KEYS = [
  "rules",
  "indent",
  "templates",
  "wholeConfig",
  "assumeModulesLoaded",
  "knownVariables",
  "knownVariablePrefixes",
  "knownDefines",
  "staticModules",
  "serverVersion",
  "inlineConfig",
  "reportUnusedDisable",
] as const satisfies readonly (keyof ToolConfig)[];

export interface ConfigProblem {
  /** The key the problem is about, or "" for the file as a whole. */
  key: string;
  message: string;
}

const SEVERITIES = new Set(["off", "error", "warning", "information", "hint"]);

/**
 * What a rule is set to, from the word a person wrote. "info" is taken for
 * "information": it is the word the report of the command-line tool prints
 * in that column, so it is the word people copy. Undefined for any other
 * word.
 */
export function readRuleSetting(word: unknown): Severity | "off" | undefined {
  if (word === "info") return "information";
  return typeof word === "string" && SEVERITIES.has(word)
    ? (word as Severity | "off")
    : undefined;
}

/**
 * A setting that is on or off. `true` and `false` are how the settings file
 * writes it. "on" and "off" are how the editor settings write it, and are
 * taken here too, so a value can be copied from one place to the other.
 * Undefined for any other value.
 */
function readOnOff(value: unknown): boolean | undefined {
  if (value === true || value === "on") return true;
  if (value === false || value === "off") return false;
  return undefined;
}

/**
 * True for an httpd release number: two or three numbers with dots between
 * them, such as "2.4" or "2.4.58". One number alone is refused: "2" does not
 * say which release line is meant. So is a fourth number, and anything that
 * is not a digit ("2.4.x", "v2.4.58", "2.4.58-dev").
 */
export function isServerVersion(text: string): boolean {
  return /^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/.test(text);
}

/** What a server version has to look like, for a message. */
export const SERVER_VERSION_SHAPE =
  'a release number such as "2.4.58" or "2.4"';

const LONGEST_KEY = 80;

/** A key as a message shows it. A key can be as long as the file, so a long one is cut. */
const shownKey = (key: string): string =>
  key.length > LONGEST_KEY ? `${key.slice(0, LONGEST_KEY)}...` : key;

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * Checks a parsed settings object. Keys with a wrong value are dropped and
 * reported, so one typo does not switch the rest of the file off.
 */
export function readConfig(value: unknown): {
  config: ToolConfig;
  problems: ConfigProblem[];
} {
  const config: ToolConfig = {};
  const problems: ConfigProblem[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    problems.push({ key: "", message: "The settings must be a JSON object." });
    return { config, problems };
  }
  const bad = (key: string, expected: string) =>
    problems.push({ key, message: `"${shownKey(key)}" must be ${expected}.` });

  for (const [key, entry] of Object.entries(value)) {
    switch (key) {
      case "$schema":
        break;
      case "rules": {
        if (
          typeof entry !== "object" ||
          entry === null ||
          Array.isArray(entry)
        ) {
          bad(key, "an object of rule ids");
          break;
        }
        const rules: Record<string, Severity | "off"> = {};
        for (const [id, word] of Object.entries(entry)) {
          const setting = readRuleSetting(word);
          if (setting !== undefined) {
            rules[id] = setting;
          } else {
            bad(
              `rules.${id}`,
              '"off", "error", "warning", "information" or "hint"',
            );
          }
        }
        config.rules = rules;
        break;
      }
      case "templates": {
        // "on" and "off" are taken as true and false: see `readOnOff`.
        const chosen = entry === "auto" ? "auto" : readOnOff(entry);
        if (chosen === undefined) bad(key, 'true, false or "auto"');
        else config.templates = chosen;
        break;
      }
      case "indent":
        if (
          entry === "tab" ||
          (typeof entry === "number" &&
            Number.isInteger(entry) &&
            entry >= 1 &&
            entry <= 16)
        ) {
          config.indent = entry;
        } else bad(key, '"tab" or a number of spaces from 1 to 16');
        break;
      case "wholeConfig": {
        // "auto" is the editor's word for "let each file decide", which is
        // what leaving the key out means here.
        if (entry === "auto") break;
        const chosen = readOnOff(entry);
        if (chosen === undefined) bad(key, "true or false");
        else config.wholeConfig = chosen;
        break;
      }
      case "assumeModulesLoaded":
      case "inlineConfig":
      case "reportUnusedDisable":
        if (typeof entry === "boolean") config[key] = entry;
        else bad(key, "true or false");
        break;
      case "knownVariables":
      case "knownVariablePrefixes":
      case "knownDefines":
      case "staticModules":
        if (isStringList(entry)) config[key] = entry;
        else bad(key, "a list of strings");
        break;
      case "serverVersion":
        // 2.4 without quotes is a JSON number. It is a common slip, and as a
        // number 2.40 would lose its zero, so only a string is taken.
        if (typeof entry === "string" && isServerVersion(entry)) {
          config.serverVersion = entry;
        } else bad(key, `${SERVER_VERSION_SHAPE}, in quotes`);
        break;
      default:
        problems.push({ key, message: `Unknown setting "${shownKey(key)}".` });
    }
  }
  return { config, problems };
}

const JSON_BLANK = new Set([" ", "\t", "\n", "\r"]);
const JSON_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);
const JSON_NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const JSON_WORDS = ["true", "false", "null"];
/** Deeper than any settings file, and far from the depth that stops a program. */
const JSON_DEPTH = 100;

/**
 * Where a text stops being JSON, and what is wrong there, in the tool's own
 * words. Undefined when the text is JSON.
 *
 * `JSON.parse` says this too, but it puts a piece of the text into its
 * message. A settings file can be a link to any file on the disk, and its
 * first words must not end up in a report or in the log of a CI run.
 */
export function jsonFault(
  text: string,
): { line: number; column: number; reason: string } | undefined {
  let at = 0;
  class Fault extends Error {}
  const fail = (reason: string): never => {
    throw new Fault(reason);
  };
  const blanks = () => {
    while (JSON_BLANK.has(text[at]!)) at++;
  };
  /** What is wrong with the character at `at`, where something else belongs. */
  const unexpected = (expected: string): never =>
    at >= text.length
      ? fail("The text ends too early.")
      : text[at] === "/" || text[at] === "#"
        ? fail("JSON has no comments.")
        : fail(expected);

  const string = () => {
    at++;
    for (;;) {
      const char = text[at];
      if (char === undefined) fail("The text ends inside a string.");
      else if (char === '"') break;
      else if (char < " ") {
        fail(
          "A string holds a line break, a tab or another control character. Write it as an escape, such as \\n.",
        );
      } else if (char === "\\") {
        at++;
        const escape = text[at];
        if (escape === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(at + 1, at + 5))) {
            fail("\\u must be followed by four hex digits.");
          }
          at += 4;
        } else if (escape === undefined || !JSON_ESCAPES.has(escape)) {
          fail("JSON does not know this escape.");
        }
      }
      at++;
    }
    at++;
  };

  const value = (depth: number) => {
    if (depth > JSON_DEPTH) fail("The lists and objects are nested too deep.");
    blanks();
    const char = text[at];
    if (char === "{" || char === "[") {
      const close = char === "{" ? "}" : "]";
      at++;
      blanks();
      if (text[at] === close) {
        at++;
        return;
      }
      for (;;) {
        if (char === "{") {
          blanks();
          if (text[at] !== '"') {
            unexpected(
              text[at] === close
                ? "There is a comma before this bracket. JSON takes none after the last entry."
                : "A key in double quotes belongs here.",
            );
          }
          string();
          blanks();
          if (text[at] !== ":") unexpected('A ":" belongs here.');
          at++;
        } else {
          blanks();
          if (text[at] === close) {
            fail(
              "There is a comma before this bracket. JSON takes none after the last entry.",
            );
          }
        }
        value(depth + 1);
        blanks();
        if (text[at] === close) break;
        if (text[at] !== ",") unexpected(`A "," or a "${close}" belongs here.`);
        at++;
      }
      at++;
      return;
    }
    if (char === '"') return string();
    const word = JSON_WORDS.find((item) => text.startsWith(item, at));
    if (word !== undefined) {
      at += word.length;
      return;
    }
    JSON_NUMBER.lastIndex = at;
    const number = JSON_NUMBER.exec(text);
    if (number) {
      at += number[0].length;
      return;
    }
    unexpected(
      "A value belongs here: text in double quotes, a number, true, false, null, a list or an object.",
    );
  };

  try {
    value(0);
    blanks();
    if (at < text.length)
      unexpected("The text goes on after the value has ended.");
    return undefined;
  } catch (error) {
    if (!(error instanceof Fault)) throw error;
    const before = text.slice(0, at);
    const lineStart = before.lastIndexOf("\n") + 1;
    return {
      line: before.split("\n").length,
      column: at - lineStart + 1,
      reason: error.message,
    };
  }
}

/** Reads the text of a settings file. A file that is not valid JSON gives one problem and no settings. */
export function parseConfig(text: string): {
  config: ToolConfig;
  problems: ConfigProblem[];
} {
  // Some editors save JSON with a byte-order mark in front. JSON.parse
  // refuses it, and the reader cannot see what is wrong.
  const json = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // Not the message of JSON.parse: it repeats a piece of the text.
    const fault = jsonFault(json);
    return {
      config: {},
      problems: [
        {
          key: "",
          message: fault
            ? `Not valid JSON: line ${fault.line}, column ${fault.column}. ${fault.reason}`
            : "Not valid JSON.",
        },
      ],
    };
  }
  return readConfig(value);
}

/** Later settings win, key by key; `rules` are merged rule by rule. */
export function mergeConfig(...configs: ToolConfig[]): ToolConfig {
  const merged: ToolConfig = {};
  for (const config of configs) {
    const rules =
      merged.rules || config.rules
        ? { ...merged.rules, ...config.rules }
        : undefined;
    Object.assign(merged, config);
    if (rules) merged.rules = rules;
  }
  return merged;
}

/**
 * The names that hold the content of a `.htaccess` file: `.htaccess` itself,
 * a copy kept beside it (`.htaccess.dist`, `.htaccess-production`), a name
 * that ends in `.htaccess`, and `htaccess` or `htaccess.txt`, as projects
 * ship the file that is to be renamed. They are the names the editor
 * extension claims for such content.
 */
const HTACCESS_NAME = /^\.htaccess([.-].+)?$|\.htaccess$|^htaccess(\.txt)?$/i;

/** A `.htaccess` file is checked by other rules than a server configuration. */
export function fileKindOf(path: string): "server" | "htaccess" {
  const name = path.slice(
    Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1,
  );
  return HTACCESS_NAME.test(name) ? "htaccess" : "server";
}

export function toLintOptions(config: ToolConfig, path?: string): LintOptions {
  const { indent: _indent, ...rest } = config;
  return path === undefined ? rest : { ...rest, fileKind: fileKindOf(path) };
}

export function toFormatOptions(config: ToolConfig): FormatOptions {
  return {
    ...(config.indent === undefined
      ? {}
      : { indent: config.indent === "tab" ? "\t" : " ".repeat(config.indent) }),
    ...(config.templates === undefined ? {} : { templates: config.templates }),
  };
}
