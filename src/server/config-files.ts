/**
 * The settings files (`httpd-config-tools.json`) the server has read.
 *
 * A file is looked for in the folder of the checked file and in each folder
 * above it, up to the workspace folder that holds the checked file. A file
 * outside every workspace folder is searched up to the root of the disk, as
 * the command-line tool does.
 *
 * A settings file is read again when its time stamp or size changes, so an
 * edit is picked up at the next check even in an editor that does not watch
 * files.
 */
import { readFileSync, statSync } from "node:fs";
import { dirname, relative, isAbsolute } from "node:path";
import {
  DiagnosticSeverity,
  type Diagnostic as LspDiagnostic,
} from "vscode-languageserver";
import type { ConfigProblem } from "../core/config.ts";
import {
  findConfigFile,
  loadConfigFile,
  type LoadedConfig,
} from "../node/config-file.ts";
import { SOURCE } from "./diagnostics.ts";

export interface ConfigFileStore {
  /**
   * The settings file that applies to a file, read from disk if it changed
   * since the last call. Undefined when there is none. Never throws.
   */
  lookup(filePath: string): LoadedConfig | undefined;
  /** Forgets what was read, so the next lookup reads again. */
  clear(): void;
}

interface Entry {
  stamp: string;
  loaded: LoadedConfig;
}

/** True when `path` is `folder` or lies inside it. */
function isInside(folder: string, path: string): boolean {
  const rest = relative(folder, path);
  return rest === "" || (!rest.startsWith("..") && !isAbsolute(rest));
}

/** The workspace folder that holds a path: the deepest one when folders are nested. */
export function folderOf(
  folders: readonly string[],
  path: string,
): string | undefined {
  return folders
    .filter((folder) => isInside(folder, path))
    .toSorted((a, b) => b.length - a.length)[0];
}

/**
 * `folders` gives the workspace folders as paths at the time of each lookup.
 */
export function createConfigFileStore(
  folders: () => readonly string[],
): ConfigFileStore {
  const entries = new Map<string, Entry>();
  return {
    lookup(filePath) {
      try {
        const start = dirname(filePath);
        const found = findConfigFile(start, folderOf(folders(), filePath));
        if (found === undefined) return undefined;
        const stat = statSync(found);
        const stamp = `${stat.mtimeMs} ${stat.size}`;
        const entry = entries.get(found);
        if (entry?.stamp === stamp) return entry.loaded;
        const loaded = loadConfigFile(found);
        entries.set(found, { stamp, loaded });
        return loaded;
      } catch {
        // The file went away between finding and reading it.
        return undefined;
      }
    },
    clear() {
      entries.clear();
    },
  };
}

/** Where a key is written in the settings file: the first `"key"` in the text, else the start of the file. */
function placeOf(text: string, key: string): LspDiagnostic["range"] {
  const name = key.slice(key.lastIndexOf(".") + 1);
  const at = name === "" ? -1 : text.indexOf(JSON.stringify(name));
  if (at === -1) {
    return { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  }
  const before = text.slice(0, at);
  const line = before.split("\n").length - 1;
  const character = at - (before.lastIndexOf("\n") + 1);
  return {
    start: { line, character },
    end: { line, character: character + name.length + 2 },
  };
}

/**
 * The problems of a settings file as diagnostics for that file. `text` is
 * the file's content, used to point at the key that is wrong.
 */
export function configProblemDiagnostics(
  problems: readonly ConfigProblem[],
  text: string,
): LspDiagnostic[] {
  return problems.map((problem) => ({
    range: placeOf(text, problem.key),
    severity: DiagnosticSeverity.Warning,
    source: SOURCE,
    message: problem.message,
  }));
}

/**
 * The text of a settings file as an editor shows it, or an empty text when
 * the file cannot be read. A byte-order mark at the start is left out: the
 * reader of the settings accepts it, and an editor does not count it as a
 * character, so a place worked out with it would be one too far right.
 */
export function readTextOrEmpty(path: string): string {
  try {
    const text = readFileSync(path, "utf8");
    return text.startsWith("\uFEFF") ? text.slice(1) : text;
  } catch {
    return "";
  }
}
