/**
 * Request environment variables: every line that sets one, every place one
 * is read, and whether a value can reach a reader in time.
 */
import type {
  Argument,
  Directive,
  Document,
  Node,
  Range,
  Section,
} from "../ast.ts";
import { isStartupVariable } from "./defines.ts";
import {
  autoVariable,
  namedGroups,
  OPAQUE_SETTERS,
  phaseRank,
  type AutoVariable,
  type EnvPhase,
} from "./env-data.ts";
import type { MacroModel } from "./macros.ts";
import type { ModuleModel } from "./modules.ts";
import { envReadsInExpr, type ExprMode } from "./parsers/expr.ts";
import { parseHeaderLine } from "./parsers/header.ts";
import { parseCustomLog, parseLogFormat } from "./parsers/log.ts";
import { parseRequire } from "./parsers/require.ts";
import {
  parseRewriteCond,
  parseRewriteRule,
  rewriteEnvReads,
} from "./parsers/rewrite.ts";
import { parseSetEnvIf } from "./parsers/setenvif.ts";
import { rangeWithin, rawArgsRange } from "./ranges.ts";
import type { PlaceIndex, ScopeModel, ScopeRelation } from "./scope.ts";
import type { DirectoryLikeSection, NodeContext } from "./sections.ts";
import type { Tri } from "./tri.ts";

export type EnvSetterKind =
  | "SetEnv"
  | "PassEnv"
  | "UnsetEnv"
  /** `SetEnvIf`, `SetEnvIfNoCase`, `SetEnvIfExpr`, `BrowserMatch` and `BrowserMatchNoCase`. */
  | "SetEnvIf"
  /** The `E=` flag of a `RewriteRule`. */
  | "RewriteRule";

/**
 * What a removing line can take away.
 *
 * - "mod-env": `UnsetEnv`. It cancels `SetEnv` and `PassEnv` lines only:
 *   those above it in the same section, and those of the sections around
 *   it. A value that `SetEnvIf` or a `RewriteRule` gave stays.
 * - "request": `!VAR` of the `SetEnvIf` family and `E=!VAR`. When its test
 *   matches, the line takes the variable out of the request as it is at
 *   that moment, whoever put it there. `SetEnv` and `PassEnv` add their
 *   values later in the request, so those stay.
 */
export type EnvRemoval = "mod-env" | "request";

export interface EnvSetter {
  directive: Directive;
  kind: EnvSetterKind;
  /** The variable name as written. */
  name: string;
  /** The name in lower case. Variables are looked up without case. */
  key: string;
  /** The value text as written; null when the line gives none. */
  value: string | null;
  /**
   * True when the line gives no value but takes one away: `UnsetEnv`,
   * `!VAR`, `E=!VAR`. Which values it can take away is in `removes`.
   */
  unset: boolean;
  /** What the line takes away when `unset` is true; null for a line that sets. */
  removes: EnvRemoval | null;
  /** When the line runs. */
  phase: EnvPhase;
  /** Where the line stands. */
  context: NodeContext;
  /** True outside every directory-like section in a server config (inside `<VirtualHost>` counts). */
  serverLevel: boolean;
  /** True when the line only acts if a test matches (`SetEnvIf`, `RewriteRule`); false for mod_env. */
  conditional: boolean;
  /**
   * True when a client can make this line fire by sending a request header:
   * a `SetEnvIf` or `SetEnvIfNoCase` whose attribute is a plain name that is
   * used as a variable. The server looks for a header of that name first.
   */
  forgeable: boolean;
  /**
   * True for a `RewriteRule` in a directory-like section or `.htaccess`
   * that rewrites to another path without `R`, `P`, `F` or `G`. The request
   * starts again, and the variable is then called `REDIRECT_<name>`.
   */
  renamedByRedirect: boolean;
  /** The word that names the variable, when it is an argument of its own. */
  argument: Argument | null;
  /** The place to underline. */
  range: Range;
}

export type EnvReaderKind =
  /** `%{VAR}e` in a `Header` or `RequestHeader` value. Unset prints `(null)`. */
  | "header-format"
  /** `%{VAR}e` in a `LogFormat` or `CustomLog` format. Unset prints `-`. */
  | "log-format"
  /** `env=VAR` or `env=!VAR` on `Header`, `RequestHeader` or `CustomLog`. */
  | "env-condition"
  /** `reqenv('VAR')` or `%{reqenv:VAR}` in an expression: the request only. */
  | "reqenv"
  /** `env('VAR')`, `%{env:VAR}` or `%{ENV:VAR}` in an expression: the request, then the server's own start-up environment. */
  | "env"
  /** `osenv('VAR')` in an expression: the start-up environment only. */
  | "osenv"
  /** `%{ENV:VAR}` in a `RewriteCond` or `RewriteRule`: the request, then the start-up environment. */
  | "rewrite-env"
  /** `Require env VAR`. */
  | "require-env"
  /** The attribute of `SetEnvIf VAR regex ...`, when no request header has that name. */
  | "setenvif-attribute"
  /** `Allow from env=VAR` and `Deny from env=VAR`. */
  | "access-compat-env";

export interface EnvReader {
  /** The directive, or the `<If>` or `<ElseIf>` section, that reads. */
  node: Directive | Section;
  kind: EnvReaderKind;
  name: string;
  key: string;
  /** When the read happens. */
  phase: EnvPhase;
  /** Where the reader stands. For a section this is the place of the section itself. */
  context: NodeContext;
  /** True for `env=!VAR` and `Require not env VAR`. */
  negated: boolean;
  /** True when the same line also has `env=VAR` for this variable, so the read only happens when it is set. */
  guarded: boolean;
  /** True when the reader also looks in the server's start-up environment (`env`, `osenv`, `rewrite-env`). */
  osFallback: boolean;
  /** True when a request header of the same name is read first (`setenvif-attribute`). */
  forgeable: boolean;
  /** True for a reader that decides access: `Require env`, `Require expr`, `Allow` and `Deny`. */
  accessControl: boolean;
  argument: Argument | null;
  /** The place of the reference in the file. */
  range: Range;
}

/**
 * How a setter's place relates to a reader's. The values of
 * `ScopeRelation`, read as "the setter is ... the reader", plus:
 *
 * - "not-inherited": a `RewriteRule` at main-server level and a reader in
 *   a virtual host that does not inherit the main server's rules.
 */
export type EnvScope = ScopeRelation | "not-inherited";

/** Whether the setter has run by the time the reader looks. */
export type EnvTiming = "before" | "after" | "unknown";

export interface SetterMatch {
  setter: EnvSetter;
  scope: EnvScope;
  timing: EnvTiming;
  /**
   * Whether a removing line takes this setter's value away again before
   * the reader looks. Measured with httpd 2.4:
   *
   *     SetEnv B 1                  SetEnvIf Request_URI "^" A=1
   *     UnsetEnv B                  UnsetEnv A
   *     Header set X "%{B}e"        Header set X "%{A}e"
   *     # (null): "yes"             # 1: "no"
   *
   * - "yes": an `UnsetEnv` that the server reads for certain cancels this
   *   `SetEnv` or `PassEnv` line on every request of the reader.
   * - "unknown": an `UnsetEnv` may do so (it covers part of the requests,
   *   it stands in a section the server may skip, or the order of the two
   *   sections cannot be told), or a `!VAR` or `E=!VAR` line runs between
   *   the setter and the reader. Such a line only acts when its test
   *   matches.
   * - "no": nothing does. Always "no" for a setter whose place cannot
   *   apply to the reader, and for the removing lines themselves.
   */
  removed: Tri;
}

