/**
 * The one pass that follows the server's own reading of the file, top to
 * bottom: it collects `LoadModule` and `Define` lines, decides each
 * conditional section with what was read so far, and works out what every
 * section is and what its body sees.
 */
import type { Argument, Directive, Document, Node, Section } from "../ast.ts";
import type { Catalog } from "../catalog.ts";
import {
  createDefineModel,
  finalArgument,
  type DefineLine,
  type DefineModel,
} from "./defines.ts";
import {
  createModuleReader,
  moduleOfFile,
  mpmOfIdentifier,
  type IfModuleTest,
  type LoadModuleLine,
  type ModuleFacts,
  type ModuleReader,
} from "./modules.ts";
import { hasWildcard, normalizeDirectoryPath } from "./paths.ts";
import {
  sectionShape,
  type ConditionalName,
  type ConditionalSection,
  type DirectoryLikeSection,
  type LimitSection,
  type MacroSection,
  type NodeContext,
  type ProviderAliasSection,
  type RequireSection,
  type SectionInfo,
} from "./sections.ts";
import { both, negate, type Tri } from "./tri.ts";
import type { IfVersionTest, ServerVersion } from "./version.ts";

export interface StructureSettings {
  fileKind: "server" | "htaccess";
  assumeModulesLoaded: boolean;
  staticModules: readonly string[];
  knownDefines: readonly string[];
  /** The server version `<IfVersion>` is decided against. */
  serverVersion: ServerVersion;
  /** `LintOptions.wholeConfig`, when the caller gave it. */
  wholeConfig?: boolean | undefined;
}

/** The lines that mark a main configuration file, counting only lines the server reads or may read. */
export interface Anchors {
  serverRoot: boolean;
  listen: boolean;
  /** A `LoadModule` line for an MPM. */
  mpm: boolean;
}

export interface Structure {
  sections: Map<Section, SectionInfo>;
  /** What the children of each section see; the key null is the top level of the file. */
  inner: Map<Section | null, NodeContext>;
  loadLines: LoadModuleLine[];
  defines: DefineModel;
  ifModules: Map<Section, IfModuleTest>;
  moduleFacts: ModuleFacts;
  moduleReader: ModuleReader;
  /** True when the file has a `ServerRoot`, `Listen` or `LoadModule` line. */
  hasAnchor: boolean;
  /** Which of the lines of a main configuration file the server reads here. */
  anchors: Anchors;
  /** The `Include` and `IncludeOptional` lines the server reads. Their files are not followed. */
  includes: Directive[];
  /** Every node of the file, parents before children, in the order written. */
  nodes: Node[];
  /** Every `<Macro>` section, in file order. */
  macros: MacroSection[];
}

/**
 * The first word of a raw argument text, read the way the server reads a
 * word: a quoted string, or everything up to the next space.
 */
export function firstWord(text: string): string | null {
  const trimmed = text.trimStart();
  if (trimmed === "") return null;
  const quote = trimmed[0];
  if (quote !== '"' && quote !== "'") return /^\S+/.exec(trimmed)![0];
  let word = "";
  for (let i = 1; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === quote) break;
    const next = trimmed[i + 1];
    if (ch === "\\" && (next === quote || next === "\\")) {
      word += next;
      i++;
    } else {
      word += ch;
    }
  }
  return word;
}

const ANCHORS = new Set(["serverroot", "listen", "loadmodule"]);

/** One section of a chain of sections around a place, linked outwards. */
interface Link<T> {
  item: T;
  outer: Link<T> | null;
  /** The whole chain as a list, made the first time it is asked for. */
  innermostFirst?: readonly T[];
  outermostFirst?: readonly T[];
}

const NONE: readonly never[] = [];

function innermostFirst<T>(link: Link<T> | null): readonly T[] {
  if (!link) return NONE;
  if (!link.innermostFirst) {
    const list: T[] = [];
    for (let at: Link<T> | null = link; at; at = at.outer) list.push(at.item);
    link.innermostFirst = list;
  }
  return link.innermostFirst;
}

