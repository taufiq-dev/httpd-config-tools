/**
 * Joins the two sources into the catalog: the manual gives the names, the
 * texts and the contexts; the command tables give the argument kind, the
 * places the server allows and the handler's own checks.
 */
import type {
  AllowedPlaces,
  CatalogData,
  CatalogDirective,
  CatalogModule,
  ManualContext,
} from "../../src/core/catalog.ts";
import type { CEntry, CModule, CTables } from "./c-tables.ts";
import { allowedPlaces } from "./flags.ts";
import {
  NOTE_LIMIT,
  type Manual,
  type ManualDirective,
  type ManualModule,
} from "./manual.ts";
import { shortenText } from "./markdown.ts";
import { OVERRIDES, type Overrides } from "./overrides.ts";
import type { Problem } from "./problems.ts";
import { readUpgrading } from "./upgrading.ts";

/**
 * Modules that cannot be loaded because they are part of the server program:
 * `core`, the HTTP protocol module ("always be linked statically",
 * modules/http/config.m4) and `mod_so` ("can only be built statically",
 * modules/core/config.m4).
 */
const BUILT_IN: ReadonlySet<string> = new Set([
  "core_module",
  "http_module",
  "so_module",
]);

/** The manual page for the server core names no identifier; the source does. */
const PAGE_IDENTIFIERS: Readonly<Record<string, string>> = {
  core: "core_module",
};

/**
 * Modules of the source that have no page of their own although their
 * directives are in the manual, with the page that documents them.
 */
const UNDOCUMENTED_MODULES: readonly {
  name: string;
  identifier: string;
  page: string;
  description: string;
}[] = [
  {
    name: "http_core",
    identifier: "http_module",
    page: "core",
    description:
      "HTTP protocol handling that is part of the server program; its directives are documented with core",
  },
];

/** Modules that are built for one operating system only: Windows, NetWare, OS/2 and (mod_privileges) Solaris. */
const PLATFORM_MODULES: ReadonlySet<string> = new Set([
  "mpm_winnt_module",
  "mpm_netware_module",
  "mpm_mpmt_os2_module",
  "isapi_module",
  "nwssl_module",
  "privileges_module",
  "win32_module",
  "netware_module",
]);

/** The handler of names the server keeps only to refuse them with their help text. */
const REFUSING_HANDLER = "ap_set_deprecated";

/** Sections of these modules hold program text, not directives. */
const RAW_BODY_MODULES: ReadonlySet<string> = new Set(["lua_module"]);

const DEPRECATION_WORDS = /\bdeprecated\b|\bobsolete\b|\bno longer\b/i;

/** The release that dropped the directives of httpd 2.2 the upgrading page lists. */
const AFTER_2_2 = "2.4";

/** No module has a name that is gone; the catalog still wants one that exists. */
const MODULE_OF_GONE_NAMES = "core";

export interface BuildCounts {
  modules: number;
  manualDirectives: number;
  manualSections: number;
  stubs: number;
  tableEntries: number;
  tableNames: number;
  matched: number;
  manualOnly: string[];
  tableOnlyAdded: string[];
  tableOnlySkipped: string[];
  withHandlerCheck: number;
  forbidInVirtualHost: number;
  conditional: number;
  deprecated: number;
  /** Names of older releases that this one no longer has. */
  gone: string[];
  /** Table entries left out because no build has them. */
  deadEntries: string[];
}

export interface BuildResult {
  data: CatalogData;
  problems: Problem[];
  counts: BuildCounts;
}

const lower = (text: string): string => text.toLowerCase();
const baseName = (file: string): string =>
  file.slice(file.lastIndexOf("/") + 1);
const keyOf = (name: string, section: boolean): string =>
  (section ? "<" : "") + lower(name);
const unique = (values: string[]): string[] => [...new Set(values)].toSorted();

