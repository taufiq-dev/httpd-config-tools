/**
 * Rules about modules: `LoadModule` lines the server refuses, directives,
 * filters, handlers and proxy targets whose module is not loaded, and
 * `<IfModule>` tests that give the wrong answer.
 *
 * A file can only prove that a module is missing when its `LoadModule` lines
 * are the whole list. `moduleListTrust` decides that, and every rule here
 * that needs the list asks it first.
 */
import {
  mpmOfIdentifier,
  mpmsFor,
  parseLogFormat,
  rawArgsRange,
  suggestModuleName,
  type ConfigModel,
  type IfModuleTest,
  type LoadModuleLine,
} from "../analysis/index.ts";
import {
  nameIs,
  type Argument,
  type Directive,
  type Range,
  type Section,
} from "../ast.ts";
import type { Catalog } from "../catalog.ts";
import type { Severity } from "../diagnostic.ts";
import { editDistance } from "./structure/names.ts";
import type { Rule, RuleContext } from "./types.ts";

// Shared helpers

/**
 * How far the `LoadModule` lines of the file can be taken as the server's
 * full module list.
 *
 * - "complete": a module without a line is not loaded.
 * - "partial": a main configuration that pulls in other files, which may
 *   load more modules. Findings are one step less serious.
 * - "none": the file says nothing about what is loaded. It has no
 *   `LoadModule` line, or it is a piece of a configuration, such as a file
 *   that loads one module and then configures it.
 */
type ModuleListTrust = "complete" | "partial" | "none";

function moduleListTrust(
  context: Pick<RuleContext, "model" | "options" | "catalog">,
): ModuleListTrust {
  const { model, options, catalog } = context;
  if (model.fileKind === "htaccess" || !model.modules.hasLoadModule) {
    return "none";
  }
  // The catalog says which module has a directive in its own release line only.
  const [major, minor] = catalog.httpdVersion.split(".").map(Number);
  if (
    model.serverVersion.major !== major ||
    model.serverVersion.minor !== minor
  ) {
    return "none";
  }
  if (options.wholeConfig !== undefined) {
    return options.wholeConfig ? "complete" : "none";
  }
  // A server built with its modules compiled in still needs LoadModule for
  // an add-on. Such a list holds no module of the server's own.
  const loadsOwnModule = model.modules.loadLines.some(
    (line) => line.active !== "no" && line.module !== undefined,
  );
  if (!loadsOwnModule) return "none";
  if (model.wholeConfig) return "complete";
  // A main configuration names its root. With Include lines, the files it
  // pulls in may load more modules. Any other file is a piece that another
  // file includes, even when it loads a module of its own, as a TLS file does.
  const isMain =
    model.includes.length > 0 && model.directives("ServerRoot").length > 0;
  return isMain ? "partial" : "none";
}

const MODULE_NOT_LOADED = "module-not-loaded";

/**
 * True when `module-not-loaded` says of every line of a module that the
 * server refuses to start: the module list of the file is complete and the
 * module is not in it. A rule about what such a line does once the server
 * runs has nothing to add then, and stays silent.
 *
 *     refusedForMissingModule(context, "rewrite_module")
 */
export function refusedForMissingModule(
  context: Pick<RuleContext, "model" | "options" | "catalog">,
  identifier: string,
): boolean {
  if (context.options.rules?.[MODULE_NOT_LOADED] === "off") return false;
  return (
    context.model.modules.isLoaded(identifier) === "no" &&
    moduleListTrust(context) === "complete"
  );
}

/** One step less serious, for a finding that an unread file may settle. */
const STEP_DOWN: Readonly<Record<Severity, Severity>> = {
  error: "warning",
  warning: "information",
  information: "information",
  hint: "hint",
};

/**
 * Whether the server reads a line: "maybe" for a line in a block the server
 * may skip, such as `<IfDefine>`. A finding there is one step less serious.
 * Lines in a block that is certainly skipped are not looked at at all.
 */
type Reading = "yes" | "maybe";

const readingOf = (model: ConfigModel, node: Directive | Section): Reading =>
  model.context(node).live === "yes" ? "yes" : "maybe";

/** The severity of a finding, given how much the module list and the place of the line can be trusted. */
function lessen(
  severity: Severity,
  trust: ModuleListTrust,
  reading: Reading,
): Severity {
  const forTrust = trust === "partial" ? STEP_DOWN[severity] : severity;
  return reading === "yes" ? forTrust : STEP_DOWN[forTrust];
}

/** True when the final value of an argument is not in the text. */
const unsettled = (arg: Argument): boolean =>
  arg.templated || arg.variables !== undefined;

/** True when the file loads a module that does not come with the server; it may add names this tool cannot know. */
const loadsAddOn = (model: ConfigModel): boolean =>
  model.modules.loadLines.some(
    (line) => line.active !== "no" && line.module === undefined,
  );

/** True when every one of the modules is known not to be loaded. */
const noneLoaded = (model: ConfigModel, identifiers: readonly string[]) =>
  identifiers.every(
    (identifier) => model.modules.isLoaded(identifier) === "no",
  );

/** How a message names a module: `mod_headers`, or "the event MPM". */
function moduleLabel(catalog: Catalog, identifier: string): string {
  const mpm = mpmOfIdentifier(identifier);
  if (mpm !== null) return `the ${mpm} MPM`;
  return (
    catalog.module(identifier)?.name ??
    `mod_${identifier.replace(/_module$/, "")}`
  );
}

/** The `LoadModule` line that loads a module, with the usual file name. */
const loadLineFor = (identifier: string): string =>
  `LoadModule ${identifier} modules/mod_${identifier.replace(/_module$/, "")}.so`;

const joinOr = (items: readonly string[]): string =>
  items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;

/**
 * The start of a message: what is needed, and that it is missing.
 *
 *     missing(catalog, "Header", ["headers_module"], "complete")
 *     // Header needs mod_headers, which this configuration does not load
 */
