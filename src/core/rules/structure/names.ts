/**
 * Names: a directive or section the server does not know, one written as
 * the other, names that are deprecated or gone, and a no-break space that
 * glues two words into one.
 */
import type { ConfigModel, MacroUse } from "../../analysis/index.ts";
import { rangeWithin } from "../../analysis/index.ts";
import {
  walk,
  type Directive,
  type Document,
  type Position,
  type Range,
  type Section,
} from "../../ast.ts";
import type { Catalog, CatalogDirective } from "../../catalog.ts";
import type {
  Fix,
  FixApplicability,
  Severity,
  TextEdit,
} from "../../diagnostic.ts";
import type { LintOptions } from "../../lint.ts";
import type { Rule, RuleContext } from "../types.ts";
import {
  andRefuses,
  conflictMarkerAt,
  downTheSections,
  entriesFor,
  leadingOddSpaces,
  MANUAL,
  nameIsFixed,
  ODD_SPACE,
  oddSpaceName,
  orList,
  refuses,
  shown,
  startsWithOddSpace,
  SYNTAX_URL,
  textOf,
  unlessSkipped,
} from "./shared.ts";

const BOM = "\uFEFF";

// Spelling suggestions

/**
 * The number of single-character edits between two words (insert, delete,
 * replace, or swap two neighbours), or `limit + 1` when it is more than
 * `limit`.
 */
export function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let twoBack: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1];
      let cost = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (same ? 0 : 1),
      );
      const swapped =
        i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1];
      if (swapped) cost = Math.min(cost, twoBack[j - 2]! + 1);
      current.push(cost);
      best = Math.min(best, cost);
    }
    if (best > limit) return limit + 1;
    twoBack = previous;
    previous = current;
  }
  return Math.min(previous[b.length]!, limit + 1);
}

/**
 * How many slips a name may have and still count as a misspelling of
 * another. More than two and the name is more likely a directive of a
 * module the catalog does not have.
 */
const slipsAllowed = (length: number): number => (length <= 4 ? 1 : 2);

/** Known names by their length, so that a search only looks at names of a length that can match. */
type ByLength = Map<number, string[]>;

interface NameLists {
  directives: ByLength;
  sections: ByLength;
  /** Earlier answers of `closeNames`, by the name asked for. */
  answers: Map<string, string[]>;
}

const nameLists = new WeakMap<Catalog, NameLists>();

/** How many answers are kept. An editor asks about the same few names over and over; a file of made-up names must not fill the memory. */
const ANSWERS_KEPT = 2000;

/** The names a misspelt one can be matched against: each once, without the ones the server only knows to refuse. */
function knownNames(catalog: Catalog): NameLists {
  let lists = nameLists.get(catalog);
  if (!lists) {
    const pick = (section: boolean): ByLength => {
      const byLength: ByLength = new Map();
      const names = new Set(
        catalog.directives
          .filter((entry) => entry.section === section && !entry.removed)
          .map((entry) => entry.name),
      );
      for (const name of names) {
        const same = byLength.get(name.length);
        if (same) same.push(name);
        else byLength.set(name.length, [name]);
      }
      return byLength;
    };
    lists = {
      directives: pick(false),
      sections: pick(true),
      answers: new Map(),
    };
    nameLists.set(catalog, lists);
  }
  return lists;
}

/**
 * The known names closest to `name`, nearest first; at most three. The
 * answer for a name is worked out once per catalog and then remembered.
 */
export function closeNames(
  catalog: Catalog,
  name: string,
  section: boolean,
): string[] {
  const lists = knownNames(catalog);
  const lower = name.toLowerCase();
  const key = section ? `<${lower}` : lower;
  const known = lists.answers.get(key);
  if (known) return known;
  const limit = slipsAllowed(lower.length);
  const found: { name: string; distance: number }[] = [];
  const byLength = section ? lists.sections : lists.directives;
  for (
    let length = lower.length - limit;
    length <= lower.length + limit;
    length++
  ) {
    for (const candidate of byLength.get(length) ?? []) {
      const distance = editDistance(lower, candidate.toLowerCase(), limit);
      if (distance <= limit) found.push({ name: candidate, distance });
    }
  }
  found.sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name));
  const nearest = found[0]?.distance;
  // A name one slip away beats names two slips away: only the nearest are offered.
  const answer = found
    .filter((entry) => entry.distance === nearest)
    .slice(0, 3)
    .map((entry) => entry.name);
  if (lists.answers.size >= ANSWERS_KEPT) lists.answers.clear();
  lists.answers.set(key, answer);
  return answer;
}

