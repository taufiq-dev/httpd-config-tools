/**
 * Which URL leads to a `<Directory>`, read from the `Alias`, `ScriptAlias`
 * and `DocumentRoot` lines of the file. The server removes the path of the
 * directory before it tests a RewriteRule pattern there, and the URL of the
 * directory goes away with it:
 *
 *     Alias /app /srv/www/app
 *     <Directory /srv/www/app>
 *         RewriteRule ^app/old$ ...    # /app/old is tested as "old"
 *
 * The server takes the first alias that fits a URL, those of the virtual
 * host before those of the main server, and `DocumentRoot` when none fits.
 */
import {
  normalizeDirectoryPath,
  pathRelation,
  type ConfigModel,
  type NodeContext,
} from "../analysis/index.ts";
import type { Directive, Section } from "../ast.ts";

// ---------------------------------------------------------------------------
// The literal start of a pattern

/** The path a pattern that starts with `^/` begins with, as far as it is plain text. */
export interface LiteralPath {
  /** The whole path segments. */
  segments: string[];
  /** For each segment the place in the pattern right after it. */
  ends: number[];
  /** The start of a segment that goes on with something that is no plain text; "" when there is none. */
  tail: string;
  /** What follows the plain text. */
  rest: string;
  /** True when the last segment may go on: `^/app(.*)$` also fits `/apple`. */
  open: boolean;
  /** True when the pattern is compared without case (`NC`). */
  foldCase: boolean;
}

