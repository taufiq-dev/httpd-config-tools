/**
 * Where a directive may stand. The server tests every directive against
 * the place it is read in, first by a set of flags from its command table
 * and then by checks in the directive's own code. Both are in the catalog.
 *
 * `mayStandAt` answers the question for one directive and one place. The
 * rule below and the editor's completion both go by it.
 */
import {
  sectionShape,
  type DirectoryLikeSection,
  type NodeContext,
  type Tri,
} from "../../analysis/index.ts";
import { walk, type Directive, type Section } from "../../ast.ts";
import type { AllowedPlaces, CatalogDirective } from "../../catalog.ts";
import type { Severity } from "../../diagnostic.ts";
import { isVersion, serverAtLeast, type Rule } from "../types.ts";
import {
  andRefuses,
  argsAreFixed,
  downTheSections,
  entriesFor,
  MANUAL,
  nameIsFixed,
  refuses,
  shown,
  unlessSkipped,
} from "./shared.ts";

/**
 * Which directives the server lets through at a place:
 *
 * - "server": the top level of the server config and `<VirtualHost>`
 * - "directory": `<Directory>`, `<Location>`, `<Files>`, `<If>` and their variants
 * - "proxy": `<Proxy>`, which also takes the proxy-only directives
 * - "require": `<RequireAll>` and its kind, which take authorization directives only
 * - "alias": `<AuthnProviderAlias>` and `<AuthzProviderAlias>`
 * - "htaccess": a `.htaccess` file, where `AllowOverride` decides
 * - "unknown": not decidable from this file
 */
type Mask =
  | "server"
  | "directory"
  | "proxy"
  | "require"
  | "alias"
  | "htaccess"
  | "unknown";

interface Place {
  mask: Mask;
  /** True when the file may be included inside `<Proxy>`, which nothing here shows. */
  maybeProxy: boolean;
}

const UNKNOWN_PLACE: Place = { mask: "unknown", maybeProxy: false };
const SERVER_PLACE: Place = { mask: "server", maybeProxy: false };
const DIRECTORY_PLACE: Place = { mask: "directory", maybeProxy: false };

/**
 * The place inside a section, given the place the section itself stands
 * in. Only the section's name counts, so the answer is the same for every
 * model of a file.
 */
function insideSection(outer: Place, section: Section): Place {
  const shape = sectionShape(section.name);
  switch (shape?.kind) {
    case "conditional":
    case "limit":
      return outer;
    case "virtual-host":
      return SERVER_PLACE;
    case "require":
      return { mask: "require", maybeProxy: false };
    case "provider-alias":
      return { mask: "alias", maybeProxy: false };
    case "directory-like":
      break;
    default:
      // A <Macro>, a body that is no configuration, or a section this
      // layer knows nothing about.
      return UNKNOWN_PLACE;
  }
  switch (shape.which) {
    case "Directory":
    case "DirectoryMatch":
    case "Location":
    case "LocationMatch":
      return DIRECTORY_PLACE;
    case "Proxy":
    case "ProxyMatch":
      return { mask: "proxy", maybeProxy: false };
    default:
      break;
  }
  // <Files> and <If> widen the server-level set to the directory one, and
  // leave what a section with a path, or a .htaccess file, has set.
  switch (outer.mask) {
    case "server":
    case "alias":
      return DIRECTORY_PLACE;
    case "unknown":
      return { mask: "directory", maybeProxy: true };
    case "require":
      return UNKNOWN_PLACE;
    default:
      return outer;
  }
}

type FileKind = NodeContext["fileKind"];

const topPlace = (fileKind: FileKind, topKnown: boolean): Place =>
  fileKind === "htaccess"
    ? { mask: "htaccess", maybeProxy: false }
    : { mask: topKnown ? "server" : "unknown", maybeProxy: !topKnown };

/**
 * The place inside a section; null stands for the top level of the file.
 * One table per kind of file and per answer to "is the top known":
 * `topKnown` says that the top level of the file is the top level of the
 * server config, and any other file may be included inside a section.
 */
const placesInside: Record<
  FileKind,
  readonly ((section: Section | null) => Place)[]
