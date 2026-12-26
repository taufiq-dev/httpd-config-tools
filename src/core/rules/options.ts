/**
 * Rules about `Options` and `AllowOverride`: `Options` lines the server
 * refuses, features that are switched on where the options they need are
 * off, and `AllowOverride` lines that do nothing or are missing.
 */
import {
  optionBits,
  type ConfigModel,
  type DirectoryLayer,
  type DirectoryLikeSection,
  type EffectiveOptions,
  type OptionBit,
} from "../analysis/index.ts";
import {
  nameIs,
  type Argument,
  type Directive,
  type Document,
  type Position,
  type Range,
  type Section,
} from "../ast.ts";
import type { Fix, Severity, TextEdit } from "../diagnostic.ts";
import { refusedForMissingModule } from "./modules.ts";
import { editDistance } from "./structure/names.ts";
import { isFilledInLater, refuses } from "./structure/shared.ts";
import type { Report, Rule, RuleContext } from "./types.ts";

const CORE_OPTIONS_URL = "https://httpd.apache.org/docs/2.4/mod/core.html";

/** Lower numbers are more serious. */
const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  error: 0,
  warning: 1,
  information: 2,
  hint: 3,
};

/** The less serious of two severities. */
const atMost = (severity: Severity, limit: Severity): Severity =>
  SEVERITY_RANK[severity] >= SEVERITY_RANK[limit] ? severity : limit;

/** True when the final value of an argument is not in the text. */
const unsettled = (arg: Argument): boolean =>
  arg.templated || arg.variables !== undefined;

// Adding a line

const at = (line: number, character: number, offset: number): Position => ({
  line,
  character,
  offset,
});

const lineEnds = new WeakMap<Document, string>();

/** The line ending of the file. Found once per file: the search reads the whole text. */
function lineEndOf(document: Document): string {
  let eol = lineEnds.get(document);
  if (eol === undefined) {
    eol = document.text.includes("\r\n") ? "\r\n" : "\n";
    lineEnds.set(document, eol);
  }
  return eol;
}

/**
 * An edit that adds `line` as a line of its own right before or right after
 * the line of `anchor`, with the anchor's indentation and the file's line
 * ending. Null when the anchor does not stand alone on one line, so the new
 * line could not be placed without touching other text.
 */
function addLine(
  document: Document,
  anchor: Directive,
  side: "before" | "after",
  line: string,
): TextEdit | null {
  const { text } = document;
  if (anchor.templatePrefix || anchor.continuations) return null;
  const { start, end } = anchor.range;
  if (start.line !== end.line) return null;
  const lineStart = text.lastIndexOf("\n", start.offset - 1) + 1;
  const indent = text.slice(lineStart, start.offset);
  if (indent.trim() !== "") return null;
  const eol = lineEndOf(document);
  if (side === "before") {
    const here = at(start.line, 0, lineStart);
    return {
      range: { start: here, end: here },
      newText: indent + line + eol,
    };
  }
  const lineEnd = text.indexOf("\n", end.offset);
  const rest = text.slice(end.offset, lineEnd === -1 ? text.length : lineEnd);
  if (rest.trim() !== "") return null;
  if (lineEnd === -1) {
    // The anchor is the last line and the file does not end in a newline.
    const here = at(end.line, end.character + rest.length, text.length);
    return {
      range: { start: here, end: here },
      newText: eol + indent + line,
    };
  }
  const here = at(end.line + 1, 0, lineEnd + 1);
  return { range: { start: here, end: here }, newText: indent + line + eol };
}

/**
 * Where a new signed `Options` line goes in the configuration `scope`: after
 * the last `Options` line there, so that no later line of the section takes
 * the option away again; with no `Options` line, before `fallback`.
 *
 * Null when the last `Options` line sits in a nested block such as
 * `<IfModule>`: a line added next to it would only count when that block is
 * read.
 */
function optionsLineEdit(
  context: RuleContext,
  scope: Section | null,
  fallback: Directive,
  line: string,
): TextEdit | null {
  const { model, document } = context;
  const last = model.directivesOf(scope, "Options").at(-1);
  if (!last) return addLine(document, fallback, "before", line);
  if (last.parent !== scope && last.parent !== fallback.parent) return null;
  return addLine(document, last, "after", line);
}

/** True for a section in which `Options` is not allowed. */
function refusesOptions(model: ConfigModel, node: Directive): boolean {
  const where = model.context(node);
  return (
    where.fileKind === "htaccess" ||
    where.inProxy ||
    where.limit !== null ||
    where.providerAlias !== null
  );
}

// invalid-options

/** The words `Options` takes, spelt as the manual spells them. `RunScripts` is an old word the server still takes. */
const OPTION_WORDS = [
  "All",
  "ExecCGI",
  "FollowSymLinks",
  "Includes",
  "IncludesNOEXEC",
  "Indexes",
  "MultiViews",
  "None",
  "SymLinksIfOwnerMatch",
];

const KNOWN_OPTION_WORDS: ReadonlySet<string> = new Set(
  [...OPTION_WORDS, "RunScripts"].map((word) => word.toLowerCase()),
);

