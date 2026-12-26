/**
 * Sections and path mappings that the server accepts and that then do
 * something else than what was written: a section whose path can never
 * match, and `Redirect`, `Alias` and `ProxyPass` pairs whose two ends do not
 * fit together.
 */
import type { ConfigModel, DirectoryLikeSection } from "../analysis/index.ts";
import {
  nameIs,
  type Argument,
  type Directive,
  type Document,
  type Position,
  type Range,
  type Section,
} from "../ast.ts";
import type { Fix, TextEdit } from "../diagnostic.ts";
import type { Rule } from "./types.ts";

const shift = (position: Position, by: number): Position => ({
  line: position.line,
  character: position.character + by,
  offset: position.offset + by,
});

const lineOf = (node: Directive | Section): number => node.range.start.line + 1;

/**
 * Every fix of this file changes where a path leads or which line answers a
 * request. Either end of a pair may be the wrong one, so a person chooses.
 */
const MANUAL = "manual" as const;

/**
 * True when the text holds `{{`. No real path or URL does, so it is a
 * template tag, also in a file whose tags are not read as tags: one with no
 * block tag such as `{{#each}}`, or one linted with templates switched off.
 */
const hasTemplateTag = (text: string): boolean => text.includes("{{");

/** A value the server would split into several words, which changes what the line means. */
const SPLITS = /[\s"']/;

/**
 * The value the server sees for an argument, or null when it cannot be
 * known: see `ConfigModel.finalValue`. A `{{` that was not read as a tag may
 * still be one.
 */
const finalValue = (
  model: ConfigModel,
  node: Directive | Section,
  argument: Argument,
): string | null =>
  hasTemplateTag(argument.value) ? null : model.finalValue(argument, node);

/**
 * The path or pattern of a section as the server sees it. Null when it
 * cannot be known, as for `finalValue`, and when the opening tag has more
 * words than the server accepts: it then refuses to start, so nothing can be
 * said about what the section matches.
 */
function sectionPath(info: DirectoryLikeSection): string | null {
  const { pathArg, path, section } = info;
  if (!pathArg || !pathArg.closed || path === null) return null;
  if (section.args.at(-1) !== pathArg) return null;
  if (hasTemplateTag(pathArg.value)) return null;
  if (pathArg.variables && SPLITS.test(path)) return null;
  return path;
}

/**
 * An argument as a message names it: the text as written, and the value the
 * server puts in its place when the text holds a `${...}` reference.
 *
 *     named(argument, "htdocs/app")   // '"${APP_DIR}" (here "htdocs/app")'
 */
const named = (argument: Argument, value: string): string =>
  argument.variables && argument.value !== value
    ? `"${argument.value}" (here "${value}")`
    : `"${argument.value}"`;

/** Where the value of an argument ends in the file: before the closing quote. */
const valueEnd = (argument: Argument): Position =>
  argument.quote === null ? argument.range.end : shift(argument.range.end, -1);

/** An edit that adds `/` to the end of an argument. */
function appendSlash(argument: Argument): TextEdit {
  const at = valueEnd(argument);
  return { range: { start: at, end: at }, newText: "/" };
}

/**
 * An edit that removes the `/` an argument ends with. Null when the text
 * before the end is not a `/` in the file, as with a value that ends in a
 * `${...}` reference.
 */
function removeLastSlash(
  document: Document,
  argument: Argument,
): TextEdit | null {
  const end = valueEnd(argument);
  if (end.character < 1 || document.text[end.offset - 1] !== "/") return null;
  return { range: { start: shift(end, -1), end }, newText: "" };
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const SCHEME_AND_HOST = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i;

/** The path of a URL: "/v2" for "https://example.com/v2", nothing for a bare host. A plain path is returned as it is. */
function pathPart(target: string): string {
  const host = SCHEME_AND_HOST.exec(target);
  return host ? target.slice(host[0].length) : target;
}

/**
 * True when the last part of a path has a dot, so it may be a file. Used to
 * hold back a fix that would put a `/` after it.
 */
const endsInFileName = (path: string): boolean =>
  path.slice(path.lastIndexOf("/") + 1).includes(".");

/**
 * True when the last part of a path is a name with an extension, such as
 * `index.html`: one page, with nothing requested below it. A dot at the very
 * start does not count: `.well-known` is a folder.
 */
const isPage = (path: string): boolean =>
  path.slice(path.lastIndexOf("/") + 1).indexOf(".") > 0;

/** The directives that refuse a request by themselves. */
const REFUSING = ["Require", "Deny", "SSLRequireSSL", "SSLRequire"];

/**
 * True when a line of the section restricts who gets in. When such a
 * section never applies, what it was written to close stays open, which is
 * worse than a header that is not sent. "Require all granted" restricts
 * nobody, and the lines of a section inside this one are not looked at.
 */
function holdsAccessRule(model: ConfigModel, section: Section): boolean {
  return model.directivesOf(section, ...REFUSING).some((directive) => {
    if (!nameIs(directive, "Require")) return true;
    const line = model.require(directive);
    if (line === null) return false;
    const grantsAll =
      !line.negated &&
      line.provider === "all" &&
      line.args[0]?.value.toLowerCase() === "granted";
    return !grantsAll;
  });
}

// section-path-not-absolute

/**
 * Starts of a path that are left alone. A wildcard, the `~` of the regex form
 * and a Windows share were not tried on a server. `@`, `$`, `%` and `{` start
 * a placeholder that a build or deploy tool fills in (`@exp_htdocsdir@`,
 * `$DOCROOT`, `%ROOT%`). A name with a colon is a drive letter, a full URL as
 * a forward proxy sees it, or `proxy:`, the old way to write `<Proxy>`.
 */
const LEFT_ALONE = /^(?:[*?[~\\@$%{]|[a-z][a-z0-9+.-]*:)/i;

const sectionPathNotAbsolute: Rule = {
  meta: {
    id: "section-path-not-absolute",
    severity: "warning",
    description:
      "A <Directory> path is not absolute, so what it matches depends on how the server is started, or a <Location> path does not start with /, so it never matches.",
    url: "https://httpd.apache.org/docs/2.4/sections.html#file-and-web",
  },
  check({ model, report }) {
    // Neither section is allowed in a .htaccess file; that is another rule's finding.
    if (model.fileKind === "htaccess") return;
    for (const section of model.sectionsNamed("Directory", "Location")) {
      const info = model.section(section);
      if (info.kind !== "directory-like" || info.regex) continue;
      const argument = info.pathArg;
      const path = sectionPath(info);
      if (!argument || path === null || path === "") continue;
      if (path.startsWith("/") || LEFT_ALONE.test(path)) continue;
      const written = argument.value;
      if (info.which === "Directory") {
        report({
          at: argument.range,
          // Seen on a server: the path is joined to the directory the
          // process is in when it reads the file, never to ServerRoot or
          // DocumentRoot. That is "/" for a daemon and for a service that a
          // service manager starts, and the start directory with
          // -DFOREGROUND or -X from a shell, so the section may match there
          // by chance.
          message: `${named(argument, path)} is not a full path, so the server joins it to the directory it runs in, which is "/" when it runs as a service, and never to ServerRoot or DocumentRoot. Write the whole path, starting with "/".`,
        });
        continue;
      }
      const start =
        argument.quote === null
          ? argument.range.start
          : shift(argument.range.start, 1);
      // Rules that were written to close the path close nothing.
      const open = holdsAccessRule(model, section);
      report({
        at: argument.range,
        message: `${named(argument, path)} does not start with "/", so this section never applies to a request${open ? " and its access rules protect nothing" : ""}. Write "/${written}".`,
        ...(open ? { severity: "error" as const } : {}),
        fixes: [
          {
            title: `Replace with "/${written}"`,
            edits: [{ range: { start, end: start }, newText: "/" }],
            // The section and its access rules start to apply, which a person should see first.
            applicability: "manual",
          },
        ],
      });
    }
  },
};

// files-section-with-slash

/** True when the text at `index` lets the thing before it be left out: `?`, `*`, `{0` or `{,`. */
const optionalAt = (pattern: string, index: number): boolean =>
  pattern[index] === "?" ||
  pattern[index] === "*" ||
  pattern.startsWith("{0", index) ||
  pattern.startsWith("{,", index);

/**
 * Parts of a pattern that this reader does not follow: `\Q...\E` (text taken
 * as it is), a condition `(?(...)`, and the `x` option, which allows comments.
 */
const NOT_FOLLOWED = /\\Q|\(\?\(|\(\?[a-z-]*x/i;

/** What is known about one group of a pattern while it is read; the whole pattern is the outermost group. */
interface GroupState {
  /** False once a finished alternative of the group can match without a `/`. */
  everyAlternative: boolean;
  /** True when the alternative being read holds a `/` that must match. */
  thisAlternative: boolean;
  /** True for `(?!...)` and `(?<!...)`, which say what must not follow or come before. */
  negative: boolean;
}

/**
 * True when every text the pattern matches must hold a `/`. A `/` counts when
 * it cannot be left out (`/?`, `/*`), is not in a character class, and every
 * other way through the pattern (`a|b`) needs one too. The same goes for a
 * group: `^(/admin/.*)$` needs one, `(^|/)\.git` and `x(/.*)?$` do not.
 *
 * False for a pattern the server refuses (unbalanced brackets) and for the
 * few forms listed in `NOT_FOLLOWED`.
 */
export function patternNeedsSlash(pattern: string): boolean {
  if (NOT_FOLLOWED.test(pattern)) return false;
  const outer: GroupState[] = [];
  let group: GroupState = {
    everyAlternative: true,
    thisAlternative: false,
    negative: false,
  };
  /** Where the last ":]" of the pattern starts, looked up when the first "[" is met. */
  let lastNamedClassEnd: number | undefined;
  for (let i = 0; i < pattern.length; i++) {
    let char = pattern[i]!;
    if (char === "\\") {
      i++;
      // An escaped slash is still a slash; any other escaped character is skipped.
      if (pattern[i] !== "/") continue;
      char = "/";
    } else if (char === "[") {
      lastNamedClassEnd ??= pattern.lastIndexOf(":]");
      i = endOfClass(pattern, i, lastNamedClassEnd);
      continue;
    } else if (char === "(") {
      if (pattern.startsWith("(?#", i)) {
        // A comment runs to the first ")".
        const close = pattern.indexOf(")", i);
        if (close === -1) return false;
        i = close;
        continue;
      }
      outer.push(group);
      group = {
        everyAlternative: true,
        thisAlternative: false,
        negative: pattern.startsWith("(?!", i) || pattern.startsWith("(?<!", i),
      };
      continue;
    } else if (char === ")") {
      const parent = outer.pop();
      if (!parent) return false;
      const needed =
        group.everyAlternative &&
        group.thisAlternative &&
        !group.negative &&
        !optionalAt(pattern, i + 1);
      group = parent;
      if (needed) group.thisAlternative = true;
      continue;
    } else if (char === "|") {
      group.everyAlternative &&= group.thisAlternative;
      group.thisAlternative = false;
      continue;
    }
    if (char === "/" && !optionalAt(pattern, i + 1)) {
      group.thisAlternative = true;
    }
  }
  return outer.length === 0 && group.everyAlternative && group.thisAlternative;
}

/**
 * The index of the `]` that closes the character class opened at `open`;
 * the end of the text when there is none.
 *
 * `lastNamedClassEnd` is where the last `:]` of the pattern starts, -1
 * when it has none. A `[:` behind it has no `:]` to look for, so the text
 * is not searched again for each one: `[:[:[:` 30,000 times took 4 s that way.
 */
function endOfClass(
  pattern: string,
  open: number,
  lastNamedClassEnd: number,
): number {
  let i = open + 1;
  if (pattern[i] === "^") i++;
  // A "]" right after the opening is a member of the class.
  if (pattern[i] === "]") i++;
  for (; i < pattern.length; i++) {
    if (pattern[i] === "\\") i++;
    else if (pattern.startsWith("[:", i)) {
      if (i + 2 > lastNamedClassEnd) continue;
      // There is one, and the reading goes on behind it, so no part of the
      // text is searched twice.
      i = pattern.indexOf(":]", i + 2) + 1;
    } else if (pattern[i] === "]") return i;
  }
  return pattern.length;
}

const filesSectionWithSlash: Rule = {
  meta: {
    id: "files-section-with-slash",
    severity: "warning",
    description:
      "A <Files> or <FilesMatch> argument holds a /, but these sections only see the file name.",
    url: "https://httpd.apache.org/docs/2.4/mod/core.html#files",
  },
  check({ model, report }) {
    // A .htaccess file takes neither <Directory> nor <Location>.
    const htaccess = model.fileKind === "htaccess";
    for (const section of model.sectionsNamed("Files", "FilesMatch")) {
      const info = model.section(section);
      if (info.kind !== "directory-like") continue;
      const argument = info.pathArg;
      const path = sectionPath(info);
      if (!argument || path === null) continue;
      const why = `<${section.name}> sees only the file name, not the directories before it`;
      let dead: string;
      let advice: string;
      if (info.regex) {
        if (!patternNeedsSlash(path)) continue;
        dead = 'a pattern that needs a "/" never matches';
        advice = htaccess
          ? "Match the file name only, and put the section in the .htaccess file of that directory."
          : "Put the section inside a <Directory> and match the file name only, or use <LocationMatch>.";
      } else if (path.includes("/")) {
        dead = `${named(argument, path)} never matches`;
        advice = htaccess
          ? "Keep only the file name, and put the section in the .htaccess file of that directory."
          : "Put the section inside a <Directory> and keep only the file name, or use <Location>.";
      } else {
        continue;
      }
      // A deny rule in a section that never matches leaves the file open:
      // the harm that makes a wrong method name in <Limit> an error.
      const open = holdsAccessRule(model, section);
      report({
        at: argument.range,
        message: `${why}, so ${dead}${open ? " and the access rules in this section protect nothing" : ""}. ${advice}`,
        ...(open ? { severity: "error" as const } : {}),
      });
    }
  },
};

// redirect-trailing-slash-mismatch

/** A first argument that `Redirect` reads as a status and not as a path. */
const REDIRECT_STATUS = /^(?:permanent|temp|seeother|gone|\d.*)$/i;

/** The URL path and the target of a `Redirect` line; null for the forms that have no such pair. */
function redirectPair(
  directive: Directive,
): { source: Argument; target: Argument } | null {
  const { args } = directive;
  if (args.length === 3) {
    // The server refuses three words unless the first is a status and the directive is Redirect.
    return nameIs(directive, "Redirect") && REDIRECT_STATUS.test(args[0]!.value)
      ? { source: args[1]!, target: args[2]! }
      : null;
  }
  // "Redirect gone /x" and, inside a section, "Redirect permanent https://..." have no URL path.
  if (args.length !== 2 || REDIRECT_STATUS.test(args[0]!.value)) return null;
  return { source: args[0]!, target: args[1]! };
}

/** True when a redirect target is a plain URL or path: no expression, no query string, no fragment. */
const isPlainTarget = (target: string): boolean =>
  (target.startsWith("/") || SCHEME.test(target)) && !/%\{|[?#]/.test(target);

const redirectTrailingSlashMismatch: Rule = {
  meta: {
    id: "redirect-trailing-slash-mismatch",
    severity: "warning",
    description:
      "Only one of the two paths of a Redirect ends with /, which glues two path parts together or doubles a slash in the target.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_alias.html#redirect",
  },
  check({ model, document, report }) {
    const lines = model.directives(
      "Redirect",
      "RedirectPermanent",
      "RedirectTemp",
    );
    for (const directive of lines) {
      const pair = redirectPair(directive);
      if (!pair) continue;
      const source = finalValue(model, directive, pair.source);
      const target = finalValue(model, directive, pair.target);
      if (source === null || target === null) continue;
      if (!source.startsWith("/") || !isPlainTarget(target)) continue;
      const sourceSlash = source.endsWith("/");
      if (sourceSlash === target.endsWith("/")) continue;

      const why =
        "The rest of the request path is added to the target as it is";
      if (sourceSlash) {
        const glued = `${why}, so "${source}foo" is redirected to "${target}foo".`;
        if (endsInFileName(pathPart(target))) {
          // The last part has a dot: a page, which takes no "/", or a folder such as "v2.0".
          report({
            at: pair.target.range,
            message: `${glued} End the target with "/" if it is a directory, or use RedirectMatch to send every path below "${source}" to this one page.`,
          });
          continue;
        }
        report({
          at: pair.target.range,
          message: `${glued} End the target with "/" as well.`,
          fixes: [
            {
              title: 'Add "/" to the end of the target',
              edits: [appendSlash(pair.target)],
              applicability: MANUAL,
            },
          ],
        });
        continue;
      }
      // One page sent to a folder: nothing is requested below a page.
      if (isPage(source)) continue;
      // "Redirect /old /" cannot be written better: the target cannot lose its only slash.
      const rest = target.slice(0, -1);
      if (rest === "" || rest.endsWith("/")) continue;
      const edit = removeLastSlash(document, pair.target);
      report({
        at: pair.target.range,
        message: `${why}, so "${source}/foo" is redirected to "${target}/foo", with two slashes. Remove the "/" at the end of the target.`,
        ...(edit
          ? {
              fixes: [
                {
                  title: 'Remove the "/" at the end of the target',
                  edits: [edit],
                  applicability: MANUAL,
                },
              ],
            }
          : {}),
      });
    }
  },
};

// alias-trailing-slash-mismatch

const aliasTrailingSlashMismatch: Rule = {
  meta: {
    id: "alias-trailing-slash-mismatch",
    severity: "warning",
    description:
      "The URL path of an Alias ends with / but the file path does not.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_alias.html#alias",
  },
  check({ model, report }) {
    for (const directive of model.directives("Alias", "ScriptAlias")) {
      // The one-argument form, inside <Location>, has no URL path of its own.
      if (directive.args.length !== 2) continue;
      const [urlArg, fileArg] = directive.args as [Argument, Argument];
      const url = finalValue(model, directive, urlArg);
      const file = finalValue(model, directive, fileArg);
      if (url === null || file === null || file === "") continue;
      if (!url.startsWith("/") || !url.endsWith("/")) continue;
      if (/[\\/]$/.test(file)) continue;
      // A last part with a dot may be a file, and a file takes no "/".
      const fix: Fix | null = endsInFileName(file)
        ? null
        : {
            title: 'Add "/" to the end of the file path',
            edits: [appendSlash(fileArg)],
            applicability: MANUAL,
          };
      report({
        at: fileArg.range,
        message: `"${url}" ends with "/" and "${file}" does not, so "${url}x" is looked up as "${file}x". End both with "/" or neither.`,
        ...(fix ? { fixes: [fix] } : {}),
      });
    }
  },
};

// proxypass-trailing-slash-mismatch and proxypass-shadowed

interface ProxyPair {
  pathArg: Argument;
  urlArg: Argument;
}

/**
 * The path and the backend of a `ProxyPass` or `ProxyPassReverse` line at
 * server level. Null inside a section, where the line has no path of its own,
 * and for the regex form (`ProxyPass ~ ...`).
 */
function proxyPair(model: ConfigModel, directive: Directive): ProxyPair | null {
  if (model.context(directive).perDirectory) return null;
  const [pathArg, urlArg] = directive.args;
  if (!pathArg || !urlArg || pathArg.value === "~") return null;
  return { pathArg, urlArg };
}

/** The URL after the `unix:/path/to/socket|` that may stand before it. */
function withoutSocket(url: string): string {
  const bar = url.indexOf("|");
  return /^unix:/i.test(url) && bar !== -1 ? url.slice(bar + 1) : url;
}

const proxypassTrailingSlashMismatch: Rule = {
  meta: {
    id: "proxypass-trailing-slash-mismatch",
    severity: "warning",
    description:
      "Only one of the path and the backend URL of a ProxyPass ends with /.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_proxy.html#proxypass",
  },
  check({ model, document, report }) {
    for (const directive of model.directives("ProxyPass", "ProxyPassReverse")) {
      const pair = proxyPair(model, directive);
      if (!pair) continue;
      const path = finalValue(model, directive, pair.pathArg);
      const url = finalValue(model, directive, pair.urlArg);
      if (path === null || url === null || !path.startsWith("/")) continue;
      const backend = withoutSocket(url);
      // "!" proxies nothing; with a query string the end of the URL is not a path.
      // The server refuses a backend that is no full URL; invalid-value says so.
      if (!SCHEME_AND_HOST.test(backend) || /[?#]/.test(backend)) continue;
      const reverse = nameIs(directive, "ProxyPassReverse");
      // For a balancer, ProxyPassReverse compares with the members' URLs instead.
      if (reverse && /^balancer:/i.test(backend)) continue;
      const pathSlash = path.endsWith("/");
      if (pathSlash === backend.endsWith("/")) continue;
      // One page sent to a folder of the backend: nothing is requested below a page.
      if (!pathSlash && isPage(path)) continue;

      const [request, sent] = pathSlash
        ? [`${path}x`, `${url}x`]
        : [`${path}/x`, `${url}/x`];
      const reason = pathSlash
        ? `"${path}" ends with "/" and the backend URL does not`
        : `The backend URL ends with "/" and "${path}" does not`;
      const effect = reverse
        ? pathSlash
          ? `a redirect from the backend to "${url}/x" is rewritten to "${path}/x"`
          : `a redirect from the backend to "${url}x" is rewritten to "${path}x"`
        : `"${request}" is sent to "${sent}"`;

      let fix: Fix | null = null;
      if (pathSlash) {
        if (!endsInFileName(pathPart(backend))) {
          fix = {
            title: 'Add "/" to the end of the backend URL',
            edits: [appendSlash(pair.urlArg)],
            applicability: MANUAL,
          };
        }
      } else if (!backend.endsWith("//")) {
        // "http://" without its last slash is no URL.
        const edit = removeLastSlash(document, pair.urlArg);
        if (edit) {
          fix = {
            title: 'Remove the "/" at the end of the backend URL',
            edits: [edit],
            applicability: MANUAL,
          };
        }
      }
      report({
        at: pair.urlArg.range,
        message: `${reason}, so ${effect}. End both with "/" or neither.`,
        ...(fix ? { fixes: [fix] } : {}),
      });
    }
  },
};

interface PassLine {
  directive: Directive;
  pathArg: Argument;
  /** The path as the server sees it. */
  value: string;
  /** The path with runs of slashes made one, which is how the server compares. */
  path: string;
  /** True for `ProxyPass /path !`, which keeps the path from being proxied. */
  excluded: boolean;
  virtualHost: Section | null;
}

/**
 * Every path that covers `path` the way `ProxyPass` matches: the path
 * itself, and each leading part that ends at a `/`, with and without it.
 *
 *     coveringPaths("/app/ws")   // "/app/ws", "/", "/app/", "/app"
 */
export function coveringPaths(path: string): string[] {
  const found = [path];
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
    if (i + 1 < path.length) found.push(path.slice(0, i + 1));
    if (i > 0) found.push(path.slice(0, i));
  }
  return found;
}

/**
 * `ProxyPass` lines by path. `lengths` holds the length of every path in it:
 * a lookup that cannot hit is then skipped without reading the text, which
 * keeps one very long path from being read once per `/` in it.
 */
interface PathIndex {
  byPath: Map<string, PassLine[]>;
  lengths: Set<number>;
}

/**
 * True when a template tag may stand between two lines. In a file that was
 * read with template tags switched off, any tag counts.
 */
const tagsBetween = (
  { templates }: ConfigModel,
  first: Directive,
  later: Directive,
): boolean =>
  templates.unreadTags.length > 0 || templates.separated(first, later);

const emptyIndex = (): PathIndex => ({ byPath: new Map(), lengths: new Set() });

const proxypassShadowed: Rule = {
  meta: {
    id: "proxypass-shadowed",
    severity: "warning",
    description:
      "A ProxyPass is never reached because an earlier ProxyPass already matches its path.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_proxy.html#proxypass",
  },
  check({ model, document, report }) {
    const directives = model.directives("ProxyPass");
    if (directives.length < 2) return;

    const lines: PassLine[] = [];
    for (const directive of directives) {
      const pair = proxyPair(model, directive);
      if (!pair) continue;
      const path = finalValue(model, directive, pair.pathArg);
      if (path === null || !path.startsWith("/")) continue;
      lines.push({
        directive,
        pathArg: pair.pathArg,
        value: path,
        path: path.replace(/\/{2,}/g, "/"),
        excluded: pair.urlArg.value === "!",
        virtualHost: model.context(directive).virtualHost,
      });
    }

    /** True when the server reads `first` whenever it reads `later`. */
    const alwaysBeside = (first: PassLine, later: PassLine): boolean => {
      // A line inside a block such as {{#if x}} may be left out when the
      // template is filled in.
      if (
        model.templates.inBlock(first.directive) &&
        tagsBetween(model, first.directive, later.directive)
      ) {
        return false;
      }
      const context = model.context(first.directive);
      if (context.live === "yes") return true;
      const around = model.context(later.directive).conditionals;
      return context.conditionals.every((conditional) =>
        around.includes(conditional),
      );
    };

    /** The first line of `earlier` that takes every request `line` is for. */
    const shadowOf = (line: PassLine, earlier: PathIndex): PassLine | null => {
      let best: PassLine | null = null;
      for (const path of coveringPaths(line.path)) {
        if (!earlier.lengths.has(path.length)) continue;
        const first = earlier.byPath
          .get(path)
          ?.find((candidate) => alwaysBeside(candidate, line));
        if (
          first &&
          (!best ||
            first.directive.range.start.offset <
              best.directive.range.start.offset)
        ) {
          best = first;
        }
      }
      return best;
    };

    const add = (index: PathIndex, line: PassLine): void => {
      const list = index.byPath.get(line.path);
      if (list) list.push(line);
      else index.byPath.set(line.path, [line]);
      index.lengths.add(line.path.length);
    };

    // The main server's lines are tried first in every virtual host, wherever they stand in the file.
    const mainServer = emptyIndex();
    for (const line of lines) {
      if (line.virtualHost === null) add(mainServer, line);
    }

    const seen = new Map<Section | null, PathIndex>();
    for (const line of lines) {
      let earlier = seen.get(line.virtualHost);
      if (!earlier) {
        earlier = emptyIndex();
        seen.set(line.virtualHost, earlier);
      }
      const written = named(line.pathArg, line.value);
      const inherited = line.virtualHost ? shadowOf(line, mainServer) : null;
      const first = inherited ?? shadowOf(line, earlier);
      add(earlier, line);
      if (!first) continue;
      const firstPath = named(first.pathArg, first.value);
      const firstLine = lineOf(first.directive);
      if (inherited) {
        report({
          at: line.pathArg.range,
          message: `The main server's ProxyPass for ${firstPath} on line ${firstLine} is tried first in every virtual host, so this line for ${written} is never used. Move that line out of the main server, into the virtual hosts that need it.`,
        });
      } else if (first.path === line.path) {
        report({
          at: line.pathArg.range,
          message: `The ProxyPass on line ${firstLine} has the same path, ${firstPath}, and comes first, so this line is never used. Remove one of the two.`,
        });
      } else if (first.excluded && line.excluded) {
        // Moving it up would change nothing: both lines keep the path from being proxied.
        report({
          at: line.pathArg.range,
          message: `The ProxyPass for ${firstPath} on line ${firstLine} already keeps ${written} from being proxied, so this line changes nothing. Remove it.`,
        });
      } else {
        const fix = moveAbove(model, document, line, first);
        report({
          at: line.pathArg.range,
          message: `${written} is already matched by the ProxyPass for ${firstPath} on line ${firstLine}, which comes first, so this line is never used. Move this line above it.`,
          ...(fix ? { fixes: [fix] } : {}),
        });
      }
    }
  },
};

const BLANK = /^[ \t\r]*$/;

/** The position where the line of `at` starts. */
const lineStart = (at: Position): Position => ({
  line: at.line,
  character: 0,
  offset: at.offset - at.character,
});

/**
 * True when every `${...}` reference of `line` has the same known value where
 * `place` stands. A reference whose value is not known here may be defined in
 * an included file between the two, so it counts as different.
 */
function readsTheSameAt(
  model: ConfigModel,
  line: Directive,
  place: Directive,
): boolean {
  return line.args.every((argument) => {
    if (!argument.variables) return true;
    const here = model.defines.expand(argument.value, line);
    const there = model.defines.expand(argument.value, place);
    return (
      here.unresolved.length === 0 &&
      there.unresolved.length === 0 &&
      here.text === there.text
    );
  });
}

/**
 * A fix that moves the line of `later` to just above the line of `first`.
 * Null when that could change more than the order of the two: they stand in
 * different sections, a template tag stands between them, one of them shares
 * its line with other text, or a `${...}` reference of the moved line has
 * another value, or none yet, at the new place.
 */
function moveAbove(
  model: ConfigModel,
  document: Document,
  later: PassLine,
  first: PassLine,
): Fix | null {
  const { text } = document;
  const moved = later.directive;
  const target = first.directive;
  if (moved.parent !== target.parent) return null;
  if (tagsBetween(model, first.directive, later.directive)) return null;
  if (!readsTheSameAt(model, moved, target)) return null;

  const insertAt = lineStart(target.range.start);
  const from = lineStart(moved.range.start);
  if (!BLANK.test(text.slice(insertAt.offset, target.range.start.offset))) {
    return null;
  }
  if (!BLANK.test(text.slice(from.offset, moved.range.start.offset))) {
    return null;
  }
  const end = moved.range.end;
  const newline = text.indexOf("\n", end.offset);
  const restEnd = newline === -1 ? text.length : newline;
  if (!BLANK.test(text.slice(end.offset, restEnd))) return null;

  let remove: Range;
  let line: string;
  if (newline !== -1) {
    line = text.slice(from.offset, newline + 1);
    remove = {
      start: from,
      end: { line: end.line + 1, character: 0, offset: newline + 1 },
    };
  } else {
    // The last line of the file has no line end to take along: take the one before it.
    const breakLength = text[from.offset - 2] === "\r" ? 2 : 1;
    const breakStart = from.offset - breakLength;
    const before = text.lastIndexOf("\n", breakStart - 1) + 1;
    line = text.slice(from.offset) + text.slice(breakStart, from.offset);
    remove = {
      start: {
        line: from.line - 1,
        character: breakStart - before,
        offset: breakStart,
      },
      end: shift(end, text.length - end.offset),
    };
  }
  return {
    title: `Move this line above line ${lineOf(target)}`,
    edits: [
      { range: { start: insertAt, end: insertAt }, newText: line },
      { range: remove, newText: "" },
    ],
    applicability: MANUAL,
  };
}

export const rules: Rule[] = [
  sectionPathNotAbsolute,
  filesSectionWithSlash,
  redirectTrailingSlashMismatch,
  aliasTrailingSlashMismatch,
  proxypassTrailingSlashMismatch,
  proxypassShadowed,
];
