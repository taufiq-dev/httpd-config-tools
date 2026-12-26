/**
 * The analysis layer: everything the rules need to know about a whole file,
 * worked out once. Each part is computed the first time it is asked for and
 * kept, so a rule that needs nothing pays nothing.
 *
 *     const model = analyze(document, catalog, options);
 *     model.context(node).virtualHost          // the <VirtualHost> around a node
 *     model.modules.isLoaded("headers_module") // "yes" | "no" | "unknown"
 *     model.optionsAt(node).ssi                // are server-side includes allowed here?
 *     model.env.resolve(reader).status         // is the variable set in time?
 */
import type {
  Argument,
  Directive,
  Document,
  Node,
  Range,
  Section,
} from "../ast.ts";
import type { Catalog } from "../catalog.ts";
import type { LintOptions } from "../lint.ts";
import { finalArgument, type DefineModel } from "./defines.ts";
import {
  createEnvModel,
  type EnvModel,
  type RewriteInheritance,
} from "./env.ts";
import { createMacroModel, type MacroModel } from "./macros.ts";
import { createModuleModel, type ModuleModel } from "./modules.ts";
import {
  createOptionsModel,
  type AllowOverrideInfo,
  type EffectiveOptions,
  type OptionsModel,
} from "./options.ts";
import {
  parseAddressSpec,
  parseListen,
  parseServerName,
  readHostAddresses,
  readListenFact,
  type AddressSpec,
  type HostAddress,
  type ListenFacts,
  type ListenLine,
  type ServerNameValue,
} from "./parsers/address.ts";
import { parseHeaderLine, type HeaderLine } from "./parsers/header.ts";
import { parseCustomLog, type CustomLogLine } from "./parsers/log.ts";
import { parseRequire, type RequireLine } from "./parsers/require.ts";
import {
  parseRewriteCond,
  parseRewriteRule,
  type RewriteCondLine,
  type RewriteRuleLine,
} from "./parsers/rewrite.ts";
import { parseSetEnvIf, type SetEnvIfLine } from "./parsers/setenvif.ts";
import { exactRangeWithin, rangeWithin } from "./ranges.ts";
import {
  createScopeModel,
  type DirectoryCover,
  type ScopedDirective,
  type ScopeModel,
  type ScopeRelation,
} from "./scope.ts";
import type { NodeContext, SectionInfo } from "./sections.ts";
import { readStructure, type Structure } from "./structure.ts";
import { createTemplateFacts, type TemplateFacts } from "./templates.ts";
import { createServerVersion, type ServerVersion } from "./version.ts";

export type * from "./defines.ts";
export type * from "./env-data.ts";
export type * from "./env.ts";
export type * from "./macros.ts";
export type * from "./modules.ts";
export type * from "./options.ts";
export type * from "./parsers/address.ts";
export type * from "./parsers/expr.ts";
export type * from "./parsers/expr-check.ts";
export type * from "./parsers/header.ts";
export type * from "./parsers/log.ts";
export type * from "./parsers/regex.ts";
export type * from "./parsers/require.ts";
export type * from "./parsers/rewrite.ts";
export type * from "./parsers/setenvif.ts";
export type * from "./paths.ts";
export type * from "./scope.ts";
export type * from "./sections.ts";
export type * from "./templates.ts";
export type { Tri } from "./tri.ts";
export type * from "./version.ts";

