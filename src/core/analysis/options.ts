/**
 * The `Options` in effect at a point of the configuration, by the server's
 * own merge rules, and what `AllowOverride` says there.
 */
import type { Argument, Directive, Node, Section } from "../ast.ts";
import type {
  DirectoryCover,
  DirectoryLayer,
  PlaceIndex,
  ScopeModel,
} from "./scope.ts";
import type { DirectoryLikeSection, NodeContext } from "./sections.ts";
import { either, fromBoolean, type Tri } from "./tri.ts";

/**
 * The switches behind `Options`. `Includes` here means "server-side
 * includes are allowed", which both the words `Includes` and
 * `IncludesNOEXEC` turn on; `IncludesExec` is the extra right to run
 * commands that only the word `Includes` gives.
 */
export type OptionBit =
  | "Indexes"
  | "Includes"
  | "IncludesExec"
  | "FollowSymLinks"
  | "SymLinksIfOwnerMatch"
  | "ExecCGI"
  | "MultiViews";

const WORDS: ReadonlyMap<string, readonly OptionBit[]> = new Map<
  string,
  readonly OptionBit[]
>([
  ["indexes", ["Indexes"]],
  ["includes", ["Includes", "IncludesExec"]],
  ["includesnoexec", ["Includes"]],
  ["followsymlinks", ["FollowSymLinks"]],
  ["symlinksifownermatch", ["SymLinksIfOwnerMatch"]],
  ["execcgi", ["ExecCGI"]],
  ["multiviews", ["MultiViews"]],
  ["runscripts", ["MultiViews", "ExecCGI"]],
  ["none", []],
  ["all", ["Indexes", "Includes", "IncludesExec", "FollowSymLinks", "ExecCGI"]],
]);

/**
 * The switches one `Options` word stands for, ignoring case and a leading
 * sign. Null for a word the server rejects.
 *
 *     optionBits("+IncludesNOEXEC")   // ["Includes"]
 *     optionBits("All")               // everything except MultiViews
 */
export function optionBits(word: string): readonly OptionBit[] | null {
  const bare = word.replace(/^[+-]/, "").toLowerCase();
  return WORDS.get(bare) ?? null;
}

/** The three sets the server keeps for every section. */
export interface OptionsState {
  /** The switches that are on. */
  opts: ReadonlySet<OptionBit>;
  /** What `+word` asked for; carried down to sections merged later. */
  add: ReadonlySet<OptionBit>;
  /** What `-word` asked for. */
  remove: ReadonlySet<OptionBit>;
  /** True once a word without a sign was seen: the section then replaces what it inherits. */
  explicit: boolean;
}

/** The server-level start: `Options FollowSymLinks`, not counted as set by the user. */
export const DEFAULT_OPTIONS: OptionsState = {
  opts: new Set<OptionBit>(["FollowSymLinks"]),
  add: new Set(),
  remove: new Set(),
  explicit: false,
};

/** A section before any `Options` line of its own. */
export const UNSET_OPTIONS: OptionsState = {
  opts: new Set(),
  add: new Set(),
  remove: new Set(),
  explicit: false,
};

/**
 * Applies the words of one `Options` directive to a section's state.
 *
 *     applyOptionWords(UNSET_OPTIONS, ["+Includes"])   // add {Includes, IncludesExec}
 *     applyOptionWords(state, ["Indexes"])             // opts {Indexes}, explicit
 *
 * Words the server does not know are skipped; `httpd -t` reports those.
 */
export function applyOptionWords(
  state: OptionsState,
  words: readonly string[],
): OptionsState {
  let opts = new Set(state.opts);
  const add = new Set(state.add);
  const remove = new Set(state.remove);
  let explicit = state.explicit;
  let first = true;
  for (const word of words) {
    const bits = optionBits(word);
    if (bits === null) continue;
    const sign = word[0] === "+" || word[0] === "-" ? word[0] : "";
    if (sign === "" && first) {
      opts = new Set();
      explicit = true;
    }
    for (const bit of bits) {
      if (sign === "-") {
        remove.add(bit);
        add.delete(bit);
        opts.delete(bit);
      } else {
        if (sign === "+") {
          add.add(bit);
          remove.delete(bit);
        }
        opts.add(bit);
      }
    }
    first = false;
  }
  return { opts, add, remove, explicit };
}