> = {
  server: [false, true].map((topKnown) =>
    downTheSections(topPlace("server", topKnown), insideSection),
  ),
  htaccess: [false, true].map((topKnown) =>
    downTheSections(topPlace("htaccess", topKnown), insideSection),
  ),
};

const placeInside = (
  section: Section | null,
  fileKind: FileKind,
  topKnown: boolean,
): Place => placesInside[fileKind][topKnown ? 1 : 0]!(section);

/**
 * The innermost section around the place a context describes, or null at
 * the top level of the file. It is the nearest section that is no
 * conditional one, or the innermost conditional one, whichever stands
 * inside the other.
 */
function innermostSection(context: NodeContext): Section | null {
  const container = context.container?.section ?? null;
  const conditional = context.conditionals[0]?.section ?? null;
  if (!container || !conditional) return container ?? conditional;
  for (let up = conditional.parent; up; up = up.parent) {
    if (up === container) return conditional;
  }
  return container;
}

const takesAuthConfig = (allowed: AllowedPlaces): boolean =>
  allowed.allowOverride.includes("AuthConfig") ||
  allowed.allowOverride.includes("All");

/** Whether the command table lets the directive through; null when that cannot be told. */
function passes(allowed: AllowedPlaces, place: Place): boolean | null {
  switch (place.mask) {
    case "server":
      return allowed.serverLevel;
    case "directory":
      if (allowed.directoryLevel) return true;
      return place.maybeProxy && allowed.proxyOnly ? null : false;
    case "proxy":
      return allowed.directoryLevel || allowed.proxyOnly;
    case "require":
      return takesAuthConfig(allowed);
    case "alias":
      // The server lets in what AllowOverride AuthConfig covers and what
      // its table names for directory sections, and nothing else.
      return takesAuthConfig(allowed) || allowed.accessConf;
    case "htaccess":
      return allowed.htaccess;
    default:
      return null;
  }
}

/**
 * Directives the server takes in every section with a path but reads for
 * plain `<Directory>` sections only, in lower case. In `<Location>`,
 * `<Files>` or `<If>` it logs "Useless use of AllowOverride" (AH00114,
 * AH00115) and goes on. Checked against httpd 2.4.67.
 */
const DIRECTORY_ONLY = new Set(["allowoverride", "allowoverridelist"]);

/** The one directive the server accepts in a virtual host only. The check is in its own code. */
const isHostOnly = (entry: CatalogDirective): boolean =>
  entry.name.toLowerCase() === "serveralias";

/**
 * The place outside of every section with a path where a directive belongs.
 * Many are refused in `<VirtualHost>`, or listed in the manual for the
 * server config only, and must not be sent there.
 */
function serverPlaceOf(entry: CatalogDirective): string {
  if (isHostOnly(entry)) return "directly in a <VirtualHost>";
  const wholeServerOnly =
    entry.forbidden.includes("NOT_IN_VIRTUALHOST") ||
    (!entry.undocumented &&
      entry.contexts.includes("server config") &&
      !entry.contexts.includes("virtual host"));
  return wholeServerOnly
    ? "at the top level of the server config"
    : "at the top level of the server config or directly in a <VirtualHost>";
}

/** Where the directive belongs, for the end of the message. */
function belongs(entry: CatalogDirective): string {
  const allowed = entry.allowed;
  if (!allowed) return "";
  if (DIRECTORY_ONLY.has(entry.name.toLowerCase())) {
    return " It belongs inside <Directory>.";
  }
  const where: string[] = [];
  if (allowed.serverLevel) where.push(serverPlaceOf(entry));
  if (allowed.directoryLevel) {
    where.push("inside <Directory>, <Location>, <Files> or <If>");
  } else if (allowed.proxyOnly) {
    where.push("inside <Proxy>");
  }
  if (where.length === 0) return "";
  return ` It belongs ${where.join(", or ")}.`;
}

interface Finding {
  severity: Severity;
  message: string;
  /** True when the place is a `.htaccess` file and `AllowOverrideList` can let the directive in. */
  needsOverrideList?: boolean;
}

