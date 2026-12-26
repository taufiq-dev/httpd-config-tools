/**
 * Rules about mod_rewrite: lines the server refuses, lines it accepts and
 * then ignores, and lines it applies in a way the writer did not mean.
 */
import {
  findConfigVariables,
  findRewriteVariables,
  normalizeDirectoryPath,
  patternFault,
  rawArgsRange,
  REWRITE_VARIABLES,
  type ConfigModel,
  type DirectoryLikeSection,
  type NodeContext,
  type RewriteArg,
  type RewriteRuleLine,
} from "../analysis/index.ts";
import {
  nameIs,
  type Directive,
  type Document,
  type Node,
  type Position,
  type Range,
  type Section,
} from "../ast.ts";
import type { Fix } from "../diagnostic.ts";
import {
  cleanPath,
  literalPath,
  patternStart,
  type PatternStart,
} from "./directory-url.ts";
import { refusedForMissingModule } from "./modules.ts";
import { answeredWith403 } from "./options.ts";
import { editDistance } from "./structure/names.ts";
import { refuses } from "./structure/shared.ts";
import type { Report, Rule, RuleContext } from "./types.ts";

const MANUAL = "https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html";

// ---------------------------------------------------------------------------
// Places in the file

interface Located {
  range: Range;
  /** False when the range is wider than the part asked for, or runs over a line break, so no edit is built from it. */
  exact: boolean;
}

/**
 * The place in the file of a part of one mod_rewrite argument. `from` and
 * `to` count characters of the argument's value, which is the text as
 * written, so they are also places in `rawArgs`.
 */
export function locate(
  model: ConfigModel,
  directive: Directive,
  arg: RewriteArg,
  from: number,
  to: number,
): Located {
  const range = rawArgsRange(
    directive,
    arg.start + from,
    arg.start + to,
    model.document.text,
  );
  if (!range) return { range: directive.argsRange, exact: false };
  return { range, exact: range.start.line === range.end.line };
}

/**
 * Gives the place in the file of any part of one line's arguments, as
 * `locate` does, for a line that is asked about many times. `locate` reads
 * the whole line on every call, so a line with a hundred thousand finds
 * would cost the square of its length. This reads the line once and keeps
 * where each of its physical lines starts.
 */
function locatorOf(
  model: ConfigModel,
  directive: Directive,
): (arg: RewriteArg, from: number, to: number) => Located {
  const { argsRange, rawArgs } = directive;
  const text = model.document.text;
  // The index in rawArgs at which each physical line starts, and its place.
  let starts: number[] | null | undefined;
  const places: Position[] = [];
  const build = (): number[] | null => {
    // One check that the text of the file and rawArgs fit together.
    if (rawArgsRange(directive, 0, rawArgs.length, text) === null) return null;
    const found = [0];
    places.push(argsRange.start);
    let index = 0;
    let { line } = argsRange.start;
    for (let at = argsRange.start.offset; at < argsRange.end.offset; at++) {
      if (text[at] !== "\n") {
        index++;
        continue;
      }
      // A continued line: its backslash, and a carriage return after it,
      // are not part of rawArgs.
      index -= text[at - 1] === "\r" ? 2 : 1;
      line++;
      found.push(index);
      places.push({ line, character: 0, offset: at + 1 });
    }
    return found;
  };
  const placeOf = (lines: readonly number[], index: number): Position => {
    let low = 0;
    let high = lines.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lines[middle]! <= index) low = middle;
      else high = middle - 1;
    }
    const start = places[low]!;
    const by = index - lines[low]!;
    return {
      line: start.line,
      character: start.character + by,
      offset: start.offset + by,
    };
  };
  return (arg, from, to) => {
    if (starts === undefined) starts = build();
    if (starts === null) return { range: argsRange, exact: false };
    const start = placeOf(starts, arg.start + from);
    const end = placeOf(starts, arg.start + to);
    return { range: { start, end }, exact: start.line === end.line };
  };
}

const lineEnds = new WeakMap<Document, string>();

/** The line ending of the file, found once: the search reads the whole text. */
function lineEndOf(document: Document): string {
  let eol = lineEnds.get(document);
  if (eol === undefined) {
    eol = document.text.includes("\r\n") ? "\r\n" : "\n";
    lineEnds.set(document, eol);
  }
  return eol;
}

/**
 * True when the module list of the file is complete and has no mod_rewrite.
 * The server then refuses to start at the first mod_rewrite line, which
 * `module-not-loaded` reports, and what the lines would do does not matter.
 */
const noRewriteModule = (context: RuleContext): boolean =>
  refusedForMissingModule(context, "rewrite_module");

const lineOf = (node: Node): number => node.range.start.line + 1;

/** A piece of config text for a message, cut when it is long. */
const show = (text: string): string =>
  text.length > 48 ? text.slice(0, 45) + "..." : text;

/** The opening tag of a section the way the user wrote it. */
const tagOf = (section: Section): string => {
  const args = section.rawArgs.trim();
  return show(`<${section.name}${args === "" ? "" : " " + args}>`);
};

// ---------------------------------------------------------------------------
// Values that are not final

/**
 * True when a piece of an argument has no final value: it holds a template
 * tag or a `${NAME}` the server fills in. `${map:key}` is a RewriteMap
 * lookup, not such a reference: a Define name cannot hold a colon.
 */
const notFinal = (directive: Directive, text: string): boolean =>
  (text.includes("{{") && directive.args.some((arg) => arg.templated)) ||
  findConfigVariables(text).some((reference) => !reference.hasColon);

/**
 * True when argument `index` of a rewrite line cannot be judged. A value
 * that is filled in later can hold a space, so the arguments after it may
 * not be the ones the server sees either.
 */
export const uncertain = (
  line: { directive: Directive; args: RewriteArg[] },
  index: number,
): boolean =>
  line.args
    .slice(0, index + 1)
    .some((arg) => notFinal(line.directive, arg.value));

const wordNotFinal = (directive: Directive): boolean =>
  directive.args.some((arg) => arg.templated || arg.variables !== undefined);

type Switch = "on" | "off" | "unknown";

/** What an On/Off directive such as `RewriteEngine` says. */
function switchValue(directive: Directive): Switch {
  const first = directive.args[0];
  if (!first || first.templated || first.variables) return "unknown";
  const lower = first.value.toLowerCase();
  return lower === "on" || lower === "off" ? lower : "unknown";
}

/** True when a line has one of the option words, in any case, or may have once its values are filled in. */
const hasOption = (directive: Directive, words: ReadonlySet<string>): boolean =>
  wordNotFinal(directive) ||
  directive.args.some((arg) => words.has(arg.value.toLowerCase()));

const INHERIT_ANY = new Set([
  "inherit",
  "inheritbefore",
  "inheritdown",
  "inheritdownbefore",
]);
const ANY_URI = new Set(["allowanyuri"]);

// ---------------------------------------------------------------------------
// Where a rule stands

const serverLevelFiles = new WeakMap<ConfigModel, boolean>();

/**
 * True when one of the nodes is only allowed outside `<Directory>`, such as
 * `<VirtualHost>` or `ServerName`. Read-time conditionals are looked into.
 */
function holdsServerOnlyNode(
  model: ConfigModel,
  nodes: readonly Node[],
): boolean {
  for (const node of nodes) {
    if (node.type !== "directive" && node.type !== "section") continue;
    if (node.type === "section") {
      const info = model.section(node);
      if (info.kind === "conditional") {
        if (info.state !== "no" && holdsServerOnlyNode(model, node.children)) {
          return true;
        }
        continue;
      }
    }
    const allowed = model.catalog.directive(
      node.name,
      node.type === "section",
    )?.allowed;
    if (allowed && !allowed.directoryLevel && !allowed.execOnRead) return true;
  }
  return false;
}

/**
 * Whether the top level of the file is certainly server level. A file that
 * another file pulls in with `Include` may be read inside a `<Directory>`,
 * and then its rules are per-directory rules.
 */
function topLevelIsServerLevel(model: ConfigModel): boolean {
  if (model.fileKind !== "server") return false;
  if (model.wholeConfig || !model.isFragment) return true;
  let known = serverLevelFiles.get(model);
  if (known === undefined) {
    known = holdsServerOnlyNode(model, model.document.nodes);
    serverLevelFiles.set(model, known);
  }
  return known;
}

/** True when the node is certainly read at server level: the main server or directly in a `<VirtualHost>`. */
function atServerLevel(model: ConfigModel, where: NodeContext): boolean {
  if (where.fileKind !== "server" || where.perDirectory) return false;
  return where.virtualHost !== null || topLevelIsServerLevel(model);
}

/**
 * True when the path a server-level rule sees may not start with a slash:
 * a forward proxy gets whole URLs, and `RewriteOptions AllowAnyURI` lets
 * any request line through.
 */
function urlMayLackSlash(model: ConfigModel): boolean {
  return (
    model
      .directives("ProxyRequests")
      .some((line) => switchValue(line) !== "off") ||
    model.directives("RewriteOptions").some((line) => hasOption(line, ANY_URI))
  );
}

/**
 * True when the server removes the directory path from the file path before
 * it tests a pattern here. That happens in a `.htaccess` file and in a
 * `<Directory>` with a plain path. For every other section the text the
 * server tries to remove is the section's argument (a pattern, a URL path),
 * which the file path does not start with.
 */
function prefixIsStripped(where: NodeContext): boolean {
  const inner = where.directories.at(-1);
  if (!inner) return where.fileKind === "htaccess";
  return (
    where.directories.length === 1 &&
    inner.plainDirectory &&
    !inner.wildcard &&
    inner.path !== null
  );
}

// ---------------------------------------------------------------------------
// Small readers of regular expressions