/** What is wrong with an `Options` line; `index` is the word that breaks it. */
type OptionsFault =
  /** A word with a sign and a word without one on the same line. */
  | { kind: "mixed"; index: number }
  /** A word that is no option. */
  | { kind: "unknown"; index: number; word: string }
  /** `None` or `All` after another word. */
  | { kind: "not-first"; index: number; word: string }
  /** `+None`, `-All` and the like. */
  | { kind: "signed"; index: number; word: string };

/**
 * The first thing the server refuses in the words of an `Options` line, or
 * null when it takes the line. This follows the server's own loop over the
 * words (`set_options` in core.c), and every branch was checked with
 * `httpd -t` 2.4.67:
 *
 *     Options -Indexes FollowSymLinks   mixed       Options None +Indexes   taken
 *     Options +FollowSymlink            unknown     Options All -Indexes    taken
 *     Options Indexes None              not-first   Options -All            signed
 */
function optionsFault(
  args: readonly Pick<Argument, "value">[],
): OptionsFault | null {
  let first = true;
  let signed = false;
  let allOrNone = false;
  for (const [index, arg] of args.entries()) {
    const sign = /^[+-]/.test(arg.value);
    if (sign) {
      if (!signed && !first && !allOrNone) return { kind: "mixed", index };
      signed = true;
    } else if (!first && signed) {
      return { kind: "mixed", index };
    }
    const word = sign ? arg.value.slice(1) : arg.value;
    const lower = word.toLowerCase();
    if (lower === "none" || lower === "all") {
      if (!first) return { kind: "not-first", index, word };
      if (signed) return { kind: "signed", index, word };
      allOrNone = true;
    } else if (!KNOWN_OPTION_WORDS.has(lower)) {
      return { kind: "unknown", index, word };
    }
    first = false;
  }
  return null;
}

/** The option a misspelt word stands for, when exactly one is that near. */
function nearestOption(
  word: string,
): { name: string; distance: number } | null {
  const lower = word.toLowerCase();
  let best: { name: string; distance: number } | null = null;
  let tie = false;
  for (const name of OPTION_WORDS) {
    const distance = editDistance(lower, name.toLowerCase(), 2);
    if (distance > 2) continue;
    if (best === null || distance < best.distance) {
      best = { name, distance };
      tie = false;
    } else if (distance === best.distance) {
      tie = true;
    }
  }
  return tie ? null : best;
}

/** `Indexes,FollowSymLinks` gives its words when each one is an option; otherwise null. */
function commaWords(word: string): string[] | null {
  if (!word.includes(",")) return null;
  const words = word.split(",").filter((part) => part !== "");
  const known = words.every((part) =>
    KNOWN_OPTION_WORDS.has(part.replace(/^[+-]/, "").toLowerCase()),
  );
  return known && words.length > 1 ? words : null;
}

function optionsFaultReport(
  fault: OptionsFault,
  directive: Directive,
  outcome: string,
): Report {
  const arg = directive.args[fault.index]!;
  const plain = arg.quote === null;
  // Other words in place of this one repair the line only when the server
  // then takes all of it.
  const isTakenWith = (words: readonly string[]): boolean =>
    optionsFault(
      directive.args.flatMap((one) =>
        one === arg ? words.map((value) => ({ value })) : one,
      ),
    ) === null;
  if (fault.kind === "mixed") {
    return {
      at: arg.range,
      message: `The words of an Options line must all start with "+" or "-", or none of them may, and "${arg.value}" breaks that. ${outcome} Words with a sign change what is inherited, words without one replace it, so choose one form for the line.`,
    };
  }
  if (fault.kind === "not-first") {
    return {
      at: arg.range,
      message: `${fault.word} is only allowed as the first word of an Options line. ${outcome} Remove it, or write "${directive.name} ${fault.word}" on a line of its own.`,
    };
  }
  if (fault.kind === "signed") {
    return {
      at: arg.range,
      message: `None and All take no "+" or "-", so the server does not accept "${arg.value}". ${outcome} Write "${directive.name} None" to switch every option off, or name the options to change.`,
    };
  }
  const sign = /^[+-]/.exec(arg.value)?.[0] ?? "";
  const words = commaWords(arg.value);
  if (words) {
    const taken = isTakenWith(words);
    const advice = taken
      ? `Write "${words.join(" ")}".`
      : 'Put spaces between the words, and start all of them with "+" or "-", or none.';
    return {
      at: arg.range,
      message: `The words of an Options line are separated by spaces, and the server reads "${arg.value}" as one word that is no option. ${outcome} ${advice}`,
      fixes:
        plain && taken
          ? [
              {
                title: "Replace the commas with spaces",
                // The server refuses the line, and the words are all options.
                applicability: "safe",
                edits: [{ range: arg.range, newText: words.join(" ") }],
              },
            ]
          : undefined,
    };
  }
  const near = fault.word === "" ? null : nearestOption(fault.word);
  // None and All take no sign, so "+Non" gets the list of options instead.
  if (near && !(sign !== "" && /^(?:None|All)$/.test(near.name))) {
    const better = sign + near.name;
    return {
      at: arg.range,
      message: `"${fault.word}" is not an option. ${outcome} Write "${better}".`,
      fixes:
        plain && isTakenWith([better])
          ? [
              {
                title: `Replace "${arg.value}" with "${better}"`,
                // The server refuses the line as it is. One letter off leaves
                // one option the word can stand for; two letters off is a guess.
                applicability: near.distance === 1 ? "safe" : "manual",
                edits: [{ range: arg.range, newText: better }],
              },
            ]
          : undefined,
    };
  }
  const what =
    fault.word === ""
      ? `"${arg.value}" names no option`
      : `"${fault.word}" is not an option`;
  return {
    at: arg.range,
    message: `${what}. ${outcome} The options are ${OPTION_WORDS.slice(0, -1).join(", ")} and ${OPTION_WORDS.at(-1)}.`,
  };
}