const tagOf = (section: Section): string => `<${section.name}>`;

/** The nearest sections of some kinds around a place, by the groups the server's own tests name. */
interface Nearest {
  /** The innermost section with a path, whatever its group. */
  any: Section | null;
  /** `<Directory>` or `<DirectoryMatch>`. */
  directory: Section | null;
  /** `<Location>` or `<LocationMatch>`. */
  location: Section | null;
  /** `<Files>`, `<FilesMatch>`, `<If>`, `<ElseIf>` or `<Else>`. */
  files: Section | null;
  /** `<Proxy>` or `<ProxyMatch>`. */
  proxy: Section | null;
  /** `<RequireAll>` or one of its kind. */
  require: Section | null;
}

const NOTHING_NEAR: Nearest = {
  any: null,
  directory: null,
  location: null,
  files: null,
  proxy: null,
  require: null,
};

const GROUP_OF: Readonly<
  Record<
    DirectoryLikeSection["which"],
    "directory" | "location" | "files" | "proxy"
  >
> = {
  Directory: "directory",
  DirectoryMatch: "directory",
  Location: "location",
  LocationMatch: "location",
  Files: "files",
  FilesMatch: "files",
  If: "files",
  ElseIf: "files",
  Else: "files",
  Proxy: "proxy",
  ProxyMatch: "proxy",
};

/**
 * The nearest sections at the place inside a section (null: the top level
 * of the file), so that no test below needs the list of every section
 * around a place.
 */
const nearestInside = downTheSections(NOTHING_NEAR, (outer, section) => {
  const shape = sectionShape(section.name);
  if (shape?.kind === "directory-like") {
    return { ...outer, any: section, [GROUP_OF[shape.which]]: section };
  }
  if (shape?.kind === "require") return { ...outer, require: section };
  return outer;
});

/** A place, with everything the tests below ask about it. */
interface Spot {
  where: NodeContext;
  place: Place;
  near: Nearest;
}

function spotOf(
  where: NodeContext,
  topKnown: boolean,
  parent?: Section | null,
): Spot {
  const section = parent === undefined ? innermostSection(where) : parent;
  return {
    where,
    place: placeInside(section, where.fileKind, topKnown),
    near: nearestInside(section),
  };
}

/** The check in the directive's own code that fails here, as the section it names. */
function forbiddenBy(entry: CatalogDirective, spot: Spot): string | null {
  const { where, near } = spot;
  const no = (flag: string): boolean => entry.forbidden.includes(flag);
  if (entry.forbidden.length === 0) return null;
  if (no("NOT_IN_VIRTUALHOST") && where.virtualHost) {
    return tagOf(where.virtualHost);
  }
  const anyDirectoryFlag =
    no("NOT_IN_LIMIT") ||
    no("NOT_IN_DIRECTORY") ||
    no("NOT_IN_LOCATION") ||
    no("NOT_IN_FILES") ||
    no("NOT_IN_PROXY");
  if (anyDirectoryFlag) {
    const limiting = where.limit?.section ?? near.require;
    if (limiting) return tagOf(limiting);
  }
  if (no("NOT_IN_HTACCESS") && where.fileKind === "htaccess") {
    return "a .htaccess file";
  }
  const found =
    (no("NOT_IN_DIRECTORY") && near.directory) ||
    (no("NOT_IN_LOCATION") && near.location) ||
    (no("NOT_IN_FILES") && near.files) ||
    (no("NOT_IN_PROXY") && near.proxy);
  if (found) return tagOf(found);
  // With all three flags the server refuses every place that has a path,
  // which adds <Proxy> and .htaccess files to the sections above.
  const allThree =
    no("NOT_IN_DIRECTORY") && no("NOT_IN_LOCATION") && no("NOT_IN_FILES");
  if (!allThree) return null;
  if (near.proxy) return tagOf(near.proxy);
  return where.fileKind === "htaccess" ? "a .htaccess file" : null;
}