/** After a pattern piece: a quantifier that lets the piece be absent. */
const MAY_BE_ABSENT = /^(?:[?*]|\{0|\{,)/;

/** Calls `visit` for every character that is not escaped and not in a character class. */
function scanPattern(
  pattern: string,
  from: number,
  visit: (ch: string, index: number) => boolean | void,
): void {
  for (let i = from; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i++;
    } else if (ch === "[") {
      // A "]" right after "[" or "[^" is a member of the class.
      i += pattern[i + 1] === "^" ? 2 : 1;
      if (pattern[i] === "]") i++;
      while (i < pattern.length && pattern[i] !== "]") {
        if (pattern[i] === "\\") i++;
        i++;
      }
    } else if (visit(ch, i) === true) {
      return;
    }
  }
}

/** True when a `|` stands outside every group, so the pattern has more than one way to match. */
function hasTopLevelAlternation(pattern: string): boolean {
  let depth = 0;
  let found = false;
  scanPattern(pattern, 0, (ch) => {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "|" && depth === 0) found = true;
    return found;
  });
  return found;
}

/** The index of the `)` that closes the group opened at `open`; -1 when it is not closed. */
function groupEnd(pattern: string, open: number): number {
  let depth = 0;
  let end = -1;
  scanPattern(pattern, open, (ch, index) => {
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) end = index;
    return end !== -1;
  });
  return end;
}

/**
 * For a pattern that starts with `^` and then a literal character that is
 * not a slash and must be there: the length of that literal as written
 * (2 for `\.`). 0 for every other pattern.
 *
 *     ^old\.html$   1        ^\.well-known   2
 *     ^/old  ^(.*)  ^a?b  ^a|/b  ^\d+        0
 */
function leadingNonSlashLiteral(pattern: string): number {
  if (!pattern.startsWith("^")) return 0;
  const first = pattern[1];
  const second = pattern[2];
  let length = 0;
  if (first !== undefined && /[A-Za-z0-9_~-]/.test(first)) {
    length = 1;
  } else if (
    first === "\\" &&
    second !== undefined &&
    /[^A-Za-z0-9/\s]/.test(second)
  ) {
    length = 2;
  }
  if (length === 0) return 0;
  if (MAY_BE_ABSENT.test(pattern.slice(1 + length))) return 0;
  return hasTopLevelAlternation(pattern) ? 0 : length;
}

/** A quantifier that asks for at least one of the piece before it: `+`, `{2}`, `{1,}`. */
const NEEDS_ONE = /^(?:\+|\{\d+(?:,\d*)?\})[?+]?/;

// ---------------------------------------------------------------------------
// What an earlier rule of the same list leaves behind

/**
 * Flags after which the rules below a matching rule are not tried: the list
 * stops, or the request is answered at once. `R` is not one of them; without
 * `L` the rules below still run, on the full URL of the redirect.
 */
const LIST_ENDING_FLAGS = ["L", "END", "P", "PT", "F", "G"];

interface HandOver {
  /** Rules after this offset may get a path that an earlier rule made, and that starts with a slash. */
  slashFrom: number;
  /** The same for a path that may not start with a slash, such as a full URL. */
  otherFrom: number;
}

const NO_HAND_OVER: HandOver = { slashFrom: Infinity, otherFrom: Infinity };
const handOvers = new WeakMap<ConfigModel, Map<Section | null, HandOver>>();

/**
 * A matching rule without `L` hands its result to the rules below it, and
 * those test their pattern against that result and not against the request.
 * So "^/x" can match in a `<Directory>` after `RewriteRule ^a$ /x`, and
 * "^http://" can match at server level after a rule that builds a full URL.
 */
function handOverAt(model: ConfigModel, rule: Directive): HandOver {
  let byScope = handOvers.get(model);
  if (!byScope) {
    byScope = new Map();
    for (const directive of model.directives("RewriteRule")) {
      const line = model.rewriteRule(directive);
      if (!line) continue;
      const [, target, flags] = line.args;
      if (!target) continue;
      const flagsKnown =
        line.flagsValid && !(flags && notFinal(directive, flags.value));
      if (flagsKnown && LIST_ENDING_FLAGS.some((flag) => line.hasFlag(flag))) {
        continue;
      }
      if (target.value === "-") continue;
      // "$1", "%{...}" and a value that is filled in later can stand for a
      // path of either kind. With R the result is always a full URL.
      const redirect = flagsKnown && line.hasFlag("R");
      const first = redirect ? "h" : target.value.charAt(0) || "$";
      const slash = "/$%{".includes(first);
      const other = first !== "/";
      // With N the list starts again from the top, so the rules above see the result too.
      const from = line.hasFlag("N") ? -1 : directive.range.start.offset;
      const scope = model.context(directive).scope;
      const known = byScope.get(scope) ?? NO_HAND_OVER;
      byScope.set(scope, {
        slashFrom: slash ? Math.min(known.slashFrom, from) : known.slashFrom,
        otherFrom: other ? Math.min(known.otherFrom, from) : known.otherFrom,
      });
    }
    handOvers.set(model, byScope);
  }
  return byScope.get(model.context(rule).scope) ?? NO_HAND_OVER;
}

// ---------------------------------------------------------------------------
// rewrite-without-engine

type Engine =
  | { state: "on" | "unknown" | "none" }
  | { state: "off"; line: Directive; sameScope: boolean; inSection: boolean };

/**
 * The nearest `RewriteEngine` line for the place of a node, going outwards:
 * its own section, the sections around it, parent directories, the virtual
 * host, the main server.
 */
function engineAt(model: ConfigModel, node: Directive): Engine {
  const scope = model.context(node).scope;
  // The usual case needs no search: the last switch of the node's own place says On.
  const own = model.directivesOf(scope, "RewriteEngine").at(-1);
  if (own && switchValue(own) === "on" && model.context(own).live === "yes") {
    return { state: "on" };
  }
  let maybeOn = false;
  for (const found of model.scope.eachInScope(node, "RewriteEngine")) {
    const value = switchValue(found.directive);
    if (value === "unknown") return { state: "unknown" };
    if (model.context(found.directive).live !== "yes") {
      // In a conditional that may be skipped: it counts only in favour.
      if (value === "on") maybeOn = true;
      continue;
    }
    if (value === "on") return { state: "on" };
    if (maybeOn) return { state: "unknown" };
    return {
      state: "off",
      line: found.directive,
      sameScope: found.scope === scope,
      inSection: found.level === "section" || found.level === "directory",
    };
  }
  return { state: maybeOn ? "unknown" : "none" };
}

/** The sections the server merges by URL or by expression, before it has mapped the request to a file. */
const EARLY_SECTIONS = new Set([
  "Location",
  "LocationMatch",
  "If",
  "ElseIf",
  "Else",
]);

/**
 * True when a line stands in sections that are all merged before the
 * server-level rules run: `<Location>` and `<If>`. A `<Directory>` or
 * `<Files>` is merged later, when the rules are already done, and so is
 * anything nested in one.
 */
function mergedBeforeServerRules(model: ConfigModel, line: Directive): boolean {
  const chain = model.context(line).directories;
  return chain.every((section) => EARLY_SECTIONS.has(section.which));
}

/** The `RewriteEngine On` line to put before the first rule of a scope. */
function engineOnFix(model: ConfigModel, rule: Directive): Fix | null {
  const scope = model.context(rule).scope;
  // The new line must be read whenever the rule is, so it goes before a
  // line of the same block or of a block around the rule.
  const blocks = new Set<Section | null>([rule.parent]);
  for (let at = rule.parent; at && at !== scope; at = at.parent) {
    blocks.add(at.parent);
  }
  const first = model
    .directivesOf(scope, "RewriteCond", "RewriteRule")
    .find((line) => blocks.has(line.parent));
  if (!first || first.templatePrefix) return null;
  const text = model.document.text;
  const start = first.range.start;
  const indent = text.slice(start.offset - start.character, start.offset);
  if (indent.trim() !== "") return null;
  return {
    title: 'Add "RewriteEngine On" before the first rule',
    // The switch may belong in another place, such as the virtual host.
    applicability: "manual",
    edits: [
      {
        range: { start, end: start },
        newText: `RewriteEngine On${lineEndOf(model.document)}${indent}`,
      },
    ],
  };
}

const ENGINE_RULE = "rewrite-without-engine";

const ignoredRules = new WeakMap<ConfigModel, Map<Directive, Report>>();

/**
 * The rules the server ignores because the engine is not on, each with the
 * finding for it. Worked out once per file: the rules that share the
 * underlined word ask too, and leave these lines to this rule.
 */
function rulesWithoutEngine(model: ConfigModel): Map<Directive, Report> {
  let found = ignoredRules.get(model);
  if (!found) {
    found = findRulesWithoutEngine(model);
    ignoredRules.set(model, found);
  }
  return found;
}

/**
 * True when `rewrite-without-engine` reports this rule as ignored, and
 * is sure of it. A finding that another file may settle leaves the rule to
 * the other checks.
 */
function ignoredForEngine(context: RuleContext, rule: Directive): boolean {
  if (context.options.rules?.[ENGINE_RULE] === "off") return false;
  const report = rulesWithoutEngine(context.model).get(rule);
  return report !== undefined && report.severity !== "information";
}

const mayBeOn = (line: Directive): boolean => switchValue(line) !== "off";

