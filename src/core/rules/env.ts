/**
 * Rules about request environment variables that are read where nothing
 * has set them.
 *
 * A variable read inside a Content-Security-Policy nonce is left to
 * `csp-nonce-unset-variable` (see `nonceReaders` in `csp-headers.ts`). A
 * variable that is set, but too late for its reader, is left to the
 * `env-*-too-late` rules and to `env-unique-id-at-server-level`.
 */
import {
  isCgiVariable,
  isSpecialVariable,
  phaseRank,
  type ConfigModel,
  type EnvReader,
  type EnvResolution,
  type EnvSetter,
  type HeaderLine,
  type ScopedDirective,
  type SetterMatch,
} from "../analysis/index.ts";
import type { Directive, Section } from "../ast.ts";
import type { Fix, Severity } from "../diagnostic.ts";
import {
  describeSkipped,
  elsewhere,
  hasFilledInLines,
  hasPlaceholder,
  isEarlyRead,
  lineOf,
  macroMayBring,
  missingAutoVariable,
  nonceReaders,
  placeOf,
  seesWholeConfig,
  skippedSetter,
  soOrUnless,
} from "./csp-headers.ts";
import { readsTlsVariableEarly } from "./phase.ts";
import type { Rule } from "./types.ts";

const ENV_URL = "https://httpd.apache.org/docs/2.4/env.html";

/** What the server does at a reader whose variable is missing, as the end of a sentence. */
function effectOf(reader: EnvReader): string {
  switch (reader.kind) {
    case "header-format":
      return 'this prints "(null)"';
    case "log-format":
      return 'this logs "-"';
    case "env-condition":
      return reader.negated
        ? "this condition is always true"
        : "this condition is never true and the line never applies";
    case "require-env":
      return reader.negated
        ? "this never refuses anyone"
        : "this never grants access";
    case "access-compat-env":
      return reader.negated ? "this always matches" : "this never matches";
    case "setenvif-attribute":
      return "the test sees an empty value, unless the client sends a header of that name";
    default:
      return "this is always empty";
  }
}

/** Notes that modules of the server set. `reqenv()` and `env()` look in the notes before the environment. */
const KNOWN_NOTES = new Set([
  "error-notes",
  "variant-list",
  "forensic-id",
  "cookie",
  "ratio",
  "instream",
  "outstream",
  "proxy-status",
  "proxy-source-port",
  "ssl-access-forbidden",
  "ssl-renegotiate-forbidden",
  "ssl-secure-reneg",
  "mod_userdir_user",
]);

/** The notes a reader in an expression may mean: the well-known ones and the targets of `Header note`. */
function noteNames(model: ConfigModel): ReadonlySet<string> {
  const names = new Set(KNOWN_NOTES);
  for (const directive of model.directives("Header", "DeflateFilterNote")) {
    if (directive.name.toLowerCase() === "deflatefilternote") {
      const name = directive.args.at(-1);
      if (name) names.add(name.value.toLowerCase());
      continue;
    }
    const line = model.headerLine(directive);
    if (line?.action === "note" && line.value) {
      names.add(line.value.value.toLowerCase());
    }
  }
  return names;
}

const readsExpression = (reader: EnvReader): boolean =>
  reader.kind === "reqenv" || reader.kind === "env" || reader.kind === "osenv";

/**
 * True when the same line reads the variable in its value and has
 * `env=VAR` for it. The finding is then reported once, on the condition.
 */
function guardsOwnLine(model: ConfigModel, reader: EnvReader): boolean {
  return (
    reader.kind === "env-condition" &&
    !reader.negated &&
    model.env
      .readersIn(reader.node)
      .some((other) => other.guarded && other.key === reader.key)
  );
}

/** True when the server's own start-up environment is a likely home of the variable. */
function mayBeStartupVariable(
  reader: EnvReader,
  resolution: EnvResolution,
  knownDefines: readonly string[] | undefined,
): boolean {
  return (
    reader.osFallback &&
    (resolution.passEnv ||
      resolution.startup ||
      (knownDefines?.includes(reader.name) ?? false))
  );
}