/** What to do about a directive that its own code refuses inside `forbidden`. */
function moveOutOf(forbidden: string, where: NodeContext): string {
  if (forbidden === "a .htaccess file") return "Set it in the server config.";
  if (where.virtualHost && forbidden === tagOf(where.virtualHost)) {
    return "Move it to the top level of the server config.";
  }
  return `Move it out of ${forbidden}.`;
}

const error = (message: string): Finding => ({ severity: "error", message });

/**
 * Whether the place has a path, as the server keeps one for every section
 * that is matched against a request and for a `.htaccess` file. The top
 * level of the server config and `<VirtualHost>` have none.
 */
function hasPath(spot: Spot): Tri {
  if (spot.where.fileKind === "htaccess" || spot.near.any) return "yes";
  return spot.place.mask === "unknown" ? "unknown" : "no";
}

/** The test of the path that the directive's own code makes whatever its arguments are. */
function pathRefused(
  entry: CatalogDirective,
  name: string,
  spot: Spot,
): Finding | null {
  if (entry.pathCheck === undefined) return null;
  const { where } = spot;
  const path = hasPath(spot);
  const outcome = refuses(where.fileKind, where.live);
  if (entry.pathCheck === "required" && path === "no") {
    const here = where.virtualHost
      ? `directly in <${where.virtualHost.name}>`
      : "at the top level of the server config";
    return error(
      `${name} is not allowed ${here}. ${outcome} It belongs inside <Directory> or in a .htaccess file.`,
    );
  }
  if (entry.pathCheck === "refused" && path === "yes") {
    const section = spot.near.any;
    const here = section ? `inside ${tagOf(section)}` : "in a .htaccess file";
    return error(
      `${name} is not allowed ${here}: it is set for a whole server only. ${outcome} Move it to the top level of the server config or directly into a <VirtualHost>.`,
    );
  }
  return null;
}

/** Words `ProxyPass` takes after the target that are not of the form key=value. */
const PROXY_KEYWORDS = new Set(["nocanon", "interpolate", "noquery"]);

/** The directives `pathGivenTwiceOrNever` knows, in lower case. */
const PATH_FROM_LINE_OR_SECTION = new Set([
  "alias",
  "scriptalias",
  "proxypass",
  "proxypassmatch",
  "proxypassreverse",
  "cacheenable",
  "cachedisable",
]);

/** What the model says about the innermost section with a path, when that section is `section`. */
function directoryInfo(
  where: NodeContext,
  section: Section,
): DirectoryLikeSection | null {
  const container = where.container;
  if (container?.kind === "directory-like" && container.section === section) {
    return container;
  }
  const last = where.directories.at(-1);
  return last?.section === section ? last : null;
}

/**
 * Directives that take the URL path either from their line or from the
 * `<Location>` around them, and test in their own code that it comes from
 * exactly one of the two. Checked against httpd 2.4.67.
 */