export { findConfigVariables, isStartupVariable } from "./defines.ts";
export {
  autoVariable,
  ENV_PHASES,
  isCgiVariable,
  isSpecialVariable,
  namedGroups,
  phaseRank,
  THIRD_PARTY_PREFIXES,
} from "./env-data.ts";
export {
  moduleNameForm,
  mpmOfIdentifier,
  mpmsFor,
  suggestModuleName,
} from "./modules.ts";
export {
  applyOptionWords,
  DEFAULT_OPTIONS,
  mergeOptions,
  optionBits,
  UNSET_OPTIONS,
} from "./options.ts";
export {
  parseAddressSpec,
  parseListen,
  parseServerName,
  readHostAddresses,
  readListenFact,
  subnetFault,
} from "./parsers/address.ts";
export { envReadsInExpr, hasCapturingGroup, scanExpr } from "./parsers/expr.ts";
export {
  EXPR_FUNCTIONS,
  EXPR_VARIABLES,
  expressionFault,
} from "./parsers/expr-check.ts";
export {
  exprOfValue,
  parseHeaderFormat,
  parseHeaderLine,
} from "./parsers/header.ts";
export { parseCustomLog, parseLogFormat } from "./parsers/log.ts";
export { patternFault } from "./parsers/regex.ts";
export { parseRequire } from "./parsers/require.ts";
export {
  findRewriteVariables,
  parseEnvFlag,
  parseRewriteCond,
  parseRewriteFlags,
  parseRewriteRule,
  REWRITE_VARIABLES,
  rewriteEnvReads,
  splitRewriteArgs,
} from "./parsers/rewrite.ts";
export {
  classifyAttribute,
  parseEnvWord,
  parseSetEnvIf,
  SPECIAL_ATTRIBUTES,
} from "./parsers/setenvif.ts";
export {
  fixedPart,
  hasWildcard,
  normalizeDirectoryPath,
  pathRelation,
} from "./paths.ts";
export {
  exactRangeWithin,
  rangeWithin,
  rawArgsRange,
  valuePositions,
} from "./ranges.ts";
export { sectionShape } from "./sections.ts";
export {
  templateLineKind,
  templateTagKind,
  templateTags,
} from "./templates.ts";
export { both, either, fromBoolean, negate } from "./tri.ts";
export { createServerVersion, parseVersion } from "./version.ts";

export interface VirtualHostInfo {
  section: Section;
  /** The addresses of the opening line, one per argument. Arguments with a template tag are left out. */
  addresses: AddressSpec[];
  /** True when an address argument holds a template tag, so `addresses` is not the full list. */
  addressesUncertain: boolean;
  /** The last `ServerName` line directly in the virtual host (conditionals looked through). */
  serverNameDirective: Directive | null;
  /** Its value; null when there is no line or it holds a template tag. */
  serverName: ServerNameValue | null;
  /** The names of every `ServerAlias` line, in lower case. */
  aliases: string[];
  /**
   * The addresses as the server reads them, with `${NAME}` filled in from
   * the `Define` lines above the tag. Null when any address cannot be
   * known (a template tag, an unsettled `${NAME}`, a port that is no port
   * number, a `#` word) or the tag has none. Unlike `addresses`, this is
   * all or nothing, and `*`, `_default_`, `0.0.0.0` and `[::]` all have
   * the host "*".
   */
  hostAddresses: readonly HostAddress[] | null;
}

export interface ConfigModel {
  document: Document;
  catalog: Catalog;

  // File facts

  /** "htaccess" when the file is linted as a `.htaccess`; else "server". */
  readonly fileKind: "server" | "htaccess";
  /**
   * True when the file is taken as a complete server configuration, so a
   * rule may say "nothing in the configuration does X".
   * `options.wholeConfig` decides when it is given. Otherwise all of this
   * must hold:
   *
   * - the file is not linted as a `.htaccess`;
   * - it has no `Include` or `IncludeOptional` line (the included files
   *   are not read, so part of the configuration is unknown);
   * - it has a `ServerRoot` line, or both a `Listen` line and a
   *   `LoadModule` line for an MPM (`mpm_event_module` ...). Only lines
   *   the server reads, or may read, count.
   *
   * One `Listen` or one `LoadModule` line is not enough, since files that
   * are only a part have them too:
   *
   * | Layout                                          | Result |
   * |-------------------------------------------------|--------|
   * | Stock single file (`ServerRoot`, `Listen`, `LoadModule` lines, no `Include`) | whole |
   * | Hand-written file with `Listen` and `LoadModule mpm_*` | whole |
   * | Main file of a split layout (it has `Include` lines) | part |
   * | `ports.conf`: `Listen` lines only               | part   |
   * | Module files (`mods-enabled/*.load`, `conf.modules.d/*.conf`): `LoadModule` lines only | part |
   * | A virtual host file with its own `Listen`, also with `LoadModule ssl_module` | part |
   *
   * A complete file for a server with a built-in MPM and no `ServerRoot`
   * line is taken as a part. Set `options.wholeConfig` for it.
   */
  readonly wholeConfig: boolean;
  /**
   * True when the file has no `ServerRoot`, `Listen` or `LoadModule` line
   * at all. A file can be neither a fragment nor a whole configuration: a
   * `ports.conf` has a `Listen` line and is still only a part.
   */
  readonly isFragment: boolean;
  /** The `Include` and `IncludeOptional` lines the server reads. Their files are not followed. */
  readonly includes: readonly Directive[];