function missing(
  catalog: Catalog,
  subject: string,
  identifiers: readonly string[],
  trust: ModuleListTrust,
  verb = "needs",
): string {
  const labels = joinOr(identifiers.map((id) => moduleLabel(catalog, id)));
  const where = trust === "partial" ? "this file" : "this configuration";
  if (identifiers.length === 1) {
    return `${subject} ${verb} ${labels}, which ${where} does not load`;
  }
  const none = identifiers.length === 2 ? "neither" : "none of them";
  return `${subject} ${verb} ${labels}, and ${where} loads ${none}`;
}

/** The end of a message: what the server does, and the line to add. */
function outcome(
  consequence: string,
  identifiers: readonly string[],
  trust: ModuleListTrust,
  reading: Reading,
): string {
  if (trust === "partial") {
    const it = identifiers.length === 1 ? "it" : "one of them";
    const unless =
      reading === "yes"
        ? `Unless an included file loads ${it}`
        : `If this section is read and no included file loads ${it}`;
    return `. ${unless}, ${consequence}.`;
  }
  const load =
    identifiers.length === 1
      ? ` Load it with "${loadLineFor(identifiers[0]!)}".`
      : "";
  return reading === "yes"
    ? `, so ${consequence}.${load}`
    : `, so if this section is read, ${consequence}.${load}`;
}

interface ListItem {
  text: string;
  start: number;
  end: number;
}

/** The names of a `;`-separated list, each with its place in the argument's value. */
function listItems(value: string): ListItem[] {
  const items: ListItem[] = [];
  let offset = 0;
  for (const piece of value.split(";")) {
    const text = piece.trim();
    if (text !== "") {
      const start = offset + piece.indexOf(text);
      items.push({ text, start, end: start + text.length });
    }
    offset += piece.length + 1;
  }
  return items;
}

// loadmodule-refused

/** The last part of a path, as a message names a file. */
const baseName = (path: string): string =>
  path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);

/**
 * A line whose name is not the one of the module in the file. The server
 * looks the name up in the file, letter for letter.
 */
function reportWrongName(context: RuleContext, line: LoadModuleLine): void {
  const { model, catalog } = context;
  const { directive, identifier, fileModule } = line;
  const [name, file] = directive.args;
  const right = fileModule?.identifier;
  if (!name || !file || !right || identifier === null) return;
  const maybe = readingOf(model, directive) === "maybe";
  // A name that is right for another module leaves two readings: the name
  // is wrong, or the file is.
  const other = catalog.module(identifier)?.identifier === identifier;
  const near =
    suggestModuleName(catalog, identifier)?.module.identifier === right ||
    editDistance(identifier.toLowerCase(), right, 2) <= 2;
  const advice = other
    ? `Write "${right}", or name the file of ${moduleLabel(catalog, identifier)} if that is the module you want.`
    : `Write "${right}".`;
  const newText = name.quote === null ? right : name.quote + right + name.quote;
  context.report({
    at: name.range,
    severity: maybe ? "warning" : "error",
    message: `${baseName(file.value)} holds the module ${right}, not "${identifier}", so the server refuses to start${maybe ? " if it reads this section" : ""} ("Can't locate API module structure"). ${advice}`,
    fixes: unsettled(name)
      ? []
      : [
          {
            title: `Replace "${identifier}" with "${right}"`,
            applicability: near && !other ? "safe" : "manual",
            edits: [{ range: name.range, newText }],
          },
        ],
  });
}

const loadModuleRefused: Rule = {
  meta: {
    id: "loadmodule-refused",
    severity: "error",
    description:
      "A LoadModule line gives a name that its file does not hold, or loads a second MPM.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_so.html#loadmodule",
  },
  check(context) {
    const { model } = context;
    let firstMpm: LoadModuleLine | undefined;
    for (const line of model.modules.loadLines) {
      // The server skips a name that is loaded already, whatever the file is.
      if (line.active === "no" || line.duplicate) continue;
      if (!model.context(line.directive).checked) continue;
      if (line.fileModule && line.fileModule.identifier !== line.identifier) {
        reportWrongName(context, line);
        continue;
      }
      // Lines in <IfDefine> sections are often a choice of one, so only
      // lines that certainly run count. mod_mpm_itk is no MPM of the
      // catalog: it is loaded next to prefork.
      if (line.active !== "yes" || line.module?.status !== "MPM") continue;
      if (!firstMpm) {
        firstMpm = line;
        continue;
      }
      const above = firstMpm.directive.range.start.line + 1;
      context.report({
        at: line.directive,
        message: `Line ${above} already loads ${firstMpm.identifier}, and a server runs with one MPM only, so it refuses to start (AH00534, "More than one MPM loaded"). Keep one of the two lines.`,
      });
    }
  },
};

// module-not-loaded

/**
 * Modules that some distributions compile into the server, so a
 * configuration that is correct there has no `LoadModule` line for them.
 */
const OFTEN_COMPILED_IN: ReadonlySet<string> = new Set([
  "log_config_module",
  "logio_module",
  "unixd_module",
  "version_module",
  "watchdog_module",
]);

/** The module behind each word that can follow `Require`. The words of mod_authz_core itself are left out. */
const REQUIRE_PROVIDERS: Readonly<Record<string, string>> = {
  "valid-user": "authz_user_module",
  user: "authz_user_module",
  ip: "authz_host_module",
  host: "authz_host_module",
  local: "authz_host_module",
  "forward-dns": "authz_host_module",
  group: "authz_groupfile_module",
  "file-group": "authz_groupfile_module",
  "file-owner": "authz_owner_module",
  "dbm-group": "authz_dbm_module",
  "dbm-file-group": "authz_dbm_module",
  "dbd-group": "authz_dbd_module",
  "dbd-login": "authz_dbd_module",
  "dbd-logout": "authz_dbd_module",
  "ldap-user": "authnz_ldap_module",
  "ldap-group": "authnz_ldap_module",
  "ldap-dn": "authnz_ldap_module",
  "ldap-attribute": "authnz_ldap_module",
  "ldap-filter": "authnz_ldap_module",
  "ldap-search": "authnz_ldap_module",
  ssl: "ssl_module",
  "ssl-verify-client": "ssl_module",
};

