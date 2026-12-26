/**
 * Rules about virtual hosts and listeners: a host without a name, a name
 * used twice, a port that nothing opens, address forms that hide each other,
 * and `Listen` lines that open one socket twice.
 *
 * The helpers in the first half are also used by the TLS rules.
 */
import {
  parseServerName,
  type AddressFamily,
  type ConfigModel,
  type HostAddress,
  type ListenFact,
} from "../analysis/index.ts";
import type {
  Argument,
  Directive,
  Document,
  Node,
  Position,
  Range,
  Section,
} from "../ast.ts";
import type { Catalog } from "../catalog.ts";
import type { TextEdit } from "../diagnostic.ts";
import { editDistance } from "./structure/names.ts";
import type { Rule } from "./types.ts";

// What can be known about a line

/** The line number of a node as an editor shows it. */
export const lineOf = (node: Node): number => node.range.start.line + 1;

/** The read-time tests around a node as one text. Null when one of them cannot be read. */
function conditionKey(model: ConfigModel, node: Node): string | null {
  let key = "";
  for (const conditional of model.context(node).conditionals) {
    if (conditional.test === null) return null;
    key += `${conditional.which}${conditional.negated ? " !" : " "}${conditional.test}\n`;
  }
  return key;
}

/**
 * A text that two nodes share exactly when the server reads both or
 * neither: they stand under the same `<IfModule>`-style tests and no
 * template tag lies between them. Null when that cannot be known for the
 * node. Two lines with different keys may be alternatives, so they must not
 * be compared.
 */
export function togetherKey(model: ConfigModel, node: Node): string | null {
  const conditions = conditionKey(model, node);
  if (conditions === null) return null;
  return `${model.templates.span(node)}\n${conditions}`;
}

/** True when the server reads both nodes or neither. See `togetherKey`. */
export function readTogether(model: ConfigModel, a: Node, b: Node): boolean {
  const first = togetherKey(model, a);
  return first !== null && first === togetherKey(model, b);
}

/**
 * True when a scope pulls in lines this file does not show: a macro (`Use`)
 * or another file (`Include`). Pass null for the top level.
 */
export function hasHiddenLines(
  model: ConfigModel,
  scope: Section | null,
): boolean {
  return (
    model.directivesOf(scope, "Use", "Include", "IncludeOptional").length > 0
  );
}

/** True when nothing can add server-level lines that the file does not show. */
export function seesWholeServer(model: ConfigModel): boolean {
  return (
    model.wholeConfig && !model.templates.any && !hasHiddenLines(model, null)
  );
}

/** True when the virtual host shows every line it has: no macro, no include, no template tag. */
export function seesWholeHost(model: ConfigModel, section: Section): boolean {
  return !hasHiddenLines(model, section) && !model.templates.inside(section);
}

/** The addresses of a `<VirtualHost>` tag as the server reads them. Null when one of them cannot be known. */
export const hostAddressesOf = (
  model: ConfigModel,
  section: Section,
): readonly HostAddress[] | null =>
  model.virtualHost(section)?.hostAddresses ?? null;

const pushTo = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/** The part of an address argument that holds the port, or the whole argument. */
function portRange(model: ConfigModel, address: HostAddress): Range {
  const { argument } = address;
  const colon = argument.value.lastIndexOf(":");
  if (argument.variables || colon === -1) return argument.range;
  return model.rangeIn(argument, colon + 1, argument.value.length);
}

// Edits

const at = (line: number, character: number, offset: number): Position => ({
  line,
  character,
  offset,
});

/** The start of the line a node begins on. Null when something other than spaces stands before the node. */
function lineStart(document: Document, node: Node): Position | null {
  const { start } = node.range;
  const offset = start.offset - start.character;
  if (node.templatePrefix) return null;
  if (document.text.slice(offset, start.offset).trim() !== "") return null;
  return at(start.line, 0, offset);
}

const lineEndings = new WeakMap<Document, string>();

/**
 * The line ending the file uses. Looked up once per file: the search reads
 * the whole text, and a rule may ask once per finding.
 */
export function lineEnding(document: Document): string {
  let ending = lineEndings.get(document);
  if (ending === undefined) {
    ending = document.text.includes("\r\n") ? "\r\n" : "\n";
    lineEndings.set(document, ending);
  }
  return ending;
}