/**
 * True when the definitions exist in some builds only: each one is under a
 * preprocessor condition or belongs to a module for one operating system.
 * A pair such as `#ifdef X ... #else ...` in one file covers every build.
 */
export function isConditional(definitions: readonly CEntry[]): boolean {
  if (definitions.length === 0) return false;
  const conditionsOf = (entry: CEntry): string[] => {
    const last = entry.conditions.at(-1);
    const outer = entry.conditions.slice(0, -1).join("&&");
    const hasCounterpart = definitions.some((other) => {
      const otherLast = other.conditions.at(-1);
      return (
        other !== entry &&
        other.file === entry.file &&
        other.conditions.slice(0, -1).join("&&") === outer &&
        (otherLast === `!(${last})` || last === `!(${otherLast})`)
      );
    });
    return hasCounterpart ? entry.conditions.slice(0, -1) : entry.conditions;
  };
  return definitions.every(
    (entry) =>
      conditionsOf(entry).length > 0 ||
      (entry.modules.length > 0 &&
        entry.modules.every((module) =>
          PLATFORM_MODULES.has(module.identifier),
        )),
  );
}

/** The contexts a manual page would list for a table entry that has no page. */
function contextsFromPlaces(
  places: AllowedPlaces,
  forbidden: readonly string[],
): ManualContext[] {
  const contexts: ManualContext[] = [];
  if (places.serverLevel) contexts.push("server config");
  if (places.serverLevel && !forbidden.includes("NOT_IN_VIRTUALHOST")) {
    contexts.push("virtual host");
  }
  if (places.directoryLevel) contexts.push("directory");
  if (places.htaccess) contexts.push(".htaccess");
  return contexts;
}

/** A note as a sentence of its own: a capital at the start, a full stop at the end. */
function asSentence(text: string): string {
  const trimmed = text.trim();
  const closed = /[.?!]["')]*$/.test(trimmed) ? trimmed : `${trimmed}.`;
  return closed.charAt(0).toUpperCase() + closed.slice(1);
}

/** A help text without the word that only marks it: "DEPRECATED: ...", "disabled, ...", "... (obsolete)". */
function withoutMarker(help: string): string {
  return help
    .replace(/^\s*(?:deprecated|disabled|obsolete)\s*[:,]\s*/i, "")
    .replace(/\s*\((?:deprecated|obsolete)[^)]*\)\s*$/i, "");
}

/**
 * What to tell the user of a deprecated name, or null when the name is
 * not deprecated. The sources, best first: the manual's own note about the
 * directive, what the upgrading page says about it, a usage text that
 * calls it an old name, the warning its handler logs, and the help text of
 * the command table.
 */
function deprecationOf(
  directive: ManualDirective | undefined,
  definitions: readonly CEntry[],
  upgradeNote: string | undefined,
): string | null {
  const help = definitions[0]?.help ?? null;
  const helpSaysSo = help !== null && DEPRECATION_WORDS.test(help);
  const descriptionSaysSo =
    directive !== undefined && /^deprecated\b/i.test(directive.description);
  if (!directive?.deprecationNote && !descriptionSaysSo && !helpSaysSo) {
    return null;
  }
  const notice = definitions.find((entry) => entry.notice !== null)?.notice;
  const note =
    directive?.deprecationNote ??
    (upgradeNote === undefined
      ? undefined
      : shortenText(upgradeNote, NOTE_LIMIT) || undefined) ??
    directive?.oldNameNote ??
    notice ??
    (helpSaysSo ? withoutMarker(help) : null) ??
    directive?.description;
  return note === undefined ? null : asSentence(note);
}

/**
 * The fields that come from the command tables. `ownModule` is the
 * identifier of the module the directive is listed under; the providers are
 * only written down when they say more than that.
 */
function tableFields(
  definitions: readonly CEntry[],
  ownModule: string | null,
): Pick<
  CatalogDirective,
  | "args"
  | "allowed"
  | "forbidden"
  | "conditional"
  | "providers"
  | "removed"
  | "rawBody"
  | "pathCheck"
