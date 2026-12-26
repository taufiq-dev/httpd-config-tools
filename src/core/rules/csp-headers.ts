/**
 * Rules about the Content-Security-Policy header and about the two tables
 * mod_headers keeps: `Header` edits one, `Header always` the other. The
 * messages do not say "table": they say "with always" and "without always".
 *
 * Who reports a variable that is read inside a nonce: a `%{VAR}e`,
 * `%{reqenv:VAR}` or `%{env:VAR}` in a `'nonce-...'` source of a
 * Content-Security-Policy value belongs to `csp-nonce-unset-variable`. The
 * rules `env-read-never-set` and `env-read-out-of-scope` leave those
 * readers alone; they ask `nonceReaders()`. Every other reader is theirs.
 */
import {
  envReadsInExpr,
  scanExpr,
  type ConfigModel,
  type EnvFunction,
  type EnvReader,
  type EnvResolution,
  type EnvSetter,
  type HeaderLine,
  type NodeContext,
  type ScopeRelation,
} from "../analysis/index.ts";
import type { Argument, Directive, Node, Range, Section } from "../ast.ts";
import type { Fix, Severity } from "../diagnostic.ts";
import type { Rule } from "./types.ts";

const HEADER_URL =
  "https://httpd.apache.org/docs/2.4/mod/mod_headers.html#header";

// ---------------------------------------------------------------------------
// Small helpers the env rules use too

/** The line of a node as an editor shows it, counting from 1. */
export const lineOf = (node: { range: Range }): number =>
  node.range.start.line + 1;

/**
 * How a sentence goes on after the reason why a variable is missing. In a
 * whole configuration that is a fact, and the effect follows with "so". A
 * file that is only a part cannot know: the server configuration above a
 * `.htaccess` file, or another file of the configuration, may set it.
 */
export const soOrUnless = (model: ConfigModel): string =>
  seesWholeConfig(model) ? ", so " : `. Unless ${elsewhere(model)} sets it, `;

/** The place a file that is only a part cannot see. */
export const elsewhere = (model: ConfigModel): string =>
  model.fileKind === "htaccess" ? "the server configuration" : "another file";

/** True for a name that holds a `${...}` or a template tag, so it is not the final name. */
export const hasPlaceholder = (name: string): boolean =>
  name.includes("${") || name.includes("{{");

/**
 * True when the file is the whole configuration. A `.htaccess` never is:
 * the server configuration above it sets variables and headers too.
 */
export const seesWholeConfig = (model: ConfigModel): boolean =>
  model.wholeConfig && model.fileKind !== "htaccess";

/**
 * True for a read on a line with `early`. No variable is set that early,
 * whatever the configuration says; `header-early-env` reports those reads.
 */
export const isEarlyRead = (reader: EnvReader): boolean =>
  reader.phase === "early-headers" &&
  (reader.kind === "header-format" || reader.kind === "reqenv");

/**
 * True when a line of the template is filled in with text or with another
 * template (`{{extra_lines}}`, `{{> name}}`). Such a line can turn into any
 * directive, so no rule can say that a line is missing.
 */
export const hasFilledInLines = (model: ConfigModel): boolean =>
  model.templates.hasContentLine || model.templates.hasPartial;

/** True when a macro used around `node` may bring a directive with one of the names. */
export const macroMayBring = (
  model: ConfigModel,
  node: Node,
  ...names: string[]
): boolean => model.macros.mayBring(node, ...names) !== "no";

/** A line that would set a variable, in a section the server does not read. */
export interface SkippedSetter {
  directive: Directive;
  /** The conditional section that is false. */
  section: Section;
}

const SETTER_NAMES = [
  "SetEnv",
  "PassEnv",
  "SetEnvIf",
  "SetEnvIfNoCase",
  "SetEnvIfExpr",
  "BrowserMatch",
  "BrowserMatchNoCase",
  "RewriteRule",
];

/** The variables a line would set, in lower case, whether the server reads the line or not. */
function namesSetBy(model: ConfigModel, directive: Directive): string[] {
  const lower = directive.name.toLowerCase();
  if (lower === "setenv") return directive.args.slice(0, 1).map(keyOf);
  if (lower === "passenv") return directive.args.map(keyOf);
  if (lower === "rewriterule") {
    const rule = model.rewriteRule(directive);
    return (rule?.env ?? [])
      .filter((change) => !change.unset)
      .map((change) => change.name.toLowerCase());
  }
  const line = model.setEnvIf(directive);
  return (line?.variables ?? [])
    .filter((variable) => !variable.unset)
    .map((variable) => variable.name.toLowerCase());
}

const keyOf = (argument: Argument): string => argument.value.toLowerCase();

const skippedCache = new WeakMap<ConfigModel, Map<string, SkippedSetter>>();

/**
 * The first line that would set `name` but stands in a conditional section
 * that is false, such as `<IfDefine>` for a name that is not defined. The
 * model leaves such lines out, so to a rule the variable looks never set.
 */
export function skippedSetter(
  model: ConfigModel,
  name: string,
): SkippedSetter | null {
  let found = skippedCache.get(model);
  if (!found) {
    found = new Map();
    skippedCache.set(model, found);
    for (const directive of model.everyDirective(...SETTER_NAMES)) {
      const context = model.context(directive);
      if (context.checked || context.inMacro || context.inRawBody) continue;
      const dead = context.conditionals.find(
        (conditional) => conditional.state === "no",
      );
      if (!dead) continue;
      const entry: SkippedSetter = { directive, section: dead.section };
      for (const key of namesSetBy(model, directive)) {
        if (!found.has(key)) found.set(key, entry);
      }
    }
  }
  return found.get(name.toLowerCase()) ?? null;
}

/** `line 3, inside <IfDefine STAGING> (line 2), which the server skips`. */
export function describeSkipped(skipped: SkippedSetter): string {
  const { directive, section } = skipped;
  const args = section.rawArgs.trim();
  return `line ${lineOf(directive)}, inside <${section.name}${args === "" ? "" : ` ${args}`}> (line ${lineOf(section)}), which the server skips`;
}

/** True when two places cannot belong to the same request. */
const apart = (relation: ScopeRelation): boolean =>
  relation === "sibling" || relation === "other-virtual-host";

/** Where a setter stands, for a message: `<Directory "/srv/www/a"> (line 3)` or `line 3`. */
export function placeOf(setter: EnvSetter): string {
  const section =
    setter.context.directories.at(-1)?.section ?? setter.context.virtualHost;
  if (!section) return `line ${lineOf(setter.directive)}`;
  const args = section.rawArgs.trim();
  return `<${section.name}${args === "" ? "" : ` ${args}`}> (line ${lineOf(section)})`;
}

/** Why a variable the server sets by itself is missing, and what brings it back. */
export interface MissingVariable {
  /** The reason, as the start of a sentence. */
  why: string;
  /** What to change, as a sentence. */
  remedy: string;
}

/**
 * Why a variable the server sets by itself is missing here. Null when it is
 * not missing for certain, in which case a rule says nothing.
 */