  // Sections and context

  /** What a section is. */
  section(section: Section): SectionInfo;
  /**
   * Where a node stands, as the server sees it. Conditional sections are
   * looked through.
   *
   *     <VirtualHost *:80>
   *       <IfModule mod_headers.c>
   *         Header set X-A b      # context: virtualHost set, perDirectory false
   */
  context(node: Node): NodeContext;
  /** What the children of a section see; null for the top level of the file. */
  inside(section: Section | null): NodeContext;
  /** Every `<VirtualHost>` the server reads, in file order. */
  readonly virtualHosts: readonly VirtualHostInfo[];
  /** The details of one `<VirtualHost>`. */
  virtualHost(section: Section): VirtualHostInfo | undefined;
  /** Every `Listen` line the server reads, parsed. `${NAME}` is not filled in; see `listenFacts`. */
  readonly listens: readonly ListenLine[];
  /**
   * The `Listen` lines as the server reads them, with `${NAME}` filled in
   * from the `Define` lines. A line whose address cannot be known, or
   * that the server refuses, is left out and makes `complete` false.
   */
  readonly listenFacts: ListenFacts;
  /**
   * The value the server ends up with for an argument of `at`. Null when
   * that cannot be known:
   *
   * - the argument is missing or holds a template tag;
   * - it holds `{{` and the file was read with template tags switched off
   *   (the text may still be a template);
   * - its quote is never closed;
   * - it holds a `${NAME}` that no `Define` above `at` settles, or whose
   *   value has a space or a quote. The server fills the value in before
   *   it splits the line into words, so the word may split in two, or the
   *   quote may open a string of its own.
   *
   *     Define PORT 8443
   *     Listen ${PORT}        # finalValue(line.args[0], line) is "8443"
   */
  finalValue(
    argument: Argument | undefined,
    at: Directive | Section,
  ): string | null;

  // The file as a whole

  /** Every node of the file, parents before children, in the order written. Made once; cheaper than walking the tree again. */
  readonly nodes: readonly Node[];
  /**
   * The server version the file is checked for: `options.serverVersion`,
   * else the release line of the catalog without a patch level.
   *
   *     model.serverVersion.atLeast("2.4.47")   // "yes" | "no" | "unknown"
   */
  readonly serverVersion: ServerVersion;
  /** Where the template tags of the file stand, and which nodes they keep apart. */
  readonly templates: TemplateFacts;
  /** What the `Use` lines of the file bring in from `<Macro>` bodies. */
  readonly macros: MacroModel;
  /**
   * The place in the file of a part of an argument's value, like
   * `rangeWithin`, also for an argument that is continued over several
   * lines. The range of the whole argument when the part cannot be found.
   */
  rangeIn(argument: Argument, start: number, end: number): Range;
  /** The same, but null when the part cannot be placed exactly. Use it for a text edit. */
  exactRangeIn(argument: Argument, start: number, end: number): Range | null;
  /** Whether a virtual host runs the rewrite rules of the main server. See `RewriteInheritance`. */
  rewriteInheritance(virtualHost: Section): RewriteInheritance;

  // Indexes and scope (see ScopeModel for each)

  directives(...names: string[]): readonly Directive[];
  everyDirective(...names: string[]): readonly Directive[];
  sectionsNamed(...names: string[]): readonly Section[];
  directivesOf(scope: Section | null, ...names: string[]): readonly Directive[];
  directivesInScope(node: Node, ...names: string[]): ScopedDirective[];
  /** The first entry of `directivesInScope`, found without building the list. See `ScopeModel.nearestInScope`. */
  nearestInScope(node: Node, ...names: string[]): ScopedDirective | undefined;
  /** The plain `<Directory>` sections that cover the place of a node. See `ScopeModel.coverOf`. */
  coverOf(node: Node): DirectoryCover | null;
  directivesMaybeInScope(node: Node, ...names: string[]): readonly Directive[];
  scopeRelation(a: Node, b: Node): ScopeRelation;
  directoriesCovering(
    path: string,
    virtualHost: Section | null,
  ): DirectoryCover;
  /** The scope queries as one object. */
  readonly scope: ScopeModel;