/**
 * Merges a section onto what was accumulated before it, as the server does
 * when it walks from the server level down to the most specific section.
 *
 * A section with an absolute `Options` line replaces everything. Otherwise
 * its `+` and `-` words are folded into the inherited ones, and the
 * inherited `+` words come back even below an absolute line.
 */
export function mergeOptions(
  base: OptionsState,
  next: OptionsState,
): OptionsState {
  if (next.explicit) return next;
  const add = new Set([...base.add].filter((bit) => !next.remove.has(bit)));
  for (const bit of next.add) add.add(bit);
  const remove = new Set([...base.remove].filter((bit) => !next.add.has(bit)));
  for (const bit of next.remove) remove.add(bit);
  const opts = new Set([...base.opts].filter((bit) => !remove.has(bit)));
  for (const bit of add) opts.add(bit);
  // Includes with exec above, and IncludesNOEXEC asked for here: exec goes.
  if (
    base.opts.has("Includes") &&
    base.opts.has("IncludesExec") &&
    next.opts.has("Includes") &&
    !next.opts.has("IncludesExec")
  ) {
    opts.delete("IncludesExec");
  }
  return { opts, add, remove, explicit: base.explicit };
}

/** One layer of the merge: a section (null for the main server level) and its `Options` lines. */
export interface OptionsStep {
  scope: Section | null;
  directives: readonly Directive[];
}

export interface EffectiveOptions {
  /** The merged sets. Use `has` unless the raw sets are needed. */
  state: OptionsState;
  /**
   * False when the result as a whole cannot be trusted: an `Options` line
   * holds a template tag or sits in a section that may be skipped, a
   * `<Directory>` with wildcards may also apply, or the file is a
   * `.htaccess` (what it inherits is in another file) and has no absolute
   * `Options` line.
   *
   * In that last case single switches can still be known: see `has`.
   */
  certain: boolean;
  /**
   * True when no absolute `Options` line is in the chain, so the result
   * rests on the server default (`FollowSymLinks`). In a config fragment
   * the real starting point may be set in another file.
   */
  inherited: boolean;
  /**
   * Whether a switch is on; "unknown" when `certain` is false.
   *
   * One exception: in a `.htaccess` file without an absolute `Options`
   * line, a switch the file itself turns off (`Options -Includes`) is
   * "no" and one it turns on (`Options +Indexes`) is "yes", whatever the
   * server configuration says. Only the switches the file does not name
   * are "unknown".
   */
  has(bit: OptionBit): Tri;
  /** Whether server-side includes are allowed (`Includes` or `IncludesNOEXEC`). */
  ssi: Tri;
  /** Whether `FollowSymLinks` or `SymLinksIfOwnerMatch` is on, which per-directory rewriting needs. */
  symlinks: Tri;
  /** The layers that were merged, outermost first. */
  chain: readonly OptionsStep[];
}

/**
 * Wraps merged sets as `EffectiveOptions`.
 *
 * `startUnknown` says that `certain` is false for one reason only: the
 * state the merge started from is not known (a `.htaccess` file), while
 * every line of the file itself is. The `+` and `-` words of the file then
 * still decide their own switches. `chain` may be a function, so a long
 * chain is only written out when it is asked for.
 */