function pathGivenTwiceOrNever(
  node: Directive | Section,
  entry: CatalogDirective,
  spot: Spot,
): Finding | null {
  const lower = entry.name.toLowerCase();
  if (!PATH_FROM_LINE_OR_SECTION.has(lower)) return null;
  if (node.type !== "directive" || !argsAreFixed(node)) return null;
  const { where } = spot;
  const { args, name } = node;
  const outcome = refuses(where.fileKind, where.live);
  // The server config outside of every section that has a path.
  const noPath = hasPath(spot) === "no";
  const section = spot.near.any;
  const location = section && section === spot.near.location ? section : null;
  const needsBoth = `${name} needs two arguments here: the URL path and the target. With the target alone it only works inside <Location>. ${outcome} Give both.`;
  switch (lower) {
    case "alias":
    case "scriptalias":
      if (args.length === 1 && noPath) return error(needsBoth);
      if (args.length === 2 && section) {
        return error(
          `With two arguments, ${name} maps a URL path for the whole server and cannot be used inside ${tagOf(section)}. ${outcome} ${location ? `Inside ${tagOf(section)}, give the target alone.` : `Move it out of ${tagOf(section)}.`}`,
        );
      }
      return null;
    case "proxypass":
    case "proxypassmatch": {
      const words = args[0]?.value === "~" ? args.slice(1) : args;
      if (noPath && words.length < 2) return error(needsBoth);
      const second = words[1];
      const setting =
        second === undefined ||
        second.value.includes("=") ||
        PROXY_KEYWORDS.has(second.value.toLowerCase());
      if (!location || setting) return null;
      const first = words[0]!.value;
      return error(
        first.startsWith("/") || first.startsWith("^")
          ? `Inside ${tagOf(location)}, ${name} takes the target alone, because the section gives the URL path. ${outcome} Remove "${first}".`
          : `Inside ${tagOf(location)}, ${name} takes the target and then settings of the form key=value, because the section gives the URL path. The server does not take "${second.value}" as a setting. ${outcome} Remove it, or write it as key=value.`,
      );
    }
    case "proxypassreverse": {
      const second = args[1];
      const interpolate = second?.value.toLowerCase() === "interpolate";
      if (noPath && args.length >= 1 && (!second || interpolate)) {
        return error(needsBoth);
      }
      if (!location || !second || interpolate) return null;
      return error(
        `Inside ${tagOf(location)}, ${name} takes the target alone, because the section gives the URL path. ${outcome}${args[0]!.value.startsWith("/") ? ` Remove "${args[0]!.value}".` : " Give the target alone."}`,
      );
    }
    case "cacheenable": {
      const url = args[1];
      if (args.length === 1 && noPath) {
        return error(
          `${name} needs two arguments here: the kind of cache and the URL path to cache. With the kind alone it only works inside <Location>. ${outcome} Give both.`,
        );
      }
      if (!url || !section) return null;
      // Inside <Location>, the server compares the start of the URL with
      // the section's path, letter by letter.
      const info = directoryInfo(where, section);
      const below =
        info?.which === "Location" &&
        !info.regex &&
        info.rawPath !== null &&
        info.path === info.rawPath
          ? info.rawPath
          : null;
      if (below === null || url.value.startsWith(below)) return null;
      return error(
        `Inside ${tagOf(section)}, the URL of ${name} must start with "${below}", the path of the section. ${outcome} Leave the URL out to cache what the section covers.`,
      );
    }
    case "cachedisable": {
      const first = args[0];
      if (args.length !== 1 || !first) return null;
      const on = first.value.toLowerCase() === "on";
      if (section) {
        if (on) return null;
        return error(
          `Inside ${tagOf(section)}, ${name} takes the word "on" and nothing else, because the section gives the URL path. ${outcome} Write "${name} on".`,
        );
      }
      if (!noPath) return null;
      if (first.value.startsWith("/") || first.value.includes(":")) return null;
      return error(
        on
          ? `"${name} ${first.value}" only works inside <Location>. Here ${name} needs the URL path to keep out of the cache. ${outcome} Write that path.`
          : `${name} takes a URL path that starts with "/", or a full URL, and "${first.value}" is neither. ${outcome} Correct it.`,
      );
    }
    default:
      return null;
  }
}

/**
 * The finding for a directive of `DIRECTORY_ONLY` in a section where the
 * server takes it and then does not use it.
 */
function uselessHere(
  entry: CatalogDirective,
  name: string,
  spot: Spot,
): Finding | null {
  if (!DIRECTORY_ONLY.has(entry.name.toLowerCase())) return null;
  // The server looks at every section around the line, not only the nearest.
  const { any, location, files } = spot.near;
  const section =
    any !== null && (any === location || any === files)
      ? any
      : (location ?? files);
  if (!section) return null;
  return {
    severity: "warning",
    message: `${name} has no effect inside ${tagOf(section)}. The server reads it in plain <Directory> sections only, and logs a warning about this line at every start. Move it into a <Directory> section.`,
  };
}

/** What a place test needs to know beyond the directive and its context. */
export interface PlaceQuestion {
  /**
   * True when the top level of the file is the top level of the server
   * config. A file that is included somewhere may start inside any section,
   * so less is ruled out at its top. Default false.
   */
  topKnown?: boolean;
  /**
   * Whether the server the file is written for is that release or a later
   * one: `serverAtLeast` of `rules/types.ts`, when the user has named the
   * release. Without it the release is not known, and a place that only
   * some 2.4 releases refuse is not ruled out.
   */
  serverAtLeast?: (version: string) => boolean;
}