/**
 * An edit that puts a new line above a node, indented like it. Null when
 * the node does not start its line.
 */
export function insertLineAbove(
  document: Document,
  node: Node,
  line: string,
): TextEdit | null {
  const start = lineStart(document, node);
  if (!start) return null;
  const indent = document.text.slice(start.offset, node.range.start.offset);
  return {
    range: { start, end: start },
    newText: indent + line + lineEnding(document),
  };
}

/**
 * An edit that removes a statement together with its line. Null when
 * something else shares the line.
 */
function removeLine(document: Document, node: Node): TextEdit | null {
  const { text } = document;
  const start = lineStart(document, node);
  if (!start) return null;
  const { end } = node.range;
  const newline = text.indexOf("\n", end.offset);
  const rest = text.slice(end.offset, newline === -1 ? text.length : newline);
  if (rest.trim() !== "") return null;
  if (newline !== -1) {
    return {
      range: { start, end: at(end.line + 1, 0, newline + 1) },
      newText: "",
    };
  }
  // The last line of the file has no line ending of its own: take the one before it.
  const last = at(end.line, end.character + rest.length, text.length);
  if (start.offset === 0) return { range: { start, end: last }, newText: "" };
  const cut = text[start.offset - 2] === "\r" ? 2 : 1;
  const before = start.offset - cut;
  const previousLine = text.lastIndexOf("\n", before - 1) + 1;
  return {
    range: {
      start: at(start.line - 1, before - previousLine, before),
      end: last,
    },
    newText: "",
  };
}

// vhost-without-servername

interface Nameless {
  section: Section;
  /**
   * True when no virtual host before it has one of its addresses and it has
   * no `ServerAlias`. It answers whatever no name matches, so it needs no
   * name of its own. Every fresh installation has such a host.
   */
  fallback: boolean;
  /** The wildcard addresses of the tag. On each of them the host goes by the main server's name. */
  wildcards: HostAddress[];
  /** See `togetherKey`. Null when the host cannot be counted together with another. */
  together: string | null;
}

/** `ServerName` with something glued to it that is no part of a name: `\u00a0ServerName`, `ServerName:`. */
const GLUED_SERVER_NAME = /^[^A-Za-z]*servername(?![\w-])/i;

/**
 * True when a line of the host is a `ServerName` that the server cannot
 * read as one: a no-break space or another stray character is glued to the
 * word, or the word is a letter or two off and no directive is called that.
 * The server refuses such a line and a syntax rule reports it. The host
 * does not lack a name then: its name line is broken.
 */
function hasBrokenServerName(
  model: ConfigModel,
  catalog: Catalog,
  host: Section,
): boolean {
  const left: Node[] = [...host.children];
  for (let node = left.pop(); node; node = left.pop()) {
    if (node.type === "section") {
      // A line inside <IfModule> counts for the host, as a ServerName there does.
      if (model.section(node).kind === "conditional") {
        left.push(...node.children);
      }
      continue;
    }
    if (node.type !== "directive") continue;
    const name = node.name.toLowerCase();
    if (name === "servername") continue;
    if (GLUED_SERVER_NAME.test(name)) return true;
    if (
      editDistance(name, "servername", 2) <= 2 &&
      catalog.definitions(node.name).length === 0
    ) {
      return true;
    }
  }
  return false;
}

