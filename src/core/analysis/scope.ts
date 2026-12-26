/**
 * Indexes over the tree, and the questions rules ask about scope: which
 * directives apply at a node, and how the places of two nodes relate.
 */
import type { Directive, Node, Section } from "../ast.ts";
import {
  type PathRelation,
  directorySegments,
  fixedPart,
  hasWildcard,
  normalizeDirectoryPath,
  pathRelation,
} from "./paths.ts";
import type {
  DirectoryLikeSection,
  NodeContext,
  SectionInfo,
} from "./sections.ts";

/**
 * How the place of one node (A) relates to the place of another (B), for
 * the question "does what A configures apply to the requests B sees?".
 *
 * - "same": the same section, or the same server level.
 * - "enclosing": A's place covers B's: A is at server level of B's server
 *   (the main server covers every virtual host), in a section around B, or
 *   in a `<Directory>` whose path is B's directory or a parent of it.
 * - "enclosed": the other way round. A applies to part of B's requests only.
 * - "sibling": two `<Directory>` sections of which neither contains the other.
 * - "other-virtual-host": A is in a virtual host and B is in another one
 *   or in the main server.
 * - "unknown": it cannot be told from the text, because a `<Location>`,
 *   `<Files>`, `<If>`, `<Proxy>`, regex or wildcard section is involved.
 */
export type ScopeRelation =
  | "same"
  | "enclosing"
  | "enclosed"
  | "sibling"
  | "other-virtual-host"
  | "unknown";

/** Where a directive found by `directivesInScope` stands, seen from the node asked about. */
export type ScopeLevel =
  /** In the node's own section or in a section around it. */
  | "section"
  /** In another plain `<Directory>` whose path is the same directory or a parent of it. */
  | "directory"
  /** At the server level of the node's `<VirtualHost>`. */
  | "virtual-host"
  /** At the top level of the file: the main server, or the directory itself in a `.htaccess`. */
  | "top-level";

export interface ScopedDirective {
  directive: Directive;
  level: ScopeLevel;
  /** The section the directive belongs to; null for the top level. */
  scope: Section | null;
  /** 0 for the nearest layer, counting up outwards. */
  distance: number;
}

/**
 * The plain `<Directory>` sections written for one directory, as one step
 * of the chain that covers a path. The chain is linked from the longest
 * path up to the shortest, so code that needs only the nearest step, or
 * that keeps a result per step, never walks the whole list.
 */
export interface DirectoryLayer {
  /** The directory the sections of this layer are written for. */
  readonly path: string;
  /**
   * The sections for exactly that directory that apply: the main server's
   * first, then the virtual host's, each in file order. Never empty.
   */
  readonly sections: readonly DirectoryLikeSection[];
  /** The layer of the nearest parent directory that has sections; null when there is none. */
  readonly parent: DirectoryLayer | null;
  /** How many sections the layers above this one hold together. */
  readonly sectionsAbove: number;
}

export interface DirectoryCover {
  /** The plain `<Directory>` sections whose path is the given one or a parent, shortest path first. */
  readonly sections: readonly DirectoryLikeSection[];
  /** Plain `<Directory>` sections that may also match: their path has a wildcard or is not known. */
  readonly uncertain: readonly DirectoryLikeSection[];
  /**
   * The same sections as `sections`, as linked layers: the layer of the
   * longest path, with `parent` leading to the shorter ones. Null when no
   * section covers the path. The same path and virtual host always give
   * the same layer objects, so a result can be kept per layer.
   */
  readonly layer: DirectoryLayer | null;
}

/**
 * Things that each stand at a place of the file (lines, or facts read from
 * lines), sorted once so that the ones that matter at a place are found
 * without a look at all the others. Seen from a place, every item is in
 * exactly one of three groups, or in none:
 *
 * - `covering`: its place covers the place asked about for certain. It is
 *   at server level (the main server's or the same virtual host's), or
 *   directly in a plain `<Directory>` for the same directory or a parent.
 *   `relateContexts(item, place)` is "same" or "enclosing".
 * - `below`: it is directly in a plain `<Directory>` for a directory below
 *   that of the place. The relation is "enclosed", or "unknown" when the
 *   place is nested in further sections.
 * - `other`: the relation has to be asked. These are the items in
 *   `<Location>`, `<Files>`, `<If>`, regex and wildcard sections, and
 *   those nested in a section inside a plain `<Directory>` that is not
 *   beside the place.
 *
 * An item in none of them is in another virtual host or in a `<Directory>`
 * beside the place: the relation is "other-virtual-host" or "sibling".
 * Each list is in no fixed order.
 *
 * For a place that is not in a plain `<Directory>` with a known path and
 * no wildcard, `covering` holds the server-level items, `below` is empty
 * and `other` holds the rest.
 */
export interface PlaceIndex<T> {
  covering(where: NodeContext): T[];
  below(where: NodeContext): T[];
  other(where: NodeContext): T[];
  /** True when `below` would not be empty, found without making the list. */
  hasBelow(where: NodeContext): boolean;
  /** The three groups in one list. */
  near(where: NodeContext): T[];
}