const invalidOptions: Rule = {
  meta: {
    id: "invalid-options",
    severity: "error",
    description:
      "An Options line mixes words with and without a sign, or holds a word that is no option, so the server refuses it.",
    url: `${CORE_OPTIONS_URL}#options`,
  },
  check(context) {
    const { model } = context;
    for (const directive of model.directives("Options")) {
      const where = model.context(directive);
      if (!where.checked) continue;
      // A value that is filled in later can hold any words, a sign included.
      if (
        directive.args.some(
          (arg) => unsettled(arg) || isFilledInLater(arg.value),
        )
      ) {
        continue;
      }
      const fault = optionsFault(directive.args);
      if (!fault) continue;
      const report = optionsFaultReport(
        fault,
        directive,
        refuses(where.fileKind, where.live),
      );
      // In a block the server may skip, the line may never be read.
      context.report(
        where.live === "yes" ? report : { ...report, severity: "warning" },
      );
    }
  },
};

// includes-filter-without-options

interface SsiTrigger {
  /** The word that switches server-side includes on. */
  range: Range;
  /** How the message names it, as the start of a sentence. */
  subject: string;
}

/** The place of a filter name in a `;`-separated list, ignoring case; null when it is not in the list. */
function listItem(
  arg: Argument,
  wanted: string,
): { start: number; end: number; text: string } | null {
  let offset = 0;
  for (const piece of arg.value.split(";")) {
    const text = piece.trim();
    if (text.toLowerCase() === wanted) {
      const start = offset + piece.indexOf(text);
      return { start, end: start + text.length, text };
    }
    offset += piece.length + 1;
  }
  return null;
}

const SSI_DIRECTIVES = [
  "SetOutputFilter",
  "AddOutputFilter",
  "AddOutputFilterByType",
  "SetHandler",
  "AddHandler",
  "XBitHack",
];

/** `Includes` here stands for both words that allow server-side includes. */
const SSI_BITS: readonly OptionBit[] = ["Includes"];

/** What a line does to switch server-side includes on; null when it does not. */
function ssiTrigger(
  model: ConfigModel,
  directive: Directive,
): SsiTrigger | null {
  const first = directive.args[0];
  if (!first || unsettled(first)) return null;
  if (nameIs(directive, "SetHandler", "AddHandler")) {
    if (first.value.toLowerCase() !== "server-parsed") return null;
    return {
      range: first.range,
      subject: `The ${first.value} handler`,
    };
  }
  if (nameIs(directive, "XBitHack")) {
    const value = first.value.toLowerCase();
    if (value !== "on" && value !== "full") return null;
    return {
      range: first.range,
      subject: `${directive.name} ${first.value}`,
    };
  }
  const item = listItem(first, "includes");
  if (!item) return null;
  return {
    range: model.rangeIn(first, item.start, item.end),
    subject: `The ${item.text} filter`,
  };
}

/** True for `Options Indexes` and the like: a line whose first word has no sign replaces what is inherited. */
const isAbsolute = (directive: Directive): boolean => {
  const first = directive.args[0]?.value;
  return first !== undefined && !/^[+-]/.test(first);
};

/** True when an `Options` line switches the option on. */
const turnsOn = (directive: Directive, bit: OptionBit): boolean =>
  directive.args.some(
    (arg) =>
      !arg.value.startsWith("-") &&
      (optionBits(arg.value)?.includes(bit) ?? false),
  );

/** True when an `Options` line takes the option away with a `-` word. */
const takesAway = (directive: Directive, bit: OptionBit): boolean =>
  directive.args.some(
    (arg) =>
      arg.value.startsWith("-") &&
      (optionBits(arg.value)?.includes(bit) ?? false),
  );

/** Where a node stands; for a section, where its body stands. */
const placeOf = (model: ConfigModel, node: Directive | Section) =>
  node.type === "section" ? model.inside(node) : model.context(node);

/** True when two places are in different virtual hosts. The main server shares its sections with every host. */
const inOtherVirtualHost = (a: Section | null, b: Section | null): boolean =>
  a !== null && b !== null && a !== b;

/**
 * Gives the test "does a place of the main server have one of the options
 * in some virtual host, because that host switches it on at its own
 * level?". The host's `Options` are merged before the sections around the
 * place, so they only reach it when none of those sections sets `Options`
 * without a sign or takes the option away again.
 */
