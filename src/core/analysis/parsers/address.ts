/** Address forms: `Listen`, the arguments of `<VirtualHost>` and `ServerName`. */
import {
  nameIs,
  type Argument,
  type Directive,
  type Section,
} from "../../ast.ts";

export type AddressFamily = "ipv4" | "ipv6" | "name" | "any";

export interface AddressSpec {
  /** The text as written. */
  raw: string;
  /**
   * The host part in lower case, without the square brackets of an IPv6
   * literal. Null when there is none (`Listen 80`).
   */
  host: string | null;
  /** The port number; "*" for `host:*`; null when no port is written or it is not a number. */
  port: number | "*" | null;
  /** What the host part is: an IPv4 or IPv6 literal, a host name, or "any" for no host, `*` and `_default_`. */
  family: AddressFamily;
  /** True when every address is meant: no host, `*`, `_default_`, `0.0.0.0` or `[::]`. */
  wildcard: boolean;
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function hostFamily(host: string | null): AddressFamily {
  if (host === null || host === "*" || host === "_default_") return "any";
  if (host.includes(":")) return "ipv6";
  return IPV4.test(host) ? "ipv4" : "name";
}

function isWildcardHost(host: string | null): boolean {
  return (
    host === null ||
    host === "*" ||
    host === "_default_" ||
    host === "0.0.0.0" ||
    host === "::"
  );
}

function toPort(text: string): number | "*" | null {
  if (text === "*") return "*";
  return /^\d+$/.test(text) ? Number(text) : null;
}

/**
 * Splits `host`, `host:port` or `[ipv6]:port`.
 *
 *     parseAddressSpec("*:443")        // host "*", port 443, wildcard
 *     parseAddressSpec("[::1]:8080")   // host "::1", port 8080, family "ipv6"
 *     parseAddressSpec("192.0.2.10")   // host "192.0.2.10", port null
 */
export function parseAddressSpec(text: string): AddressSpec {
  let host: string | null;
  let port: number | "*" | null = null;
  const bracket = /^\[([^\]]*)\](?::(.*))?$/.exec(text);
  if (bracket) {
    host = bracket[1]!.toLowerCase();
    if (bracket[2] !== undefined) port = toPort(bracket[2]);
  } else {
    const colon = text.lastIndexOf(":");
    // More than one colon without brackets is a bare IPv6 literal.
    if (colon === -1 || text.indexOf(":") !== colon) {
      host = text.toLowerCase();
    } else {
      host = text.slice(0, colon).toLowerCase();
      port = toPort(text.slice(colon + 1));
    }
  }
  return {
    raw: text,
    host,
    port,
    family: hostFamily(host),
    wildcard: isWildcardHost(host),
  };
}

export interface ListenLine {
  directive: Directive;
  address: AddressSpec;
  /** The port, when it is a number. */
  port: number | null;
  /** The second argument in lower case (`http`, `https` ...); null when absent. */
  protocol: string | null;
  /** The protocol the server uses: the second argument, or `https` for port 443, or `http`. */
  effectiveProtocol: string;
}

/**
 * Reads `Listen [address:]port [protocol]`. Null for other directives and
 * for a line whose first argument is missing or holds a template tag.
 *
 *     Listen 192.0.2.10:8443 https    // host "192.0.2.10", port 8443, protocol "https"
 *     Listen 443                      // no host, port 443, effectiveProtocol "https"
 */
export function parseListen(directive: Directive): ListenLine | null {
  if (!nameIs(directive, "Listen")) return null;
  const first = directive.args[0];
  if (!first || first.templated) return null;
  const text = first.value;
  // A lone number is a port, not a host.
  const address: AddressSpec = /^\d+$/.test(text)
    ? {
        raw: text,
        host: null,
        port: Number(text),
        family: "any",
        wildcard: true,
      }
    : parseAddressSpec(text);
  const second = directive.args[1];
  const protocol =
    second && !second.templated ? second.value.toLowerCase() : null;
  const port = typeof address.port === "number" ? address.port : null;
  return {
    directive,
    address,
    port,
    protocol,
    effectiveProtocol: protocol ?? (port === 443 ? "https" : "http"),
  };
}