export interface ScopeModel {
  /** Where the node stands. */
  context(node: Node): NodeContext;
  /** What the children of a section see; pass null for the top level. */
  inside(section: Section | null): NodeContext;
  /** What a section is. */
  section(section: Section): SectionInfo;
  /**
   * Every directive with one of the names (any case) that the server reads,
   * in file order. Lines inside a `<Macro>` body, a raw body or a
   * conditional that is known to be false are left out.
   */
  directives(...names: string[]): readonly Directive[];
  /** The same, with the left-out lines included. */
  everyDirective(...names: string[]): readonly Directive[];
  /** Every section with one of the names that the server reads, in file order. */
  sectionsNamed(...names: string[]): readonly Section[];
  /**
   * The directives that belong to one scope: directly in the section, or
   * in conditionals, `<Limit>` and `<Require*>` containers inside it, but
   * not in nested directory-like sections. Pass null for the top level.
   */
  directivesOf(scope: Section | null, ...names: string[]): readonly Directive[];
  /**
   * The directives with one of the names that apply at `node`, nearest
   * first: the node's own section, the sections around it, plain
   * `<Directory>` sections for the same or a parent directory, the server
   * level of its virtual host, and the main server level. Within one layer
   * the last line comes first, since a later line overrides an earlier one.
   *
   *     // Is the rewrite engine on where this rule stands?
   *     const nearest = model.directivesInScope(rule, "RewriteEngine")[0];
   *
   * For a section, the directives that apply inside it are meant.
   *
   * Sections that may or may not apply (`<Location>`, `<Files>`, regex and
   * wildcard sections elsewhere in the file) are not searched; see
   * `directivesMaybeInScope`.
   */
  directivesInScope(node: Node, ...names: string[]): ScopedDirective[];
  /**
   * The entries of `directivesInScope` one at a time, nearest first. The
   * list can be as long as the file is deep, so a rule that stops at the
   * first entry that settles its question should loop over this: nothing
   * past that entry is looked up. Layers without a line of these names
   * cost nothing.
   *
   *     for (const found of model.scope.eachInScope(rule, "RewriteEngine")) {
   *       if (decides(found)) break;
   *     }
   */
  eachInScope(
    node: Node,
    ...names: string[]
  ): IterableIterator<ScopedDirective>;
  /**
   * The first entry of `directivesInScope`, without building the list:
   * the nearest line with one of the names that applies at `node`.
   * Undefined when there is none.
   */
  nearestInScope(node: Node, ...names: string[]): ScopedDirective | undefined;
  /**
   * The directives with one of the names in sections that could apply to
   * the same requests as `node` but cannot be proven to: sections whose
   * relation to the node is "unknown". In file order. The list is shared
   * by every node of the same place, so it must not be changed.
   */
  directivesMaybeInScope(node: Node, ...names: string[]): readonly Directive[];
  /**
   * How the place of `a` relates to the place of `b`. See `ScopeRelation`.
   * For a section the place is its body.
   *
   *     <Directory "/srv/www">        # a: a Header line here
   *     <Directory "/srv/www/app">    # b: a Header line here
   *     // scopeRelation(a, b) is "enclosing", scopeRelation(b, a) is "enclosed"
   */
  scopeRelation(a: Node, b: Node): ScopeRelation;
  /** The same for two contexts, as `context` and `inside` give them. */
  relateContexts(a: NodeContext, b: NodeContext): ScopeRelation;
  /**
   * The directives with one of the names that the server reads and that
   * stand in one virtual host, in file order; null asks for those outside
   * every virtual host. A rule that compares lines host by host need not
   * filter the whole list for each host.
   */
  directivesInHost(
    virtualHost: Section | null,
    ...names: string[]
  ): readonly Directive[];
  /**
   * The lines of `directivesInHost` without those that stand in a plain
   * `<Directory>` beside the place: one that is neither the directory of
   * the place nor above it nor below it. `relateContexts` gives "sibling"
   * for every line that is left out. In no fixed order.
   *
   * With it a rule that looks for lines that may apply at a place does not
   * compare the place with every other section of the file.
   */
  directivesNear(
    where: NodeContext,
    virtualHost: Section | null,
    ...names: string[]
  ): readonly Directive[];
  /**
   * Sorts things by the place each stands at. See `PlaceIndex`.
   *
   *     const index = scope.placeIndex(setters, (setter) => setter.context);
   *     index.near(reader.context)   // the setters that may reach the reader
   */
  placeIndex<T>(
    items: readonly T[],
    contextOf: (item: T) => NodeContext,
  ): PlaceIndex<T>;
  /**
   * The plain `<Directory>` sections that cover a file-system path, as seen
   * from one virtual host (null for the main server). Main-server sections
   * apply in every virtual host too.
   */
  directoriesCovering(
    path: string,
    virtualHost: Section | null,
  ): DirectoryCover;
  /**
   * The same for the place of a node: the plain `<Directory>` sections for
   * the directory of the outermost section around it, that section
   * included. Null when the node is not inside a plain `<Directory>` with
   * a known path.
   */
  coverOf(node: Node): DirectoryCover | null;
  /** Every node of the file, parents before children, in the order written. */
  readonly nodes: readonly Node[];
  /** Every plain `<Directory>` section the server reads. */
  readonly plainDirectories: readonly DirectoryLikeSection[];
  /** Every section the server reads that matches with a regular expression (`<DirectoryMatch>`, `<Files ~>` ...). */
  readonly regexSections: readonly DirectoryLikeSection[];
}

const lowerAll = (names: readonly string[]): string[] =>
  names.map((name) => name.toLowerCase());

const push = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

const NONE: readonly never[] = [];

/** The merged lists already made for a map, by the names asked for. */
const merged = new WeakMap<object, Map<string, readonly Node[]>>();