/** Adds a value to the list a map keeps under a key. */
function add<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** The lines that set a variable, sorted by where they stand. */
interface SettersByPlace {
  /** Outside every directory-like section, by virtual host; null is the main server. */
  byHost: Map<Section | null, EnvSetter[]>;
  /** Inside a directory-like section, by the innermost one. */
  bySection: Map<Section, EnvSetter[]>;
}

const placeCache = new WeakMap<ConfigModel, Map<string, SettersByPlace>>();

function settersByPlace(model: ConfigModel): Map<string, SettersByPlace> {
  let byKey = placeCache.get(model);
  if (byKey) return byKey;
  byKey = new Map();
  placeCache.set(model, byKey);
  for (const setter of model.env.setters) {
    if (setter.unset) continue;
    let places = byKey.get(setter.key);
    if (!places) {
      places = { byHost: new Map(), bySection: new Map() };
      byKey.set(setter.key, places);
    }
    const inner = setter.context.directories.at(-1);
    if (inner) add(places.bySection, inner.section, setter);
    else add(places.byHost, setter.context.virtualHost, setter);
  }
  return byKey;
}

/**
 * True when a line that certainly covers the reader sets the variable
 * before the reader looks: a line of a section around the reader, of a
 * `<Directory>` for the same folder or one above it, or of its server
 * outside every section. The model then answers "set", so neither rule
 * below has a finding.
 *
 * It is asked first because the model's full answer lists every line that
 * sets the variable. A file with a thousand virtual hosts that each set and
 * read the same name (`SetEnvIf ... dontlog`, `CustomLog ... env=!dontlog`)
 * would cost a thousand times a thousand steps that way.
 */
function setNearby(model: ConfigModel, reader: EnvReader): boolean {
  const places = settersByPlace(model).get(reader.key);
  if (!places) return false;
  const readerRank = phaseRank(reader.phase);
  const offset = reader.node.range.start.offset;
  const host = reader.context.virtualHost;
  const chain = reader.context.directories;
  const inner = chain.at(-1);
  /** In one step of a request, outer places run first; in one place, file order decides. */
  const inTime = (setter: EnvSetter, outer: boolean): boolean => {
    const rank = phaseRank(setter.phase);
    if (rank !== readerRank) return rank < readerRank;
    return outer || setter.directive.range.start.offset < offset;
  };
  const setIn = (section: Section, outer: boolean): boolean =>
    (places.bySection.get(section) ?? []).some((setter) =>
      inTime(setter, outer),
    );
  for (const around of chain) {
    if (setIn(around.section, around !== inner)) return true;
  }
  const outermost = chain[0];
  if (
    places.bySection.size > 0 &&
    outermost?.plainDirectory &&
    outermost.path !== null
  ) {
    // Other <Directory> sections for the same folder or a folder above it.
    const cover = model.directoriesCovering(outermost.path, host);
    for (let layer = cover.layer; layer; layer = layer.parent) {
      for (const other of layer.sections) {
        if (
          other.section !== outermost.section &&
          setIn(other.section, false)
        ) {
          return true;
        }
      }
    }
  }
  const own = places.byHost.get(host) ?? [];
  if (own.some((setter) => inTime(setter, inner !== undefined))) return true;
  if (host === null) return false;
  // A virtual host may not run the main server's rewrite rules; the model knows.
  return (places.byHost.get(null) ?? []).some(
    (setter) => setter.kind !== "RewriteRule" && inTime(setter, true),
  );
}

