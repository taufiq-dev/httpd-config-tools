/**
 * Which modules are loaded, and when.
 *
 * `LoadModule` and `<IfModule>` act while the file is read, top to bottom:
 * an `<IfModule>` sees only the modules loaded on the lines above it.
 * Ordinary directives run later, so for them only the final list counts.
 */
import type { Directive, Section } from "../ast.ts";
import type { Catalog, CatalogModule } from "../catalog.ts";
import { negate, type Tri } from "./tri.ts";

export interface LoadModuleLine {
  directive: Directive;
  /** The identifier (`headers_module`); null when missing or a template tag. */
  identifier: string | null;
  /** The file argument, as written. */
  file: string | null;
  /** The catalog's module with that identifier, when it knows one. */
  module: CatalogModule | undefined;
  /**
   * The catalog's module that a file of this name holds: mod_alias for
   * `modules/mod_alias.so`. The server refuses a line whose identifier is
   * not the one of that module.
   */
  fileModule: CatalogModule | undefined;
  /** Whether the line runs: "no" inside a section the server skips, "unknown" when that cannot be told (`<IfDefine>`). */
  active: Tri;
  /** True when a line above already loaded the same identifier. The server skips it with a notice. */
  duplicate: boolean;
  /**
   * True when the server may read something else than this line shows: the
   * identifier or the file holds a template tag, or a `${NAME}` that no
   * `Define` above settles. Such text is filled in before the line is
   * split into words. One such line that runs, or may run, makes the list
   * of modules uncertain: a module that no line loads is then "unknown",
   * not "no".
   */
  uncertain: boolean;
}

/** Why an `<IfModule>` name is taken for a slip of a known module's name. */
export type MisspellingReason =
  /** Right letters, wrong case: `MOD_HEADERS.C`. Names are compared with case. */
  | "case"
  /** A form the server does not match: `mod_headers`, `headers`, `mod_headers.so`, `mod_mpm_event.c`. */
  | "form"
  /** One character away from a known name: `mod_header.c`. It may also be a module the catalog does not know. */
  | "typo";

export interface ModuleNameSuggestion {
  module: CatalogModule;
  /** The name to write instead: the source file for file-like slips, else the identifier. */
  suggestion: string;
  reason: MisspellingReason;
}

export interface IfModuleTest {
  section: Section;
  /** True for `<IfModule !name>`. False for `<IfModule "!name">`: see `alwaysFalse`. */
  negated: boolean;
  /** The name tested; null when missing or a template tag. */
  name: string | null;
  /**
   * What the name looks like: a `LoadModule` identifier (`x_module`), a
   * source file (`x.c`), or neither.
   */
  form: "identifier" | "source-file" | "other";
  /** The module the name matches exactly, by identifier or by source file. */
  module: CatalogModule | undefined;
  /** Set when the name matches no module but looks like a slip of one. */
  misspelt: ModuleNameSuggestion | null;
  /**
   * True when the name can never match a module: a wrong-case or
   * wrong-form spelling of a known one, or a name that starts with `!`.
   * The block is skipped on every server (taken, when negated), with no
   * message.
   *
   * The server takes a `!` as "not" only when it is the first character
   * of the text, in front of any quote. In `<IfModule "!mod_x.c">` it is
   * part of the name, and no module has such a name.
   */
  alwaysFalse: boolean;
  /** Whether the named module is loaded when the server reads this line. */
  loaded: Tri;
  /**
   * True when `loaded` is "yes" only because `assumeModulesLoaded` says so:
   * the module is not built in and no line above certainly loads it.
   */
  assumed: boolean;
  /**
   * Whether the block is read: `loaded`, turned around when negated.
   *
   * One exception. `assumeModulesLoaded` is a guess, and it cannot hold
   * for every module at once (only one MPM is ever loaded). So for
   * `<IfModule !name>` it is not used to call the block skipped: the
   * result is "no" only when the module is certainly there (built in, or
   * loaded by a line above), and "unknown" otherwise.
   */
  result: Tri;
  /**
   * The `LoadModule` line further down that loads the named module, when
   * the module is not loaded yet at this line.
   */
  loadedLater: LoadModuleLine | null;
}

