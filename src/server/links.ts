/**
 * Links on `Include` paths. Only a full path to a file that exists becomes a
 * link, and the server looks for the file only inside the folders it was
 * given: the workspace folders.
 *
 * The path comes from the text of a document, and anyone may have written
 * that text. A path that the server tested wherever it points would let a
 * document ask whether a file exists anywhere on the machine, and would make
 * the server wait for a folder on a network that answers late. So a path
 * outside the given folders is not looked at and gets no link, and inside
 * them no link on the disk is followed to the outside.
 */
import { lstatSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { rangeWithin } from "../core/analysis/index.ts";
import { toSpan, type Analysis, type Span } from "./analysis.ts";

export interface FileLink {
  range: Span;
  /** The file as a `file:` URI. */
  target: string;
}

/** How many links on the disk are followed for one path. */
const MAX_HOPS = 8;

/**
 * The folder among `roots` that holds `path`, going by the two texts alone:
 * nothing on the disk is looked at. The deepest one when folders are nested.
 * Both must be full paths without `.` and `..` parts.
 */
export function rootOf(
  roots: readonly string[],
  path: string,
): string | undefined {
  return roots
    .filter((root) => {
      const rest = relative(root, path);
      return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
    })
    .toSorted((a, b) => b.length - a.length)[0];
}

/**
 * True when `path` is a file inside one of `roots`. Any error means no.
 *
 * The path is walked part by part from the folder that holds it, and each
 * part is looked at without following it. A part that is a link on the disk
 * (a symbolic link) is read as text, and the walk goes on at the place it
 * names only when that place is inside one of the folders too. So nothing
 * outside the folders is ever asked for, also not through a link that
 * someone put into the workspace.
 */
export function isFileInside(path: string, roots: readonly string[]): boolean {
  try {
    let target = resolve(path);
    for (let hops = 0; hops <= MAX_HOPS; hops++) {
      const root = rootOf(roots, target);
      if (root === undefined) return false;
      const parts = relative(root, target).split(sep);
      let current = root;
      let linked: string | undefined;
      for (const [index, part] of parts.entries()) {
        current = join(current, part);
        const found = lstatSync(current);
        if (found.isSymbolicLink()) {
          // The rest of the path goes on behind the place the link names.
          linked = resolve(
            dirname(current),
            readlinkSync(current),
            ...parts.slice(index + 1),
          );
          break;
        }
        const last = index === parts.length - 1;
        if (last) return found.isFile();
        if (!found.isDirectory()) return false;
      }
      if (linked === undefined) return false;
      target = linked;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * The `Include` and `IncludeOptional` lines that name one existing file by
 * its full path, when that path lies inside one of `roots`. A relative path
 * is left alone, because it counts from the server's `ServerRoot`, which
 * this file may not say. So is a path with a wildcard, a `${NAME}` or a
 * template tag, and a folder.
 *
 * `isFile` is asked only about paths inside `roots`.
 */
export function documentLinks(
  analysis: Analysis,
  roots: readonly string[],
  isFile: (path: string) => boolean = (path) => isFileInside(path, roots),
): FileLink[] {
  const links: FileLink[] = [];
  if (roots.length === 0) return links;
  for (const line of analysis.model.everyDirective(
    "Include",
    "IncludeOptional",
  )) {
    const path = line.args[0];
    if (!path || path.templated || path.variables) continue;
    if (/[*?[]/.test(path.value) || !isAbsolute(path.value)) continue;
    // A path that starts with two slashes names another machine on Windows.
    // Looking at it would make this machine sign in there.
    if (/^[\\/]{2}/.test(path.value)) continue;
    // Without its "." and ".." parts, so "/workspace/../etc" is not taken
    // for a path inside the workspace.
    const full = resolve(path.value);
    if (rootOf(roots, full) === undefined) continue;
    if (!isFile(full)) continue;
    links.push({
      range: toSpan(rangeWithin(path, 0, path.value.length)),
      target: pathToFileURL(full).href,
    });
  }
  return links;
}
