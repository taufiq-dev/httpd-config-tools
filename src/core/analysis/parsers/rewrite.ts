/**
 * mod_rewrite: `RewriteRule` and `RewriteCond` lines.
 *
 * mod_rewrite does not use the server's usual word splitter. Its own one
 * knows no escape inside quotes, keeps a backslash before a space as part of
 * the word, and stops after three arguments. The functions here split the
 * raw text of the line that way, so offsets are positions in
 * `directive.rawArgs`.
 */
import { nameIs, type Directive } from "../../ast.ts";

export interface RewriteArg {
  /** The argument without its quotes. Backslashes are kept as written. */
  value: string;
  quote: '"' | "'" | null;
  /** Where the value (without quotes) starts and ends in the raw text. */
  start: number;
  end: number;
}

const isSpace = (ch: string | undefined): boolean =>
  ch !== undefined && /\s/.test(ch);

/**
 * Splits the arguments of a `RewriteRule` or `RewriteCond` line the way
 * mod_rewrite does. At most three arguments come back; text after the third
 * is ignored by the server.
 *
 *     splitRewriteArgs('^/a\\ b$ "/c d" [L]')
 *     // values: "^/a\\ b$", "/c d", "[L]"
 *     splitRewriteArgs('"^/p\\"x" /q [L]')
 *     // values: "^/p\\", 'x"', "/q"   (no escape inside quotes)
 */
export function splitRewriteArgs(raw: string): RewriteArg[] {
  const args: RewriteArg[] = [];
  let i = 0;
  while (args.length < 3) {
    while (isSpace(raw[i])) i++;
    if (i >= raw.length) break;
    const first = raw[i];
    const quote = first === '"' || first === "'" ? first : null;
    if (quote) i++;
    const start = i;
    while (i < raw.length) {
      const ch = raw[i];
      if (quote ? ch === quote : isSpace(ch)) break;
      if (ch === "\\" && isSpace(raw[i + 1])) i++;
      i++;
    }
    const end = Math.min(i, raw.length);
    args.push({ value: raw.slice(start, end), quote, start, end });
    // The character that ended the argument (the closing quote or one space) is consumed.
    i = end + 1;
  }
  return args;
}

export interface RewriteFlag {
  /** The flag as written, such as `R`, `redirect` or `E`. */
  name: string;
  /** The short upper-case name: `redirect` and `r` both give `R`. An unknown flag gives its own name in upper case. */
  key: string;
  /** The text after `=`; null when there is none. */
  value: string | null;
  /** Where the flag (name and value) starts and ends in the flags argument. */
  start: number;
  end: number;
}

/** Long spellings of the flags, in lower case. */
const LONG_FLAGS: ReadonlyMap<string, string> = new Map([
  ["backrefnoplus", "BNP"],
  ["chain", "C"],
  ["cookie", "CO"],
  ["discardpath", "DPI"],
  ["env", "E"],
  ["forbidden", "F"],
  ["gone", "G"],
  ["handler", "H"],
  ["last", "L"],
  ["next", "N"],
  ["nocase", "NC"],
  ["noescape", "NE"],
  ["nosubreq", "NS"],
  ["novary", "NV"],
  ["ornext", "OR"],
  ["proxy", "P"],
  ["passthrough", "PT"],
  ["qsappend", "QSA"],
  ["qsdiscard", "QSD"],
  ["qslast", "QSL"],
  ["redirect", "R"],
  ["skip", "S"],
  ["type", "T"],
]);

/**
 * Reads the flags argument (`[L,R=301,E=VAR:val]`). Returns null when the
 * argument is not wrapped in square brackets, which `httpd -t` rejects.
 *
 *     parseRewriteFlags("[E=A:b,L,redirect=301]")
 *     // keys E (value "A:b"), L (null), R (value "301")
 */
export function parseRewriteFlags(arg: string): RewriteFlag[] | null {
  if (!arg.startsWith("[") || !arg.endsWith("]") || arg.length < 2) return null;
  const flags: RewriteFlag[] = [];
  let i = 1;
  const limit = arg.length - 1;
  while (i <= limit) {
    let next = arg.indexOf(",", i);
    if (next === -1 || next > limit) next = limit;
    let start = i;
    let end = next;
    while (start < end && isSpace(arg[start])) start++;
    while (end > start && isSpace(arg[end - 1])) end--;
    if (end > start) {
      const text = arg.slice(start, end);
      const equals = text.indexOf("=");
      const name = equals === -1 ? text : text.slice(0, equals);
      flags.push({
        name,
        key: LONG_FLAGS.get(name.toLowerCase()) ?? name.toUpperCase(),
        value: equals === -1 ? null : text.slice(equals + 1),
        start,
        end,
      });
    }
    i = next + 1;
  }
  return flags;
}