/**
 * The first finding of the server's own tests, a certain "none", or null
 * when the file does not show the place. `parent` is the section right
 * around the place when the caller has it at hand (null: the top level).
 */
function judge(
  node: Directive | Section | null,
  name: string,
  entry: CatalogDirective,
  where: NodeContext,
  question: PlaceQuestion,
  parent?: Section | null,
): Finding | "fine" | null {
  const allowed = entry.allowed;
  if (!allowed || entry.removed) return null;
  const spot = spotOf(where, question.topKnown === true, parent);
  const { place } = spot;
  const inHtaccess = where.fileKind === "htaccess";
  // What runs while the file is read is not tested for its place in the
  // server config. In a .htaccess file it is, like everything else.
  const older = entry.execOnReadBefore;
  const readTime =
    allowed.execOnRead ||
    (older !== undefined && question.serverAtLeast?.(older) !== true);
  if (readTime && !inHtaccess) return "fine";
  const pass = passes(allowed, place);
  if (pass === null) return null;
  if (!pass) {
    if (place.mask === "htaccess") {
      if (allowed.directoryLevel) {
        return {
          severity: "warning",
          needsOverrideList: true,
          message: `${name} works in a .htaccess file only when AllowOverrideList names it. Without that, every request for this folder fails with an error 500. It is made for <Directory> sections of the server config. Move it there, or name it in AllowOverrideList.`,
        };
      }
      return error(
        `${name} is not allowed in a .htaccess file. ${refuses(where.fileKind, where.live)} Set it in the server config.`,
      );
    }
    const container = where.container;
    if (place.mask === "require" && container) {
      const tag = tagOf(container.section);
      return error(
        `${name} is not allowed inside ${tag}, which takes authorization directives such as Require only. ${refuses(where.fileKind, where.live)} Move it out of ${tag}.`,
      );
    }
    if (place.mask === "alias" && container) {
      const tag = tagOf(container.section);
      return error(
        `${name} is not allowed inside ${tag}, which takes the settings of an authentication or authorization provider only. ${refuses(where.fileKind, where.live)} Move it out of ${tag}.`,
      );
    }
    const here = container
      ? `inside ${tagOf(container.section)}`
      : "at the top level of the server config";
    // Older servers ran the directive while they read the file and did
    // not look at where it stands.
    const before = older ? ` Releases before ${older} accept it there.` : "";
    return error(
      `${name} is not allowed ${here}. ${refuses(where.fileKind, where.live)}${belongs(entry)}${before}`,
    );
  }
  const forbidden = forbiddenBy(entry, spot);
  if (forbidden) {
    return error(
      `${name} cannot be used inside ${forbidden}. ${refuses(where.fileKind, where.live)} ${moveOutOf(forbidden, where)}`,
    );
  }
  const refused = pathRefused(entry, name, spot);
  if (refused) return refused;
  const path = node ? pathGivenTwiceOrNever(node, entry, spot) : null;
  if (path) return path;
  const outsideHost =
    where.virtualHost === null && place.mask === "server" && isHostOnly(entry);
  if (outsideHost) {
    return error(
      `${name} only works inside <VirtualHost>. Outside of one the server ${andRefuses(where.fileKind, where.live)}. Move it into the <VirtualHost> it is for.`,
    );
  }
  const useless = uselessHere(entry, name, spot);
  if (useless) return useless;
  const manualOnly =
    where.virtualHost !== null &&
    !entry.undocumented &&
    !allowed.execOnRead &&
    entry.contexts.includes("server config") &&
    !entry.contexts.includes("virtual host") &&
    !entry.forbidden.includes("NOT_IN_VIRTUALHOST");
  if (manualOnly) {
    return {
      severity: "information",
      message: `The manual lists ${name} for the server config only, not for <${where.virtualHost!.name}>. Check that it has the effect you want here, or move it out.`,
    };
  }
  // A place whose path is not known may still fail the directive's own test.
  if (entry.pathCheck !== undefined && hasPath(spot) === "unknown") {
    return null;
  }
  return "fine";
}