> {
  const best = definitions[0];
  if (best === undefined) {
    return { args: null, allowed: null, forbidden: [], conditional: false };
  }
  const checked = definitions.find((entry) => entry.forbidden !== null);
  const providers = unique(
    definitions.flatMap((entry) =>
      entry.modules.map((module) => module.identifier),
    ),
  );
  const refused = definitions.every(
    (entry) => entry.handler === REFUSING_HANDLER && entry.help !== null,
  );
  return {
    args: best.kind,
    allowed: allowedPlaces(best.mask),
    forbidden: checked?.forbidden ?? [],
    conditional: isConditional(definitions),
    ...(providers.length === 1 && providers[0] === ownModule
      ? {}
      : { providers }),
    ...(refused && best.help !== null ? { removed: best.help } : {}),
    ...(best.pathCheck !== null &&
    definitions.every((entry) => entry.pathCheck === best.pathCheck)
      ? { pathCheck: best.pathCheck }
      : {}),
    ...(best.section && providers.some((id) => RAW_BODY_MODULES.has(id))
      ? { rawBody: true }
      : {}),
  };
}

/** The record of a name that the release no longer has: no table facts, and the advice as its `removed` text. */
function goneEntry(
  name: string,
  advice: string,
  removedIn: string,
  docUrl: string,
): CatalogDirective {
  return {
    name,
    section: false,
    module: MODULE_OF_GONE_NAMES,
    description: advice,
    syntax: `${name} ...`,
    default: null,
    contexts: [],
    override: [],
    status: null,
    compatibility: null,
    docUrl,
    args: null,
    allowed: null,
    forbidden: [],
    deprecated: null,
    conditional: false,
    removed: advice,
    removedIn,
    undocumented: true,
  };
}

/**
 * Builds the catalog from what the two readers found. `overrides` holds
 * what earlier releases did differently and what to do about names that
 * are gone or deprecated; see `overrides.ts`.
 */