export interface AutoMatch {
  variable: AutoVariable;
  /**
   * Whether the server can set it at all: the module is loaded, and for
   * `SSL_*` an `SSLOptions +StdEnvVars` applies, for `SCRIPT_URL` the
   * rewrite engine is on, for `REDIRECT_X` something sets `X`, for
   * `MATCH_X` a regex section around the reader has a group named `x`.
   */
  available: Tri;
  timing: EnvTiming;
}

/**
 * - "set": a setter whose place covers the reader runs before it.
 * - "partly": such a setter exists only for part of the reader's requests
 *   (it stands in a section below the reader's place).
 * - "auto": no line sets it in time, but the server sets it by itself.
 * - "external": it is in `knownVariables`, or the file has directives of
 *   modules that can set any variable (Lua, Perl, ModSecurity, mod_jk).
 * - "too-late": setters cover the reader but all run after it.
 * - "out-of-scope": setters exist, but none can apply to the reader's requests.
 * - "never-set": nothing in the file sets it.
 */
export type EnvStatus =
  | "set"
  | "partly"
  | "auto"
  | "external"
  | "too-late"
  | "out-of-scope"
  | "never-set";

/**
 * The lists of an `EnvResolution` are made when they are first read.
 * `status`, `setterCount`, `reaching`, `visible` and `removed` cost as much
 * as there are lines near the reader. `setters` and `unsetters` are as long
 * as the file has lines for the name: a rule that runs for every reader
 * should ask the first group when that answers its question.
 */
export interface EnvResolution {
  name: string;
  key: string;
  /** Every line that sets the variable, with its scope and timing as seen from the reader. In file order. */
  readonly setters: SetterMatch[];
  /** How many lines set the variable: the length of `setters`, found without making the list. */
  readonly setterCount: number;
  /**
   * Every line that takes the variable away, with its scope and timing as
   * seen from the reader. A line is listed whether or not it can take
   * anything away here: `removed` says what the lines do to the setters.
   */
  readonly unsetters: SetterMatch[];
  /**
   * The setters whose place can apply to the reader's requests: scope
   * "same", "enclosing", "enclosed" or "unknown", whatever the timing. The
   * part of `setters` that most rules look at, found without the full list.
   */
  readonly reaching: SetterMatch[];
  /** The setters that can reach the reader: those of `reaching` whose timing is not "after". */
  readonly visible: SetterMatch[];
  /**
   * The setters of the main server's `RewriteRule` lines that the reader's
   * virtual host does not run: those of `setters` with the scope
   * "not-inherited".
   */
  readonly notInherited: SetterMatch[];
  /**
   * Whether the removing lines leave nothing of `visible`: "yes" when
   * there are visible setters and each one is taken away again for
   * certain, "no" when one of them is not touched (or none is visible),
   * "unknown" otherwise. `status` does not count this: a variable that is
   * "set" and then removed for certain reads as empty.
   */
  readonly removed: Tri;
  /** Set when the server sets the variable by itself. */
  auto: AutoMatch | null;
  /** True when the name is in `knownVariables`. */
  known: boolean;
  /** True when the file has directives that can set variables in ways not followed here. */
  opaque: boolean;
  /** True when a `PassEnv` line names the variable: the writer says it is in the start-up environment. */
  passEnv: boolean;
  /** True for a name the start-up environment usually has (`PATH`, `HOME`, `APACHE_*` ...). */
  startup: boolean;
  /**
   * Whether a macro used in the reader's scope may set the variable (see
   * `MacroModel.maySetVariable`). The lines of a `<Macro>` body are not in
   * `setters`, and `status` does not count them: a rule that reports
   * "never set" or "too late" should first check that this is "no".
   */
  macro: Tri;
  status: EnvStatus;
}

/** Whether a virtual host takes over the rewrite rules of the main server, and how. */
export interface RewriteInheritance {
  /**
   * "yes" when the host has `RewriteOptions Inherit` or `InheritBefore`,
   * or the main server has `InheritDown` or `InheritDownBefore` and the
   * host does not say `IgnoreInherit`. "unknown" when a `RewriteOptions`
   * line that decides it holds a template tag, sits in a section that may
   * be skipped, or may come from a macro; and when only the main server
   * has `Inherit` while the host has no `RewriteOptions` line (the server
   * then hands the main server's options down to the host).
   */
  inherits: Tri;
  /**
   * Where the main server's rules go: "after" the host's own (`Inherit`,
   * `InheritDown`) or "before" them (`InheritBefore`, `InheritDownBefore`).
   * Null when nothing is inherited for certain.
   */
  order: "before" | "after" | null;
  /** The `RewriteOptions` line that makes the host inherit; null when none does for certain. */
  line: Directive | null;
}

export interface EnvModel {
  /** Every line that sets or removes a variable, in file order. */
  readonly setters: readonly EnvSetter[];
  /** Every place a variable is read, in file order. */
  readonly readers: readonly EnvReader[];
  /** The setters of one variable. Names ignore case. */
  settersOf(name: string): readonly EnvSetter[];
  /** The readers of one variable. */
  readersOf(name: string): readonly EnvReader[];
  /** The setters one directive holds. */
  settersIn(directive: Directive): readonly EnvSetter[];
  /** The readers one directive or `<If>` section holds. */
  readersIn(node: Directive | Section): readonly EnvReader[];
  /** True when the file has a line whose variable name is a template tag or a `${...}`, so the list of setters is not complete. */
  readonly hasUnknownSetter: boolean;
  /** The directives and raw blocks found that can set variables in ways not followed here. */
  readonly opaqueSetters: readonly (Directive | Section)[];
  /**
   * Answers "is this variable set for this reader, by which lines, and in
   * time?".
   *
   *     SetEnv APP_ENV production
   *     <If "reqenv('APP_ENV') == 'production'">
   *
   *     const reader = model.env.readersIn(ifSection)[0];
   *     model.env.resolve(reader).status      // "too-late"
   *     model.env.resolve(reader).setters[0]  // the SetEnv line, scope "same", timing "after"
   */
  resolve(reader: EnvReader): EnvResolution;
  /**
   * The same question for a name read at a node in a given phase, for
   * readers this model does not collect.
   */
  resolveAt(name: string, node: Node, phase: EnvPhase): EnvResolution;
  /**
   * Whether a virtual host runs the main server's rewrite rules. A
   * `RewriteRule` setter at main-server level has the scope
   * "not-inherited" for a reader in a host where this is "no".
   */
  rewriteInheritance(virtualHost: Section): RewriteInheritance;
}

export interface EnvSettings {
  knownVariables: readonly string[];
  /** Replaces the built-in list of third-party prefixes when given. */
  knownVariablePrefixes: readonly string[] | undefined;
  fileKind: "server" | "htaccess";
}