const vhostWithoutServerName: Rule = {
  meta: {
    id: "vhost-without-servername",
    severity: "warning",
    description: "A <VirtualHost> has no ServerName.",
    url: "https://httpd.apache.org/docs/2.4/mod/core.html#servername",
  },
  check({ model, catalog, report }) {
    if (model.fileKind === "htaccess") return;
    // Hosts that take the main server's name, and who has it on each address.
    const nameless: Nameless[] = [];
    const byAddress = new Map<string, Section[]>();
    /** The addresses of the hosts so far, with their `togetherKey`. */
    const taken = new Set<string>();
    for (const info of model.virtualHosts) {
      const { section } = info;
      // Two hosts are only counted together when the server surely reads both.
      const together = model.templates.any ? null : togetherKey(model, section);
      const places =
        together === null
          ? []
          : (info.hostAddresses ?? []).map(({ key }) => `${key}\n${together}`);
      const isFirst = !places.some((place) => taken.has(place));
      for (const place of places) taken.add(place);
      if (info.serverNameDirective) continue;
      // The server refuses a tag with an address and no ">", and the syntax
      // rule says so. What the block would need then is beside the point.
      if (!section.closingBracket && section.args.length > 0) continue;
      if (!seesWholeHost(model, section)) continue;
      const addresses = hostAddressesOf(model, section);
      if (!addresses) continue;
      if (hasBrokenServerName(model, catalog, section)) continue;
      const wildcards = addresses.filter((address) => address.wildcard);
      if (wildcards.length === 0) {
        const first = addresses[0]!;
        const lookup =
          first.family === "name"
            ? `a DNS lookup of the address of ${first.host}`
            : `a reverse DNS lookup of ${first.host}`;
        report({
          at: section,
          message: `This virtual host has no ServerName, so the server names it by ${lookup} at start-up and logs AH00549 when the lookup fails. Add a ServerName.`,
        });
        continue;
      }
      const fallback =
        isFirst && model.directivesOf(section, "ServerAlias").length === 0;
      nameless.push({ section, fallback, wildcards, together });
      if (together === null) continue;
      for (const key of new Set(wildcards.map((address) => address.key))) {
        pushTo(byAddress, `${key}\n${together}`, section);
      }
    }
    for (const { section, fallback, wildcards, together } of nameless) {
      let shared: { address: HostAddress; other: Section } | null = null;
      for (const address of together === null ? [] : wildcards) {
        const [first, second] = byAddress.get(`${address.key}\n${together}`)!;
        if (!second) continue;
        shared = { address, other: section === first ? second : first! };
        break;
      }
      if (!shared) {
        if (fallback) continue;
        report({
          at: section,
          severity: "information",
          message:
            "This virtual host has no ServerName and takes the main server's name. Add a ServerName so that it is clear which requests it answers.",
        });
        continue;
      }
      // A tag with one address needs no word about which one is meant.
      const where =
        hostAddressesOf(model, section)!.length === 1
          ? "the same address"
          : shared.address.text;
      report({
        at: section,
        message: `This virtual host and the one on line ${lineOf(shared.other)} for ${where} have no ServerName, so both take the main server's name and only the first is ever chosen by it. Give each one a ServerName.`,
      });
    }
  },
};

// vhost-duplicate-servername

interface HostName {
  /** The host name in lower case, without scheme and port. */
  name: string;
  argument: Argument;
}

function serverNameOf(
  model: ConfigModel,
  directive: Directive,
): HostName | null {
  const argument = directive.args[0];
  const value = model.finalValue(argument, directive);
  if (!argument || value === null) return null;
  const name = parseServerName(value).host;
  return name === "" ? null : { name, argument };
}

/** The names a virtual host answers to: its `ServerName` (the last line counts), then every `ServerAlias`. */
function hostNames(model: ConfigModel, section: Section): HostName[] {
  const names: HostName[] = [];
  const last = model.directivesOf(section, "ServerName").at(-1);
  const serverName = last ? serverNameOf(model, last) : null;
  if (serverName) names.push(serverName);
  for (const directive of model.directivesOf(section, "ServerAlias")) {
    for (const argument of directive.args) {
      const value = model.finalValue(argument, directive);
      if (value) names.push({ name: value.toLowerCase(), argument });
    }
  }
  return names;
}

