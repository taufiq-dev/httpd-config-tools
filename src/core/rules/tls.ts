/**
 * Rules about TLS: an https backend without `SSLProxyEngine on`,
 * `SSLEngine on` without a certificate, and a certificate (or port 443)
 * without anything that switches TLS on.
 */
import type {
  ConfigModel,
  HostAddress,
  ListenFacts,
} from "../analysis/index.ts";
import type { Argument, Directive, Node, Section } from "../ast.ts";
import type { Fix, Severity } from "../diagnostic.ts";
import { once } from "./access.ts";
import { andRefuses } from "./structure/shared.ts";
import type { Rule } from "./types.ts";
import {
  addressesListened,
  hostAddressesOf,
  insertLineAbove,
  lineOf,
  seesWholeHost,
  seesWholeServer,
} from "./vhost-listen.ts";

const SSL_MODULE = "ssl_module";

/** What the on/off lines of one scope say together. */
type Switch = "on" | "off" | "unknown" | "unset";

/**
 * Reads lines such as `SSLEngine on`. Lines that disagree may be
 * alternatives under different conditions, so they give "unknown".
 */
function switchOf(model: ConfigModel, lines: readonly Directive[]): Switch {
  let result: Switch = "unset";
  for (const line of lines) {
    const value = model.finalValue(line.args[0], line)?.toLowerCase();
    const one = value === "on" || value === "off" ? value : "unknown";
    if (result !== "unset" && result !== one) return "unknown";
    result = one;
  }
  return result;
}

/** The severity to report with when only part of the configuration is in view. */
const inPart = (severity: Severity, whole: boolean) =>
  whole ? {} : { severity };

// proxy-https-without-sslproxyengine

/** The switches of TLS modules outside the server distribution and of mod_tls. */
const OTHER_PROXY_SWITCHES = [
  "TLSProxyEngine",
  "GnuTLSProxyEngine",
  "NSSProxyEngine",
];

const TLS_SCHEME = /^(https|wss):\/\//i;

/** The scheme of a proxy target that is reached over TLS, else null. `unix:/path|https://host/` counts. */
function tlsScheme(value: string): string | null {
  const pipe = value.startsWith("unix:") ? value.indexOf("|") : -1;
  const match = TLS_SCHEME.exec(pipe === -1 ? value : value.slice(pipe + 1));
  return match ? match[1]!.toLowerCase() : null;
}

interface Backend {
  directive: Directive;
  /** The argument that names the backend. */
  argument: Argument;
  scheme: string;
  /** The virtual host the directive is in; null for the main server. */
  host: Section | null;
}

/** The arguments of a directive that can name a backend. */
function backendArguments(
  model: ConfigModel,
  directive: Directive,
): Argument[] {
  const { args } = directive;
  switch (directive.name.toLowerCase()) {
    case "proxypass":
    case "proxypassmatch": {
      // Inside <Location> the path is left out and the backend comes first.
      const index = model.context(directive).perDirectory ? 0 : 1;
      return args.slice(index, index + 1);
    }
    case "balancermember":
      // The balancer's own name may come first.
      return args.slice(0, 2);
    case "rewriterule":
      return model.rewriteRule(directive)?.hasFlag("P") ? args.slice(1, 2) : [];
    default:
      return args.slice(0, 1);
  }
}

function backendOf(model: ConfigModel, directive: Directive): Backend | null {
  const handler = directive.name.toLowerCase() === "sethandler";
  for (const argument of backendArguments(model, directive)) {
    let value = model.finalValue(argument, directive);
    if (value === null) continue;
    if (handler) {
      if (!value.startsWith("proxy:")) continue;
      value = value.slice("proxy:".length);
    }
    const scheme = tlsScheme(value);
    if (scheme) {
      const host = model.context(directive).virtualHost;
      return { directive, argument, scheme, host };
    }
  }
  return null;
}

/** The statement at server level that holds a node: the node itself, or the outermost section around it. */
function serverLevelAnchor(model: ConfigModel, node: Node): Node {
  let anchor = node;
  while (anchor.parent && model.context(anchor).directories.length > 0) {
    anchor = anchor.parent;
  }
  return anchor;
}

/**
 * Where the new line goes for each backend of one server: above the first
 * backend, but never under a condition that the backend itself is not
 * under. A line inside `<IfDefine BLUE>` does nothing for a backend outside
 * of it when BLUE is not defined.
 */