const usesVariable = (argument: Argument | undefined): boolean =>
  argument !== undefined &&
  (argument.templated || (argument.variables?.length ?? 0) > 0);

const OS_READERS: ReadonlySet<EnvReaderKind> = new Set<EnvReaderKind>([
  "env",
  "osenv",
  "rewrite-env",
]);

const push = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

const timingOf = (
  setter: EnvSetter,
  relation: EnvScope,
  phase: EnvPhase,
  offset: number,
): EnvTiming => {
  const a = phaseRank(setter.phase);
  const b = phaseRank(phase);
  if (a !== b) return a < b ? "before" : "after";
  // Same step of the request: one module runs its lines in merged order,
  // outer sections first, then by line.
  if (relation === "enclosing") return "before";
  if (relation === "enclosed") return "after";
  if (relation === "unknown") return "unknown";
  return setter.directive.range.start.offset < offset ? "before" : "after";
};

/** A line as a reader in step `phase` at `offset` sees it, with nothing taken away yet. */
const matchOf = (
  setter: EnvSetter,
  relation: EnvScope,
  phase: EnvPhase,
  offset: number,
): SetterMatch => ({
  setter,
  scope: relation,
  timing: timingOf(setter, relation, phase, offset),
  removed: "no",
});

const removalOf = (kind: EnvSetterKind, unset: boolean): EnvRemoval | null => {
  if (!unset) return null;
  return kind === "UnsetEnv" ? "mod-env" : "request";
};

/** True for a scope that lets a line apply to the requests of the reader. */
const reaches = (relation: EnvScope): boolean =>
  relation === "same" ||
  relation === "enclosing" ||
  relation === "enclosed" ||
  relation === "unknown";

/** A line near a reader, with how its place relates to the reader's. */
interface Related {
  setter: EnvSetter;
  scope: EnvScope;
}

/** The lines of one server level (the main server's or one virtual host's). */
interface Level {
  /** In file order. */
  lines: EnvSetter[];
  /** The earliest step of the request any of the lines runs in. */
  minRank: number;
  /** True when a line is not a server-level `RewriteRule`: such a line reaches every reader below. */
  plain: boolean;
}

/**
 * Entries of the full list that many readers share: the lines that do not
 * reach them. `late` differs from `early` only in the lines of the
 * reader's own step, whose timing depends on which comes first in the
 * file: `early` is right for the lines above the reader, `late` for the
 * others. Null when no line is in that step.
 */
interface Base {
  early: SetterMatch[];
  late: SetterMatch[] | null;
}

/** The same for the lines in the sections of one virtual host, as its own readers see them. */
interface HostPatch extends Base {
  /** The place of each entry in the full list. */
  at: number[];
}

/** Which shared full list fits a reader. */
type ReaderClass =
  /** In the main server. */
  | "main"
  /** In a virtual host that runs the main server's rewrite rules, or may. */
  | "host"
  /** In a virtual host that does not run them. */
  | "host-alone";

/**
 * The lines of one variable that set it, or the ones that take it away,
 * sorted so that a reader finds the lines near it without a look at the
 * others.
 */
interface Side {
  /** In file order. */
  lines: readonly EnvSetter[];
  /** The place of each line in `lines`. */
  ordinal: Map<EnvSetter, number>;
  /** Where the directive of each line starts. */
  offsets: number[];
  /** The lines outside every directory-like section, by virtual host (null: the main server). */
  levels: Map<Section | null, Level>;
  /** The other lines, by place. Null when there are none. */
  inSections: PlaceIndex<EnvSetter> | null;
  /** The lines in the sections of each virtual host. */
  hostSections: Map<Section, EnvSetter[]>;
  /**
   * The answers of `relatedIn`, by the place of the reader. In each list
   * the lines whose scope is "enclosed" come last.
   */
  related: WeakMap<NodeContext, readonly Related[]>;
  bases: Map<string, Base>;
  patches: Map<Section, Map<EnvPhase, HostPatch>>;
}

/**
 * A list this long or shorter is kept with its resolution. Longer ones are
 * kept only until another resolution asks for a long list, then made again
 * when asked for again: a file can have thousands of readers.
 */
const KEPT_LIST = 64;
/** How many `Related` entries the model keeps for readers that share a place. */
const KEPT_RELATIONS = 500_000;

/** How many numbers of a sorted list are below `value`. */
const countBelow = (sorted: readonly number[], value: number): number => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle]! < value) low = middle + 1;
    else high = middle;
  }
  return low;
};

/** The answer for a host that takes over the main server's rules for certain. */
const inherited = (
  line: Directive,
  order: "before" | "after",
): RewriteInheritance => ({ inherits: "yes", order, line });

/** True when an `SSLOptions` line exports the `SSL_*` variables. */
const turnsOnStdEnvVars = (directive: Directive): boolean =>
  directive.args.some((arg) =>
    /^\+?(?:StdEnvVars|ExportCertData)$/i.test(arg.value),
  );