function virtualHostSwitch(
  model: ConfigModel,
  bits: readonly OptionBit[],
): (node: Directive | Section, options: EffectiveOptions) => boolean {
  let hostLines: readonly Directive[] | undefined;
  return (node, options) => {
    if (model.virtualHosts.length === 0) return false;
    if (placeOf(model, node).virtualHost !== null) return false;
    // Most files have no such host line, and then the chain is not needed.
    hostLines ??= model.virtualHosts
      .flatMap((host) => model.directivesOf(host.section, "Options"))
      .filter((line) => bits.some((bit) => turnsOn(line, bit)));
    if (hostLines.length === 0) return false;
    const sections = options.chain
      .filter((step) => step.scope !== null)
      .flatMap((step) => step.directives);
    if (sections.some(isAbsolute)) return false;
    const open = bits.filter(
      (bit) => !sections.some((line) => takesAway(line, bit)),
    );
    return hostLines.some((line) => open.some((bit) => turnsOn(line, bit)));
  };
}

/**
 * True when a macro that is used for the place may bring an `Options` line
 * that switches one of the options on. The lines of a `<Macro>` body are
 * not part of the merged `Options`, so the answer there may be too low.
 */
function macroMaySwitchOn(
  model: ConfigModel,
  node: Directive | Section,
  bits: readonly OptionBit[],
): boolean {
  if (model.macros.uses.length === 0) return false;
  if (model.macros.mayBring(node, "Options") === "unknown") return true;
  return model.macros
    .linesBrought(node, "Options")
    .some((line) => bits.some((bit) => turnsOn(line, bit)));
}

/**
 * Gives the test "may a `.htaccess` file switch one of the options on for
 * the files this node applies to?". Inside a plain `<Directory>` its own
 * `AllowOverride` decides. Anywhere else the node applies wherever the files
 * are, so every directory of the same server counts. That answer is the
 * same for every such node of a server, so it is worked out once.
 */
function htaccessSwitch(
  model: ConfigModel,
  bits: readonly OptionBit[],
): (node: Directive | Section) => boolean {
  const allowed = (place: Directive | Section): boolean => {
    const override = model.allowOverrideAt(place);
    return bits.some((bit) => override.allowsOption(bit) !== "no");
  };
  const anywhere = new Map<Section | null, boolean>();
  const anywhereIn = (host: Section | null): boolean => {
    let answer = anywhere.get(host);
    if (answer === undefined) {
      answer = model
        .directives("AllowOverride")
        .some(
          (line) =>
            !inOtherVirtualHost(model.context(line).virtualHost, host) &&
            allowed(line),
        );
      anywhere.set(host, answer);
    }
    return answer;
  };
  return (node) => {
    const where = placeOf(model, node);
    if (where.fileKind === "htaccess") return false;
    const outermost = where.directories[0];
    return outermost?.plainDirectory && outermost.path !== null
      ? allowed(node)
      : anywhereIn(where.virtualHost);
  };
}

/**
 * Gives the test "does a section of the same server set `Options` without
 * a sign?". Such a section starts from nothing, so an option added at
 * server level does not reach the files it covers. The answer is the same
 * for every line of one server, so it is worked out once.
 */
function sectionReplacesOptions(
  model: ConfigModel,
): (node: Directive) => boolean {
  const known = new Map<Section | null, boolean>();
  return (node) => {
    const host = model.context(node).virtualHost;
    let answer = known.get(host);
    if (answer === undefined) {
      answer = model.directives("Options").some((line) => {
        if (!isAbsolute(line)) return false;
        const other = model.context(line);
        return (
          other.directories.length > 0 &&
          !inOtherVirtualHost(other.virtualHost, host)
        );
      });
      known.set(host, answer);
    }
    return answer;
  };
}

/**
 * True for a line that gives the filter to files of some extension, outside
 * of every section of the main server or in a file with no `Options` line
 * and no directory section. Distributions ship such lines, and they do
 * nothing until somebody adds pages with that extension. The `Options` line
 * then belongs in the section of the site, which is in another file.
 */
function isReadyMadeMapping(model: ConfigModel, directive: Directive): boolean {
  if (!nameIs(directive, "AddOutputFilter", "AddHandler")) return false;
  const where = model.context(directive);
  if (where.directories.length > 0) return false;
  return (
    where.virtualHost === null ||
    (model.directives("Options").length === 0 &&
      model.sectionsNamed("Directory").length === 0)
  );
}