const envReadNeverSet: Rule = {
  meta: {
    id: "env-read-never-set",
    severity: "warning",
    description:
      "An environment variable is read but nothing in the configuration sets it.",
    url: ENV_URL,
  },
  check({ model, options, report }) {
    // A line that the template fills in may set any variable.
    if (hasFilledInLines(model)) return;
    const owned = nonceReaders(model);
    const notes = noteNames(model);
    const place = seesWholeConfig(model) ? "this configuration" : "this file";
    const tlsRuleOn = options.rules?.["env-ssl-variable-too-late"] !== "off";
    for (const reader of model.env.readers) {
      if (owned.has(reader) || reader.guarded) continue;
      if (isEarlyRead(reader)) continue;
      // Read before mod_ssl sets it, whatever SSLOptions says: one finding, by the rule about that.
      if (tlsRuleOn && readsTlsVariableEarly(reader)) continue;
      // The attribute of SetEnvIf is a request header first.
      if (reader.kind === "setenvif-attribute") continue;
      if (hasPlaceholder(reader.name)) continue;
      if (setNearby(model, reader)) continue;
      const resolution = model.env.resolve(reader);
      if (resolution.status !== "never-set") continue;
      // A macro that is used here may set it.
      if (resolution.macro !== "no") continue;
      // A line that removes the variable shows the writer expects it from somewhere else.
      if (resolution.unsetters.length > 0) continue;
      if (reader.kind === "env-condition" && isSpecialVariable(reader.name)) {
        continue;
      }
      if (readsExpression(reader) && notes.has(reader.key)) continue;
      if (mayBeStartupVariable(reader, resolution, options.knownDefines)) {
        continue;
      }
      const missing = missingAutoVariable(model, reader, resolution);
      if (resolution.auto && missing === null) continue;
      const skipped = skippedSetter(model, reader.name);

      const severity: Severity | undefined =
        !seesWholeConfig(model) ||
        reader.negated ||
        reader.osFallback ||
        guardsOwnLine(model, reader)
          ? "information"
          : undefined;
      const name = reader.name;
      let message: string;
      const so = soOrUnless(model);
      const setIt = `Set ${name}, or correct the name if it is misspelt.`;
      if (missing !== null) {
        const asksModSsl =
          reader.kind === "header-format" &&
          resolution.auto?.variable.source === "ssl-std-env-vars";
        message = `${missing.why}${so}${effectOf(reader)}. ${
          asksModSsl
            ? `Use %{${name}}s, which asks mod_ssl directly.`
            : missing.remedy
        }`;
      } else if (reader.osFallback) {
        message = `No directive in ${place} sets ${name}, so this is empty unless ${
          seesWholeConfig(model) ? "" : `${elsewhere(model)} sets it or `
        }${name} is in the environment the server starts with. Set it there or with a directive.`;
      } else if (skipped) {
        message = `The only line that sets ${name} is ${describeSkipped(skipped)}${so}${effectOf(reader)}. Set ${name} outside that section too.`;
      } else if (reader.kind === "reqenv") {
        message = `Nothing in ${place} sets ${name}${so}${effectOf(reader)}. Set ${name}, or read it with env('${name}') if the server is started with it: reqenv() does not look there.`;
      } else {
        message = `Nothing in ${place} sets ${name}${so}${effectOf(reader)}. ${setIt}`;
      }
      report({ at: reader.range, severity, message });
    }
  },
};

/** True for a reader in a `Header` or `RequestHeader` value, where a missing variable shows up in the output. */
function printsIntoHeader(model: ConfigModel, reader: EnvReader): boolean {
  if (reader.node.type !== "directive") return false;
  const line = model.headerLine(reader.node);
  return line !== null && reader.argument === line.formatArg;
}

const headerHasCondition = (model: ConfigModel, reader: EnvReader): boolean =>
  reader.node.type === "directive" &&
  model.headerLine(reader.node)?.clause != null;

/** How many different places the given lines are in: a section, or a line outside every section. */
function countPlaces(setters: Iterable<EnvSetter>): number {
  // Counted by the section itself, which costs less than writing its text.
  const places = new Set<unknown>();
  for (const setter of setters) {
    places.add(
      setter.context.directories.at(-1)?.section ??
        setter.context.virtualHost ??
        setter.directive,
    );
  }
  return places.size;
}

/** For each name, how many lines set it and in how many places, counted once for a model. */
const placesOfName = new WeakMap<
  ConfigModel,
  Map<string, { lines: number; places: number }>