export interface ModuleModel {
  /** Every `LoadModule` line in the order the server reads them, skipped ones included (see `active`). */
  readonly loadLines: readonly LoadModuleLine[];
  /** True when the file has at least one `LoadModule` line. */
  readonly hasLoadModule: boolean;
  /**
   * True when the `LoadModule` lines of the file are only a part of the
   * server's list, so they say nothing about a module they do not name.
   * Such a module is then "unknown" and never "no". A module that a line
   * of the file loads is still "no" above that line.
   *
   * `options.wholeConfig` decides when it is given, and a `.htaccess` file
   * always is a part. Otherwise the list counts as the server's own only
   * when both of these hold, looking at every line of the file wherever
   * it stands:
   *
   * - a line loads a module of the server distribution. A server with its
   *   modules built in still needs `LoadModule` for an add-on, and such a
   *   list names none of the server's own modules;
   * - the file looks like a main configuration: it has a `ServerRoot`
   *   line, or a `Listen` line and a `LoadModule` line for an MPM and no
   *   `Include` line.
   *
   * | File                                                     | Part |
   * |----------------------------------------------------------|------|
   * | `conf.d/php.conf`: `LoadModule php_module`, then `AddType` | yes  |
   * | A virtual host file that starts with `LoadModule ssl_module` | yes  |
   * | `mods-enabled/*.load`                                    | yes  |
   * | `httpd.conf` with `ServerRoot` and its `LoadModule` lines | no   |
   *
   * False when the file has no `LoadModule` line at all; see
   * `hasLoadModule` for that.
   */
  readonly listIsPart: boolean;
  /**
   * Whether a module is loaded once the whole file is read. This is what
   * counts for ordinary directives, wherever they stand.
   *
   * The key is an identifier (`headers_module`), a source file
   * (`mod_headers.c`), the manual's name (`mod_headers`) or a catalog entry.
   *
   * - "yes": built in, loaded by a line that runs, or `assumeModulesLoaded`.
   * - "no": the file has `LoadModule` lines, they are the server's list
   *   (see `listIsPart`) and none loads the module.
   * - "unknown": the file has no `LoadModule` line at all, its lines are
   *   only a part of the list, the line that loads the module sits in a
   *   section that may be skipped, a `LoadModule` line is uncertain (see
   *   `LoadModuleLine.uncertain`), or a line loads the file of the module
   *   under a wrong name. The slip is in that line then, and not in the
   *   lines that use the module.
   */
  isLoaded(key: string | CatalogModule): Tri;
  /** The same question at the moment the server reads `at` (for `<IfModule>` and the other read-time tests). */
  isLoadedAt(key: string | CatalogModule, at: Directive | Section): Tri;
  /** The first `LoadModule` line that runs, or may run, for the module. */
  loadLine(key: string | CatalogModule): LoadModuleLine | undefined;
  /**
   * Which of two modules is loaded first. Modules that hook the same step
   * of a request with the same priority run in this order.
   *
   *     loadOrder("unique_id_module", "setenvif_module")
   *     // "first" when unique_id's LoadModule line is above setenvif's
   *
   * "unknown" when either has no visible `LoadModule` line.
   */
  loadOrder(
    first: string | CatalogModule,
    second: string | CatalogModule,
  ): "first" | "second" | "unknown";
  /** The result of an `<IfModule>` section; undefined for other sections. */
  ifModule(section: Section): IfModuleTest | undefined;
  /**
   * Whether a directive (or, with `section` true, a section) exists on this
   * server: "yes" when any module that provides it is loaded. "unknown"
   * for a name the catalog does not have.
   *
   * MPM directives are answered by the loaded MPM: `ThreadsPerChild` is
   * "no" when the only `LoadModule mpm_*` line that runs is prefork's, and
   * "unknown" when the file loads no MPM (it is then compiled in).
   */
  isAvailable(name: string, section?: boolean): Tri;
  /** The `LoadModule mpm_*_module` lines that run or may run. */
  readonly mpmLines: readonly LoadModuleLine[];
  /**
   * The `LoadModule` lines that run, or may run, and are uncertain (see
   * `LoadModuleLine.uncertain`). When there is one, no module is ever
   * "no" for `isLoaded`.
   */
  readonly uncertainLines: readonly LoadModuleLine[];
  /**
   * True when `node` is inside an `<IfModule>` (not negated) that names the
   * module by either of its names, so the directive is only read when the
   * module is there.
   */
  isGuarded(node: Directive | Section, key: string | CatalogModule): boolean;
}