const includesFilterWithoutOptions: Rule = {
  meta: {
    id: "includes-filter-without-options",
    severity: "warning",
    description:
      "The INCLUDES filter is switched on where Options allows neither Includes nor IncludesNOEXEC.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_include.html",
  },
  check(context) {
    const { model } = context;
    // Without mod_include the filter does not exist; that is another rule's finding.
    if (model.modules.isLoaded("include_module") === "no") return;
    const htaccessMayAllow = htaccessSwitch(model, SSI_BITS);
    const hostAllows = virtualHostSwitch(model, SSI_BITS);
    const replacedSomewhere = sectionReplacesOptions(model);
    let someLineAllows: boolean | undefined;
    for (const directive of model.directives(...SSI_DIRECTIVES)) {
      const trigger = ssiTrigger(model, directive);
      if (!trigger) continue;
      const options = model.optionsAt(directive);
      if (options.ssi !== "no") continue;
      someLineAllows ??= model
        .directives("Options")
        .some((line) => turnsOn(line, "Includes"));
      if (
        someLineAllows &&
        model.optionsModel.isEnabledElsewhere(directive, "Includes")
      ) {
        continue;
      }
      if (hostAllows(directive, options)) continue;
      if (macroMaySwitchOn(model, directive, SSI_BITS)) continue;
      const where = model.context(directive);

      const needs = `${trigger.subject} needs Options Includes or IncludesNOEXEC`;
      const result =
        "the server sends the pages with their SSI tags unparsed (AH01374)";
      // A "-Includes" on the way down holds whatever another file starts from.
      const mayBeSetElsewhere =
        !model.wholeConfig &&
        options.inherited &&
        !options.state.remove.has("Includes");
      if (mayBeSetElsewhere && isReadyMadeMapping(model, directive)) continue;
      const htaccessMay = !mayBeSetElsewhere && htaccessMayAllow(directive);
      // At server level the new line only helps sections that inherit it.
      const outOfReach =
        where.directories.length === 0 && replacedSomewhere(directive);
      let message: string;
      let severity: Severity | undefined;
      if (mayBeSetElsewhere) {
        severity = "information";
        message = `${needs}, and this file switches neither on. Unless another file does, ${result}.`;
      } else if (htaccessMay) {
        severity = "information";
        message = `${needs}, and neither is on here. Unless a .htaccess file switches one on, ${result}.`;
      } else if (outOfReach) {
        message = `${needs}, and neither is on here, so ${result}. A section that sets Options without + or - drops the options set here. Add "Options +IncludesNOEXEC" in each section that serves these files.`;
      } else {
        message = `${needs}, and neither is on here, so ${result}. Add "Options +IncludesNOEXEC".`;
      }

      const fixes: Fix[] = [];
      if (!outOfReach && !refusesOptions(model, directive)) {
        const edit = optionsLineEdit(
          context,
          where.scope,
          directive,
          "Options +IncludesNOEXEC",
        );
        if (edit) {
          fixes.push({
            title:
              'Add "Options +IncludesNOEXEC" to allow server-side includes here',
            // The writer may want "Includes", which also lets pages run commands.
            applicability: "manual",
            edits: [edit],
          });
        }
      }
      context.report({ at: trigger.range, message, severity, fixes });
    }
  },
};

// rewrite-without-followsymlinks

const REWRITE_DIRECTIVES = [
  "RewriteEngine",
  "RewriteCond",
  "RewriteRule",
  "RewriteBase",
  "RewriteOptions",
];

const SYMLINK_BITS: readonly OptionBit[] = [
  "FollowSymLinks",
  "SymLinksIfOwnerMatch",
];

const isSymlinkWord = (word: string): boolean =>
  optionBits(word)?.some((bit) => SYMLINK_BITS.includes(bit)) ?? false;

/**
 * The part of a section's own `Options` lines that takes the symlink options
 * away: the last `-FollowSymLinks` style word, or the last line that sets
 * the options without a sign. Null when the section's own lines do neither.
 */
function symlinkLoss(own: readonly Directive[]): Range | null {
  for (let i = own.length - 1; i >= 0; i--) {
    const directive = own[i]!;
    const minus = directive.args.findLast(
      (arg) => arg.value.startsWith("-") && isSymlinkWord(arg.value),
    );
    if (minus) return minus.range;
    if (isAbsolute(directive)) {
      return { start: directive.nameRange.start, end: directive.argsRange.end };
    }
  }
  return null;
}

/**
 * What the sections that are merged after the `<Directory>` sections do
 * for a place that lost the symlink options. mod_rewrite tests the
 * `Options` of the finished merge, so a later section can give one back:
 *
 * - "all": for every request of the place, as far as can be told. A
 *   `<Location>`, an `<If>`, a section that matches by regular expression
 *   or wildcard.
 * - a section: only for the file names that `<Files>` section covers. The
 *   other requests of the place are still refused.
 * - null: no section gives one back.
 */
type GivenBack = "all" | Section | null;

/** Patterns of `<FilesMatch>` that match every file name. */
const EVERY_NAME = new Set([
  "",
  ".",
  ".*",
  ".+",
  "^",
  "^.*",
  "^.+",
  ".*$",
  ".+$",
  "^.*$",
  "^.+$",
]);

/** True when a `<Files>` section leaves no file name out, or its pattern is not known. */
const coversEveryName = (info: DirectoryLikeSection): boolean =>
  info.path === null ||
  (info.regex ? EVERY_NAME.has(info.path) : info.path === "*");

/** How far an `Options` line reaches, going by the sections around it from index `from` on. */
function reachOf(
  sections: readonly DirectoryLikeSection[],
  from: number,
): "all" | Section {
  for (let i = from; i < sections.length; i++) {
    const info = sections[i]!;
    if (info.target === "file-name" && !coversEveryName(info)) {
      return info.section;
    }
  }
  return "all";
}

const wider = (a: GivenBack, b: GivenBack): GivenBack =>
  a === "all" || b === "all" ? "all" : (a ?? b);

