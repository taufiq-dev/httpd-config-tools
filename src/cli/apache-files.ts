/**
 * Which files are certainly Apache httpd configuration, judged by name alone.
 * A folder given on the command line is searched for these files.
 *
 * The names are the ones the editor extension claims: they are read from
 * the `contributes.languages` part of `package.json`, so the two cannot
 * drift apart. A name is compared the way VS Code compares it:
 *
 * - `filenames`: the whole file name;
 * - `extensions`: the end of the file name;
 * - `filenamePatterns`: a pattern without `/` is compared with the file
 *   name, one with `/` with the whole path. `*` stands for any text inside
 *   one name, `?` for one character, a double star followed by a slash for
 *   any number of folders (also none), `{a,b}` for one of the words and
 *   `[abc]` for one of the characters.
 *
 * Upper and lower case are the same everywhere.
 *
 * Two things differ from the editor, because an editor opens one file that
 * a person picked, and a folder search takes what it finds:
 *
 * - A backup or swap file (`site.conf~`, `.htaccess.swp`, `vhost.conf.bak`)
 *   is never taken, even when a pattern would match it.
 * - Some patterns take every file of a folder (`sites-available/*`), since
 *   site files often have no ending. There a file whose name says that it is
 *   something else is left out: a `README`, a certificate or a key beside
 *   the site it belongs to, a script. See `isOtherKind`.
 */
import { sep } from "node:path";
import packageJson from "../../package.json" with { type: "json" };

export interface FileNames {
  filenames: readonly string[];
  extensions: readonly string[];
  filenamePatterns: readonly string[];
}

/** The part of an extension manifest that says which files a language owns. */
export interface Manifest {
  contributes?: { languages?: readonly Partial<FileNames>[] };
}

/** The names of every language the manifest contributes, taken together. */
export function namesFromManifest(manifest: Manifest): FileNames {
  const languages = manifest.contributes?.languages ?? [];
  const all = (key: keyof FileNames): string[] => [
    ...new Set(languages.flatMap((language) => language[key] ?? [])),
  ];
  return {
    filenames: all("filenames"),
    extensions: all("extensions"),
    filenamePatterns: all("filenamePatterns"),
  };
}

export const APACHE_FILES: FileNames = namesFromManifest(packageJson);

const escapeForRegExp = (text: string): string =>
  text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** The regular expression source for a piece of a pattern. */
function patternSource(pattern: string): string {
  let source = "";
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index]!;
    if (pattern.startsWith("**/", index)) {
      source += "(?:.*/)?";
      index += 3;
    } else if (char === "*") {
      source += "[^/]*";
      index += 1;
    } else if (char === "?") {
      source += "[^/]";
      index += 1;
    } else if (char === "{" && pattern.includes("}", index)) {
      const end = pattern.indexOf("}", index);
      const words = pattern.slice(index + 1, end).split(",");
      source += `(?:${words.map(patternSource).join("|")})`;
      index = end + 1;
    } else if (char === "[" && pattern.includes("]", index + 2)) {
      const end = pattern.indexOf("]", index + 2);
      const inside = pattern.slice(index + 1, end);
      const negated = inside.startsWith("!") || inside.startsWith("^");
      const set = (negated ? inside.slice(1) : inside).replace(
        /[\\\]^]/g,
        "\\$&",
      );
      source += `[${negated ? "^" : ""}${set}]`;
      index = end + 1;
    } else {
      source += escapeForRegExp(char);
      index += 1;
    }
  }
  return source;
}

/** Turns a file name pattern into a regular expression for a whole name or path. */
export function patternToRegExp(pattern: string): RegExp {
  return new RegExp(`^${patternSource(pattern)}$`);
}

const LEFTOVER_ENDINGS = [
  "~",
  ".bak",
  ".old",
  ".orig",
  ".rej",
  ".save",
  ".swp",
  ".swo",
  ".tmp",
  ".dpkg-dist",
  ".dpkg-new",
  ".dpkg-old",
  ".rpmnew",
  ".rpmorig",
  ".rpmsave",
];

