/** How the paths of two plain `<Directory>` sections relate. */

/**
 * - "same": the same directory.
 * - "ancestor": the first directory contains the second.
 * - "descendant": the first directory is inside the second.
 * - "unrelated": neither contains the other.
 * - "unknown": a shell wildcard makes it impossible to tell.
 */
export type PathRelation =
  | "same"
  | "ancestor"
  | "descendant"
  | "unrelated"
  | "unknown";

const WILDCARD = /[*?[]/;
const SLASH = 47;

/** True when the path has a shell wildcard (`*`, `?` or `[`), which `<Directory>` and `<Files>` match with. */
export function hasWildcard(path: string): boolean {
  return WILDCARD.test(path);
}

/**
 * A directory path without trailing slashes, so that `/srv/www/` and
 * `/srv/www` compare equal. The root stays `/`.
 */
export function normalizeDirectoryPath(path: string): string {
  // Counted from the end. The pattern /\/+$/ starts anew at every slash of
  // the path, so a long run of slashes would cost the square of its length.
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === SLASH) end--;
  if (end === 0) return path.startsWith("/") ? "/" : "";
  return end === path.length ? path : path.slice(0, end);
}

/** True when `parent` is `child` or contains it, on a `/` boundary. */
function contains(parent: string, child: string): boolean {
  if (parent === child) return true;
  if (parent === "/") return child.startsWith("/");
  return child.startsWith(parent + "/");
}

/**
 * The segments of a directory path, for an index that finds the parents of
 * a directory without comparing it with every other path. One path
 * contains another exactly when its segments are the start of the other's.
 *
 *     directorySegments("/srv/www")   // ["", "srv", "www"]
 *     directorySegments("/")          // [""]
 *
 * Null for the empty path, which fits no such index.
 */
export function directorySegments(path: string): string[] | null {
  const normal = normalizeDirectoryPath(path);
  if (normal === "") return null;
  return normal === "/" ? [""] : normal.split("/");
}

/**
 * The part of a wildcard path that is fixed: up to the last `/` before the
 * first wildcard. The path itself when it has no wildcard.
 *
 *     fixedPart("/home/*\/public_html")   // "/home"
 */
export function fixedPart(path: string): string {
  if (!hasWildcard(path)) return normalizeDirectoryPath(path);
  const cut = path.slice(0, path.search(WILDCARD));
  return normalizeDirectoryPath(cut.slice(0, cut.lastIndexOf("/") + 1));
}

/**
 * Compares two directory paths as `<Directory>` does: by whole path
 * segments. Paths with shell wildcards are "same" only when written the
 * same, and otherwise compared by their fixed leading part.
 *
 *     pathRelation("/srv/www", "/srv/www/app")    // "ancestor"
 *     pathRelation("/srv/www/", "/srv/www")       // "same"
 *     pathRelation("/srv/www", "/srv/wwwroot")    // "unrelated"
 *     pathRelation("/home/*", "/home/a/b")        // "unknown"
 *     pathRelation("/home", "/home/*\/public")    // "ancestor"
 */
export function pathRelation(first: string, second: string): PathRelation {
  const a = normalizeDirectoryPath(first);
  const b = normalizeDirectoryPath(second);
  if (a === b) return "same";
  const wildA = hasWildcard(a);
  const wildB = hasWildcard(b);
  if (!wildA && !wildB) {
    if (contains(a, b)) return "ancestor";
    if (contains(b, a)) return "descendant";
    return "unrelated";
  }
  const fixedA = wildA ? fixedPart(a) : a;
  const fixedB = wildB ? fixedPart(b) : b;
  if (!contains(fixedA, fixedB) && !contains(fixedB, fixedA))
    return "unrelated";
  // A plain path that contains the fixed part of a pattern contains all it matches.
  if (!wildA && contains(a, fixedB)) return "ancestor";
  if (!wildB && contains(b, fixedA)) return "descendant";
  return "unknown";
}