export function createEnvModel(
  document: Document,
  scope: ScopeModel,
  modules: ModuleModel,
  macros: MacroModel,
  settings: EnvSettings,
): EnvModel {
  interface Collected {
    setters: EnvSetter[];
    readers: EnvReader[];
    settersByKey: Map<string, EnvSetter[]>;
    readersByKey: Map<string, EnvReader[]>;
    settersByNode: Map<Directive, EnvSetter[]>;
    readersByNode: Map<Directive | Section, EnvReader[]>;
    hasUnknownSetter: boolean;
    opaqueSetters: (Directive | Section)[];
    passEnv: Set<string>;
  }
  const known = new Set(
    settings.knownVariables.map((name) => name.toLowerCase()),
  );
  const auto = (name: string): AutoVariable | null =>
    autoVariable(name, settings.knownVariablePrefixes);

  /** The place in the file of a part of the raw argument text; all of it when the part cannot be found. */
  const rawRange = (directive: Directive, start: number, end: number): Range =>
    rawArgsRange(directive, start, end, document.text) ?? directive.argsRange;

  const collect = (): Collected => {
    const out: Collected = {
      setters: [],
      readers: [],
      settersByKey: new Map(),
      readersByKey: new Map(),
      settersByNode: new Map(),
      readersByNode: new Map(),
      hasUnknownSetter: false,
      opaqueSetters: [],
      passEnv: new Set(),
    };

    const addSetter = (
      directive: Directive,
      context: NodeContext,
      fields: Pick<EnvSetter, "kind" | "name" | "value" | "unset" | "phase"> &
        Partial<Pick<EnvSetter, "renamedByRedirect" | "argument" | "range">>,
    ): void => {
      if (fields.name === "") return;
      out.setters.push({
        directive,
        context,
        key: fields.name.toLowerCase(),
        serverLevel: !context.perDirectory,
        conditional:
          fields.kind === "SetEnvIf" || fields.kind === "RewriteRule",
        forgeable: false,
        renamedByRedirect: false,
        argument: null,
        range: fields.argument?.range ?? directive.range,
        removes: removalOf(fields.kind, fields.unset),
        ...fields,
      });
    };

    const addReader = (
      node: Directive | Section,
      context: NodeContext,
      fields: Pick<EnvReader, "kind" | "name" | "phase" | "range"> &
        Partial<Pick<EnvReader, "negated" | "argument" | "accessControl">>,
    ): void => {
      if (fields.name === "") return;
      out.readers.push({
        node,
        context,
        key: fields.name.toLowerCase(),
        negated: false,
        guarded: false,
        osFallback: OS_READERS.has(fields.kind),
        forgeable: fields.kind === "setenvif-attribute",
        accessControl: false,
        argument: null,
        ...fields,
      });
    };

    /** Adds the `reqenv()`, `env()` and `osenv()` reads of one expression. */
    const addExprReads = (
      node: Directive | Section,
      context: NodeContext,
      phase: EnvPhase,
      text: string,
      mode: ExprMode,
      place: { argument: Argument; offset: number } | { range: Range },
      accessControl = false,
    ): void => {
      for (const read of envReadsInExpr(text, mode)) {
        const range =
          "argument" in place
            ? rangeWithin(
                place.argument,
                place.offset + read.start,
                place.offset + read.end,
              )
            : place.range;
        addReader(node, context, {
          kind: read.fn,
          name: read.name,
          phase,
          range,
          accessControl,
          argument: "argument" in place ? place.argument : null,
        });
      }
    };

    const modEnv = (directive: Directive, context: NodeContext): void => {
      const lower = directive.name.toLowerCase();
      const phase: EnvPhase = "fixups-env";
      if (lower === "setenv") {
        const [name, value] = directive.args;
        if (!name) return;
        if (usesVariable(name)) {
          out.hasUnknownSetter = true;
          return;
        }
        addSetter(directive, context, {
          kind: "SetEnv",
          name: name.value,
          value: value?.value ?? null,
          unset: false,
          phase,
          argument: name,
        });
        return;
      }
      for (const argument of directive.args) {
        if (usesVariable(argument)) {
          if (lower === "passenv") out.hasUnknownSetter = true;
          continue;
        }
        if (lower === "passenv") out.passEnv.add(argument.value.toLowerCase());
        addSetter(directive, context, {
          kind: lower === "passenv" ? "PassEnv" : "UnsetEnv",
          name: argument.value,
          value: null,
          unset: lower === "unsetenv",
          phase,
          argument,
        });
      }
    };

    const setEnvIf = (directive: Directive, context: NodeContext): void => {
      const line = parseSetEnvIf(directive);
      if (!line) return;
      const phase: EnvPhase = context.perDirectory
        ? "header-parser"
        : "post-read-request";
      if (directive.args.some(usesVariable)) out.hasUnknownSetter = true;
      for (const variable of line.variables) {
        if (usesVariable(variable.arg)) continue;
        addSetter(directive, context, {
          kind: "SetEnvIf",
          name: variable.name,
          value: variable.value,
          unset: variable.unset,
          phase,
          argument: variable.arg,
        });
      }
      if (line.expression && !line.expression.templated) {
        addExprReads(
          directive,
          context,
          phase,
          line.expression.value,
          "condition",
          {
            argument: line.expression,
            offset: 0,
          },
        );
      }
    };

    const rewrite = (directive: Directive, context: NodeContext): void => {
      const phase: EnvPhase = context.perDirectory
        ? "fixups-rewrite"
        : "translate-name";
      const readsIn = (text: string, start: number): void => {
        for (const read of rewriteEnvReads(text)) {
          addReader(directive, context, {
            kind: "rewrite-env",
            name: read.name,
            phase,
            range: rawRange(directive, start + read.start, start + read.end),
          });
        }
      };
      const cond = parseRewriteCond(directive);
      if (cond) {
        const [first, second] = cond.args;
        if (cond.isExpr && second) {
          addExprReads(directive, context, phase, second.value, "condition", {
            range: rawRange(directive, second.start, second.end),
          });
        } else if (first) {
          readsIn(first.value, first.start);
        }
        return;
      }
      const rule = parseRewriteRule(directive);
      if (!rule) return;
      const [, substitution, flags] = rule.args;
      if (substitution) readsIn(substitution.value, substitution.start);
      if (flags) readsIn(flags.value, flags.start);
      const renamed =
        context.perDirectory &&
        rule.substitution !== null &&
        rule.substitution !== "-" &&
        !["R", "P", "F", "G"].some((key) => rule.hasFlag(key));
      for (const change of rule.env) {
        if (change.name.includes("{{") || change.name.includes("${")) {
          out.hasUnknownSetter = true;
          continue;
        }
        addSetter(directive, context, {
          kind: "RewriteRule",
          name: change.name,
          value: change.value,
          unset: change.unset,
          phase,
          renamedByRedirect: renamed && !change.unset,
          range: flags
            ? rawRange(
                directive,
                flags.start + change.flag.start,
                flags.start + change.flag.end,
              )
            : directive.range,
        });
      }
    };

    const headers = (directive: Directive, context: NodeContext): void => {
      const line = parseHeaderLine(directive);
      if (!line) return;
      let phase: EnvPhase;
      if (line.early) phase = "early-headers";
      else if (line.direction === "request") phase = "fixups-request-header";
      else phase = "response-headers";
      if (line.formatArg) {
        for (const token of line.format) {
          if (token.spec !== "e" || token.arg === null) continue;
          addReader(directive, context, {
            kind: "header-format",
            name: token.arg,
            phase,
            argument: line.formatArg,
            range: rangeWithin(line.formatArg, token.start, token.end),
          });
        }
        if (line.valueExpr !== null) {
          addExprReads(directive, context, phase, line.valueExpr, "string", {
            argument: line.formatArg,
            offset: line.formatArg.value.length - line.valueExpr.length,
          });
        }
      }
      if (line.clause && line.envCondition) {
        addReader(directive, context, {
          kind: "env-condition",
          name: line.envCondition.name,
          negated: line.envCondition.negated,
          phase,
          argument: line.clause,
          range: line.clause.range,
        });
      }
      if (line.clause && line.exprCondition !== null) {
        addExprReads(
          directive,
          context,
          phase,
          line.exprCondition,
          "condition",
          {
            argument: line.clause,
            offset: line.clause.value.length - line.exprCondition.length,
          },
        );
      }
    };

    const logs = (directive: Directive, context: NodeContext): void => {
      const phase: EnvPhase = "logging";
      let formatArg: Argument | null = null;
      if (directive.name.toLowerCase() === "logformat") {
        formatArg = directive.args[0] ?? null;
      } else {
        const line = parseCustomLog(directive);
        if (!line) return;
        if (line.nickname === null) formatArg = line.formatArg;
        if (line.clause && line.envCondition) {
          addReader(directive, context, {
            kind: "env-condition",
            name: line.envCondition.name,
            negated: line.envCondition.negated,
            phase,
            argument: line.clause,
            range: line.clause.range,
          });
        }
        if (line.clause && line.exprCondition !== null) {
          addExprReads(
            directive,
            context,
            phase,
            line.exprCondition,
            "condition",
            {
              argument: line.clause,
              offset: line.clause.value.length - line.exprCondition.length,
            },
          );
        }
      }
      if (!formatArg || formatArg.templated) return;
      for (const token of parseLogFormat(formatArg.value)) {
        if (token.spec !== "e" || token.arg === null) continue;
        addReader(directive, context, {
          kind: "log-format",
          name: token.arg,
          phase,
          argument: formatArg,
          range: rangeWithin(formatArg, token.start, token.end),
        });
      }
    };

    const access = (directive: Directive, context: NodeContext): void => {
      const phase: EnvPhase = "access";
      const line = parseRequire(directive);
      if (line) {
        if (line.provider === "env") {
          for (const argument of line.args) {
            if (usesVariable(argument)) continue;
            addReader(directive, context, {
              kind: "require-env",
              name: argument.value,
              negated: line.negated,
              phase,
              argument,
              range: argument.range,
              accessControl: true,
            });
          }
        } else if (line.provider === "expr" && line.expression !== null) {
          const only = line.args.length === 1 ? line.args[0]! : null;
          addExprReads(
            directive,
            context,
            phase,
            line.expression,
            "condition",
            only && only.value === line.expression
              ? { argument: only, offset: 0 }
              : { range: directive.argsRange },
            true,
          );
        }
        return;
      }
      // Allow from env=VAR, Deny from env=!VAR
      const [from, ...words] = directive.args;
      if (from?.value.toLowerCase() !== "from") return;
      for (const word of words) {
        const match = /^env=(!?)(.+)$/i.exec(word.value);
        if (!match || usesVariable(word)) continue;
        addReader(directive, context, {
          kind: "access-compat-env",
          name: match[2]!,
          negated: match[1] === "!",
          phase,
          argument: word,
          range: word.range,
          accessControl: true,
        });
      }
    };

    const opaque = new Set(OPAQUE_SETTERS.map((name) => name.toLowerCase()));
    // Looked up with a name of the file, so a map: a plain object would also
    // answer for "constructor" and "__proto__".
    const handlers = new Map<
      string,
      (directive: Directive, context: NodeContext) => void
    >([
      ["setenv", modEnv],
      ["passenv", modEnv],
      ["unsetenv", modEnv],
      ["setenvif", setEnvIf],
      ["setenvifnocase", setEnvIf],
      ["setenvifexpr", setEnvIf],
      ["browsermatch", setEnvIf],
      ["browsermatchnocase", setEnvIf],
      ["rewriterule", rewrite],
      ["rewritecond", rewrite],
      ["header", headers],
      ["requestheader", headers],
      ["customlog", logs],
      ["globallog", logs],
      ["logformat", logs],
      ["require", access],
      ["allow", access],
      ["deny", access],
    ]);

    // One pass over every node. A node in a place that is not checked (a
    // macro body, a raw body, a section the server skips) is left out.
    for (const node of scope.nodes) {
      if (node.type === "directive") {
        const lower = node.name.toLowerCase();
        const isOpaque = opaque.has(lower);
        const handler = handlers.get(lower);
        if (!isOpaque && !handler) continue;
        const context = scope.context(node);
        if (!context.checked) continue;
        if (isOpaque) out.opaqueSetters.push(node);
        handler?.(node, context);
      } else if (node.type === "section") {
        const context = scope.context(node);
        if (!context.checked) continue;
        const info = scope.section(node);
        if (info.kind === "raw") {
          // A Lua or Perl block can set any variable.
          out.opaqueSetters.push(node);
          continue;
        }
        if (!scope.inside(node).checked) continue;
        if (
          info.kind === "directory-like" &&
          (info.which === "If" || info.which === "ElseIf") &&
          info.pathArg &&
          !info.pathArg.templated
        ) {
          const single = node.args.length === 1;
          addExprReads(
            node,
            context,
            "if-conditions",
            single ? info.pathArg.value : node.rawArgs.trim(),
            "condition",
            single
              ? { argument: info.pathArg, offset: 0 }
              : { range: node.argsRange },
          );
        }
      }
    }

    for (const setter of out.setters) {
      push(out.settersByKey, setter.key, setter);
      push(out.settersByNode, setter.directive, setter);
    }

    // A SetEnvIf attribute that is a plain name is a header first. It is
    // listed as a variable read only when the name is used as a variable.
    for (const directive of scope.directives("SetEnvIf", "SetEnvIfNoCase")) {
      const line = parseSetEnvIf(directive);
      const attribute = line?.attribute;
      if (!attribute?.arg || attribute.kind !== "name") continue;
      if (usesVariable(attribute.arg)) continue;
      const key = attribute.value.toLowerCase();
      const isVariable =
        out.settersByKey.has(key) ||
        known.has(key) ||
        auto(attribute.value) !== null;
      if (!isVariable) continue;
      const context = scope.context(directive);
      addReader(directive, context, {
        kind: "setenvif-attribute",
        name: attribute.value,
        phase: context.perDirectory ? "header-parser" : "post-read-request",
        argument: attribute.arg,
        range: attribute.arg.range,
      });
      if (out.settersByKey.has(key)) {
        for (const setter of out.settersByNode.get(directive) ?? []) {
          setter.forgeable = true;
        }
      }
    }
    out.readers.sort((a, b) => a.range.start.offset - b.range.start.offset);

    for (const reader of out.readers) {
      push(out.readersByKey, reader.key, reader);
      push(out.readersByNode, reader.node, reader);
    }
    for (const readers of out.readersByNode.values()) {
      const guards = new Set(
        readers
          .filter(
            (reader) => reader.kind === "env-condition" && !reader.negated,
          )
          .map((reader) => reader.key),
      );
      for (const reader of readers) {
        if (reader.kind !== "env-condition" && guards.has(reader.key)) {
          reader.guarded = true;
        }
      }
    }
    return out;
  };

  let collected: Collected | undefined;
  const data = (): Collected => (collected ??= collect());

  /** The words of the `RewriteOptions` lines of one server level. */
  const rewriteOptionsOf = (server: Section | null) => {
    const words = new Map<string, Directive>();
    let unsure = false;
    const lines = scope.directivesOf(server, "RewriteOptions");
    for (const directive of lines) {
      // A line the server may skip decides nothing.
      if (scope.context(directive).live !== "yes") {
        unsure = true;
        continue;
      }
      for (const arg of directive.args) {
        if (arg.templated || arg.variables !== undefined) unsure = true;
        else if (!words.has(arg.value.toLowerCase())) {
          words.set(arg.value.toLowerCase(), directive);
        }
      }
    }
    // A macro used at this level may bring a RewriteOptions line of its own.
    for (const use of scope.directivesOf(server, "Use")) {
      const facts = macros.use(use);
      if (!facts || facts.open || facts.lines("RewriteOptions").length > 0) {
        unsure = true;
      }
    }
    return { words, unsure, set: lines.length > 0 };
  };

  let mainRewriteOptions: ReturnType<typeof rewriteOptionsOf> | undefined;
  const inheritance = new Map<Section, RewriteInheritance>();
  /**
   * Follows mod_rewrite's merge of a virtual host with the main server: a
   * host with its own `RewriteOptions` uses those, else the main server's;
   * it inherits with `Inherit` or `InheritBefore` among them, or when the
   * main server says `InheritDown` or `InheritDownBefore` and they do not
   * hold `IgnoreInherit`.
   */
  const rewriteInheritance = (virtualHost: Section): RewriteInheritance => {
    const kept = inheritance.get(virtualHost);
    if (kept) return kept;
    const own = rewriteOptionsOf(virtualHost);
    const main = (mainRewriteOptions ??= rewriteOptionsOf(null));
    const decide = (): RewriteInheritance => {
      const after = own.words.get("inherit");
      if (after) return inherited(after, "after");
      const before = own.words.get("inheritbefore");
      if (before) return inherited(before, "before");
      const effective = own.set ? own : main;
      if (!effective.words.has("ignoreinherit") && !own.unsure) {
        const down = main.words.get("inheritdown");
        if (down) return inherited(down, "after");
        const downBefore = main.words.get("inheritdownbefore");
        if (downBefore) return inherited(downBefore, "before");
      }
      // The host's own words rule out everything the main server may say.
      if (own.words.has("ignoreinherit") && !own.unsure) {
        return { inherits: "no", order: null, line: null };
      }
      const handedDown =
        !own.set &&
        (main.words.has("inherit") || main.words.has("inheritbefore"));
      const maybe = own.unsure || main.unsure || handedDown;
      return { inherits: maybe ? "unknown" : "no", order: null, line: null };
    };
    const result = decide();
    inheritance.set(virtualHost, result);
    return result;
  };

  const scopeOf = (setter: EnvSetter, reader: NodeContext): EnvScope => {
    if (
      setter.kind === "RewriteRule" &&
      setter.serverLevel &&
      setter.context.virtualHost === null &&
      reader.virtualHost !== null &&
      rewriteInheritance(reader.virtualHost).inherits === "no"
    ) {
      return "not-inherited";
    }
    return scope.relateContexts(setter.context, reader);
  };

  const autoTiming = (variable: AutoVariable, phase: EnvPhase): EnvTiming => {
    if (variable.phase === null) return "unknown";
    const a = phaseRank(variable.phase);
    const b = phaseRank(phase);
    if (a !== b) return a < b ? "before" : "after";
    if (variable.source !== "unique-id") return "before";
    // mod_unique_id and mod_setenvif share a step and run in LoadModule order.
    const order = modules.loadOrder("unique_id_module", "setenvif_module");
    if (order === "unknown") return "unknown";
    return order === "first" ? "before" : "after";
  };

  const NO_LINES: readonly never[] = [];

  const makeSide = (lines: readonly EnvSetter[]): Side => {
    const levels = new Map<Section | null, Level>();
    const inSections: EnvSetter[] = [];
    const hostSections = new Map<Section, EnvSetter[]>();
    const ordinal = new Map<EnvSetter, number>();
    for (const [at, setter] of lines.entries()) {
      ordinal.set(setter, at);
      const host = setter.context.virtualHost;
      if (setter.context.directories.length > 0) {
        inSections.push(setter);
        if (host) push(hostSections, host, setter);
        continue;
      }
      let level = levels.get(host);
      if (!level) {
        level = { lines: [], minRank: Infinity, plain: false };
        levels.set(host, level);
      }
      level.lines.push(setter);
      level.minRank = Math.min(level.minRank, phaseRank(setter.phase));
      if (setter.kind !== "RewriteRule" || !setter.serverLevel) {
        level.plain = true;
      }
    }
    return {
      lines,
      ordinal,
      offsets: lines.map((setter) => setter.directive.range.start.offset),
      levels,
      inSections:
        inSections.length > 0
          ? scope.placeIndex(inSections, (setter) => setter.context)
          : null,
      hostSections,
      related: new WeakMap(),
      bases: new Map(),
      patches: new Map(),
    };
  };

  /** The setting lines and the removing lines of each variable. */
  const sides = new Map<string, { set: Side; unset: Side } | null>();
  const sidesOf = (key: string): { set: Side; unset: Side } | null => {
    let found = sides.get(key);
    if (found === undefined) {
      const lines = data().settersByKey.get(key);
      found = lines
        ? {
            set: makeSide(lines.filter((setter) => !setter.unset)),
            unset: makeSide(lines.filter((setter) => setter.unset)),
          }
        : null;
      sides.set(key, found);
    }
    return found;
  };

  const hasSetter = (name: string): boolean =>
    (sidesOf(name.toLowerCase())?.set.lines.length ?? 0) > 0;

  /** True for a reader in a virtual host that does not run the main server's rewrite rules. */
  const runsNoMainRules = (reader: NodeContext): boolean =>
    reader.virtualHost !== null &&
    rewriteInheritance(reader.virtualHost).inherits === "no";

  /**
   * The server-level lines that can reach a reader: the main server's,
   * then its virtual host's. A main server whose lines are all rewrite
   * rules is left out for a host that does not run them.
   */
  const levelsFor = (side: Side, reader: NodeContext): Level[] => {
    const found: Level[] = [];
    const main = side.levels.get(null);
    if (main && (main.plain || !runsNoMainRules(reader))) found.push(main);
    const own = reader.virtualHost && side.levels.get(reader.virtualHost);
    if (own) found.push(own);
    return found;
  };

  let keptRelations = 0;
  /** Keeps the section lines near one place for the next reader there. */
  const keepRelated = (
    side: Side,
    reader: NodeContext,
    list: Related[],
  ): readonly Related[] => {
    // "enclosed" last: a reader that looks for one line in time can stop early.
    const sorted = [
      ...list.filter((entry) => entry.scope !== "enclosed"),
      ...list.filter((entry) => entry.scope === "enclosed"),
    ];
    if (keptRelations + sorted.length <= KEPT_RELATIONS) {
      keptRelations += sorted.length;
      side.related.set(reader, sorted);
    }
    return sorted;
  };

  /**
   * The lines in sections whose place is the reader's, covers it, lies
   * below it or cannot be told apart from it. Every other line in a
   * section is beside the reader or in another virtual host. Readers of
   * one place share the answer.
   */
  const relatedIn = (side: Side, reader: NodeContext): readonly Related[] => {
    if (!side.inSections) return NO_LINES;
    const kept = side.related.get(reader);
    if (kept) return kept;
    const list: Related[] = [];
    for (const setter of side.inSections.near(reader)) {
      const relation = scopeOf(setter, reader);
      if (reaches(relation)) list.push({ setter, scope: relation });
    }
    return keepRelated(side, reader, list);
  };

  /** The lines of one side whose place can apply to the reader's requests, in file order. */
  const reachingOf = (
    side: Side,
    reader: NodeContext,
    phase: EnvPhase,
    offset: number,
  ): SetterMatch[] => {
    const found: SetterMatch[] = [];
    let groups = 0;
    for (const level of levelsFor(side, reader)) {
      groups++;
      for (const setter of level.lines) {
        const relation = scopeOf(setter, reader);
        if (reaches(relation)) {
          found.push(matchOf(setter, relation, phase, offset));
        }
      }
    }
    const related = relatedIn(side, reader);
    if (related.length > 0) groups += 2;
    for (const { setter, scope: relation } of related) {
      found.push(matchOf(setter, relation, phase, offset));
    }
    if (groups > 1) {
      const { ordinal } = side;
      found.sort((a, b) => ordinal.get(a.setter)! - ordinal.get(b.setter)!);
    }
    return found;
  };

  /**
   * Whether one removing line takes away what one setter gave, on the
   * requests of a reader. `remover` is the removing line as that reader
   * sees it.
   */
  const takesAway = (remover: SetterMatch, setter: EnvSetter): Tri => {
    const line = remover.setter;
    const relation = scopeOf(setter, line.context);
    if (line.removes === "mod-env") {
      // mod_env keeps its own table per section. UnsetEnv edits that table
      // only: the SetEnv and PassEnv lines above it in the same section,
      // and those of sections merged before its own.
      if (setter.kind !== "SetEnv" && setter.kind !== "PassEnv") return "no";
      const above =
        setter.directive.range.start.offset < line.directive.range.start.offset;
      const sure = line.context.live === "yes";
      if (relation === "same") {
        if (!above) return "no";
        return sure ? "yes" : "unknown";
      }
      if (relation === "enclosing") {
        // The removing line acts on the requests of its own place.
        const everywhere =
          remover.scope === "same" || remover.scope === "enclosing";
        return sure && everywhere ? "yes" : "unknown";
      }
      return relation === "unknown" ? "unknown" : "no";
    }
    // "!VAR" and "E=!VAR": only what is in the request when the line runs,
    // and only when its test matches. The line has to run before the
    // reader looks, on a request that the setter saw first.
    if (remover.timing === "after" || !reaches(relation)) return "no";
    const first = timingOf(
      setter,
      relation,
      line.phase,
      line.directive.range.start.offset,
    );
    return first === "after" ? "no" : "unknown";
  };

  let groups: Set<string> | undefined;
  /** The named groups of every regex section of the file. */
  const groupNames = (): Set<string> => {
    if (!groups) {
      groups = new Set();
      for (const info of scope.regexSections) {
        if (info.rawPath === null) continue;
        for (const name of namedGroups(info.rawPath)) groups.add(name);
      }
    }
    return groups;
  };

  const autoAvailable = (variable: AutoVariable, node: Node): Tri => {
    const loaded: Tri =
      variable.module === null ? "yes" : modules.isLoaded(variable.module);
    switch (variable.source) {
      case "ssl-std-env-vars": {
        if (loaded === "no") return "no";
        const sure = scope
          .directivesInScope(node, "SSLOptions")
          .some((found) => turnsOnStdEnvVars(found.directive));
        if (sure) return loaded;
        const maybe =
          settings.fileKind === "htaccess" ||
          scope
            .directivesMaybeInScope(node, "SSLOptions")
            .some(turnsOnStdEnvVars);
        return maybe ? "unknown" : "no";
      }
      case "rewrite": {
        if (loaded === "no") return "no";
        const engine = scope.nearestInScope(node, "RewriteEngine");
        const word = engine?.directive.args[0];
        if (!word) return settings.fileKind === "htaccess" ? "unknown" : "no";
        if (word.templated) return "unknown";
        return word.value.toLowerCase() === "on" ? loaded : "no";
      }
      case "redirect": {
        const original = variable.redirectOf;
        if (original === null) return "yes";
        if (hasSetter(original) || auto(original) !== null) return "yes";
        return known.has(original.toLowerCase()) ? "yes" : "no";
      }
      case "named-group": {
        const group = variable.name.slice(6).toUpperCase();
        const has = (info: DirectoryLikeSection): boolean =>
          info.regex &&
          info.rawPath !== null &&
          namedGroups(info.rawPath).includes(group);
        const where =
          node.type === "section" ? scope.inside(node) : scope.context(node);
        if (where.directories.some(has)) return "yes";
        if (settings.fileKind === "htaccess") return "unknown";
        // A regex section elsewhere may match the same request.
        return groupNames().has(group) ? "unknown" : "no";
      }
      case "third-party":
        return "unknown";
      default:
        return loaded;
    }
  };

  /** Adds a line that does not reach the reader to shared lists. Returns true when its timing depends on the reader's place in the file. */
  const addShared = (
    setter: EnvSetter,
    relation: EnvScope,
    phase: EnvPhase,
    lists: Base & { late: SetterMatch[] },
  ): boolean => {
    const above = matchOf(setter, relation, phase, Infinity);
    const below = matchOf(setter, relation, phase, -Infinity);
    lists.early.push(above);
    if (above.timing === below.timing) {
      lists.late.push(above);
      return false;
    }
    lists.late.push(below);
    return true;
  };

  /**
   * The full list of one side as a reader sees it that no line reaches.
   * It is the same for every reader of the main server, and for every
   * reader in a virtual host but for that host's own lines.
   */
  const baseOf = (side: Side, reader: NodeContext, phase: EnvPhase): Base => {
    let kind: ReaderClass = "main";
    if (reader.virtualHost) {
      kind = runsNoMainRules(reader) ? "host-alone" : "host";
    }
    const key = `${kind} ${phase}`;
    let base = side.bases.get(key);
    if (!base) {
      const lists = { early: [] as SetterMatch[], late: [] as SetterMatch[] };
      let differ = false;
      for (const setter of side.lines) {
        let relation: EnvScope;
        if (setter.context.virtualHost) relation = "other-virtual-host";
        else if (setter.context.directories.length > 0) relation = "sibling";
        // A server-level line of the main server: not inherited, or one
        // that reaches the reader and gets its own entry.
        else relation = scopeOf(setter, reader);
        if (addShared(setter, relation, phase, lists)) differ = true;
      }
      base = { early: lists.early, late: differ ? lists.late : null };
      side.bases.set(key, base);
    }
    return base;
  };

  /** The lines in the sections of a virtual host as a reader of that host sees them when they do not reach it. */
  const patchOf = (
    side: Side,
    host: Section,
    phase: EnvPhase,
  ): HostPatch | null => {
    const lines = side.hostSections.get(host);
    if (!lines) return null;
    let byPhase = side.patches.get(host);
    if (!byPhase) {
      byPhase = new Map();
      side.patches.set(host, byPhase);
    }
    let patch = byPhase.get(phase);
    if (!patch) {
      const lists = { early: [] as SetterMatch[], late: [] as SetterMatch[] };
      let differ = false;
      for (const setter of lines) {
        if (addShared(setter, "sibling", phase, lists)) differ = true;
      }
      patch = {
        at: lines.map((setter) => side.ordinal.get(setter)!),
        early: lists.early,
        late: differ ? lists.late : null,
      };
      byPhase.set(phase, patch);
    }
    return patch;
  };

  /**
   * Every line of one side as the reader sees it, in file order. `near`
   * holds the lines that reach the reader. The others are beside it, in
   * another virtual host or not inherited: their entries are shared with
   * the other readers.
   */
  const allOf = (
    side: Side,
    reader: NodeContext,
    phase: EnvPhase,
    offset: number,
    near: readonly SetterMatch[],
  ): SetterMatch[] => {
    if (side.lines.length === 0) return [];
    const { early, late } = baseOf(side, reader, phase);
    const above = countBelow(side.offsets, offset);
    const list = late
      ? early.slice(0, above).concat(late.slice(above))
      : early.slice();
    const patch =
      reader.virtualHost && patchOf(side, reader.virtualHost, phase);
    if (patch) {
      for (const [index, at] of patch.at.entries()) {
        list[at] =
          patch.late && at >= above ? patch.late[index]! : patch.early[index]!;
      }
    }
    for (const match of near) list[side.ordinal.get(match.setter)!] = match;
    return list;
  };

  /**
   * The long lists of the resolution that asked last, so a rule may read
   * them several times. Those of the resolution before are let go.
   */
  let longLists: { owner: object; lists: Map<string, SetterMatch[]> } | null =
    null;

  const resolveAt = (
    name: string,
    node: Node,
    phase: EnvPhase,
    context: NodeContext = scope.context(node),
  ): EnvResolution => {
    const all = data();
    const key = name.toLowerCase();
    const offset = node.range.start.offset;
    const both = sidesOf(key);
    const rank = phaseRank(phase);

    // The status needs one setter that is in time, not the list of them.
    let anyReaches = false;
    let covered = false;
    let partly = false;
    if (both) {
      const side = both.set;
      search: {
        for (const level of levelsFor(side, context)) {
          // Some line of the level reaches the reader: see `levelsFor`.
          if (level.minRank > rank) {
            // Every line here runs after the reader.
            anyReaches = true;
            continue;
          }
          for (const setter of level.lines) {
            const relation = scopeOf(setter, context);
            if (!reaches(relation)) continue;
            anyReaches = true;
            if (timingOf(setter, relation, phase, offset) !== "after") {
              covered = true;
              break search;
            }
          }
        }
        const kept = side.related.get(context);
        if (kept) {
          for (const { setter, scope: relation } of kept) {
            // Only "enclosed" lines are left, and one of them is in time.
            if (partly && relation === "enclosed") break;
            anyReaches = true;
            if (timingOf(setter, relation, phase, offset) === "after") continue;
            if (relation !== "enclosed") {
              covered = true;
              break search;
            }
            partly = true;
          }
        } else if (side.inSections) {
          // Asked one by one: the first line that covers the reader in
          // time settles it.
          const list: Related[] = [];
          for (const setter of side.inSections.near(context)) {
            const relation = scopeOf(setter, context);
            if (!reaches(relation)) continue;
            list.push({ setter, scope: relation });
            anyReaches = true;
            if (timingOf(setter, relation, phase, offset) === "after") continue;
            if (relation !== "enclosed") {
              covered = true;
              break search;
            }
            partly = true;
          }
          // Every line was looked at: the next reader of this place needs no second look.
          keepRelated(side, context, list);
        }
      }
    }
    const setterCount = both?.set.lines.length ?? 0;

    const variable = auto(name);
    const autoMatch: AutoMatch | null = variable
      ? {
          variable,
          available: autoAvailable(variable, node),
          timing: autoTiming(variable, phase),
        }
      : null;
    const opaque = all.opaqueSetters.length > 0 || all.hasUnknownSetter;
    const isKnown = known.has(key);

    let status: EnvStatus;
    if (covered) status = "set";
    else if (partly) status = "partly";
    else if (
      autoMatch &&
      autoMatch.available !== "no" &&
      autoMatch.timing !== "after"
    ) {
      status = "auto";
    } else if (isKnown || opaque) status = "external";
    else if (anyReaches) status = "too-late";
    else if (autoMatch && autoMatch.available !== "no") status = "too-late";
    else if (setterCount > 0) status = "out-of-scope";
    else status = "never-set";

    const kept = new Map<string, SetterMatch[]>();
    /** Makes a list when it is first asked for. */
    const list = (which: string, make: () => SetterMatch[]): SetterMatch[] => {
      let found = kept.get(which);
      if (found) return found;
      if (longLists?.owner === resolution) {
        found = longLists.lists.get(which);
        if (found) return found;
      }
      found = make();
      if (found.length <= KEPT_LIST) kept.set(which, found);
      else {
        if (longLists?.owner !== resolution) {
          longLists = { owner: resolution, lists: new Map() };
        }
        longLists.lists.set(which, found);
      }
      return found;
    };

    const reaching = (): SetterMatch[] =>
      list("reaching", () => {
        if (!both) return [];
        const found = reachingOf(both.set, context, phase, offset);
        if (found.length === 0 || both.unset.lines.length === 0) return found;
        const removers = reachingOf(both.unset, context, phase, offset);
        if (removers.length === 0) return found;
        for (const match of found) {
          let removed: Tri = "no";
          for (const remover of removers) {
            const answer = takesAway(remover, match.setter);
            if (answer === "no") continue;
            removed = answer;
            if (answer === "yes") break;
          }
          match.removed = removed;
        }
        return found;
      });
    const visible = (): SetterMatch[] =>
      list("visible", () =>
        reaching().filter((match) => match.timing !== "after"),
      );

    const resolution: EnvResolution = {
      name,
      key,
      get setters() {
        return list("setters", () =>
          both ? allOf(both.set, context, phase, offset, reaching()) : [],
        );
      },
      setterCount,
      get unsetters() {
        return list("unsetters", () =>
          both
            ? allOf(
                both.unset,
                context,
                phase,
                offset,
                reachingOf(both.unset, context, phase, offset),
              )
            : [],
        );
      },
      get reaching() {
        return reaching();
      },
      get visible() {
        return visible();
      },
      get notInherited() {
        return list("notInherited", () => {
          const main = context.virtualHost && both?.set.levels.get(null);
          if (!main) return [];
          const found: SetterMatch[] = [];
          for (const setter of main.lines) {
            const relation = scopeOf(setter, context);
            if (relation === "not-inherited") {
              found.push(matchOf(setter, relation, phase, offset));
            }
          }
          return found;
        });
      },
      get removed(): Tri {
        const seen = visible();
        if (seen.some((match) => match.removed === "no")) return "no";
        if (seen.length === 0) return "no";
        return seen.every((match) => match.removed === "yes")
          ? "yes"
          : "unknown";
      },
      auto: autoMatch,
      known: isKnown,
      opaque,
      passEnv: all.passEnv.has(key),
      startup: isStartupVariable(name),
      macro: macros.maySetVariable(node, name, context),
      status,
    };
    return resolution;
  };

  const resolved = new Map<EnvReader, EnvResolution>();

  const empty: readonly never[] = [];
  return {
    get setters() {
      return data().setters;
    },
    get readers() {
      return data().readers;
    },
    get hasUnknownSetter() {
      return data().hasUnknownSetter;
    },
    get opaqueSetters() {
      return data().opaqueSetters;
    },
    settersOf: (name) => data().settersByKey.get(name.toLowerCase()) ?? empty,
    readersOf: (name) => data().readersByKey.get(name.toLowerCase()) ?? empty,
    settersIn: (directive) => data().settersByNode.get(directive) ?? empty,
    readersIn: (node) => data().readersByNode.get(node) ?? empty,
    resolve(reader) {
      let resolution = resolved.get(reader);
      if (!resolution) {
        resolution = resolveAt(
          reader.name,
          reader.node,
          reader.phase,
          reader.context,
        );
        resolved.set(reader, resolution);
      }
      return resolution;
    },
    resolveAt: (name, node, phase) => resolveAt(name, node, phase),
    rewriteInheritance,
  };
}