export interface RewriteEnvChange {
  /** The variable name. */
  name: string;
  /** The value text, with its `%{...}` and `$N` not yet expanded; null for `E=VAR` and `E=!VAR`. */
  value: string | null;
  /** True for `E=!VAR`, which removes the variable. */
  unset: boolean;
  flag: RewriteFlag;
}

/** What an `E=` flag does: `VAR:VAL` sets, `VAR` sets to the empty string, `!VAR` removes. */
export function parseEnvFlag(flag: RewriteFlag): RewriteEnvChange | null {
  if (flag.key !== "E" || flag.value === null || flag.value === "") return null;
  const text = flag.value;
  if (text.startsWith("!")) {
    return { name: text.slice(1), value: null, unset: true, flag };
  }
  const colon = text.indexOf(":");
  return colon === -1
    ? { name: text, value: null, unset: false, flag }
    : {
        name: text.slice(0, colon),
        value: text.slice(colon + 1),
        unset: false,
        flag,
      };
}

/** The variables mod_rewrite knows without a prefix. Names are compared in upper case. */
export const REWRITE_VARIABLES: ReadonlySet<string> = new Set(
  (
    "HTTP_ACCEPT HTTP_COOKIE HTTP_FORWARDED HTTP_HOST HTTP_PROXY_CONNECTION HTTP_REFERER " +
    "HTTP_USER_AGENT AUTH_TYPE CONN_REMOTE_ADDR CONTEXT_PREFIX CONTEXT_DOCUMENT_ROOT IPV6 " +
    "PATH_INFO QUERY_STRING REMOTE_ADDR REMOTE_HOST REMOTE_IDENT REMOTE_PORT REMOTE_USER " +
    "REQUEST_METHOD SCRIPT_FILENAME DOCUMENT_ROOT SCRIPT_GROUP SCRIPT_USER SERVER_ADDR " +
    "SERVER_ADMIN SERVER_NAME SERVER_PORT SERVER_PROTOCOL SERVER_SOFTWARE TIME_YEAR TIME_MON " +
    "TIME_DAY TIME_HOUR TIME_MIN TIME_SEC TIME_WDAY TIME API_VERSION HTTPS IS_SUBREQ " +
    "REQUEST_FILENAME REQUEST_SCHEME REQUEST_URI THE_REQUEST"
  ).split(" "),
);

export type RewritePrefix = "ENV" | "HTTP" | "SSL" | "LA-U" | "LA-F";

const PREFIXES: readonly RewritePrefix[] = [
  "ENV",
  "HTTP",
  "SSL",
  "LA-U",
  "LA-F",
];

export interface RewriteVariable {
  /** `ENV` for `%{ENV:X}`, and so on, in upper case; null for a plain `%{NAME}`. */
  prefix: RewritePrefix | null;
  /** The name after the prefix, as written; the whole name when there is no prefix. */
  name: string;
  /**
   * For a name without a prefix: whether mod_rewrite knows it. A name that
   * is not known, or is shorter than four characters, expands to nothing.
   * Always true with a prefix.
   */
  known: boolean;
  /** Where `%{...}` starts and ends in the text. */
  start: number;
  end: number;
}

/**
 * The `%{...}` references of a `RewriteCond` test string, a `RewriteRule`
 * substitution or a flag value. Names and prefixes ignore case, as
 * mod_rewrite does. `\%` is a literal percent sign and `%1` to `%9`, `$1`
 * to `$9` and `${map:key}` are not listed.
 *
 *     findRewriteVariables("%{HTTP_HOST}%{env:BACKEND}")
 *     // [{ prefix: null, name: "HTTP_HOST", known: true }, { prefix: "ENV", name: "BACKEND" }]
 */
export function findRewriteVariables(text: string): RewriteVariable[] {
  const found: RewriteVariable[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (!text.startsWith("%{", i)) {
      i++;
      continue;
    }
    let depth = 1;
    let end = i + 2;
    while (end < text.length && depth > 0) {
      if (text[end] === "{") depth++;
      else if (text[end] === "}") depth--;
      end++;
    }
    if (depth > 0) break;
    const inner = text.slice(i + 2, end - 1);
    const upper = inner.toUpperCase();
    const prefix = PREFIXES.find((p) => upper.startsWith(p + ":")) ?? null;
    found.push({
      prefix,
      name: prefix ? inner.slice(prefix.length + 1) : inner,
      known:
        prefix !== null || (inner.length >= 4 && REWRITE_VARIABLES.has(upper)),
      start: i,
      end,
    });
    i = end;
  }
  return found;
}