>();

function describeSetters(
  model: ConfigModel,
  name: string,
  setters: readonly SetterMatch[],
): string {
  // One name can be set in thousands of sections and read in as many. The
  // readers then all get the full list, and counting it for each takes too long.
  let byName = placesOfName.get(model);
  if (!byName) {
    byName = new Map();
    placesOfName.set(model, byName);
  }
  const key = name.toLowerCase();
  let all = byName.get(key);
  if (!all) {
    const lines = model.env.settersOf(name).filter((setter) => !setter.unset);
    all = { lines: lines.length, places: countPlaces(lines) };
    byName.set(key, all);
  }
  const others =
    (setters.length === all.lines
      ? all.places
      : countPlaces(setters.map((match) => match.setter))) - 1;
  const first = placeOf(setters[0]!.setter);
  if (others === 0) return first;
  return `${first} and ${others} other ${others === 1 ? "place" : "places"}`;
}

const envReadOutOfScope: Rule = {
  meta: {
    id: "env-read-out-of-scope",
    severity: "warning",
    description:
      "An environment variable is read in a place that none of the directives that set it can reach.",
    url: ENV_URL,
  },
  check({ model, options, report }) {
    if (hasFilledInLines(model)) return;
    const owned = nonceReaders(model);
    for (const reader of model.env.readers) {
      if (owned.has(reader) || reader.guarded) continue;
      if (isEarlyRead(reader)) continue;
      if (hasPlaceholder(reader.name)) continue;
      if (setNearby(model, reader)) continue;
      const resolution = model.env.resolve(reader);
      const { status } = resolution;
      if (status !== "out-of-scope" && status !== "partly") continue;
      if (resolution.macro !== "no") continue;
      if (mayBeStartupVariable(reader, resolution, options.knownDefines)) {
        continue;
      }
      const name = reader.name;
      const mainServer = reader.context.virtualHost === null;

      // What the main server configures also runs for every virtual host, so a
      // variable of one virtual host is there for part of the requests.
      const partly =
        status === "partly" ||
        (mainServer &&
          resolution.setters.every(
            (match) => match.scope === "other-virtual-host",
          ));
      if (partly) {
        // A condition or a log field is the normal way to deal with "set for some requests".
        if (!printsIntoHeader(model, reader)) continue;
        const setters =
          status === "partly" ? resolution.visible : resolution.setters;
        report({
          at: reader.range,
          severity: "information",
          message: `${name} is only set inside ${describeSetters(model, name, setters)}, so for the other requests that reach this line, ${effectOf(reader)}. ${
            headerHasCondition(model, reader)
              ? `Set ${name} for those requests too.`
              : `Add "env=${name}" to skip the line for them.`
          }`,
        });
        continue;
      }

      const first = resolution.setters[0]!;
      let why: string;
      let remedy: string;
      const rule = resolution.notInherited[0];
      if (rule) {
        why = `${name} is set by a RewriteRule of the main server (line ${lineOf(rule.setter.directive)}), which a virtual host does not run`;
        remedy = `Set ${name} in the virtual host, or add "RewriteOptions Inherit" there.`;
      } else if (first.scope === "other-virtual-host") {
        why = `${name} is only set in another virtual host, ${describeSetters(model, name, resolution.setters)}`;
        remedy = `Set ${name} in this virtual host too.`;
      } else {
        why = `${name} is only set inside ${describeSetters(model, name, resolution.setters)}, which does not cover this line`;
        remedy = `Set ${name} in a place that covers this line.`;
      }
      const severity: Severity | undefined =
        !seesWholeConfig(model) ||
        reader.negated ||
        guardsOwnLine(model, reader)
          ? "information"
          : undefined;
      report({
        at: reader.range,
        severity,
        message: `${why}${
          seesWholeConfig(model) ? ", so here " : soOrUnless(model)
        }${effectOf(reader)}. ${remedy}`,
      });
    }
  },
};