/** The module behind each word of `AuthBasicProvider` and its relatives. These words are compared with case. */
const AUTHN_PROVIDERS: ReadonlyMap<string, string> = new Map([
  ["file", "authn_file_module"],
  ["dbm", "authn_dbm_module"],
  ["dbd", "authn_dbd_module"],
  ["anon", "authn_anon_module"],
  ["ldap", "authnz_ldap_module"],
  ["socache", "authn_socache_module"],
]);

const AUTHN_USERS = [
  "AuthBasicProvider",
  "AuthDigestProvider",
  "AuthFormProvider",
];

/** The `LoadModule` identifiers of the modules that provide a directive or section. */
function providersOf(
  catalog: Catalog,
  name: string,
  section: boolean,
): string[] {
  const identifiers = new Set<string>();
  for (const definition of catalog.definitions(name)) {
    if (definition.section !== section) continue;
    if (definition.providers) {
      for (const provider of definition.providers) identifiers.add(provider);
      continue;
    }
    const mpms = section ? null : mpmsFor(definition.name);
    if (mpms) {
      for (const mpm of mpms) identifiers.add(`mpm_${mpm}_module`);
      continue;
    }
    const module = catalog.module(definition.module);
    identifiers.add(module?.identifier ?? definition.module);
  }
  return [...identifiers];
}

/**
 * Modules that had the name in earlier releases, as far as the server
 * checked may still be one of those. An unknown patch level counts as
 * "may": loading such a module is then enough, and the rule says nothing.
 */
function earlierProvidersOf(
  model: ConfigModel,
  catalog: Catalog,
  name: string,
  section: boolean,
): string[] {
  const identifiers = new Set<string>();
  for (const definition of catalog.definitions(name)) {
    if (definition.section !== section) continue;
    const earlier = definition.earlierProviders ?? {};
    for (const [identifier, release] of Object.entries(earlier)) {
      if (model.serverVersion.before(release) !== "no") {
        identifiers.add(identifier);
      }
    }
  }
  return [...identifiers];
}

const isMpm = (identifier: string): boolean =>
  mpmOfIdentifier(identifier) !== null;

/** The MPMs of the three a Unix build can load, as a message lists them. */
const UNIX_MPMS = ["prefork", "worker", "event"];

function reportMissingDirective(
  context: RuleContext,
  node: Directive | Section,
  trust: ModuleListTrust,
  reading: Reading,
): void {
  const { model, catalog } = context;
  const isSection = node.type === "section";
  const providers = providersOf(catalog, node.name, isSection);
  if (providers.length === 0) return;
  const extra = earlierProvidersOf(model, catalog, node.name, isSection);
  if (!noneLoaded(model, extra)) return;
  const subject = isSection ? `<${node.name}>` : node.name;

  if (providers.every(isMpm)) {
    // With no MPM line, or with two, which MPM runs is not known here.
    const [loaded, second] = model.modules.mpmLines;
    if (!loaded || second || loaded.active !== "yes") return;
    const names = providers
      .map((identifier) => mpmOfIdentifier(identifier)!)
      .filter((mpm) => UNIX_MPMS.includes(mpm));
    const mpms = joinOr(names.length > 0 ? names : providers);
    const refusal =
      reading === "yes"
        ? "so the server refuses to start"
        : "so the server refuses to start if it reads this section";
    context.report({
      at: node,
      severity: lessen("error", trust, reading),
      message: `${subject} exists only with the ${mpms} MPM, and this configuration loads ${loaded.identifier}, ${refusal}. Remove the line or put it in an <IfModule> section for the MPM it belongs to.`,
    });
    return;
  }

  // The MPMs of other systems also provide a few directives; naming them helps nobody.
  const named = providers.filter((identifier) => !isMpm(identifier));
  const all = [...named, ...extra];
  const refuses = "the server refuses to start";
  if (all.every((identifier) => OFTEN_COMPILED_IN.has(identifier))) {
    context.report({
      at: node,
      severity: "information",
      message: `${missing(catalog, subject, all, trust)}, so ${refuses}${reading === "yes" ? "" : " if it reads this section,"} unless the module is compiled in. If it is, name it in the staticModules setting.`,
    });
    return;
  }
  context.report({
    at: node,
    severity: lessen("error", trust, reading),
    message:
      missing(catalog, subject, all, trust) +
      outcome(refuses, all, trust, reading),
  });
}

/** The cache providers of the server's own mod_socache_* modules. */
const SOCACHE_PROVIDERS: ReadonlySet<string> = new Set([
  "shmcb",
  "dbm",
  "dc",
  "memcache",
  "redis",
]);

/** Directives whose first argument is `provider` or `provider:arguments`. */
const SOCACHE_USERS = [
  "SSLSessionCache",
  "SSLStaplingCache",
  "CacheSocache",
  "AuthnCacheSOCache",
];

/** The ways a balancer shares out requests; each is a module of its own. */
const LB_METHODS: ReadonlySet<string> = new Set([
  "byrequests",
  "bytraffic",
  "bybusyness",
  "heartbeat",
]);

/** The log format letters that mod_logio adds. `%^FB` is the time to the first byte. */
const LOGIO_SPECS: ReadonlySet<string> = new Set(["I", "O", "S", "^FB"]);

/** A word of a line that only works with a second module, beside the one the directive comes from. */
interface ProviderUse {
  /** Where the word stands; worked out only for a use that is reported. */
  at(): Range;
  /** How the message names the word, as the start of a sentence. */
  subject: string;
  identifier: string;
  /** What the server says when it refuses the line, when that names the cause. */
  says?: string;
}

/** Names the file makes up itself. They stand for something else than the names of the server's modules. */
interface OwnNames {
  /** `<AuthzProviderAlias>`, in lower case. */
  authz: ReadonlySet<string | undefined>;
  /** `<AuthnProviderAlias>`, as written. */
  authn: ReadonlySet<string | undefined>;
  /** `ExtFilterDefine` and other lines that define a filter, in lower case. */
  filters: ReadonlySet<string | undefined>;
}