export interface ServerNameValue {
  /** The scheme in lower case (`https`), when written. */
  scheme: string | null;
  /** The host name in lower case. */
  host: string;
  port: number | null;
}

/**
 * Reads the argument of `ServerName`: `[scheme://]host[:port]`.
 *
 *     parseServerName("https://www.example.com:443")
 *     // { scheme: "https", host: "www.example.com", port: 443 }
 */
export function parseServerName(value: string): ServerNameValue {
  const match = /^(?:([A-Za-z][A-Za-z0-9+.-]*):\/\/)?(.*)$/.exec(value)!;
  const spec = parseAddressSpec(match[2]!);
  return {
    scheme: match[1]?.toLowerCase() ?? null,
    host: spec.host ?? "",
    port: typeof spec.port === "number" ? spec.port : null,
  };
}

/**
 * Gives the value the server ends up with for an argument, with `${NAME}`
 * filled in from the `Define` lines; null when that is not known. See
 * `ConfigModel.finalValue`.
 */
export type FinalValue = (argument: Argument | undefined) => string | null;

/** One address of a `<VirtualHost>` tag, as the server reads it. */
export interface HostAddress {
  argument: Argument;
  /** The address as the server reads it, with `${NAME}` filled in. */
  text: string;
  /** The host in lower case; "*" for every form that means all addresses. */
  host: string;
  /** The host in lower case as it is written (`_default_`, `0.0.0.0`), without the brackets of an IPv6 address. */
  written: string;
  wildcard: boolean;
  family: AddressFamily;
  /** Null when the address is for every port (`*`, `*:*`, `192.0.2.10`). */
  port: number | null;
  /** True when "every port" is spelled out as `:*`, which is a deliberate catch-all. */
  everyPortWritten: boolean;
  /** Host and port in one form. The server puts equal keys into one set of hosts. */
  key: string;
}

/** True for a port number the server accepts. It refuses the file for 0 and for anything above 65535. */
const isPort = (port: number): boolean => port >= 1 && port <= 65535;

/**
 * True when the text has a port part the server does not take: one that is
 * neither a number nor `*` (it drops the address), or a number that is no
 * port (it refuses the file).
 */
function hasBadPort(text: string, port: number | "*" | null): boolean {
  if (typeof port === "number") return !isPort(port);
  if (port !== null) return false;
  if (text.startsWith("[")) return !text.endsWith("]");
  return text.includes(":") && text.indexOf(":") === text.lastIndexOf(":");
}

/**
 * The addresses of a `<VirtualHost>` tag, with `${NAME}` filled in. Null
 * when any of them cannot be known (a template tag, an unsettled
 * `${NAME}`, a port that is not a port number, a `#` word that was meant
 * as a comment) or the tag has none.
 *
 * `*`, `_default_`, `0.0.0.0` and `[::]` are one and the same for the
 * server, and so are `*` and `*:*`.
 *
 *     Define PORT 8443
 *     <VirtualHost *:${PORT}>      // [{ host: "*", port: 8443, key: "*:8443" }]
 */
export function readHostAddresses(
  section: Section,
  finalValue: FinalValue,
): HostAddress[] | null {
  if (section.args.length === 0) return null;
  // `<VirtualHost *:80 # note>`: the server takes every word as a host name and drops those it cannot look up.
  if (section.hashArgIndex !== undefined) return null;
  const found: HostAddress[] = [];
  for (const argument of section.args) {
    const text = finalValue(argument);
    if (text === null) return null;
    const spec = parseAddressSpec(text);
    if (!spec.host || hasBadPort(text, spec.port)) return null;
    const host = spec.wildcard ? "*" : spec.host;
    const port = typeof spec.port === "number" ? spec.port : null;
    found.push({
      argument,
      text,
      host,
      written: spec.host,
      wildcard: spec.wildcard,
      family: spec.wildcard ? "any" : spec.family,
      port,
      everyPortWritten: spec.port === "*",
      key: `${host.includes(":") ? `[${host}]` : host}:${port ?? "*"}`,
    });
  }
  return found;
}