/** The answer of `placeAnswer`. */
export interface PlaceAnswer {
  /** Whether the server takes the directive or section at the place: what `mayStandAt` returns. */
  stands: Tri;
  /**
   * True when the place is a `.htaccess` file and the server takes the
   * directive there only if `AllowOverrideList` of the server config names
   * it. `AllowOverride` alone, even `All`, does not let it in, and without
   * the list every request for the folder fails with an error 500.
   * `stands` is "yes" then, because the file alone does not show the list.
   * A list for completion can leave such a name out or mark it.
   */
  needsOverrideList: boolean;
}

const plain = (stands: Tri): PlaceAnswer => ({
  stands,
  needsOverrideList: false,
});

/**
 * Whether the server takes a directive or section at a place, and whether
 * that hangs on `AllowOverrideList`. See `mayStandAt` for `stands`, which
 * is all that most callers need.
 */
export function placeAnswer(
  entry: CatalogDirective,
  context: NodeContext,
  question: PlaceQuestion = {},
): PlaceAnswer {
  if (entry.removed || context.inRawBody) return plain("no");
  if (context.inMacro) return plain("unknown");
  if (!entry.allowed) {
    const listed =
      context.fileKind === "htaccess"
        ? ".htaccess"
        : context.perDirectory
          ? "directory"
          : context.virtualHost
            ? "virtual host"
            : "server config";
    return plain(entry.contexts.includes(listed) ? "yes" : "no");
  }
  const name = entry.section ? `<${entry.name}>` : entry.name;
  const finding = judge(null, name, entry, context, question);
  if (finding === null) return plain("unknown");
  if (finding === "fine") return plain("yes");
  return {
    stands: finding.severity === "error" ? "no" : "yes",
    needsOverrideList: finding.needsOverrideList === true,
  };
}

/**
 * Whether the server takes a directive or section at a place: "no" when it
 * refuses it there, whatever the arguments are, "yes" when it does not, and
 * "unknown" when the file does not show the place (the top of a file that
 * is included somewhere, the body of a `<Macro>`).
 *
 * `context` is what the model says about the place: `model.context(node)`
 * for a node, `model.inside(section)` for a place inside a section. The
 * answer follows the server's own tests: the flags of the command table
 * first, then the checks in the directive's code, all from the catalog.
 * The rule `directive-not-allowed-here` reports an error exactly where this
 * says "no" for a name the server's tables have.
 *
 * A name the tables do not have is judged by the contexts the manual
 * lists. A name the server only knows to refuse may stand nowhere.
 *
 * "yes" covers one case with a condition: in a `.htaccess` file, a
 * directive made for `<Directory>` sections works only when
 * `AllowOverrideList` names it. `placeAnswer` tells that case apart.
 */
export function mayStandAt(
  entry: CatalogDirective,
  context: NodeContext,
  question: PlaceQuestion = {},
): Tri {
  return placeAnswer(entry, context, question).stands;
}