export function describeOptions(
  state: OptionsState,
  certain: boolean,
  inherited: boolean,
  chain: readonly OptionsStep[] | (() => readonly OptionsStep[]),
  startUnknown = false,
): EffectiveOptions {
  const has = (bit: OptionBit): Tri => {
    if (certain) return fromBoolean(state.opts.has(bit));
    if (!startUnknown) return "unknown";
    if (state.remove.has(bit)) return "no";
    return state.add.has(bit) ? "yes" : "unknown";
  };
  let steps = typeof chain === "function" ? undefined : chain;
  return {
    state,
    certain,
    inherited,
    has,
    ssi: has("Includes"),
    symlinks: either(has("FollowSymLinks"), has("SymLinksIfOwnerMatch")),
    get chain() {
      if (!steps && typeof chain === "function") steps = chain();
      return steps ?? [];
    },
  };
}

/** The classes `AllowOverride` can grant, in lower case. */
export type OverrideClass =
  | "authconfig"
  | "fileinfo"
  | "indexes"
  | "limit"
  | "options";

export interface AllowOverrideInfo {
  /**
   * The `AllowOverride` line in effect: the last one in the plain
   * `<Directory>` with the longest matching path. Null when none applies.
   */
  directive: Directive | null;
  /** The `AllowOverrideList` line in effect, found the same way. */
  listDirective: Directive | null;
  /**
   * True when an `AllowOverride` line applies. When false the server still
   * reads `.htaccess` files and answers 500 for any directive in them.
   */
  set: boolean;
  /** True for an explicit `AllowOverride None`: `.htaccess` files are not read (unless an `AllowOverrideList` names directives). */
  none: boolean;
  /** True for `AllowOverride All`. */
  all: boolean;
  /** The classes granted. `All` grants every class. */
  classes: ReadonlySet<OverrideClass>;
  /**
   * The options a `.htaccess` may change: null when it may change none,
   * "any" for `All` or a bare `Options`, else the switches listed in
   * `Options=...`.
   */
  options: "any" | ReadonlySet<OptionBit> | null;
  /** Whether a `.htaccess` there may switch the option on or off. "unknown" when a template tag is involved. */
  allowsOption(bit: OptionBit): Tri;
  /** Whether a `.htaccess` there may use directives of a class. */
  allows(cls: OverrideClass): Tri;
}

const CLASSES: readonly OverrideClass[] = [
  "authconfig",
  "fileinfo",
  "indexes",
  "limit",
  "options",
];

/**
 * Reads the words of an `AllowOverride` line.
 *
 *     AllowOverride FileInfo Options=Indexes,MultiViews
 *     // classes {fileinfo, options}, options {Indexes, MultiViews}
 */
export function describeAllowOverride(
  directive: Directive | null,
  listDirective: Directive | null,
): AllowOverrideInfo {
  const classes = new Set<OverrideClass>();
  let none = false;
  let all = false;
  let options: AllowOverrideInfo["options"] = null;
  let templated = false;
  const words: readonly Argument[] = directive?.args ?? [];
  for (const word of words) {
    if (word.templated) {
      templated = true;
      continue;
    }
    const lower = word.value.toLowerCase();
    const equals = lower.indexOf("=");
    const name = equals === -1 ? lower : lower.slice(0, equals);
    if (name === "none") {
      none = true;
    } else if (name === "all") {
      all = true;
      for (const cls of CLASSES) classes.add(cls);
      options = "any";
    } else if (name === "options") {
      classes.add("options");
      if (equals === -1) {
        options = "any";
      } else if (options !== "any") {
        const current: ReadonlySet<OptionBit> | null = options;
        const bits: Set<OptionBit> = new Set(current ?? []);
        for (const item of lower.slice(equals + 1).split(",")) {
          for (const bit of optionBits(item) ?? []) bits.add(bit);
        }
        options = bits;
      }
    } else if ((CLASSES as readonly string[]).includes(name)) {
      classes.add(name as OverrideClass);
    }
  }
  const set = directive !== null;
  return {
    directive,
    listDirective,
    set,
    none: set && none && classes.size === 0,
    all,
    classes,
    options,
    allowsOption(bit) {
      if (templated) return "unknown";
      if (options === null) return "no";
      return options === "any" ? "yes" : fromBoolean(options.has(bit));
    },
    allows(cls) {
      if (templated) return "unknown";
      return fromBoolean(classes.has(cls));
    },
  };
}