/** One `Listen` line, as the server reads it. */
export interface ListenFact {
  directive: Directive;
  argument: Argument;
  /** The address as written, without the port. Null for a bare port and for `*`: every address. */
  hostText: string | null;
  /** `hostText` in lower case, without the brackets of an IPv6 address. */
  host: string | null;
  family: AddressFamily;
  port: number;
  /**
   * The protocol the listener gets: the second argument, else `https` for
   * port 443 and `http` for any other. Null when the second argument cannot
   * be known.
   */
  protocol: string | null;
  /** True when the line has a second argument. */
  protocolWritten: boolean;
}

export interface ListenFacts {
  /** The `Listen` lines the server reads whose address is known, in file order. */
  lines: ListenFact[];
  /** False when the address of some `Listen` line cannot be known, so `lines` is not the full list. */
  complete: boolean;
}

/**
 * Reads a `Listen` line with `${NAME}` filled in. Null when the address
 * cannot be known, or is one the server refuses ("Invalid address or
 * port").
 *
 *     Define PORT 8080
 *     Listen 192.0.2.10:${PORT}    // host "192.0.2.10", port 8080, protocol "http"
 */
export function readListenFact(
  directive: Directive,
  finalValue: FinalValue,
): ListenFact | null {
  const argument = directive.args[0];
  const text = finalValue(argument);
  if (!argument || text === null) return null;
  const match = /^(?:(\[[^\]]*\]|[^:]*):)?(\d+)$/.exec(text);
  if (!match || match[1] === "") return null;
  const hostText = match[1] === undefined || match[1] === "*" ? null : match[1];
  const port = Number(match[2]);
  if (!isPort(port)) return null;
  const second = directive.args[1];
  const written = finalValue(second);
  let protocol: string | null = port === 443 ? "https" : "http";
  if (second) protocol = written?.toLowerCase() ?? null;
  return {
    directive,
    argument,
    hostText,
    host: hostText?.replace(/^\[|\]$/g, "").toLowerCase() ?? null,
    family: hostText === null ? "any" : parseAddressSpec(hostText).family,
    port,
    protocol,
    protocolWritten: second !== undefined,
  };
}

const isByte = (part: string): boolean =>
  /^\d{1,3}$/.test(part) && Number(part) <= 255;

/**
 * What is wrong with an address or a range of addresses, as `Require ip`
 * and `-R` and `-ipmatch` in an expression take them, or null when the
 * server takes it. It takes a full address, the first one to three numbers of one
 * (`10.1`, `10.1.`), and a full address with a mask (`10.1.0.0/16`,
 * `10.1.0.0/255.255.0.0`). All of it was tried with `httpd -t` 2.4.67. Of an
 * IPv6 address only the mask is looked at.
 */
export function subnetFault(value: string): string | null {
  const mask = 'A mask is a number such as "/24", or four numbers with dots.';
  const slash = value.indexOf("/");
  const address = slash === -1 ? value : value.slice(0, slash);
  // The server skips blanks and a plus sign before the number of a mask.
  const range =
    slash === -1 ? null : value.slice(slash + 1).replace(/^\s*\+?(?=\d)/, "");
  if (address.includes(":")) {
    if (range === null) return null;
    return /^\d+$/.test(range) && Number(range) >= 1 && Number(range) <= 128
      ? null
      : 'The mask of an IPv6 address is a number from 1 to 128, such as "/64".';
  }
  const parts = address.replace(/\.$/, "").split(".");
  if (parts.length > 4) return "An IPv4 address has four numbers.";
  if (!parts.every(isByte)) {
    return "Each part of an IPv4 address is a number from 0 to 255.";
  }
  if (range === null) return null;
  if (parts.length < 4) {
    const full = [...parts, "0", "0", "0"].slice(0, 4).join(".");
    return `With a mask the address needs all four numbers: "${full}/${range}".`;
  }
  if (/^\d+$/.test(range)) {
    if (Number(range) === 0) {
      return 'A mask of 0 is not allowed. For every address, use "all".';
    }
    return Number(range) <= 32
      ? null
      : "The mask of an IPv4 address is at most 32.";
  }
  const bytes = range.split(".");
  return bytes.length === 4 && bytes.every(isByte) ? null : mask;
}