const vhostDuplicateServerName: Rule = {
  meta: {
    id: "vhost-duplicate-servername",
    severity: "warning",
    description:
      "Two virtual hosts on the same address have the same name, so the later one is never chosen.",
    url: "https://httpd.apache.org/docs/2.4/vhosts/name-based.html",
  },
  check({ model, report }) {
    if (model.fileKind === "htaccess") return;
    /** Per address, who answers for each name: the first host in the file. */
    const owners = new Map<string, Map<string, Section>>();
    for (const { section } of model.virtualHosts) {
      const lines = model.directivesOf(section, "ServerName");
      const last = lines.at(-1);
      const kept = last ? serverNameOf(model, last) : null;
      for (const earlier of lines.slice(0, -1)) {
        const dropped = serverNameOf(model, earlier);
        if (!kept || !dropped || dropped.name === kept.name) continue;
        if (!readTogether(model, earlier, last!)) continue;
        report({
          at: dropped.argument.range,
          message: `The ServerName on line ${lineOf(last!)} replaces this one, so the virtual host does not answer to ${dropped.name}. Use ServerAlias for a second name.`,
        });
      }

      const addresses = hostAddressesOf(model, section);
      if (!addresses) continue;
      const names = hostNames(model, section);
      for (const { name, argument } of names) {
        for (const address of addresses) {
          const owner = owners.get(address.key)?.get(name);
          if (!owner || owner === section) continue;
          if (!readTogether(model, owner, section)) continue;
          report({
            at: argument.range,
            message: `The virtual host on line ${lineOf(owner)} already answers to ${name} on ${address.text} and the first one wins, so this section is never chosen for that name there. Change the name here, or remove this section.`,
          });
          break;
        }
      }
      for (const address of addresses) {
        let table = owners.get(address.key);
        if (!table) owners.set(address.key, (table = new Map()));
        for (const { name } of names) {
          if (!table.has(name)) table.set(name, section);
        }
      }
    }
  },
};

// vhost-port-not-listened

const orList = (items: readonly (string | number)[]): string =>
  items.length < 2
    ? items.join("")
    : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;

/**
 * The ports of a `<VirtualHost>` tag when no `Listen` line opens any of
 * them, so that the host never receives a request. Null when a port is
 * open, when an address is for every port, and when the `Listen` lines are
 * not all in view: they may be in another file or in a macro.
 */
export function portsNotListened(
  model: ConfigModel,
  addresses: readonly HostAddress[],
): number[] | null {
  const open = openPortsOf(model);
  if (!open) return null;
  const ports = new Set<number>();
  for (const { port } of addresses) {
    // An address for every port is reached through any Listen line.
    if (port === null || open.has(port)) return null;
    ports.add(port);
  }
  return ports.size === 0 ? null : [...ports];
}

/** The addresses of a host that a `Listen` line opens; all of them when the lines are not all in view. */
export function addressesListened(
  model: ConfigModel,
  addresses: readonly HostAddress[],
): readonly HostAddress[] {
  const open = openPortsOf(model);
  if (!open) return addresses;
  return addresses.filter(({ port }) => port === null || open.has(port));
}

const openPorts = new WeakMap<ConfigModel, ReadonlySet<number> | null>();

/**
 * The ports the `Listen` lines open, made once per file. Null when the
 * lines are not all in view, or when there is none: a file with no `Listen`
 * line at all is taken as a part of a configuration.
 */
function openPortsOf(model: ConfigModel): ReadonlySet<number> | null {
  let open = openPorts.get(model);
  if (open === undefined) {
    const listens = model.listenFacts;
    open =
      seesWholeServer(model) && listens.complete && listens.lines.length > 0
        ? new Set(listens.lines.map((line) => line.port))
        : null;
    openPorts.set(model, open);
  }
  return open;
}

const vhostPortNotListened: Rule = {
  meta: {
    id: "vhost-port-not-listened",
    severity: "warning",
    description: "A <VirtualHost> uses a port that no Listen line opens.",
    url: "https://httpd.apache.org/docs/2.4/bind.html",
  },
  check({ model, report }) {
    if (model.fileKind === "htaccess") return;
    for (const { section } of model.virtualHosts) {
      const addresses = hostAddressesOf(model, section);
      const ports = addresses && portsNotListened(model, addresses);
      if (!addresses || !ports) continue;
      report({
        at: portRange(model, addresses[0]!),
        message: `No Listen line opens port ${orList(ports)}, so this virtual host never receives a request. Add "Listen ${ports[0]}" or change the port.`,
      });
    }
  },
};

// vhost-wildcard-port-mix

interface Placed {
  section: Section;
  address: HostAddress;
  /** See `togetherKey`. Null when the block cannot be compared with another. */
  together: string | null;
}

/** Addresses sorted by a property and by the blocks the server reads together, in file order. */
type Shelf = Map<string, Placed[]>;

const shelfKey = (
  part: string | number | null,
  together: string | null,
): string => `${part ?? "*"}\n${together}`;