function ownNames(model: ConfigModel): OwnNames {
  const aliases = (section: string) =>
    model.sectionsNamed(section).map(({ args }) => args[1]?.value);
  return {
    authz: new Set(
      aliases("AuthzProviderAlias").map((name) => name?.toLowerCase()),
    ),
    authn: new Set(aliases("AuthnProviderAlias")),
    filters: new Set(
      model
        .directives("ExtFilterDefine")
        .map((directive) => directive.args[0]?.value.toLowerCase()),
    ),
  };
}

function authzUse(
  user: string,
  provider: Argument,
  names: OwnNames,
): ProviderUse[] {
  const word = provider.value.toLowerCase();
  const identifier = REQUIRE_PROVIDERS[word];
  if (unsettled(provider) || !identifier || names.authz.has(word)) return [];
  return [
    {
      at: () => provider.range,
      subject: `${user} ${provider.value}`,
      identifier,
      says: "Unknown Authz provider",
    },
  ];
}

function authnUse(
  user: string,
  provider: Argument,
  names: OwnNames,
): ProviderUse[] {
  const identifier = AUTHN_PROVIDERS.get(provider.value);
  if (unsettled(provider) || !identifier || names.authn.has(provider.value)) {
    return [];
  }
  return [
    {
      at: () => provider.range,
      subject: `${user} ${provider.value}`,
      identifier,
      says: "Unknown Authn provider",
    },
  ];
}

/** The same for the opening tag of a section. */
function sectionProviderUses(node: Section, names: OwnNames): ProviderUse[] {
  const [first] = node.args;
  if (!first) return [];
  if (nameIs(node, "AuthnProviderAlias")) {
    return authnUse(node.name, first, names);
  }
  return nameIs(node, "AuthzProviderAlias")
    ? authzUse(node.name, first, names)
    : [];
}

/**
 * The words of a line that need a provider module. Measured with
 * `httpd -t` 2.4.67: each of them stops the server when the module is
 * missing. Only names of the server's own modules are listed, written the
 * way the server compares them.
 */
function providerUses(
  model: ConfigModel,
  node: Directive,
  names: OwnNames,
): ProviderUse[] {
  const uses: ProviderUse[] = [];
  const first = node.args[0];
  if (nameIs(node, "Require")) {
    const provider = model.require(node)?.providerArg;
    if (provider) uses.push(...authzUse(node.name, provider, names));
  } else if (nameIs(node, ...AUTHN_USERS)) {
    for (const arg of node.args) {
      uses.push(...authnUse(node.name, arg, names));
    }
  } else if (nameIs(node, "AddOutputFilterByType", "FilterProvider")) {
    // These two look the filter up while the server starts. The other
    // filter lines do it on each request: see filter-module-not-loaded.
    const list = nameIs(node, "FilterProvider") ? node.args[1] : first;
    if (!list || unsettled(list)) return uses;
    for (const item of listItems(list.value)) {
      const name = item.text.toLowerCase();
      const identifier = OUTPUT_FILTERS[name];
      if (!identifier || names.filters.has(name)) continue;
      uses.push({
        at: () => model.rangeIn(list, item.start, item.end),
        subject: `The ${item.text} filter`,
        identifier,
        says: "Unknown filter provider",
      });
    }
  } else if (nameIs(node, ...SOCACHE_USERS)) {
    if (!first) return uses;
    // Only what stands before the ":" counts, so a variable or a template
    // tag in the path behind it does no harm.
    const name = first.value.split(":", 1)[0]!;
    if (SOCACHE_PROVIDERS.has(name)) {
      uses.push({
        at: () => model.rangeIn(first, 0, name.length),
        subject: `${node.name} ${name}`,
        identifier: `socache_${name}_module`,
      });
    }
  } else if (nameIs(node, "ProxySet", "ProxyPass", "ProxyPassMatch")) {
    for (const arg of node.args) {
      if (unsettled(arg)) continue;
      const match = /^lbmethod=(.+)$/i.exec(arg.value);
      if (!match || !LB_METHODS.has(match[1]!)) continue;
      uses.push({
        at: () => arg.range,
        subject: arg.value,
        identifier: `lbmethod_${match[1]}_module`,
      });
    }
  } else if (nameIs(node, "LogFormat", "CustomLog", "GlobalLog")) {
    const format = nameIs(node, "LogFormat") ? first : node.args[1];
    if (!format || unsettled(format)) return uses;
    // The first one says it for the line.
    const token = parseLogFormat(format.value).find((one) =>
      LOGIO_SPECS.has(one.spec),
    );
    if (token) {
      uses.push({
        at: () => model.rangeIn(format, token.start, token.end),
        subject: `${format.value.slice(token.start, token.end)} in a log format`,
        identifier: "logio_module",
      });
    }
  }
  return uses;
}

const moduleNotLoaded: Rule = {
  meta: {
    id: MODULE_NOT_LOADED,
    severity: "error",
    description:
      "A directive is used but the module that provides it is not loaded.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_so.html#loadmodule",
  },
  check(context) {
    const trust = moduleListTrust(context);
    if (trust === "none") return;
    const { model, catalog } = context;
    const names = ownNames(model);
    const refuses = "the server refuses to start";
    for (const node of model.nodes) {
      if (node.type !== "directive" && node.type !== "section") continue;
      if (node.nameVariables || !model.context(node).checked) continue;
      const reading = readingOf(model, node);
      const isSection = node.type === "section";
      if (model.modules.isAvailable(node.name, isSection) === "no") {
        reportMissingDirective(context, node, trust, reading);
        continue;
      }
      const uses =
        node.type === "section"
          ? sectionProviderUses(node, names)
          : providerUses(model, node, names);
      for (const use of uses) {
        const { identifier } = use;
        if (model.modules.isLoaded(identifier) !== "no") continue;
        const needs = missing(catalog, use.subject, [identifier], trust);
        if (OFTEN_COMPILED_IN.has(identifier)) {
          context.report({
            at: use.at(),
            severity: "information",
            message: `${needs}, so ${refuses}${reading === "yes" ? "" : " if it reads this section,"} unless the module is compiled in. If it is, name it in the staticModules setting.`,
          });
          continue;
        }
        const consequence = use.says ? `${refuses} ("${use.says}")` : refuses;
        context.report({
          at: use.at(),
          severity: lessen("error", trust, reading),
          message: needs + outcome(consequence, [identifier], trust, reading),
        });
      }
    }
  },
};