export interface OptionsModel {
  /**
   * The `Options` in effect at a node (for a section: inside it), merged in
   * the server's order: the main server, the virtual host, every plain
   * `<Directory>` for the same or a parent directory (shortest path
   * first), then the sections nested around the node.
   *
   *     <Directory "/srv/www">
   *         Options Indexes
   *         AddOutputFilter INCLUDES .shtml     # optionsAt(thisLine).ssi is "no"
   *     </Directory>
   *
   * Sections that may also match the same files (`<Location>`,
   * `<DirectoryMatch>`, a `<Files>` elsewhere) are not merged in; ask
   * `enabledElsewhere` about those.
   */
  optionsAt(node: Node): EffectiveOptions;
  /** The `Options` in effect for a directory of the file system, as seen from one virtual host (null: the main server). */
  optionsForPath(path: string, virtualHost: Section | null): EffectiveOptions;
  /**
   * `Options` lines outside the node's own merge chain that switch `bit` on
   * and may apply to the same requests: lines in `<Files>` or `<If>` nested
   * in the node's `<Directory>`, and in `<Location>`, regex and wildcard
   * sections of the same server. For a node that is not inside a plain
   * `<Directory>`, every other section of the same server counts.
   *
   * In file order. The list is shared by every node of the same place, so
   * it must not be changed. It can be as long as the file has `Options`
   * lines: a rule that only asks whether there is such a line should call
   * `isEnabledElsewhere`.
   */
  enabledElsewhere(node: Node, bit: OptionBit): readonly Directive[];
  /** True when `enabledElsewhere` would not be empty, found without making the list. */
  isEnabledElsewhere(node: Node, bit: OptionBit): boolean;
  /** What `AllowOverride` says for the plain `<Directory>` around the node. Nothing applies outside one. */
  allowOverrideAt(node: Node): AllowOverrideInfo;
  /** What `AllowOverride` says for a directory of the file system. */
  allowOverrideForPath(
    path: string,
    virtualHost: Section | null,
  ): AllowOverrideInfo;
}

/** True when an `Options` line switches the option on. */
const turnsOn = (directive: Directive, bit: OptionBit): boolean =>
  directive.args.some(
    (arg) =>
      !arg.value.startsWith("-") &&
      (optionBits(arg.value)?.includes(bit) ?? false),
  );

/** One layer of a merge, linked to the layers merged before it. */
interface StepLink {
  step: OptionsStep;
  before: StepLink | null;
}

/** The merge so far, up to and including one layer. */
interface Merged {
  state: OptionsState;
  /** False when the state the merge started from is not known and no absolute line replaced it. */
  startKnown: boolean;
  /** False when a line since the last absolute one cannot be trusted. */
  linesKnown: boolean;
  inherited: boolean;
  steps: StepLink | null;
  /** True when sections that may also apply have `Options` lines of their own. */
  othersMayApply: boolean;
}