/** `0.0.0.0` and `::` are every address of one family. */
const isFamilyWildcard = (fact: ListenFact): boolean =>
  fact.host === "0.0.0.0" || fact.host === "::";

/** An address and port the way `HostAddress.key` spells it; "*" stands for every port. */
const addressKey = (host: string, port: number | "*"): string =>
  `${host.includes(":") ? `[${host}]` : host}:${port}`;

/** The `Listen` lines of a file that shows all of them, sorted for the question "what opens this address". */
interface OpenSockets {
  all: readonly ListenFact[];
  byPort: Map<number, ListenFact[]>;
  /** Lines for one address, by that address. */
  byHost: Map<string, ListenFact[]>;
  /** Lines without an address, or with the wildcard of a family. */
  everyAddress: ListenFact[];
}

/**
 * The `Listen` lines, when the file shows every one of them and each can be
 * compared with an address as text. Null otherwise: a line in another file,
 * a `${NAME}` without a value, or a host name, which the server resolves
 * when it starts.
 */
function readOpenSockets(model: ConfigModel): OpenSockets | null {
  const { lines, complete } = model.listenFacts;
  if (!complete || lines.length === 0 || !seesWholeServer(model)) return null;
  const sockets: OpenSockets = {
    all: lines,
    byPort: new Map(),
    byHost: new Map(),
    everyAddress: [],
  };
  for (const line of lines) {
    if (line.family === "name") return null;
    pushTo(sockets.byPort, line.port, line);
    if (line.host === null || isFamilyWildcard(line)) {
      sockets.everyAddress.push(line);
    } else {
      pushTo(sockets.byHost, line.host, line);
    }
  }
  return sockets;
}