/** CGI variables that an expression gives under the same name and with the same value. */
const SAME_IN_EXPRESSIONS = new Set(
  (
    "REMOTE_ADDR REMOTE_PORT REMOTE_USER REQUEST_METHOD REQUEST_SCHEME QUERY_STRING " +
    "SERVER_NAME SERVER_PORT SERVER_ADMIN SERVER_SOFTWARE SERVER_PROTOCOL DOCUMENT_ROOT " +
    "CONTEXT_PREFIX CONTEXT_DOCUMENT_ROOT SCRIPT_FILENAME PATH_INFO AUTH_TYPE HTTP_HOST " +
    "HTTP_USER_AGENT HTTP_REFERER HTTP_COOKIE HTTP_ACCEPT HTTP_FORWARDED HTTP_PROXY_CONNECTION"
  ).split(" "),
);

/** Expression variables with a CGI name whose value is not always what the CGI variable holds. */
const SIMILAR_IN_EXPRESSIONS = new Set([
  "REQUEST_URI",
  "REMOTE_HOST",
  "CONTENT_TYPE",
]);

/** The log format field that gives what a CGI variable would. */
const LOG_FIELDS: Readonly<Record<string, string>> = {
  REMOTE_ADDR: "%a",
  REMOTE_HOST: "%h",
  REMOTE_USER: "%u",
  REMOTE_PORT: "%{remote}p",
  REQUEST_URI: "%U%q",
  REQUEST_METHOD: "%m",
  QUERY_STRING: "%q",
  SERVER_NAME: "%v",
  SERVER_PORT: "%p",
  SERVER_PROTOCOL: "%H",
  SCRIPT_FILENAME: "%f",
};

/** The request header behind `HTTP_X_FORWARDED_FOR`: `X-Forwarded-For`. */
const headerOfCgiName = (upper: string): string =>
  upper
    .slice(5)
    .toLowerCase()
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("-");

/** What to write in place of `%{NAME}e` in a header value. */
function expressionFor(upper: string): string | null {
  if (SAME_IN_EXPRESSIONS.has(upper) || SIMILAR_IN_EXPRESSIONS.has(upper)) {
    return `%{${upper}}`;
  }
  if (upper.startsWith("HTTP_") && upper.length > 5) {
    return `%{req:${headerOfCgiName(upper)}}`;
  }
  return null;
}

/** Handlers and filters under which the CGI variables are in the environment when `Header` runs. */
const CGI_HANDLER = /cgi|fcgi|php|server-parsed|wsgi|perl-script|modperl/i;

/** Proxy targets whose module fills in the CGI variables, as a CGI handler does. */
const CGI_BACKEND = /^(?:fcgi|scgi|uwsgi|ajp):/i;

/** The directives that can hand a request to a CGI-style handler, the SSI filter or such a backend. */
const CGI_MAKERS = [
  "SetHandler",
  "AddHandler",
  "SetOutputFilter",
  "AddOutputFilter",
  "AddOutputFilterByType",
  "ProxyPass",
  "ProxyPassMatch",
];

/**
 * True when the requests a `Header` line sees are served in a way that
 * fills in the CGI variables: a CGI-style handler or the SSI filter in the
 * line's own section, or a proxy to a FastCGI-style backend above it.
 */
function servedByCgi(model: ConfigModel, node: Directive): boolean {
  // A macro that is used here may bring such a line.
  if (macroMayBring(model, node, ...CGI_MAKERS)) return true;
  // Looked at one by one, nearest first: the first that fits is enough.
  for (const { directive, level } of model.scope.eachInScope(
    node,
    ...CGI_MAKERS,
  )) {
    if (fillsInCgi(directive, level)) return true;
  }
  return false;
}

