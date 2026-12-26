/**
 * The settings of the editor (`httpdConfig.*`) and how they combine with a
 * settings file (`httpd-config-tools.json`).
 *
 * The rule: the file gives the settings of the project, and a setting made in
 * the editor wins over the same key of the file. `rules` are combined rule by
 * rule. A key the editor does not send leaves the file's value alone, so the
 * client sends only what the user has set (see `explicit-settings.ts` in the
 * extension). The file's `indent` is for the command-line tool: in the editor
 * the indentation comes with each formatting request.
 */
import {
  mergeConfig,
  readConfig,
  toLintOptions,
  type ToolConfig,
} from "../core/config.ts";
import type { LintOptions } from "../core/lint.ts";

/** The section the settings live under. */
export const SETTINGS_SECTION = "httpdConfig";

/** The keys that mean the same in the editor and in the settings file. */
export interface SharedSettings extends Omit<
  ToolConfig,
  "indent" | "wholeConfig"
> {
  /** "auto" lets each file decide, also when the settings file says otherwise. */
  wholeConfig?: boolean | "auto";
}

export interface EditorSettings {
  lint: { enable: boolean; run: "onType" | "onSave" };
  format: { enable: boolean };
  /** Only the keys that were sent. */
  shared: SharedSettings;
}

export const DEFAULT_SETTINGS: EditorSettings = {
  lint: { enable: true, run: "onType" },
  format: { enable: true },
  shared: {},
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A setting with the three values "auto", "on" and "off". The settings page
 * of an editor shows such a setting as a list to pick from. `true` and
 * `false` are read as "on" and "off": they were the values before, and the
 * settings file still has them. Undefined for any other value.
 */
export function readSwitch(value: unknown): boolean | "auto" | undefined {
  if (value === "auto") return "auto";
  if (value === true || value === "on") return true;
  if (value === false || value === "off") return false;
  return undefined;
}

/**
 * Reads what the editor sent for the `httpdConfig` section. A key with a
 * wrong value is left out and named in `problems`; nothing is thrown.
 *
 *     readEditorSettings({ lint: { run: "onSave" }, rules: { "a-rule": "off" } })
 */
export function readEditorSettings(value: unknown): {
  settings: EditorSettings;
  problems: string[];
} {
  const settings: EditorSettings = {
    lint: { ...DEFAULT_SETTINGS.lint },
    format: { ...DEFAULT_SETTINGS.format },
    shared: {},
  };
  const problems: string[] = [];
  if (value === null || value === undefined) return { settings, problems };
  if (!isObject(value)) {
    problems.push(`"${SETTINGS_SECTION}" must be an object.`);
    return { settings, problems };
  }
  const bad = (key: string, expected: string): void => {
    problems.push(`"${SETTINGS_SECTION}.${key}" must be ${expected}.`);
  };

  const lint = value["lint"];
  if (isObject(lint)) {
    const { enable, run, reportUnusedDisable } = lint;
    if (typeof enable === "boolean") settings.lint.enable = enable;
    else if (enable !== undefined && enable !== null) {
      bad("lint.enable", "true or false");
    }
    if (run === "onType" || run === "onSave") settings.lint.run = run;
    else if (run !== undefined && run !== null) {
      bad("lint.run", '"onType" or "onSave"');
    }
    // It says what is checked, so the settings file has it too. In the
    // editor it stands with the other settings of the checks.
    if (typeof reportUnusedDisable === "boolean") {
      settings.shared.reportUnusedDisable = reportUnusedDisable;
    } else if (
      reportUnusedDisable !== undefined &&
      reportUnusedDisable !== null
    ) {
      bad("lint.reportUnusedDisable", "true or false");
    }
  }
  const format = value["format"];
  if (isObject(format)) {
    const { enable } = format;
    if (typeof enable === "boolean") settings.format.enable = enable;
    else if (enable !== undefined && enable !== null) {
      bad("format.enable", "true or false");
    }
  }

  // The other shared keys are checked by the reader of the settings file, so
  // both places accept the same values and give the same messages.
  const shared: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "lint" || key === "format" || key === "trace") continue;
    // null is how an editor says "not set".
    if (entry === null || entry === undefined) continue;
    if (key === "indent") {
      problems.push(
        `"${SETTINGS_SECTION}.indent" is not a setting. The formatter uses the indentation of the editor.`,
      );
      continue;
    }
    if (key === "templates" || key === "wholeConfig") {
      const chosen = readSwitch(entry);
      if (chosen === undefined) bad(key, '"auto", "on" or "off"');
      else settings.shared[key] = chosen;
      continue;
    }
    // An empty text is how the settings page shows "not set".
    if (key === "serverVersion" && entry === "") continue;
    shared[key] = entry;
  }
  const read = readConfig(shared);
  Object.assign(settings.shared, read.config);
  for (const problem of read.problems) {
    problems.push(
      problem.message
        .replace(/^"/, `"${SETTINGS_SECTION}.`)
        .replace(/^Unknown setting "/, `Unknown setting "${SETTINGS_SECTION}.`),
    );
  }
  return { settings, problems };
}

/**
 * The settings for one file: those of the settings file with the editor's on
 * top.
 *
 *     combineSettings({ templates: false, rules: { a: "off" } },
 *                     { rules: { b: "error" } })
 *     // { templates: false, rules: { a: "off", b: "error" } }
 */
export function combineSettings(
  file: ToolConfig,
  editor: SharedSettings,
): ToolConfig {
  const { wholeConfig, ...rest } = editor;
  const { indent: _indent, ...fromFile } = file;
  const merged = mergeConfig(fromFile, rest);
  if (wholeConfig === "auto") delete merged.wholeConfig;
  else if (wholeConfig !== undefined) merged.wholeConfig = wholeConfig;
  return merged;
}

/** What `lint()` gets for one file. `path` decides whether it is a `.htaccess`. */
export function lintOptionsFor(
  file: ToolConfig,
  editor: SharedSettings,
  path: string | undefined,
): LintOptions {
  return toLintOptions(combineSettings(file, editor), path);
}