function outermostFirst<T>(link: Link<T> | null): readonly T[] {
  if (!link) return NONE;
  link.outermostFirst ??= innermostFirst(link).toReversed();
  return link.outermostFirst;
}

/**
 * A `NodeContext` that keeps its three lists as links and only writes one
 * out when it is asked for. Copying a list per section would cost time in
 * proportion to the square of the nesting depth.
 */
class Place implements NodeContext {
  fileKind: "server" | "htaccess";
  virtualHost: Section | null = null;
  perDirectory: boolean;
  scope: Section | null = null;
  container: SectionInfo | null = null;
  limit: LimitSection | null = null;
  providerAlias: ProviderAliasSection | null = null;
  inProxy = false;
  inMacro = false;
  inRawBody = false;
  live: Tri = "yes";
  checked = true;
  #directories: Link<DirectoryLikeSection> | null = null;
  #conditionals: Link<ConditionalSection> | null = null;
  #requireContainers: Link<RequireSection> | null = null;

  constructor(fileKind: "server" | "htaccess") {
    this.fileKind = fileKind;
    this.perDirectory = fileKind === "htaccess";
  }

  get directories(): readonly DirectoryLikeSection[] {
    return outermostFirst(this.#directories);
  }

  get conditionals(): readonly ConditionalSection[] {
    return innermostFirst(this.#conditionals);
  }

  get requireContainers(): readonly RequireSection[] {
    return innermostFirst(this.#requireContainers);
  }

  /** What the body of a section sees, given that the section itself sees this place. */
  inside(info: SectionInfo): Place {
    const next = new Place(this.fileKind);
    next.virtualHost = this.virtualHost;
    next.perDirectory = this.perDirectory;
    next.scope = this.scope;
    next.container = this.container;
    next.limit = this.limit;
    next.providerAlias = this.providerAlias;
    next.inProxy = this.inProxy;
    next.inMacro = this.inMacro;
    next.inRawBody = this.inRawBody;
    next.live = this.live;
    next.#directories = this.#directories;
    next.#conditionals = this.#conditionals;
    next.#requireContainers = this.#requireContainers;
    enter(next, this, info);
    next.checked = !next.inMacro && !next.inRawBody && next.live !== "no";
    return next;
  }

  addDirectory(info: DirectoryLikeSection): void {
    this.#directories = { item: info, outer: this.#directories };
  }

  addConditional(info: ConditionalSection): void {
    this.#conditionals = { item: info, outer: this.#conditionals };
  }

  addRequire(info: RequireSection): void {
    this.#requireContainers = { item: info, outer: this.#requireContainers };
  }
}

/** Changes `next`, a copy of `outer`, into what the body of the section sees. */
function enter(next: Place, outer: Place, info: SectionInfo): void {
  switch (info.kind) {
    case "virtual-host":
      next.virtualHost = info.section;
      next.scope = info.section;
      next.container = info;
      break;
    case "directory-like":
      next.addDirectory(info);
      next.perDirectory = true;
      next.scope = info.section;
      next.container = info;
      next.inProxy =
        outer.inProxy || info.which === "Proxy" || info.which === "ProxyMatch";
      break;
    case "conditional":
      next.addConditional(info);
      next.live = both(outer.live, info.state);
      break;
    case "limit":
      next.limit = info;
      next.container = info;
      break;
    case "require":
      next.addRequire(info);
      next.container = info;
      break;
    case "macro":
      next.inMacro = true;
      next.container = info;
      break;
    case "provider-alias":
      next.providerAlias = info;
      next.scope = info.section;
      next.container = info;
      break;
    case "raw":
      next.inRawBody = true;
      next.container = info;
      break;
    default:
      next.container = info;
  }
}

/**
 * `<IfFile>` asks the disk, so it is "unknown", with one exception: a
 * path that starts with `!` after the server took its own `!` and the
 * quotes away, as in `<IfFile "!/srv/flag">`. That names a file under
 * the server root whose path starts with `!`, and there is none.
 */
const ifFileState = (section: Section, templated: boolean): Tri => {
  if (templated || section.args.some((arg) => arg.variables)) {
    return "unknown";
  }
  let raw = section.rawArgs.trimStart();
  const negated = raw.startsWith("!");
  if (negated) raw = raw.slice(1);
  if (!firstWord(raw)?.startsWith("!")) return "unknown";
  return negated ? "yes" : "no";
};

export function readStructure(
  document: Document,
  catalog: Catalog,
  settings: StructureSettings,
): Structure {
  let hasAnchor = false;
  let hasLoadModule = false;
  let hasMpmLoadLine = false;
  // For `ModuleFacts.listIsPart`: what the file holds, wherever it stands.
  let hasServerRoot = false;
  let hasListen = false;
  let hasInclude = false;
  let loadsOwnModule = false;
  const fileIdentifiers = new Set<string>();
  // Every node once, in file order. A plain loop with its own stack: the
  // file may nest thousands of sections deep.
  const nodes: Node[] = [];
  const pending: Node[] = document.nodes.toReversed();
  for (let node = pending.pop(); node; node = pending.pop()) {
    nodes.push(node);
    if (node.type === "section") {
      for (let i = node.children.length - 1; i >= 0; i--) {
        pending.push(node.children[i]!);
      }
    }
    if (node.type !== "directive") continue;
    const lower = node.name.toLowerCase();
    if (ANCHORS.has(lower)) hasAnchor = true;
    if (lower === "serverroot") hasServerRoot = true;
    else if (lower === "listen") hasListen = true;
    else if (lower === "include" || lower === "includeoptional") {
      hasInclude = true;
    }
    if (lower !== "loadmodule") continue;
    hasLoadModule = true;
    const identifier = node.args[0];
    if (!identifier || identifier.templated) continue;
    fileIdentifiers.add(identifier.value);
    if (mpmOfIdentifier(identifier.value) !== null) hasMpmLoadLine = true;
    if (catalog.module(identifier.value) !== undefined) loadsOwnModule = true;
  }

  // Whether the LoadModule lines are only a part of the server's list. The
  // caller's word comes first. Else the file must load a module of the
  // server's own (a server with its modules built in still needs LoadModule
  // for an add-on) and look like a main configuration: a ServerRoot line,
  // or a Listen line and an MPM with no Include line.
  const listIsPart =
    settings.fileKind === "htaccess" ||
    (settings.wholeConfig !== undefined
      ? !settings.wholeConfig
      : !loadsOwnModule ||
        !(hasServerRoot || (!hasInclude && hasListen && hasMpmLoadLine)));

  const loadLines: LoadModuleLine[] = [];
  const defineLines: DefineLine[] = [];
  const moduleFacts: ModuleFacts = {
    catalog,
    loadLines,
    hasLoadModule,
    hasMpmLoadLine,
    listIsPart,
    fileIdentifiers,
    assumeLoaded: settings.assumeModulesLoaded,
    staticModules: settings.staticModules,
  };
  const reader = createModuleReader(moduleFacts);
  const defines = createDefineModel(defineLines, settings.knownDefines);

  const sections = new Map<Section, SectionInfo>();
  const inner = new Map<Section | null, NodeContext>();
  const ifModules = new Map<Section, IfModuleTest>();
  const includes: Directive[] = [];
  const macros: MacroSection[] = [];
  const anchors: Anchors = { serverRoot: false, listen: false, mpm: false };
  /** The identifiers that a line above certainly loaded. */
  const loadedForSure = new Set<string>();

  /** The text the server ends up with for a word; null when that is not known. See `finalArgument`. */
  const finalWord = (
    argument: Argument,
    at: Directive | Section,
  ): string | null => finalArgument(defines, argument, at, document.templates);

  /**
   * `<IfSection <VirtualHost>>` is never true: the name is given without
   * brackets. Neither is a name that starts with `!`, as in
   * `<IfDirective "!Header">`: inside quotes the `!` is part of the name.
   */
  const provided = (
    name: string,
    section: boolean,
    offset: number,
    factual: boolean,
  ): Tri =>
    name.startsWith("<") || name.startsWith("!")
      ? "no"
      : reader.providedBefore(name, section, offset, factual);

  const conditional = (
    section: Section,
    which: ConditionalName,
  ): ConditionalSection => {
    const base = { section, name: which, kind: "conditional" as const, which };
    const templated = section.args[0]?.templated ?? false;
    if (which === "IfVersion" || which === "IfFile") {
      let version: IfVersionTest | null = null;
      if (which === "IfVersion") {
        const words: string[] = [];
        for (const argument of section.args) {
          const word = finalWord(argument, section);
          if (word === null) break;
          words.push(word);
        }
        if (words.length === section.args.length) {
          version = settings.serverVersion.test(words);
        }
      }
      return {
        ...base,
        negated: false,
        test: templated ? null : section.rawArgs,
        state:
          which === "IfFile"
            ? ifFileState(section, templated)
            : (version?.result ?? "unknown"),
        ifModule: null,
        version,
      };
    }
    let raw = section.rawArgs.trimStart();
    const negated = raw.startsWith("!");
    if (negated) raw = raw.slice(1);
    const test = templated ? null : firstWord(raw);
    if (which === "IfModule") {
      const ifModule = reader.test(section, test, negated);
      ifModules.set(section, ifModule);
      return {
        ...base,
        negated,
        test,
        state: ifModule.result,
        ifModule,
        version: null,
      };
    }
    let state: Tri = "unknown";
    if (test !== null && which === "IfDefine") {
      state = defines.isDefinedAt(test, section);
      if (negated) state = negate(state);
    } else if (test !== null) {
      const isSection = which === "IfSection";
      const offset = section.range.start.offset;
      state = provided(test, isSection, offset, false);
      if (negated) {
        // As for <IfModule !name>: a module that is only assumed to be
        // loaded does not prove that the body is skipped.
        const certain = provided(test, isSection, offset, true);
        state =
          state === "yes" && certain !== "yes" ? "unknown" : negate(state);
      }
    }
    return { ...base, negated, test, state, ifModule: null, version: null };
  };

  const directoryLike = (
    section: Section,
    shape: Extract<ReturnType<typeof sectionShape>, { kind: "directory-like" }>,
  ): DirectoryLikeSection => {
    const { which, target } = shape;
    const expression = target === "expression";
    // The server compares the first word after its quotes are removed, so
    // "~" in quotes is the regex form too (checked with httpd -t).
    const tilde =
      !expression &&
      !shape.regex &&
      section.args.length > 1 &&
      section.args[0]!.value === "~" &&
      !section.args[0]!.templated;
    const regex = shape.regex || tilde;
    const pathArg = section.args[tilde ? 1 : 0] ?? null;
    const rawPath = pathArg?.value ?? null;
    let path: string | null = null;
    if (!expression && pathArg && !pathArg.templated) {
      const expanded = defines.expand(pathArg.value, section);
      if (expanded.unresolved.length === 0) {
        path =
          which === "Directory" && !regex
            ? normalizeDirectoryPath(expanded.text)
            : expanded.text;
      }
    }
    return {
      section,
      name: which,
      kind: "directory-like",
      which,
      target,
      regex,
      pathArg,
      rawPath,
      path,
      wildcard:
        !expression && !regex && rawPath !== null && hasWildcard(rawPath),
      plainDirectory: which === "Directory" && !regex,
    };
  };

  const classify = (section: Section): SectionInfo => {
    const shape = sectionShape(section.name);
    if (shape === null) {
      const known = catalog.directive(section.name, true);
      if (!known) return { section, name: section.name, kind: "unknown" };
      return {
        section,
        name: known.name,
        kind: known.rawBody ? "raw" : "other",
      };
    }
    switch (shape.kind) {
      case "virtual-host":
        return { section, name: "VirtualHost", kind: "virtual-host" };
      case "directory-like":
        return directoryLike(section, shape);
      case "conditional":
        return conditional(section, shape.which);
      case "limit":
        return {
          section,
          name: shape.except ? "LimitExcept" : "Limit",
          kind: "limit",
          except: shape.except,
          methods: section.args,
        };
      case "require":
        return {
          section,
          name: shape.which,
          kind: "require",
          which: shape.which,
        };
      case "macro":
        return {
          section,
          name: "Macro",
          kind: "macro",
          macroName: section.args[0]?.value ?? null,
          parameters: section.args.slice(1).map((arg) => arg.value),
        };
      case "provider-alias":
        return {
          section,
          name: shape.which,
          kind: "provider-alias",
          which: shape.which,
        };
      case "raw":
        return { section, name: section.name, kind: "raw" };
    }
  };

  const readDirective = (node: Directive, context: NodeContext): void => {
    if (context.inRawBody) return;
    // A macro body is only read where it is used, if it is used at all.
    const active: Tri = context.inMacro
      ? both(context.live, "unknown")
      : context.live;
    const lower = node.name.toLowerCase();
    const counts = active !== "no" && !context.inMacro;
    if (lower === "serverroot") {
      if (counts) anchors.serverRoot = true;
    } else if (lower === "listen") {
      if (counts) anchors.listen = true;
    } else if (lower === "loadmodule") {
      const [first, second] = node.args;
      const identifier = first ? finalWord(first, node) : null;
      const uncertain =
        (first !== undefined && identifier === null) ||
        (second !== undefined && finalWord(second, node) === null);
      const duplicate = identifier !== null && loadedForSure.has(identifier);
      if (identifier !== null && active === "yes") {
        loadedForSure.add(identifier);
      }
      if (counts && identifier !== null && mpmOfIdentifier(identifier)) {
        anchors.mpm = true;
      }
      loadLines.push({
        directive: node,
        identifier,
        file: second?.value ?? null,
        module: identifier === null ? undefined : catalog.module(identifier),
        fileModule: second ? moduleOfFile(catalog, second.value) : undefined,
        active,
        duplicate,
        uncertain,
      });
    } else if (lower === "define" || lower === "undefine") {
      const [first, second] = node.args;
      const kind = lower === "define" ? "define" : "undefine";
      defineLines.push({
        directive: node,
        kind,
        name: first && !first.templated ? first.value : null,
        // The Define line itself is expanded before it runs.
        value:
          kind === "define" && second
            ? defines.expand(second.value, node).text
            : null,
        active,
      });
    } else if (
      (lower === "include" || lower === "includeoptional") &&
      active !== "no"
    ) {
      includes.push(node);
    }
  };

  const top = new Place(settings.fileKind);
  const places = new Map<Section | null, Place>([[null, top]]);
  inner.set(null, top);
  // `nodes` has parents before children, so a node's place is always known.
  for (const node of nodes) {
    const context = places.get(node.parent)!;
    if (node.type === "directive") {
      readDirective(node, context);
    } else if (node.type === "section") {
      const info = classify(node);
      sections.set(node, info);
      if (info.kind === "macro") macros.push(info);
      const next = context.inside(info);
      places.set(node, next);
      inner.set(node, next);
    }
  }
  reader.finish();

  return {
    sections,
    inner,
    loadLines,
    defines,
    ifModules,
    moduleFacts,
    moduleReader: reader,
    hasAnchor,
    anchors,
    includes,
    nodes,
    macros,
  };
}