/** The modules that are part of every server binary, with the two names `<IfModule>` accepts. */
const BUILT_IN: readonly { identifier: string; sourceFile: string }[] = [
  { identifier: "core_module", sourceFile: "core.c" },
  { identifier: "http_module", sourceFile: "http_core.c" },
  { identifier: "so_module", sourceFile: "mod_so.c" },
];

const builtInByName = (name: string) =>
  BUILT_IN.find(
    (entry) => entry.identifier === name || entry.sourceFile === name,
  );

/**
 * Directives that exist only under some MPMs, by the short MPM name. The
 * other MPM directives exist under all three.
 */
const MPM_ONLY: ReadonlyMap<string, readonly string[]> = new Map([
  ["threadsperchild", ["worker", "event"]],
  ["threadlimit", ["worker", "event"]],
  ["minsparethreads", ["worker", "event"]],
  ["maxsparethreads", ["worker", "event"]],
  ["minspareservers", ["prefork"]],
  ["maxspareservers", ["prefork"]],
  ["asyncrequestworkerfactor", ["event"]],
]);

/**
 * The MPMs a directive needs, in the short form `LoadModule` uses between
 * `mpm_` and `_module`; null when the directive is not tied to an MPM.
 *
 *     mpmsFor("ThreadsPerChild")   // ["worker", "event"]
 */
export function mpmsFor(directive: string): readonly string[] | null {
  return MPM_ONLY.get(directive.toLowerCase()) ?? null;
}

/** `mpm_event_module` gives `event`; null for other identifiers. */
export function mpmOfIdentifier(identifier: string): string | null {
  return /^mpm_(.+)_module$/.exec(identifier)?.[1] ?? null;
}

/** What a name given to `<IfModule>` looks like. */
export function moduleNameForm(name: string): IfModuleTest["form"] {
  if (name.endsWith("_module")) return "identifier";
  return /\.(?:c|cc|cpp|cxx)$/.test(name) ? "source-file" : "other";
}

/** True when the two strings differ by one insertion, deletion or replacement. */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (long.length - short.length > 1) return false;
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  const skip = long.length === short.length ? 1 : 0;
  return short.slice(i + skip) === long.slice(i + 1);
}

interface KnownNames {
  module: CatalogModule;
  identifier: string | null;
  sourceFile: string | null;
}

interface NameIndex {
  list: KnownNames[];
  /** By identifier and by source file. */
  exact: Map<string, KnownNames>;
  /** By the manual's name. */
  byName: Map<string, KnownNames>;
  /** By identifier and by source file in lower case, with the spelling that is right. */
  byLower: Map<string, { entry: KnownNames; same: string }>;
  /**
   * By every other way to write a module's name, in lower case: `headers`,
   * `headers.c`, `headers.so`, `mod_headers`, `mod_headers.c`,
   * `mod_headers.so`.
   */
  byForm: Map<string, KnownNames>;
  /** By the usual name of the file that `LoadModule` loads: `mod_headers.so`, `mod_mpm_event.so`. */
  byFile: Map<string, KnownNames>;
}

const nameIndexes = new WeakMap<Catalog, NameIndex>();

/** The names of every module of a catalog, read once per catalog. */
function nameIndex(catalog: Catalog): NameIndex {
  let index = nameIndexes.get(catalog);
  if (!index) {
    const list = knownNames(catalog);
    index = {
      list,
      exact: new Map(),
      byName: new Map(),
      byLower: new Map(),
      byForm: new Map(),
      byFile: new Map(),
    };
    // The first entry with a name wins, as a search from the top would.
    for (const entry of list) {
      if (!index.byName.has(entry.module.name)) {
        index.byName.set(entry.module.name, entry);
      }
      for (const key of [entry.identifier, entry.sourceFile]) {
        if (key === null) continue;
        if (!index.exact.has(key)) index.exact.set(key, entry);
        const lower = key.toLowerCase();
        if (!index.byLower.has(lower)) {
          index.byLower.set(lower, { entry, same: key });
        }
      }
      const idBase = entry.identifier?.replace(/_module$/, "");
      if (idBase && !entry.module.builtIn) {
        index.byFile.set(`mod_${idBase}.so`, entry);
      }
      const fileBase = entry.sourceFile
        ?.replace(/\.c$/, "")
        .replace(/^mod_/, "");
      for (const base of [idBase, fileBase]) {
        if (!base) continue;
        for (const form of [
          base,
          `${base}.c`,
          `${base}.so`,
          `mod_${base}`,
          `mod_${base}.c`,
          `mod_${base}.so`,
        ]) {
          const lower = form.toLowerCase();
          if (!index.byForm.has(lower)) index.byForm.set(lower, entry);
        }
      }
    }
    nameIndexes.set(catalog, index);
  }
  return index;
}