/** The same for one such line, by the place it stands in. */
function fillsInCgi(
  directive: Directive,
  level: ScopedDirective["level"],
): boolean {
  const first = directive.args[0];
  if (!first) return false;
  if (/^proxypass/i.test(directive.name)) {
    return directive.args.some(
      (arg) => arg.templated || CGI_BACKEND.test(arg.value),
    );
  }
  // AddHandler and AddOutputFilter go by file extension. At server level
  // they leave the other files to the default handler. SetHandler and
  // SetOutputFilter take every request of the place they stand in.
  const everyRequest = /^set/i.test(directive.name);
  if (!everyRequest && level !== "section" && level !== "directory") {
    return false;
  }
  if (first.templated) return true;
  return /handler$/i.test(directive.name)
    ? CGI_HANDLER.test(first.value)
    : first.value
        .split(";")
        .some((word) => word.trim().toLowerCase() === "includes");
}

/**
 * A value with more variables than this gets no rewrite. Each of its
 * findings would carry an edit for each of the variables, and no one writes
 * such a header by hand.
 */
const MOST_REWRITTEN = 50;

/**
 * Rewrites `"...%{NAME}e..."` to `"expr=...%{NAME}..."`. Offered only when
 * every `%` of the value is such a variable, each one has the same value as
 * an expression variable, and nothing else in the text means something else
 * in an expression string.
 */