export function buildCatalog(
  manual: Manual,
  tables: CTables,
  overrides: Overrides = OVERRIDES,
): BuildResult {
  const problems: Problem[] = [...manual.problems, ...tables.problems];
  const declared = new Map<string, CModule>(
    tables.modules.map((module) => [module.identifier, module]),
  );

  const moduleOf = new Map<string, ManualModule>(
    manual.modules.map((module) => [module.name, module]),
  );
  const modules: CatalogModule[] = manual.modules.map((module) => {
    const identifier =
      module.identifier ?? PAGE_IDENTIFIERS[module.page] ?? null;
    const declaration =
      identifier === null ? undefined : declared.get(identifier);
    if (identifier !== null && declaration === undefined) {
      problems.push({
        kind: "module-not-in-source",
        message: `${module.name}: the source declares no ${identifier}`,
      });
    }
    return {
      name: module.name,
      identifier,
      // <IfModule> compares with the file that declares the module, which the
      // manual does not always give exactly (mod_heartbeat, mod_sed, core).
      sourceFile: declaration ? baseName(declaration.file) : module.sourceFile,
      status: module.status,
      description: module.description,
      docUrl: module.docUrl,
      builtIn: identifier !== null && BUILT_IN.has(identifier),
    };
  });
  for (const extra of UNDOCUMENTED_MODULES) {
    const declaration = declared.get(extra.identifier);
    const page = manual.modules.find((module) => module.page === extra.page);
    if (!declaration || !page) continue;
    modules.push({
      name: extra.name,
      identifier: extra.identifier,
      sourceFile: baseName(declaration.file),
      status: page.status,
      description: extra.description,
      docUrl: page.docUrl,
      builtIn: BUILT_IN.has(extra.identifier),
    });
  }
  const moduleByIdentifier = new Map<string, CatalogModule>();
  for (const module of modules) {
    if (module.identifier !== null) {
      moduleByIdentifier.set(module.identifier, module);
    }
  }

  const byKey = new Map<string, CEntry[]>();
  for (const entry of tables.entries) {
    const key = keyOf(entry.name, entry.section);
    const list = byKey.get(key);
    if (list) list.push(entry);
    else byKey.set(key, [entry]);
  }
  for (const [key, definitions] of byKey) {
    const first = definitions[0];
    const same = definitions.every(
      (entry) => entry.kind === first?.kind && entry.mask === first.mask,
    );
    if (same) continue;
    problems.push({
      kind: "inconsistent-definitions",
      message: `${key}: defined with different argument kinds or flags in ${unique(definitions.map((entry) => entry.file)).join(", ")}`,
    });
  }

  // A name is known when the manual or any table has it as a directive.
  const knownNames = new Set([
    ...manual.directives
      .filter((entry) => !entry.section)
      .map((entry) => lower(entry.name)),
    ...tables.entries
      .filter((entry) => !entry.section)
      .map((entry) => lower(entry.name)),
  ]);
  const upgrading = readUpgrading(manual.upgrading.root, (name) =>
    knownNames.has(lower(name)),
  );

  const used = new Set<string>();
  const directives: CatalogDirective[] = [];
  const manualOnly: string[] = [];
  for (const directive of manual.directives) {
    const page = moduleOf.get(directive.module);
    const key = keyOf(directive.name, directive.section);
    const candidates = byKey.get(key) ?? [];
    if (candidates.length === 0) manualOnly.push(directive.name);
    else used.add(key);
    // The entry of the module the manual names comes first, then the one in
    // the file the manual names, then one that every build has.
    const identifier = page?.identifier ?? PAGE_IDENTIFIERS[page?.page ?? ""];
    const rank = (entry: CEntry): number =>
      (entry.modules.some((module) => module.identifier === identifier)
        ? 0
        : 4) +
      (entry.modules.some(
        (module) => baseName(module.file) === page?.sourceFile,
      )
        ? 0
        : 2) +
      (entry.conditions.length > 0 ? 1 : 0);
    const definitions = candidates.toSorted(
      (a, b) =>
        rank(a) - rank(b) || a.file.localeCompare(b.file) || a.line - b.line,
    );
    const best = definitions[0];
    const {
      summary,
      deprecationNote: _note,
      oldNameNote: _oldName,
      ...texts
    } = directive;
    directives.push({
      ...texts,
      deprecated: deprecationOf(
        directive,
        definitions,
        directive.section ? undefined : upgrading.notes.get(key),
      ),
      ...tableFields(definitions, identifier ?? null),
      ...(summary === null ? {} : { summary }),
      ...(best && best.name !== directive.name ? { tableName: best.name } : {}),
    });
  }

  const tableOnlyAdded: string[] = [];
  const tableOnlySkipped: string[] = [];
  for (const [key, definitions] of byKey) {
    if (used.has(key)) continue;
    const best = definitions[0];
    if (best === undefined) continue;
    const label = best.section ? `<${best.name}>` : best.name;
    const module = definitions
      .flatMap((entry) => entry.modules)
      .map((owner) => moduleByIdentifier.get(owner.identifier))
      .find((found) => found !== undefined);
    // Names of example and test modules, and names marked as internal, are
    // of no use to someone writing a configuration.
    if (module === undefined || (best.help ?? "").startsWith("(internal)")) {
      tableOnlySkipped.push(label);
      continue;
    }
    tableOnlyAdded.push(label);
    const fields = tableFields(definitions, module.identifier);
    const places = allowedPlaces(best.mask);
    const argument = best.kind === "FLAG" ? "On|Off" : "...";
    directives.push({
      name: best.name,
      section: best.section,
      module: module.name,
      description: best.help ?? "",
      syntax: best.section
        ? `<${best.name} ...> ... </${best.name}>`
        : `${best.name} ${argument}`,
      default: null,
      contexts: contextsFromPlaces(places, fields.forbidden),
      override: places.allowOverride,
      status: module.status,
      compatibility: null,
      docUrl: module.docUrl,
      deprecated: fields.removed
        ? null
        : deprecationOf(
            undefined,
            definitions,
            best.section ? undefined : upgrading.notes.get(key),
          ),
      ...fields,
      undocumented: true,
    });
  }

  // Names of older releases that this one no longer has.
  const gone: string[] = [];
  for (const { name, advice, section } of upgrading.gone) {
    gone.push(name);
    directives.push(
      goneEntry(name, advice, AFTER_2_2, `${manual.upgrading.url}#${section}`),
    );
  }
  const stale = (message: string): void => {
    problems.push({ kind: "stale-override", message });
  };
  for (const former of overrides.formerNames) {
    const page = moduleOf.get(former.page);
    if (knownNames.has(lower(former.name)) || page === undefined) {
      stale(
        `${former.name}: the release has the name again, or no page ${former.page}`,
      );
      continue;
    }
    gone.push(former.name);
    directives.push(
      goneEntry(former.name, former.advice, former.removedIn, page.docUrl),
    );
  }
  const documentedDirective = (name: string): CatalogDirective | undefined =>
    directives.find(
      (entry) => !entry.section && lower(entry.name) === lower(name),
    );
  for (const { directive, provider, before } of overrides.earlierProviders) {
    const entry = documentedDirective(directive);
    const own =
      entry === undefined
        ? undefined
        : modules.find((module) => module.name === entry.module);
    const now = entry?.providers ?? (own?.identifier ? [own.identifier] : []);
    if (
      entry === undefined ||
      !moduleByIdentifier.has(provider) ||
      now.includes(provider)
    ) {
      stale(
        `${directive}: ${provider} defines it in this release, or one of the two is gone (it was listed as a provider before ${before})`,
      );
      continue;
    }
    entry.earlierProviders = { ...entry.earlierProviders, [provider]: before };
  }
  for (const { directive, before } of overrides.earlierReadTime) {
    const entry = documentedDirective(directive);
    if (entry?.allowed == null || entry.allowed.execOnRead) {
      stale(
        `${directive}: this release has no such directive, or runs it while the file is read again (it was listed as doing so before ${before})`,
      );
      continue;
    }
    entry.execOnReadBefore = before;
  }

  // What to do about each name that is gone or deprecated.
  if (overrides.remedies !== undefined) {
    const remedies = new Map(
      overrides.remedies.map((remedy) => [lower(remedy.name), remedy]),
    );
    const usable = (name: string): boolean =>
      directives.some(
        (entry) =>
          entry.name === name &&
          entry.removed === undefined &&
          entry.deprecated === null,
      );
    for (const entry of directives) {
      if (entry.removed === undefined && entry.deprecated === null) continue;
      const remedy = entry.section
        ? undefined
        : remedies.get(lower(entry.name));
      if (remedy === undefined) {
        problems.push({
          kind: "missing-remedy",
          message: `${entry.name}: the server refuses or has deprecated it, and REMEDIES in scripts/catalog/overrides.ts does not say what to do about it`,
        });
        continue;
      }
      remedies.delete(lower(entry.name));
      const unknown = remedy.replacedBy.filter((name) => !usable(name));
      if (unknown.length > 0 || !/^[A-Z].*\.$/.test(remedy.advice)) {
        stale(
          `${entry.name}: its remedy names ${unknown.join(", ") || "nothing wrong"}, which must be names this release has and has not deprecated, and its advice must be whole sentences`,
        );
        continue;
      }
      entry.advice = remedy.advice;
      if (remedy.replacedBy.length > 0)
        entry.replacedBy = [...remedy.replacedBy];
    }
    for (const remedy of remedies.values()) {
      stale(
        `${remedy.name}: it has a remedy, and the release neither refuses nor deprecates the name`,
      );
    }
  }

  directives.sort(
    (a, b) =>
      lower(a.name).localeCompare(lower(b.name)) ||
      Number(a.section) - Number(b.section) ||
      a.module.localeCompare(b.module),
  );

  const documented = directives.filter((entry) => entry.undocumented !== true);
  return {
    data: { httpdVersion: manual.version, modules, directives },
    problems,
    counts: {
      modules: modules.length,
      manualDirectives: manual.directives.length,
      manualSections: manual.directives.filter((entry) => entry.section).length,
      stubs: manual.stubs,
      tableEntries: tables.entries.length,
      tableNames: new Set(
        tables.entries.map((entry) => keyOf(entry.name, entry.section)),
      ).size,
      matched: manual.directives.length - manualOnly.length,
      manualOnly,
      tableOnlyAdded,
      tableOnlySkipped,
      withHandlerCheck: documented.filter((entry) => entry.forbidden.length > 0)
        .length,
      forbidInVirtualHost: documented.filter((entry) =>
        entry.forbidden.includes("NOT_IN_VIRTUALHOST"),
      ).length,
      conditional: directives.filter((entry) => entry.conditional).length,
      deprecated: directives.filter(
        (entry) => entry.deprecated !== null || entry.removed !== undefined,
      ).length,
      gone: gone.toSorted(),
      deadEntries: tables.counts.deadEntries,
    },
  };
}