function anchorFinder(
  model: ConfigModel,
  backends: readonly Backend[],
): (backend: Backend) => Node {
  /** The first place per innermost condition around it; null for a place under no condition. */
  const first = new Map<Section | null, Node>();
  for (const { directive } of backends) {
    const anchor = serverLevelAnchor(model, directive);
    const condition = model.context(anchor).conditionals[0]?.section ?? null;
    if (!first.has(condition)) first.set(condition, anchor);
  }
  return ({ directive }) => {
    let best = first.get(null);
    for (const { section } of model.context(directive).conditionals) {
      const anchor = first.get(section);
      if (!anchor) continue;
      if (!best || anchor.range.start.offset < best.range.start.offset) {
        best = anchor;
      }
    }
    // The backend's own place is always among the candidates.
    return best ?? serverLevelAnchor(model, directive);
  };
}

interface ProxyVerdict {
  /** The message for a backend of the given scheme, such as "https". */
  message: (scheme: string) => string;
  severity?: Severity;
  /** True when adding `SSLProxyEngine on` to this server is the way out. */
  fixable: boolean;
}

const NOT_SWITCHED_ON: ProxyVerdict = {
  message: (scheme) =>
    `Nothing switches SSLProxyEngine on here, so every request for this ${scheme}:// backend fails with an error 500 (AH01961). Add "SSLProxyEngine on".`,
  fixable: true,
};

/** The same finding when the line cannot be added yet: the server does not know it without mod_ssl. */
const NO_MODULE: ProxyVerdict = {
  message: (scheme) =>
    `Nothing switches SSLProxyEngine on here, so every request for this ${scheme}:// backend fails with an error 500 (AH01961). Load mod_ssl and add "SSLProxyEngine on".`,
  fixable: false,
};

/** The same finding when the main server's lines are not all in view. */
const NOT_SWITCHED_ON_HERE: ProxyVerdict = {
  message: (scheme) =>
    `This file does not set "SSLProxyEngine on" for this ${scheme}:// backend, and without it every request fails with an error 500 (AH01961). Add the line unless another file has it.`,
  severity: "warning",
  fixable: true,
};

const switchedOff = (line: Directive): ProxyVerdict => ({
  message: (scheme) =>
    `Line ${lineOf(line)} switches SSLProxyEngine off, so every request for this ${scheme}:// backend fails with an error 500 (AH01961). Set it to on.`,
  fixable: false,
});

const proxyHttpsWithoutSslProxyEngine: Rule = {
  meta: {
    id: "proxy-https-without-sslproxyengine",
    severity: "error",
    description:
      'Requests are proxied to an https backend without "SSLProxyEngine on".',
    url: "https://httpd.apache.org/docs/2.4/mod/mod_ssl.html#sslproxyengine",
  },
  check({ model, document, report }) {
    // A .htaccess file cannot hold the switch, and the server configuration is not in view.
    if (model.fileKind === "htaccess") return;
    if (model.directives(...OTHER_PROXY_SWITCHES).length > 0) return;

    const backends: Backend[] = [];
    for (const directive of model.directives(
      "ProxyPass",
      "ProxyPassMatch",
      "BalancerMember",
      "RewriteRule",
      "SetHandler",
    )) {
      const backend = backendOf(model, directive);
      if (backend) backends.push(backend);
    }
    if (backends.length === 0) return;

    const whole = seesWholeServer(model);
    const switches = model.directives("SSLProxyEngine");
    const notOff = (line: Directive): boolean =>
      switchOf(model, [line]) !== "off";
    const anyOn = switches.some(notOff);
    const main = switchOf(model, model.directivesOf(null, "SSLProxyEngine"));

    // A <Proxy> section can switch it on for the backends it matches: in
    // its own virtual host, or everywhere when it is in the main server.
    // Sorted once, so that a file with many hosts is not read once per host.
    const hostsWithProxySwitch = new Set<Section | null>();
    for (const line of switches) {
      const where = model.context(line);
      if (where.inProxy && notOff(line)) {
        hostsWithProxySwitch.add(where.virtualHost);
      }
    }

    const judge = (host: Section | null): ProxyVerdict | null => {
      if (hostsWithProxySwitch.has(null) || hostsWithProxySwitch.has(host)) {
        return null;
      }
      const ownLines = model.directivesOf(host, "SSLProxyEngine");
      const own = switchOf(model, ownLines);
      if (own === "on" || own === "unknown") return null;
      if (host === null) {
        // Main-server proxy lines also work in a virtual host that has the switch on.
        if (anyOn || model.templates.any) return null;
        if (own === "off") return switchedOff(ownLines.at(-1)!);
        return whole ? NOT_SWITCHED_ON : NOT_SWITCHED_ON_HERE;
      }
      if (!seesWholeHost(model, host)) return null;
      if (own === "off") return switchedOff(ownLines.at(-1)!);
      // A virtual host without the line takes the main server's setting.
      if (main === "on" || main === "unknown") return null;
      return whole ? NOT_SWITCHED_ON : NOT_SWITCHED_ON_HERE;
    };

    const sslLoadable = model.modules.isLoaded(SSL_MODULE) !== "no";
    const byHost = new Map<Section | null, Backend[]>();
    for (const backend of backends) {
      const list = byHost.get(backend.host);
      if (list) list.push(backend);
      else byHost.set(backend.host, [backend]);
    }
    for (const [host, ofHost] of byHost) {
      const judged = judge(host);
      if (!judged) continue;
      const verdict =
        judged === NOT_SWITCHED_ON && !sslLoadable ? NO_MODULE : judged;
      const anchorOf = anchorFinder(model, ofHost);
      const fixesAt = new Map<Node, Fix[]>();
      const fixesFor = (backend: Backend): Fix[] => {
        if (!verdict.fixable || !sslLoadable) return [];
        const anchor = anchorOf(backend);
        let fixes = fixesAt.get(anchor);
        if (!fixes) {
          const edit = insertLineAbove(document, anchor, "SSLProxyEngine on");
          fixes = edit
            ? [
                {
                  title: 'Add "SSLProxyEngine on"',
                  edits: [edit],
                  // The line makes the server open TLS connections to the
                  // backend: a path that answered 500 starts to pass
                  // requests on. A person should see that first.
                  applicability: "manual",
                },
              ]
            : [];
          fixesAt.set(anchor, fixes);
        }
        return fixes;
      };
      for (const backend of ofHost) {
        report({
          at: backend.argument.range,
          message: verdict.message(backend.scheme),
          ...(verdict.severity ? { severity: verdict.severity } : {}),
          fixes: fixesFor(backend),
        });
      }
    }
  },
};