function findRulesWithoutEngine(model: ConfigModel): Map<Directive, Report> {
  const found = new Map<Directive, Report>();
  const rules = model.directives("RewriteRule");
  if (rules.length === 0) return found;
  const engines = model.directives("RewriteEngine");
  const whole = model.wholeConfig && model.fileKind === "server";
  const macrosUsed = model.macros.uses.length > 0;
  const rulesMayBeInherited = model
    .directives("RewriteOptions")
    .some((line) => hasOption(line, INHERIT_ANY));
  // A virtual host switches the engine on with a line of its own, or with
  // a macro it uses.
  let hostOn: boolean | undefined;
  const hostSwitchesOn = (): boolean =>
    (hostOn ??=
      model.virtualHosts.some((host) =>
        model.directivesOf(host.section, "RewriteEngine").some(mayBeOn),
      ) ||
      model.macros.uses.some(
        (use) =>
          model.context(use.directive).virtualHost !== null &&
          (use.open || use.lines("RewriteEngine").some(mayBeOn)),
      ));
  // The rules of the main server also run in a virtual host that takes
  // them over with an inherit option and has the engine on itself. This
  // follows mod_rewrite's merge of the two server configurations.
  let hostRuns: boolean | undefined;
  const someHostRunsMainRules = (): boolean =>
    (hostRuns ??= model.virtualHosts.some(
      (host) =>
        model.rewriteInheritance(host.section).inherits !== "no" &&
        model.directivesOf(host.section, "RewriteEngine").some(mayBeOn),
    ));

  const seen = new Set<Section | null>();
  for (const rule of rules) {
    const where = model.context(rule);
    if (seen.has(where.scope)) continue;
    seen.add(where.scope);
    const engine = engineAt(model, rule);
    if (engine.state === "on" || engine.state === "unknown") continue;
    const decidedInSection = engine.state === "off" && engine.inSection;
    const inMainServer =
      where.fileKind === "server" && where.virtualHost === null;
    // A <Directory> of the main server also serves the virtual hosts,
    // and there the virtual host's own switch counts.
    if (
      where.perDirectory &&
      inMainServer &&
      !decidedInSection &&
      hostSwitchesOn()
    ) {
      continue;
    }
    if (!where.perDirectory && inMainServer && someHostRunsMainRules()) {
      continue;
    }
    // A macro body is read where its Use line stands, and may hold the switch.
    let macroIsOpen = false;
    if (macrosUsed) {
      if (model.macros.linesBrought(rule, "RewriteEngine").some(mayBeOn)) {
        continue;
      }
      macroIsOpen = model.macros.mayBring(rule, "RewriteEngine") === "unknown";
    }
    // Server-level rules run after the <Location> and <If> sections of the
    // request are merged, so an "On" in one of those switches them on.
    // Per-directory rules reach an overlapping section's "On" only when
    // an inherit option carries them there.
    const overlaps = (
      relations: string[],
      counts: (line: Directive) => boolean = () => true,
    ): boolean =>
      engines.some(
        (line) =>
          mayBeOn(line) &&
          relations.includes(model.scopeRelation(line, rule)) &&
          counts(line),
      );
    if (
      where.perDirectory
        ? rulesMayBeInherited && overlaps(["unknown", "enclosed"])
        : overlaps(["unknown"], (line) => mergedBeforeServerRules(model, line))
    ) {
      continue;
    }

    if (engine.state === "off") {
      const certain = whole || engine.sameScope;
      found.set(rule, {
        at: rule,
        severity: certain ? undefined : "information",
        message: certain
          ? `RewriteEngine is Off here (line ${lineOf(engine.line)}), so the server ignores this RewriteRule without a message. Set it to On, or remove the rules.`
          : `RewriteEngine is Off on line ${lineOf(engine.line)}. Unless another file sets it to On for this place, the server ignores this RewriteRule.`,
      });
      continue;
    }
    // An included file, or a macro that another file defines, may hold the switch.
    const otherFileMaySwitchOn =
      macroIsOpen ||
      model.nearestInScope(rule, "Include", "IncludeOptional") !== undefined;
    const certain =
      whole ||
      (where.fileKind === "server" &&
        engines.length > 0 &&
        !otherFileMaySwitchOn);
    const fix = engineOnFix(model, rule);
    found.set(rule, {
      at: rule,
      severity: certain ? undefined : "information",
      message: certain
        ? 'No "RewriteEngine On" applies here, so the server ignores this RewriteRule without a message. Add "RewriteEngine On" before the first rule.'
        : 'This file has no "RewriteEngine On" for this place. Unless another file has one, the server ignores this RewriteRule.',
      fixes: fix ? [fix] : undefined,
    });
  }
  return found;
}

const withoutEngine: Rule = {
  meta: {
    id: ENGINE_RULE,
    severity: "warning",
    description:
      "A RewriteRule is in a place where RewriteEngine is not On, so the server ignores it.",
    url: MANUAL + "#rewriteengine",
  },
  check(context) {
    if (noRewriteModule(context)) return;
    for (const report of rulesWithoutEngine(context.model).values()) {
      context.report(report);
    }
  },
};

// ---------------------------------------------------------------------------
// rewrite-cond-without-rule

/** The offset of the last line with one of the names, per scope. */
function lastOffsetByScope(
  model: ConfigModel,
  ...names: string[]
): Map<Section | null, number> {
  const last = new Map<Section | null, number>();
  for (const line of model.directives(...names)) {
    last.set(model.context(line).scope, line.range.start.offset);
  }
  return last;
}

/** Where a condition stands, as the words that follow "No RewriteRule follows this RewriteCond". */
function placeName(model: ConfigModel, where: NodeContext): string {
  if (where.scope === null) {
    return where.fileKind === "htaccess"
      ? "in this file"
      : "at the top level of this file";
  }
  return `in this <${model.section(where.scope).name}>`;
}

const condWithoutRule: Rule = {
  meta: {
    id: "rewrite-cond-without-rule",
    severity: "warning",
    description:
      "A RewriteCond is not followed by a RewriteRule in the same context, so it has no effect.",
    url: MANUAL + "#rewritecond",
  },
  check(context) {
    const { model, report } = context;
    if (noRewriteModule(context)) return;
    const conds = model.directives("RewriteCond");
    if (conds.length === 0) return;
    const lastRule = lastOffsetByScope(model, "RewriteRule");
    // An included file may bring the rule the condition waits for, and so
    // may a macro: one whose body has a RewriteRule, or is not known here.
    const lastCarrier = lastOffsetByScope(model, "Include", "IncludeOptional");
    for (const use of model.macros.uses) {
      if (!use.open && use.lines("RewriteRule").length === 0) continue;
      const scope = model.context(use.directive).scope;
      const offset = use.directive.range.start.offset;
      lastCarrier.set(scope, Math.max(lastCarrier.get(scope) ?? -1, offset));
    }
    // At the top level of an included file, the next file can continue.
    const topLevelGoesOn =
      model.fileKind === "server" && !model.wholeConfig && model.isFragment;
    // A block tag or a line that is filled in may turn into the rule.
    // Comment tags render to nothing and are not among the marks.
    const lastTemplateMark = model.templates.marks.at(-1)?.offset ?? -1;
    for (const cond of conds) {
      const where = model.context(cond);
      const offset = cond.range.start.offset;
      if ((lastRule.get(where.scope) ?? -1) > offset) continue;
      if ((lastCarrier.get(where.scope) ?? -1) > offset) continue;
      if (where.scope === null && topLevelGoesOn) continue;
      if (lastTemplateMark > offset) continue;
      report({
        at: cond,
        message: `No RewriteRule follows this RewriteCond ${placeName(model, where)}, so the server drops it. Put it right before the RewriteRule it belongs to, or remove it.`,
      });
    }
  },
};

// ---------------------------------------------------------------------------
// rewrite-pattern-leading-slash-in-directory

/** True when a directory may run the rules of a directory above it. */
const rulesAreInherited = (model: ConfigModel): boolean =>
  model
    .directives("RewriteOptions")
    .some((line) => hasOption(line, INHERIT_ANY));

/**
 * Finds whether another section with mod_rewrite lines applies in one of
 * the given folders. Its rules then run in place of those of a directory
 * above it. The sections are read once, when first asked for.
 */
function otherRulesIn(
  model: ConfigModel,
): (where: NodeContext, folders: readonly string[]) => boolean {
  /** The virtual hosts with such a section, by path; "" for a section whose folders are not known. */
  let found: Map<string, Set<Section | null>> | undefined;
  const read = (): Map<string, Set<Section | null>> => {
    const sections = new Map<string, Set<Section | null>>();
    for (const line of model.directives(...PER_DIRECTORY_LINES)) {
      const { directories, virtualHost, live } = model.context(line);
      const inner = directories.at(-1);
      if (!inner || live === "no") continue;
      const fixed =
        directories.length === 1 && inner.plainDirectory && !inner.wildcard;
      const path = fixed && inner.path !== null ? cleanPath(inner.path) : "";
      const hosts = sections.get(path);
      if (hosts) hosts.add(virtualHost);
      else sections.set(path, new Set([virtualHost]));
    }
    return sections;
  };
  return (where, folders) => {
    found ??= read();
    return ["", ...folders].some((folder) => {
      const hosts = found!.get(folder);
      if (!hosts) return false;
      const host = where.virtualHost;
      return host === null || hosts.has(null) || hosts.has(host);
    });
  };
}

/** The lines that give a section a mod_rewrite configuration of its own. */
const PER_DIRECTORY_LINES = [
  "RewriteEngine",
  "RewriteOptions",
  "RewriteBase",
  "RewriteCond",
  "RewriteRule",
];

/** Says that the start of a pattern is the URL or the path of the directory. */
function removedPart(
  start: Extract<PatternStart, { kind: "removed" }>,
): string {
  const { part, url, line } = start;
  if (line === null) {
    return `"${show(part)}" is the path of this directory and is removed too.`;
  }
  const from = `${line.name} on line ${lineOf(line)}`;
  return url === null
    ? `"${show(part)}" is the URL of this directory (${from}) and is removed too.`
    : `"${show(part)}" is the start of "${show(url)}", the URL of this directory (${from}), and is removed too.`;
}

