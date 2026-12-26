/** Finds the settings that apply to each file, reading every settings file once. */
import { dirname, resolve } from "node:path";
import { CONFIG_FILE_NAME, type ToolConfig } from "../core/config.ts";
import {
  loadConfigFile,
  searchConfigFile,
  type ConfigSearch,
} from "../node/config-file.ts";
import { displayPath, type Failure, type Target } from "./discover.ts";

export interface SettingsChoice {
  /** The file given with `--config`. */
  file?: string;
  /** True for `--no-config`: no settings file is read at all. */
  none: boolean;
}

export interface FileSettings {
  config: ToolConfig;
  /** The settings file they came from, as shown to the user. Absent when there is none. */
  source?: string;
  /**
   * How the settings were chosen: "none" for `--no-config`, "option" for
   * `--config`, "search" for the look through the folders above the file.
   */
  origin: "none" | "option" | "search";
  /** For "search": where the look through the folders ended. */
  search?: ConfigSearch;
}

export interface Settings {
  /** The settings for a file in this folder. */
  forFolder(folder: string): FileSettings;
  /** What is wrong with the settings files read so far, each with the file it is in. */
  problems(): Failure[];
}

export function createSettings(choice: SettingsChoice, cwd: string): Settings {
  const loaded = new Map<string, { config: ToolConfig; source: string }>();
  const searched = new Map<string, ConfigSearch>();
  const problems: Failure[] = [];

  const load = (path: string): { config: ToolConfig; source: string } => {
    const known = loaded.get(path);
    if (known) return known;
    const file = loadConfigFile(path);
    const source = displayPath(file.path, cwd);
    for (const problem of file.problems) {
      problems.push({ file: source, message: problem.message });
    }
    const settings = { config: file.config, source };
    loaded.set(path, settings);
    return settings;
  };

  return {
    forFolder(folder) {
      if (choice.none) return { config: {}, origin: "none" };
      if (choice.file !== undefined) {
        return { ...load(resolve(cwd, choice.file)), origin: "option" };
      }
      const start = resolve(cwd, folder);
      let search = searched.get(start);
      if (!search) {
        search = searchConfigFile(start);
        searched.set(start, search);
      }
      return search.file === undefined
        ? { config: {}, origin: "search", search }
        : { ...load(search.file), origin: "search", search };
    },
    problems: () => [...problems],
  };
}

/** One thing the settings were looked up for: a file, or the text of standard input. */
export interface SettingsUse {
  /** The file as shown to the user. */
  file: string;
  /** What the settings are for, in words: "the files in conf", "standard input". */
  group: string;
  settings: FileSettings;
}

/** A folder as shown to the user. The working folder is called that, since its path says little. */
function folderName(folder: string, cwd: string): string {
  return resolve(cwd, folder) === resolve(cwd)
    ? "the working folder"
    : displayPath(resolve(cwd, folder), cwd);
}

/** The words for the files of one folder, as `SettingsUse.group`. */
export const filesIn = (folder: string, cwd: string): string =>
  `the files in ${folderName(folder, cwd)}`;

/**
 * Looks the settings up for every file of a run, or for standard input
 * when there are no files. The result has one entry for each, in order.
 */
export function settingsOfRun(
  settings: Settings,
  targets: readonly Target[] | undefined,
  stdin: { file: string; folder: string },
  cwd: string,
): SettingsUse[] {
  if (!targets) {
    return [
      {
        file: stdin.file,
        group: "standard input",
        settings: settings.forFolder(stdin.folder),
      },
    ];
  }
  return targets.map((target) => {
    const folder = dirname(target.path);
    return {
      file: target.file,
      group: filesIn(folder, cwd),
      settings: settings.forFolder(folder),
    };
  });
}

const SEARCH_END: Readonly<Record<ConfigSearch["end"], string>> = {
  found: "",
  repository: ", which holds a .git entry: the top of a repository",
  "stop-folder": "",
  "disk-root": ", the root of the disk",
};

/**
 * What `--debug` prints about the settings: one line for each folder that
 * says which settings file its files get, or how far the look for one went.
 */
export function settingsTrace(
  uses: readonly SettingsUse[],
  cwd: string,
): string[] {
  const first = uses[0];
  if (!first) return [];
  if (first.settings.origin === "none") {
    return ['Settings: none. "--no-config" was given.'];
  }
  if (first.settings.origin === "option") {
    return [
      `Settings: ${first.settings.source} for every file. "--config" was given.`,
    ];
  }
  const lines = new Map<string, string>();
  for (const { group, settings } of uses) {
    if (lines.has(group)) continue;
    const { source, search } = settings;
    lines.set(
      group,
      source !== undefined
        ? `Settings for ${group}: ${source}.`
        : search === undefined
          ? `Settings for ${group}: none.`
          : `Settings for ${group}: none. No ${CONFIG_FILE_NAME} up to ${folderName(search.lastFolder, cwd)}${SEARCH_END[search.end]}.`,
    );
  }
  return [...lines.values()];
}

/**
 * For each settings file with a problem that was found by the look through
 * the folders: one line that says which file brought it in. A person who
 * did not know of the settings file can then see why it was read. A file
 * given with `--config` needs no such line.
 */
export function whyRead(
  problems: readonly Failure[],
  uses: readonly SettingsUse[],
): string[] {
  const lines: string[] = [];
  for (const source of new Set(problems.map((problem) => problem.file))) {
    const users = uses.filter(
      ({ settings }) =>
        settings.origin === "search" && settings.source === source,
    );
    const user = users[0];
    if (!user) continue;
    const others =
      users.length === 1
        ? ""
        : ` and ${users.length - 1} more ${users.length === 2 ? "file" : "files"}`;
    lines.push(
      `${source} is the nearest settings file for ${user.file}${others}. "--no-config" reads none.`,
    );
  }
  return lines;
}