// Certificates

/** True when a scope names a certificate. Pass null for the main server. */
function hasCertificate(model: ConfigModel, scope: Section | null): boolean {
  if (model.directivesOf(scope, "SSLCertificateFile").length > 0) return true;
  // OpenSSL's own configuration commands can load a certificate too.
  return model
    .directivesOf(scope, "SSLOpenSSLConfCmd")
    .some((line) => line.args[0]?.value.toLowerCase() === "certificate");
}

/** True when mod_md is in use. It gets certificates for the hosts it manages, with no line in the virtual host. */
function usesManagedDomains(model: ConfigModel): boolean {
  return (
    model.everyDirective("MDomain").length > 0 ||
    model.sectionsNamed("MDomain", "MDomainSet").length > 0 ||
    model.modules.loadLine("md_module") !== undefined
  );
}

// ssl-engine-without-certificate

const sslEngineWithoutCertificate: Rule = {
  meta: {
    id: "ssl-engine-without-certificate",
    severity: "error",
    description:
      '"SSLEngine on" is set where no certificate is configured, so the server refuses to start.',
    url: "https://httpd.apache.org/docs/2.4/mod/mod_ssl.html#sslcertificatefile",
  },
  check({ model, report }) {
    if (model.fileKind === "htaccess") return;
    if (model.modules.isLoaded(SSL_MODULE) === "no") return;
    // A certificate of the main server is used by every virtual host without one.
    if (hasCertificate(model, null) || usesManagedDomains(model)) return;
    const whole = seesWholeServer(model);
    // The main server needs a certificate of its own as soon as its SSLEngine
    // is on. Certificates inside virtual hosts do not help it. In a part of a
    // configuration the line may be meant for a virtual host that includes
    // the file, so only a whole configuration is judged.
    const mainLines = model.directivesOf(null, "SSLEngine");
    const mainLine = mainLines.at(-1);
    if (
      whole &&
      mainLine &&
      switchOf(model, mainLines) === "on" &&
      mainLines.every((line) => model.context(line).live === "yes")
    ) {
      report({
        at: mainLine,
        message:
          "SSLEngine is on for the main server, which has no SSLCertificateFile, so the server refuses to start (AH02572). Move this line into the virtual hosts that use TLS, or add a certificate at server level.",
      });
    }
    for (const { section } of model.virtualHosts) {
      const lines = model.directivesOf(section, "SSLEngine");
      if (switchOf(model, lines) !== "on") continue;
      if (hasCertificate(model, section)) continue;
      if (!seesWholeHost(model, section)) continue;
      const { live, fileKind } = model.context(lines.at(-1)!);
      const refusal = andRefuses(fileKind, live);
      report({
        at: lines.at(-1)!,
        message: whole
          ? `SSLEngine is on, but no SSLCertificateFile applies to this virtual host, so the server ${refusal} (AH02572). Add SSLCertificateFile and SSLCertificateKeyFile.`
          : `SSLEngine is on, but this file gives the virtual host no SSLCertificateFile, and without one the server ${refusal} (AH02572). Add it here unless the main server has one.`,
        ...inPart("warning", whole && live === "yes"),
      });
    }
  },
};

