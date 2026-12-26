/**
 * Turns the paths of the command line into the list of files to work on.
 *
 * - A file is taken as it is, whatever its name.
 * - A folder is searched, with every folder below it, for files whose name
 *   is certainly Apache's (see `apache-files.ts`).
 * - Anything else with `*`, `?`, `[` or `{` in it is a pattern. The files
 *   it matches are taken whatever their name; folders it matches are
 *   searched like a folder.
 *
 * Folders whose name starts with a dot and `node_modules` are not entered.
 * A file reached twice, for example through a link in `sites-enabled`, is
 * taken once.
 *
 * A search can come upon a link that leads out of the folder it looks in.
 * The file behind it is read like any other, but it is marked (see
 * `Target.outside`), and the commands that write do not write to it: a
 * repository must not be able to make `format --write .` change a file
 * somewhere else on the disk.
 */
import { globSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isApacheConfigPath } from "./apache-files.ts";
import { reasonOf } from "./read.ts";

export interface Target {
  /** Absolute path. */
  path: string;
  /** The name shown to the user. */
  file: string;
  /**
   * Set for a file that a search found through a link, when the file itself
   * lies outside the folder that was searched. Absent for a file that was
   * given by name: the user picked that one.
   */
  outside?: OutsideLink;
}

export interface OutsideLink {
  /** The file the link leads to, as shown to the user. */
  real: string;
  /** The folder that was searched, as shown to the user. */
  searched: string;
}

/** Why a command that writes leaves such a file alone. */
export const outsideMessage = ({ real, searched }: OutsideLink): string =>
  `Not changed. This is a link to ${real}, a file outside ${searched}, the folder that was searched. To change that file, give it by name.`;

/** A path that could not be worked on, and why. */
export interface Failure {
  file: string;
  message: string;
}

export interface Found {
  targets: Target[];
  failures: Failure[];
}

const SKIPPED_FOLDER = "node_modules";

/** The path as shown to the user: from the working folder when it lies inside, else whole. Always with `/`. */
export function displayPath(path: string, cwd: string): string {
  const fromCwd = relative(cwd, path);
  // ".." leads out of the folder. "..old" is a name like any other.
  const leadsOut = fromCwd === ".." || fromCwd.startsWith(`..${sep}`);
  const inside = fromCwd !== "" && !leadsOut && !isAbsolute(fromCwd);
  return (inside ? fromCwd : path).split(sep).join("/");
}

export const isPattern = (text: string): boolean => /[*?[\]{}]/.test(text);

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function kindOf(path: string): "file" | "folder" | "other" {
  try {
    const stats = statSync(path);
    return stats.isFile() ? "file" : stats.isDirectory() ? "folder" : "other";
  } catch {
    return "other";
  }
}

/**
 * Adds every Apache configuration file in a folder and the folders below it
 * to `files`, in the order of their names. The files are added one by one:
 * a host can keep more site files in one folder than a function call takes
 * arguments.
 */
function walk(
  folder: string,
  failures: Failure[],
  cwd: string,
  files: string[] = [],
): string[] {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    failures.push({
      file: displayPath(folder, cwd),
      message: reasonOf(error),
    });
    return files;
  }
  for (const entry of entries.toSorted((a, b) => byName(a.name, b.name))) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".") || entry.name === SKIPPED_FOLDER) continue;
      walk(path, failures, cwd, files);
    } else if (isApacheConfigPath(path)) {
      // A link to a folder is not followed: links can form a circle.
      if (
        entry.isFile() ||
        (entry.isSymbolicLink() && kindOf(path) === "file")
      ) {
        files.push(path);
      }
    }
  }
  return files;
}

function matchPattern(pattern: string, cwd: string): string[] {
  // Asking for `node_modules` by name is a clear wish to look inside.
  const exclude = pattern.includes(SKIPPED_FOLDER)
    ? undefined
    : (name: string) => name === SKIPPED_FOLDER;
  return globSync(pattern, { cwd, ...(exclude ? { exclude } : {}) })
    .map((match) => resolve(cwd, match))
    .toSorted(byName);
}

/**
 * The folder a pattern looks in: its parts up to the first one with `*`,
 * `?`, `[` or `{` in it. For `conf/sites/*.conf` that is `conf/sites`, for
 * `*.conf` the working folder.
 */
export function folderOfPattern(pattern: string, cwd: string): string {
  const parts = pattern.split(sep === "\\" ? /[\\/]/ : "/");
  const first = parts.findIndex(isPattern);
  const fixed = parts.slice(0, first === -1 ? parts.length - 1 : first);
  // "/etc/*.conf" has an empty first part, which stands for the root.
  const folder = fixed.join("/");
  return resolve(cwd, folder === "" && pattern.startsWith("/") ? "/" : folder);
}

const realOf = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    // The read that follows reports what is wrong with the file.
    return path;
  }
};

const isInside = (path: string, folder: string): boolean =>
  path === folder ||
  path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

export function findFiles(args: readonly string[], cwd: string): Found {
  const targets: Target[] = [];
  const failures: Failure[] = [];
  /** Every file that was taken, by its real path. */
  const seen = new Map<string, Target>();

  /**
   * Takes a file. `searched` is the folder a search found it in; it is
   * absent for a file that was given by name.
   */
  const add = (path: string, searched?: { folder: string; real: string }) => {
    const real = realOf(path);
    const known = seen.get(real);
    if (known) {
      // Reached again, this time by name or by a search of a folder that
      // holds the file itself: the user picked it after all.
      if (!searched || isInside(real, searched.real)) delete known.outside;
      return;
    }
    const target: Target = { path, file: displayPath(path, cwd) };
    if (searched && !isInside(real, searched.real)) {
      target.outside = {
        real: displayPath(real, cwd),
        searched:
          resolve(searched.folder) === resolve(cwd)
            ? "the working folder"
            : displayPath(searched.folder, cwd),
      };
    }
    seen.set(real, target);
    targets.push(target);
  };

  /** Searches `folder`. `from` is the folder the whole search started in. */
  const addFolder = (folder: string, from: string = folder): number => {
    const files = walk(folder, failures, cwd);
    const searched = { folder: from, real: realOf(from) };
    for (const file of files) add(file, searched);
    return files.length;
  };

  for (const arg of args) {
    const path = resolve(cwd, arg);
    let stats;
    try {
      stats = statSync(path);
    } catch (error) {
      if (!isPattern(arg)) {
        failures.push({ file: arg, message: reasonOf(error) });
        continue;
      }
    }
    if (stats?.isFile()) {
      add(path);
    } else if (stats?.isDirectory()) {
      const before = failures.length;
      if (addFolder(path) === 0 && failures.length === before) {
        failures.push({
          file: arg,
          message:
            "No Apache configuration files were found in this folder. A folder is searched only for file names that are certainly Apache's. Give other files by name or with a pattern.",
        });
      }
    } else if (stats) {
      failures.push({ file: arg, message: "This is not a file or a folder." });
    } else {
      const folder = folderOfPattern(arg, cwd);
      const searched = { folder, real: realOf(folder) };
      let found = 0;
      for (const match of matchPattern(arg, cwd)) {
        const kind = kindOf(match);
        if (kind === "file") {
          add(match, searched);
          found += 1;
        } else if (kind === "folder") {
          found += addFolder(match, folder);
        }
      }
      if (found === 0) {
        failures.push({ file: arg, message: "No file matches this pattern." });
      }
    }
  }
  return { targets, failures };
}