/** True for a `<Directory>` whose path is known and has no wildcard: one directory and what is below it. */
const isOneDirectory = (info: DirectoryLikeSection | undefined): boolean =>
  info !== undefined &&
  info.plainDirectory &&
  info.path !== null &&
  !info.wildcard;

/**
 * Gives the test "which later section gives a symlink option back to this
 * place?". The `Options` lines that can do so are sorted once, so a place
 * is not compared with every line of the file.
 *
 * A line directly in a `<Directory>` for one directory never counts. It is
 * part of the merge already, or it is for a directory below, which is only
 * a part of the place, or for one beside it.
 */
function symlinkGivers(
  model: ConfigModel,
): (probe: Directive | Section) => GivenBack {
  /** Lines in a section nested in a `<Directory>`, by that `<Directory>`. */
  const nested = new Map<Section, Directive[]>();
  /** Lines in every other section. */
  const loose: Directive[] = [];
  /** True when where a loose line applies depends on the virtual host alone. */
  let byHostAlone = true;
  for (const line of model.directives("Options")) {
    if (!SYMLINK_BITS.some((bit) => turnsOn(line, bit))) continue;
    const sections = model.context(line).directories;
    const top = sections[0];
    if (!top) continue;
    if (!isOneDirectory(top)) {
      loose.push(line);
      if (top.plainDirectory) byHostAlone = false;
    } else if (sections.length > 1) {
      const lines = nested.get(top.section);
      if (lines) lines.push(line);
      else nested.set(top.section, [line]);
    }
  }

  // A <Files> or <If> in a <Directory> also applies to the directories
  // below it, so the answer of a layer holds its parents' answers.
  const byLayer = new WeakMap<DirectoryLayer, GivenBack>();
  const fromNested = (layer: DirectoryLayer | null): GivenBack => {
    if (nested.size === 0) return null;
    const todo: DirectoryLayer[] = [];
    let given: GivenBack = null;
    for (let step = layer; step; step = step.parent) {
      const known = byLayer.get(step);
      if (known !== undefined) {
        given = known;
        break;
      }
      todo.push(step);
    }
    for (let i = todo.length - 1; i >= 0; i--) {
      const step = todo[i]!;
      for (const { section } of step.sections) {
        for (const line of nested.get(section) ?? []) {
          given = wider(given, reachOf(model.context(line).directories, 1));
        }
      }
      byLayer.set(step, given);
    }
    return given;
  };

  const byHost = new Map<Section | null, GivenBack>();
  const fromLoose = (probe: Directive | Section): GivenBack => {
    if (loose.length === 0) return null;
    const host = placeOf(model, probe).virtualHost;
    if (byHostAlone && byHost.has(host)) return byHost.get(host)!;
    let given: GivenBack = null;
    for (const line of loose) {
      if (model.scopeRelation(line, probe) !== "unknown") continue;
      given = wider(given, reachOf(model.context(line).directories, 0));
      if (given === "all") break;
    }
    if (byHostAlone) byHost.set(host, given);
    return given;
  };

  return (probe) => {
    const loosely = fromLoose(probe);
    if (loosely === "all") return "all";
    return wider(fromNested(model.coverOf(probe)?.layer ?? null), loosely);
  };
}

interface RewriteAbove {
  /** The nearest section, going up from a layer, that holds a mod_rewrite line. */
  nearest: Section | null;
  /** True when one of the mod_rewrite lines on the way up is certainly read. */
  read: boolean;
}

/**
 * Gives the mod_rewrite lines of the `<Directory>` sections that apply to a
 * directory, as two facts per layer. A layer holds the facts of its
 * parents, so nested directories are not walked again and again.
 */
function rewriteAbove(
  model: ConfigModel,
): (layer: DirectoryLayer | null) => RewriteAbove {
  const none: RewriteAbove = { nearest: null, read: false };
  const known = new WeakMap<DirectoryLayer, RewriteAbove>();
  return (layer) => {
    const todo: DirectoryLayer[] = [];
    let above = none;
    for (let step = layer; step; step = step.parent) {
      const found = known.get(step);
      if (found) {
        above = found;
        break;
      }
      todo.push(step);
    }
    for (let i = todo.length - 1; i >= 0; i--) {
      const step = todo[i]!;
      let { nearest, read } = above;
      for (const { section } of step.sections) {
        const lines = model.directivesOf(section, ...REWRITE_DIRECTIVES);
        if (lines.length === 0) continue;
        nearest = section;
        read ||= lines.some((line) => model.context(line).live === "yes");
      }
      above = { nearest, read };
      known.set(step, above);
    }
    return above;
  };
}

/** The value of the nearest `RewriteEngine` line, when it can be read. */
function engineState(nearest: Directive | undefined): "on" | "off" | null {
  const arg = nearest?.args[0];
  if (!arg || unsettled(arg)) return null;
  const value = arg.value.toLowerCase();
  return value === "on" || value === "off" ? value : null;
}

/** The opening tag of a section the way the user wrote it. */
const tagOf = (section: Section): string =>
  `<${section.name} ${section.rawArgs.trim()}>`;