export function createOptionsModel(scope: ScopeModel): OptionsModel {
  const place = (node: Node): NodeContext =>
    node.type === "section" ? scope.inside(node) : scope.context(node);

  /** The state a section's own `Options` lines build, and whether every word of them is known. */
  const own = (
    section: Section | null,
    start: OptionsState,
  ): {
    state: OptionsState;
    known: boolean;
    directives: readonly Directive[];
  } => {
    const directives = scope.directivesOf(section, "Options");
    let state = start;
    let known = true;
    for (const directive of directives) {
      if (scope.context(directive).live !== "yes") known = false;
      const words: string[] = [];
      for (const arg of directive.args) {
        if (arg.templated || optionBits(arg.value) === null) known = false;
        else words.push(arg.value);
      }
      state = applyOptionWords(state, words);
    }
    return { state, known, directives };
  };

  const hasOptions = (info: DirectoryLikeSection): boolean =>
    scope.directivesOf(info.section, "Options").length > 0;

  /** Adds one layer to a merge. `start` is given for the main server, whose lines edit the default itself. */
  const add = (
    before: Merged,
    section: Section | null,
    start?: OptionsState,
  ): Merged => {
    const layer = own(section, start ?? UNSET_OPTIONS);
    const next: Merged = {
      ...before,
      state: start ? layer.state : mergeOptions(before.state, layer.state),
      steps: {
        step: { scope: section, directives: layer.directives },
        before: before.steps,
      },
    };
    if (layer.state.explicit) {
      next.startKnown = true;
      next.linesKnown = layer.known;
      next.inherited = false;
    } else if (!layer.known) {
      next.linesKnown = false;
    }
    return next;
  };

  type FileKind = "server" | "htaccess";
  /** What was merged so far, kept apart for the two ways a file can be read. */
  const kept: Record<
    FileKind,
    {
      servers: Map<Section | null, Merged>;
      layers: WeakMap<DirectoryLayer, Merged>;
    }
  > = {
    server: { servers: new Map(), layers: new WeakMap() },
    htaccess: { servers: new Map(), layers: new WeakMap() },
  };

  /** The merge of the main server and one virtual host (null: none). */
  const serverLevel = (
    fileKind: FileKind,
    virtualHost: Section | null,
  ): Merged => {
    const { servers } = kept[fileKind];
    let merged = servers.get(virtualHost);
    if (merged) return merged;
    const blank: Merged = {
      state: DEFAULT_OPTIONS,
      // In a .htaccess the starting point is whatever the server config says.
      startKnown: fileKind === "server",
      linesKnown: true,
      inherited: true,
      steps: null,
      othersMayApply: false,
    };
    merged =
      fileKind === "server"
        ? add(blank, null, DEFAULT_OPTIONS)
        : add(blank, null);
    if (virtualHost) merged = add(merged, virtualHost);
    servers.set(virtualHost, merged);
    return merged;
  };

  /** The merge down to one layer of plain directories. A layer belongs to one virtual host. */
  const throughLayers = (
    layer: DirectoryLayer | null,
    virtualHost: Section | null,
    fileKind: FileKind,
  ): Merged => {
    const { layers } = kept[fileKind];
    const todo: DirectoryLayer[] = [];
    let merged: Merged | undefined;
    for (let at = layer; at; at = at.parent) {
      merged = layers.get(at);
      if (merged) break;
      todo.push(at);
    }
    merged ??= serverLevel(fileKind, virtualHost);
    for (let i = todo.length - 1; i >= 0; i--) {
      const at = todo[i]!;
      for (const info of at.sections) merged = add(merged, info.section);
      layers.set(at, merged);
    }
    return merged;
  };

  const coverUnsure = new WeakMap<DirectoryCover, boolean>();
  /** True when a section that may also match the path has `Options` lines. */
  const othersMayApply = (cover: DirectoryCover): boolean => {
    let unsure = coverUnsure.get(cover);
    if (unsure === undefined) {
      unsure = cover.uncertain.some(hasOptions);
      coverUnsure.set(cover, unsure);
    }
    return unsure;
  };

  let plainWithOptions: number | undefined;
  /** How many plain `<Directory>` sections have `Options` lines. */
  const countPlainWithOptions = (): number =>
    (plainWithOptions ??= scope.plainDirectories.filter(hasOptions).length);

  /** The merge for the body of one outermost directory-like section. */
  const outermost = (
    info: DirectoryLikeSection,
    where: NodeContext,
  ): Merged => {
    if (!info.plainDirectory) {
      return add(serverLevel(where.fileKind, where.virtualHost), info.section);
    }
    if (info.path === null) {
      // Any other plain <Directory> may be for the same directory.
      const others = countPlainWithOptions() - (hasOptions(info) ? 1 : 0);
      const merged = add(
        serverLevel(where.fileKind, where.virtualHost),
        info.section,
      );
      return others > 0 ? { ...merged, othersMayApply: true } : merged;
    }
    const cover = scope.directoriesCovering(info.path, where.virtualHost);
    const merged = throughLayers(
      cover.layer,
      where.virtualHost,
      where.fileKind,
    );
    return othersMayApply(cover) ? { ...merged, othersMayApply: true } : merged;
  };

  const inside = new Map<Section | null, Merged>();
  /** The merge for the body of a scope: a directory-like section, a virtual host, or null. */
  const mergedInside = (section: Section | null): Merged => {
    // Climb to a scope whose merge is known, then come back down. A plain
    // loop, since sections can nest thousands deep.
    const todo: Section[] = [];
    let merged: Merged | undefined;
    let at = section;
    for (;;) {
      merged = inside.get(at);
      if (merged) break;
      const where = scope.inside(at);
      if (at === null || scope.section(at).kind !== "directory-like") {
        merged = serverLevel(where.fileKind, where.virtualHost);
        inside.set(at, merged);
        break;
      }
      const info = scope.section(at) as DirectoryLikeSection;
      const around = scope.context(at).scope;
      const nested =
        around !== null && scope.section(around).kind === "directory-like";
      if (!nested) {
        merged = outermost(info, where);
        inside.set(at, merged);
        break;
      }
      todo.push(at);
      at = around;
    }
    for (let i = todo.length - 1; i >= 0; i--) {
      merged = add(merged, todo[i]!);
      inside.set(todo[i]!, merged);
    }
    return merged;
  };

  /** The chains already written out, by their last layer: every merge that ends there shares one list. */
  const chains = new WeakMap<StepLink, readonly OptionsStep[]>();
  const stepsOf = (merged: Merged): readonly OptionsStep[] => {
    if (!merged.steps) return [];
    let steps = chains.get(merged.steps);
    if (!steps) {
      const list: OptionsStep[] = [];
      for (let at: StepLink | null = merged.steps; at; at = at.before) {
        list.push(at.step);
      }
      steps = list.toReversed();
      chains.set(merged.steps, steps);
    }
    return steps;
  };

  const describe = (merged: Merged): EffectiveOptions => {
    const sure = merged.linesKnown && !merged.othersMayApply;
    return describeOptions(
      merged.state,
      sure && merged.startKnown,
      merged.inherited,
      () => stepsOf(merged),
      sure && !merged.startKnown,
    );
  };

  const described = new Map<Section | null, EffectiveOptions>();
  const optionsInside = (section: Section | null): EffectiveOptions => {
    let result = described.get(section);
    if (!result) {
      result = describe(mergedInside(section));
      described.set(section, result);
    }
    return result;
  };

  /** The nearest `AllowOverride` and `AllowOverrideList` lines of a layer chain, kept per layer. */
  const overrides = new WeakMap<
    DirectoryLayer,
    { directive: Directive | null; list: Directive | null }
  >();
  const overrideInfo = new WeakMap<DirectoryLayer, AllowOverrideInfo>();
  const none = describeAllowOverride(null, null);

  const allowOverrideFor = (
    layer: DirectoryLayer | null,
  ): AllowOverrideInfo => {
    if (!layer) return none;
    const known = overrideInfo.get(layer);
    if (known) return known;
    const todo: DirectoryLayer[] = [];
    let found: { directive: Directive | null; list: Directive | null } = {
      directive: null,
      list: null,
    };
    for (let at: DirectoryLayer | null = layer; at; at = at.parent) {
      const above = overrides.get(at);
      if (above) {
        found = above;
        break;
      }
      todo.push(at);
    }
    for (let i = todo.length - 1; i >= 0; i--) {
      const at = todo[i]!;
      let directive: Directive | null = null;
      let list: Directive | null = null;
      for (let j = at.sections.length - 1; j >= 0; j--) {
        const section = at.sections[j]!.section;
        directive ??=
          scope.directivesOf(section, "AllowOverride").at(-1) ?? null;
        list ??=
          scope.directivesOf(section, "AllowOverrideList").at(-1) ?? null;
        if (directive && list) break;
      }
      found = {
        directive: directive ?? found.directive,
        list: list ?? found.list,
      };
      overrides.set(at, found);
    }
    const info = describeAllowOverride(found.directive, found.list);
    overrideInfo.set(layer, info);
    return info;
  };

  const allowOverrideForPath = (
    path: string,
    virtualHost: Section | null,
  ): AllowOverrideInfo =>
    allowOverrideFor(scope.directoriesCovering(path, virtualHost).layer);

  /** The `Options` lines that switch a bit on, sorted by place. */
  const switchedOn = new Map<OptionBit, PlaceIndex<Directive>>();
  const linesSwitchingOn = (bit: OptionBit): PlaceIndex<Directive> => {
    let lines = switchedOn.get(bit);
    if (!lines) {
      lines = scope.placeIndex(
        scope.directives("Options").filter((line) => turnsOn(line, bit)),
        scope.context,
      );
      switchedOn.set(bit, lines);
    }
    return lines;
  };

  /**
   * True for a line outside the merge chain of a place that may apply
   * there. The lines of the chain stand in a place that covers this one
   * ("same" or "enclosing"), so they need no list of their own to be told
   * apart.
   */
  const appliesElsewhere = (line: Directive, where: NodeContext): boolean => {
    const relation = scope.relateContexts(scope.context(line), where);
    return relation === "unknown" || relation === "enclosed";
  };

  /** The answers of `enabledElsewhere` and `isEnabledElsewhere`, by the scope of the place. */
  const elsewhere = new Map<
    Section | null,
    Map<OptionBit, readonly Directive[]>
  >();
  const anyElsewhere = new Map<Section | null, Map<OptionBit, boolean>>();

  const enabledElsewhere = (
    node: Node,
    bit: OptionBit,
  ): readonly Directive[] => {
    const where = place(node);
    let known = elsewhere.get(where.scope);
    if (!known) {
      known = new Map();
      elsewhere.set(where.scope, known);
    }
    let found = known.get(bit);
    if (!found) {
      const on = linesSwitchingOn(bit);
      // A line directly in a plain <Directory> below this place applies to
      // a part of its requests. The other candidates are asked one by one.
      // Lines whose place covers this one are in the merge chain, and
      // lines in another virtual host or in a directory beside this one
      // never apply, so none of those is looked at.
      const lines = on
        .other(where)
        .filter((line) => appliesElsewhere(line, where));
      for (const line of on.below(where)) lines.push(line);
      let sorted = true;
      for (let i = 1; i < lines.length && sorted; i++) {
        sorted =
          lines[i - 1]!.range.start.offset < lines[i]!.range.start.offset;
      }
      if (!sorted) {
        lines.sort((a, b) => a.range.start.offset - b.range.start.offset);
      }
      found = lines;
      known.set(bit, found);
    }
    return found;
  };

  const isEnabledElsewhere = (node: Node, bit: OptionBit): boolean => {
    const where = place(node);
    const listed = elsewhere.get(where.scope)?.get(bit);
    if (listed) return listed.length > 0;
    let known = anyElsewhere.get(where.scope);
    if (!known) {
      known = new Map();
      anyElsewhere.set(where.scope, known);
    }
    let any = known.get(bit);
    if (any === undefined) {
      const on = linesSwitchingOn(bit);
      any =
        on.hasBelow(where) ||
        on.other(where).some((line) => appliesElsewhere(line, where));
      known.set(bit, any);
    }
    return any;
  };

  return {
    optionsAt: (node) => optionsInside(place(node).scope),
    optionsForPath(path, virtualHost) {
      const cover = scope.directoriesCovering(path, virtualHost);
      const merged = throughLayers(cover.layer, virtualHost, "server");
      return describe(
        othersMayApply(cover) ? { ...merged, othersMayApply: true } : merged,
      );
    },
    enabledElsewhere,
    isEnabledElsewhere,
    allowOverrideAt(node) {
      return allowOverrideFor(scope.coverOf(node)?.layer ?? null);
    },
    allowOverrideForPath,
  };
}