/**
 * How many different unknown names of one file get a spelling search. A
 * file with more of them is not an Apache configuration with slips in it,
 * and the search is the costly part of the rule.
 */
const NAMES_SEARCHED = 200;

// unknown-directive

/**
 * How the names of widely used modules from outside the Apache distribution
 * start (PHP, mod_wsgi, Passenger, ModSecurity, mod_perl, mod_fcgid ...), in
 * lower case. A name like that is no slip.
 */
const OUTSIDE_PREFIXES = [
  "php",
  "wsgi",
  "passenger",
  "sec",
  "perl",
  "python",
  "fcgid",
  "fastcgi",
  "modpagespeed",
  "pagespeed",
  "oidc",
  "jk",
  "geoip",
  "maxminddb",
  "shib",
  "cas",
  "dos",
  "qs_",
  "rpaf",
  "xsendfile",
  "mono",
  "svn",
  "authzsvn",
  "krb",
  "gssapi",
  "mellon",
  "nss",
  "gnutls",
  "suphp",
  "cloudflare",
  "authpam",
  "assignuserid",
  "ruidgid",
];

const fromOutside = (name: string): boolean => {
  const lower = name.toLowerCase();
  return OUTSIDE_PREFIXES.some((prefix) => lower.startsWith(prefix));
};

/** True when a `LoadModule` line the server may read loads a module the catalog does not have. */
export function loadsOutsideModule(model: ConfigModel): boolean {
  return model.modules.loadLines.some(
    (line) =>
      line.active !== "no" &&
      (line.identifier === null || line.module === undefined),
  );
}

/**
 * True when the file shows every module the server has: it is the whole
 * configuration and its `LoadModule` lines are the list.
 */
function moduleListKnown(model: ConfigModel, options: LintOptions): boolean {
  return (
    model.wholeConfig &&
    model.modules.hasLoadModule &&
    options.assumeModulesLoaded !== true
  );
}

/** What the conditional sections around a place test for, as far as an unknown name there is concerned. */
interface Guards {
  /** True when one of them tests for something the catalog does not know: a module or a name from outside. */
  outside: boolean;
  /** The names `<IfDirective>` and `<IfSection>` around the place test for, in lower case. */
  tested: ReadonlySet<string>;
}

const NO_GUARDS: Guards = { outside: false, tested: new Set() };

/**
 * The guards at the place inside a section. An unknown name behind a test
 * for a module from outside, or for that very name, is most likely that
 * module's.
 */
function guardsOf(
  model: ConfigModel,
  catalog: Catalog,
): (section: Section | null) => Guards {
  return downTheSections(NO_GUARDS, (outer, section) => {
    const info = model.section(section);
    if (info.kind !== "conditional" || info.negated || outer.outside) {
      return outer;
    }
    if (info.which === "IfModule") {
      return info.ifModule?.module === undefined
        ? { ...outer, outside: true }
        : outer;
    }
    if (info.which !== "IfDirective" && info.which !== "IfSection") {
      return outer;
    }
    const test = info.test;
    if (test === null || catalog.definitions(test).length === 0) {
      return { ...outer, outside: true };
    }
    // A name the catalog has: at most as many as the catalog holds.
    const lower = test.toLowerCase();
    if (outer.tested.has(lower)) return outer;
    return { ...outer, tested: new Set(outer.tested).add(lower) };
  });
}