/** Lists the keys of a record in the order the catalog file uses. */
function ordered(directive: CatalogDirective): CatalogDirective {
  return {
    name: directive.name,
    section: directive.section,
    module: directive.module,
    description: directive.description,
    syntax: directive.syntax,
    default: directive.default,
    contexts: directive.contexts,
    override: directive.override,
    status: directive.status,
    compatibility: directive.compatibility,
    docUrl: directive.docUrl,
    args: directive.args,
    allowed: directive.allowed,
    forbidden: directive.forbidden,
    deprecated: directive.deprecated,
    conditional: directive.conditional,
    ...(directive.summary === undefined ? {} : { summary: directive.summary }),
    ...(directive.providers === undefined
      ? {}
      : { providers: directive.providers }),
    ...(directive.tableName === undefined
      ? {}
      : { tableName: directive.tableName }),
    ...(directive.pathCheck === undefined
      ? {}
      : { pathCheck: directive.pathCheck }),
    ...(directive.removed === undefined ? {} : { removed: directive.removed }),
    ...(directive.removedIn === undefined
      ? {}
      : { removedIn: directive.removedIn }),
    ...(directive.advice === undefined ? {} : { advice: directive.advice }),
    ...(directive.replacedBy === undefined
      ? {}
      : { replacedBy: directive.replacedBy }),
    ...(directive.earlierProviders === undefined
      ? {}
      : { earlierProviders: directive.earlierProviders }),
    ...(directive.execOnReadBefore === undefined
      ? {}
      : { execOnReadBefore: directive.execOnReadBefore }),
    ...(directive.undocumented === undefined
      ? {}
      : { undocumented: directive.undocumented }),
    ...(directive.rawBody === undefined ? {} : { rawBody: directive.rawBody }),
  };
}

const recordLines = (records: readonly object[]): string =>
  records.map((record) => JSON.stringify(record)).join(",\n");

/** The catalog as JSON text: one module or directive per line, so that a diff between two releases reads well. */
export function serializeCatalog(data: CatalogData): string {
  return [
    "{",
    `"httpdVersion": ${JSON.stringify(data.httpdVersion)},`,
    '"modules": [',
    `${recordLines(data.modules)}`,
    "],",
    '"directives": [',
    `${recordLines(data.directives.map(ordered))}`,
    "]",
    "}",
    "",
  ].join("\n");
}