/** A directory as the message names it: its path, or "this directory" for a `.htaccess` file. */
const directoryName = (section: Section | null): string =>
  section?.args.at(-1) ? `"${section.args.at(-1)!.value}"` : "this directory";

const SYMLINK_RULE = "rewrite-without-followsymlinks";

interface SymlinkFindings {
  reports: Report[];
  /** Where the findings that are not mere hints stand. */
  sure: Set<Report["at"]>;
}

const symlinkReports = new WeakMap<ConfigModel, SymlinkFindings>();

/** What the rule reports for a file, worked out once: another rule asks too. */
function symlinkFindings(context: RuleContext): SymlinkFindings {
  const { model } = context;
  let found = symlinkReports.get(model);
  if (!found) {
    const reports = findSymlinkLoss(context);
    const sure = reports.filter((report) => report.severity !== "information");
    found = { reports, sure: new Set(sure.map((report) => report.at)) };
    symlinkReports.set(model, found);
  }
  return found;
}

/**
 * True when `rewrite-without-followsymlinks` reports at this line that
 * requests to its directory are answered 403. What the rewrite rules of the
 * directory would do is then beside the point.
 */
export function answeredWith403(
  context: RuleContext,
  line: Directive,
): boolean {
  if (context.options.rules?.[SYMLINK_RULE] === "off") return false;
  return symlinkFindings(context).sure.has(line);
}

function findSymlinkLoss(context: RuleContext): Report[] {
  const found: Report[] = [];
  const { model } = context;
  if (refusedForMissingModule(context, "rewrite_module")) return found;
  if (model.directives(...REWRITE_DIRECTIVES).length === 0) return found;
  const htaccess = model.fileKind === "htaccess";
  const htaccessMayAllow = htaccessSwitch(model, SYMLINK_BITS);
  const hostAllows = virtualHostSwitch(model, SYMLINK_BITS);
  const givenBack = symlinkGivers(model);
  const rewriteOnTheWay = rewriteAbove(model);
  // In a .htaccess file the top level is the directory. In a server file
  // only a plain <Directory> holds per-directory rewrite configuration
  // whose Options can be worked out.
  const places: (Section | null)[] = htaccess
    ? [null]
    : model.scope.plainDirectories
        .filter((info) => info.path !== null)
        .map((info) => info.section);

  for (const place of places) {
    const ownRewrite = model.directivesOf(place, ...REWRITE_DIRECTIVES);
    const ownOptions = model.directivesOf(place, "Options");
    const loss = symlinkLoss(ownOptions);
    // A section that neither rewrites nor changes the symlink options adds
    // nothing: the section it inherits from is the one to report.
    if (ownRewrite.length === 0 && loss === null) continue;
    // Any node of the place serves to ask about it; a section stands for its body.
    const probe = place ?? ownRewrite[0] ?? ownOptions[0]!;

    // The server only checks when a section on the way down to the
    // directory holds a mod_rewrite directive. Lines at server level do
    // not count.
    const onTheWay: RewriteAbove = htaccess
      ? {
          nearest: null,
          read: ownRewrite.some((line) => model.context(line).live === "yes"),
        }
      : rewriteOnTheWay(model.coverOf(probe)?.layer ?? null);
    if (ownRewrite.length === 0 && onTheWay.nearest === null) continue;
    // The nearest RewriteEngine decides, wherever it stands.
    const engine = model.nearestInScope(probe, "RewriteEngine");
    if (engineState(engine?.directive) !== "on") continue;
    const options = model.optionsAt(probe);
    if (options.symlinks !== "no") continue;
    const given = givenBack(probe);
    if (given === "all") continue;
    if (hostAllows(probe, options)) continue;
    if (macroMaySwitchOn(model, probe, SYMLINK_BITS)) continue;

    const htaccessMay = htaccessMayAllow(probe);
    const conditional =
      model.context(engine!.directive).live !== "yes" || !onTheWay.read;
    const whole = model.wholeConfig;
    // Two "-" words on the way down hold whatever another file starts from.
    const mayBeSetElsewhere =
      !whole &&
      options.inherited &&
      !SYMLINK_BITS.every((bit) => options.state.remove.has(bit));
    let severity: Severity = "error";
    if (htaccess || !whole || conditional || given !== null) {
      severity = atMost(severity, "warning");
    }
    if (htaccessMay || mayBeSetElsewhere) severity = "information";

    const name = directoryName(place);
    const inheritedFrom = ownRewrite.length === 0 ? onTheWay.nearest : null;
    const active = inheritedFrom
      ? `The rewrite rules of ${tagOf(inheritedFrom)} also apply to ${name}`
      : `mod_rewrite is on for ${name}`;
    const lacks = `${active}, where Options has neither FollowSymLinks nor SymLinksIfOwnerMatch`;
    const result = "the server answers every request there with 403 (AH00670)";
    let message: string;
    if (mayBeSetElsewhere) {
      message = `${lacks} as far as this file shows. Unless another file switches one on, ${result}.`;
    } else if (htaccessMay) {
      message = `${lacks}. Unless a .htaccess file switches one on, ${result}.`;
    } else if (given !== null) {
      message = `${lacks}, so the server answers with 403 (AH00670) every request that ${tagOf(given)} on line ${given.range.start.line + 1} does not cover. Add "Options +FollowSymLinks" to the directory itself.`;
    } else {
      message = `${lacks}, so ${result}. Add "Options +FollowSymLinks".`;
    }

    const fixes: Fix[] = [];
    const anchor = ownRewrite[0] ?? ownOptions.at(-1)!;
    if (!refusesOptions(model, anchor)) {
      const edit = optionsLineEdit(
        context,
        place,
        anchor,
        "Options +FollowSymLinks",
      );
      if (edit) {
        fixes.push({
          title: 'Add "Options +FollowSymLinks" to this section',
          // "SymLinksIfOwnerMatch" is the other choice, and the stricter one.
          applicability: "manual",
          edits: [edit],
        });
      }
    }
    found.push({ at: loss ?? ownRewrite[0]!, message, severity, fixes });
  }
  return found;
}