// The two <IfModule> rules

const IFMODULE_URL = "https://httpd.apache.org/docs/2.4/mod/core.html#ifmodule";

/** Where the module name stands in the opening tag; the section itself when that cannot be told exactly. */
function testNameRange(
  model: ConfigModel,
  section: Section,
  name: string,
): Range | null {
  const lead = /^\s*!?\s*["']?/.exec(section.rawArgs)![0].length;
  if (section.rawArgs.slice(lead, lead + name.length) !== name) return null;
  return rawArgsRange(section, lead, lead + name.length, model.document.text);
}

/**
 * Modules that do not come with the server but are common, by the middle
 * part of their names (`fcgid` for `mod_fcgid.c` and `fcgid_module`). Some
 * are one letter away from a module of the server: mod_fcgid and mod_cgid,
 * mod_nss and mod_ssl. Their names are right as they are.
 */
const KNOWN_ADD_ONS: ReadonlySet<string> = new Set([
  "apreq2",
  "auth_cas",
  "auth_gssapi",
  "auth_kerb",
  "auth_mellon",
  "auth_openidc",
  "authnz_external",
  "authnz_pam",
  "authz_svn",
  "bw",
  "cband",
  "cloudflare",
  "dav_svn",
  "evasive",
  "fastcgi",
  "fcgid",
  "geoip",
  "gnutls",
  "jk",
  "lsapi",
  "maxminddb",
  "nss",
  "pagespeed",
  "passenger",
  "perl",
  "php",
  "php5",
  "php7",
  "php8",
  "python",
  "qos",
  "removeip",
  "rpaf",
  "ruby",
  "ruid2",
  "scgi",
  "security2",
  "suphp",
  "tls",
  "uwsgi",
  "wsgi",
  "xsendfile",
]);

/**
 * Names that are no module of this server but that another server answers
 * to when it reads the same file, in lower case. LiteSpeed reads `.htaccess`
 * files and takes `<IfModule LiteSpeed>`; its cache plugin writes that block.
 * On Apache the block is skipped, which is what the writer wants.
 */
const OTHER_SERVER_NAMES: ReadonlySet<string> = new Set(["litespeed"]);

/** The middle part of a module name: `headers` for `mod_headers.c`, `headers_module`, `mod_headers.so` and `headers`. */
const nameStem = (name: string): string =>
  name
    .replace(/\.[a-z]+$/i, "")
    .replace(/^mod_/i, "")
    .replace(/_module$/i, "");

const ifModuleUnknownName: Rule = {
  meta: {
    id: "ifmodule-unknown-name",
    severity: "warning",
    description:
      "The argument of <IfModule> is not a module identifier or source file name, so the section is always skipped.",
    url: IFMODULE_URL,
  },
  check(context) {
    const { model } = context;
    for (const section of model.sectionsNamed("IfModule")) {
      const test = model.modules.ifModule(section);
      if (!test || !test.name || test.module) continue;
      // The name behind a ${VAR} is only known when the server starts.
      if (section.args.some(unsettled)) continue;
      const { name, misspelt } = test;
      if (OTHER_SERVER_NAMES.has(name.toLowerCase())) continue;
      // A LoadModule line of this file gives the name, so it is real.
      if (model.modules.loadLines.some((line) => line.identifier === name)) {
        continue;
      }
      const range = testNameRange(model, section, name);
      const where = range ?? section;
      const effect = test.negated
        ? "always reads this section"
        : "always skips this section";

      if (misspelt && misspelt.reason !== "typo") {
        const why =
          misspelt.reason === "case"
            ? "<IfModule> compares names letter for letter, upper and lower case included"
            : "<IfModule> knows a module only by its identifier or its source file name";
        context.report({
          at: where,
          message: `${why}, so "${name}" matches no module and the server ${effect}. Write "${misspelt.suggestion}".`,
          fixes: range
            ? [
                {
                  title: `Replace "${name}" with "${misspelt.suggestion}"`,
                  // The test starts to match, so a block the server never
                  // read is read (or one it always read is skipped). That
                  // changes what the server does, and the block may hold a
                  // line the server refuses.
                  applicability: "manual",
                  edits: [{ range, newText: misspelt.suggestion }],
                },
              ]
            : [],
        });
        continue;
      }

      if (KNOWN_ADD_ONS.has(nameStem(name).toLowerCase())) {
        if (test.form !== "other") continue;
      } else if (misspelt) {
        // One letter from a known name, but it may be a module this tool has never heard of.
        context.report({
          at: where,
          severity: "information",
          message: `No module known to this tool is called "${name}". If no module has that name the server ${effect}, so write "${misspelt.suggestion}" if you mean ${misspelt.module.name}.`,
        });
        continue;
      }
      if (test.form !== "other") continue;
      const stem = nameStem(name);
      context.report({
        at: where,
        severity: "information",
        message: `"${name}" is neither a module identifier nor a source file name, so the server ${effect}. Write an identifier such as "${stem}_module" or a file name such as "mod_${stem}.c".`,
      });
    }
  },
};

/** True when `inner` stands inside `outer`. */
function isInside(inner: Directive, outer: Section): boolean {
  for (let parent = inner.parent; parent; parent = parent.parent) {
    if (parent === outer) return true;
  }
  return false;
}

function reportEarlyTest(context: RuleContext, test: IfModuleTest): void {
  const { model } = context;
  const later = test.loadedLater;
  if (test.loaded !== "no" || !later || later.identifier === null) return;
  // <IfModule !x> LoadModule x ... </IfModule> loads a module only when it is missing.
  if (isInside(later.directive, test.section)) return;
  const start = test.section.range.start.offset;
  // An included file read before the test may have loaded the module already.
  const includedBefore = model.includes.some(
    (include) => include.range.start.offset < start,
  );
  const certain = later.active === "yes" && !includedBefore;
  const line = later.directive.range.start.line + 1;
  const effect = test.negated
    ? "it reads the section although the module is loaded after it"
    : "it skips the section";
  const decides = `The server decides this test before it reads "LoadModule ${later.identifier}" on line ${line}`;
  const result = includedBefore
    ? `${decides}, so ${effect} unless a file included above loads the module.`
    : `${decides}, so ${effect}.`;
  context.report({
    at:
      (test.name && testNameRange(model, test.section, test.name)) ||
      test.section,
    severity: certain ? "warning" : "information",
    message: `${result} Move the LoadModule line above this section.`,
  });
}

const ifModuleBeforeLoadModule: Rule = {
  meta: {
    id: "ifmodule-before-loadmodule",
    severity: "warning",
    description:
      "An <IfModule> section comes before the LoadModule line of its module, so the test gives the wrong answer.",
    url: IFMODULE_URL,
  },
  check(context) {
    const { model } = context;
    if (!model.modules.hasLoadModule) return;
    for (const section of model.sectionsNamed("IfModule")) {
      const test = model.modules.ifModule(section);
      if (test) reportEarlyTest(context, test);
    }
  },
};

// filter-module-not-loaded

/** Output filters by name in lower case, and the module that registers each. */
const OUTPUT_FILTERS: Readonly<Record<string, string>> = {
  includes: "include_module",
  deflate: "deflate_module",
  inflate: "deflate_module",
  substitute: "substitute_module",
  sed: "sed_module",
  brotli_compress: "brotli_module",
  rate_limit: "ratelimit_module",
  buffer: "buffer_module",
  data: "data_module",
  "proxy-html": "proxy_html_module",
  xml2enc: "xml2enc_module",
  cache: "cache_module",
  xlateout: "charset_lite_module",
};

/** Input filters. A name can be an output filter only: KEEP_BODY does nothing in `SetOutputFilter`. */
const INPUT_FILTERS: Readonly<Record<string, string>> = {
  deflate: "deflate_module",
  sed: "sed_module",
  buffer: "buffer_module",
  keep_body: "request_module",
  kept_body: "request_module",
  xlatein: "charset_lite_module",
};

/**
 * Filters the server and its modules put in place themselves. They are not
 * meant for `SetOutputFilter`, but the names exist, so nothing is said.
 */
const INTERNAL_FILTERS: ReadonlySet<string> = new Set([
  "byterange",
  "cache_invalidate",
  "cache_out",
  "cache_out_subreq",
  "cache_remove_url",
  "cache_save",
  "cache_save_subreq",
  "chunk",
  "content_length",
  "core",
  "core_in",
  "dumpio_in",
  "dumpio_out",
  "fixup_headers_err",
  "fixup_headers_out",
  "http_header",
  "http_in",
  "http_outerror",
  "log_input_output",
  "mod_expires",
  "mod_session_out",
  "old_write",
  "remoteip_input",
  "reqtimeout",
  "subreq_core",
]);

/** Directives that give a filter a name of the user's choosing. */
const FILTER_DEFINERS = [
  "ExtFilterDefine",
  "FilterDeclare",
  "FilterProvider",
  "LuaOutputFilter",
  "LuaInputFilter",
];

const filterModuleNotLoaded: Rule = {
  meta: {
    id: "filter-module-not-loaded",
    severity: "warning",
    description:
      "A filter is named but the module that provides it is not loaded.",
    url: "https://httpd.apache.org/docs/2.4/filter.html",
  },
  check(context) {
    const trust = moduleListTrust(context);
    if (trust === "none") return;
    const { model, catalog } = context;
    const defined = new Set(
      model
        .directives(...FILTER_DEFINERS)
        .map((directive) => directive.args[0]?.value.toLowerCase()),
    );
    const mayKnowAll = trust === "complete" && !loadsAddOn(model);
    const users = model.directives(
      "SetOutputFilter",
      "SetInputFilter",
      "AddOutputFilter",
      "AddInputFilter",
    );
    for (const directive of users) {
      const first = directive.args[0];
      if (!first || unsettled(first)) continue;
      const reading = readingOf(model, directive);
      const input = /inputfilter$/i.test(directive.name);
      const passes = input
        ? "passes the request body on unfiltered"
        : "sends the response unfiltered";
      const result = `the server logs AH00082 on every request and ${passes}`;
      for (const item of listItems(first.value)) {
        const name = item.text.toLowerCase();
        if (defined.has(name)) continue;
        const at = model.rangeIn(first, item.start, item.end);
        const identifier = (input ? INPUT_FILTERS : OUTPUT_FILTERS)[name];
        if (identifier) {
          if (model.modules.isLoaded(identifier) !== "no") continue;
          context.report({
            at,
            severity: lessen("warning", trust, reading),
            message:
              missing(
                catalog,
                `The ${item.text} filter`,
                [identifier],
                trust,
                "comes from",
              ) + outcome(result, [identifier], trust, reading),
          });
          continue;
        }
        const knownSomewhere =
          name in OUTPUT_FILTERS ||
          name in INPUT_FILTERS ||
          INTERNAL_FILTERS.has(name);
        if (knownSomewhere || !mayKnowAll) continue;
        context.report({
          at,
          severity: "information",
          message: `No module that comes with the server has a filter named ${item.text}. Unless another module provides it, ${result}.`,
        });
      }
    }
  },
};

// Proxy targets, shared by the handler rule and the proxy rule

/** The modules that can serve each proxy scheme. One of them is enough. */
const SCHEME_MODULES: Readonly<Record<string, readonly string[]>> = {
  http: ["proxy_http_module"],
  https: ["proxy_http_module"],
  ajp: ["proxy_ajp_module"],
  fcgi: ["proxy_fcgi_module"],
  scgi: ["proxy_scgi_module"],
  uwsgi: ["proxy_uwsgi_module"],
  ws: ["proxy_wstunnel_module", "proxy_http_module"],
  wss: ["proxy_wstunnel_module", "proxy_http_module"],
  h2: ["proxy_http2_module"],
  h2c: ["proxy_http2_module"],
  ftp: ["proxy_ftp_module"],
  balancer: ["proxy_balancer_module"],
};

interface TargetScheme {
  /** The scheme in lower case. */
  scheme: string;
  /** Where it stands in the text. */
  start: number;
  end: number;
}

/**
 * The scheme of a proxy target. For a Unix socket target it is the one
 * after the `|`.
 *
 *     targetScheme("unix:/run/app.sock|fcgi://localhost/")   // fcgi
 *     targetScheme("!")                                      // null
 */
function targetScheme(text: string): TargetScheme | null {
  let offset = 0;
  if (/^unix:/i.test(text)) {
    const bar = text.indexOf("|");
    if (bar === -1) return null;
    offset = bar + 1;
  }
  const match = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text.slice(offset));
  if (!match) return null;
  return {
    scheme: match[1]!.toLowerCase(),
    start: offset,
    end: offset + match[1]!.length,
  };
}