function knownNames(catalog: Catalog): KnownNames[] {
  const list: KnownNames[] = catalog.modules.map((module) => ({
    module,
    identifier: module.identifier,
    sourceFile: module.sourceFile,
  }));
  for (const entry of BUILT_IN) {
    if (catalog.module(entry.identifier)) continue;
    list.push({
      module: {
        name: entry.sourceFile.replace(/\.c$/, ""),
        identifier: entry.identifier,
        sourceFile: entry.sourceFile,
        status: null,
        description: "",
        docUrl: "",
        builtIn: true,
      },
      identifier: entry.identifier,
      sourceFile: entry.sourceFile,
    });
  }
  return list;
}

/** The module whose identifier or source file is exactly `name`. The manual's name (`mod_headers`) does not count. */
function exactModule(names: NameIndex, name: string): KnownNames | undefined {
  return names.exact.get(name);
}

/**
 * Looks for the module a wrong `<IfModule>` name was meant to be.
 *
 *     suggestModuleName(catalog, "mod_headers")       // mod_headers.c, reason "form"
 *     suggestModuleName(catalog, "Headers_Module")    // headers_module, reason "case"
 *     suggestModuleName(catalog, "mod_mpm_event.c")   // event.c, reason "form"
 *     suggestModuleName(catalog, "mod_header.c")      // mod_headers.c, reason "typo"
 *
 * Returns null for a name that is right, and for one that resembles no
 * known module (it may belong to a module the catalog does not have).
 */
export function suggestModuleName(
  catalog: Catalog,
  name: string,
): ModuleNameSuggestion | null {
  const index = nameIndex(catalog);
  const names = index.list;
  if (name === "" || exactModule(index, name)) return null;
  const lower = name.toLowerCase();
  const fileLike = lower.startsWith("mod_") || /\.[a-z]+$/.test(lower);
  const pick = (entry: KnownNames): string =>
    (fileLike ? entry.sourceFile : entry.identifier) ??
    entry.sourceFile ??
    entry.identifier ??
    entry.module.name;

  // Both lists are read from an index made once per catalog: a file with
  // very many names would otherwise build every spelling of every module
  // for each of them.
  const sameButCase = index.byLower.get(lower);
  if (sameButCase) {
    return {
      module: sameButCase.entry.module,
      suggestion: sameButCase.same,
      reason: "case",
    };
  }
  const otherForm = index.byForm.get(lower);
  if (otherForm) {
    return {
      module: otherForm.module,
      suggestion: pick(otherForm),
      reason: "form",
    };
  }
  for (const entry of names) {
    for (const known of [entry.sourceFile, entry.identifier]) {
      if (known && withinOneEdit(known, name)) {
        return { module: entry.module, suggestion: known, reason: "typo" };
      }
    }
  }
  return null;
}

/**
 * The module that a `LoadModule` file holds, going by its name. The folder
 * does not matter; it may hold a variable.
 *
 *     moduleOfFile(catalog, "modules/mod_alias.so")   // mod_alias
 *     moduleOfFile(catalog, "modules/libphp.so")      // undefined
 */
export function moduleOfFile(
  catalog: Catalog,
  file: string,
): CatalogModule | undefined {
  const name = file.slice(
    Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1,
  );
  return nameIndex(catalog).byFile.get(name)?.module;
}

export interface ModuleFacts {
  catalog: Catalog;
  /** The live list of `LoadModule` lines; it may still grow while the file is read. */
  loadLines: LoadModuleLine[];
  /** True when the file has any `LoadModule` line, wherever it is. */
  hasLoadModule: boolean;
  /**
   * True when the `LoadModule` lines are only a part of the server's list.
   * See `ModuleModel.listIsPart`. Left out, the lines are the list.
   */
  listIsPart?: boolean;
  assumeLoaded: boolean;
  /** Identifiers or source files the user says are compiled into the server. */
  staticModules: readonly string[];
  /**
   * True when a `LoadModule` line of the file loads an MPM. When none does
   * the MPM is compiled in, and which one is not known.
   */
  hasMpmLoadLine: boolean;
  /** The identifier of every `LoadModule` line of the file, wherever it stands. */
  fileIdentifiers: ReadonlySet<string>;
}