const rewriteWithoutFollowSymLinks: Rule = {
  meta: {
    id: SYMLINK_RULE,
    severity: "error",
    description:
      "Per-directory rewriting is on where Options has neither FollowSymLinks nor SymLinksIfOwnerMatch, so every request there is answered 403.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewriterule",
  },
  check(context) {
    for (const report of symlinkFindings(context).reports) {
      context.report(report);
    }
  },
};

// allowoverride-in-regex-section

const allowOverrideInRegexSection: Rule = {
  meta: {
    id: "allowoverride-in-regex-section",
    severity: "warning",
    description:
      "AllowOverride is inside <DirectoryMatch> or <Directory ~>, where it is ignored.",
    url: `${CORE_OPTIONS_URL}#allowoverride`,
  },
  check(context) {
    const { model } = context;
    const lines = model.directives("AllowOverride", "AllowOverrideList");
    for (const directive of lines) {
      const inner = model.context(directive).directories.at(-1);
      if (!inner || inner.target !== "filesystem") continue;
      if (!inner.regex) continue;
      const tag =
        inner.which === "DirectoryMatch"
          ? `<${inner.section.name}>`
          : `<${inner.section.name} ~>`;
      context.report({
        at: directive,
        message: `The server ignores ${directive.name} in ${tag}, because the section matches by regular expression. Move the line to a plain <Directory> section.`,
      });
    }
  },
};

// allowoverride-unset

/** The last `ServerRoot` of the file, when its value can be read. */
function serverRoot(model: ConfigModel): string | null {
  const directive = model.directives("ServerRoot").at(-1);
  const arg = directive?.args[0];
  if (!directive || !arg || arg.templated) return null;
  const expanded = model.defines.expand(arg.value, directive);
  return expanded.unresolved.length === 0 ? expanded.text : null;
}

/**
 * The directory a `DocumentRoot` line names, as an absolute path with `/`
 * at the start. Null when it cannot be worked out from the text.
 */
function documentRootPath(
  model: ConfigModel,
  directive: Directive,
): string | null {
  const arg = directive.args[0];
  // The server refuses the line with more than one word. That is the finding
  // of wrong-argument-count, and the first word is no path then.
  if (directive.args.length !== 1 || !arg || arg.templated) return null;
  const expanded = model.defines.expand(arg.value, directive);
  if (expanded.unresolved.length > 0 || expanded.text === "") return null;
  if (expanded.text.startsWith("/")) return expanded.text;
  // A drive letter path: <Directory "/"> covers it in a way paths cannot show.
  if (/^[a-z]:/i.test(expanded.text)) return null;
  const root = serverRoot(model);
  if (!root?.startsWith("/")) return null;
  return `${root.replace(/\/+$/, "")}/${expanded.text}`;
}

const allowOverrideUnset: Rule = {
  meta: {
    id: "allowoverride-unset",
    severity: "information",
    description:
      "No AllowOverride applies to a served directory, so .htaccess files are read and any directive in them causes a 500.",
    url: `${CORE_OPTIONS_URL}#allowoverride`,
  },
  check(context) {
    const { model } = context;
    // Another file may hold the <Directory "/"> block that settles this.
    if (!model.wholeConfig || model.fileKind === "htaccess") return;
    const overrides = ["AllowOverride", "AllowOverrideList"];
    for (const directive of model.directives("DocumentRoot")) {
      const path = documentRootPath(model, directive);
      if (path === null) continue;
      const virtualHost = model.context(directive).virtualHost;
      const set = model.optionsModel.allowOverrideForPath(path, virtualHost);
      if (set.directive || set.listDirective) continue;
      const maybe = model
        .directoriesCovering(path, virtualHost)
        .uncertain.some(
          (info) => model.directivesOf(info.section, ...overrides).length > 0,
        );
      if (maybe) continue;
      context.report({
        at: directive.args[0]!.range,
        message: `No AllowOverride applies to "${directive.args[0]!.value}", so the server reads .htaccess files there and answers 500 when one holds a directive. Add "AllowOverride None" in <Directory "/">, or allow what the files need.`,
      });
    }
  },
};

export const rules: Rule[] = [
  invalidOptions,
  includesFilterWithoutOptions,
  rewriteWithoutFollowSymLinks,
  allowOverrideInRegexSection,
  allowOverrideUnset,
];