function expressionFix(model: ConfigModel, line: HeaderLine): Fix[] {
  const value = line.value;
  if (!value || value !== line.formatArg || line.valueExpr !== null) return [];
  if (value.templated || (value.variables?.length ?? 0) > 0) return [];
  const tokens = line.format;
  if (tokens.length > MOST_REWRITTEN) return [];
  if (/['$\\]/.test(value.value)) return [];
  const percents = value.value.split("%").length - 1;
  if (tokens.length === 0 || percents !== tokens.length) return [];
  const convertible = tokens.every(
    (token) =>
      token.spec === "e" &&
      token.arg !== null &&
      SAME_IN_EXPRESSIONS.has(token.arg.toUpperCase()),
  );
  if (!convertible) return [];
  const start = model.exactRangeIn(value, 0, 0)?.start;
  const letters = tokens.map((token) =>
    model.exactRangeIn(value, token.end - 1, token.end),
  );
  if (!start || letters.includes(null)) return [];
  return [
    {
      title: 'Use expression variables: "expr=..."',
      // The header gets another value than before: the client's address, say, where it held "(null)".
      applicability: "manual",
      edits: [
        { range: { start, end: start }, newText: "expr=" },
        ...letters.map((range) => ({ range: range!, newText: "" })),
      ],
    },
  ];
}

const envCgiVariableNotSet: Rule = {
  meta: {
    id: "env-cgi-variable-not-set",
    severity: "warning",
    description:
      "A header or log line reads a CGI variable from the environment, where it is not set for static files and proxied requests.",
    url: "https://httpd.apache.org/docs/2.4/expr.html#vars",
  },
  check({ model, report }) {
    if (hasFilledInLines(model)) return;
    for (const reader of model.env.readers) {
      const { kind, node } = reader;
      if (
        kind !== "header-format" &&
        kind !== "env-condition" &&
        kind !== "log-format"
      ) {
        continue;
      }
      if (node.type !== "directive") continue;
      const upper = reader.name.toUpperCase();
      if (!isCgiVariable(upper) || upper === "HTTP_SESSION") continue;
      if (isEarlyRead(reader)) continue;
      // With "env=NAME" on the line nothing is printed; the condition is reported instead.
      if (reader.guarded) continue;
      const resolution = model.env.resolve(reader);
      if (
        resolution.setterCount > 0 ||
        resolution.known ||
        resolution.opaque ||
        resolution.macro !== "no"
      ) {
        continue;
      }
      const name = reader.name;
      const line = model.headerLine(node);

      const expression = expressionFor(upper);
      const condition = `this condition is ${reader.negated ? "always" : "never"} true`;
      const testIt = expression
        ? `Test it with an expression: "expr=${reader.negated ? "-z" : "-n"} ${expression}".`
        : 'Test the request with "expr=" instead.';

      if (!line) {
        // CustomLog and LogFormat: a dash is harmless, and the format has fields of its own.
        const field = LOG_FIELDS[upper];
        const header = upper.startsWith("HTTP_")
          ? `%{${headerOfCgiName(upper)}}i`
          : undefined;
        const instead = field ?? header;
        report({
          at: reader.range,
          severity: "information",
          message:
            kind === "log-format"
              ? `${name} is only in the environment for CGI and SSI requests, so for other requests this logs "-". ${instead ? `Use ${instead}.` : "Use a format field of the request instead."}`
              : `${name} is only in the environment for CGI and SSI requests, so for other requests ${condition}. ${testIt}`,
        });
        continue;
      }

      if (kind === "env-condition") {
        if (line.direction === "response" && servedByCgi(model, node)) continue;
        report({
          at: reader.range,
          message:
            line.direction === "request"
              ? `${name} is not in the environment when RequestHeader runs, so ${condition}. ${testIt}`
              : `${name} is only in the environment for CGI and SSI requests, so for other requests ${condition}. ${testIt}`,
        });
        continue;
      }

      const instead = expression
        ? `Use "expr=${expression}".`
        : 'Build the value with "expr=" instead.';
      if (line.direction === "request") {
        report({
          at: reader.range,
          message: `CGI and SSI handlers put ${name} into the environment, and they run after RequestHeader, so this sends "(null)". ${instead}`,
          fixes: expressionFix(model, line),
        });
        continue;
      }
      if (servedByCgi(model, node)) continue;
      report({
        at: reader.range,
        message: `${name} is only in the environment for CGI and SSI requests, so for static files and proxied requests this prints "(null)". ${instead}`,
        fixes: expressionFix(model, line),
      });
    }
  },
};

/** A substitution with a scheme sends a redirect to the client, so the request does not start again. */
const EXTERNAL_TARGET = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/**
 * True for a reader that looks at the request as it first arrived, where a
 * variable still has its own name: the `env=` or `expr=` condition of a
 * `CustomLog`, and a log field written `%<{VAR}e`. Measured on httpd
 * 2.4.67: after a per-directory rewrite `CustomLog ... env=VAR` writes its
 * line, while `%{VAR}e` and `%>{VAR}e` log "-".
 */
function readsFirstRequest(
  model: ConfigModel,
  text: string,
  reader: EnvReader,
): boolean {
  if (reader.node.type !== "directive") return false;
  if (reader.kind === "log-format") {
    const written = text.slice(
      reader.range.start.offset,
      reader.range.end.offset,
    );
    return /^%[^{]*</.test(written);
  }
  const log = model.customLog(reader.node);
  return log !== null && reader.argument === log.clause;
}

/** The readers of one variable, sorted by where they stand. */
interface ReadersByPlace {
  /** All of them, in file order. */
  all: readonly EnvReader[];
  /** Those outside every section, by virtual host; null is the main server. */
  loose: Map<Section | null, EnvReader[]>;
  /** Those inside a section, by every section around them. */
  around: Map<Section, EnvReader[]>;
  /** Those inside a section, by the innermost one. */
  inner: Map<Section, EnvReader[]>;
  /** Those inside a section, in file order. */
  placed: EnvReader[];
}

function sortReaders(readers: readonly EnvReader[]): ReadersByPlace {
  const sorted: ReadersByPlace = {
    all: readers,
    loose: new Map(),
    around: new Map(),
    inner: new Map(),
    placed: [],
  };
  for (const reader of readers) {
    const chain = reader.context.directories;
    const innermost = chain.at(-1);
    if (!innermost) {
      add(sorted.loose, reader.context.virtualHost, reader);
      continue;
    }
    sorted.placed.push(reader);
    add(sorted.inner, innermost.section, reader);
    for (const each of chain) add(sorted.around, each.section, reader);
  }
  return sorted;
}

/**
 * A reader that the rule's variable does not reach under its own name: one
 * whose requests the rule can apply to. The nearest is taken: one in the
 * rule's own section or below it, then one in a section around it, then
 * one outside every section, then any other the rule may reach.
 *
 * The near places are looked up, not searched. A file with thousands of
 * sections that each set and read the same name would otherwise compare
 * every rule with every reader.
 */
function victimOf(
  model: ConfigModel,
  setter: EnvSetter,
  readers: ReadersByPlace,
): EnvReader | undefined {
  const other = (reader: EnvReader): boolean =>
    reader.node !== setter.directive;
  const chain = setter.context.directories;
  const innermost = chain.at(-1);
  const host = setter.context.virtualHost;
  // A .htaccess file: every line of the file is in the rule's folder.
  if (!innermost) {
    return readers.all.find(
      (reader) =>
        other(reader) && (host === null || reader.context.virtualHost === host),
    );
  }
  const below = readers.around.get(innermost.section)?.find(other);
  if (below) return below;
  for (let i = chain.length - 2; i >= 0; i--) {
    const above = readers.inner.get(chain[i]!.section)?.find(other);
    if (above) return above;
  }
  // A line outside every section sees the requests of each section of its server.
  if (host !== null) {
    const outside = readers.loose.get(host)?.find(other);
    if (outside) return outside;
  } else {
    for (const list of readers.loose.values()) {
      const outside = list.find(other);
      if (outside) return outside;
    }
  }
  return readers.placed.find((reader) => {
    if (!other(reader)) return false;
    const relation = model.scope.relateContexts(setter.context, reader.context);
    return relation !== "sibling" && relation !== "other-virtual-host";
  });
}

const envRewriteRedirectPrefix: Rule = {
  meta: {
    id: "env-rewrite-redirect-prefix",
    severity: "warning",
    description:
      "A per-directory RewriteRule sets a variable while it rewrites to another path, after which the variable is named REDIRECT_VAR.",
    url: "https://httpd.apache.org/docs/2.4/custom-error.html#variables",
  },
  check({ model, document, report }) {
    const { text } = document;
    // Sorted once for each variable name, so a long file stays fast.
    const sorted = new Map<string, ReadersByPlace | null>();
    const readersOf = (name: string): ReadersByPlace | null => {
      const key = name.toLowerCase();
      let found = sorted.get(key);
      if (found !== undefined) return found;
      // Any other line that sets it runs again on the restarted request.
      const setAgain = model.env
        .settersOf(name)
        .some((other) => !other.unset && !other.renamedByRedirect);
      // A line that reads the new name shows the writer knows about it. A
      // log condition does not count: REDIRECT_VAR is never set where it looks.
      const readsNewName = model.env
        .readersOf(`REDIRECT_${name}`)
        .some((reader) => !readsFirstRequest(model, text, reader));
      found =
        setAgain || readsNewName
          ? null
          : sortReaders(
              model.env
                .readersOf(name)
                .filter((reader) => !readsFirstRequest(model, text, reader)),
            );
      sorted.set(key, found);
      return found;
    };

    for (const setter of model.env.setters) {
      if (!setter.renamedByRedirect || hasPlaceholder(setter.name)) continue;
      const rule = model.rewriteRule(setter.directive);
      const target = rule?.substitution ?? "";
      if (EXTERNAL_TARGET.test(target) || hasPlaceholder(target)) continue;
      const readers = readersOf(setter.name);
      const reader = readers ? victimOf(model, setter, readers) : undefined;
      if (!reader) continue;
      // The nearest RewriteEngine line decides; with "Off" the rule never runs.
      const engine = model.nearestInScope(setter.directive, "RewriteEngine");
      if (/^off$/i.test(engine?.directive.args[0]?.value ?? "")) continue;
      const { name } = setter;
      report({
        at: setter.range,
        message: `This rule rewrites to another path, so the request starts again and ${name} is renamed REDIRECT_${name}. Line ${lineOf(reader.node)} then finds ${name} unset; read REDIRECT_${name} there, or set ${name} in a rule that does not rewrite ("RewriteRule ^ - [E=${name}:...]").`,
      });
    }
  },
};

export const rules: Rule[] = [
  envReadNeverSet,
  envReadOutOfScope,
  envCgiVariableNotSet,
  envRewriteRedirectPrefix,
];