/** True for a file name that an editor, a patch or a package manager left behind. */
export function isLeftover(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.startsWith("#") ||
    lower.startsWith(".#") ||
    LEFTOVER_ENDINGS.some((ending) => lower.endsWith(ending))
  );
}

/** Whole file names that are never configuration, in lower case. */
export const OTHER_NAMES: ReadonlySet<string> = new Set([
  "readme",
  "readme.md",
  "license",
  "licence",
  "copying",
  "changelog",
  "makefile",
  "dockerfile",
]);

/**
 * Endings of files that are certainly not Apache configuration. Two kinds
 * of ending are left out on purpose:
 *
 * - `.conf`, `.load`, `.inc`, `.dist`, `.sample`, `.disabled` and the like:
 *   a site file can carry any of them.
 * - Endings that are also the end of a host name, such as `.md`, `.sh`,
 *   `.py`, `.pl` and `.zip`: a site file is often named after its host, as
 *   in `sites-available/example.pl`. Leaving such a file out would mean it
 *   is never checked and nobody is told.
 */
export const OTHER_ENDINGS: readonly string[] = [
  // Texts for people.
  ".markdown",
  ".txt",
  ".rst",
  ".html",
  ".htm",
  ".pdf",
  // Certificates, keys and password files.
  ".pem",
  ".crt",
  ".cer",
  ".der",
  ".key",
  ".csr",
  ".p12",
  ".pfx",
  ".jks",
  ".htpasswd",
  // Settings and data of other programs.
  ".json",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".xml",
  ".csv",
  // Programs.
  ".bash",
  ".php",
  ".rb",
  ".js",
  ".ts",
  // Logs, archives and pictures.
  ".log",
  ".gz",
  ".bz2",
  ".xz",
  ".tar",
  ".tgz",
  ".png",
  ".jpg",
  ".gif",
  ".svg",
  ".ico",
];

/**
 * True for a file name that says the file is something other than a
 * configuration file: `README`, `README.md`, `example.com.crt`,
 * `notes.txt`. It is asked only where a pattern takes every file of a
 * folder. A name the manifest lists itself, such as `htaccess.txt`, is
 * never asked about.
 */
export function isOtherKind(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    OTHER_NAMES.has(lower) ||
    OTHER_ENDINGS.some((ending) => lower.endsWith(ending))
  );
}

/** True for a pattern that takes every file of a folder, whatever its name. */
const takesEveryName = (pattern: string): boolean => pattern.endsWith("/*");

/**
 * Builds the test for a set of names. `backslashSeparates` says whether `\`
 * parts folders, as it does in a Windows path. Anywhere else it is a
 * character of a name like any other: `a\b.conf` is one file.
 */
export function createMatcher(
  names: FileNames,
  backslashSeparates: boolean = sep === "\\",
): (path: string) => boolean {
  const filenames = new Set(names.filenames.map((name) => name.toLowerCase()));
  const extensions = names.extensions.map((name) => name.toLowerCase());
  const namePatterns: RegExp[] = [];
  const pathPatterns: RegExp[] = [];
  const folderPatterns: RegExp[] = [];
  for (const pattern of names.filenamePatterns) {
    (takesEveryName(pattern)
      ? folderPatterns
      : pattern.includes("/")
        ? pathPatterns
        : namePatterns
    ).push(patternToRegExp(pattern.toLowerCase()));
  }
  return (path) => {
    const whole = (
      backslashSeparates ? path.replaceAll("\\", "/") : path
    ).toLowerCase();
    const name = whole.slice(whole.lastIndexOf("/") + 1);
    if (name === "" || isLeftover(name)) return false;
    return (
      filenames.has(name) ||
      extensions.some((extension) => name.endsWith(extension)) ||
      namePatterns.some((pattern) => pattern.test(name)) ||
      pathPatterns.some((pattern) => pattern.test(whole)) ||
      (!isOtherKind(name) &&
        folderPatterns.some((pattern) => pattern.test(whole)))
    );
  };
}

/**
 * True when the path names a file that is certainly Apache configuration.
 * On Windows `\` counts as `/`. Give the whole path when you have it: some
 * patterns look at the folders.
 */
export const isApacheConfigPath: (path: string) => boolean =
  createMatcher(APACHE_FILES);