const push = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/**
 * The read-order logic, shared by the pass that reads the file and by the
 * finished model.
 */
export interface ModuleReader {
  /** The identifier a key stands for; null when it cannot be told. */
  identifierOf(key: string | CatalogModule): string | null;
  isBuiltIn(identifier: string): boolean;
  /**
   * Whether the identifier is loaded by the lines above `offset`. With
   * `factual` true, `assumeModulesLoaded` is left out of the answer.
   */
  stateBefore(identifier: string, offset: number, factual?: boolean): Tri;
  /** The `LoadModule` lines of an identifier that run or may run, in read order. */
  linesOf(identifier: string): readonly LoadModuleLine[];
  /** The lines that run, or may run, and make the module list uncertain. */
  uncertainLines(): readonly LoadModuleLine[];
  /** Evaluates the name of an `<IfModule>` at `offset`. */
  test(section: Section, name: string | null, negated: boolean): IfModuleTest;
  /**
   * Whether a directive (or section) exists by the lines above `offset`:
   * "yes" when a module that provides it is loaded. With `section`
   * undefined both kinds count.
   */
  providedBefore(
    name: string,
    section: boolean | undefined,
    offset: number,
    factual?: boolean,
  ): Tri;
  /** Call once the whole file is read: fills `loadedLater` of the tests made so far. */
  finish(): void;
}