const patternLeadingSlashInDirectory: Rule = {
  meta: {
    id: "rewrite-pattern-leading-slash-in-directory",
    severity: "warning",
    description:
      "A RewriteRule pattern in a directory context starts with ^/, which never matches there.",
    url: MANUAL + "#rewriterule",
  },
  check(context) {
    const { model, report } = context;
    if (noRewriteModule(context)) return;
    const hasOtherRules = otherRulesIn(model);
    for (const rule of model.directives("RewriteRule")) {
      const where = model.context(rule);
      if (!prefixIsStripped(where)) continue;
      const line = model.rewriteRule(rule);
      const arg = line?.args[0];
      if (!line || !arg || line.pattern === null || uncertain(line, 0)) {
        continue;
      }
      const pattern = line.pattern;
      if (!pattern.startsWith("^/")) continue;
      if (MAY_BE_ABSENT.test(pattern.slice(2))) continue;
      if (hasTopLevelAlternation(pattern)) continue;
      if (handOverAt(model, rule).slashFrom < rule.range.start.offset) continue;
      const from = line.negated ? 1 : 0;
      const at = locate(model, rule, arg, from, from + 2);
      const place =
        where.directories.length === 0 ? "a .htaccess file" : "<Directory>";
      const effect = line.negated
        ? `"${show(pattern)}" never matches and this rule runs for every request`
        : `"${show(pattern)}" never matches`;
      const problem = `In ${place} the server removes the directory path, slash included, before it tests the pattern, so ${effect}.`;
      const literal = literalPath(
        pattern,
        line.flagsValid && line.hasFlag("NC"),
        true,
      );
      let start = patternStart(model, where, literal);
      if (
        start.kind === "inside" &&
        (rulesAreInherited(model) || hasOtherRules(where, start.way))
      ) {
        // A directory below may run the rule with a longer path removed, or
        // run rules of its own in place of this one.
        start = { kind: "unsure" };
      }
      // Without its slash the pattern would still not match, so there is
      // nothing to offer as a fix in these two cases.
      if (start.kind === "removed") {
        const rest = start.url === null ? "it" : "that URL";
        report({
          at: at.range,
          message: `${problem} ${removedPart(start)} ${
            // Such a rule does run, and the site may rely on it.
            line.negated
              ? `Match only what comes after ${rest}.`
              : `Match only what comes after ${rest}, or remove the rule.`
          }`,
        });
        continue;
      }
      if (start.kind === "inside") {
        const inside = start.folder.replace(/[\\^$.[\](){}|*+?]/g, "\\$&");
        const better =
          (line.negated ? "!" : "") + "^" + inside + pattern.slice(start.from);
        report({
          at: at.range,
          message: `${problem} "${show(start.url)}" leads to "${show(start.folder)}" in this directory (${start.line.name} on line ${lineOf(start.line)}), so the tested path starts with "${show(start.folder)}". Write "${show(better)}".`,
        });
        continue;
      }
      // "^/+old" without its slash would be "^+old", which the server
      // refuses to read. The count goes away with the slash.
      const count = NEEDS_ONE.exec(pattern.slice(2))?.[0].length ?? 0;
      const cut = locate(model, rule, arg, from, from + 2 + count);
      const better = show(
        (line.negated ? "!" : "") + "^" + pattern.slice(2 + count),
      );
      const advice =
        start.kind === "unsure"
          ? `Match the file path below this directory, as in "${better}". If the pattern starts with the URL of this directory, leave that part out too.`
          : `Write "${better}".`;
      report({
        at: at.range,
        message: `${problem} ${advice}`,
        fixes: cut.exact
          ? [
              {
                title: 'Remove the "/" after "^"',
                // A rule that never ran starts to run: requests that passed
                // are rewritten, redirected or refused from then on.
                applicability: "manual",
                edits: [{ range: cut.range, newText: "^" }],
              },
            ]
          : undefined,
      });
    }
  },
};

// ---------------------------------------------------------------------------
// rewrite-pattern-no-leading-slash-at-server-level

const patternNoLeadingSlashAtServerLevel: Rule = {
  meta: {
    id: "rewrite-pattern-no-leading-slash-at-server-level",
    severity: "warning",
    description:
      "A RewriteRule pattern at server level starts with ^ and a character other than /, which never matches there.",
    url: MANUAL + "#rewriterule",
  },
  check(context) {
    const { model, report } = context;
    if (noRewriteModule(context)) return;
    let anyUrl: boolean | undefined;
    for (const rule of model.directives("RewriteRule")) {
      if (!atServerLevel(model, model.context(rule))) continue;
      const line = model.rewriteRule(rule);
      const arg = line?.args[0];
      if (!line || !arg || line.pattern === null || uncertain(line, 0)) {
        continue;
      }
      const pattern = line.pattern;
      const literal = leadingNonSlashLiteral(pattern);
      if (literal === 0) continue;
      if (handOverAt(model, rule).otherFrom < rule.range.start.offset) continue;
      anyUrl ??= urlMayLackSlash(model);
      if (anyUrl) return;
      const from = line.negated ? 1 : 0;
      const at = locate(model, rule, arg, from, from + 1 + literal);
      const slot = locate(model, rule, arg, from + 1, from + 1);
      const better = show((line.negated ? "!" : "") + "^/" + pattern.slice(1));
      const effect = line.negated
        ? `"${show(pattern)}" never matches and this rule runs for every request`
        : `"${show(pattern)}" never matches`;
      report({
        at: at.range,
        message: `At server level the path a RewriteRule tests starts with "/", so ${effect}. Write "${better}".`,
        fixes: slot.exact
          ? [
              {
                title: 'Add "/" after "^"',
                // A rule that never ran starts to run: requests that passed
                // are rewritten, redirected or refused from then on.
                applicability: "manual",
                edits: [{ range: slot.range, newText: "/" }],
              },
            ]
          : undefined,
      });
    }
  },
};

// ---------------------------------------------------------------------------
// rewrite-request-filename-at-server-level

/**
 * The tests that look at a file on disk. `-U` is left out: it looks up a
 * URL, and at server level the variable holds exactly that.
 */
const FILE_TESTS = new Set(["-f", "-d", "-s", "-l", "-L", "-h", "-F", "-x"]);
const FILE_NAME_VARIABLES = new Set([
  "%{REQUEST_FILENAME}",
  "%{SCRIPT_FILENAME}",
]);
/** Directives that map a URL to a file outside the document root. */
const PATH_MAPPERS = [
  "Alias",
  "AliasMatch",
  "ScriptAlias",
  "ScriptAliasMatch",
  "UserDir",
  "VirtualDocumentRoot",
  "VirtualDocumentRootIP",
  "VirtualScriptAlias",
  "VirtualScriptAliasIP",
];
/** Flags after which no later rule of the list sees the rewritten path as a file path. */
const ENDING_FLAGS = ["L", "END", "F", "G", "R", "P", "PT"];

/** True when a rule can leave a new path behind for the lines after it. */
const rewritesPath = (line: RewriteRuleLine): boolean =>
  line.substitution !== null &&
  line.substitution !== "-" &&
  !ENDING_FLAGS.some((flag) => line.hasFlag(flag));

const requestFilenameAtServerLevel: Rule = {
  meta: {
    id: "rewrite-request-filename-at-server-level",
    severity: "warning",
    description:
      "A RewriteCond at server level tests %{REQUEST_FILENAME} as a file, but there it still holds the URL path.",
    url: MANUAL + "#rewritecond",
  },
  check(context) {
    const { model, report } = context;
    if (noRewriteModule(context)) return;
    const conds = model.directives("RewriteCond");
    if (conds.length === 0) return;
    // An earlier rule of the same list may have rewritten the path to a
    // file path. The variable then holds that, and the test can be true.
    const rewrittenFrom = new Map<Section | null, number>();
    for (const rule of model.directives("RewriteRule")) {
      const scope = model.context(rule).scope;
      if (rewrittenFrom.has(scope)) continue;
      const line = model.rewriteRule(rule);
      if (line && (rewritesPath(line) || uncertain(line, 2))) {
        rewrittenFrom.set(scope, rule.range.start.offset);
      }
    }
    let documentRootIsRight: boolean | undefined;
    for (const cond of conds) {
      const where = model.context(cond);
      if (!atServerLevel(model, where)) continue;
      const line = model.rewriteCond(cond);
      const arg = line?.args[0];
      if (!line || !arg || line.isExpr || uncertain(line, 1)) continue;
      if (line.testString === null || line.pattern === null) continue;
      const variable = line.testString.toUpperCase();
      if (!FILE_NAME_VARIABLES.has(variable)) continue;
      if (!FILE_TESTS.has(line.pattern)) continue;
      const offset = cond.range.start.offset;
      if ((rewrittenFrom.get(where.scope) ?? Infinity) < offset) continue;

      const at = locate(model, cond, arg, 0, arg.value.length);
      const test = (line.negated ? "!" : "") + line.pattern;
      const fixes: Fix[] = [];
      if (at.exact) {
        documentRootIsRight ??=
          model.wholeConfig && model.directives(...PATH_MAPPERS).length === 0;
        if (documentRootIsRight) {
          // Which of the two is right depends on how the URL is mapped to a file.
          fixes.push({
            title: "Test %{DOCUMENT_ROOT}%{REQUEST_URI}",
            applicability: "manual",
            edits: [
              { range: at.range, newText: "%{DOCUMENT_ROOT}%{REQUEST_URI}" },
            ],
          });
        }
        fixes.push({
          title:
            "Test %{LA-U:REQUEST_FILENAME} (the server looks the file up first)",
          applicability: "manual",
          edits: [{ range: at.range, newText: "%{LA-U:REQUEST_FILENAME}" }],
        });
      }
      report({
        at: at.range,
        message: `At server level ${line.testString} still holds the URL path, not a file path, so "${test}" is ${line.negated ? "true" : "false"} for every request. Test %{DOCUMENT_ROOT}%{REQUEST_URI}, or %{LA-U:REQUEST_FILENAME} when an Alias maps the URL.`,
        fixes,
      });
    }
  },
};

// ---------------------------------------------------------------------------
// rewrite-rules-dropped-by-nested-section

const REWRITE_DIRECTIVES = [
  "RewriteEngine",
  "RewriteRule",
  "RewriteCond",
  "RewriteBase",
  "RewriteOptions",
];

interface RewriteDirectory {
  info: DirectoryLikeSection;
  path: string;
  virtualHost: Section | null;
  /** The mod_rewrite lines directly in the section. */
  lines: readonly Directive[];
  hasRule: boolean;
}

/** What the sections of one server say for one directory. */
interface ServerPart {
  /** The last section with a RewriteRule, in file order. */
  lastRuled: RewriteDirectory | null;
  /** True when one of the sections has an inherit option. */
  inherits: boolean;
}