export function missingAutoVariable(
  model: ConfigModel,
  reader: EnvReader,
  resolution: EnvResolution,
): MissingVariable | null {
  const auto = resolution.auto;
  if (!auto || auto.available !== "no") return null;
  const { variable } = auto;
  const name = reader.name;
  const unloaded =
    variable.module !== null && model.modules.isLoaded(variable.module) === "no"
      ? variable.module.replace(/^(.*)_module$/, "mod_$1")
      : null;
  if (unloaded) {
    return {
      why: `${name} comes from ${unloaded}, which is not loaded`,
      remedy: `Load ${unloaded}.`,
    };
  }
  switch (variable.source) {
    case "ssl-std-env-vars": {
      // An SSLOptions line in a section that may match the same request is enough to stay silent.
      const somewhere = model
        .directives("SSLOptions")
        .some(
          (directive) =>
            directive.args.some((arg) =>
              /^\+?(?:StdEnvVars|ExportCertData)$/i.test(arg.value),
            ) && !apart(model.scopeRelation(directive, reader.node)),
        );
      return somewhere
        ? null
        : {
            why: `${name} is only in the environment with "SSLOptions +StdEnvVars"`,
            remedy: 'Add "SSLOptions +StdEnvVars".',
          };
    }
    case "rewrite": {
      const on = model
        .directives("RewriteEngine")
        .some((directive) => !/^off$/i.test(directive.args[0]?.value ?? ""));
      return on
        ? null
        : {
            why: `${name} is only set where RewriteEngine is on`,
            remedy: 'Add "RewriteEngine On".',
          };
    }
    case "redirect":
      return variable.redirectOf === null
        ? null
        : {
            why: `${name} is the copy of ${variable.redirectOf} after an internal redirect, and nothing sets ${variable.redirectOf}`,
            remedy: `Set ${variable.redirectOf} first.`,
          };
    case "named-group": {
      const group = name.slice(6).toLowerCase();
      return {
        why: `${name} is only set by a regex section with a group named "${group}", and there is none`,
        remedy: `Name the group in the section's regex: (?<${group}>...).`,
      };
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Content-Security-Policy values

/** One place inside a nonce where a request environment variable is read. */
export interface NonceSource {
  /** "format" for `%{VAR}e`; else the expression function that reads it. */
  kind: "format" | EnvFunction;
  name: string;
  /** The name in lower case. */
  key: string;
  /** Where the reference starts and ends in the value. */
  start: number;
  end: number;
}

/** One `'nonce-...'` source of a policy. */
export interface CspNonce {
  /** Where the quoted token starts and ends in the value. */
  start: number;
  end: number;
  /** The text between `'nonce-` and the closing quote. */
  content: string;
  sources: NonceSource[];
  /** True when the content has a part that is not an environment variable: `%t`, `%{TIME}`, `%{req:X}` ... */
  other: boolean;
  /** True when anything in the content is filled in per request. */
  dynamic: boolean;
}

/** A `Header` line that gives Content-Security-Policy a value. */
export interface CspLine {
  directive: Directive;
  line: HeaderLine;
  value: Argument;
  nonces: CspNonce[];
  /** The readers of the value by kind and name, made when first asked for. See `readerOf`. */
  readers?: Map<string, EnvReader>;
  /** Whether a source has a value at this line, by kind and name. See `sourcesAreSet`. */
  sourceIsSet?: Map<string, boolean>;
}

const CSP_NAMES = new Set([
  "content-security-policy",
  "content-security-policy-report-only",
]);
const NONCE = /'nonce-([^']*)'/gi;
const NONCE_PREFIX = "'nonce-".length;
const ENV_FUNCTIONS: ReadonlySet<string> = new Set<EnvFunction>([
  "reqenv",
  "env",
  "osenv",
]);
/** Expression functions that only change the form of their argument. None adds a secret. */
const WRAPPERS = new Set([
  "base64",
  "unbase64",
  "md5",
  "sha1",
  "tolower",
  "toupper",
  "escape",
  "unescape",
]);

/** A part of a value that is filled in for each request. */
interface Filled {
  start: number;
  end: number;
  /** The source it stands for; null for a part that is not a read of an environment variable. */
  source: NonceSource | null;
}

/** The parts of a header value that are filled in for each request, in the order they stand. */
function filledParts(line: HeaderLine, value: Argument): Filled[] {
  const parts: Filled[] = [];
  const expr = line.valueExpr;
  if (expr === null) {
    for (const token of line.format) {
      const { start, end } = token;
      const source: NonceSource | null =
        token.spec === "e" && token.arg !== null
          ? {
              kind: "format",
              name: token.arg,
              key: token.arg.toLowerCase(),
              start,
              end,
            }
          : null;
      parts.push({ start, end, source });
    }
  } else {
    const offset = value.value.length - expr.length;
    for (const reference of scanExpr(expr, "string").references) {
      const start = reference.start + offset;
      const end = reference.end + offset;
      const isFunction = reference.type === "function";
      if (
        isFunction &&
        ENV_FUNCTIONS.has(reference.name) &&
        reference.arg !== null
      ) {
        const source: NonceSource = {
          kind: reference.name as EnvFunction,
          name: reference.arg,
          key: reference.arg.toLowerCase(),
          start,
          end,
        };
        parts.push({ start, end, source });
      } else if (!(isFunction && WRAPPERS.has(reference.name))) {
        parts.push({ start, end, source: null });
      }
    }
  }
  return parts.toSorted((a, b) => a.start - b.start);
}

function readNonces(line: HeaderLine, value: Argument): CspNonce[] {
  const text = value.value;
  if (!/'nonce-/i.test(text)) return [];
  const parts = filledParts(line, value);
  const nonces: CspNonce[] = [];
  // The nonces and the parts both come in the order they stand, so one
  // pass over the parts serves every nonce of the value.
  let next = 0;
  for (const match of text.matchAll(NONCE)) {
    const start = match.index;
    const end = start + match[0].length;
    const from = start + NONCE_PREFIX;
    const to = end - 1;
    const sources: NonceSource[] = [];
    let other = false;
    while (next < parts.length && parts[next]!.start < from) next++;
    for (; next < parts.length && parts[next]!.start < to; next++) {
      const part = parts[next]!;
      if (part.end > to) continue;
      if (part.source) sources.push(part.source);
      else other = true;
    }
    const content = match[1] ?? "";
    nonces.push({
      start,
      end,
      content,
      sources,
      other,
      dynamic: sources.length > 0 || other || content.includes("%{"),
    });
  }
  return nonces;
}

const cspCache = new WeakMap<ConfigModel, CspLine[]>();

/**
 * Every `Header` line that sets a Content-Security-Policy (or the
 * report-only form), with its nonces. Lines whose value holds a template
 * tag are left out: their final text is not known.
 */
export function cspLines(model: ConfigModel): readonly CspLine[] {
  const known = cspCache.get(model);
  if (known) return known;
  const lines: CspLine[] = [];
  for (const directive of model.directives("Header")) {
    const line = model.headerLine(directive);
    if (!line || !line.setsValue || line.name === null) continue;
    if (!CSP_NAMES.has(line.name.toLowerCase())) continue;
    const value = line.value;
    if (!value || value.templated) continue;
    lines.push({ directive, line, value, nonces: readNonces(line, value) });
  }
  cspCache.set(model, lines);
  return lines;
}

const readerKind = (source: NonceSource): EnvReader["kind"] =>
  source.kind === "format" ? "header-format" : source.kind;

/**
 * The reader of the env model that stands for a nonce source: the first
 * one of the value with that kind and name. Looked up in a list that is
 * made once for the line, so a value with thousands of sources stays fast.
 */
function readerOf(
  model: ConfigModel,
  csp: CspLine,
  source: NonceSource,
): EnvReader | undefined {
  let readers = csp.readers;
  if (!readers) {
    readers = new Map();
    for (const reader of model.env.readersIn(csp.directive)) {
      if (reader.argument !== csp.value) continue;
      const key = `${reader.kind}:${reader.key}`;
      if (!readers.has(key)) readers.set(key, reader);
    }
    csp.readers = readers;
  }
  return readers.get(`${readerKind(source)}:${source.key}`);
}

const ownedCache = new WeakMap<ConfigModel, Set<EnvReader>>();

/**
 * The readers that `csp-nonce-unset-variable` answers for: every read of a
 * variable in a Content-Security-Policy value that also stands in a nonce
 * of that value.
 */
export function nonceReaders(model: ConfigModel): ReadonlySet<EnvReader> {
  const known = ownedCache.get(model);
  if (known) return known;
  const owned = new Set<EnvReader>();
  for (const csp of cspLines(model)) {
    const wanted = new Set<string>();
    for (const nonce of csp.nonces) {
      for (const source of nonce.sources) {
        wanted.add(`${readerKind(source)}:${source.key}`);
      }
    }
    if (wanted.size === 0) continue;
    for (const reader of model.env.readersIn(csp.directive)) {
      if (
        reader.argument === csp.value &&
        wanted.has(`${reader.kind}:${reader.key}`)
      ) {
        owned.add(reader);
      }
    }
  }
  ownedCache.set(model, owned);
  return owned;
}

// ---------------------------------------------------------------------------
// Setters that do not give the variable a value

/** True when a `SetEnvIf` regex is really an expression, which is the case `setenvif-expr-attribute` reports as an error. */
function looksLikeExpression(text: string): boolean {
  return (
    /%\{|==|!=|=~|!~|&&|\|\||\b(?:reqenv|req|env)\(/i.test(text) ||
    /^\s*-[A-Za-z]\b/.test(text) ||
    /^\s*(?:true|false)\s*$/i.test(text)
  );
}

/** `SetEnvIf Expr "..." VAR`: it tests a request header named Expr, so it never runs. */
function testsExprHeader(model: ConfigModel, setter: EnvSetter): boolean {
  if (setter.kind !== "SetEnvIf") return false;
  const line = model.setEnvIf(setter.directive);
  if (!line || line.family === "SetEnvIfExpr") return false;
  return (
    line.attribute?.arg !== null &&
    line.attribute?.value.toLowerCase() === "expr" &&
    line.regex !== null &&
    looksLikeExpression(line.regex.value)
  );
}

/** True when a line of the `SetEnvIf` family tests `UNIQUE_ID`. */
function readsUniqueId(model: ConfigModel, setter: EnvSetter): boolean {
  const line = model.setEnvIf(setter.directive);
  if (!line) return false;
  if (line.expression) {
    return envReadsInExpr(line.expression.value).some(
      (read) => read.name.toLowerCase() === "unique_id",
    );
  }
  return line.attribute?.value.toLowerCase() === "unique_id";
}

/**
 * A server-level `SetEnvIf` that copies `UNIQUE_ID` while mod_setenvif is
 * loaded before mod_unique_id: the id does not exist yet, so the copy is
 * empty.
 */
function copiesEmptyUniqueId(model: ConfigModel, setter: EnvSetter): boolean {
  return (
    setter.kind === "SetEnvIf" &&
    setter.serverLevel &&
    readsUniqueId(model, setter) &&
    model.modules.loadOrder("unique_id_module", "setenvif_module") === "second"
  );
}

/**
 * Why the lines that set a variable for this reader leave it without a
 * value; null when at least one of them works.
 */
function deadSetters(
  model: ConfigModel,
  resolution: EnvResolution,
): "expr-header" | "empty-unique-id" | "removed" | null {
  if (resolution.status !== "set") return null;
  // "SetEnv X 1" and then "UnsetEnv X". UnsetEnv leaves the values of
  // SetEnvIf and RewriteRule alone, and the model knows that.
  if (resolution.removed === "yes") return "removed";
  const setters = resolution.visible.map((match) => match.setter);
  if (setters.length === 0) return null;
  if (setters.every((setter) => testsExprHeader(model, setter))) {
    return "expr-header";
  }
  const dead = setters.every(
    (setter) =>
      testsExprHeader(model, setter) || copiesEmptyUniqueId(model, setter),
  );
  return dead ? "empty-unique-id" : null;
}

/**
 * True when the line's own `expr=` condition reads the variable, as in
 * `"expr=-n reqenv('VAR')"`. Like `env=VAR`, it keeps the header away when
 * the variable is missing.
 */
function testedByCondition(line: HeaderLine, key: string): boolean {
  return (
    line.exprCondition !== null &&
    envReadsInExpr(line.exprCondition).some(
      (read) => read.name.toLowerCase() === key,
    )
  );
}

// ---------------------------------------------------------------------------
// Where a variable's value comes from

/**
 * True when the variable is `UNIQUE_ID`, or every line that sets it only
 * copies or hashes `UNIQUE_ID`.
 */
function comesFromUniqueId(
  model: ConfigModel,
  name: string,
  seen: Set<string> = new Set(),
): boolean {
  const key = name.toLowerCase();
  if (key === "unique_id") return true;
  if (seen.has(key)) return false;
  seen.add(key);
  const setters = model.env.settersOf(name).filter((setter) => !setter.unset);
  if (setters.length === 0) return false;
  return setters.every((setter) => {
    if (setter.value === null) return false;
    if (setter.kind === "RewriteRule") {
      // Fixed text around the copy adds nothing an attacker does not know.
      const copies = [...setter.value.matchAll(/%\{ENV:([^{}]+)\}/gi)];
      const rest = setter.value.replace(/%\{ENV:[^{}]+\}/gi, "");
      return (
        copies.length > 0 &&
        !/[%$]/.test(rest) &&
        copies.every((copy) => comesFromUniqueId(model, copy[1]!, seen))
      );
    }
    if (setter.kind !== "SetEnvIf") return false;
    if (!/\$\d/.test(setter.value)) return false;
    if (setter.value.replace(/\$\d/g, "").includes("$")) return false;
    const line = model.setEnvIf(setter.directive);
    if (!line) return false;
    if (line.expression) {
      if (line.expression.templated) return false;
      const { references } = scanExpr(line.expression.value);
      let reads = 0;
      for (const reference of references) {
        if (reference.type !== "function") return false;
        if (ENV_FUNCTIONS.has(reference.name) && reference.arg !== null) {
          if (!comesFromUniqueId(model, reference.arg, seen)) return false;
          reads++;
        } else if (!WRAPPERS.has(reference.name)) {
          return false;
        }
      }
      return reads > 0;
    }
    return (
      line.attribute?.kind === "name" &&
      line.attribute.arg !== null &&
      comesFromUniqueId(model, line.attribute.value, seen)
    );
  });
}

/**
 * True when the variable is `UNIQUE_ID`, or some line hands the id on
 * without a function around it. A hash of the id never holds "@"; a copy
 * does when the id does.
 */
function copiedAsIs(
  model: ConfigModel,
  name: string,
  seen: Set<string> = new Set(),
): boolean {
  const key = name.toLowerCase();
  if (key === "unique_id") return true;
  if (seen.has(key)) return false;
  seen.add(key);
  return model.env.settersOf(name).some((setter) => {
    if (setter.unset || setter.value === null) return false;
    if (setter.kind === "RewriteRule") {
      return [...setter.value.matchAll(/%\{ENV:([^{}]+)\}/gi)].some((copy) =>
        copiedAsIs(model, copy[1]!, seen),
      );
    }
    if (setter.kind !== "SetEnvIf") return false;
    const line = model.setEnvIf(setter.directive);
    if (!line) return false;
    if (line.expression) {
      const { references } = scanExpr(line.expression.value);
      return references.every(
        (reference) =>
          reference.type === "function" &&
          ENV_FUNCTIONS.has(reference.name) &&
          reference.arg !== null &&
          copiedAsIs(model, reference.arg, seen),
      );
    }
    return (
      line.attribute?.kind === "name" &&
      line.attribute.arg !== null &&
      copiedAsIs(model, line.attribute.value, seen)
    );
  });
}

/** True when a line takes the variable from the request, so an application in front may have sent it. */
function takenFromRequest(model: ConfigModel, setter: EnvSetter): boolean {
  if (setter.kind === "RewriteRule") {
    return /%\{HTTP[:_]/i.test(setter.value ?? "");
  }
  if (setter.kind !== "SetEnvIf") return false;
  const line = model.setEnvIf(setter.directive);
  if (!line) return false;
  if (line.expression) {
    return scanExpr(line.expression.value).references.some((reference) =>
      reference.type === "function"
        ? /^(?:req|http|req_novary|resp)$/.test(reference.name)
        : /^HTTP_/i.test(reference.name),
    );
  }
  const attribute = line.attribute;
  if (!attribute || attribute.kind === "special") return false;
  if (attribute.kind !== "name") return true;
  // A plain name is a request header unless the file uses it as a variable.
  return (
    attribute.value.toLowerCase() !== "unique_id" &&
    model.env.settersOf(attribute.value).length === 0
  );
}

// ---------------------------------------------------------------------------
// Can something other than a plain file make the page?

/** Handler names that serve nothing a nonce could be written into. */
const INERT_HANDLERS = new Set([
  "none",
  "default-handler",
  "server-status",
  "server-info",
  "balancer-manager",
  "ldap-status",
  "send-as-is",
  "type-map",
  "imap-file",
  "heartbeat",
]);

/** Directives that hand the request to a program, a backend or a filter that can write into the page. */
const PAGE_MAKERS = [
  "ProxyPass",
  "ProxyPassMatch",
  "BalancerMember",
  "ScriptAlias",
  "ScriptAliasMatch",
  "Action",
  "Script",
  "FcgidWrapper",
  "WSGIScriptAlias",
  "WSGIScriptAliasMatch",
  "JkMount",
  "LuaMapHandler",
  "LuaOutputFilter",
  "ExtFilterDefine",
  "OutputSed",
  "php_value",
  "php_flag",
  "php_admin_value",
  "php_admin_flag",
];

/** Every directive name `makesPage` looks at. */
const PAGE_MAKER_NAMES = [
  ...PAGE_MAKERS,
  "SetHandler",
  "AddHandler",
  "SetOutputFilter",
  "AddOutputFilter",
  "AddOutputFilterByType",
  "XBitHack",
  "Options",
  "RewriteRule",
  "AddType",
];

const hasIncludesFilter = (words: string): boolean =>
  words.split(";").some((word) => word.trim().toLowerCase() === "includes");

/** True when one directive can make the page come from something other than a plain file. */
function makesPage(model: ConfigModel, directive: Directive): boolean {
  const first = directive.args[0];
  switch (directive.name.toLowerCase()) {
    case "sethandler":
    case "addhandler":
      return (
        first !== undefined && !INERT_HANDLERS.has(first.value.toLowerCase())
      );
    case "setoutputfilter":
    case "addoutputfilter":
    case "addoutputfilterbytype":
      return (
        first !== undefined &&
        (first.templated || hasIncludesFilter(first.value))
      );
    case "addtype":
      // The old way to hand files to mod_php: "AddType application/x-httpd-php .php".
      return first !== undefined && /x-httpd/i.test(first.value);
    case "xbithack":
      return first !== undefined && !/^off$/i.test(first.value);
    case "options":
      return directive.args.some((arg) =>
        /^\+?(?:ExecCGI|All)$/i.test(arg.value),
      );
    case "rewriterule": {
      const rule = model.rewriteRule(directive);
      return rule !== null && (rule.hasFlag("P") || rule.hasFlag("H"));
    }
    default:
      return true;
  }
}

const foreignCache = new WeakMap<ConfigModel, boolean>();

/**
 * True when the file uses a module the catalog does not know (PHP,
 * mod_wsgi, Passenger ...). Such a module can serve pages in ways no
 * directive here shows.
 */
function usesForeignModule(model: ConfigModel): boolean {
  let foreign = foreignCache.get(model);
  if (foreign === undefined) {
    foreign = model.modules.loadLines.some(
      (line) => line.module === undefined && line.active !== "no",
    );
    if (!foreign) {
      for (const node of model.nodes) {
        if (node.type === "template" || node.type === "comment") continue;
        if (model.catalog.definitions(node.name).length === 0) {
          foreign = true;
          break;
        }
      }
    }
    foreignCache.set(model, foreign);
  }
  return foreign;
}

const makersCache = new WeakMap<ConfigModel, Directive[]>();

/** Every directive of the file that can make a page come from something other than a plain file. */
function pageMakers(model: ConfigModel): readonly Directive[] {
  let makers = makersCache.get(model);
  if (!makers) {
    makers = model
      .directives(...PAGE_MAKER_NAMES)
      .filter((directive) => makesPage(model, directive));
    makersCache.set(model, makers);
  }
  return makers;
}

/**
 * True when, for the requests a `Header` line sees, the page can come from
 * a server-side include, a script or a backend. Sections that may or may
 * not match the same requests count: the answer is "cannot rule it out".
 */
function pageCanBeMade(model: ConfigModel, header: Directive): boolean {
  let answers = pageCache.get(model);
  if (!answers) {
    answers = new Map();
    pageCache.set(model, answers);
  }
  let answer = answers.get(header);
  if (answer === undefined) {
    answer =
      model.env.opaqueSetters.length > 0 ||
      hasFilledInLines(model) ||
      model.context(header).inProxy ||
      usesForeignModule(model) ||
      macroMayBring(model, header, ...PAGE_MAKER_NAMES) ||
      pageMakers(model).some(
        (directive) => !apart(model.scopeRelation(directive, header)),
      );
    answers.set(header, answer);
  }
  return answer;
}

/** The answers of `pageCanBeMade`: a policy with many nonces asks once for its line. */
const pageCache = new WeakMap<ConfigModel, Map<Directive, boolean>>();

// ---------------------------------------------------------------------------
// The two tables of mod_headers

interface TableLine {
  directive: Directive;
  line: HeaderLine;
  /** The header name in lower case. */
  key: string;
  name: string;
  table: "onsuccess" | "always";
  context: NodeContext;
}

const tableCache = new WeakMap<ConfigModel, Map<string, TableLine[]>>();

const unsure = (argument: Argument | null): boolean =>
  argument !== null &&
  (argument.templated || (argument.variables?.length ?? 0) > 0);

/**
 * The `Header` lines whose table, action and name are known, by header
 * name. Lines with `early` are left out: they run in a pass of their own.
 */
function tableLines(model: ConfigModel): Map<string, TableLine[]> {
  const known = tableCache.get(model);
  if (known) return known;
  const byName = new Map<string, TableLine[]>();
  for (const directive of model.directives("Header")) {
    const line = model.headerLine(directive);
    if (!line || line.table === null || line.early) continue;
    if (line.action === null || line.name === null || line.name === "") {
      continue;
    }
    if ([line.tableArg, line.actionArg, line.nameArg].some(unsure)) continue;
    if (unsure(line.clause)) continue;
    const key = line.name.toLowerCase();
    const entry: TableLine = {
      directive,
      line,
      key,
      name: line.name,
      table: line.table,
      context: model.context(directive),
    };
    const list = byName.get(key);
    if (list) list.push(entry);
    else byName.set(key, [entry]);
  }
  tableCache.set(model, byName);
  return byName;
}

const hostCache = new WeakMap<
  readonly TableLine[],
  Map<Section | null, TableLine[]>
>();

function linesByHost(
  lines: readonly TableLine[],
): Map<Section | null, TableLine[]> {
  let byHost = hostCache.get(lines);
  if (!byHost) {
    byHost = new Map();
    for (const line of lines) {
      const list = byHost.get(line.context.virtualHost);
      if (list) list.push(line);
      else byHost.set(line.context.virtualHost, [line]);
    }
    hostCache.set(lines, byHost);
  }
  return byHost;
}

/**
 * The lines of `lines` that can stand above `entry` or beside it: those of
 * its own virtual host and those of the main server, in file order. A line
 * of another virtual host never serves the same request, and asking about
 * each of them makes a file with thousands of virtual hosts slow. With
 * `below`, an entry of the main server also gets the lines of every virtual
 * host, which it covers.
 */
function near(
  lines: readonly TableLine[],
  entry: TableLine,
  below = false,
): readonly TableLine[] {
  const host = entry.context.virtualHost;
  if (host === null && below) return lines;
  const byHost = linesByHost(lines);
  const main = byHost.get(null) ?? [];
  if (host === null) return main;
  const own = byHost.get(host) ?? [];
  if (main.length === 0) return own;
  if (own.length === 0) return main;
  return [...main, ...own].toSorted(
    (a, b) => a.directive.range.start.offset - b.directive.range.start.offset,
  );
}

const directiveCache = new WeakMap<
  readonly TableLine[],
  Map<Directive, TableLine>
>();

/** Below this many lines, comparing with each one is as cheap as a lookup. */
const FEW_LINES = 8;

/**
 * The lines of `near(lines, entry, below)` without those in a `<Directory>`
 * that stands beside the one of `entry`: they never serve the same request.
 * For a header that thousands of sections set, this keeps a rule from
 * comparing every section with every other one. The model's index of
 * folders gives the answer. In file order.
 */
function nearby(
  model: ConfigModel,
  lines: readonly TableLine[],
  entry: TableLine,
  below = false,
): readonly TableLine[] {
  const all = near(lines, entry, below);
  const top = entry.context.directories[0];
  if (all.length <= FEW_LINES || !top?.plainDirectory || top.path === null) {
    return all;
  }
  let byDirective = directiveCache.get(lines);
  if (!byDirective) {
    byDirective = new Map(lines.map((line) => [line.directive, line]));
    directiveCache.set(lines, byDirective);
  }
  const host = entry.context.virtualHost;
  const servers =
    host !== null ? [null, host] : below ? linesByHost(lines).keys() : [null];
  const found: TableLine[] = [];
  for (const server of servers) {
    const around = model.scope.directivesNear(entry.context, server, "Header");
    for (const directive of around) {
      const line = byDirective.get(directive);
      if (line) found.push(line);
    }
  }
  return found.toSorted(
    (a, b) => a.directive.range.start.offset - b.directive.range.start.offset,
  );
}

/**
 * True when some request certainly gets both lines: they share a section,
 * or the place of one lies inside the place of the other. Asked both ways,
 * because a line at server level covers a `<Location>` of its server while
 * the reverse question has no sure answer.
 */
function surelyMeet(model: ConfigModel, a: Directive, b: Directive): boolean {
  const relation = model.scopeRelation(a, b);
  return (
    relation === "same" ||
    relation === "enclosing" ||
    relation === "enclosed" ||
    model.scopeRelation(b, a) === "enclosing"
  );
}

const comesBefore = (a: TableLine, b: TableLine): boolean =>
  a.directive.range.start.offset < b.directive.range.start.offset;

/**
 * True when two lines stand in read-time conditions that cannot both hold,
 * such as `<IfDefine X>` and `<IfDefine !X>`.
 */
function neverTogether(a: TableLine, b: TableLine): boolean {
  return a.context.conditionals.some((first) =>
    b.context.conditionals.some((second) => {
      if (first.section === second.section || first.which !== second.which) {
        return false;
      }
      if (first.which === "IfVersion") {
        return first.section.rawArgs !== second.section.rawArgs;
      }
      return (
        first.test !== null &&
        first.test === second.test &&
        first.negated !== second.negated
      );
    }),
  );
}

/** The `env=` or `expr=` condition of a line, as written; empty when it has none. */
const conditionOf = (entry: TableLine): string =>
  entry.line.clause?.value ?? "";

/** Headers that normally have several values, so a second one is no mistake. */
const MULTI_VALUED = new Set(["set-cookie", "link", "vary"]);

const adds = (entry: TableLine): boolean =>
  entry.line.action === "add" ||
  entry.line.action === "append" ||
  entry.line.action === "merge";

/** True when an `unset` of the same table removes what `setter` wrote: it runs later and for the same requests. */
function undoneBy(
  model: ConfigModel,
  setter: TableLine,
  lines: readonly TableLine[],
): boolean {
  return nearby(model, lines, setter).some((other) => {
    if (other.line.action !== "unset" || other.table !== setter.table) {
      return false;
    }
    const relation = model.scopeRelation(other.directive, setter.directive);
    if (relation === "same") return comesBefore(setter, other);
    return relation === "enclosed" || relation === "unknown";
  });
}

const SECURITY_HEADERS = new Set([
  "strict-transport-security",
  "x-frame-options",
  "x-content-type-options",
  "content-security-policy",
  "referrer-policy",
  "permissions-policy",
  "cross-origin-opener-policy",
  "cross-origin-resource-policy",
  "cross-origin-embedder-policy",
]);

/** True when a policy's text is not final, so it may hold a per-request nonce that cannot be seen. */
function mayHoldNonce(line: HeaderLine): boolean {
  const value = line.value;
  return (
    value === null ||
    unsure(value) ||
    value.value.includes("{{") ||
    value.value.includes("${")
  );
}

/** The text from the start of the line to the directive, when it is only spaces and tabs. */
function indentOf(text: string, directive: Directive): string | null {
  const offset = directive.range.start.offset;
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  const indent = text.slice(lineStart, offset);
  return /^[ \t]*$/.test(indent) ? indent : null;
}

const insertAt = (
  position: Range["start"],
  newText: string,
): Fix["edits"][number] => ({
  range: { start: position, end: position },
  newText,
});

// ---------------------------------------------------------------------------
// The rules

const FRESH_NONCE =
  "Use a new nonce for each response, or a hash such as 'sha256-...' for fixed scripts.";

const cspNonceStatic: Rule = {
  meta: {
    id: "csp-nonce-static",
    severity: "warning",
    description:
      "A Content-Security-Policy nonce is fixed text, so every response carries the same one.",
    url: HEADER_URL,
  },
  check({ model, report }) {
    for (const csp of cspLines(model)) {
      // The same nonce written twice in a policy is one finding.
      const seen = new Set<string>();
      for (const nonce of csp.nonces) {
        if (nonce.dynamic || nonce.content === "") continue;
        if (seen.has(nonce.content)) continue;
        seen.add(nonce.content);
        // A tag of a template that was not recognised as one: its value is not known.
        if (nonce.content.includes("{{")) continue;
        const fromDefine = nonce.content.includes("${");
        if (fromDefine) {
          const { text, unresolved } = model.defines.expand(
            nonce.content,
            csp.directive,
          );
          // The Define may hold "%{VAR}e", and in a fragment it may stand in another file.
          if (text.includes("%{")) continue;
          if (unresolved.length > 0 && !seesWholeConfig(model)) continue;
        }
        report({
          at: model.rangeIn(csp.value, nonce.start, nonce.end),
          message: fromDefine
            ? `The server fills in this nonce once, when it starts, so every response carries the same one and an attacker can reuse it. ${FRESH_NONCE}`
            : `This nonce is fixed text, so every response carries the same one and an attacker can reuse it. ${FRESH_NONCE}`,
        });
      }
    }
  },
};

/** What the browser gets in place of the nonce when the variable is missing. */
const emptyNonce = (source: NonceSource): string =>
  source.kind === "format" ? "'nonce-(null)'" : "an empty nonce";

const BLOCKED = "browsers block the scripts that need it";

// Severity: a nonce without a value stops every script of the page that needs
// it, so each case that is certain is an error, whatever the reason. It is
// information where only some requests are hit, where the value may come from
// the environment the server starts with, and in a file that is only a part
// of a configuration.
const cspNonceUnsetVariable: Rule = {
  meta: {
    id: "csp-nonce-unset-variable",
    severity: "error",
    description:
      "A Content-Security-Policy nonce reads a variable that is unset or empty when the header is built.",
    url: HEADER_URL,
  },
  check({ model, options, report }) {
    const filledIn = hasFilledInLines(model);
    const fragment: Severity | undefined = seesWholeConfig(model)
      ? undefined
      : "information";
    for (const csp of cspLines(model)) {
      const done = new Set<string>();
      for (const nonce of csp.nonces) {
        for (const source of nonce.sources) {
          if (done.has(source.key) || hasPlaceholder(source.name)) continue;
          done.add(source.key);
          const reader = readerOf(model, csp, source);
          // With "env=VAR" on the line the header is not sent at all when VAR is missing.
          if (!reader || reader.guarded || isEarlyRead(reader)) continue;
          if (testedByCondition(csp.line, source.key)) continue;
          const resolution = model.env.resolve(reader);
          const at = model.rangeIn(csp.value, source.start, source.end);
          const name = source.name;
          const result = emptyNonce(source);

          const reportPartly = (setter: EnvSetter): void =>
            report({
              at,
              severity: "information",
              message: `${name} is only set inside ${placeOf(setter)}, so for other requests the policy has ${result} and ${BLOCKED}. Set ${name} for every request that gets this header.`,
            });

          // A macro body or a filled-in line may set the variable here.
          const hidden = filledIn || resolution.macro !== "no";

          if (resolution.status === "never-set") {
            if (hidden) continue;
            if (reader.osFallback) {
              if (
                resolution.passEnv ||
                resolution.startup ||
                options.knownDefines?.includes(name)
              ) {
                continue;
              }
              report({
                at,
                severity: "information",
                message: `No directive sets ${name}, so the policy has ${result} unless ${name} is in the environment the server starts with. Such a value is the same on every response; set a new one for each request.`,
              });
              continue;
            }
            const missing = missingAutoVariable(model, reader, resolution);
            if (resolution.auto && missing === null) continue;
            const skipped = skippedSetter(model, name);
            const place = seesWholeConfig(model)
              ? "this configuration"
              : "this file";
            // Measured on httpd 2.4.67: a variable that lines only remove
            // reads as "(null)", exactly like a name that no line has.
            const onlyRemoved = resolution.unsetters.length > 0;
            const nothing = skipped
              ? `The only line that sets ${name} is ${describeSkipped(skipped)}`
              : onlyRemoved
                ? `Nothing in ${place} sets ${name}; the lines that name it only remove it`
                : `Nothing in ${place} sets ${name}`;
            report({
              at,
              severity: fragment,
              message: `${missing?.why ?? nothing}${soOrUnless(model)}the policy has ${result} and ${BLOCKED}. ${missing?.remedy ?? `Set ${name} for these requests.`}`,
            });
          } else if (resolution.status === "out-of-scope") {
            if (hidden) continue;
            const first = resolution.setters[0]!;
            // What the main server configures also runs for every virtual
            // host, so the header is right in the one that sets the variable.
            if (
              reader.context.virtualHost === null &&
              resolution.setters.every(
                (match) => match.scope === "other-virtual-host",
              )
            ) {
              reportPartly(first.setter);
              continue;
            }
            const inherited = first.scope === "not-inherited";
            const why = inherited
              ? `${name} is set by a RewriteRule of the main server (line ${lineOf(first.setter.directive)}), which a virtual host does not run`
              : `${name} is only set inside ${placeOf(first.setter)}, which does not cover this line`;
            const remedy = inherited
              ? `Set ${name} in the virtual host, or add "RewriteOptions Inherit" there.`
              : `Set ${name} in a place that covers this line.`;
            report({
              at,
              severity: fragment,
              message: `${why}${soOrUnless(model)}the policy here has ${result} and ${BLOCKED}. ${remedy}`,
            });
          } else if (resolution.status === "partly") {
            reportPartly(resolution.visible[0]!.setter);
          } else {
            const dead = deadSetters(model, resolution);
            const line = resolution.visible[0]
              ? lineOf(resolution.visible[0].setter.directive)
              : 0;
            if (dead === "expr-header") {
              report({
                at,
                severity: fragment,
                message: `The only line that sets ${name} is "SetEnvIf Expr" on line ${line}, which tests a request header named Expr, so ${name} stays unset and the policy has ${result}. Use SetEnvIfExpr on that line.`,
              });
            } else if (dead === "removed") {
              if (hidden) continue;
              const remover = resolution.unsetters.findLast(
                ({ setter, scope }) =>
                  setter.removes === "mod-env" &&
                  (scope === "same" || scope === "enclosing"),
              );
              report({
                at,
                severity: fragment,
                message: `${name} is set on line ${line} and removed again${
                  remover ? ` on line ${lineOf(remover.setter.directive)}` : ""
                }${soOrUnless(model)}the policy has ${result} and ${BLOCKED}. Take out the line that removes it.`,
              });
            } else if (dead === "empty-unique-id") {
              report({
                at,
                severity: fragment,
                message: `Line ${line} copies UNIQUE_ID into ${name}, but mod_setenvif is loaded before mod_unique_id, so the id does not exist yet and ${name} stays empty. Set ${name} inside a <Directory>, or with "RewriteRule ^ - [E=${name}:%{ENV:UNIQUE_ID}]".`,
              });
            }
          }
        }
      }
    }
  },
};

const INLINE_DIRECTIVES = new Set([
  "script-src",
  "script-src-elem",
  "style-src",
  "style-src-elem",
  "default-src",
]);

const cspUnsafeInlineWithNonce: Rule = {
  meta: {
    id: "csp-unsafe-inline-with-nonce",
    severity: "information",
    description:
      "One Content-Security-Policy directive lists both 'unsafe-inline' and a nonce or hash, and browsers then ignore 'unsafe-inline'.",
    url: HEADER_URL,
  },
  check({ model, report }) {
    for (const csp of cspLines(model)) {
      const text = csp.value.value;
      const policyStart =
        csp.line.valueExpr === null
          ? 0
          : text.length - csp.line.valueExpr.length;
      let segmentStart = policyStart;
      // A comma ends a policy, and with it the directive.
      for (const segment of text.slice(policyStart).split(/[;,]/)) {
        const start = segmentStart;
        segmentStart += segment.length + 1;
        // A ${...} can bring a ";" with it, so the directive may end before the nonce.
        if (segment.includes("${")) continue;
        const words = [...segment.matchAll(/\S+/g)];
        const directive = words[0]?.[0].toLowerCase();
        if (!directive || !INLINE_DIRECTIVES.has(directive)) continue;
        const unsafe = words.find(
          (word) => word[0].toLowerCase() === "'unsafe-inline'",
        );
        const strict = words.some((word) =>
          /^'(?:nonce|sha256|sha384|sha512)-/i.test(word[0]),
        );
        if (!unsafe || !strict) continue;
        const from = start + unsafe.index;
        report({
          at: model.rangeIn(csp.value, from, from + unsafe[0].length),
          message: `Browsers ignore 'unsafe-inline' in ${directive} when a nonce or hash stands next to it, so inline code without the nonce or hash is blocked. Keep it only as a fallback for very old browsers.`,
        });
      }
    }
  },
};

/**
 * True when every variable of the nonce has a value at this line. When one
 * has not, `csp-nonce-unset-variable` reports that and the other nonce
 * rules keep quiet.
 */
function sourcesAreSet(
  model: ConfigModel,
  csp: CspLine,
  nonce: CspNonce,
): boolean {
  // Answered once for each variable of the line: a policy can repeat one
  // nonce thousands of times.
  const answers = (csp.sourceIsSet ??= new Map());
  return nonce.sources.every((source) => {
    const key = `${readerKind(source)}:${source.key}`;
    let answer = answers.get(key);
    if (answer === undefined) {
      answer = sourceIsSet(model, csp, source);
      answers.set(key, answer);
    }
    return answer;
  });
}

function sourceIsSet(
  model: ConfigModel,
  csp: CspLine,
  source: NonceSource,
): boolean {
  if (hasPlaceholder(source.name)) return false;
  const reader = readerOf(model, csp, source);
  if (!reader) return false;
  const resolution = model.env.resolve(reader);
  const { status } = resolution;
  if (deadSetters(model, resolution) !== null) return false;
  // A CGI variable is missing for static files: env-cgi-variable-not-set says so.
  if (status === "auto") return resolution.auto?.variable.source !== "cgi";
  return status === "set" || status === "partly";
}

const notInPageCache = new WeakMap<ConfigModel, Map<string, boolean>>();

/**
 * True when nothing in the configuration can put the value of a nonce into
 * the page: `csp-nonce-not-in-page` reports it. The rule about UNIQUE_ID
 * asks too, and leaves such a nonce to that finding.
 */
function isNotInPage(
  model: ConfigModel,
  csp: CspLine,
  nonce: CspNonce,
): boolean {
  // The filter or the backend may be configured in a file that is not open.
  if (!seesWholeConfig(model)) return false;
  if (nonce.other || nonce.sources.length === 0) return false;
  if (!sourcesAreSet(model, csp, nonce)) return false;
  let answers = notInPageCache.get(model);
  if (!answers) {
    answers = new Map();
    notInPageCache.set(model, answers);
  }
  // Answered once for each variable: a long file repeats the same few names.
  const reachesPage = (name: string): boolean => {
    const key = name.toLowerCase();
    let answer = answers.get(key);
    if (answer === undefined) {
      answer =
        // A value that arrives with the request was made by an application that can also write it into the page.
        model.env
          .settersOf(name)
          .some((setter) => takenFromRequest(model, setter)) ||
        // RequestHeader hands the value to a backend.
        model.env
          .readersOf(name)
          .some(
            (reader) =>
              reader.node.type === "directive" &&
              reader.node.name.toLowerCase() === "requestheader",
          );
      answers.set(key, answer);
    }
    return answer;
  };
  if (nonce.sources.some((source) => reachesPage(source.name))) return false;
  return !pageCanBeMade(model, csp.directive);
}

const cspNoncePredictable: Rule = {
  meta: {
    id: "csp-nonce-predictable",
    severity: "information",
    description:
      "A Content-Security-Policy nonce is taken from UNIQUE_ID, which is unique but can be guessed.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_unique_id.html",
  },
  check({ model, options, report }) {
    // Without the module the id is not there at all; csp-nonce-unset-variable says so.
    if (model.modules.isLoaded("unique_id_module") === "no") return;
    const notInPageOn = options.rules?.["csp-nonce-not-in-page"] !== "off";
    const oldAlphabet = model.serverVersion.atLeast("2.4.47") === "no";
    // Answered once for each variable: a long file repeats the same few names.
    const answers = new Map<string, boolean>();
    const fromUniqueId = (name: string): boolean => {
      const key = name.toLowerCase();
      let answer = answers.get(key);
      if (answer === undefined) {
        answer = comesFromUniqueId(model, name);
        answers.set(key, answer);
      }
      return answer;
    };
    for (const csp of cspLines(model)) {
      // A policy often repeats its nonce for scripts and styles. One report a line is enough.
      const nonce = csp.nonces.find(
        (candidate) =>
          !candidate.other &&
          candidate.sources.length > 0 &&
          sourcesAreSet(model, csp, candidate) &&
          candidate.sources.every((source) => fromUniqueId(source.name)) &&
          // A nonce that cannot reach the page has that finding, and only that one.
          !(notInPageOn && isNotInPage(model, csp, candidate)),
      );
      if (nonce) {
        const first = nonce.sources[0]!;
        const last = nonce.sources.at(-1)!;
        const remedy =
          "Let the application create a random nonce, or use hashes.";
        // Up to 2.4.46 the id was written with "@" as one of its 64 characters.
        const withAt =
          oldAlphabet &&
          nonce.sources.every((source) => source.kind === "format") &&
          nonce.sources.some((source) => copiedAsIs(model, source.name));
        report({
          at: model.rangeIn(csp.value, first.start, last.end),
          severity: withAt ? "warning" : undefined,
          message: withAt
            ? `This nonce comes from UNIQUE_ID, which can be guessed, and before httpd 2.4.47 the id can hold "@", which browsers refuse in a nonce. ${remedy}`
            : `This nonce comes from UNIQUE_ID, which is unique but can be guessed: it is made of the time, ten bytes that a server process picks once, a counter and a connection number. ${remedy}`,
        });
      }
    }
  },
};

const cspNonceNotInPage: Rule = {
  meta: {
    id: "csp-nonce-not-in-page",
    severity: "information",
    description:
      "A per-request nonce is sent in the header, but nothing in the configuration can put the same value into the page.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_include.html",
  },
  // Information, although a nonce that matches nothing is as bad as an unset
  // one: that no line can fill in the page is a conclusion from what is not
  // here, and a .htaccess file is one thing this rule cannot see.
  check({ model, report }) {
    if (!seesWholeConfig(model)) return;
    for (const csp of cspLines(model)) {
      const reported = new Set<string>();
      for (const nonce of csp.nonces) {
        if (reported.has(nonce.content.toLowerCase())) continue;
        if (!isNotInPage(model, csp, nonce)) continue;
        reported.add(nonce.content.toLowerCase());
        report({
          at: model.rangeIn(csp.value, nonce.start, nonce.end),
          message: `No SSI filter, script or backend here can put ${nonce.sources[0]!.name} into the page. If nothing else does, the nonce in the HTML cannot match and browsers block the scripts. Let the application that makes the page set the nonce, or use hashes.`,
        });
      }
    }
  },
};

const headerSetAndAlwaysDuplicate: Rule = {
  meta: {
    id: "header-set-and-always-duplicate",
    severity: "warning",
    description:
      'The same header is set both with "Header" and with "Header always", so normal responses carry it twice.',
    url: HEADER_URL,
  },
  check({ model, report }) {
    for (const [key, lines] of tableLines(model)) {
      // setifempty is left out: it is the usual way to add a header only when a backend sent none.
      const setters = lines.filter(
        (entry) => entry.line.setsValue && entry.line.action !== "setifempty",
      );
      if (
        !setters.some((entry) => entry.table === "onsuccess") ||
        !setters.some((entry) => entry.table === "always")
      ) {
        continue;
      }
      const unsets = lines.filter((entry) => entry.line.action === "unset");
      const undone = new Map<TableLine, boolean>();
      const isUndone = (entry: TableLine): boolean => {
        let answer = undone.get(entry);
        if (answer === undefined) {
          answer = undoneBy(model, entry, unsets);
          undone.set(entry, answer);
        }
        return answer;
      };
      const makesPair = (first: TableLine, second: TableLine): boolean =>
        surelyMeet(model, first.directive, second.directive) &&
        !neverTogether(first, second) &&
        conditionOf(first) === conditionOf(second) &&
        !(MULTI_VALUED.has(key) && (adds(first) || adds(second))) &&
        !isUndone(first) &&
        !isUndone(second);
      const effect = key.startsWith("content-security-policy")
        ? "so normal responses carry it twice and browsers enforce both policies"
        : "so normal responses carry it twice";
      const inTable = {
        always: setters.filter((entry) => entry.table === "always"),
        onsuccess: setters.filter((entry) => entry.table === "onsuccess"),
      };
      // Each line is reported once, with the first line of the other table before it.
      for (const later of setters) {
        const others =
          later.table === "always" ? inTable.onsuccess : inTable.always;
        for (const earlier of nearby(model, others, later, true)) {
          if (!comesBefore(earlier, later)) break;
          const [first, second] =
            later.table === "always" ? [earlier, later] : [later, earlier];
          if (!makesPair(first, second)) continue;
          report({
            at: later.line.nameArg!.range,
            message: `${later.name} is set with "Header" on line ${lineOf(first.directive)} and with "Header always" on line ${lineOf(second.directive)}, ${effect}. Keep the "always" line and put "Header onsuccess unset ${later.name}" before it.`,
          });
          break;
        }
      }
    }
  },
};

const headerTableMismatch: Rule = {
  meta: {
    id: "header-table-mismatch",
    severity: "warning",
    description:
      'A "Header unset" or "Header edit" misses the header, because only one of the two lines has "always".',
    url: HEADER_URL,
  },
  check({ model, report }) {
    // A filled-in line may set the header in the table this line works on.
    if (hasFilledInLines(model)) return;
    for (const [, lines] of tableLines(model)) {
      const setters = lines.filter((entry) => entry.line.setsValue);
      if (setters.length === 0) continue;
      const settersOf = {
        always: setters.filter((entry) => entry.table === "always"),
        onsuccess: setters.filter((entry) => entry.table === "onsuccess"),
      };
      for (const entry of lines) {
        const { action, tableArg, actionArg } = entry.line;
        if (action !== "unset" && action !== "edit" && action !== "edit*") {
          continue;
        }
        // "Header onsuccess unset X" before "Header always set X" is the way to drop a backend's copy.
        if (entry.table === "onsuccess" && tableArg !== null) continue;
        // So may a Header line of a macro that is used here.
        if (macroMayBring(model, entry.directive, "Header")) continue;
        const sameTable = nearby(model, settersOf[entry.table], entry).some(
          (setter) =>
            !apart(model.scopeRelation(setter.directive, entry.directive)),
        );
        if (sameTable) continue;
        const otherTable = entry.table === "always" ? "onsuccess" : "always";
        const setter = nearby(model, settersOf[otherTable], entry).find(
          (candidate) => {
            if (neverTogether(candidate, entry)) return false;
            const relation = model.scopeRelation(
              candidate.directive,
              entry.directive,
            );
            // A line that comes before the setter is meant for a copy from somewhere else.
            return (
              relation === "enclosing" ||
              (relation === "same" && comesBefore(candidate, entry))
            );
          },
        );
        if (!setter || !actionArg) continue;
        const where = `line ${lineOf(setter.directive)}`;
        // The server keeps the headers of the two forms apart.
        const does = action === "unset" ? "removes" : "edits";
        if (entry.table === "always" && tableArg) {
          report({
            at: tableArg.range,
            message: `This ${does} ${entry.name} only where it was set with "always", but ${where} sets it without "always". The header stays as it is; remove "always" here.`,
            fixes: [
              {
                title: 'Remove "always"',
                // A backend may send its own copy, which this line then removes or edits as well.
                applicability: "manual",
                edits: [
                  {
                    range: {
                      start: tableArg.range.start,
                      end: actionArg.range.start,
                    },
                    newText: "",
                  },
                ],
              },
            ],
          });
        } else {
          report({
            at: actionArg.range,
            message: `This ${does} ${entry.name} only where it was set without "always", but ${where} sets it with "always". The header stays as it is; write "Header always ${action}" here.`,
            fixes: [
              {
                title: 'Add "always"',
                // A backend's copy in the other table is then left alone.
                applicability: "manual",
                edits: [insertAt(actionArg.range.start, "always ")],
              },
            ],
          });
        }
      }
    }
  },
};

const headerSecurityOnsuccessOnly: Rule = {
  meta: {
    id: "header-security-onsuccess-only",
    severity: "information",
    description:
      'A security header is set without "always", so it is missing on the error pages and redirects that the server makes itself.',
    url: HEADER_URL,
  },
  check({ model, document, report }) {
    // A filled-in line may set the header with "always".
    if (hasFilledInLines(model)) return;
    const withNonce = new Set<Directive>();
    for (const csp of cspLines(model)) {
      if (csp.nonces.some((nonce) => nonce.dynamic)) {
        withNonce.add(csp.directive);
      }
    }
    for (const [key, lines] of tableLines(model)) {
      if (!SECURITY_HEADERS.has(key)) continue;
      const withAlways = lines.filter(
        (entry) => entry.table === "always" && entry.line.setsValue,
      );
      for (const entry of lines) {
        const { line, directive } = entry;
        // An explicit "onsuccess" is a choice, not an oversight.
        if (!line.setsValue || entry.table !== "onsuccess" || line.tableArg) {
          continue;
        }
        // A nonce is of no use on a redirect or an error page of the server.
        if (withNonce.has(directive)) continue;
        // A macro that is used here may set the header with "always".
        if (macroMayBring(model, directive, "Header")) continue;
        if (key.startsWith("content-security-policy") && mayHoldNonce(line)) {
          continue;
        }
        const covered = nearby(model, withAlways, entry).some(
          (other) => !apart(model.scopeRelation(other.directive, directive)),
        );
        if (covered || !line.actionArg) continue;

        const fixes: Fix[] = [];
        const always = insertAt(line.actionArg.range.start, "always ");
        // Another line for the same header may count on this one being in the default table.
        const alone = !nearby(model, lines, entry).some(
          (other) =>
            other !== entry &&
            !apart(model.scopeRelation(other.directive, directive)),
        );
        if (line.action === "set" && alone) {
          const indent = indentOf(document.text, directive);
          if (seesWholeConfig(model) && !pageCanBeMade(model, directive)) {
            fixes.push({
              title: 'Add "always"',
              // More responses then carry the header, which the owner of the site has to want.
              applicability: "manual",
              edits: [always],
            });
          } else if (
            indent !== null &&
            line.clause === null &&
            line.nameArg !== null &&
            directive.templatePrefix === null
          ) {
            // A backend may send the header too. Removing that copy first keeps it to one.
            const eol = document.text.includes("\r\n") ? "\r\n" : "\n";
            fixes.push({
              title: 'Add "always", and remove the header a backend sends',
              // The new line also removes a header that a backend sends.
              applicability: "manual",
              edits: [
                insertAt(
                  directive.range.start,
                  `${directive.name} onsuccess unset ${line.nameArg.raw}${eol}${indent}`,
                ),
                always,
              ],
            });
          }
        }
        report({
          at: line.actionArg.range,
          message: `Without "always" the server leaves ${entry.name} off the error pages and redirects it makes itself, such as a 404 page or the redirect from http to https. Write "Header always ${line.action}".`,
          fixes,
        });
      }
    }
  },
};

export const rules: Rule[] = [
  cspNonceStatic,
  cspNonceUnsetVariable,
  cspUnsafeInlineWithNonce,
  cspNoncePredictable,
  cspNonceNotInPage,
  headerSetAndAlwaysDuplicate,
  headerTableMismatch,
  headerSecurityOnsuccessOnly,
];