// handler-module-not-loaded

/** Handlers by name, and the modules that provide each. One of them is enough. */
const HANDLER_MODULES: Readonly<Record<string, readonly string[]>> = {
  "server-status": ["status_module"],
  "server-info": ["info_module"],
  "cgi-script": ["cgi_module", "cgid_module"],
  "server-parsed": ["include_module"],
  "send-as-is": ["asis_module"],
  "imap-file": ["imagemap_module"],
  "type-map": ["negotiation_module"],
  "balancer-manager": ["proxy_balancer_module"],
  "ldap-status": ["ldap_module"],
  "lua-script": ["lua_module"],
  heartbeat: ["heartmonitor_module"],
  "form-login-handler": ["auth_form_module"],
  "form-logout-handler": ["auth_form_module"],
  "form-redirect-handler": ["auth_form_module"],
  "dav-handler": ["dav_module"],
  reflector: ["reflector_module"],
};

/** Handlers that run the file as a program. Without the module the program text goes to the client. */
const SCRIPT_HANDLERS: ReadonlySet<string> = new Set([
  "cgi-script",
  "lua-script",
]);

/** Handlers that make the page themselves; no file stands behind the path. */
const PAGE_HANDLERS: ReadonlySet<string> = new Set([
  "server-status",
  "server-info",
  "balancer-manager",
  "ldap-status",
  "heartbeat",
  "form-login-handler",
  "form-logout-handler",
  "form-redirect-handler",
  "reflector",
]);