const vhostWildcardPortMix: Rule = {
  meta: {
    id: "vhost-wildcard-port-mix",
    severity: "warning",
    description:
      "Virtual hosts mix address forms for one port, so the more specific one answers every connection it covers.",
    url: "https://httpd.apache.org/docs/2.4/vhosts/details.html",
  },
  check({ model, report }) {
    if (model.fileKind === "htaccess") return;
    /** Every address, by its key, in file order. */
    const byKey = new Map<string, Placed[]>();
    const wildcardWithPort: Shelf = new Map();
    const specific: Shelf = new Map();
    /** Addresses of one host, by port; "*" holds those for every port. */
    const specificByPort: Shelf = new Map();
    const specificWithPortByHost: Shelf = new Map();
    /**
     * Who has an address among the blocks read together: the one block, or
     * "several". Kept to answer "does another block have it" in one step.
     */
    const holders = new Map<string, Section | "several">();
    for (const { section } of model.virtualHosts) {
      const addresses = hostAddressesOf(model, section);
      if (!addresses) continue;
      const together = togetherKey(model, section);
      for (const address of addresses) {
        const placed = { section, address, together };
        pushTo(byKey, address.key, placed);
        // A block that cannot be compared is never the stronger one either.
        if (together === null) continue;
        const holderKey = shelfKey(address.key, together);
        const holder = holders.get(holderKey);
        if (holder === undefined) holders.set(holderKey, section);
        else if (holder !== section) holders.set(holderKey, "several");
        if (address.wildcard) {
          if (address.port !== null) {
            pushTo(wildcardWithPort, shelfKey(null, together), placed);
          }
          continue;
        }
        pushTo(specific, shelfKey(null, together), placed);
        pushTo(specificByPort, shelfKey(address.port, together), placed);
        if (address.port !== null) {
          const key = shelfKey(address.host, together);
          pushTo(specificWithPortByHost, key, placed);
        }
      }
    }

    /**
     * The addresses the server tries before this one, among the blocks it
     * reads together with it. It looks for the connection's own address
     * first and for a wildcard after that, and within each for the exact
     * port before "every port".
     */
    const stronger = ({ address, together }: Placed): Placed[][] => {
      const from = (shelf: Shelf, part: string | number | null): Placed[] =>
        shelf.get(shelfKey(part, together)) ?? [];
      if (!address.wildcard) {
        return address.port === null
          ? [from(specificWithPortByHost, address.host)]
          : [];
      }
      if (address.port === null) {
        return [from(specific, null), from(wildcardWithPort, null)];
      }
      return [from(specificByPort, address.port), from(specificByPort, null)];
    };

    /** The first stronger address that stands in another block. */
    const strongerThan = (weak: Placed): Placed | undefined => {
      // `_default_:*` says "whatever is left" in so many words.
      if (weak.together === null || weak.address.everyPortWritten) {
        return undefined;
      }
      for (const candidates of stronger(weak)) {
        // A tag has few addresses, so only a few entries are skipped here.
        const strong = candidates.find(
          (placed) => placed.section !== weak.section,
        );
        if (strong) return strong;
      }
      return undefined;
    };

    let sockets: OpenSockets | null | undefined;
    const openSockets = (): OpenSockets | null =>
      sockets === undefined ? (sockets = readOpenSockets(model)) : sockets;

    /** True when another block, read together with the weak one, has this very address. */
    const heldByOther = (weak: Placed, key: string): boolean => {
      const holder = holders.get(shelfKey(key, weak.together));
      return holder !== undefined && holder !== weak.section;
    };

    /**
     * What the `Listen` lines say about the weaker block:
     *
     * - "never": every socket that could reach it belongs to a more specific
     *   block, so it gets no connection at all.
     * - "closed": no `Listen` line opens its port. That is the finding of
     *   `vhost-port-not-listened`.
     * - "open": some socket reaches it, or the lines do not say.
     */
    const reach = (weak: Placed): "never" | "closed" | "open" => {
      const open = openSockets();
      const { address } = weak;
      if (!open) return "open";
      if (address.port !== null && !open.byPort.has(address.port)) {
        return "closed";
      }
      // The server resolves a host name when it starts; what it gets is not known here.
      if (address.family === "name") return "open";
      // The lines that can bring a connection to this address. Two lists, so
      // that nothing is copied for each block that asks.
      let lists: (readonly ListenFact[])[];
      if (address.port !== null) lists = [open.byPort.get(address.port)!];
      else if (address.wildcard) lists = [open.all];
      else {
        lists = [open.byHost.get(address.written) ?? [], open.everyAddress];
      }
      let reaching = 0;
      for (const lines of lists) {
        for (const line of lines) {
          const everyAddress = line.host === null || isFamilyWildcard(line);
          const forThisAddress =
            address.wildcard || everyAddress || line.host === address.written;
          if (!forThisAddress) continue;
          reaching++;
          const taken = address.wildcard
            ? (!everyAddress &&
                (heldByOther(weak, addressKey(line.host!, line.port)) ||
                  heldByOther(weak, addressKey(line.host!, "*")))) ||
              (address.port === null &&
                heldByOther(weak, addressKey("*", line.port)))
            : heldByOther(weak, addressKey(address.host, line.port));
          // One socket that reaches the block is enough.
          if (!taken) return "open";
        }
      }
      return reaching > 0 ? "never" : "open";
    };

    for (const group of byKey.values()) {
      // One report per address, at the first block that can be compared.
      for (const weak of group) {
        const strong = strongerThan(weak);
        if (!strong) continue;
        const reached = reach(weak);
        // A port that nothing opens has its own rule, and one finding is enough.
        if (reached === "closed") break;
        const others = group.filter(
          (placed) =>
            placed.section !== weak.section &&
            placed.section !== strong.section,
        ).length;
        const blocks =
          others === 0
            ? "this section"
            : others === 1
              ? `this section and the other section on ${weak.address.text}`
              : `this section and the ${others} other sections on ${weak.address.text}`;
        const line = lineOf(strong.section);
        // Both tags name the same address, or both mean every address: only the port differs.
        const samePlace = strong.address.host === weak.address.host;
        const advice = samePlace
          ? "Write the port in both tags or in neither."
          : "Write the same address in both tags.";
        if (reached === "never") {
          report({
            at: weak.address.argument.range,
            message: `Every address and port that a Listen line opens belongs to a more specific virtual host, such as the one on line ${line}, so ${blocks} never ${others === 0 ? "receives" : "receive"} a request. ${advice}`,
          });
          break;
        }
        const taken = strong.address.wildcard
          ? `on port ${strong.address.port}`
          : `to ${strong.address.text}`;
        const answers = `The virtual host on line ${line} answers every connection ${taken}, whatever the Host header says`;
        const only = others === 0 ? "only answers" : "only answer";
        if (samePlace) {
          report({
            at: weak.address.argument.range,
            message: `${answers}, so ${blocks} ${only} on other ports. ${advice}`,
          });
          break;
        }
        // A tag that lists an address of its own beside the wildcard is a
        // default host for whatever has no host: `127.0.0.1:80 *:80`.
        const listsBoth = hostAddressesOf(model, weak.section)!.some(
          (address) => !address.wildcard,
        );
        if (listsBoth) continue;
        // A host for one address beside a wildcard host is often meant: a
        // status page on 127.0.0.1 beside the public site. So this is a note.
        const elsewhere =
          weak.address.port === null && strong.address.port !== null
            ? "on other addresses and ports"
            : "on other addresses";
        report({
          at: weak.address.argument.range,
          severity: "information",
          message: `${answers}, so ${blocks} ${only} ${elsewhere}. If both should answer there, write the same address in both tags.`,
        });
        break;
      }
    }
  },
};