// ssl-without-engine

/** The switches of other TLS modules. With one of them in the file, mod_ssl's lines say little. */
const OTHER_ENGINE_SWITCHES = ["TLSEngine", "GnuTLSEnable", "NSSEngine"];

/** The value of the last `Protocol` line of a scope in lower case; "unset" without one, "unknown" when it cannot be read. */
function protocolOf(model: ConfigModel, scope: Section | null): string {
  const last = model.directivesOf(scope, "Protocol").at(-1);
  if (!last) return "unset";
  return model.finalValue(last.args[0], last)?.toLowerCase() ?? "unknown";
}

const isEveryAddress = (host: string | null): boolean =>
  host === null || host === "0.0.0.0" || host === "::";

/** The `Listen` lines of one port, as far as the protocol `https` goes. */
interface HttpsListeners {
  /** The addresses of the lines with `https`, as written; lines without an address are not in it. */
  hosts: Set<string>;
  /** True when a line with `https` is for every address. */
  everyAddress: boolean;
  /** True when a line with `https` is for one address. */
  oneAddress: boolean;
  /** True when a line with `https` is for a host name. */
  hostName: boolean;
  /** True when the protocol of a line cannot be read. */
  unreadable: boolean;
}

/** Sorts the `Listen` lines by port, once, so that each virtual host looks up its own port only. */
function httpsListeners(listens: ListenFacts): Map<number, HttpsListeners> {
  const byPort = new Map<number, HttpsListeners>();
  for (const listen of listens.lines) {
    let entry = byPort.get(listen.port);
    if (!entry) {
      entry = {
        hosts: new Set(),
        everyAddress: false,
        oneAddress: false,
        hostName: false,
        unreadable: false,
      };
      byPort.set(listen.port, entry);
    }
    if (listen.protocol === null) entry.unreadable = true;
    if (listen.protocol !== "https") continue;
    if (listen.host !== null) entry.hosts.add(listen.host);
    if (isEveryAddress(listen.host)) entry.everyAddress = true;
    else {
      entry.oneAddress = true;
      if (listen.family === "name") entry.hostName = true;
    }
  }
  return byPort;
}

/**
 * Whether a `Listen` line gives the virtual host the protocol `https`,
 * which makes mod_ssl switch TLS on by itself when a certificate is there.
 * The server compares the two addresses after it has resolved them:
 *
 * - "yes": a `Listen` with `https` has the very same address and port.
 * - "maybe": both sides mean "every address", or one is a host name. What
 *   they resolve to depends on the system.
 * - "unknown": a `Listen` line that could match cannot be read (a template
 *   tag, a `${NAME}` without a value).
 * - "no": no `Listen` line with `https` can match.
 */
function httpsByListen(
  addresses: readonly HostAddress[],
  complete: boolean,
  byPort: ReadonlyMap<number, HttpsListeners>,
): "yes" | "maybe" | "unknown" | "no" {
  let result: "maybe" | "unknown" | "no" = complete ? "no" : "unknown";
  for (const address of addresses) {
    const listeners = address.port === null ? null : byPort.get(address.port);
    if (!listeners) continue;
    if (listeners.hosts.has(address.written)) return "yes";
    const maybe = address.wildcard
      ? listeners.everyAddress
      : address.family === "name"
        ? listeners.oneAddress
        : listeners.hostName;
    if (maybe) result = "maybe";
    else if (listeners.unreadable && result === "no") result = "unknown";
  }
  return result;
}

/**
 * The certificate line of a host to put `SSLEngine on` above: the first one
 * that stands under no condition inside the host. A line added inside
 * `<IfDefine X>` would not switch TLS on for a certificate outside of it.
 * When every certificate stands under the same condition, the first one
 * will do. Undefined when no place is certainly right.
 */