const PROXY_HANDLER = "proxy:";

/** Either of these two runs the scripts of `ScriptAlias`. */
const CGI_MODULES = ["cgi_module", "cgid_module"];

/**
 * True when something else than mod_cgi may run the scripts: a module that
 * does not come with the server, or a `SetHandler` line for a handler that
 * runs programs, such as PHP behind FastCGI.
 */
function mayRunScripts(model: ConfigModel): boolean {
  if (loadsAddOn(model)) return true;
  return model.directives("SetHandler").some(({ args: [first] }) => {
    const name = first?.value.toLowerCase();
    return (
      name !== undefined &&
      name !== "none" &&
      name !== "cgi-script" &&
      !PAGE_HANDLERS.has(name)
    );
  });
}

/**
 * `ScriptAlias` gives every file below the path to the cgi-script handler.
 *
 * The configuration that comes with the server has one such line and no CGI
 * module, on every machine where nobody asked for CGI. So a line of the main
 * server only counts when an `Options` line shows that scripts are wanted.
 */
function reportScriptAlias(context: RuleContext, trust: ModuleListTrust): void {
  const { model, catalog } = context;
  if (!noneLoaded(model, CGI_MODULES)) return;
  const lines = model.directives("ScriptAlias", "ScriptAliasMatch");
  if (lines.length === 0 || mayRunScripts(model)) return;
  const wantsScripts = model
    .directives("Options")
    .some(({ args }) => args.some((arg) => /^\+?execcgi$/i.test(arg.value)));
  for (const directive of lines) {
    // Without mod_alias the server refuses the line; module-not-loaded says so.
    if (model.modules.isAvailable(directive.name) === "no") continue;
    const { virtualHost, directories } = model.context(directive);
    const ready = virtualHost === null && directories.length === 0;
    if (ready && !wantsScripts) continue;
    const reading = readingOf(model, directive);
    context.report({
      at: directive,
      severity: lessen("warning", trust, reading),
      message:
        missing(catalog, directive.name, CGI_MODULES, trust) +
        outcome(
          "the server does not run the scripts and sends the files themselves, source code included",
          CGI_MODULES,
          trust,
          reading,
        ),
    });
  }
}