// listen-overlap

/**
 * How two `Listen` lines collide:
 *
 * - "identical": the same address in the same spelling. `httpd -t` refuses it.
 * - "same-address": the same address in another letter case. The server
 *   opens one socket twice, which fails on every system.
 * - "localhost": `localhost` next to a loopback address. They are the same
 *   socket where the system's host table says so, which is almost everywhere.
 * - "wildcard": every address next to one address. Whether the second
 *   socket opens depends on the system.
 */
type Overlap = "identical" | "same-address" | "localhost" | "wildcard";

const LOOPBACK = new Set(["127.0.0.1", "::1"]);

/**
 * How two `Listen` lines for one port collide. Null when they open
 * different sockets or when that depends on the system or on DNS.
 */
function overlap(first: ListenFact, second: ListenFact): Overlap | null {
  if (first.host === second.host) {
    // The server compares the text, so only the exact spelling is refused by `httpd -t`.
    return first.hostText === second.hostText ? "identical" : "same-address";
  }
  // One of the two has no address: it opens the port on every address.
  if (first.host === null || second.host === null) return "wildcard";
  if (isFamilyWildcard(first) || isFamilyWildcard(second)) {
    const [wide, narrow] = isFamilyWildcard(first)
      ? [first, second]
      : [second, first];
    return !isFamilyWildcard(narrow) && narrow.family === wide.family
      ? "wildcard"
      : null;
  }
  const names = [first.host, second.host];
  if (names.includes("localhost") && names.some((host) => LOOPBACK.has(host))) {
    return "localhost";
  }
  return null;
}

const reach = (fact: ListenFact): string =>
  fact.host === null
    ? "every address"
    : fact.host === "0.0.0.0"
      ? "every IPv4 address"
      : fact.host === "::"
        ? "every IPv6 address"
        : fact.hostText!;

function overlapMessage(
  kind: Overlap,
  earlier: ListenFact,
  later: ListenFact,
): string {
  const line = lineOf(earlier.directive);
  if (kind === "identical") {
    return `The Listen on line ${line} already opens this address and port, so the server refuses the configuration ("Cannot define multiple Listeners on the same IP:port"). Remove one of the two lines.`;
  }
  if (kind === "same-address") {
    return `The Listen on line ${line} already opens ${earlier.hostText}:${earlier.port}, the same address and port, so the server fails to start ("Address already in use"). Remove one of the two lines.`;
  }
  if (kind === "localhost") {
    // Which addresses the name stands for is in the host table of the system.
    return `The Listen on line ${line} opens ${earlier.hostText}:${earlier.port} and this line opens ${later.hostText}:${later.port}. On almost every system localhost stands for 127.0.0.1 and ::1, so both lines open the same address and the server fails to start there ("Address already in use"). Remove one of the two lines.`;
  }
  return `The Listen on line ${line} opens port ${later.port} on ${reach(earlier)} and this line opens it on ${reach(later)}, so on most systems the server fails to start ("Address already in use"). Keep one of the two lines.`;
}

/**
 * The `Listen` lines of one port that the server reads together, by what a
 * later line can collide with. Each entry is the first such line in the
 * file, so a new line is checked against a handful of lines and not against
 * every line before it.
 */