export function createModuleReader(facts: ModuleFacts): ModuleReader {
  const { catalog, loadLines } = facts;
  const names = nameIndex(catalog);
  const statics = new Set(facts.staticModules);
  const pending: { result: IfModuleTest; identifier: string }[] = [];
  const suggestions = new Map<string, ModuleNameSuggestion | null>();

  // The list grows while the file is read, always at its end. These hold
  // what was read so far, so a question does not walk the whole list.
  const byIdentifier = new Map<string, LoadModuleLine[]>();
  /** The lines that load the file of a module under a name that is not its own. */
  const misnamed = new Map<string, LoadModuleLine[]>();
  const uncertain: LoadModuleLine[] = [];
  let indexed = 0;
  const sync = (): void => {
    for (; indexed < loadLines.length; indexed++) {
      const line = loadLines[indexed]!;
      if (line.active === "no") continue;
      if (line.identifier === null || line.uncertain) uncertain.push(line);
      if (line.identifier === null) continue;
      push(byIdentifier, line.identifier, line);
      const own = line.fileModule?.identifier;
      if (own && own !== line.identifier && !line.duplicate) {
        push(misnamed, own, line);
      }
    }
  };
  const offsetOf = (line: LoadModuleLine): number =>
    line.directive.range.start.offset;

  const identifierOf = (key: string | CatalogModule): string | null => {
    if (typeof key !== "string") {
      return key.identifier ?? identifierOf(key.name);
    }
    const entry = exactModule(names, key) ?? names.byName.get(key);
    if (entry?.identifier) return entry.identifier;
    if (key.endsWith("_module")) return key;
    const conventional = /^mod_(.+?)(?:\.c)?$/.exec(key);
    return conventional ? `${conventional[1]}_module` : null;
  };

  const isBuiltIn = (identifier: string): boolean => {
    if (builtInByName(identifier)) return true;
    const entry = exactModule(names, identifier);
    if (entry?.module.builtIn) return true;
    return (
      statics.has(identifier) ||
      (entry?.sourceFile != null && statics.has(entry.sourceFile)) ||
      (entry !== undefined && statics.has(entry.module.name))
    );
  };

  const stateBefore = (
    identifier: string,
    offset: number,
    factual = false,
  ): Tri => {
    if ((facts.assumeLoaded && !factual) || isBuiltIn(identifier)) return "yes";
    sync();
    let state: Tri = "no";
    for (const line of byIdentifier.get(identifier) ?? []) {
      if (offsetOf(line) >= offset) break;
      if (line.active === "yes") return "yes";
      state = "unknown";
    }
    if (state !== "no") return state;
    const [slip] = misnamed.get(identifier) ?? [];
    if (slip && offsetOf(slip) < offset) return "unknown";
    const opaque = uncertain.length > 0 && offsetOf(uncertain[0]!) < offset;
    if (opaque || !facts.hasLoadModule) return "unknown";
    // One LoadModule line in a piece of a configuration, such as a file
    // that loads one module and then configures it, does not show that the
    // other modules are missing. A module the file loads itself is another
    // matter: above that line it is not loaded, as far as the file shows.
    if (facts.listIsPart === true && !facts.fileIdentifiers.has(identifier)) {
      return "unknown";
    }
    // With no MPM line in the file the MPM is compiled in; which one is not known.
    if (!facts.hasMpmLoadLine && mpmOfIdentifier(identifier) !== null) {
      return "unknown";
    }
    return "no";
  };

  const keyState = (key: string, offset: number, factual: boolean): Tri => {
    const identifier = identifierOf(key);
    if (identifier === null) {
      return facts.assumeLoaded && !factual ? "yes" : "unknown";
    }
    return stateBefore(identifier, offset, factual);
  };

  const providedBefore = (
    name: string,
    section: boolean | undefined,
    offset: number,
    factual = false,
  ): Tri => {
    const definitions = catalog
      .definitions(name)
      .filter((entry) => section === undefined || entry.section === section);
    if (definitions.length === 0) return "unknown";
    let result: Tri = "no";
    const count = (state: Tri): boolean => {
      if (state === "unknown") result = "unknown";
      return state === "yes";
    };
    for (const definition of definitions) {
      const mpms = definition.providers ? null : mpmsFor(definition.name);
      if (mpms && !definition.section) {
        for (const mpm of mpms) {
          if (count(stateBefore(`mpm_${mpm}_module`, offset, factual))) {
            return "yes";
          }
        }
        continue;
      }
      // The manual files the MPM directives under a page that is not a module.
      if (!definition.providers && definition.module === "mpm_common") {
        return "yes";
      }
      for (const key of definition.providers ?? [definition.module]) {
        if (count(keyState(key, offset, factual))) return "yes";
      }
    }
    return result;
  };

  const test = (
    section: Section,
    name: string | null,
    negated: boolean,
  ): IfModuleTest => {
    const offset = section.range.start.offset;
    const base = {
      section,
      negated,
      name,
      form: name === null ? ("other" as const) : moduleNameForm(name),
      module: undefined,
      misspelt: null,
      alwaysFalse: false,
      assumed: false,
      loadedLater: null,
    };
    if (name === null) {
      return { ...base, loaded: "unknown", result: "unknown" };
    }
    /**
     * The answer for an identifier. A negated test is only called false
     * for a module that is certainly there, not for one that is assumed.
     */
    const decide = (
      loaded: Tri,
      certain: Tri,
    ): Pick<IfModuleTest, "loaded" | "assumed" | "result"> => {
      const assumed = loaded === "yes" && certain !== "yes";
      let result = loaded;
      if (negated) result = assumed ? "unknown" : negate(loaded);
      return { loaded, assumed, result };
    };
    const stateOf = (identifier: string) =>
      decide(
        stateBefore(identifier, offset),
        stateBefore(identifier, offset, true),
      );
    /** Notes the identifier, so the line that loads it later can be filled in. */
    const made = (result: IfModuleTest, identifier: string): IfModuleTest => {
      if (result.loaded !== "yes") pending.push({ result, identifier });
      return result;
    };

    const suggest = (): ModuleNameSuggestion | null => {
      let found = suggestions.get(name);
      if (found === undefined) {
        found = suggestModuleName(catalog, name);
        suggestions.set(name, found);
      }
      return found;
    };

    // A "!" that is part of the name: written inside the quotes, or as a
    // second "!". The server looks for a module of that name and finds
    // none (checked with httpd 2.4.67).
    if (name.startsWith("!")) {
      return {
        ...base,
        misspelt: suggest(),
        alwaysFalse: true,
        loaded: "no",
        result: negated ? "yes" : "no",
      };
    }

    const exact = exactModule(names, name);
    if (exact) {
      const identifier = exact.identifier ?? identifierOf(name);
      const result: IfModuleTest = {
        ...base,
        module: exact.module,
        ...(identifier === null
          ? decide("unknown", "unknown")
          : stateOf(identifier)),
      };
      return identifier === null ? result : made(result, identifier);
    }

    // Not a name the catalog has. A LoadModule line of this file may still
    // load it, under the name written or under the usual mod_x.c pairing.
    // The pairing does not hold for a module whose source file is known.
    const paired = `${/^mod_(.+)\.c$/.exec(name)?.[1]}_module`;
    let inFile: string | null = null;
    if (facts.fileIdentifiers.has(name)) inFile = name;
    else if (facts.fileIdentifiers.has(paired) && !exactModule(names, paired)) {
      inFile = paired;
    }
    if (inFile !== null) {
      return made({ ...base, ...stateOf(inFile) }, inFile);
    }

    const misspelt = suggest();
    if (misspelt && misspelt.reason !== "typo") {
      return {
        ...base,
        misspelt,
        alwaysFalse: true,
        loaded: "no",
        result: negated ? "yes" : "no",
      };
    }
    if (base.form === "identifier") {
      return { ...base, misspelt, ...stateOf(name) };
    }
    const assumed = base.form === "source-file" && facts.assumeLoaded;
    return {
      ...base,
      misspelt,
      ...decide(assumed ? "yes" : "unknown", "unknown"),
    };
  };

  const finish = (): void => {
    sync();
    for (const { result, identifier } of pending) {
      const offset = result.section.range.start.offset;
      result.loadedLater =
        byIdentifier.get(identifier)?.find((line) => offsetOf(line) > offset) ??
        null;
    }
    pending.length = 0;
  };

  return {
    identifierOf,
    isBuiltIn,
    stateBefore,
    linesOf(identifier) {
      sync();
      return byIdentifier.get(identifier) ?? [];
    },
    uncertainLines() {
      sync();
      return uncertain;
    },
    test,
    providedBefore,
    finish,
  };
}