const QUANTIFIER = /^(?:[?*+]|\{\d*,?\d*\})/;
const ONE_OR_MORE = /^(?:\+|\{[1-9]\d*(?:,\d*)?\})[?+]?/;
/** What may follow the text of a path segment that ends there: the end, a slash, or anything at all. */
const SEGMENT_MAY_END = /^(?:$|\$|\(*(?:\?:)?(?:\\?\/|\$|\.[*+]|\|)|\\b|\[\/)/;
const ANYTHING = /^(?:\(*(?:\?:)?(?:\.[*+]|\|)|\\b)/;
/** What follows a dot that was meant as a dot: `^/v1.0/` and `^/app.html$`, not `^/v1.*`. */
const NAME_GOES_ON = /^[\w-]/;

/**
 * Reads the literal path at the start of a pattern that starts with `^/`.
 * With `looseDots` a dot inside a name counts as that character although it
 * is not escaped: people write `^/v1.0/old$` for `/v1.0/old`.
 */
export function literalPath(
  pattern: string,
  foldCase: boolean,
  looseDots: boolean,
): LiteralPath {
  const segments: string[] = [];
  const ends: number[] = [];
  let segment = "";
  let at = 1;
  while (at < pattern.length) {
    let ch = pattern[at]!;
    let next = at + 1;
    if (ch === "\\") {
      ch = pattern[at + 1] ?? "";
      // "\d", "\b" and the like stand for something else than a character.
      if (ch === "" || /[A-Za-z0-9]/.test(ch)) break;
      next++;
    } else if (ch === ".") {
      if (!looseDots || !NAME_GOES_ON.test(pattern.slice(next))) break;
    } else if ("^$[](){}|*+?".includes(ch)) {
      break;
    }
    const after = pattern.slice(next, next + 16);
    if (QUANTIFIER.test(after)) {
      const count = ch === "/" ? ONE_OR_MORE.exec(after) : null;
      if (!count) break;
      next += count[0].length;
    }
    if (ch !== "/") {
      segment += ch;
    } else if (segment !== "") {
      segments.push(segment);
      ends.push(at);
      segment = "";
    }
    at = next;
  }
  const rest = pattern.slice(at);
  let open = false;
  if (segment !== "" && SEGMENT_MAY_END.test(rest)) {
    segments.push(segment);
    ends.push(at);
    segment = "";
    open = ANYTHING.test(rest);
  }
  return { segments, ends, tail: segment, rest, open, foldCase };
}

// ---------------------------------------------------------------------------
// The lines that lead a URL to a folder

interface Mapping {
  /** The segments of the URL path; none for `/`. */
  url: string[];
  /** The folder, without a slash at the end. */
  target: string;
  line: Directive;
  /** The place in the order the server tries them. */
  order: number;
}

/** A line that may take over some URLs in a way that is not known here. */
interface Doubt {
  /** The plain text its URLs start with; null when that is not known. */
  start: string | null;
  /** The folder its files are in; null when that is not known. */
  target: string | null;
  order: number;
}

/** The lines of one virtual host, or of the main server. */
interface HostMap {
  exact: Map<string, Mapping>;
  folded: Map<string, Mapping>;
  byTarget: Map<string, Mapping[]>;
  doubts: Doubt[];
  /** Undefined when there is no such line, null when it cannot be read. */
  root: Mapping | null | undefined;
}

const PATTERN_ALIASES = ["AliasMatch", "ScriptAliasMatch"];
const DYNAMIC_ROOTS = [
  "VirtualDocumentRoot",
  "VirtualDocumentRootIP",
  "VirtualScriptAlias",
  "VirtualScriptAliasIP",
];
const MAPPING_LINES = [
  "Alias",
  "ScriptAlias",
  ...PATTERN_ALIASES,
  ...DYNAMIC_ROOTS,
  "DocumentRoot",
];

/** Deeper paths and longer lists than these are not followed. Nobody writes them by hand. */
const DEEPEST = 64;
const MOST = 100;

const isAbsolute = (path: string): boolean => /^(?:\/|[A-Za-z]:\/)/.test(path);
const segmentsOf = (path: string): string[] =>
  path.split("/").filter((segment) => segment !== "");
const urlOf = (segments: readonly string[]): string => "/" + segments.join("/");
export const cleanPath = (path: string): string =>
  normalizeDirectoryPath(path.replace(/\/{2,}/g, "/"));

/**
 * True when the server reads the line wherever it reads the rule. A test
 * for mod_alias counts as passed: without the module there is no alias to
 * speak of, and the advice for the rule is then the same as with it.
 */
function isRead(model: ConfigModel, line: Directive, rule: NodeContext) {
  const where = model.context(line);
  return (
    where.live === "yes" ||
    where.conditionals.every(
      (test) =>
        test.state === "yes" ||
        rule.conditionals.includes(test) ||
        (test.which === "IfModule" &&
          !test.negated &&
          /^(?:alias_module|mod_alias\.c)$/.test(test.test ?? "")),
    )
  );
}

function readHost(
  model: ConfigModel,
  host: Section | null,
  rule: NodeContext,
): HostMap {
  const map: HostMap = {
    exact: new Map(),
    folded: new Map(),
    byTarget: new Map(),
    doubts: [],
    root: undefined,
  };
  let order = 0;
  for (const line of model.scope.directivesInHost(host, ...MAPPING_LINES)) {
    order++;
    const name = line.name.toLowerCase();
    const where = model.context(line);
    const value = (index: number): string | null =>
      model.finalValue(line.args[index], line);
    const folder = (path: string | null): string | null =>
      path !== null && isAbsolute(path) ? cleanPath(path) : null;
    if (DYNAMIC_ROOTS.some((entry) => entry.toLowerCase() === name)) {
      map.doubts.push({ start: null, target: null, order });
      continue;
    }
    if (name === "documentroot") {
      const target = folder(value(0));
      map.root =
        target !== null && isRead(model, line, rule)
          ? { url: [], target, line, order: Infinity }
          : null;
      continue;
    }
    if (where.directories.length > 0) {
      // Inside <Location> the line has one argument, and is tried first.
      const section = where.directories.at(-1)!;
      map.doubts.push({
        start: section.which === "Location" ? section.path : null,
        target: folder(value(0)),
        order: -1,
      });
      continue;
    }
    const url = value(0);
    const file = value(1);
    if (PATTERN_ALIASES.some((entry) => entry.toLowerCase() === name)) {
      let start: string | null = null;
      if (url?.startsWith("^/") && !url.includes("|")) {
        const literal = literalPath(url, false, false);
        start = urlOf([...literal.segments, literal.tail]);
      }
      const fixed = file?.split("$")[0] ?? null;
      map.doubts.push({
        start,
        target: folder(fixed && fixed.slice(0, fixed.lastIndexOf("/") + 1)),
        order,
      });
      continue;
    }
    if (url !== null && !url.startsWith("/")) continue;
    const target = folder(file);
    if (
      url === null ||
      target === null ||
      // "/app/" to "/srv/www/app" leads /app/x to /srv/www/appx.
      (url.endsWith("/") && !file!.endsWith("/")) ||
      !isRead(model, line, rule)
    ) {
      map.doubts.push({ start: url, target, order });
      continue;
    }
    const segments = segmentsOf(url);
    if (segments.length > DEEPEST) continue;
    const mapping: Mapping = { url: segments, target, line, order };
    const key = urlOf(segments);
    if (!map.exact.has(key)) map.exact.set(key, mapping);
    const lower = key.toLowerCase();
    if (!map.folded.has(lower)) map.folded.set(lower, mapping);
    const same = map.byTarget.get(target);
    if (same) same.push(mapping);
    else map.byTarget.set(target, [mapping]);
  }
  return map;
}

/** One server that may answer: a virtual host with the main server behind it, or the main server alone. */
type Server = readonly HostMap[];

const rootOf = (server: Server): Mapping | null =>
  server.find((map) => map.root !== undefined)?.root ?? null;

/** The line that leads a URL to a folder; null when there is none, "unsure" when another line may take it. */
function mappingOf(
  server: Server,
  url: readonly string[],
  foldCase: boolean,
): Mapping | "unsure" | null {
  if (url.length > DEEPEST) return "unsure";
  let text = urlOf(url);
  if (foldCase) text = text.toLowerCase();
  for (const map of server) {
    let first: Mapping | null = null;
    let key = text;
    for (;;) {
      const found = (foldCase ? map.folded : map.exact).get(key);
      if (found && (!first || found.order < first.order)) first = found;
      if (key === "/") break;
      key = key.slice(0, key.lastIndexOf("/")) || "/";
    }
    const last = first?.order ?? Infinity;
    if (map.doubts.length > MOST) return "unsure";
    if (map.doubts.some((doubt) => doubt.order < last && fits(doubt, text))) {
      return "unsure";
    }
    if (first) return first;
  }
  return rootOf(server);
}

/** True when the line in doubt may take the URL, or a URL below it. */
function fits(doubt: Doubt, url: string): boolean {
  if (doubt.start === null) return true;
  const start = normalizeDirectoryPath(doubt.start).toLowerCase();
  const lower = url.toLowerCase();
  return start.startsWith(lower) || lower.startsWith(start);
}

// ---------------------------------------------------------------------------
// What the start of a pattern is, seen from the directory

export type PatternStart =
  /** Nothing in the file speaks against a pattern that is only short of its slash. */
  | { kind: "plain" }
  /** The start may be the URL of the directory, or the file does not settle it. */
  | { kind: "unsure" }
  /** The start is the URL or the path of the directory, or the first part of that URL. */
  | {
      kind: "removed";
      part: string;
      /** The whole URL when `part` is only its start. */
      url: string | null;
      /** The line that leads the URL here; null when `part` is the path of the directory. */
      line: Directive | null;
    }
  /** The URL leads to a folder below the directory, whose path is tested in place of the URL. */
  | {
      kind: "inside";
      url: string;
      folder: string;
      line: Directive;
      /** What the pattern has after the URL starts here. */
      from: number;
      /** The folders below the directory that the server walks through for this URL. */
      way: string[];
    };

const UNSURE: PatternStart = { kind: "unsure" };
const PLAIN: PatternStart = { kind: "plain" };

const same = (a: string, b: string, foldCase: boolean): boolean =>
  a === b || (foldCase && a.toLowerCase() === b.toLowerCase());
const startsWith = (
  long: readonly string[],
  short: readonly string[],
  foldCase: boolean,
): boolean =>
  short.length <= long.length &&
  short.every((segment, index) => same(segment, long[index]!, foldCase));

/** A directory or one above it, with the segments of the path from there on. */
interface Above {
  folder: string;
  below: string[];
}

/** The directory and those above it, the longest path first. */
function foldersAbove(path: string): Above[] {
  const parts = segmentsOf(path);
  const top = path.startsWith("/") ? "/" : "";
  const found: Above[] = [];
  const shortest = Math.max(0, parts.length - DEEPEST);
  for (let count = parts.length; count >= shortest; count--) {
    found.push({
      folder: top + parts.slice(0, count).join("/"),
      below: parts.slice(count),
    });
  }
  return found;
}

/** A URL that leads to the directory itself, with the line that makes it so. */
interface DirectoryUrl {
  url: string[];
  line: Directive;
}

function urlsOf(server: Server, folders: readonly Above[]): DirectoryUrl[] {
  const found: DirectoryUrl[] = [];
  const root = rootOf(server);
  const add = (mapping: Mapping, below: readonly string[]): void => {
    const url = [...mapping.url, ...below];
    // Another line may take the URL first.
    if (mappingOf(server, url, false) === mapping) {
      found.push({ url, line: mapping.line });
    }
  };
  for (const { folder, below } of folders) {
    for (const map of server) {
      const mappings = map.byTarget.get(folder);
      if (!mappings) continue;
      for (const mapping of mappings.slice(0, MOST)) add(mapping, below);
    }
    if (root?.target === folder) add(root, below);
  }
  return found;
}

/** The names in a group that is a whole segment: "blog" and "news" in `(blog|news)/old`. */
const NAMES = /^\((?:\?:)?([\w-]+(?:\|[\w-]+)*)\)(?=\/|\$|$)/;

/** True when a pattern without a whole literal segment may match the URL, or one below it. */
function mayStartWith(literal: LiteralPath, url: readonly string[]): boolean {
  const { segments, tail, rest, foldCase } = literal;
  if (segments.length > 0 || rest === "$") return false;
  const first = url[0]!;
  if (tail !== "") return same(first.slice(0, tail.length), tail, foldCase);
  const names = NAMES.exec(rest)?.[1]!.split("|");
  return !names || names.some((name) => same(name, first, foldCase));
}

/** The folders from the directory down to the target of a line, and on along the rest of the literal path. */
function wayDown(
  path: string,
  folder: readonly string[],
  rest: readonly string[],
): string[] {
  const way: string[] = [];
  let at = path === "/" ? "" : path;
  for (const segment of [...folder, ...rest.slice(0, DEEPEST)]) {
    at += "/" + segment;
    way.push(at);
  }
  return way;
}

/**
 * What one server makes of the start of the pattern. "outside" when its
 * lines lead the URL to another folder, null when it knows nothing about
 * the URL or the directory.
 */
function judge(
  server: Server,
  urls: DirectoryUrl[],
  path: string,
  literal: LiteralPath,
): PatternStart | "outside" | null {
  const { segments, tail, foldCase } = literal;
  const atRoot = urls.some(({ url }) => url.length === 0);
  const mapping = mappingOf(server, segments, foldCase);
  if (mapping && mapping !== "unsure") {
    const relation = pathRelation(mapping.target, path);
    if (relation === "same" || relation === "ancestor") {
      const url = [
        ...mapping.url,
        ...segmentsOf(path.slice(mapping.target.length)),
      ];
      if (url.length === 0) {
        // The directory may have a second URL, which the pattern may mean.
        const second = urls.some(
          (other) => other.url.length > 0 && mayStartWith(literal, other.url),
        );
        return second ? UNSURE : PLAIN;
      }
      if (startsWith(segments, url, foldCase)) {
        // "^/app(.*)$" also fits /apple, which may be a file in here.
        if (literal.open && atRoot && url.length === segments.length) {
          return UNSURE;
        }
        return {
          kind: "removed",
          part: urlOf(url),
          url: null,
          line: mapping.line,
        };
      }
    } else if (relation === "descendant") {
      const folder = segmentsOf(mapping.target.slice(path.length));
      const { url } = mapping;
      if (url.length === 0) {
        if (segments[0] !== undefined && segments[0] === folder[0]) {
          return PLAIN;
        }
        const unclear = segments.length === 0 || tail !== "" || urls.length > 0;
        if (
          (tail !== "" && folder[0]!.startsWith(tail)) ||
          (unclear && server.some((map) => map.exact.size > 0))
        ) {
          return UNSURE;
        }
      } else if (folder[0] === url[0]) {
        return folder.join("/") === url.join("/") ? PLAIN : UNSURE;
      } else if (literal.open && atRoot && url.length === segments.length) {
        return UNSURE;
      }
      return {
        kind: "inside",
        url: urlOf(url),
        folder: folder.join("/"),
        line: mapping.line,
        from: url.length === 0 ? 1 : literal.ends[url.length - 1]!,
        way: wayDown(path, folder, segments.slice(url.length)),
      };
    }
  }
  for (const { url, line } of urls) {
    if (url.length <= segments.length) continue;
    if (!startsWith(url, segments, foldCase)) continue;
    const next = url[segments.length]!;
    if (tail !== "") {
      if (same(next.slice(0, tail.length), tail, foldCase)) return UNSURE;
    } else if (segments.length === 0) {
      if (mayStartWith(literal, url)) return UNSURE;
    } else if (atRoot || mapping === "unsure") {
      return UNSURE;
    } else {
      const part = urlOf(url.slice(0, segments.length));
      return { kind: "removed", part, url: urlOf(url), line };
    }
  }
  if (mapping === "unsure" && segments.length > 0) {
    // A line that cannot be read may lead these URLs here.
    const text = urlOf(segments);
    const here = (doubt: Doubt): boolean =>
      doubt.target !== null &&
      fits(doubt, text) &&
      pathRelation(doubt.target, path) !== "unrelated";
    const many = server.some((map) => map.doubts.length > MOST);
    if (many || server.some((map) => map.doubts.some(here))) return UNSURE;
    const known = urls.some(
      ({ url }) => url.length > 0 && startsWith(segments, url, foldCase),
    );
    if (known) return UNSURE;
  }
  // The directory has a URL of its own, or the pattern's URL has another
  // folder. The pattern without its slash would not match that URL.
  return mapping !== null || urls.length > 0 ? "outside" : null;
}

/** True when the path of the directory ends with the first segments of the pattern. */
function repeatsEndOf(path: string, literal: LiteralPath): boolean {
  const parts = segmentsOf(path);
  const { segments, foldCase } = literal;
  const most = Math.min(parts.length, segments.length, DEEPEST);
  for (let count = 1; count <= most; count++) {
    if (startsWith(segments, parts.slice(-count), foldCase)) return true;
  }
  return false;
}

/** What several servers say, as one answer. */
function combine(answers: readonly PatternStart[]): PatternStart | null {
  const [first] = answers;
  if (!first) return null;
  const key = (answer: PatternStart): string => {
    if (answer.kind === "removed") {
      return `removed ${answer.part} ${answer.url ?? ""}`;
    }
    if (answer.kind === "inside")
      return `inside ${answer.url} ${answer.folder}`;
    return answer.kind;
  };
  return answers.every((answer) => key(answer) === key(first)) ? first : UNSURE;
}

interface Directories {
  hosts: Map<Section | null, HostMap>;
  urls: Map<string, { server: Server; urls: DirectoryUrl[] }[]>;
}
const known = new WeakMap<ConfigModel, Directories>();

/** The servers that may use the section around the rule, and the URLs that lead each one to its directory. */
function serversFor(
  model: ConfigModel,
  where: NodeContext,
  path: string,
): { server: Server; urls: DirectoryUrl[] }[] | null {
  // What a line in a conditional counts for depends on where the rule is.
  const cache =
    where.live === "yes"
      ? (known.get(model) ?? { hosts: new Map(), urls: new Map() })
      : { hosts: new Map(), urls: new Map() };
  if (where.live === "yes") known.set(model, cache);
  const key = `${where.virtualHost?.range.start.offset ?? "main"} ${path}`;
  const done = cache.urls.get(key);
  if (done) return done;
  const mapOf = (host: Section | null): HostMap => {
    let map = cache.hosts.get(host);
    if (!map) {
      map = readHost(model, host, where);
      cache.hosts.set(host, map);
    }
    return map;
  };
  const hosts = new Set<Section | null>();
  if (where.virtualHost) {
    hosts.add(where.virtualHost);
  } else {
    // A host without a line of its own answers as the main server does.
    hosts.add(null);
    for (const line of model.directives(...MAPPING_LINES)) {
      hosts.add(model.context(line).virtualHost);
      if (hosts.size > MOST) return null;
    }
  }
  const folders = foldersAbove(path);
  const servers = [...hosts].map((host) => {
    const server = host ? [mapOf(host), mapOf(null)] : [mapOf(null)];
    return { server, urls: urlsOf(server, folders) };
  });
  cache.urls.set(key, servers);
  return servers;
}

/**
 * What the literal start of a pattern is for the plain `<Directory>` around
 * a rule. "removed" and "inside" are only given when the lines of the file
 * show it for every server that may use the section.
 */
export function patternStart(
  model: ConfigModel,
  where: NodeContext,
  literal: LiteralPath,
): PatternStart {
  const written = where.directories.at(-1)?.path;
  if (where.directories.length !== 1 || !written) return PLAIN;
  const path = cleanPath(written);
  const parts = segmentsOf(path);
  const { segments } = literal;
  if (parts.length > 0 && startsWith(segments, parts, false)) {
    return { kind: "removed", part: path, url: null, line: null };
  }
  const servers = serversFor(model, where, path);
  if (!servers) return UNSURE;
  const answers: PatternStart[] = [];
  let outside = false;
  for (const { server, urls } of servers) {
    const answer = judge(server, urls, path, literal);
    if (answer === "outside") outside = true;
    else if (answer) answers.push(answer);
  }
  const answer = combine(answers);
  if (answer) return answer;
  if (outside) return UNSURE;
  const mayBeIts =
    repeatsEndOf(path, literal) ||
    (segments.length > 0 && startsWith(parts, segments, false));
  return mayBeIts ? UNSURE : PLAIN;
}