const directiveNotAllowedHere: Rule = {
  meta: {
    id: "directive-not-allowed-here",
    severity: "error",
    description:
      "A directive or section stands in a place where the server does not accept it.",
    url: `${MANUAL}mod/directive-dict.html#Context`,
  },
  check(context) {
    const { document, catalog, model, options, report } = context;
    // The release the catalog was built from is only a guess at the user's.
    const named =
      options.serverVersion !== undefined && isVersion(options.serverVersion);
    // A file with ServerRoot, Listen or LoadModule is read at the top level.
    // Any other file may be included inside a section.
    const question: PlaceQuestion = {
      topKnown: model.wholeConfig || !model.isFragment,
      ...(named
        ? { serverAtLeast: (version) => serverAtLeast(context, version) }
        : {}),
    };
    // What stands in a misplaced section would only repeat the finding.
    // And what stands in a section that is never closed may belong after
    // its missing closing tag: unclosed-section reports the cause.
    const misplaced = new Set<Section>();
    const neverClosed = new Set(
      document.problems
        .filter((problem) => problem.code === "unclosed-section")
        .map((problem) => problem.range.start.offset),
    );
    for (const node of walk(document.nodes)) {
      if (node.type !== "directive" && node.type !== "section") continue;
      if (node.parent && misplaced.has(node.parent)) {
        if (node.type === "section") misplaced.add(node);
        continue;
      }
      const open =
        node.type === "section" &&
        !node.closeRange &&
        neverClosed.has(node.openRange.start.offset);
      if (open) misplaced.add(node);
      if (!nameIsFixed(node)) continue;
      const entries = entriesFor(catalog, node);
      if (entries.length === 0) continue;
      const where = model.context(node);
      if (!where.checked) continue;
      // A directive whose module is missing fails for that reason first.
      const isSection = node.type === "section";
      if (model.modules.isAvailable(node.name, isSection) === "no") continue;
      const findings = entries.map((entry) =>
        judge(node, shown(node), entry, where, question, node.parent),
      );
      const first = findings[0];
      // When two modules define the name, they must agree.
      if (!first || first === "fine") continue;
      if (findings.some((finding) => finding === null || finding === "fine")) {
        continue;
      }
      if (first.severity === "error" && isSection) misplaced.add(node);
      report({
        at: node,
        severity: unlessSkipped(first.severity, where.live),
        message: first.message,
      });
    }
  },
};

// else-without-if

type Chain = "none" | "if" | "else" | "unknown";

const elseWithoutIf: Rule = {
  meta: {
    id: "else-without-if",
    severity: "error",
    description:
      "An <Else> or <ElseIf> section has no <If> or <ElseIf> before it in the same section.",
    url: `${MANUAL}mod/core.html#else`,
  },
  check({ document, model, report }) {
    if (model.sectionsNamed("Else", "ElseIf").length === 0) return;
    // The server keeps one list of <If> sections per directory section,
    // virtual host or file, and looks at the last entry.
    const chains = new Map<Section | null, Chain>();
    const topKnown =
      model.fileKind === "htaccess" || model.wholeConfig || !model.isFragment;
    const chainOf = (scope: Section | null): Chain =>
      chains.get(scope) ?? (scope === null && !topKnown ? "unknown" : "none");
    for (const node of walk(document.nodes)) {
      if (node.type === "comment") continue;
      if (node.type === "template") {
        // A template tag may stand for an <If> section.
        if (!node.code) chains.set(model.context(node).scope, "unknown");
        continue;
      }
      if (node.type === "directive") {
        const lower = node.name.toLowerCase();
        const bringsLines =
          lower === "use" || lower === "include" || lower === "includeoptional";
        if (bringsLines) chains.set(model.context(node).scope, "unknown");
        continue;
      }
      const info = model.section(node);
      if (info.kind !== "directory-like") continue;
      const { which } = info;
      if (which !== "If" && which !== "ElseIf" && which !== "Else") continue;
      const where = model.context(node);
      if (where.inMacro || where.inRawBody || where.live === "no") continue;
      const scope = where.scope;
      const before = chainOf(scope);
      // A section the server may skip leaves the chain open either way.
      const certain = where.live === "yes" && !node.templatePrefix;
      chains.set(
        scope,
        !certain ? "unknown" : which === "Else" ? "else" : "if",
      );
      if (node.templatePrefix) continue;
      if (which === "If" || before === "if" || before === "unknown") continue;
      // Inside a conditional section that cannot be decided, the server
      // stumbles only when it reads the body.
      const outcome = certain
        ? refuses(model.fileKind)
        : `When the condition around it holds, the server ${andRefuses(model.fileKind)}.`;
      report({
        at: node,
        severity: unlessSkipped("error", where.live),
        message:
          before === "else"
            ? `<${node.name}> follows an <Else>, which ends the chain. ${outcome} Start a new chain with <If>, or move this section before the <Else>.`
            : `<${node.name}> needs an <If> or <ElseIf> before it in the same section. ${outcome} Put an <If> before it, or remove the section.`,
      });
    }
  },
};

export const placementRules: Rule[] = [directiveNotAllowedHere, elseWithoutIf];