  // Modules, Define, Options, environment

  /** `LoadModule` lines, whether a module is loaded, `<IfModule>` results. */
  readonly modules: ModuleModel;
  /** `Define` lines and `${VAR}` references. */
  readonly defines: DefineModel;
  /** The `Options` in effect at a node. See `OptionsModel.optionsAt`. */
  optionsAt(node: Node): EffectiveOptions;
  /** What `AllowOverride` says for the `<Directory>` around a node. */
  allowOverrideAt(node: Node): AllowOverrideInfo;
  /** The `Options` and `AllowOverride` queries as one object. */
  readonly optionsModel: OptionsModel;
  /** Request environment variables: setters, readers, and whether a value arrives in time. */
  readonly env: EnvModel;

  // Parsed lines, each parsed once

  /** A `Header` or `RequestHeader` line; null for other directives. */
  headerLine(directive: Directive): HeaderLine | null;
  rewriteRule(directive: Directive): RewriteRuleLine | null;
  rewriteCond(directive: Directive): RewriteCondLine | null;
  /** A line of the `SetEnvIf` family. */
  setEnvIf(directive: Directive): SetEnvIfLine | null;
  customLog(directive: Directive): CustomLogLine | null;
  require(directive: Directive): RequireLine | null;
}

/** Runs `make` the first time the value is asked for, then keeps it. */
function lazy<T>(make: () => T): () => T {
  let done = false;
  let value: T | undefined;
  return () => {
    if (!done) {
      value = make();
      done = true;
    }
    return value as T;
  };
}

/** Parses each directive once per model. */
function cached<T>(
  parse: (directive: Directive) => T | null,
): (directive: Directive) => T | null {
  const seen = new Map<Directive, T | null>();
  return (directive) => {
    if (seen.has(directive)) return seen.get(directive) ?? null;
    const result = parse(directive);
    seen.set(directive, result);
    return result;
  };
}

/**
 * Builds the model of one parsed file. Nothing is computed until a rule
 * asks; the first question about sections, modules or `Define` reads the
 * file once, top to bottom, the way the server does.
 */