/** The part of a name before its first no-break (or other unusual) space, when that part is a known name. */
function knownBeforeOddSpace(
  catalog: Catalog,
  node: Directive | Section,
): string | null {
  const at = node.name.search(ODD_SPACE);
  if (at <= 0) return null;
  const head = node.name.slice(0, at);
  const wantSection = node.type === "section";
  const known = catalog
    .definitions(head)
    .some((entry) => entry.section === wantSection);
  return known ? head : null;
}

/** The position `by` characters further along the same line. */
const along = (position: Position, by: number): Position => ({
  line: position.line,
  character: position.character + by,
  offset: position.offset + by,
});

/** Replaces the name in the opening tag and, when it is spelt the same way, in the closing tag. */
function renameEdits(
  document: Document,
  node: Directive | Section,
  to: string,
): TextEdit[] {
  const edits: TextEdit[] = [{ range: node.nameRange, newText: to }];
  if (node.type !== "section" || !node.closeRange) return edits;
  const closing = textOf(document, node.closeRange);
  if (!closing.toLowerCase().startsWith(`</${node.name.toLowerCase()}`)) {
    return edits;
  }
  const start = along(node.closeRange.start, 2);
  edits.push({
    range: { start, end: along(start, node.name.length) },
    newText: to,
  });
  return edits;
}

/** A line whose first word is one ">" or more: the server strips one and is left with no name it knows. */
const startsWithBracket = (
  node: Directive | Section,
): node is Directive & { nameBracket: Range } =>
  node.type === "directive" &&
  /^>*$/.test(node.name) &&
  node.nameBracket !== undefined &&
  node.nameVariables === undefined;

const withoutUnderscores = (name: string): string =>
  name.replaceAll("_", "").toLowerCase();

/**
 * True when a name that is one slip away may still not be a slip. nginx
 * writes `server_name www.example.com;` where Apache has `ServerName`, so
 * with an underscore as the only difference, or a line that ends or goes on
 * the way other formats do, the file may be another program's. Then a
 * person has to say that the Apache name is meant.
 */