/**
 * Builds the finished module queries. `ifModules` and `guards` come from
 * the pass that read the file.
 */
export function createModuleModel(
  facts: ModuleFacts,
  reader: ModuleReader,
  ifModules: ReadonlyMap<Section, IfModuleTest>,
  guardsOf: (node: Directive | Section) => readonly IfModuleTest[],
): ModuleModel {
  const { loadLines } = facts;
  const end = Number.POSITIVE_INFINITY;

  const stateAt = (key: string | CatalogModule, offset: number): Tri => {
    const identifier = reader.identifierOf(key);
    if (identifier === null) return facts.assumeLoaded ? "yes" : "unknown";
    return reader.stateBefore(identifier, offset);
  };

  const loadLine = (
    key: string | CatalogModule,
  ): LoadModuleLine | undefined => {
    const identifier = reader.identifierOf(key);
    return identifier === null ? undefined : reader.linesOf(identifier)[0];
  };

  const mpmLines = loadLines.filter(
    (line) =>
      line.active !== "no" &&
      line.identifier !== null &&
      mpmOfIdentifier(line.identifier) !== null,
  );

  return {
    loadLines,
    hasLoadModule: facts.hasLoadModule,
    listIsPart: facts.hasLoadModule && facts.listIsPart === true,
    mpmLines,
    get uncertainLines() {
      return reader.uncertainLines();
    },
    isLoaded: (key) => stateAt(key, end),
    isLoadedAt: (key, at) => stateAt(key, at.range.start.offset),
    loadLine,
    loadOrder(first, second) {
      const a = loadLine(first);
      const b = loadLine(second);
      if (!a || !b || a.active !== "yes" || b.active !== "yes")
        return "unknown";
      return a.directive.range.start.offset < b.directive.range.start.offset
        ? "first"
        : "second";
    },
    ifModule: (section) => ifModules.get(section),
    isAvailable: (name, section) => reader.providedBefore(name, section, end),
    isGuarded(node, key) {
      const identifier = reader.identifierOf(key);
      if (identifier === null) return false;
      return guardsOf(node).some((guard) => {
        if (guard.negated || guard.name === null) return false;
        if (guard.name === identifier) return true;
        const named =
          guard.module?.identifier ?? reader.identifierOf(guard.name);
        return named === identifier && moduleNameForm(guard.name) !== "other";
      });
    },
  };
}