const collect = <T extends Node>(
  map: ReadonlyMap<string, T[]>,
  names: readonly string[],
): readonly T[] => {
  if (names.length === 1) return map.get(names[0]!.toLowerCase()) ?? NONE;
  const lower = lowerAll(names);
  const key = lower.join("\n");
  let known = merged.get(map);
  if (!known) {
    known = new Map();
    merged.set(map, known);
  }
  let found = known.get(key) as readonly T[] | undefined;
  if (!found) {
    // A name given twice must not give its lines twice.
    found = [...new Set(lower)]
      .flatMap((name) => map.get(name) ?? [])
      .toSorted((a, b) => a.range.start.offset - b.range.start.offset);
    known.set(key, found);
  }
  return found;
};

const inFileOrder = (a: Directive, b: Directive): number =>
  a.range.start.offset - b.range.start.offset;

const byOffset = (a: DirectoryLikeSection, b: DirectoryLikeSection): number =>
  a.section.range.start.offset - b.section.range.start.offset;

/** One directory of the index of plain `<Directory>` paths. */
interface PathNode {
  parent: PathNode | null;
  children: Map<string, PathNode>;
  /** The sections written for exactly this directory, by virtual host (null: the main server), in file order. */
  sections: Map<Section | null, DirectoryLikeSection[]> | null;
  /** The wildcard sections whose fixed part is this directory, by virtual host. */
  wildcards: Map<Section | null, DirectoryLikeSection[]> | null;
  /** The nearest directory above this one that has wildcard sections. Undefined until asked for. */
  wildAbove?: PathNode | null;
  /** The layer at or above this directory, by virtual host. */
  layers: Map<Section | null, DirectoryLayer | null> | null;
  /**
   * Numbers from one walk over the index: a directory contains another
   * exactly when the other's `enter` lies from its own `enter` to its
   * own `exit`.
   */
  enter: number;
  exit: number;
}

const newPathNode = (parent: PathNode | null): PathNode => ({
  parent,
  children: new Map(),
  sections: null,
  wildcards: null,
  layers: null,
  enter: 0,
  exit: 0,
});

/** True when the first directory of the index is the second or contains it. */
const holds = (parent: PathNode, child: PathNode): boolean =>
  parent.enter <= child.enter && child.enter <= parent.exit;

/** Where a plain `<Directory>` section stands in the path index. */
interface Located {
  /** The directory of the path, or of the fixed part in front of a wildcard. */
  node: PathNode;
  wild: boolean;
}

/** The sections of one map entry for a virtual host: the main server's, then the host's own. */
const forServer = (
  map: Map<Section | null, DirectoryLikeSection[]> | null,
  virtualHost: Section | null,
): readonly DirectoryLikeSection[] => {
  if (!map) return NONE;
  const main = map.get(null) ?? NONE;
  const own = virtualHost ? (map.get(virtualHost) ?? NONE) : NONE;
  if (own.length === 0) return main;
  return main.length === 0 ? own : [...main, ...own];
};

/** A cover whose list of sections is only written out when it is asked for. */
function makeCover(
  layer: DirectoryLayer | null,
  uncertain: readonly DirectoryLikeSection[],
): DirectoryCover {
  let sections: readonly DirectoryLikeSection[] | undefined;
  return {
    layer,
    uncertain,
    get sections() {
      if (!sections) {
        const layers: DirectoryLayer[] = [];
        for (let at = layer; at; at = at.parent) layers.push(at);
        sections = layers.toReversed().flatMap((entry) => entry.sections);
      }
      return sections;
    },
  };
}

/** True when a section of virtual host `from` (null: main server) also applies in `to`. */
const serverCovers = (from: Section | null, to: Section | null): boolean =>
  from === null || from === to;

const relateContexts = (
  first: NodeContext,
  second: NodeContext,
  relatePaths: (
    a: DirectoryLikeSection,
    b: DirectoryLikeSection,
  ) => PathRelation = (a, b) => pathRelation(a.path!, b.path!),
): ScopeRelation => {
  if (first.virtualHost && first.virtualHost !== second.virtualHost) {
    return "other-virtual-host";
  }
  const chainA = first.directories;
  const chainB = second.directories;
  if (chainA.length === 0) {
    return chainB.length === 0 && first.virtualHost === second.virtualHost
      ? "same"
      : "enclosing";
  }
  const innerA = chainA[chainA.length - 1]!;
  const innerB = chainB[chainB.length - 1];
  if (innerB && innerA.section === innerB.section) return "same";
  if (chainB.some((info) => info.section === innerA.section))
    return "enclosing";
  const topA = chainA[0]!;
  const topB = chainB[0];
  if (!topA.plainDirectory || topA.path === null) return "unknown";
  if (topB === undefined) {
    return chainA.length === 1 ? "enclosed" : "unknown";
  }
  // The setter's section is nested in the reader's.
  if (chainA.some((info) => info.section === innerB!.section)) {
    return "enclosed";
  }
  if (!topB.plainDirectory || topB.path === null) return "unknown";
  const relation = relatePaths(topA, topB);
  if (relation === "unrelated") return "sibling";
  if (relation === "unknown" || chainA.length > 1) return "unknown";
  if (relation === "same") return chainB.length === 1 ? "same" : "enclosing";
  if (relation === "ancestor") return "enclosing";
  return chainB.length === 1 ? "enclosed" : "unknown";
};

/** The layer at or above a directory of the index, for one virtual host. */
const layerAt = (
  start: PathNode,
  virtualHost: Section | null,
): DirectoryLayer | null => {
  // Walk up to a directory whose answer is known, then fill in on the way back down.
  const todo: PathNode[] = [];
  let at: PathNode | null = start;
  let layer: DirectoryLayer | null = null;
  while (at) {
    const known = at.layers?.get(virtualHost);
    if (known !== undefined) {
      layer = known;
      break;
    }
    todo.push(at);
    at = at.parent;
  }
  for (let i = todo.length - 1; i >= 0; i--) {
    const node = todo[i]!;
    const own = forServer(node.sections, virtualHost);
    if (own.length > 0) {
      layer = {
        path: own[0]!.path!,
        sections: own,
        parent: layer,
        sectionsAbove: layer ? layer.sectionsAbove + layer.sections.length : 0,
      };
    }
    (node.layers ??= new Map()).set(virtualHost, layer);
  }
  return layer;
};