/** The names read with `%{ENV:name}` in a piece of mod_rewrite text. */
export function rewriteEnvReads(text: string): RewriteVariable[] {
  return findRewriteVariables(text).filter(
    (variable) => variable.prefix === "ENV" && !variable.name.includes("%{"),
  );
}

export interface RewriteRuleLine {
  directive: Directive;
  /** Pattern, substitution and flags as mod_rewrite splits them. */
  args: RewriteArg[];
  /** The pattern without a leading `!`; null when the line has no arguments. */
  pattern: string | null;
  /** True when the pattern starts with `!`. */
  negated: boolean;
  /** The substitution; `-` means "leave the URL as it is". */
  substitution: string | null;
  /** The flags; empty when there are none or they do not parse. */
  flags: RewriteFlag[];
  /** False when a third argument is present but is not `[...]`. */
  flagsValid: boolean;
  /** The variables the `E=` flags set or remove. */
  env: RewriteEnvChange[];
  /** True when a flag with that short name is present: `hasFlag("R")` also finds `redirect=301`. */
  hasFlag(key: string): boolean;
  /** The first flag with that short name. */
  flag(key: string): RewriteFlag | undefined;
}

/**
 * Reads a `RewriteRule` line. Null for other directives.
 *
 *     RewriteRule ^/old/(.*)$ /new/$1 [R=301,L,E=MOVED:1]
 *     // pattern "^/old/(.*)$", substitution "/new/$1",
 *     // hasFlag("R"), env [{ name: "MOVED", value: "1" }]
 */
export function parseRewriteRule(directive: Directive): RewriteRuleLine | null {
  if (!nameIs(directive, "RewriteRule")) return null;
  const args = splitRewriteArgs(directive.rawArgs);
  const rawPattern = args[0]?.value ?? null;
  const negated = rawPattern?.startsWith("!") ?? false;
  const parsed = args[2] ? parseRewriteFlags(args[2].value) : [];
  const flags = parsed ?? [];
  const env: RewriteEnvChange[] = [];
  for (const flag of flags) {
    const change = parseEnvFlag(flag);
    if (change) env.push(change);
  }
  return {
    directive,
    args,
    pattern: rawPattern === null ? null : rawPattern.slice(negated ? 1 : 0),
    negated,
    substitution: args[1]?.value ?? null,
    flags,
    flagsValid: parsed !== null,
    env,
    hasFlag: (key) => flags.some((flag) => flag.key === key.toUpperCase()),
    flag: (key) => flags.find((flag) => flag.key === key.toUpperCase()),
  };
}

export interface RewriteCondLine {
  directive: Directive;
  args: RewriteArg[];
  /** The text that is tested, such as `%{HTTP_HOST}`. */
  testString: string | null;
  /** The condition without a leading `!`. */
  pattern: string | null;
  negated: boolean;
  /** True for `RewriteCond expr "..."`: the second argument is an httpd expression. */
  isExpr: boolean;
  flags: RewriteFlag[];
  flagsValid: boolean;
  hasFlag(key: string): boolean;
}

/**
 * Reads a `RewriteCond` line. Null for other directives.
 *
 *     RewriteCond %{ENV:MAINTENANCE} !=1 [NC]
 *     // testString "%{ENV:MAINTENANCE}", pattern "=1", negated, hasFlag("NC")
 */
export function parseRewriteCond(directive: Directive): RewriteCondLine | null {
  if (!nameIs(directive, "RewriteCond")) return null;
  const args = splitRewriteArgs(directive.rawArgs);
  const testString = args[0]?.value ?? null;
  const rawPattern = args[1]?.value ?? null;
  const isExpr = testString?.toLowerCase() === "expr";
  const negated = !isExpr && (rawPattern?.startsWith("!") ?? false);
  const parsed = args[2] ? parseRewriteFlags(args[2].value) : [];
  const flags = parsed ?? [];
  return {
    directive,
    args,
    testString,
    pattern: rawPattern === null ? null : rawPattern.slice(negated ? 1 : 0),
    negated,
    isExpr,
    flags,
    flagsValid: parsed !== null,
    hasFlag: (key) => flags.some((flag) => flag.key === key.toUpperCase()),
  };
}