/** The sections with mod_rewrite lines that are written for one directory. */
interface PathGroup {
  /** The path with "/" at the end, so that a parent's key starts every key below it. */
  key: string;
  sections: RewriteDirectory[];
  /** Per server; the key null stands for the main server. */
  parts: Map<Section | null, ServerPart>;
  /** How many groups stand above this one, set while the walk is inside it. */
  depth: number;
}

/** Of two sections, the one written later; either may be missing. */
const later = (
  a: RewriteDirectory | null,
  b: RewriteDirectory | null,
): RewriteDirectory | null => {
  if (!a || !b) return a ?? b;
  const offset = (section: RewriteDirectory): number =>
    section.info.section.range.start.offset;
  return offset(a) > offset(b) ? a : b;
};

/**
 * How many virtual hosts are tried for one main-server section before the
 * search gives up. It keeps the work per section fixed; past it a finding
 * is missed, never made up.
 */
const HOSTS_TRIED = 16;

interface Dropped {
  child: RewriteDirectory;
  parent: RewriteDirectory;
}

/**
 * The sections that replace the rules of a parent directory, each with that
 * parent. For the requests of one server, the rules that reach a section
 * are those of the nearest parent directory that has a mod_rewrite line of
 * its own, in that server or in the main server.
 *
 * The groups are walked in the order of their keys, parents first, with the
 * parents of the current group on a stack. Every question about "the
 * nearest parent" is then answered from the top of a stack, and the work
 * grows with the number of sections, not with how deep they are nested.
 */