export function analyze(
  document: Document,
  catalog: Catalog,
  options: LintOptions,
): ConfigModel {
  const fileKind = options.fileKind ?? "server";
  const serverVersion = createServerVersion(
    options.serverVersion,
    catalog.httpdVersion,
  );

  const structure = lazy((): Structure =>
    readStructure(document, catalog, {
      fileKind,
      assumeModulesLoaded: options.assumeModulesLoaded ?? false,
      staticModules: options.staticModules ?? [],
      knownDefines: options.knownDefines ?? [],
      serverVersion,
      wholeConfig: options.wholeConfig,
    }),
  );
  const scope = lazy((): ScopeModel =>
    createScopeModel(
      structure().nodes,
      structure().sections,
      structure().inner,
    ),
  );
  const macros = lazy(() => createMacroModel(scope(), structure().macros));
  const templates = lazy(() =>
    createTemplateFacts(document, structure().nodes),
  );
  const finalValue = (
    argument: Argument | undefined,
    at: Directive | Section,
  ): string | null =>
    argument
      ? finalArgument(structure().defines, argument, at, document.templates)
      : null;
  const modules = lazy((): ModuleModel => {
    const built = structure();
    return createModuleModel(
      built.moduleFacts,
      built.moduleReader,
      built.ifModules,
      (node) => {
        const guards = [];
        for (const conditional of scope().context(node).conditionals) {
          if (conditional.ifModule) guards.push(conditional.ifModule);
        }
        return guards;
      },
    );
  });
  const optionsModel = lazy(() => createOptionsModel(scope()));
  const env = lazy(() =>
    createEnvModel(document, scope(), modules(), macros(), {
      knownVariables: options.knownVariables ?? [],
      knownVariablePrefixes: options.knownVariablePrefixes,
      fileKind,
    }),
  );

  const describeVirtualHost = (section: Section): VirtualHostInfo => {
    const serverNameDirective =
      scope().directivesOf(section, "ServerName").at(-1) ?? null;
    const nameArg = serverNameDirective?.args[0];
    return {
      section,
      addresses: section.args
        .filter((arg) => !arg.templated)
        .map((arg) => parseAddressSpec(arg.value)),
      addressesUncertain: section.args.some((arg) => arg.templated),
      serverNameDirective,
      serverName:
        nameArg && !nameArg.templated ? parseServerName(nameArg.value) : null,
      aliases: scope()
        .directivesOf(section, "ServerAlias")
        .flatMap((directive) => directive.args)
        .filter((arg) => !arg.templated)
        .map((arg) => arg.value.toLowerCase()),
      hostAddresses: readHostAddresses(section, (argument) =>
        finalValue(argument, section),
      ),
    };
  };
  const virtualHosts = lazy(() =>
    scope().sectionsNamed("VirtualHost").map(describeVirtualHost),
  );
  const virtualHostBySection = lazy(
    () => new Map(virtualHosts().map((info) => [info.section, info])),
  );
  const listens = lazy(() => {
    const found: ListenLine[] = [];
    for (const directive of scope().directives("Listen")) {
      const line = parseListen(directive);
      if (line) found.push(line);
    }
    return found;
  });
  const listenFacts = lazy((): ListenFacts => {
    const facts: ListenFacts = { lines: [], complete: true };
    for (const directive of scope().directives("Listen")) {
      const fact = readListenFact(directive, (argument) =>
        finalValue(argument, directive),
      );
      if (fact) facts.lines.push(fact);
      else facts.complete = false;
    }
    return facts;
  });
  const looksWhole = lazy((): boolean => {
    const { anchors, includes } = structure();
    return (
      fileKind === "server" &&
      includes.length === 0 &&
      (anchors.serverRoot || (anchors.listen && anchors.mpm))
    );
  });

  return {
    document,
    catalog,
    fileKind,
    get wholeConfig() {
      return options.wholeConfig ?? looksWhole();
    },
    get isFragment() {
      return !structure().hasAnchor;
    },
    get includes() {
      return structure().includes;
    },

    section: (section) => scope().section(section),
    context: (node) => scope().context(node),
    inside: (section) => scope().inside(section),
    get virtualHosts() {
      return virtualHosts();
    },
    virtualHost: (section) => virtualHostBySection().get(section),
    get listens() {
      return listens();
    },
    get listenFacts() {
      return listenFacts();
    },
    finalValue,
    get nodes() {
      return structure().nodes;
    },
    serverVersion,
    get templates() {
      return templates();
    },
    get macros() {
      return macros();
    },
    rangeIn: (argument, start, end) =>
      rangeWithin(argument, start, end, document.text),
    exactRangeIn: (argument, start, end) =>
      exactRangeWithin(argument, start, end, document.text),
    rewriteInheritance: (virtualHost) => env().rewriteInheritance(virtualHost),

    directives: (...names) => scope().directives(...names),
    everyDirective: (...names) => scope().everyDirective(...names),
    sectionsNamed: (...names) => scope().sectionsNamed(...names),
    directivesOf: (at, ...names) => scope().directivesOf(at, ...names),
    directivesInScope: (node, ...names) =>
      scope().directivesInScope(node, ...names),
    nearestInScope: (node, ...names) => scope().nearestInScope(node, ...names),
    coverOf: (node) => scope().coverOf(node),
    directivesMaybeInScope: (node, ...names) =>
      scope().directivesMaybeInScope(node, ...names),
    scopeRelation: (a, b) => scope().scopeRelation(a, b),
    directoriesCovering: (path, virtualHost) =>
      scope().directoriesCovering(path, virtualHost),
    get scope() {
      return scope();
    },

    get modules() {
      return modules();
    },
    get defines() {
      return structure().defines;
    },
    optionsAt: (node) => optionsModel().optionsAt(node),
    allowOverrideAt: (node) => optionsModel().allowOverrideAt(node),
    get optionsModel() {
      return optionsModel();
    },
    get env() {
      return env();
    },

    headerLine: cached(parseHeaderLine),
    rewriteRule: cached(parseRewriteRule),
    rewriteCond: cached(parseRewriteCond),
    setEnvIf: cached(parseSetEnvIf),
    customLog: cached(parseCustomLog),
    require: cached(parseRequire),
  };
}