/** The nearest directory with wildcard sections, starting at `node` itself. */
const wildFrom = (node: PathNode | null): PathNode | null => {
  const todo: PathNode[] = [];
  let at = node;
  let found: PathNode | null = null;
  while (at) {
    if (at.wildcards) {
      found = at;
      break;
    }
    if (at.wildAbove !== undefined) {
      found = at.wildAbove;
      break;
    }
    todo.push(at);
    at = at.parent;
  }
  for (const passed of todo) passed.wildAbove = found;
  return found;
};

/** The first index of the sorted numbers that holds `limit` or more. */
const firstAtLeast = (sorted: readonly number[], limit: number): number => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle]! < limit) low = middle + 1;
    else high = middle;
  }
  return low;
};

/** Items in plain `<Directory>` sections of the path index, sorted by directory. */
interface Run<T> {
  /** The items, by the `enter` number of their directory; file order within one directory. */
  items: T[];
  /** The `enter` number of each item. */
  enters: number[];
  /** Where the items of one directory start and end in `items`. */
  runs: Map<PathNode, [start: number, end: number]>;
  /** The nearest directory above one that has items here; filled in as it is asked. */
  above: Map<PathNode, PathNode | null>;
}

/** The items of one virtual host (null: the main server), by the kind of place. */
interface Bucket<T> {
  /** At server level: no directory-like section around them. */
  level: T[];
  /** In a section, but not in a plain `<Directory>` of the path index. */
  loose: T[];
  /** Directly in a plain `<Directory>` of the path index. */
  shallow: Run<T>;
  /** In such a `<Directory>`, inside further sections. */
  deep: Run<T>;
}

const makeRun = <T>(placed: { item: T; node: PathNode }[]): Run<T> => {
  // The sort is stable: items of one directory stay in the order given.
  placed.sort((a, b) => a.node.enter - b.node.enter);
  const runs: Run<T>["runs"] = new Map();
  for (const [at, entry] of placed.entries()) {
    const run = runs.get(entry.node);
    if (run) run[1] = at + 1;
    else runs.set(entry.node, [at, at + 1]);
  }
  return {
    items: placed.map((entry) => entry.item),
    enters: placed.map((entry) => entry.node.enter),
    runs,
    above: new Map(),
  };
};

/** The nearest directory above `node` that has items in the run. */
const aboveWith = <T>(run: Run<T>, node: PathNode): PathNode | null => {
  const todo: PathNode[] = [node];
  let found: PathNode | null = null;
  for (let at = node.parent; at; at = at.parent) {
    if (run.runs.has(at)) {
      found = at;
      break;
    }
    const known = run.above.get(at);
    if (known !== undefined) {
      found = known;
      break;
    }
    todo.push(at);
  }
  for (const passed of todo) run.above.set(passed, found);
  return found;
};

const pushSlice = <T>(
  run: Run<T>,
  start: number,
  end: number,
  out: T[],
): void => {
  for (let i = start; i < end; i++) out.push(run.items[i]!);
};

/** Adds the items of the directories above `node`. */
const pushAbove = <T>(run: Run<T>, node: PathNode, out: T[]): void => {
  if (run.items.length === 0) return;
  let at = run.above.get(node);
  if (at === undefined) at = aboveWith(run, node);
  while (at) {
    const [start, end] = run.runs.get(at)!;
    pushSlice(run, start, end, out);
    let next = run.above.get(at);
    if (next === undefined) next = aboveWith(run, at);
    at = next;
  }
};

/** Adds the items of `node` itself. */
const pushAt = <T>(run: Run<T>, node: PathNode, out: T[]): void => {
  const own = run.runs.get(node);
  if (own) pushSlice(run, own[0], own[1], out);
};

/** Where the items of the directories below `node` start and end. */
const belowRange = <T>(run: Run<T>, node: PathNode): [number, number] => [
  firstAtLeast(run.enters, node.enter + 1),
  firstAtLeast(run.enters, node.exit + 1),
];

const pushBelow = <T>(run: Run<T>, node: PathNode, out: T[]): void => {
  if (run.items.length === 0) return;
  const [start, end] = belowRange(run, node);
  pushSlice(run, start, end, out);
};

const pushAll = <T>(from: readonly T[], out: T[]): void => {
  for (const item of from) out.push(item);
};

/**
 * Builds the scope queries. `nodes` is every node of the file in file
 * order; `sections` and `inner` come from the pass that read the file.
 */