function maybeAnotherFormat(node: Directive | Section, known: string): boolean {
  if (
    node.name.includes("_") &&
    withoutUnderscores(node.name) === withoutUnderscores(known)
  )
    return true;
  if (node.type === "section") return false;
  const second = node.args[0]?.raw;
  return (
    second === "=" || second === ":" || /[;{,]$/.test(node.rawArgs.trimEnd())
  );
}

// Names of macros

interface MacroFinding {
  severity: Severity;
  message: string;
  /** The names to offer, nearest first. */
  close: string[];
}

/** The macros of a file, sorted once so that each `Use` line looks at few of them. */
interface MacroNames {
  /** True when a `<Macro>` has a name that is not final: it may be any name. */
  unreadable: boolean;
  /** Where the last definition of a name starts, by the name in lower case. */
  last: Map<string, number>;
  /** Each name once, as first written, with the place of its first definition: by the length of the name. */
  byLength: Map<number, { name: string; first: number }[]>;
  /** How much work the spelling searches of this file may still do, in pairs of letters. */
  budget: number;
}

/**
 * The spelling searches for macro names stop after this many pairs of
 * letters. A file with a few hundred macros and as many slips stays below
 * it; one with tens of thousands is generated, and its names differ by one
 * character anyway.
 */
const LETTERS_COMPARED = 10_000_000;

function macroNamesOf(model: ConfigModel): MacroNames {
  const names: MacroNames = {
    unreadable: false,
    last: new Map(),
    byLength: new Map(),
    budget: LETTERS_COMPARED,
  };
  for (const { section, macroName } of model.macros.definitions) {
    if (macroName === null) return { ...names, unreadable: true };
    if (model.context(section).live === "no") continue;
    const lower = macroName.toLowerCase();
    const at = section.range.start.offset;
    if (!names.last.has(lower)) {
      const entry = { name: macroName, first: at };
      const same = names.byLength.get(lower.length);
      if (same) same.push(entry);
      else names.byLength.set(lower.length, [entry]);
    }
    names.last.set(lower, at);
  }
  return names;
}

/** The names of the macros defined before a place that are closest to `lower`; at most three. */
function closeMacros(
  names: MacroNames,
  lower: string,
  before: number,
): string[] {
  const limit = slipsAllowed(lower.length);
  const found: { name: string; first: number; distance: number }[] = [];
  for (
    let length = Math.max(1, lower.length - limit);
    length <= lower.length + limit;
    length++
  ) {
    for (const { name, first } of names.byLength.get(length) ?? []) {
      // The names are in the order of the file.
      if (first >= before) break;
      names.budget -= lower.length * length;
      if (names.budget < 0) return [];
      const distance = editDistance(lower, name.toLowerCase(), limit);
      if (distance <= limit) found.push({ name, first, distance });
    }
  }
  found.sort((a, b) => a.distance - b.distance || a.first - b.first);
  return found
    .filter(({ distance }) => distance === found[0]!.distance)
    .slice(0, 3)
    .map(({ name }) => name);
}

/**
 * What is wrong with a `Use` line whose macro no `<Macro>` section above it
 * defines. Null when another file may define it and nothing here looks
 * like it.
 */
function undefinedMacro(
  use: MacroUse,
  names: MacroNames,
  { document, model }: RuleContext,
  outcome: string,
): MacroFinding | null {
  if (use.name === null || use.macro || names.unreadable) return null;
  const { name } = use;
  const lower = name.toLowerCase();
  const before = use.directive.range.start.offset;
  // Nothing outside of this file can define the macro.
  const certain =
    model.wholeConfig && model.includes.length === 0 && !document.templates;
  const severity: Severity = certain ? "error" : "warning";
  const unless = certain
    ? outcome
    : `${outcome.slice(0, -1)} unless another file defines it.`;
  if ((names.last.get(lower) ?? -1) >= before) {
    return {
      severity,
      message: `The macro ${name} is defined further down only, and the server reads the file from top to bottom. ${unless} Move the <Macro> section above this line.`,
      close: [],
    };
  }
  const close = closeMacros(names, lower, before);
  if (close.length === 0 && !certain) return null;
  return {
    severity,
    message: `No <Macro> above this line defines ${name}. ${unless} ${close.length > 0 ? `Did you mean ${orList(close)}?` : "Define the macro first, or remove the line."}`,
    close,
  };
}

const unknownDirective: Rule = {
  meta: {
    id: "unknown-directive",
    severity: "warning",
    description:
      "A directive or section name that no module of the Apache distribution provides, or a macro name that nothing defines.",
    url: `${MANUAL}mod/quickreference.html`,
  },
  check(context) {
    const { document, catalog, model, options, report } = context;
    let outsideLoaded: boolean | undefined;
    let listKnown: boolean | undefined;
    const guards = guardsOf(model, catalog);
    // The names of this file that were searched for, with what was found.
    const searched = new Map<string, string[]>();
    const closeTo = (name: string, isSection: boolean): string[] => {
      const key = (isSection ? "<" : "") + name.toLowerCase();
      let close = searched.get(key);
      if (!close) {
        close =
          searched.size < NAMES_SEARCHED
            ? closeNames(catalog, name, isSection)
            : [];
        searched.set(key, close);
      }
      return close;
    };
    for (const node of walk(document.nodes)) {
      if (node.type !== "directive" && node.type !== "section") continue;
      if (conflictMarkerAt(document, node.range.start.offset)) {
        const where = model.context(node);
        if (!where.checked) continue;
        report({
          at: node.nameRange,
          severity: unlessSkipped("error", where.live),
          message: `This line is a merge conflict marker that was left in the file. ${refuses(where.fileKind, where.live)} Keep the lines you want from the two sides and remove the marker lines.`,
        });
        continue;
      }
      if (startsWithBracket(node)) {
        const where = model.context(node);
        if (!where.checked) continue;
        report({
          at: node.nameBracket,
          severity: unlessSkipped("error", where.live),
          message: `This line starts with ">", so the server finds no directive name on it and ${andRefuses(where.fileKind, where.live)}. Remove the ">", or put it at the end of the tag it belongs to.`,
        });
        continue;
      }
      if (!nameIsFixed(node) || node.name.startsWith(BOM)) continue;
      // no-break-space reports a line that starts with a no-break space.
      if (startsWithOddSpace(node.name)) continue;
      if (catalog.definitions(node.name).length > 0) continue;
      const where = model.context(node);
      if (!where.checked) continue;
      // name-trailing-bracket reports a name with more than one ">" after it.
      if (node.nameBracket && node.name.endsWith(">")) continue;
      if (knownBeforeOddSpace(catalog, node)) continue;
      if (node.type === "directive" && node.name.trim() === "") {
        // Only quotes can make a name of nothing but spaces, and no module
        // has a directive called that.
        report({
          at: node,
          severity: unlessSkipped("error", where.live),
          message: `The first word of this line is a quoted string that holds only ${/^ +$/.test(node.name) ? "spaces" : "white space"}. The server takes it as a directive name, knows none like it and ${andRefuses(where.fileKind, where.live)}. Remove the quotes, or the line.`,
        });
        continue;
      }
      outsideLoaded ??= loadsOutsideModule(model);
      const guarded = guards(node.parent);
      if (guarded.outside || guarded.tested.has(node.name.toLowerCase())) {
        continue;
      }
      listKnown ??= moduleListKnown(model, options);
      const isSection = node.type === "section";
      // A name that starts like those of a well-known outside module is
      // that module's, however close it is to an Apache name.
      if (!listKnown && fromOutside(node.name)) continue;
      const close = closeTo(node.name, isSection);
      const kind = isSection ? "section" : "directive";
      if (outsideLoaded) {
        // The module may bring the name. Only one that is a single slip away
        // from an Apache name is worth a note.
        if (fromOutside(node.name) || node.name.length < 6) continue;
        const [known] = close;
        if (known === undefined || close.length > 1) continue;
        if (editDistance(node.name.toLowerCase(), known.toLowerCase(), 1) > 1) {
          continue;
        }
        if (maybeAnotherFormat(node, known)) continue;
        report({
          at: node,
          severity: "information",
          message: `${shown(node)} is not a ${kind} of any Apache module. Did you mean ${isSection ? `<${known}>` : known}? This file loads a module that this tool does not know, and that module may provide the name.`,
          fixes: [
            {
              title: `Replace with ${isSection ? `<${known}>` : known}`,
              applicability: "manual",
              edits: renameEdits(document, node, known),
            },
          ],
        });
        continue;
      }
      const hint =
        close.length > 0
          ? ` Did you mean ${orList(close.map((name) => (isSection ? `<${name}>` : name)))}?`
          : "";
      const outcome = listKnown
        ? `No module loaded in this file provides it, so the server ${andRefuses(where.fileKind, where.live)}.`
        : `${refuses(where.fileKind, where.live).slice(0, -1)}${where.live === "unknown" ? "," : ""} unless a module from outside the Apache distribution provides it.`;
      // A rename is offered only for a single slip. Two slips can still be
      // another module's directive.
      const only =
        close.length === 1 &&
        editDistance(node.name.toLowerCase(), close[0]!.toLowerCase(), 1) <= 1
          ? close[0]
          : undefined;
      const fixes: Fix[] = only
        ? [
            {
              title: `Replace with ${isSection ? `<${only}>` : only}`,
              applicability: maybeAnotherFormat(node, only) ? "manual" : "safe",
              edits: renameEdits(document, node, only),
            },
          ]
        : [];
      const severity: Severity = listKnown
        ? unlessSkipped("error", where.live)
        : close.length > 0
          ? "warning"
          : "information";
      report({
        at: node,
        severity,
        message: `${shown(node)} is not a ${kind} of any Apache module.${hint} ${outcome}${hint === "" ? " Correct the name, or remove the line." : ""}`,
        fixes,
      });
    }
    let macroNames: MacroNames | undefined;
    for (const use of model.macros.uses) {
      const where = model.context(use.directive);
      if (!where.checked) continue;
      macroNames ??= macroNamesOf(model);
      const finding = undefinedMacro(
        use,
        macroNames,
        context,
        refuses(where.fileKind, where.live),
      );
      if (!finding) continue;
      const at = use.directive.args[0]!.range;
      const only =
        finding.close.length === 1 &&
        editDistance(
          use.name!.toLowerCase(),
          finding.close[0]!.toLowerCase(),
          1,
        ) <= 1
          ? finding.close[0]
          : undefined;
      report({
        at,
        severity: unlessSkipped(finding.severity, where.live),
        message: finding.message,
        fixes: only
          ? [
              {
                title: `Replace with ${only}`,
                // Names of macros often differ by one character, as Site1
                // and Site2 do. It may be the macro that is missing.
                applicability: "manual",
                edits: [{ range: at, newText: only }],
              },
            ]
          : [],
      });
    }
  },
};

// section-directive-mixup

const sectionDirectiveMixup: Rule = {
  meta: {
    id: "section-directive-mixup",
    severity: "error",
    description:
      "A section name is written as a directive, or a directive name as a section.",
    url: `${MANUAL}sections.html`,
  },
  check({ document, catalog, model, report }) {
    for (const node of walk(document.nodes)) {
      if (node.type !== "directive" && node.type !== "section") continue;
      if (!nameIsFixed(node)) continue;
      const definitions = catalog.definitions(node.name);
      if (definitions.length === 0) continue;
      const isSection = node.type === "section";
      if (definitions.some((entry) => entry.section === isSection)) continue;
      const where = model.context(node);
      if (!where.checked) continue;
      const name = definitions[0]!.name;
      report({
        at: node,
        severity: unlessSkipped("error", where.live),
        message: isSection
          ? `${name} is a directive, not a section. The server does not know <${node.name} and ${andRefuses(where.fileKind, where.live)}. Write it without the angle brackets and without a closing tag.`
          : `${name} is a section, not a directive. The server does not know ${node.name} without "<" and ${andRefuses(where.fileKind, where.live)}. Write <${name} ...> and close it with </${name}>.`,
      });
    }
  },
};

// deprecated-directive

/** The directive a deprecated name is another name for, when the catalog's note names one. */
function newNameIn(catalog: Catalog, note: string): string | null {
  const match =
    /(?:renamed to|old name for|older name for|deprecated name of|DEPRECATED, use) (\w+)/i.exec(
      note,
    );
  const target = match ? catalog.directive(match[1]!, false) : undefined;
  return target && !target.deprecated ? target.name : null;
}

function deprecationMessage(
  name: string,
  entry: CatalogDirective,
  newName: string | null,
): string {
  if (newName) {
    return `${name} is the old name of ${newName} and is deprecated. Use ${newName} instead.`;
  }
  return `${name} is deprecated. ${entry.advice ?? "Remove the line, or replace it."}`;
}

const deprecatedDirective: Rule = {
  meta: {
    id: "deprecated-directive",
    severity: "information",
    description: "A directive that still works but is deprecated.",
    url: `${MANUAL}upgrading.html`,
  },
  check({ document, catalog, model, report }) {
    for (const node of walk(document.nodes)) {
      if (node.type !== "directive" || !nameIsFixed(node)) continue;
      const entry = entriesFor(catalog, node)[0];
      if (!entry?.deprecated || entry.removed) continue;
      if (!model.context(node).checked) continue;
      const newName = newNameIn(catalog, entry.deprecated);
      report({
        at: node,
        message: deprecationMessage(node.name, entry, newName),
        fixes: newName
          ? [
              {
                title: `Replace with ${newName}`,
                applicability: "safe",
                edits: [{ range: node.nameRange, newText: newName }],
              },
            ]
          : [],
      });
    }
  },
};

// removed-directive

const removedDirective: Rule = {
  meta: {
    id: "removed-directive",
    severity: "error",
    description:
      "A directive of an older Apache version that the server now refuses.",
    url: `${MANUAL}upgrading.html`,
  },
  check({ document, catalog, model, report }) {
    for (const node of walk(document.nodes)) {
      if (node.type !== "directive" || !nameIsFixed(node)) continue;
      const entry = entriesFor(catalog, node)[0];
      if (!entry?.removed) continue;
      const where = model.context(node);
      if (!where.checked) continue;
      const severity = unlessSkipped("error", where.live);
      // The advice is the catalog's own sentence. The long text of the
      // manual, or of the server, is in `removed` for a hover to show.
      const gone =
        entry.removedIn === undefined
          ? "no longer exists"
          : `was removed in httpd ${entry.removedIn}`;
      report({
        at: node,
        severity,
        message: `${node.name} ${gone}. ${refuses(where.fileKind, where.live)} ${entry.advice ?? "Remove the line."}`,
      });
    }
  },
};

// no-break-space

/** One edit per no-break space in the range: each becomes a normal space. */
function spaceEdits(document: Document, range: Range): TextEdit[] {
  const edits: TextEdit[] = [];
  if (range.start.line !== range.end.line) return edits;
  const text = textOf(document, range);
  for (let i = 0; i < text.length; i++) {
    if (!ODD_SPACE.test(text[i]!)) continue;
    edits.push({
      range: { start: along(range.start, i), end: along(range.start, i + 1) },
      newText: " ",
    });
  }
  return edits;
}

/**
 * Safe where the server refuses the line as it is. Inside an argument the
 * server reads one word, and a normal space makes two of it, so a person
 * has to say that this is meant.
 */
const spaceFix = (edits: TextEdit[], applicability: FixApplicability): Fix[] =>
  edits.length > 0
    ? [{ title: "Replace with a normal space", applicability, edits }]
    : [];

const noBreakSpace: Rule = {
  meta: {
    id: "no-break-space",
    severity: "error",
    description:
      "A no-break space stands where a normal space is meant, so two words are read as one.",
    url: SYNTAX_URL,
  },
  check({ document, catalog, model, report }) {
    // Most files have none: one look at the text saves the walk.
    if (!ODD_SPACE.test(document.text)) return;
    for (const node of walk(document.nodes)) {
      if (node.type !== "directive" && node.type !== "section") continue;
      const where = model.context(node);
      if (!where.checked) continue;
      if (nameIsFixed(node) && startsWithOddSpace(node.name)) {
        // The indentation, or a whole line, of no-break spaces.
        const start = node.nameRange.start;
        const indent = {
          start,
          end: along(start, leadingOddSpaces(node.name)),
        };
        report({
          at: indent,
          severity: unlessSkipped("error", where.live),
          message: `This line starts with ${oddSpaceName(node.name[0]!)}, which the server does not take as a space. It reads the character as the start of a directive name, does not know that name and ${andRefuses(where.fileKind, where.live)}. Indent with normal spaces.`,
          fixes: spaceFix(spaceEdits(document, indent), "safe"),
        });
        continue;
      }
      const head = nameIsFixed(node)
        ? knownBeforeOddSpace(catalog, node)
        : null;
      if (head) {
        const odd = node.name[head.length]!;
        report({
          at: node.nameRange,
          severity: unlessSkipped("error", where.live),
          message: `The space after ${head} is ${oddSpaceName(odd)}, which the server does not take as a space. It reads "${node.name}" as one unknown name and ${andRefuses(where.fileKind, where.live)}. Type a normal space.`,
          fixes: spaceFix(spaceEdits(document, node.nameRange), "safe"),
        });
        continue;
      }
      for (const arg of node.args) {
        if (arg.quote !== null || arg.templated) continue;
        const at = arg.value.search(ODD_SPACE);
        if (at === -1) continue;
        const odd = oddSpaceName(arg.value[at]!);
        report({
          at: rangeWithin(arg, at, at + 1),
          severity: "warning",
          message: `This is ${odd}, which the server does not take as a space. It reads "${arg.value}" as one word. Type a normal space.`,
          fixes: spaceFix(spaceEdits(document, arg.range), "manual"),
        });
      }
    }
  },
};

export const nameRules: Rule[] = [
  unknownDirective,
  sectionDirectiveMixup,
  deprecatedDirective,
  removedDirective,
  noBreakSpace,
];