function droppedRules(
  model: ConfigModel,
  sections: readonly RewriteDirectory[],
): Dropped[] {
  const groups = new Map<string, PathGroup>();
  for (const section of sections) {
    const key = section.path === "/" ? "/" : section.path + "/";
    let group = groups.get(key);
    if (!group) {
      group = { key, sections: [], parts: new Map(), depth: 0 };
      groups.set(key, group);
    }
    group.sections.push(section);
    let part = group.parts.get(section.virtualHost);
    if (!part) {
      part = { lastRuled: null, inherits: false };
      group.parts.set(section.virtualHost, part);
    }
    if (section.hasRule) part.lastRuled = section;
    part.inherits ||= section.lines.some(
      (line) => nameIs(line, "RewriteOptions") && hasOption(line, INHERIT_ANY),
    );
  }
  const ordered = [...groups.values()].toSorted((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );

  // The parents of the current group, and per server those that have a
  // section of that server, each from the shortest path to the longest.
  const stack: PathGroup[] = [];
  const chains = new Map<Section | null, PathGroup[]>();
  const inheriting = new Map<Section | null, number>();
  const topOf = (server: Section | null): PathGroup | null =>
    chains.get(server)?.at(-1) ?? null;
  // Per main-server group on the stack, and one for the groups above the
  // first: the virtual hosts whose nearest section from that group down has
  // a rule. Those are the hosts that lose rules to a main-server section.
  const ruledHosts: Set<Section>[] = [new Set()];

  const enter = (group: PathGroup): void => {
    if (group.parts.has(null)) {
      const fresh = new Set<Section>();
      for (const [server, part] of group.parts) {
        if (server && part.lastRuled) fresh.add(server);
      }
      ruledHosts.push(fresh);
    } else {
      const current = ruledHosts.at(-1)!;
      for (const [server, part] of group.parts) {
        if (!server) continue;
        if (part.lastRuled) current.add(server);
        else current.delete(server);
      }
    }
    group.depth = stack.length;
    stack.push(group);
    for (const [server, part] of group.parts) {
      const chain = chains.get(server);
      if (chain) chain.push(group);
      else chains.set(server, [group]);
      if (part.inherits) {
        inheriting.set(server, (inheriting.get(server) ?? 0) + 1);
      }
    }
  };

  const leave = (group: PathGroup): void => {
    for (const [server, part] of group.parts) {
      chains.get(server)!.pop();
      if (part.inherits) inheriting.set(server, inheriting.get(server)! - 1);
    }
    if (group.parts.has(null)) {
      ruledHosts.pop();
      return;
    }
    // Each host of the group is back at the section it had before.
    const current = ruledHosts.at(-1)!;
    const from = topOf(null)?.depth ?? 0;
    for (const server of group.parts.keys()) {
      if (!server) continue;
      const before = topOf(server);
      const ruled =
        before !== null &&
        before.depth >= from &&
        before.parts.get(server)!.lastRuled !== null;
      if (ruled) current.add(server);
      else current.delete(server);
    }
  };

  const levels = new Map<Section | null, boolean>();
  /** True when the server level of a virtual host, or of the main server, has an inherit option. */
  const levelInherits = (server: Section | null): boolean => {
    let known = levels.get(server);
    if (known === undefined) {
      known = model
        .directivesOf(server, "RewriteOptions")
        .some((line) => hasOption(line, INHERIT_ANY));
      levels.set(server, known);
    }
    return known;
  };
  /**
   * True when an inherit option on the way down keeps the rules, for the
   * requests of one server: in a parent directory, in a section for the
   * directory itself, or at server level.
   */
  const inheritsFor = (group: PathGroup, server: Section | null): boolean => {
    const from = (one: Section | null): boolean =>
      (inheriting.get(one) ?? 0) > 0 ||
      group.parts.get(one)?.inherits === true ||
      levelInherits(one);
    return from(null) || (server !== null && from(server));
  };

  const found: Dropped[] = [];
  const macrosUsed = model.macros.uses.length > 0;
  const check = (child: RewriteDirectory, group: PathGroup): void => {
    // Switching the engine off below a directory is a way to stop its rules there.
    const engine = child.lines.findLast((line) =>
      nameIs(line, "RewriteEngine"),
    );
    if (engine && switchValue(engine) !== "on") return;
    const mainTop = topOf(null);
    const own = child.virtualHost;
    let parent: RewriteDirectory | null = null;
    if (own !== null) {
      const hostTop = topOf(own);
      const nearest =
        mainTop && hostTop
          ? hostTop.depth >= mainTop.depth
            ? hostTop
            : mainTop
          : (mainTop ?? hostTop);
      if (!nearest || inheritsFor(group, own)) return;
      parent = later(
        nearest.parts.get(null)?.lastRuled ?? null,
        nearest.parts.get(own)?.lastRuled ?? null,
      );
    } else {
      // A main-server section serves every virtual host too. Its own
      // server is looked at first, then the hosts that have rules above it.
      parent = mainTop?.parts.get(null)!.lastRuled ?? null;
      if (parent) {
        if (inheritsFor(group, null)) return;
      } else {
        let tried = 0;
        for (const host of ruledHosts.at(-1)!) {
          if (tried++ === HOSTS_TRIED) break;
          if (inheritsFor(group, host)) continue;
          parent = topOf(host)!.parts.get(host)!.lastRuled;
          break;
        }
      }
    }
    if (!parent) return;
    // A macro used in the section may bring the inherit option.
    if (
      macrosUsed &&
      (model.macros.mayBring(child.info.section, "RewriteOptions") ===
        "unknown" ||
        model.macros
          .linesBrought(child.info.section, "RewriteOptions")
          .some((line) => hasOption(line, INHERIT_ANY)))
    ) {
      return;
    }
    found.push({ child, parent });
  };

  for (const group of ordered) {
    while (stack.length > 0 && !group.key.startsWith(stack.at(-1)!.key)) {
      leave(stack.pop()!);
    }
    for (const child of group.sections) check(child, group);
    enter(group);
  }
  return found;
}

/** Where the finding for a section goes: the offset of its first mod_rewrite line. */
const firstLineOf = ({ child }: Dropped): number =>
  child.lines[0]!.range.start.offset;

const rulesDroppedByNestedSection: Rule = {
  meta: {
    id: "rewrite-rules-dropped-by-nested-section",
    severity: "warning",
    description:
      "A <Directory> with a mod_rewrite directive replaces the rewrite rules of its parent directory.",
    url: MANUAL + "#rewriteoptions",
  },
  check(context) {
    const { model, report } = context;
    if (noRewriteModule(context)) return;
    if (model.directives("RewriteRule").length === 0) return;
    const sections: RewriteDirectory[] = [];
    for (const info of model.scope.plainDirectories) {
      if (info.path === null || info.wildcard) continue;
      const path = normalizeDirectoryPath(info.path);
      // The empty path is no directory, and nothing is above or below it.
      if (path === "") continue;
      const lines = model.directivesOf(info.section, ...REWRITE_DIRECTIVES);
      if (lines.length === 0) continue;
      sections.push({
        info,
        path,
        virtualHost: model.context(info.section).virtualHost,
        lines,
        hasRule: lines.some((line) => nameIs(line, "RewriteRule")),
      });
    }
    if (sections.length < 2) return;
    // The walk goes by path; the findings are given in file order.
    const dropped = droppedRules(model, sections).toSorted(
      (a, b) => firstLineOf(a) - firstLineOf(b),
    );
    for (const { child, parent } of dropped) {
      // Where every request is answered 403, no rule runs at all.
      if (answeredWith403(context, child.lines[0]!)) continue;
      // A section with rules of its own is the usual way to give a folder
      // its own application, and then the parent's rules are not wanted.
      // A section with a switch, a base or conditions only has nothing to
      // put in their place.
      report({
        at: child.lines[0]!,
        severity: child.hasRule ? "information" : undefined,
        message: `The mod_rewrite lines in this section replace the rules of ${tagOf(parent.info.section)} (line ${lineOf(parent.info.section)}), so those rules do not run below "${show(child.path)}". Add "RewriteOptions Inherit" here if they should.`,
      });
    }
  },
};

// ---------------------------------------------------------------------------
// rewrite-vhost-rules-not-inherited

const vhostRulesNotInherited: Rule = {
  meta: {
    id: "rewrite-vhost-rules-not-inherited",
    severity: "information",
    description:
      "Rewrite rules at server level do not run in a virtual host that does not inherit them.",
    url: MANUAL + "#rewriteoptions",
  },
  check(context) {
    const { model, report } = context;
    if (noRewriteModule(context)) return;
    if (model.fileKind !== "server" || model.virtualHosts.length === 0) return;
    const rule = model.directivesOf(null, "RewriteRule")[0];
    if (!rule) return;
    // A rule that runs nowhere is reported as that, and as nothing else.
    if (ignoredForEngine(context, rule)) return;
    const left = model.virtualHosts.filter(({ section }) => {
      // The model follows the server's merge of the two option lists, the
      // lines a macro brings included.
      if (model.rewriteInheritance(section).inherits !== "no") return false;
      // A file read inside the virtual host may hold the option.
      if (model.directivesOf(section, "Include", "IncludeOptional").length) {
        return false;
      }
      // A virtual host that switches the engine off wants no rules.
      const engine = model.directivesOf(section, "RewriteEngine").at(-1);
      return !engine || switchValue(engine) === "on";
    });
    const first = left[0];
    if (!first) return;
    const host = `${tagOf(first.section)} on line ${lineOf(first.section)}`;
    const more = left.length - 1;
    const who =
      more === 0
        ? `${host} has`
        : `${host} and ${more} more virtual ${more === 1 ? "host" : "hosts"} have`;
    report({
      at: rule,
      message: `${who} no "RewriteOptions Inherit", so ${more === 0 ? "its" : "their"} requests skip the rules at server level. Add the option there if the rules should run.`,
    });
  },
};

// ---------------------------------------------------------------------------
// rewrite-unknown-variable

/** The flags whose value the server expands: `E=`, `CO=`, `T=` and `H=`. */
const EXPANDED_FLAGS = new Set(["E", "CO", "T", "H"]);

interface ExpandedText {
  arg: RewriteArg;
  /** Where the text starts in the argument's value. */
  offset: number;
  text: string;
}

/** The parts of a rewrite line in which the server expands `%{NAME}`. */
function expandedTexts(
  model: ConfigModel,
  directive: Directive,
): ExpandedText[] {
  const cond = model.rewriteCond(directive);
  if (cond) {
    const arg = cond.args[0];
    if (!arg || cond.isExpr || uncertain(cond, 0)) return [];
    return [{ arg, offset: 0, text: arg.value }];
  }
  const rule = model.rewriteRule(directive);
  if (!rule) return [];
  const texts: ExpandedText[] = [];
  const [, substitution, flags] = rule.args;
  if (substitution && !uncertain(rule, 1)) {
    texts.push({
      arg: substitution,
      offset: 0,
      text: substitution.value,
    });
  }
  if (flags && rule.flagsValid && !uncertain(rule, 2)) {
    for (const flag of rule.flags) {
      if (flag.value === null || !EXPANDED_FLAGS.has(flag.key)) continue;
      texts.push({
        arg: flags,
        offset: flag.start + flag.name.length + 1,
        text: flag.value,
      });
    }
  }
  return texts;
}

/** `X_FORWARDED_PROTO` gives `X-Forwarded-Proto`. */
const headerName = (cgiName: string): string =>
  cgiName
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join("-");

interface Suggestion {
  /** What to write instead of `%{NAME}`. */
  text: string;
  hint: string;
  /** True when the replacement is certainly what was meant. */
  sure: boolean;
}

interface PrefixedForm {
  text: string;
  hint: string;
  /** What the form reads, as the start of a sentence. */
  what: string;
}

const formFor = (what: string, text: string): PrefixedForm => ({
  text,
  hint: `${what} is read with ${text}.`,
  what,
});

/** The name read as a request header or as a TLS variable, when it is written like one. */
function prefixedForm(name: string): PrefixedForm | null {
  const upper = name.toUpperCase();
  if (upper.startsWith("HTTP_") && upper.length > 5) {
    return formFor("A request header", `%{HTTP:${headerName(name.slice(5))}}`);
  }
  if (upper.startsWith("SSL_") && upper.length > 4) {
    return formFor("A TLS variable", `%{SSL:${name}}`);
  }
  return null;
}

const isRewriteVariable = (name: string): boolean =>
  findRewriteVariables(`%{${name}}`)[0]?.known === true;

const partsOf = (name: string): number => name.split("_").length;

/**
 * The variable a name is a slip of, when exactly one is that near:
 *
 *     HTTP_REFERRER   HTTP_REFERER      one letter too many
 *     HTTP_REFER      HTTP_REFERER      two letters short
 *     HTTP_USERAGENT  HTTP_USER_AGENT   a missing underscore
 *     HTTP_HOSTNAME   HTTP_HOST         a longer word for the same thing
 *
 * One slip counts for any name. Two count for a long name only, and only
 * when the words between the underscores are as many: `HTTP_X_FORWARDED`
 * is a header of its own, not a slip of `HTTP_FORWARDED`.
 */
function nearestVariable(name: string): string | null {
  const upper = name.toUpperCase();
  // One letter makes another word of a short name: MIME is no slip of TIME.
  const long = upper.length >= (upper.startsWith("HTTP_") ? 10 : 12);
  const limit = long ? 2 : upper.length >= 6 ? 1 : 0;
  let best: string | null = null;
  let bestDistance = limit + 1;
  let tie = false;
  for (const known of REWRITE_VARIABLES) {
    const distance = editDistance(upper, known, limit);
    if (distance > limit) continue;
    if (distance === 2 && partsOf(known) !== partsOf(upper)) continue;
    if (distance < bestDistance) {
      best = known;
      bestDistance = distance;
      tie = false;
    } else if (distance === bestDistance) {
      tie = true;
    }
  }
  if (best !== null) return tie ? null : best;
  // A known name with a few more letters: ADDRESS for ADDR, HOSTNAME for HOST.
  for (const known of REWRITE_VARIABLES) {
    if (!known.includes("_") || !upper.startsWith(known)) continue;
    if (!/^[A-Z]{1,4}$/.test(upper.slice(known.length))) continue;
    if (best === null || known.length > best.length) best = known;
  }
  return best;
}

/**
 * How the line that reads the name relates to the line that sets it.
 *
 *     RewriteCond %{HTTP_AUTHORIZATION} ^(.+)$
 *     RewriteRule ^ - [E=HTTP_AUTHORIZATION:%1]
 *
 * "copies": the rule stores what the line read under the same name, so the
 * line cannot mean the variable. "tests": the rule sets the name to some
 * other value, as in "set it unless it is set", so either can be meant.
 */
function ownSetter(
  model: ConfigModel,
  reader: Directive,
  name: string,
): "copies" | "tests" | "none" {
  const isRule = nameIs(reader, "RewriteRule");
  const rule = isRule
    ? reader
    : model
        .directivesOf(model.context(reader).scope, "RewriteRule")
        .find((line) => line.range.start.offset > reader.range.start.offset);
  const own = model.env
    .settersOf(name)
    .filter((setter) => !setter.unset && setter.directive === rule);
  if (own.length === 0) return "none";
  const itself = `%{${name.toLowerCase()}}`;
  const copies = own.some((setter) => {
    const value = setter.value ?? "";
    return isRule ? value.toLowerCase().includes(itself) : /%\d/.test(value);
  });
  return copies ? "copies" : "tests";
}

const sureOf = ({ text, hint }: PrefixedForm) => ({ text, hint });

function suggestionFor(
  model: ConfigModel,
  reader: Directive,
  name: string,
): Suggestion {
  const env: Suggestion = {
    text: `%{ENV:${name}}`,
    hint: `An environment variable is read with %{ENV:${name}}.`,
    sure: false,
  };
  if (!/^\w+$/.test(name)) {
    const bare = name.trim();
    if (bare !== name && isRewriteVariable(bare)) {
      return {
        text: `%{${bare}}`,
        hint: `Write %{${bare}} without the spaces, which the server takes as part of the name.`,
        sure: true,
      };
    }
    if (name.includes(":")) {
      return {
        ...env,
        hint: "The only prefixes are ENV:, HTTP:, SSL:, LA-U: and LA-F:.",
      };
    }
    return env;
  }
  const prefixed = prefixedForm(name);
  const isSet = model.env.settersOf(name).some((setter) => !setter.unset);
  if (name.toUpperCase() !== "UNIQUE_ID" && !isSet) {
    // A slip of a variable's name comes first: clients send no header
    // named Referrer, so %{HTTP:Referrer} would be as empty as before.
    const near = nearestVariable(name);
    if (near) {
      return {
        text: `%{${near}}`,
        hint: `Write %{${near}} if you mean that variable.`,
        sure: true,
      };
    }
    return prefixed ? { ...sureOf(prefixed), sure: true } : env;
  }
  if (!prefixed) return { ...env, sure: true };
  const own = ownSetter(model, reader, name);
  if (own === "copies") return { ...sureOf(prefixed), sure: true };
  if (own === "none") return { ...env, sure: true };
  return {
    ...env,
    hint: `${prefixed.what} is read with ${prefixed.text}, an environment variable with ${env.text}.`,
  };
}

const unknownVariable: Rule = {
  meta: {
    id: "rewrite-unknown-variable",
    severity: "warning",
    description:
      "%{NAME} in a RewriteCond or RewriteRule is not a mod_rewrite variable and expands to an empty string.",
    url: MANUAL + "#rewritecond",
  },
  check(context) {
    const { model, report } = context;
    if (noRewriteModule(context)) return;
    for (const directive of model.directives("RewriteCond", "RewriteRule")) {
      // A line can hold very many of these, so what is the same for the
      // line or for a name is worked out once.
      const locateIn = locatorOf(model, directive);
      const suggestions = new Map<string, Suggestion>();
      for (const part of expandedTexts(model, directive)) {
        for (const variable of findRewriteVariables(part.text)) {
          if (variable.known || variable.name === "") continue;
          // Braces in a name are what is left of a template tag.
          if (variable.name.includes("{")) continue;
          const at = locateIn(
            part.arg,
            part.offset + variable.start,
            part.offset + variable.end,
          );
          const { name } = variable;
          let suggestion = suggestions.get(name);
          if (!suggestion) {
            suggestion = suggestionFor(model, directive, name);
            suggestions.set(name, suggestion);
          }
          report({
            at: at.range,
            message: `mod_rewrite has no variable named ${show(name)}, so %{${show(name)}} is always empty. ${suggestion.hint}`,
            fixes:
              suggestion.sure && at.exact
                ? [
                    {
                      title: `Replace with ${suggestion.text}`,
                      // The value was always empty and now is not, so a
                      // condition or a target that never worked starts to.
                      applicability: "manual",
                      edits: [{ range: at.range, newText: suggestion.text }],
                    },
                  ]
                : undefined,
          });
        }
      }
    }
  },
};

// ---------------------------------------------------------------------------
// rewrite-redirect-double-slash

const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Every index at which `needle` starts in `text`, ignoring case. */
function indexesOf(text: string, needle: string): number[] {
  const found: number[] = [];
  const lower = text.toLowerCase();
  for (
    let at = lower.indexOf(needle);
    at !== -1;
    at = lower.indexOf(needle, at + 1)
  ) {
    found.push(at);
  }
  return found;
}

/**
 * What the first group of a pattern says about `$1` at server level, where
 * the tested path starts with a slash:
 *
 * - "always": `$1` is never empty and starts with the slash.
 * - "often": `$1` starts with the slash whenever it is not empty.
 * - null: the group does not start at the beginning of the path.
 */
function firstGroupHoldsSlash(pattern: string): "always" | "often" | null {
  const start = /^\^\((\.\*|\.\+|\/)/.exec(pattern);
  if (!start) return null;
  const end = groupEnd(pattern, 1);
  if (end === -1 || hasTopLevelAlternation(pattern)) return null;
  const rest = pattern.slice(end + 1);
  if (start[1] === ".*") {
    // Only a group that takes the whole path is certain not to be empty.
    return end === 4 && (rest === "" || rest === "$") ? "always" : "often";
  }
  return MAY_BE_ABSENT.test(rest) ? "often" : "always";
}

const redirectDoubleSlash: Rule = {
  meta: {
    id: "rewrite-redirect-double-slash",
    severity: "warning",
    description:
      "A RewriteRule puts / in front of a value that already starts with /, which gives // in the target.",
    url: MANUAL + "#rewriterule",
  },
  check(context) {
    const { model, report } = context;
    if (noRewriteModule(context)) return;
    let anyUrl: boolean | undefined;
    for (const rule of model.directives("RewriteRule")) {
      const line = model.rewriteRule(rule);
      const arg = line?.args[1];
      if (!line || !arg || line.pattern === null || uncertain(line, 2)) {
        continue;
      }
      const target = arg.value;
      // Inside the server a doubled slash in a file path does no harm. It
      // shows when the target goes to a client or to a backend.
      const leaves =
        ABSOLUTE_URL.test(target) || line.hasFlag("R") || line.hasFlag("P");
      if (!leaves) continue;
      const query = target.indexOf("?");
      const path = query === -1 ? target : target.slice(0, query);

      let found = indexesOf(path, "/%{request_uri}");
      let value = "%{REQUEST_URI}";
      let sure = true;
      if (found.length === 0) {
        if (line.negated || !atServerLevel(model, model.context(rule))) {
          continue;
        }
        const group = firstGroupHoldsSlash(line.pattern);
        if (group === null) continue;
        if (handOverAt(model, rule).otherFrom < rule.range.start.offset) {
          continue;
        }
        found = indexesOf(path, "/$1");
        value = "$1";
        sure = group === "always";
      }
      if (found.length === 0) continue;
      anyUrl ??= urlMayLackSlash(model);
      if (anyUrl) return;

      const slashes = found.map((index) =>
        locate(model, rule, arg, index, index + 1),
      );
      const first = found[0]!;
      const at = locate(model, rule, arg, first, first + 1 + value.length);
      const where = value === "$1" ? "At server level $1" : "%{REQUEST_URI}";
      report({
        at: at.range,
        message: `${where} already starts with "/", so this puts "//" into the target. Remove the "/" before ${value}.`,
        fixes:
          sure && slashes.every((slash) => slash.exact)
            ? [
                {
                  title: `Remove the "/" before ${value}`,
                  // The target path changes, so the writer should look at it.
                  applicability: "manual",
                  edits: slashes.map((slash) => ({
                    range: slash.range,
                    newText: "",
                  })),
                },
              ]
            : undefined,
      });
    }
  },
};

// ---------------------------------------------------------------------------
// rewrite-invalid-flags

/**
 * The flag names `RewriteRule` takes, in lower case. This is the table of
 * `cmd_rewriterule_setflag` in mod_rewrite.c of 2.4.72, and every name was
 * checked with `httpd -t` 2.4.67. Two things in it differ from the manual:
 * the long name of `BNP` is `backrefernoplus`, and the server takes any
 * name that starts with `D` (only `D`, `DPI` and `discardpath` do anything).
 */
const RULE_FLAG_NAMES: ReadonlySet<string> = new Set(
  (
    "b backrefescaping bne bnp backrefernoplus bctls c chain co cookie " +
    "e env end f forbidden g gone h handler l last n next ne noescape " +
    "ns nosubreq nc nocase p proxy pt passthrough qsa qsappend qsd " +
    "qsdiscard qsl qslast r redirect s skip t type unsafeprefixstat " +
    "unsafeallow3f unc"
  ).split(" "),
);

/** The flag names `RewriteCond` takes, in lower case. */
const COND_FLAG_NAMES: ReadonlySet<string> = new Set([
  "nc",
  "nocase",
  "or",
  "ornext",
  "nv",
  "novary",
]);

const isRuleFlag = (name: string): boolean =>
  name.startsWith("d") || RULE_FLAG_NAMES.has(name);

interface FlagFault {
  /** The part of the flags argument to underline; `to` may lie past its end. */
  from: number;
  to: number;
  /** What is wrong, as a sentence. */
  problem: string;
  /** What to do about it, as a sentence; empty when there is nothing short to say. */
  advice: string;
  /** The text to put in place of the underlined part. */
  repair?: {
    title: string;
    newText: string;
    /** True when there may be another reading of what was written. */
    guess?: boolean;
  };
}

/**
 * The first thing the server refuses in the flags of a `RewriteRule` or
 * `RewriteCond` line; null when it takes them. `rest` is what follows the
 * flags argument on the line.
 */
function flagFault(
  name: "RewriteRule" | "RewriteCond",
  arg: RewriteArg,
  rest: string,
): FlagFault | null {
  const text = arg.value;
  if (text === "") return null;
  const whole = { from: 0, to: text.length };
  const names = name === "RewriteRule" ? RULE_FLAG_NAMES : COND_FLAG_NAMES;
  const known = (flag: string): boolean =>
    names.has(flag.split("=", 1)[0]!.toLowerCase());

  // The server wants "[" first and "]" last ("bad flag delimiters").
  if (!text.startsWith("[") || !text.endsWith("]") || text.length < 2) {
    const tail = rest.trimEnd();
    if (text.startsWith("[") && !text.includes("]")) {
      if (tail === "") {
        return {
          ...whole,
          problem: `The flags have no closing "]"`,
          advice: `Write "${text}]".`,
          repair: { title: 'Add the missing "]"', newText: `${text}]` },
        };
      }
      // An argument ends at a space, so "[R=301, L]" is cut after the comma.
      const written = text + tail;
      if (arg.quote === null && /^\[[^\]]*\]$/.test(written)) {
        const joined = written
          .replace(/\s*,\s*/g, ",")
          .replace(/^\[\s+/, "[")
          .replace(/\s+\]$/, "]");
        const clean = !/\s/.test(joined);
        return {
          from: 0,
          to: written.length,
          problem: `An argument ends at a space, so the server reads "${show(text)}" as all of the flags and finds no closing "]"`,
          advice: clean
            ? `Write the flags without spaces: "${show(joined)}".`
            : "Separate the flags with commas and no spaces, or put the whole argument in quotes.",
          repair: clean
            ? { title: "Remove the spaces in the flags", newText: joined }
            : undefined,
        };
      }
    }
    const words = text.split(",");
    if (!/[[\]]/.test(text) && words.every(known)) {
      return {
        ...whole,
        problem: `The flags of ${name} must stand in square brackets, and "${show(text)}" does not`,
        advice: `Write "[${show(text)}]".`,
        repair:
          arg.quote === null && tail === ""
            ? {
                title: "Put the flags in square brackets",
                newText: `[${text}]`,
                // The words may also be the end of a target with a space in
                // it, as in "/my last".
                guess: true,
              }
            : undefined,
      };
    }
    return {
      ...whole,
      problem: `The server reads the third argument of ${name} as its flags, which must stand in square brackets, and "${show(text)}" does not`,
      advice:
        text.startsWith("[") || text.endsWith("]")
          ? ""
          : "If it belongs to the argument before it, put quotes around the two.",
    };
  }

  // The items between the commas, in the server's order. It stops at the first one it refuses.
  let offset = 1;
  for (const piece of text.slice(1, -1).split(",")) {
    const item = piece.trim();
    const from = offset + (piece.length - piece.trimStart().length);
    offset += piece.length + 1;
    if (item === "") {
      if (text.slice(1, -1).trim() === "") {
        return {
          ...whole,
          problem: `"${text}" holds no flag, and the server takes that as a flag without a name`,
          advice: "Remove the brackets, or name a flag in them.",
        };
      }
      const items = text
        .slice(1, -1)
        .split(",")
        .map((one) => one.trim())
        .filter((one) => one !== "");
      return {
        ...whole,
        problem:
          "The flags hold a comma with nothing before or after it, and the server takes the gap as a flag without a name",
        advice: `Write "[${show(items.join(","))}]".`,
        repair:
          arg.quote === null
            ? {
                title: "Remove the extra comma",
                newText: `[${items.join(",")}]`,
              }
            : undefined,
      };
    }
    const at = { from, to: from + item.length };
    const equals = item.indexOf("=");
    const flag = equals === -1 ? item : item.slice(0, equals);
    const value = equals === -1 ? "" : item.slice(equals + 1);
    const lower = flag.toLowerCase();
    if (name === "RewriteCond") {
      if (COND_FLAG_NAMES.has(lower)) continue;
      return {
        ...at,
        problem: isRuleFlag(lower)
          ? `"${show(flag)}" is a flag of RewriteRule, not of RewriteCond`
          : `RewriteCond has no flag named "${show(flag)}"`,
        advice: "Its flags are NC, OR and NV.",
      };
    }
    if (!isRuleFlag(lower)) {
      return {
        ...at,
        problem: COND_FLAG_NAMES.has(lower)
          ? `"${show(flag)}" is a flag of RewriteCond, not of RewriteRule`
          : `RewriteRule has no flag named "${show(flag)}"`,
        advice: lower === "backrefnoplus" ? 'Write "BNP".' : "",
      };
    }
    if (lower === "bne" && value === "") {
      return {
        ...at,
        problem:
          "The BNE flag needs the characters that are to stay as they are",
        advice: 'Write them after "=", as in "BNE=/".',
      };
    }
    if ((lower === "r" || lower === "redirect") && /^\d/.test(value)) {
      // Only what no table of status codes can hold; the codes in between differ by release.
      const status = Number.parseInt(value, 10);
      if (status < 100 || status > 599) {
        return {
          ...at,
          problem: `"${show(value)}" is not an HTTP status code`,
          advice: 'Write a code such as "R=301", or "R" alone for 302.',
        };
      }
    }
  }
  return null;
}

const invalidFlags: Rule = {
  meta: {
    id: "rewrite-invalid-flags",
    severity: "error",
    description:
      "The flags of a RewriteRule or RewriteCond are not in square brackets, or hold a flag the directive does not have, so the server refuses the line.",
    url: MANUAL + "#rewriteflags",
  },
  check(context) {
    const { model, report } = context;
    if (noRewriteModule(context)) return;
    for (const directive of model.directives("RewriteRule", "RewriteCond")) {
      const where = model.context(directive);
      if (!where.checked) continue;
      const line = model.rewriteRule(directive) ?? model.rewriteCond(directive);
      const arg = line?.args[2];
      if (!line || !arg || uncertain(line, 2)) continue;
      const isRule = nameIs(directive, "RewriteRule");
      const rest = directive.rawArgs.slice(arg.end + (arg.quote ? 1 : 0));
      // Text after the flags may be filled in later too.
      if (notFinal(directive, rest)) continue;
      const fault = flagFault(
        isRule ? "RewriteRule" : "RewriteCond",
        arg,
        rest,
      );
      if (!fault) continue;
      const at = locate(model, directive, arg, fault.from, fault.to);
      // A repair that leaves another fault behind is no repair.
      const { repair } = fault;
      const repaired =
        repair !== undefined &&
        at.exact &&
        flagFault(
          isRule ? "RewriteRule" : "RewriteCond",
          { ...arg, value: repair.newText },
          "",
        ) === null;
      const advice = fault.advice === "" ? "" : ` ${fault.advice}`;
      report({
        at: at.range,
        // In a block the server may skip, the line may never be read.
        severity: where.live === "yes" ? undefined : "warning",
        message: `${fault.problem}. ${refuses(where.fileKind, where.live)}${advice}`,
        fixes: repaired
          ? [
              {
                title: repair.title,
                // The server refuses the line as it is. The fix is safe when
                // there is one way to read what was written.
                applicability: repair.guess ? "manual" : "safe",
                edits: [{ range: at.range, newText: repair.newText }],
              },
            ]
          : undefined,
      });
    }
  },
};

// ---------------------------------------------------------------------------
// rewrite-invalid-pattern

/** The tests of a RewriteCond that look at a file or a URL: the whole pattern is one of these. */
const COND_FILE_TESTS = /^-[fdshlLFUx]$/;
/** The number comparisons of a RewriteCond: `-lt5`, `-ge10`. */
const COND_NUMBER_TESTS = /^-(?:lt|le|gt|ge|eq|ne)./;

/** True when the server compiles the pattern of a RewriteCond as a regular expression. */
const condPatternIsRegex = (pattern: string): boolean =>
  !/^[=<>]/.test(pattern) &&
  !COND_FILE_TESTS.test(pattern) &&
  !COND_NUMBER_TESTS.test(pattern);

const invalidPattern: Rule = {
  meta: {
    id: "rewrite-invalid-pattern",
    severity: "error",
    description:
      "The pattern of a RewriteRule or RewriteCond is not a valid regular expression, so the server refuses the line.",
    url: MANUAL + "#rewriterule",
  },
  check(context) {
    const { model, report } = context;
    if (noRewriteModule(context)) return;
    for (const directive of model.directives("RewriteRule", "RewriteCond")) {
      const where = model.context(directive);
      if (!where.checked) continue;
      const rule = model.rewriteRule(directive);
      const cond = rule ? null : model.rewriteCond(directive);
      const line = rule ?? cond;
      if (!line || line.pattern === null) continue;
      // A line with one argument is refused for that, and has no pattern to speak of.
      const index = rule ? 0 : 1;
      const arg = line.args[index];
      if (!arg || line.args.length < 2 || uncertain(line, index)) continue;
      if (cond && (cond.isExpr || !condPatternIsRegex(cond.pattern!))) continue;
      const { pattern } = line;
      const fault = patternFault(pattern);
      if (!fault) continue;
      const from = (line.negated ? 1 : 0) + fault.index;
      const at = locate(model, directive, arg, from, from + 1);
      report({
        at: at.range,
        // In a block the server may skip, the line may never be read.
        severity: where.live === "yes" ? undefined : "warning",
        message: `"${show(pattern)}" is not a valid regular expression: ${fault.problem}. ${refuses(where.fileKind, where.live)} ${fault.advice}`,
      });
    }
  },
};

// ---------------------------------------------------------------------------
// rewrite-in-non-directory-section

/** The sections in which a rule is matched against the whole file path. */
const FILE_PATH_SECTIONS = new Set([
  "Location",
  "LocationMatch",
  "Files",
  "FilesMatch",
  "If",
  "ElseIf",
  "Else",
]);

/** Patterns that match every path, so it does not matter which path the server tests. */
const MATCHES_ALL = new Set([
  "",
  "^",
  "$",
  ".*",
  "^.*",
  ".*$",
  "^.*$",
  "(.*)",
  "^(.*)",
  "(.*)$",
  "^(.*)$",
]);

/**
 * True when a rule does the same whatever path its pattern is tested
 * against: the pattern matches everything, nothing of the match is used
 * (`$0` to `$9`), and the target is `-`, a path from the root or a full
 * URL. Such a rule is the section's own filter with an action, as in
 *
 *     <Location "/healthz">
 *         RewriteRule ^ - [R=204,L]
 *     </Location>
 *
 * and moving it out of the section would make it run for every request.
 */
function sameForAnyPath(line: RewriteRuleLine): boolean {
  if (line.negated || line.pattern === null) return false;
  if (!MATCHES_ALL.has(line.pattern)) return false;
  const [, target, flags] = line.args;
  if (!target || !line.flagsValid) return false;
  if (/\$\d/.test(target.value) || /\$\d/.test(flags?.value ?? "")) {
    return false;
  }
  return (
    target.value === "-" || /^(?:\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(target.value)
  );
}

const inLocation: Rule = {
  meta: {
    id: "rewrite-in-non-directory-section",
    severity: "information",
    description:
      "A RewriteRule is inside <Location>, <Files> or <If>, where its pattern is matched against the file path.",
    url: MANUAL + "#rewriterule",
  },
  check(context) {
    const { model, report } = context;
    if (noRewriteModule(context)) return;
    for (const rule of model.directives("RewriteRule")) {
      const inner = model.context(rule).directories.at(-1);
      if (!inner || !FILE_PATH_SECTIONS.has(inner.which)) continue;
      // A rule the server ignores is reported as that, and as nothing else.
      if (ignoredForEngine(context, rule)) continue;
      const line = model.rewriteRule(rule);
      const pattern = line?.pattern ?? null;
      const judged = line !== null && pattern !== null && !uncertain(line, 0);
      // The path that is tested makes no difference to such a rule.
      if (judged && !uncertain(line, 2) && sameForAnyPath(line)) continue;
      // A proxied request has "proxy:" and the backend URL in place of a
      // file path, and on Windows a file path starts with a drive letter.
      const neverMatches =
        judged &&
        leadingNonSlashLiteral(pattern) > 0 &&
        !/^\^(?:proxy|[a-z]:)/i.test(pattern) &&
        handOverAt(model, rule).otherFrom >= rule.range.start.offset;
      const target =
        model.fileKind === "htaccess"
          ? `the top level of this file, outside the <${inner.name}>`
          : "the virtual host or a <Directory>";
      // Outside the section the rule runs for every request, so what the
      // section tested has to go with it.
      const advice =
        inner.target === "expression"
          ? `Move the rule to ${target}, with the test as a RewriteCond.`
          : inner.target === "file-name"
            ? `Move the rule to ${target}, and put the file name of the <${inner.name}> into its pattern.`
            : // Not "or a <Directory>": the one this URL leads to has the path removed.
              `Move the rule to the virtual host, and put the path of the <${inner.name}> into its pattern.`;
      if (!neverMatches) {
        report({
          at: rule,
          message: `Inside <${inner.name}> the server tests a RewriteRule pattern against the whole file path, such as /srv/www/site/index.html, which the manual calls unsupported. ${advice}`,
        });
        continue;
      }
      const effect = line.negated
        ? `"${show(pattern)}" never matches and this rule runs for every request`
        : `"${show(pattern)}" never matches`;
      report({
        at: rule,
        severity: "warning",
        message: `Inside <${inner.name}> the server tests a RewriteRule pattern against the whole file path, which starts with "/", so ${effect}. ${advice}`,
      });
    }
  },
};

export const rules: Rule[] = [
  invalidFlags,
  invalidPattern,
  withoutEngine,
  condWithoutRule,
  patternLeadingSlashInDirectory,
  patternNoLeadingSlashAtServerLevel,
  requestFilenameAtServerLevel,
  rulesDroppedByNestedSection,
  vhostRulesNotInherited,
  unknownVariable,
  redirectDoubleSlash,
  inLocation,
];