interface SeenListens {
  first: ListenFact;
  byHost: Map<string | null, ListenFact>;
  /** The first line for one address, not a wildcard, per family. */
  specific: Map<AddressFamily, ListenFact>;
  loopback?: ListenFact;
}

/** The wildcard of the family of an address: the line that also opens it. */
const FAMILY_WILDCARD: Partial<Record<AddressFamily, string>> = {
  ipv4: "0.0.0.0",
  ipv6: "::",
};

/** The first line seen so far that collides with a new one, if any. */
function firstOverlap(
  seen: SeenListens,
  later: ListenFact,
): { earlier: ListenFact; kind: Overlap } | null {
  const candidates = [seen.byHost.get(later.host)];
  if (later.host === null) {
    // A line for every address collides with any line of the port.
    candidates.push(seen.first);
  } else {
    candidates.push(seen.byHost.get(null));
    if (isFamilyWildcard(later)) {
      candidates.push(seen.specific.get(later.family));
    } else {
      const wildcard = FAMILY_WILDCARD[later.family];
      if (wildcard) candidates.push(seen.byHost.get(wildcard));
    }
    if (later.host === "localhost") candidates.push(seen.loopback);
    if (LOOPBACK.has(later.host)) {
      candidates.push(seen.byHost.get("localhost"));
    }
  }
  let found: { earlier: ListenFact; kind: Overlap } | null = null;
  for (const earlier of candidates) {
    if (!earlier) continue;
    const kind = overlap(earlier, later);
    if (!kind) continue;
    const isEarlier =
      !found ||
      earlier.directive.range.start.offset <
        found.earlier.directive.range.start.offset;
    if (isEarlier) found = { earlier, kind };
  }
  return found;
}

function remember(
  seen: SeenListens | undefined,
  fact: ListenFact,
): SeenListens {
  const next: SeenListens = seen ?? {
    first: fact,
    byHost: new Map(),
    specific: new Map(),
  };
  if (!next.byHost.has(fact.host)) next.byHost.set(fact.host, fact);
  if (fact.host !== null && !isFamilyWildcard(fact)) {
    if (!next.specific.has(fact.family)) next.specific.set(fact.family, fact);
    if (LOOPBACK.has(fact.host)) next.loopback ??= fact;
  }
  return next;
}

const listenOverlap: Rule = {
  meta: {
    id: "listen-overlap",
    severity: "error",
    description: "Two Listen lines open the same address and port.",
    url: "https://httpd.apache.org/docs/2.4/mod/mpm_common.html#listen",
  },
  check({ model, document, report }) {
    if (model.fileKind === "htaccess") return;
    /** Per port and per set of lines the server reads together. */
    const seenBy = new Map<string, SeenListens>();
    for (const later of model.listenFacts.lines) {
      // Lines under different conditions may be alternatives.
      const together = togetherKey(model, later.directive);
      if (together === null) continue;
      const key = `${later.port}\n${together}`;
      const seen = seenBy.get(key);
      const found = seen && firstOverlap(seen, later);
      seenBy.set(key, remember(seen, later));
      if (!found) continue;
      const { earlier, kind } = found;
      // Removing a line is only safe when the two say the same thing, protocol included.
      const edit =
        kind === "identical" &&
        earlier.protocol !== null &&
        earlier.protocol === later.protocol &&
        later.directive.args.length <= 2
          ? removeLine(document, later.directive)
          : null;
      report({
        at: later.argument.range,
        message: overlapMessage(kind, earlier, later),
        // A start that fails on every system is an error. One that
        // depends on the system is a warning, and its message says so.
        ...(kind === "identical" || kind === "same-address"
          ? {}
          : { severity: "warning" as const }),
        ...(edit
          ? {
              fixes: [
                {
                  title: "Remove this Listen line",
                  edits: [edit],
                  // Which of the two lines goes is the user's choice.
                  applicability: "manual" as const,
                },
              ],
            }
          : {}),
      });
    }
  },
};

export const rules: Rule[] = [
  vhostWithoutServerName,
  vhostDuplicateServerName,
  vhostPortNotListened,
  vhostWildcardPortMix,
  listenOverlap,
];