const handlerModuleNotLoaded: Rule = {
  meta: {
    id: "handler-module-not-loaded",
    severity: "warning",
    description:
      "SetHandler, AddHandler or ScriptAlias needs a handler whose module is not loaded.",
    url: "https://httpd.apache.org/docs/2.4/handler.html",
  },
  check(context) {
    const trust = moduleListTrust(context);
    if (trust === "none") return;
    const { model, catalog } = context;
    // Action gives a handler name to a script, whatever the name was before.
    const ownHandlers = new Set(
      model
        .directives("Action")
        .map((directive) => directive.args[0]?.value.toLowerCase()),
    );
    // Measured on 2.4.67: no error and nothing in the log. The request is
    // served as if the line were not there: a file goes out as it is, and a
    // path that stands for a page the module makes has no file, so 404.
    const asFiles =
      "the server ignores the handler and sends the file itself, source code included";
    if (!ownHandlers.has("cgi-script")) reportScriptAlias(context, trust);
    for (const directive of model.directives("SetHandler", "AddHandler")) {
      const first = directive.args[0];
      if (!first || unsettled(first)) continue;
      const reading = readingOf(model, directive);
      const name = first.value.toLowerCase();
      if (ownHandlers.has(name)) continue;

      if (name.startsWith(PROXY_HANDLER)) {
        const subject = `The ${PROXY_HANDLER} handler`;
        const proxy = ["proxy_module"];
        if (noneLoaded(model, proxy)) {
          context.report({
            at: first.range,
            severity: lessen("warning", trust, reading),
            message:
              missing(catalog, subject, proxy, trust, "comes from") +
              outcome(asFiles, proxy, trust, reading),
          });
          continue;
        }
        const target = targetScheme(first.value.slice(PROXY_HANDLER.length));
        const modules = target && SCHEME_MODULES[target.scheme];
        if (!target || !modules || !noneLoaded(model, modules)) continue;
        const from = PROXY_HANDLER.length;
        // mod_proxy steps aside and the file itself goes out: for a PHP file, its source.
        context.report({
          at: model.rangeIn(first, from + target.start, from + target.end),
          severity: lessen("error", trust, reading),
          message:
            missing(catalog, `The "${target.scheme}" scheme`, modules, trust) +
            outcome(
              "the server does not pass these requests on and sends the file itself, source code included",
              modules,
              trust,
              reading,
            ),
        });
        continue;
      }

      const modules = HANDLER_MODULES[name];
      if (!modules || !noneLoaded(model, modules)) continue;
      const result = SCRIPT_HANDLERS.has(name)
        ? asFiles
        : PAGE_HANDLERS.has(name)
          ? "the server ignores the handler and the page is not there (404)"
          : "the server ignores the handler and sends the file as it is";
      context.report({
        at: first.range,
        severity: lessen("warning", trust, reading),
        message:
          missing(
            catalog,
            `The ${first.value} handler`,
            modules,
            trust,
            "comes from",
          ) + outcome(result, modules, trust, reading),
      });
    }
  },
};

// proxy-scheme-module-not-loaded

interface ProxyTarget {
  text: string;
  /** The place of a part of `text` in the file. */
  range(start: number, end: number): Range | null;
}

const argTarget = (
  model: ConfigModel,
  arg: Argument | undefined,
): ProxyTarget | null =>
  !arg || unsettled(arg)
    ? null
    : {
        text: arg.value,
        range: (start, end) => model.rangeIn(arg, start, end),
      };

/** The backend a proxy directive sends requests to; null when the line names none that can be read. */
function proxyTarget(
  model: ConfigModel,
  directive: Directive,
): ProxyTarget | null {
  const where = model.context(directive);
  if (nameIs(directive, "ProxyPass", "ProxyPassMatch")) {
    // Inside <Location> the path comes from the section, so the target is first.
    return argTarget(
      model,
      directive.args[where.directories.length > 0 ? 0 : 1],
    );
  }
  if (nameIs(directive, "BalancerMember")) {
    return argTarget(model, directive.args[where.inProxy ? 0 : 1]);
  }
  return argTarget(model, directive.args[1]);
}

const PROXY_DIRECTIVES = [
  "ProxyPass",
  "ProxyPassMatch",
  "BalancerMember",
  "ProxyRemote",
];

const proxySchemeModuleNotLoaded: Rule = {
  meta: {
    id: "proxy-scheme-module-not-loaded",
    severity: "error",
    description:
      "A proxy target uses a scheme whose proxy module is not loaded.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_proxy.html",
  },
  check(context) {
    const trust = moduleListTrust(context);
    if (trust === "none") return;
    const { model, catalog } = context;
    const proxyMissing = noneLoaded(model, ["proxy_module"]);
    const mayKnowAll = trust === "complete" && !loadsAddOn(model);
    const fails = "the server answers these requests with 500 (AH01144)";

    const checkTarget = (target: ProxyTarget | null, line: Directive) => {
      const found = target && targetScheme(target.text);
      if (!target || !found) return;
      const reading = readingOf(model, line);
      const at = target.range(found.start, found.end) ?? line;
      const modules = SCHEME_MODULES[found.scheme];
      if (!modules) {
        if (!mayKnowAll) return;
        context.report({
          at,
          severity: lessen("warning", trust, reading),
          message: `No proxy module that comes with the server handles the "${found.scheme}" scheme. Unless another module does, ${fails}.`,
        });
        return;
      }
      if (!noneLoaded(model, modules)) return;
      context.report({
        at,
        severity: lessen("error", trust, reading),
        message:
          missing(catalog, `The "${found.scheme}" scheme`, modules, trust) +
          outcome(fails, modules, trust, reading),
      });
    };

    // Without mod_proxy these lines are refused outright; module-not-loaded says so.
    if (!proxyMissing) {
      for (const directive of model.directives(...PROXY_DIRECTIVES)) {
        checkTarget(proxyTarget(model, directive), directive);
      }
    }

    for (const directive of model.directives("RewriteRule")) {
      const rule = model.rewriteRule(directive);
      const flag = rule?.flag("P");
      const [, substitution, flags] = rule?.args ?? [];
      if (!rule || !flag || !substitution || !flags) continue;
      if (proxyMissing) {
        const reading = readingOf(model, directive);
        const proxy = ["proxy_module"];
        context.report({
          at:
            rawArgsRange(
              directive,
              flags.start + flag.start,
              flags.start + flag.end,
              model.document.text,
            ) ?? directive,
          severity: lessen("error", trust, reading),
          message:
            missing(catalog, `The ${flag.name} flag`, proxy, trust) +
            outcome(
              "the server answers these requests with 403 (AH00669)",
              proxy,
              trust,
              reading,
            ),
        });
        continue;
      }
      checkTarget(
        {
          text: substitution.value,
          range: (start, end) =>
            rawArgsRange(
              directive,
              substitution.start + start,
              substitution.start + end,
              model.document.text,
            ),
        },
        directive,
      );
    }
  },
};

export const rules: Rule[] = [
  loadModuleRefused,
  moduleNotLoaded,
  ifModuleUnknownName,
  ifModuleBeforeLoadModule,
  filterModuleNotLoaded,
  handlerModuleNotLoaded,
  proxySchemeModuleNotLoaded,
];