export function createScopeModel(
  nodes: readonly Node[],
  sections: ReadonlyMap<Section, SectionInfo>,
  inner: ReadonlyMap<Section | null, NodeContext>,
): ScopeModel {
  const context = (node: Node): NodeContext => inner.get(node.parent)!;
  const inside = (section: Section | null): NodeContext => inner.get(section)!;
  /** For a section its body is meant; for anything else where it stands. */
  const place = (node: Node): NodeContext =>
    node.type === "section" ? inside(node) : context(node);

  interface Index {
    all: Map<string, Directive[]>;
    live: Map<string, Directive[]>;
    liveSections: Map<string, Section[]>;
    byScope: Map<Section | null, Map<string, Directive[]>>;
    plainDirectories: DirectoryLikeSection[];
    regexSections: DirectoryLikeSection[];
    /** The index of plain `<Directory>` paths without a wildcard. */
    root: PathNode;
    /** Plain sections whose path is not known, by virtual host. */
    pathless: Map<Section | null, DirectoryLikeSection[]>;
    /** Plain sections that fit no index: an empty path, or a wildcard with nothing fixed in front. */
    odd: DirectoryLikeSection[];
    /** True when a plain section has a wildcard path. */
    hasWildcards: boolean;
    /** Where each plain section with a path stands in `root`. */
    located: Map<DirectoryLikeSection, Located>;
    /** The live directives of each name, by the virtual host they stand in. */
    byHost: Map<string, Map<Section | null, Directive[]>>;
  }
  let index: Index | undefined;

  const build = (): Index => {
    const built: Index = {
      all: new Map(),
      live: new Map(),
      liveSections: new Map(),
      byScope: new Map(),
      plainDirectories: [],
      regexSections: [],
      root: newPathNode(null),
      pathless: new Map(),
      odd: [],
      hasWildcards: false,
      located: new Map(),
      byHost: new Map(),
    };
    /** The directory of the index for a path, made when it is not there yet. */
    const pathNode = (segments: readonly string[]): PathNode => {
      let at = built.root;
      for (const segment of segments) {
        let next = at.children.get(segment);
        if (!next) {
          next = newPathNode(at);
          at.children.set(segment, next);
        }
        at = next;
      }
      return at;
    };
    const file = (info: DirectoryLikeSection, server: Section | null): void => {
      if (info.path === null) {
        push(built.pathless, server, info);
        return;
      }
      // Asked of the path the server sees, as `pathRelation` does.
      const wild = hasWildcard(info.path);
      const segments = directorySegments(
        wild ? fixedPart(info.path) : info.path,
      );
      if (segments === null) {
        built.odd.push(info);
        return;
      }
      const at = pathNode(segments);
      built.located.set(info, { node: at, wild });
      if (wild) {
        built.hasWildcards = true;
        push((at.wildcards ??= new Map()), server, info);
      } else {
        push((at.sections ??= new Map()), server, info);
      }
    };
    for (const node of nodes) {
      if (node.type !== "directive" && node.type !== "section") continue;
      const where = context(node);
      const lower = node.name.toLowerCase();
      if (node.type === "section") {
        if (!where.checked) continue;
        push(built.liveSections, lower, node);
        const info = sections.get(node)!;
        if (info.kind === "directory-like") {
          if (info.plainDirectory) {
            built.plainDirectories.push(info);
            file(info, where.virtualHost);
          }
          if (info.regex) built.regexSections.push(info);
        }
        continue;
      }
      push(built.all, lower, node);
      if (!where.checked) continue;
      push(built.live, lower, node);
      let scoped = built.byScope.get(where.scope);
      if (!scoped) {
        scoped = new Map();
        built.byScope.set(where.scope, scoped);
      }
      push(scoped, lower, node);
      let hosts = built.byHost.get(lower);
      if (!hosts) {
        hosts = new Map();
        built.byHost.set(lower, hosts);
      }
      push(hosts, where.virtualHost, node);
    }
    // Number the directories, parents before children, without recursion:
    // a path can be thousands of directories deep.
    let count = 0;
    const open: PathNode[] = [built.root];
    const order: PathNode[] = [];
    for (let at = open.pop(); at; at = open.pop()) {
      at.enter = count++;
      order.push(at);
      for (const child of at.children.values()) open.push(child);
    }
    // A directory's last number is the highest one below it.
    for (let i = order.length - 1; i >= 0; i--) {
      const at = order[i]!;
      at.exit = Math.max(at.exit, at.enter);
      if (at.parent) at.parent.exit = Math.max(at.parent.exit, at.exit);
    }
    return built;
  };
  const getIndex = (): Index => (index ??= build());

  const directivesOf = (
    scope: Section | null,
    ...names: string[]
  ): readonly Directive[] => {
    const scoped = getIndex().byScope.get(scope);
    return scoped ? collect(scoped, names) : [];
  };

  /** The sections of unknown reach for a plain path: no known path, or a wildcard under a parent directory. */
  const uncertainFor = (
    path: string,
    above: PathNode | null,
    virtualHost: Section | null,
  ): readonly DirectoryLikeSection[] => {
    const built = getIndex();
    const found: DirectoryLikeSection[] = [
      ...forServer(built.pathless, virtualHost),
    ];
    if (built.hasWildcards) {
      for (let at = wildFrom(above); at; at = wildFrom(at.parent)) {
        found.push(...forServer(at.wildcards, virtualHost));
      }
    }
    for (const info of built.odd) {
      if (!serverCovers(context(info.section).virtualHost, virtualHost)) {
        continue;
      }
      if (pathRelation(info.path!, path) === "unknown") found.push(info);
    }
    return found.length > 1 ? found.toSorted(byOffset) : found;
  };

  /** Main-server sections sort before those of a virtual host. */
  const rank = (info: DirectoryLikeSection): number =>
    context(info.section).virtualHost ? 1 : 0;

  /** The slow way, for a path the index cannot answer: compare with every plain section. */
  const scanCover = (
    path: string,
    virtualHost: Section | null,
  ): DirectoryCover => {
    const covering: DirectoryLikeSection[] = [];
    const uncertain: DirectoryLikeSection[] = [];
    for (const info of getIndex().plainDirectories) {
      const server = context(info.section).virtualHost;
      if (!serverCovers(server, virtualHost)) continue;
      if (info.path === null) {
        uncertain.push(info);
        continue;
      }
      const relation = pathRelation(info.path, path);
      if (relation === "same" || relation === "ancestor") covering.push(info);
      else if (relation === "unknown") uncertain.push(info);
    }
    // Shortest path first, the main server's sections before a virtual
    // host's of the same path, then file order (the sort is stable).
    covering.sort(
      (a, b) => a.path!.length - b.path!.length || rank(a) - rank(b),
    );
    let layer: DirectoryLayer | null = null;
    let count = 0;
    for (let i = 0; i < covering.length;) {
      let end = i + 1;
      while (
        end < covering.length &&
        covering[end]!.path === covering[i]!.path
      ) {
        end++;
      }
      layer = {
        path: covering[i]!.path!,
        sections: covering.slice(i, end),
        parent: layer,
        sectionsAbove: count,
      };
      count += end - i;
      i = end;
    }
    return makeCover(layer, uncertain);
  };

  const covers = new Map<Section | null, Map<string, DirectoryCover>>();

  const directoriesCovering = (
    path: string,
    virtualHost: Section | null,
  ): DirectoryCover => {
    let known = covers.get(virtualHost);
    if (!known) {
      known = new Map();
      covers.set(virtualHost, known);
    }
    let cover = known.get(path);
    if (cover) return cover;
    const segments = hasWildcard(path) ? null : directorySegments(path);
    if (segments === null) {
      cover = scanCover(path, virtualHost);
    } else {
      // The deepest directory of the index on the way to the path.
      let at = getIndex().root;
      let depth = 0;
      for (; depth < segments.length; depth++) {
        const next = at.children.get(segments[depth]!);
        if (!next) break;
        at = next;
      }
      const exact = depth === segments.length;
      cover = makeCover(
        layerAt(at, virtualHost),
        // A wildcard section may match when its fixed part is a parent of the path.
        uncertainFor(path, exact ? at.parent : at, virtualHost),
      );
    }
    known.set(path, cover);
    return cover;
  };

  const coverOf = (node: Node): DirectoryCover | null => {
    const where = place(node);
    const outermost = where.directories[0];
    if (!outermost?.plainDirectory || outermost.path === null) return null;
    return directoriesCovering(outermost.path, where.virtualHost);
  };

  /**
   * For a set of names: the nearest layer at or above a layer that has a
   * line with one of them. Kept per layer, so a walk up a long chain of
   * directories steps only on the layers that have something to give.
   */
  const layersWith = new Map<
    string,
    WeakMap<DirectoryLayer, DirectoryLayer | null>
  >();
  const layerWith = (
    key: string,
    names: string[],
    start: DirectoryLayer | null,
  ): DirectoryLayer | null => {
    if (!start) return null;
    let known = layersWith.get(key);
    if (!known) {
      known = new WeakMap();
      layersWith.set(key, known);
    }
    const todo: DirectoryLayer[] = [];
    let found: DirectoryLayer | null = null;
    for (let at: DirectoryLayer | null = start; at; at = at.parent) {
      const above = known.get(at);
      if (above !== undefined) {
        found = above;
        break;
      }
      const has = at.sections.some(
        (info) => directivesOf(info.section, ...names).length > 0,
      );
      if (has) {
        known.set(at, at);
        found = at;
        break;
      }
      todo.push(at);
    }
    for (const passed of todo) known.set(passed, found);
    return found;
  };

  /** The lines of one layer of `directivesInScope`, in file order. Never empty. */
  interface ScopeLayer {
    scope: Section | null;
    level: ScopeLevel;
    distance: number;
    lines: readonly Directive[];
  }

  /**
   * The layers that `directivesInScope` lists, nearest first, without
   * those that have no line with one of the names.
   */
  function* layersInScope(
    node: Node,
    names: string[],
  ): Generator<ScopeLayer, void, undefined> {
    const where = place(node);
    let distance = 0;
    const chain = where.directories;
    for (let i = chain.length - 1; i >= 0; i--, distance++) {
      const scope = chain[i]!.section;
      const lines = directivesOf(scope, ...names);
      if (lines.length > 0) yield { scope, level: "section", distance, lines };
    }
    const outermost = chain[0];
    if (outermost?.plainDirectory && outermost.path !== null) {
      // The other plain <Directory> sections for the same directory or a
      // parent, the longest path first. The node's own section is among
      // those of the longest path and was listed above.
      const top = directoriesCovering(outermost.path, where.virtualHost).layer;
      if (top) {
        const key = lowerAll(names).join("\n");
        const total = top.sectionsAbove + top.sections.length;
        const own = top.sections.findIndex(
          (info) => info.section === outermost.section,
        );
        for (
          let at = layerWith(key, names, top);
          at;
          at = layerWith(key, names, at.parent)
        ) {
          const last = at.sections.length - 1;
          // How many sections the layers of longer paths hold.
          const longer = total - (at.sectionsAbove + at.sections.length);
          for (let i = last; i >= 0; i--) {
            if (at === top && i === own) continue;
            const scope = at.sections[i]!.section;
            const lines = directivesOf(scope, ...names);
            if (lines.length === 0) continue;
            // The node's own section is passed over, so it does not count.
            const passedOwn = own !== -1 && (at !== top || own > i);
            yield {
              scope,
              level: "directory",
              distance: distance + longer + (last - i) - (passedOwn ? 1 : 0),
              lines,
            };
          }
        }
        distance += total - (own === -1 ? 0 : 1);
      }
    }
    if (chain.length === 0 && where.scope === where.providerAlias?.section) {
      const lines = directivesOf(where.scope, ...names);
      if (lines.length > 0) {
        yield { scope: where.scope, level: "section", distance, lines };
      }
      distance++;
    }
    if (where.virtualHost) {
      const scope = where.virtualHost;
      const lines = directivesOf(scope, ...names);
      if (lines.length > 0) {
        yield { scope, level: "virtual-host", distance, lines };
      }
      distance++;
    }
    const lines = directivesOf(null, ...names);
    if (lines.length > 0) {
      yield { scope: null, level: "top-level", distance, lines };
    }
  }

  function* eachInScope(
    node: Node,
    ...names: string[]
  ): Generator<ScopedDirective, void, undefined> {
    for (const { scope, level, distance, lines } of layersInScope(
      node,
      names,
    )) {
      // Within one layer the last line comes first.
      for (let i = lines.length - 1; i >= 0; i--) {
        yield { directive: lines[i]!, level, scope, distance };
      }
    }
  }

  const directivesInScope = (
    node: Node,
    ...names: string[]
  ): ScopedDirective[] => {
    const found: ScopedDirective[] = [];
    for (const { scope, level, distance, lines } of layersInScope(
      node,
      names,
    )) {
      for (let i = lines.length - 1; i >= 0; i--) {
        found.push({ directive: lines[i]!, level, scope, distance });
      }
    }
    return found;
  };

  const nearestInScope = (
    node: Node,
    ...names: string[]
  ): ScopedDirective | undefined => {
    for (const { scope, level, distance, lines } of layersInScope(
      node,
      names,
    )) {
      return { directive: lines.at(-1)!, level, scope, distance };
    }
    return undefined;
  };

  /**
   * `pathRelation` for the paths of two plain sections, answered from the
   * index, so the cost does not grow with the length of the paths.
   */
  const relatePaths = (
    a: DirectoryLikeSection,
    b: DirectoryLikeSection,
  ): PathRelation => {
    const { located } = getIndex();
    const first = located.get(a);
    const second = located.get(b);
    if (!first || !second) return pathRelation(a.path!, b.path!);
    if (first.node === second.node && first.wild === second.wild) {
      if (!first.wild) return "same";
      if (normalizeDirectoryPath(a.path!) === normalizeDirectoryPath(b.path!)) {
        return "same";
      }
    }
    const down = holds(first.node, second.node);
    const up = holds(second.node, first.node);
    if (!down && !up) return "unrelated";
    if (!first.wild && !second.wild) return down ? "ancestor" : "descendant";
    if (!first.wild && down) return "ancestor";
    if (!second.wild && up) return "descendant";
    return "unknown";
  };

  const relate = (first: NodeContext, second: NodeContext): ScopeRelation =>
    relateContexts(first, second, relatePaths);

  const scopeRelation = (a: Node, b: Node): ScopeRelation =>
    relate(place(a), place(b));

  const hostLines = new Map<
    string,
    Map<Section | null, readonly Directive[]>
  >();
  const directivesInHost = (
    virtualHost: Section | null,
    ...names: string[]
  ): readonly Directive[] => {
    const lower = lowerAll(names);
    const key = lower.join("\n");
    let hosts = hostLines.get(key);
    if (!hosts) {
      hosts = new Map();
      hostLines.set(key, hosts);
    }
    let lines = hosts.get(virtualHost);
    if (!lines) {
      const { byHost } = getIndex();
      const lists = [...new Set(lower)]
        .map((name) => byHost.get(name)?.get(virtualHost))
        .filter((list) => list !== undefined);
      lines =
        lists.length === 0
          ? NONE
          : lists.length === 1
            ? lists[0]!
            : lists.flat().toSorted(inFileOrder);
      hosts.set(virtualHost, lines);
    }
    return lines;
  };

  /** The directory of the path index a place lies in; null when it lies in none. */
  const spotOf = (where: NodeContext): PathNode | null => {
    const top = where.directories[0];
    const spot = top?.plainDirectory ? getIndex().located.get(top) : undefined;
    return spot && !spot.wild ? spot.node : null;
  };

  /** Sorts items into one bucket per virtual host. */
  const bucketsOf = <T>(
    items: readonly T[],
    contextOf: (item: T) => NodeContext,
  ): Map<Section | null, Bucket<T>> => {
    const { located } = getIndex();
    interface Sorted {
      level: T[];
      loose: T[];
      shallow: { item: T; node: PathNode }[];
      deep: { item: T; node: PathNode }[];
    }
    const sorted = new Map<Section | null, Sorted>();
    for (const item of items) {
      const where = contextOf(item);
      let host = sorted.get(where.virtualHost);
      if (!host) {
        host = { level: [], loose: [], shallow: [], deep: [] };
        sorted.set(where.virtualHost, host);
      }
      const chain = where.directories;
      const top = chain[0];
      if (!top) {
        host.level.push(item);
        continue;
      }
      const spot = top.plainDirectory ? located.get(top) : undefined;
      if (!spot || spot.wild) host.loose.push(item);
      else if (chain.length === 1) host.shallow.push({ item, node: spot.node });
      else host.deep.push({ item, node: spot.node });
    }
    const buckets = new Map<Section | null, Bucket<T>>();
    for (const [host, lists] of sorted) {
      buckets.set(host, {
        level: lists.level,
        loose: lists.loose,
        shallow: makeRun(lists.shallow),
        deep: makeRun(lists.deep),
      });
    }
    return buckets;
  };

  // The three groups of `PlaceIndex`, for one bucket.
  const addCovering = <T>(
    bucket: Bucket<T>,
    spot: PathNode | null,
    out: T[],
  ) => {
    pushAll(bucket.level, out);
    if (!spot) return;
    pushAbove(bucket.shallow, spot, out);
    pushAt(bucket.shallow, spot, out);
  };
  const addBelow = <T>(bucket: Bucket<T>, spot: PathNode | null, out: T[]) => {
    if (spot) pushBelow(bucket.shallow, spot, out);
  };
  const addOther = <T>(bucket: Bucket<T>, spot: PathNode | null, out: T[]) => {
    pushAll(bucket.loose, out);
    if (!spot) {
      pushAll(bucket.shallow.items, out);
      pushAll(bucket.deep.items, out);
      return;
    }
    pushAbove(bucket.deep, spot, out);
    pushAt(bucket.deep, spot, out);
    pushBelow(bucket.deep, spot, out);
  };

  const placeIndex = <T>(
    items: readonly T[],
    contextOf: (item: T) => NodeContext,
  ): PlaceIndex<T> => {
    let buckets: Map<Section | null, Bucket<T>> | undefined;
    /** Runs `add` for the main server's bucket and for that of the place's virtual host. */
    const gather = (
      where: NodeContext,
      add: (bucket: Bucket<T>, spot: PathNode | null, out: T[]) => void,
    ): T[] => {
      buckets ??= bucketsOf(items, contextOf);
      const out: T[] = [];
      const spot = spotOf(where);
      const main = buckets.get(null);
      if (main) add(main, spot, out);
      const own = where.virtualHost && buckets.get(where.virtualHost);
      if (own) add(own, spot, out);
      return out;
    };
    return {
      covering: (where) => gather(where, addCovering),
      below: (where) => gather(where, addBelow),
      other: (where) => gather(where, addOther),
      hasBelow(where) {
        buckets ??= bucketsOf(items, contextOf);
        const spot = spotOf(where);
        if (!spot) return false;
        for (const host of [null, where.virtualHost]) {
          const run = buckets.get(host)?.shallow;
          if (!run || run.items.length === 0) continue;
          const [start, end] = belowRange(run, spot);
          if (end > start) return true;
          if (host === where.virtualHost) break;
        }
        return false;
      },
      near: (where) =>
        gather(where, (bucket, spot, out) => {
          addCovering(bucket, spot, out);
          addBelow(bucket, spot, out);
          addOther(bucket, spot, out);
        }),
    };
  };

  /** The live lines with some names, sorted by place. */
  const lineBuckets = new Map<string, Map<Section | null, Bucket<Directive>>>();
  const bucketsFor = (
    names: string[],
  ): Map<Section | null, Bucket<Directive>> => {
    const key = lowerAll(names).join("\n");
    let buckets = lineBuckets.get(key);
    if (!buckets) {
      buckets = bucketsOf(collect(getIndex().live, names), context);
      lineBuckets.set(key, buckets);
    }
    return buckets;
  };

  const directivesNear = (
    where: NodeContext,
    virtualHost: Section | null,
    ...names: string[]
  ): readonly Directive[] => {
    const spot = spotOf(where);
    if (!spot) return directivesInHost(virtualHost, ...names);
    const bucket = bucketsFor(names).get(virtualHost);
    if (!bucket) return NONE;
    const found: Directive[] = [];
    addCovering(bucket, spot, found);
    addBelow(bucket, spot, found);
    addOther(bucket, spot, found);
    return found;
  };

  /**
   * The answers of `directivesMaybeInScope`, by names and by the innermost
   * section that decides the relation: the same for every place that
   * differs only in the `<IfModule>`-style sections around it.
   */
  const maybe = new Map<Section | null, Map<string, readonly Directive[]>>();

  const directivesMaybeInScope = (
    node: Node,
    ...names: string[]
  ): readonly Directive[] => {
    const where = place(node);
    const key = lowerAll(names).join("\n");
    const decides = where.directories.at(-1)?.section ?? where.virtualHost;
    let known = maybe.get(decides);
    if (!known) {
      known = new Map();
      maybe.set(decides, known);
    }
    let found = known.get(key);
    if (!found) {
      // Lines of one section stand in one place: relate each place once.
      const unknown = new Map<NodeContext, boolean>();
      const mayApply = (directive: Directive): boolean => {
        const other = context(directive);
        let answer = unknown.get(other);
        if (answer === undefined) {
          answer = relate(other, where) === "unknown";
          unknown.set(other, answer);
        }
        return answer;
      };
      // A line whose place covers this one applies for certain, and one in
      // another virtual host or in a directory beside this one never does,
      // so neither is looked at. A line in a plain <Directory> below is
      // "enclosed" unless this place is nested in further sections.
      const spot = spotOf(where);
      const nested = where.directories.length > 1;
      const candidates: Directive[] = [];
      const buckets = bucketsFor(names);
      for (const host of new Set([null, where.virtualHost])) {
        const bucket = buckets.get(host);
        if (!bucket) continue;
        addOther(bucket, spot, candidates);
        if (nested) addBelow(bucket, spot, candidates);
      }
      found = candidates.filter(mayApply).toSorted(inFileOrder);
      known.set(key, found);
    }
    return found;
  };

  return {
    context,
    inside,
    section: (section) => sections.get(section)!,
    directives: (...names) => collect(getIndex().live, names),
    everyDirective: (...names) => collect(getIndex().all, names),
    sectionsNamed: (...names) => collect(getIndex().liveSections, names),
    directivesOf,
    directivesInScope,
    eachInScope,
    nearestInScope,
    directivesMaybeInScope,
    scopeRelation,
    relateContexts: relate,
    directivesInHost,
    directivesNear,
    placeIndex,
    directoriesCovering,
    coverOf,
    nodes,
    get plainDirectories() {
      return getIndex().plainDirectories;
    },
    get regexSections() {
      return getIndex().regexSections;
    },
  };
}
