/** Finds and reads the settings file on disk. Used by the command-line tool and the language server. */
import { lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  CONFIG_FILE_NAME,
  parseConfig,
  type ConfigProblem,
  type ToolConfig,
} from "../core/config.ts";

export interface LoadedConfig {
  /** Absolute path of the settings file. */
  path: string;
  config: ToolConfig;
  problems: ConfigProblem[];
}

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const exists = (path: string): boolean => {
  try {
    // Not statSync: a `.git` that is a broken link still marks the folder.
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** The entry that marks the top folder of a Git repository. In a worktree and a submodule it is a file. */
const REPOSITORY_MARK = ".git";

/** Why the search for a settings file ended where it did. */
export type SearchEnd = "found" | "repository" | "stop-folder" | "disk-root";

export interface ConfigSearch {
  /** Absolute path of the settings file, when one was found. */
  file?: string;
  /** The last folder that was looked in. */
  lastFolder: string;
  end: SearchEnd;
}

/**
 * Looks for the settings file in `startDir`, then in each folder above it.
 * The search ends with the first folder that
 *
 * - holds the settings file,
 * - holds a `.git` entry: the top folder of a repository. A settings file
 *   above it belongs to something else, such as a stray file in a home
 *   folder, and must not change how this project is checked,
 * - is `stopDir` (when given), or
 * - is the root of the disk.
 *
 * Each of these folders is itself still looked in.
 */
export function searchConfigFile(
  startDir: string,
  stopDir?: string,
): ConfigSearch {
  const stop = stopDir === undefined ? undefined : resolve(stopDir);
  let dir = resolve(startDir);
  for (;;) {
    const candidate = join(dir, CONFIG_FILE_NAME);
    if (isFile(candidate)) {
      return { file: candidate, lastFolder: dir, end: "found" };
    }
    if (exists(join(dir, REPOSITORY_MARK))) {
      return { lastFolder: dir, end: "repository" };
    }
    if (dir === stop) return { lastFolder: dir, end: "stop-folder" };
    const parent = dirname(dir);
    if (parent === dir) return { lastFolder: dir, end: "disk-root" };
    dir = parent;
  }
}

/** The settings file for `startDir`, or undefined. See `searchConfigFile` for where the search ends. */
export function findConfigFile(
  startDir: string,
  stopDir?: string,
): string | undefined {
  return searchConfigFile(startDir, stopDir).file;
}

const REASONS: Readonly<Record<string, string>> = {
  ENOENT: "No such file or folder.",
  EACCES: "Permission denied.",
  EPERM: "Permission denied.",
  EISDIR: "This is a folder, not a file.",
  ENOTDIR: "A part of this path is a file, not a folder.",
};

/**
 * Why the file could not be read, in plain words. The message of the
 * operating system is used only when there is no better one: it repeats the
 * whole path, which the caller shows already.
 */
function reasonOf(error: unknown): string {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String(error.code)
      : "";
  return (
    REASONS[code] ?? (error instanceof Error ? error.message : String(error))
  );
}

/**
 * A settings file is a few lines long. One megabyte is far more than any
 * real one, and little enough to read whatever the path leads to.
 */
export const CONFIG_FILE_LIMIT = 1024 * 1024;

/**
 * Reads a settings file. A file that cannot be read gives one problem and no
 * settings; it never throws.
 *
 * Only a plain file of at most `CONFIG_FILE_LIMIT` bytes is opened. The path
 * can come from a script (`--config`) and lead, through a link in a
 * repository, to a device or a pipe: reading `/dev/zero` never ends, and
 * opening a pipe that nobody writes to waits for ever.
 */
export function loadConfigFile(path: string): LoadedConfig {
  const absolute = resolve(path);
  const unreadable = (reason: string): LoadedConfig => ({
    path: absolute,
    config: {},
    problems: [{ key: "", message: `Cannot read the file: ${reason}` }],
  });
  let text: string;
  try {
    const stats = statSync(absolute);
    if (stats.isDirectory()) return unreadable(REASONS["EISDIR"]!);
    if (!stats.isFile()) return unreadable("This is not a file.");
    if (stats.size > CONFIG_FILE_LIMIT) {
      return unreadable(
        "It is larger than 1 MB, which no settings file is. Is this the right file?",
      );
    }
    text = readFileSync(absolute, "utf8");
  } catch (error) {
    return unreadable(reasonOf(error));
  }
  return { path: absolute, ...parseConfig(text) };
}