function engineAnchor(
  model: ConfigModel,
  host: Section,
  certificates: readonly Directive[],
): Directive | undefined {
  const outside = model.context(host).conditionals.length;
  /** The conditions between the host's tag and the line, innermost first. */
  const inner = (line: Directive): Section[] => {
    const all = model.context(line).conditionals;
    return all
      .slice(0, all.length - outside)
      .map((conditional) => conditional.section);
  };
  const free = certificates.find((line) => inner(line).length === 0);
  if (free) return free;
  const [first, ...rest] = certificates;
  if (!first) return undefined;
  const condition = inner(first)[0];
  return rest.every((line) => inner(line)[0] === condition) ? first : undefined;
}

const sslWithoutEngine: Rule = {
  meta: {
    id: "ssl-without-engine",
    severity: "warning",
    description:
      "A virtual host has TLS settings or uses port 443, but nothing switches TLS on.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_ssl.html#sslengine",
  },
  check({ model, document, report }) {
    if (model.fileKind === "htaccess") return;
    if (model.modules.isLoaded(SSL_MODULE) === "no") return;
    if (model.directives(...OTHER_ENGINE_SWITCHES).length > 0) return;
    // SSLEngine of the main server reaches every virtual host without a line of its own.
    const main = switchOf(model, model.directivesOf(null, "SSLEngine"));
    if (main === "on" || main === "unknown") return;

    const whole = seesWholeServer(model);
    const mainCertificate = hasCertificate(model, null);
    const mainProtocol = protocolOf(model, null);
    const listens = model.listenFacts;
    const listeners = once(() => httpsListeners(listens));
    const plainOn443 = listens.lines.some(
      (line) =>
        line.port === 443 && line.protocolWritten && line.protocol !== "https",
    );

    for (const { section } of model.virtualHosts) {
      if (model.directivesOf(section, "SSLEngine").length > 0) continue;
      if (!seesWholeHost(model, section)) continue;
      const written = hostAddressesOf(model, section);
      if (!written) continue;
      // An address that no Listen line opens serves nothing, plain or not.
      // A host with no other address is the finding of vhost-port-not-listened.
      const addresses = addressesListened(model, written);
      if (addresses.length === 0) continue;
      const ownCertificates = model.directivesOf(section, "SSLCertificateFile");
      const ownCertificate = hasCertificate(model, section);
      const on443 = addresses.some((address) => address.port === 443);
      if (!ownCertificate && !on443) continue;

      if (!ownCertificate && !mainCertificate) {
        // Without a certificate the server never switches TLS on by itself.
        if (plainOn443) continue;
        report({
          at: section,
          message: whole
            ? 'This virtual host uses port 443 but has no "SSLEngine on" and no certificate, so it serves plain HTTP there. Add SSLEngine, SSLCertificateFile and SSLCertificateKeyFile, or use another port.'
            : 'This virtual host uses port 443 but has no SSLEngine line and no certificate, so it serves plain HTTP there unless the main server sets both. Add "SSLEngine on" and a certificate here.',
          ...inPart("information", whole),
        });
        continue;
      }

      const own = protocolOf(model, section);
      const protocol = own === "unset" ? mainProtocol : own;
      if (protocol === "https" || protocol === "unknown") continue;
      const byListen = httpsByListen(addresses, listens.complete, listeners());
      if (byListen === "yes") continue;

      const anchor = engineAnchor(model, section, ownCertificates);
      const edit = anchor && insertLineAbove(document, anchor, "SSLEngine on");
      // Whether the host is meant for TLS at all is the user's call: on a
      // plain HTTP port the line would break it.
      const fixes: Fix[] = edit
        ? [
            {
              title: 'Add "SSLEngine on"',
              edits: [edit],
              applicability: "manual",
            },
          ]
        : [];
      if (byListen === "maybe") {
        report({
          at: section,
          severity: "information",
          message:
            'This virtual host has no SSLEngine line and relies on the https protocol of a Listen line to switch TLS on, which does not work on every system. Add "SSLEngine on" to make it certain.',
          fixes,
        });
        continue;
      }
      // With a Listen line that cannot be read, the file does not say enough either.
      const sure = whole && byListen === "no";
      report({
        at: section,
        message: sure
          ? 'This virtual host has a certificate, but nothing switches TLS on, so it serves plain HTTP. Add "SSLEngine on".'
          : 'This virtual host has a certificate but no SSLEngine line, so it serves plain HTTP unless a Listen line or the main server switches TLS on. Add "SSLEngine on" to make it certain.',
        ...inPart("information", sure),
        fixes,
      });
    }
  },
};

export const rules: Rule[] = [
  proxyHttpsWithoutSslProxyEngine,
  sslEngineWithoutCertificate,
  sslWithoutEngine,
];
