/**
 * Arguments: how many a directive takes, On and Off, words the server
 * reads and ignores, a "#" that is not a comment, and what a section tag
 * takes. The counts are the server's own, from its command tables.
 */
import {
  both,
  findConfigVariables,
  patternFault,
  splitRewriteArgs,
  type ConfigModel,
  type MacroSection,
  type Tri,
} from "../../analysis/index.ts";
import {
  walk,
  type Argument,
  type Directive,
  type Document,
  type Section,
} from "../../ast.ts";
import type { ArgsKind } from "../../catalog.ts";
import type { Fix, Severity, TextEdit } from "../../diagnostic.ts";
import type { Report, Rule } from "../types.ts";
import { wrongForm, type WrongForm } from "./forms.ts";
import { editDistance } from "./names.ts";
import {
  andRefuses,
  argsAreFixed,
  argsFrom,
  argsKindOf,
  emptyRangeAt,
  isFilledInLater,
  entriesFor,
  MANUAL,
  moveToOwnLine,
  nameIsFixed,
  orList,
  refuses,
  spanOf,
  SYNTAX_URL,
  textOf,
  unlessSkipped,
} from "./shared.ts";

const ARGS_URL = `${MANUAL}mod/directive-dict.html#Syntax`;

/** True when the argument at that place is there and not an empty `""`. */
const filled = (args: readonly Argument[], index: number): boolean =>
  (args[index]?.value ?? "") !== "";

/**
 * Whether the server accepts the number of arguments, the way its own
 * reader counts: an empty quoted string stands for "no argument" where one
 * is required. Null for the kinds that are not counted.
 */
export function countAccepted(
  kind: ArgsKind,
  args: readonly Argument[],
): boolean | null {
  const n = args.length;
  const first = filled(args, 0);
  switch (kind) {
    case "TAKE1":
      return n === 1 && first;
    case "TAKE2":
      return n === 2 && first && filled(args, 1);
    case "TAKE12":
      return (n === 1 || n === 2) && first;
    case "TAKE3":
      return n === 3 && first && filled(args, 1) && filled(args, 2);
    case "TAKE23":
      return (n === 2 || n === 3) && first && filled(args, 1);
    case "TAKE123":
      return n >= 1 && n <= 3 && first;
    case "TAKE13":
      return n >= 1 && n <= 3 && first && !(n === 2 && filled(args, 1));
    case "ITERATE":
      return n >= 1 && first;
    case "ITERATE2":
      return n >= 2 && first;
    default:
      return null;
  }
}

const TAKES: Partial<Record<ArgsKind, string>> = {
  TAKE1: "one argument",
  TAKE2: "two arguments",
  TAKE12: "one or two arguments",
  TAKE3: "three arguments",
  TAKE23: "two or three arguments",
  TAKE123: "one, two or three arguments",
  TAKE13: "one or three arguments",
  ITERATE: "at least one argument",
  ITERATE2: "at least two arguments",
};

const MOST: Partial<Record<ArgsKind, number>> = {
  TAKE1: 1,
  TAKE2: 2,
  TAKE12: 2,
  TAKE3: 3,
  TAKE23: 3,
  TAKE123: 3,
  TAKE13: 3,
};

interface Counted {
  directive: Directive;
  kind: ArgsKind;
  syntax: string;
}

/** The directives the rules below look at: known, read by the server, with final arguments. */
function* countedDirectives(
  document: Document,
  model: ConfigModel,
): Generator<Counted> {
  for (const node of walk(document.nodes)) {
    if (node.type !== "directive") continue;
    if (!nameIsFixed(node) || !argsAreFixed(node)) continue;
    const entries = entriesFor(model.catalog, node);
    const kind = argsKindOf(entries);
    if (kind === null) continue;
    if (!model.context(node).checked) continue;
    // A directive whose module is missing fails for that reason first.
    if (model.modules.isAvailable(node.name, false) === "no") continue;
    yield { directive: node, kind, syntax: entries[0]!.syntax };
  }
}

/** How many words a line has once the server has filled in its `${...}`. */
interface FilledCount {
  /** The number of words. */
  words: number;
  /** The index of the argument each word is in. */
  from: number[];
  /**
   * False when the number hangs on a value this file does not give. The
   * number is then the one an ordinary value leads to: some text with no
   * space in it.
   */
  certain: boolean;
  /** True when such a value may well bring more words than one. */
  open: boolean;
}

/**
 * Counts the words of a line with `${...}` in it. A value from a `Define`
 * above the line is filled in and split as the server does. Null when the
 * line cannot be read that way, or no word of it is known at all.
 *
 *     Define LOGS /var/log
 *     ErrorLog ${LOGS}/error.log combined   # two words
 *     CustomLog ${OUTSIDE}/access.log       # one word, not certain
 */
function filledCount(
  model: ConfigModel,
  directive: Directive,
  args: readonly Argument[],
): FilledCount | null {
  const count: FilledCount = { words: 0, from: [], certain: true, open: false };
  let unknown = 0;
  const add = (index: number): void => {
    count.words++;
    count.from.push(index);
  };
  for (const [index, arg] of args.entries()) {
    if (arg.templated || !arg.closed || arg.value === "") return null;
    if (arg.variables === undefined) {
      add(index);
      continue;
    }
    const references = findConfigVariables(arg.value);
    // A name with a space in it lies in more than one argument.
    if (references.length !== arg.variables.length) return null;
    let text = "";
    let last = 0;
    for (const { name, start, end } of references) {
      const { state, value } = model.defines.valueAt(name, directive);
      text += arg.value.slice(last, start);
      last = end;
      if (state === "yes" && value !== null) {
        if (/["'\\]|\$\{/.test(value)) return null;
        // The server leaves the reference as it is when the value is empty.
        text += value === "" ? name : value;
      } else {
        text += "\0";
      }
    }
    text += arg.value.slice(last);
    if (arg.quote !== null) {
      add(index);
      continue;
    }
    for (const word of text.split(/\s+/)) {
      if (word === "") continue;
      add(index);
      if (!word.includes("\0")) continue;
      count.certain = false;
      if (word === "\0") unknown++;
      if (!/\0\/|\/.*\0/.test(word)) count.open = true;
    }
  }
  return unknown === count.words ? null : count;
}

const LEAST: Partial<Record<ArgsKind, number>> = {
  TAKE1: 1,
  TAKE2: 2,
  TAKE12: 1,
  TAKE3: 3,
  TAKE23: 2,
  TAKE123: 1,
  TAKE13: 1,
  ITERATE: 1,
  ITERATE2: 2,
};

/** A number of words the server refuses, on a line with `${...}` in it. */
interface FilledFault extends FilledCount {
  takes: string;
  /** The index of the argument that holds the first word too many; null when words are missing. */
  tooMany: number | null;
}

function filledFault(
  model: ConfigModel,
  directive: Directive,
  kind: ArgsKind,
  args: readonly Argument[],
): FilledFault | null {
  const own = OWN_COUNT[directive.name.toLowerCase()];
  const least = own ? own.least : LEAST[kind];
  const most = own ? own.most : MOST[kind];
  if (least === undefined) return null;
  const count = filledCount(model, directive, args);
  if (count === null) return null;
  const takes = own ? own.takes : TAKES[kind]!;
  if (most !== undefined && count.words > most) {
    return { ...count, takes, tooMany: count.from[most]! };
  }
  if (count.open) return null;
  const between = !own && kind === "TAKE13" && count.words === 2;
  return count.words < least || between
    ? { ...count, takes, tooMany: null }
    : null;
}

/** The lines with a `${...}` in them, which `countedDirectives` leaves out. */
function* directivesWithVariables(
  document: Document,
  model: ConfigModel,
): Generator<Counted> {
  for (const node of walk(document.nodes)) {
    if (node.type !== "directive" || !nameIsFixed(node)) continue;
    if (!node.args.some((arg) => arg.variables !== undefined)) continue;
    const entries = entriesFor(model.catalog, node);
    const kind = argsKindOf(entries);
    if (kind === null || !model.context(node).checked) continue;
    if (model.modules.isAvailable(node.name, false) === "no") continue;
    if (signedLoadModule(node)) continue;
    yield { directive: node, kind, syntax: entries[0]!.syntax };
  }
}

/** True when the words from the "#" on are what makes the count wrong; hash-not-a-comment reports that. */
function hashExplains(directive: Directive, kind: ArgsKind): boolean {
  const hash = directive.hashArgIndex;
  if (hash === undefined) return false;
  return countAccepted(kind, directive.args.slice(0, hash)) === true;
}

/**
 * The httpd that ships with macOS takes a third argument on `LoadModule`,
 * the name of the certificate the module is signed with. Other builds
 * refuse it, but a file written for macOS is not wrong.
 */
const signedLoadModule = (directive: Directive): boolean =>
  directive.name.toLowerCase() === "loadmodule" && directive.args.length === 3;

// wrong-argument-count

/** What is wrong with the words of a line that its module splits and counts itself. */
interface LineProblem {
  /** The index of the first word that is too many; null when words are missing. */
  from: number | null;
  /** The mistake, and what to do about it. The outcome goes in between. */
  what: string;
  remedy: string;
  /** Set when the words from here up to `from` and on are most likely one value without its quotes. */
  valueFrom?: number;
  /** Set when "always" or "onsuccess" stands after the action: the index of that word. */
  tableAt?: number;
}

/** How many words `Header` reads between the header name and the condition at the end, by action. */
const HEADER_WORDS: Readonly<Record<string, number>> = {
  set: 1,
  setifempty: 1,
  add: 1,
  append: 1,
  merge: 1,
  note: 1,
  edit: 2,
  "edit*": 2,
  unset: 0,
  echo: 0,
};

/** The words that say which responses `Header` works on. They stand before the action. */
const HEADER_TABLE = /^(?:always|onsuccess)$/i;

const isHeaderCondition = (word: string): boolean =>
  /^(?:early$|env=|expr=)/i.test(word);

/** mod_headers: action, name, value, and one condition at most. Checked against httpd 2.4.67. */
function headerProblem(
  name: string,
  args: readonly Argument[],
): LineProblem | null {
  const table =
    name.toLowerCase() === "header" && HEADER_TABLE.test(args[0]?.value ?? "");
  const start = table ? 1 : 0;
  const action = args[start]?.value.toLowerCase() ?? "";
  const words = Object.hasOwn(HEADER_WORDS, action)
    ? HEADER_WORDS[action]!
    : null;
  if (words === null) return null;
  const shownAs = `${name} ${action}`;
  const valueAt = start + 2;
  if (args.length < valueAt + words) {
    // "Header unset" with no name at all is accepted, and does nothing.
    if (words === 0) return null;
    const needs =
      words === 2
        ? "a header name, a pattern and a replacement"
        : action === "note"
          ? "a header name and the name of a note"
          : "a header name and a value";
    return {
      from: null,
      what: `${shownAs} needs ${needs}.`,
      remedy: "Add what is missing.",
    };
  }
  const conditionAt = valueAt + words;
  const condition = args[conditionAt];
  if (!condition) return null;
  const known = isHeaderCondition(condition.value);
  if (known && args.length === conditionAt + 1) return null;
  // "Header set always X-A b": with quotes around "X-A b" the server would
  // start, and set a header that is called "always".
  const misplaced = args[start + 1]!.value;
  if (HEADER_TABLE.test(misplaced)) {
    const line = `${name} ${misplaced} ${args[start]!.value} ${args[start + 2]!.value}`;
    return {
      from: start + 1,
      what: `The server reads "${misplaced}" as the name of the header here, and then finds a word too many.`,
      remedy:
        name.toLowerCase() === "requestheader"
          ? `Remove "${misplaced}", which only Header takes.`
          : table
            ? `Remove it, since "${args[0]!.value}" stands before the action already.`
            : `Write it before the action, as in "${line}".`,
      ...(table || name.toLowerCase() === "requestheader"
        ? {}
        : { tableAt: start + 1 }),
    };
  }
  const after =
    words === 0
      ? "the header name"
      : words === 2
        ? "the replacement"
        : "the value";
  return {
    from: known ? conditionAt + 1 : conditionAt,
    what: `After ${after}, ${shownAs} takes one condition at most: early, env=... or expr=....`,
    remedy:
      words === 0
        ? "Remove the other words."
        : "Put a value with spaces in double quotes.",
    ...(words === 1 && !known ? { valueFrom: valueAt } : {}),
  };
}

/** The words that must be there, for the directives that read their line themselves. */
const NEEDS: Readonly<Record<string, readonly [number, string]>> = {
  setenvif: [3, "an attribute, a pattern and at least one variable"],
  setenvifnocase: [3, "an attribute, a pattern and at least one variable"],
  setenvifexpr: [2, "an expression and at least one variable"],
  browsermatch: [2, "a pattern and at least one variable"],
  browsermatchnocase: [2, "a pattern and at least one variable"],
  userdir: [1, "the name of a folder, enabled or disabled"],
};

/** The problem with the words of a line, for the directives that read their line themselves. */
function lineProblem(
  name: string,
  args: readonly Argument[],
): LineProblem | null {
  const lower = name.toLowerCase();
  if (lower === "header" || lower === "requestheader") {
    return headerProblem(name, args);
  }
  const needs = Object.hasOwn(NEEDS, lower) ? NEEDS[lower] : undefined;
  if (!needs) return null;
  const [count, what] = needs;
  // The server takes an empty "" for a word that is missing.
  if (args.slice(0, count).filter((arg) => arg.value !== "").length === count) {
    return null;
  }
  return {
    from: null,
    what: `${name} needs ${what}.`,
    remedy: "Add what is missing.",
  };
}

/**
 * What a `RewriteRule` or `RewriteCond` line with one word or none lacks.
 * mod_rewrite splits the line itself, and stops only when the line ends
 * inside the first word: after a closing quote it takes the second word as
 * empty and goes on.
 */
function rewriteProblem(directive: Directive): LineProblem | null {
  const lower = directive.name.toLowerCase();
  if (lower !== "rewriterule" && lower !== "rewritecond") return null;
  const words = splitRewriteArgs(directive.rawArgs);
  if (words.length > 1) return null;
  const [only] = words;
  if (only && only.quote !== null && only.end < directive.rawArgs.length) {
    return null;
  }
  return {
    from: null,
    what:
      lower === "rewriterule"
        ? `${directive.name} needs a pattern and a target.`
        : `${directive.name} needs a text to test and a pattern.`,
    remedy:
      lower === "rewriterule"
        ? 'Add what is missing. The target "-" leaves the URL as it is.'
        : "Add what is missing.",
  };
}

/** A fix that puts the word after an action before it: `set always` becomes `always set`. */
function swapWithNext(
  document: Document,
  args: readonly Argument[],
  index: number,
): Fix[] {
  const first = args[index]!.range;
  const second = args[index + 1]!.range;
  if (first.start.line !== second.end.line) return [];
  const word = textOf(document, second);
  return [
    {
      title: `Move ${word} before the action`,
      applicability: "manual",
      edits: [
        { range: first, newText: word },
        { range: second, newText: textOf(document, first) },
      ],
    },
  ];
}

/** A fix that puts the words of an unquoted header value into one pair of quotes. */
function quoteValue(
  document: Document,
  directive: Directive,
  from: number,
): Fix[] {
  const { args } = directive;
  const lastIsCondition = isHeaderCondition(args.at(-1)!.value);
  const last = args[args.length - (lastIsCondition ? 2 : 1)]!;
  const first = args[from]!;
  if (first.quote !== null) return [];
  if (first.range.start.line !== last.range.end.line) return [];
  if (/["\\]/.test(textOf(document, spanOf(first.range, last.range))))
    return [];
  return [
    {
      title: "Put the value in quotes",
      // The last word may be a condition in the wrong form, or belong elsewhere.
      applicability: "manual",
      edits: [
        {
          range: { start: first.range.start, end: first.range.start },
          newText: '"',
        },
        { range: { start: last.range.end, end: last.range.end }, newText: '"' },
      ],
    },
  ];
}

/**
 * The macro of a `Use` line that takes another number of arguments than
 * the line gives. Null when the count is right for one of the definitions
 * the server may have read, or this file has none.
 */
function macroWithOtherCount(
  model: ConfigModel,
  directive: Directive,
  given: number,
): MacroSection | null {
  const use = model.macros.use(directive);
  if (!use?.macro || use.name === null) return null;
  const lower = use.name.toLowerCase();
  const fits = model.macros.definitions.some(
    ({ macroName, parameters, section }) =>
      macroName?.toLowerCase() === lower &&
      (parameters.length === given || !argsAreFixed(section)),
  );
  return fits ? null : use.macro;
}

const countOf = (count: number): string =>
  count === 0 ? "none" : count === 1 ? "one" : String(count);

interface OwnCount {
  least: number;
  most?: number;
  takes: string;
}

/**
 * Directives that count their arguments in their own code, which the
 * command table does not show: in lower case. Checked against httpd 2.4.67.
 */
const OWN_COUNT: Readonly<Record<string, OwnCount>> = {
  listen: { least: 1, most: 2, takes: "one or two arguments" },
  addoutputfilterbytype: { least: 2, takes: "at least two arguments" },
};

const withinOwn = (own: OwnCount, count: number): boolean =>
  count >= own.least && (own.most === undefined || count <= own.most);

/** The syntax line of the manual, when it is short enough for a message. */
const usageOf = (syntax: string): string =>
  syntax.length <= 90 && !syntax.includes("\n") ? ` Syntax: ${syntax}` : "";

/** True when the line with `${...}` in it is right up to its "#"; hash-not-a-comment reports that. */
function hashExplainsFilled(
  model: ConfigModel,
  directive: Directive,
  kind: ArgsKind,
): boolean {
  const hash = directive.hashArgIndex;
  return (
    hash !== undefined &&
    hash > 0 &&
    filledFault(model, directive, kind, directive.args.slice(0, hash)) === null
  );
}

/** The word an `Order` line means when a space splits it, as in `Order allow, deny`; null otherwise. */
function splitOrder(directive: Directive): string | null {
  if (directive.name.toLowerCase() !== "order") return null;
  if (directive.args.length < 2) return null;
  const word = directive.args
    .map((arg) => arg.value)
    .join("")
    .toLowerCase();
  return word === "allow,deny" || word === "deny,allow" ? word : null;
}

const wrongArgumentCount: Rule = {
  meta: {
    id: "wrong-argument-count",
    severity: "error",
    description: "A directive has more or fewer arguments than it takes.",
    url: ARGS_URL,
  },
  check({ document, model, report }) {
    for (const { directive, kind, syntax } of countedDirectives(
      document,
      model,
    )) {
      const { args } = directive;
      const own = OWN_COUNT[directive.name.toLowerCase()];
      const where = model.context(directive);
      const outcome = refuses(where.fileKind, where.live);
      const usage = usageOf(syntax);
      // With a "#" the words from it on may be the mistake; hash-not-a-comment reports that.
      const comment = directive.hashArgIndex;
      const problem =
        rewriteProblem(directive) ?? lineProblem(directive.name, args);
      if (problem) {
        const explained =
          comment !== undefined &&
          lineProblem(directive.name, args.slice(0, comment)) === null;
        if (explained) continue;
        report({
          at:
            problem.from === null
              ? directive
              : problem.tableAt === undefined
                ? argsFrom(args, problem.from)
                : args[problem.tableAt]!.range,
          severity: unlessSkipped("error", where.live),
          message: `${problem.what} ${outcome} ${problem.remedy}`,
          fixes:
            comment !== undefined
              ? []
              : problem.tableAt !== undefined
                ? swapWithNext(document, args, problem.tableAt - 1)
                : problem.valueFrom !== undefined
                  ? quoteValue(document, directive, problem.valueFrom)
                  : [],
        });
        continue;
      }
      const macro = macroWithOtherCount(model, directive, args.length - 1);
      if (macro) {
        if (
          comment !== undefined &&
          !macroWithOtherCount(model, directive, comment - 1)
        ) {
          continue;
        }
        const wanted = macro.parameters;
        const live = both(where.live, model.context(macro.section).live);
        report({
          at: directive,
          severity: unlessSkipped("error", live),
          message: `The macro ${args[0]!.value}, defined on line ${macro.section.range.start.line + 1}, takes ${wanted.length === 0 ? "no arguments" : wanted.length === 1 ? "one argument" : `${wanted.length} arguments`}, and this line gives ${countOf(args.length - 1)}. ${refuses(where.fileKind, live)} ${wanted.length === 0 ? "Remove what follows the name." : "Give one value for each."}`,
        });
        continue;
      }
      if (own) {
        if (withinOwn(own, args.length)) continue;
        // With a "#" the words from it on are the mistake; hash-not-a-comment reports that.
        const hash = directive.hashArgIndex;
        if (hash !== undefined && withinOwn(own, hash)) continue;
        const tooMany = own.most !== undefined && args.length > own.most;
        report({
          at: tooMany ? argsFrom(args, own.most!) : directive,
          severity: unlessSkipped("error", where.live),
          message: `${directive.name} takes ${own.takes}, and this line has ${args.length === 0 ? "none" : args.length}. ${outcome}${usage}`,
        });
        continue;
      }
      if (countAccepted(kind, args) !== false) continue;
      if (hashExplains(directive, kind)) continue;
      if (signedLoadModule(directive)) continue;
      const severity = unlessSkipped("error", where.live);
      const takes = TAKES[kind]!;
      const most = MOST[kind];
      const order = splitOrder(directive);
      if (order !== null) {
        const all = argsFrom(args, 0);
        report({
          at: all,
          severity,
          message: `Order takes one word, and the space makes ${args.length} of it. ${outcome} Write "${order}" without a space.`,
          fixes:
            all.start.line === all.end.line
              ? [
                  {
                    title: `Replace with ${order}`,
                    applicability: "manual",
                    edits: [{ range: all, newText: order }],
                  },
                ]
              : [],
        });
        continue;
      }
      if (most !== undefined && args.length > most) {
        report({
          at: argsFrom(args, most),
          severity,
          message: `${directive.name} takes ${takes}, and this line has ${args.length}. ${outcome}${usage}`,
        });
        continue;
      }
      const empty = args.find((arg) => arg.value === "" && arg.quote !== null);
      if (empty) {
        report({
          at: empty.range,
          severity,
          message: `The server takes an empty "" as no argument, and ${directive.name} needs ${takes}. ${outcome}${usage}`,
        });
        continue;
      }
      if (kind === "TAKE13" && args.length === 2) {
        report({
          at: args[1]!.range,
          severity,
          message: `${directive.name} takes ${takes}, not two. ${outcome}${usage}`,
        });
        continue;
      }
      report({
        at: directive,
        severity,
        message: `${directive.name} takes ${takes}, and this line has ${args.length === 0 ? "none" : args.length}. ${outcome}${usage}`,
      });
    }
    for (const line of directivesWithVariables(document, model)) {
      const { directive, kind } = line;
      const fault = filledFault(model, directive, kind, directive.args);
      if (!fault || hashExplainsFilled(model, directive, kind)) continue;
      const where = model.context(directive);
      report({
        at:
          fault.tooMany === null
            ? directive
            : argsFrom(directive.args, fault.tooMany),
        severity: fault.certain
          ? unlessSkipped("error", where.live)
          : "warning",
        message: `${directive.name} takes ${fault.takes}, and this line has ${fault.words}. ${refuses(where.fileKind, where.live)}${usageOf(line.syntax)}`,
      });
    }
  },
};

// invalid-keyword

const isOnOff = (value: string): boolean => /^(?:on|off)$/i.test(value);

/** What people write for On and Off in other tools. */
const MEANT: Readonly<Record<string, "On" | "Off">> = {
  yes: "On",
  true: "On",
  enable: "On",
  enabled: "On",
  "1": "On",
  no: "Off",
  false: "Off",
  disable: "Off",
  disabled: "Off",
  "0": "Off",
};

/** The same for the levels of `LogLevel`, as syslog and other tools name them. */
const MEANT_LEVEL: Readonly<Record<string, string>> = {
  emergency: "emerg",
  critical: "crit",
  err: "error",
  warning: "warn",
  information: "info",
};

/** The words a directive takes, and which of its arguments must be one of them. */
interface WordList {
  /** The words, for the message and for a fix. */
  words: readonly string[];
  /** Words the server takes too but that should not be offered. In lower case. */
  also?: readonly string[];
  /** How the list reads in the message, when that is not just the words. */
  shown?: string;
  /** Only the first argument is checked, not each of them. */
  firstOnly?: boolean;
  /** The part of the argument to compare: where it starts and ends. Default: all of it. */
  part?: (value: string) => readonly [number, number];
  /** A test for words that no list can hold, such as numbers. */
  accepts?: (word: string) => boolean;
  /** The list for the arguments after the first, when it is another one. */
  rest?: WordList;
  /** A list for the words after a prefix, with commas between them. */
  values?: { prefix: RegExp; list: WordList };
}

/** For words that may have one sign before them. */
const afterSign = (value: string): readonly [number, number] => [
  /^[+-]/.test(value) ? 1 : 0,
  value.length,
];

const ON_OFF: WordList = { words: ["On", "Off"] };
/**
 * Directives that take words from a fixed list and compare them in their
 * own code, which the command table does not show: by name in lower case.
 * Every list was tried word by word with httpd 2.4.67; the server ignores
 * case in all of them. `Satisfy`, `Redirect`, `ErrorDocument` and the
 * lines about access and TLS versions belong to invalid-value.
 */
const WORD_LISTS: Readonly<Record<string, WordList>> = {
  enablemmap: ON_OFF,
  enablesendfile: ON_OFF,
  h2copyfiles: ON_OFF,
  h2direct: ON_OFF,
  h2earlyhints: ON_OFF,
  h2moderntlsonly: ON_OFF,
  h2outputbuffering: ON_OFF,
  h2proxyrequests: ON_OFF,
  h2push: ON_OFF,
  h2upgrade: ON_OFF,
  protocolshonororder: ON_OFF,
  usecanonicalphysicalport: ON_OFF,
  proxyerroroverride: { ...ON_OFF, firstOnly: true },
  // "SSLEngine optional" is only logged as no longer supported.
  sslengine: { ...ON_OFF, also: ["optional"] },
  acceptpathinfo: { words: ["On", "Off", "Default"] },
  allowencodedslashes: { words: ["On", "Off", "NoDecode"] },
  hostnamelookups: { words: ["On", "Off", "Double"] },
  proxystatus: { words: ["On", "Off", "Full"] },
  proxyvia: { words: ["On", "Off", "Full", "Block"] },
  serversignature: { words: ["On", "Off", "EMail"] },
  traceenable: { words: ["On", "Off", "extended"] },
  usecanonicalname: { words: ["On", "Off", "DNS"] },
  xbithack: { words: ["On", "Off", "Full"] },
  authmerging: { words: ["Off", "And", "Or"] },
  proxybadheader: { words: ["IsError", "Ignore", "StartBody"] },
  servertokens: {
    words: ["Major", "Minor", "Min", "Prod", "OS", "Full"],
    also: ["minimal", "productonly"],
  },
  forcelanguagepriority: { words: ["None", "Prefer", "Fallback"] },
  httpprotocoloptions: {
    words: [
      "Strict",
      "Unsafe",
      "RegisteredMethods",
      "LenientMethods",
      "Allow0.9",
      "Require1.0",
    ],
  },
  fileetag: {
    words: ["All", "None", "INode", "MTime", "Size", "Digest"],
    part: afterSign,
  },
  directoryindexredirect: {
    words: ["On", "Off", "permanent", "temp", "seeother"],
    shown: "On, Off, permanent, temp, seeother or a number from 300 to 399",
    accepts: (word) => /^3\d\d$/.test(word),
  },
  indexorderdefault: {
    words: ["Ascending", "Descending"],
    shown: "Ascending or Descending as its first word",
    rest: {
      words: ["Name", "Date", "Size", "Description"],
      shown: "Name, Date, Size or Description as its second word",
    },
  },
  indexoptions: {
    words: [
      "None",
      "AddAltClass",
      "FancyIndexing",
      "FoldersFirst",
      "HTMLTable",
      "IconHeight",
      "IconsAreLinks",
      "IconWidth",
      "IgnoreCase",
      "IgnoreClient",
      "ScanHTMLTitles",
      "ShowForbidden",
      "SuppressColumnSorting",
      "SuppressDescription",
      "SuppressHTMLPreamble",
      "SuppressIcon",
      "SuppressLastModified",
      "SuppressRules",
      "SuppressSize",
      "TrackModified",
      "UseOldDateFormat",
      "VersionSort",
      "XHTML",
    ],
    // Without a value these two are refused in some places. That is not judged here.
    also: ["namewidth", "descriptionwidth"],
    shown: "options such as FancyIndexing, HTMLTable or NameWidth=*",
    part: afterSign,
    accepts: (word) =>
      /^(?:iconheight|iconwidth|namewidth|descriptionwidth|charset|type)=/i.test(
        word,
      ),
  },
  ssloptions: {
    words: [
      "StdEnvVars",
      "ExportCertData",
      "FakeBasicAuth",
      "StrictRequire",
      "OptRenegotiate",
      "LegacyDNStringFormat",
    ],
    part: afterSign,
  },
  rewriteoptions: {
    words: [
      "Inherit",
      "InheritBefore",
      "InheritDown",
      "InheritDownBefore",
      "IgnoreInherit",
      "AllowNoSlash",
      "AllowAnyURI",
      "MergeBase",
      "IgnoreContextInfo",
      "LegacyPrefixDocRoot",
      "UnsafePrefixStat",
    ],
    shown: "options such as Inherit, InheritDown or AllowNoSlash",
    // MaxRedirects is only logged as removed. Quotes may hold several options.
    accepts: (word) => /^maxredirects=/i.test(word) || /\s/.test(word),
  },
  loglevel: {
    words: [
      "emerg",
      "alert",
      "crit",
      "error",
      "warn",
      "notice",
      "info",
      "debug",
    ],
    shown:
      "emerg, alert, crit, error, warn, notice, info, debug or trace1 to trace8",
    part: (value) => [value.indexOf(":") + 1, value.length],
    accepts: (word) => /^trace[1-8]$/i.test(word),
  },
  allowoverride: {
    words: [
      "All",
      "None",
      "AuthConfig",
      "FileInfo",
      "Indexes",
      "Limit",
      "Options",
    ],
    also: ["nonfatal"],
    shown:
      "All, None, AuthConfig, FileInfo, Indexes, Limit, Options or Nonfatal=...",
    // The words after "=" are another list.
    part: (value) => [
      0,
      value.includes("=") ? value.indexOf("=") : value.length,
    ],
    values: {
      prefix: /^options=/i,
      list: {
        words: [
          "All",
          "None",
          "ExecCGI",
          "FollowSymLinks",
          "Includes",
          "IncludesNOEXEC",
          "Indexes",
          "MultiViews",
          "SymLinksIfOwnerMatch",
        ],
        also: ["runscripts"],
        shown:
          'names of options with commas between them after "Options=", such as Indexes,FollowSymLinks',
      },
    },
  },
};

const knownWords = (list: WordList): Set<string> =>
  new Set([
    ...list.words.map((word) => word.toLowerCase()),
    ...(list.also ?? []),
  ]);

/** The first word of a list with commas, as in `Options=Indexes,ExecCGI`, that is not known. */
function wrongValue(
  index: number,
  value: string,
  { prefix, list }: NonNullable<WordList["values"]>,
): WrongWord | null {
  let start = prefix.exec(value)?.[0].length;
  if (start === undefined) return null;
  const known = knownWords(list);
  for (const word of value.slice(start).split(",")) {
    const end: number = start + word.length;
    // The server passes over an empty word.
    if (word !== "" && !known.has(word.toLowerCase())) {
      return { list, index, word, start, end };
    }
    start = end + 1;
  }
  return null;
}

interface WrongWord {
  list: WordList;
  /** The index of the argument. */
  index: number;
  /** The word that is not in the list, and where it is in the argument. */
  word: string;
  start: number;
  end: number;
}

/** The first argument that is not one of the words its directive takes. */
function wrongWord(name: string, args: readonly Argument[]): WrongWord | null {
  const lower = name.toLowerCase();
  if (!Object.hasOwn(WORD_LISTS, lower)) return null;
  const main = WORD_LISTS[lower]!;
  const known = knownWords(main);
  const checked = main.firstOnly ? args.slice(0, 1) : args;
  for (const [index, { value }] of checked.entries()) {
    const list = (index > 0 && main.rest) || main;
    const words = list === main ? known : knownWords(list);
    // The count says what an empty argument is.
    if (value === "") return null;
    const [start, end] = list.part?.(value) ?? [0, value.length];
    const word = value.slice(start, end);
    if (!words.has(word.toLowerCase()) && !list.accepts?.(word)) {
      return { list, index, word, start, end };
    }
    const wrong = list.values && wrongValue(index, value, list.values);
    if (wrong) return wrong;
  }
  return null;
}

/** The word that was meant, when there is one reading only. */
function meantWord(list: WordList, word: string): string | null {
  const lower = word.toLowerCase();
  if (list.words.includes("On") && Object.hasOwn(MEANT, lower)) {
    return MEANT[lower]!;
  }
  if (list.words.includes("emerg") && Object.hasOwn(MEANT_LEVEL, lower)) {
    return MEANT_LEVEL[lower]!;
  }
  if (lower.length < 3) return null;
  const near = list.words.filter(
    (known) => editDistance(lower, known.toLowerCase(), 1) <= 1,
  );
  return near.length === 1 ? near[0]! : null;
}

/** True when an argument is not one of the words its directive takes, or not in the form it takes. */
const hasWrongValue = (name: string, args: readonly Argument[]): boolean =>
  wrongWord(name, args) !== null || wrongForm(name, args) !== null;

/** True when the words before a "#" are fine, so the comment is what breaks the line. */
const explainsWord = (directive: Directive, hash: number): boolean =>
  hash > 0 && !hasWrongValue(directive.name, directive.args.slice(0, hash));

/** The finding for a value that is not in the form its directive takes. */
function formReport(
  model: ConfigModel,
  directive: Directive,
  form: WrongForm,
): Report {
  const arg = directive.args[form.index]!;
  const { live, fileKind } = model.context(directive);
  const whole = form.end - form.start === arg.value.length;
  const edit = whole
    ? arg.range
    : model.exactRangeIn(arg, form.start, form.end);
  return {
    at: edit ?? arg.range,
    severity: unlessSkipped(form.severity ?? "error", live),
    message: `${form.what} ${refuses(fileKind, live)} ${form.advice}`,
    fixes:
      form.replacement !== undefined && edit
        ? [
            {
              title: `Replace with ${form.replacement}`,
              applicability: form.manual ? "manual" : "safe",
              edits: [{ range: edit, newText: form.replacement }],
            },
          ]
        : [],
  };
}

const invalidKeyword: Rule = {
  meta: {
    id: "invalid-keyword",
    severity: "error",
    description:
      "A directive that takes On or Off, a word from another fixed list or a value in a fixed form is given something else.",
    url: ARGS_URL,
  },
  check({ document, model, report }) {
    for (const { directive, kind } of countedDirectives(document, model)) {
      if (directive.args.some((arg) => isFilledInLater(arg.value))) continue;
      if (kind !== "FLAG") {
        if (countAccepted(kind, directive.args) === false) continue;
        // From a "#" on, hash-not-a-comment reports the words.
        const hash = directive.hashArgIndex;
        if (hash !== undefined && explainsWord(directive, hash)) continue;
        const form = wrongForm(directive.name, directive.args);
        if (form) {
          report(formReport(model, directive, form));
          continue;
        }
        const wrong = wrongWord(directive.name, directive.args);
        if (!wrong) continue;
        const arg = directive.args[wrong.index]!;
        const meant = meantWord(wrong.list, wrong.word);
        const exact = model.exactRangeIn(arg, wrong.start, wrong.end);
        const here = model.context(directive);
        const whole = wrong.end - wrong.start === arg.value.length;
        const edit = whole ? arg.range : exact;
        report({
          at: edit ?? arg.range,
          severity: unlessSkipped("error", here.live),
          message: `${directive.name} takes ${wrong.list.shown ?? orList(wrong.list.words)}, not "${wrong.word}". ${refuses(here.fileKind, here.live)}`,
          fixes:
            meant && edit
              ? [
                  {
                    title: `Replace with ${meant}`,
                    applicability: "safe",
                    edits: [{ range: edit, newText: meant }],
                  },
                ]
              : [],
        });
        continue;
      }
      const first = directive.args[0];
      if (first && isOnOff(first.value)) continue;
      const where = model.context(directive);
      const severity = unlessSkipped("error", where.live);
      const outcome = refuses(where.fileKind, where.live);
      if (!first) {
        report({
          at: directive,
          severity,
          message: `${directive.name} needs On or Off after it. ${outcome}`,
        });
        continue;
      }
      const meant = meantWord(ON_OFF, first.value);
      report({
        at: first.range,
        severity,
        message: `${directive.name} takes On or Off, not "${first.value}". ${outcome}`,
        fixes: meant
          ? [
              {
                title: `Replace with ${meant}`,
                applicability: "safe",
                edits: [{ range: first.range, newText: meant }],
              },
            ]
          : [],
      });
    }
  },
};

// ignored-arguments

/** A fix that deletes the arguments from index `from` on, when they are on the directive's first line. */
function removeFrom(directive: Directive, from: number): Fix[] {
  const { args } = directive;
  const last = args[args.length - 1]!;
  const before = from === 0 ? directive.nameRange : args[from - 1]!.range;
  if (last.range.end.line !== directive.nameRange.start.line) return [];
  return [
    {
      title: "Remove the ignored words",
      // The words may be a comment worth keeping, or a line of their own.
      applicability: "manual",
      edits: [
        { range: { start: before.end, end: last.range.end }, newText: "" },
      ],
    },
  ];
}

/**
 * `RewriteRule` and `RewriteCond` read three words and drop the rest. The
 * index of the first dropped word, or null when there is none, when the
 * third word is not a flags list (the server then stops for that reason),
 * or when the module's own way of splitting the line gives other words.
 */
function afterRewriteFlags(
  model: ConfigModel,
  directive: Directive,
): number | null {
  const { args } = directive;
  const line =
    model.rewriteRule(directive)?.args ?? model.rewriteCond(directive)?.args;
  if (!line || args.length <= 3 || line.length !== 3) return null;
  if (!line.every((arg, index) => arg.value === args[index]!.value)) {
    return null;
  }
  return /^\[.*\]$/.test(args[2]!.value) ? 3 : null;
}

const ignoredArguments: Rule = {
  meta: {
    id: "ignored-arguments",
    severity: "warning",
    description: "Arguments that the server reads and then ignores.",
    url: ARGS_URL,
  },
  check({ document, model, report }) {
    for (const { directive, kind } of countedDirectives(document, model)) {
      const { args, name } = directive;
      const hash = directive.hashArgIndex;
      const lower = name.toLowerCase();
      if (lower === "rewriterule" || lower === "rewritecond") {
        const from = afterRewriteFlags(model, directive);
        // A "#" right after the flags is a comment by accident: hash-not-a-comment reports it.
        if (from === null || hash === from) continue;
        const ignored = argsFrom(args, from);
        report({
          at: ignored,
          message: `${name} reads three words: ${lower === "rewriterule" ? "the pattern, the target and the flags" : "the test string, the pattern and the flags"}. The server ignores "${textOf(document, ignored)}" without a message. Remove it.`,
          fixes: removeFrom(directive, from),
        });
        continue;
      }
      if (kind === "FLAG") {
        // A "#" right after On or Off is a comment by accident: hash-not-a-comment reports it.
        if (args.length < 2 || !isOnOff(args[0]!.value) || hash === 1) continue;
        const ignored = argsFrom(args, 1);
        report({
          at: ignored,
          message: `${name} reads ${args[0]!.value} and nothing else. The server ignores "${textOf(document, ignored)}" without a message. Remove it.`,
          fixes: removeFrom(directive, 1),
        });
      } else if (kind === "NO_ARGS") {
        if (args.length === 0 || hash === 0) continue;
        const ignored = argsFrom(args, 0);
        report({
          at: ignored,
          message: `${name} takes no arguments. The server ignores "${textOf(document, ignored)}" without a message. Remove it.`,
          fixes: removeFrom(directive, 0),
        });
      } else if (kind === "ITERATE" || kind === "ITERATE2") {
        const empty = args.findIndex(
          (arg, index) => index >= 1 && arg.value === "" && arg.quote !== null,
        );
        if (empty === -1 || empty === args.length - 1) continue;
        report({
          at: argsFrom(args, empty + 1),
          message: `The server stops reading the values of ${name} at the empty "". It ignores what follows without a message. Remove the "".`,
        });
      }
    }
  },
};

// hash-not-a-comment

/**
 * Directives that take free text, a command line or an expression, in
 * lower case. A "#" on its own can be meant there.
 */
const TAKES_FREE_TEXT = new Set([
  "error",
  "extfilterdefine",
  "mdmessagecmd",
  "mdnotifycmd",
  "mdchallengedns01",
  "sessioncookiename",
  "sessioncookiename2",
  "sessiondbdcookiename",
  "sessiondbdcookiename2",
  "setenvifexpr",
  "sslrequire",
  "proxyhcexpr",
  "proxyhtmlurlmap",
  "use",
  "regexdefaultoptions",
]);

/** The first argument at which a lone "#" cannot be a value of its own, for directives that start with patterns or names. */
const HASH_FROM: Readonly<Record<string, number>> = {
  setenvif: 2,
  setenvifnocase: 2,
  browsermatch: 1,
  browsermatchnocase: 1,
  header: 2,
  requestheader: 2,
};

interface HashFinding {
  severity: Severity;
  /** What the server does with the words, as the middle of the message. */
  effect: string;
}

const NO_COMMENTS = "Apache has no comments at the end of a line.";

/** `RewriteRule` and `RewriteCond` take three arguments and split the line themselves. */
function rewriteHash(
  model: ConfigModel,
  directive: Directive,
  hash: number,
): HashFinding | null {
  const line =
    model.rewriteRule(directive)?.args ?? model.rewriteCond(directive)?.args;
  if (!line || hash < 2) return null;
  const { args, name } = directive;
  // Only when the module's own way of splitting the line gives the same words.
  const same =
    line.length === Math.min(3, args.length) &&
    line.every((arg, index) => arg.value === args[index]!.value);
  if (!same) return null;
  if (hash === 2) {
    return {
      severity: "error",
      effect: `The server reads "${args[2]!.value}" as the flags of ${name}, which must be in square brackets, and ${andRefuses(model.fileKind, model.context(directive).live)}.`,
    };
  }
  return {
    severity: "information",
    effect: `This one is harmless only because ${name} ignores everything after its third argument.`,
  };
}

const tooManyWords = (
  model: ConfigModel,
  directive: Directive,
  hash: number,
  severity: Severity,
): HashFinding => ({
  severity,
  effect: `The server reads "${directive.args[hash]!.value}" and what follows as arguments of ${directive.name}, finds too many and ${andRefuses(model.fileKind, model.context(directive).live)}.`,
});

function judgeHash(
  model: ConfigModel,
  directive: Directive,
  kind: ArgsKind,
  hash: number,
): HashFinding | null {
  const { args, name } = directive;
  const lower = name.toLowerCase();
  const lone = args[hash]!.value === "#" && hash < args.length - 1;
  const asArguments: HashFinding = {
    severity: "warning",
    effect: `The server reads "#" and the words after it as arguments of ${name}.`,
  };
  if (kind === "FLAG") {
    if (hash !== 1 || !isOnOff(args[0]!.value)) return null;
    return {
      severity: "information",
      effect: `This one is harmless only because ${name} ignores everything after ${args[0]!.value}.`,
    };
  }
  if (kind === "NO_ARGS") {
    if (hash !== 0) return null;
    return {
      severity: "information",
      effect: `This one is harmless only because ${name} ignores everything after its name.`,
    };
  }
  if (lower === "rewriterule" || lower === "rewritecond") {
    return rewriteHash(model, directive, hash);
  }
  const tooMuch: HashFinding = {
    severity: "error",
    effect: `The server reads "${args[hash]!.value}" and what follows as arguments of ${name}, cannot use them there and ${andRefuses(model.fileKind, model.context(directive).live)}.`,
  };
  if (lineProblem(name, args)) {
    // Without the comment the line must be right, or that is the problem.
    return lineProblem(name, args.slice(0, hash)) ? null : tooMuch;
  }
  if (macroWithOtherCount(model, directive, args.length - 1)) {
    const wrong = macroWithOtherCount(model, directive, hash - 1);
    return wrong ? null : tooMuch;
  }
  if (countAccepted(kind, args) !== false && hasWrongValue(name, args)) {
    return explainsWord(directive, hash) ? tooMuch : null;
  }
  const own = OWN_COUNT[lower];
  if (own) {
    // Without the comment the count must be right, or the count itself is the problem.
    if (!withinOwn(own, hash)) return null;
    if (!withinOwn(own, args.length)) {
      return tooManyWords(model, directive, hash, "error");
    }
    if (lower === "listen") {
      // Two words pass the count: the second is taken as the protocol.
      return {
        severity: "warning",
        effect: `The server reads "${args[hash]!.value}" as the protocol of this port, which no module serves.`,
      };
    }
    return lone ? asArguments : null;
  }
  const before = countAccepted(kind, args.slice(0, hash));
  if (before === null) {
    // The directive reads its line itself.
    if (TAKES_FREE_TEXT.has(lower)) return null;
    if (lower === "require" && args[0]?.value.toLowerCase() === "expr") {
      return null;
    }
    return lone && hash >= (HASH_FROM[lower] ?? 1) ? asArguments : null;
  }
  // Without the comment the count must be right, or the count itself is the problem.
  if (!before) return null;
  if (countAccepted(kind, args) === false) {
    return tooManyWords(model, directive, hash, "error");
  }
  return lone ? asArguments : null;
}

const hashNotAComment: Rule = {
  meta: {
    id: "hash-not-a-comment",
    severity: "warning",
    description:
      'A "#" after a directive is meant as a comment, but the server reads it as arguments.',
    url: SYNTAX_URL,
  },
  check({ document, model, report }) {
    const judged = function* (): Generator<[Directive, number, HashFinding]> {
      for (const { directive, kind } of countedDirectives(document, model)) {
        const hash = directive.hashArgIndex;
        if (hash === undefined) continue;
        const finding = judgeHash(model, directive, kind, hash);
        if (finding) yield [directive, hash, finding];
      }
      for (const line of directivesWithVariables(document, model)) {
        const { directive, kind } = line;
        const hash = directive.hashArgIndex;
        if (hash === undefined) continue;
        const fault = filledFault(model, directive, kind, directive.args);
        if (!fault || !hashExplainsFilled(model, directive, kind)) continue;
        // The "#" itself is a word whatever the values are.
        const severity = fault.certain ? "error" : "warning";
        yield [directive, hash, tooManyWords(model, directive, hash, severity)];
      }
    };
    for (const [directive, hash, finding] of judged()) {
      const { args } = directive;
      const range = argsFrom(args, hash);
      const before = hash === 0 ? directive.nameRange : args[hash - 1]!.range;
      // Where the server takes the words as arguments and starts, a person
      // has to say that they are a comment.
      const fix =
        directive.templatePrefix === null
          ? moveToOwnLine(
              document,
              directive.range.start,
              before.end,
              { text: textOf(document, range), range },
              finding.severity === "warning" ? "manual" : "safe",
            )
          : null;
      report({
        at: range,
        severity: unlessSkipped(
          finding.severity,
          model.context(directive).live,
        ),
        message: `${NO_COMMENTS} ${finding.effect} Put the comment on a line of its own.`,
        fixes: fix ? [fix] : [],
      });
    }
  },
};

// section-arguments

type SectionFinding = {
  /** What to underline: the section name, its first argument, or the arguments from `from` on. */
  at: "name" | "first" | "extra";
  /** The index of the first argument that is too many, for `at: "extra"`. */
  from?: number;
  severity: Severity;
  message: string;
  fixes?: Fix[];
};

/** Sections the server refuses without an argument: "<X> directive requires additional arguments". */
const NEEDS_ARGUMENT = new Set([
  "virtualhost",
  "directory",
  "directorymatch",
  "files",
  "filesmatch",
  "location",
  "locationmatch",
  "limit",
  "limitexcept",
  "if",
  "elseif",
  "ifmodule",
  "ifdefine",
  "iffile",
  "ifdirective",
  "ifsection",
  "ifversion",
  "macro",
  "authnprovideralias",
  "authzprovideralias",
]);

/** Sections that take one path or pattern, or `~` and a pattern. */
const ONE_PATH = new Set([
  "directory",
  "directorymatch",
  "files",
  "filesmatch",
  "location",
  "locationmatch",
  "proxymatch",
]);

const TAKES_NOTHING = new Set([
  "else",
  "requireall",
  "requireany",
  "requirenone",
]);

/** Of those, the ones that also take `~` and a pattern. `<DirectoryMatch ~ x>` is accepted, the other Match forms are not. */
const TAKES_TILDE = new Set([
  "directory",
  "directorymatch",
  "files",
  "location",
]);

/** Sections that read their first word and ignore the rest. */
const FIRST_WORD_ONLY = new Set([
  "ifmodule",
  "ifdefine",
  "iffile",
  "ifdirective",
  "ifsection",
]);

/**
 * What a conditional tag tests: the word after an optional "!". The "!"
 * may stand apart from the word, but not in quotes.
 */
function testedWord(args: readonly Argument[]): {
  at: number;
  value: string;
  negated: boolean;
} {
  const first = args[0]!;
  const negated = first.quote === null && first.value.startsWith("!");
  if (!negated) return { at: 0, value: first.value, negated };
  if (first.value !== "!")
    return { at: 0, value: first.value.slice(1), negated };
  return { at: 1, value: args[1]?.value ?? "", negated };
}

const COMPARES = /^(?:==?|!=|<=?|>=?)$/;
const MATCHES = /^[=!]~$/;
const JOINS = /^(?:&&|\|\|)$/;
const OPERAND = /^(?:%\{[^{}\s]+\}|\d+)$/;
const REGEX = /^(?:m?\/[^/]*\/i?|m#[^#]*#i?)$/;
const BARE_WORD = /^[A-Za-z_][\w.-]*$/;

/**
 * For an expression of plain comparisons, such as `%{HTTPS} == on`: the
 * bare words in it, which need single quotes of their own (`'on'`). Null
 * for any other expression.
 */
function bareWordsOfComparison(args: readonly Argument[]): Argument[] | null {
  const words: Argument[] = [];
  // Four words at a time: an operand, a comparison, an operand, && or ||.
  if (args.length % 4 !== 3) return null;
  for (let i = 0; i < args.length; i += 4) {
    const [left, sign, right, join] = args.slice(i, i + 4);
    if (join && !JOINS.test(join.value)) return null;
    const matches = MATCHES.test(sign!.value);
    if (matches ? !REGEX.test(right!.value) : !COMPARES.test(sign!.value)) {
      return null;
    }
    for (const operand of matches ? [left!] : [left!, right!]) {
      if (OPERAND.test(operand.value)) continue;
      if (!BARE_WORD.test(operand.value)) return null;
      words.push(operand);
    }
  }
  return words;
}

/**
 * A fix that puts an expression written as several bare words into one pair
 * of quotes, and the words it compares with into quotes of their own. The
 * server refuses a bare word there: checked against httpd 2.4.67.
 */
function quoteExpression(section: Section): Fix[] {
  const plain = section.args.every((arg) => arg.quote === null);
  if (!plain || section.rawArgs.includes('"')) return [];
  const first = section.args[0]!.range;
  const last = section.args[section.args.length - 1]!.range;
  if (first.start.line !== last.end.line) return [];
  const words = bareWordsOfComparison(section.args);
  const quoted = (word: Argument): boolean => words?.includes(word) === true;
  const start = quoted(section.args[0]!) ? "\"'" : '"';
  const end = quoted(section.args.at(-1)!) ? "'\"" : '"';
  const edits: TextEdit[] = [
    { range: emptyRangeAt(first.start), newText: start },
    { range: emptyRangeAt(last.end), newText: end },
  ];
  for (const word of words ?? []) {
    if (word !== section.args[0]) {
      edits.push({ range: emptyRangeAt(word.range.start), newText: "'" });
    }
    if (word !== section.args.at(-1)) {
      edits.push({ range: emptyRangeAt(word.range.end), newText: "'" });
    }
  }
  return [
    {
      title: "Put the expression in quotes",
      // Only for a plain comparison is it certain that the result is one the server can read.
      applicability: words ? "safe" : "manual",
      edits,
    },
  ];
}

function judgeSection(
  section: Section,
  fileKind: "server" | "htaccess",
  live: Tri = "yes",
): SectionFinding | null {
  const REFUSES = refuses(fileKind, live);
  const lower = section.name.toLowerCase();
  const { args, name } = section;
  const n = args.length;
  if (lower === "ifversion") {
    const after = section.openTrailing?.text.split(/\s+/).filter(Boolean) ?? [];
    if (n === 0) {
      return {
        at: "name",
        severity: "error",
        message: `<${name}> needs a version to compare with, such as <${name} >= 2.4>. ${REFUSES}`,
      };
    }
    if (n + after.length > 3) {
      return {
        at: "name",
        severity: "error",
        message: `<${name}> takes at most three words, and the server counts the ones after the ">" as well. ${REFUSES} Put the text after the ">" on a line of its own.`,
      };
    }
    return null;
  }
  if (n === 0) {
    if (!NEEDS_ARGUMENT.has(lower)) return null;
    return {
      at: "name",
      severity: "error",
      message: `<${name}> needs an argument. ${REFUSES} Write it after the name.`,
    };
  }
  if (TAKES_NOTHING.has(lower)) {
    return {
      at: "extra",
      from: 0,
      severity: "error",
      message: `<${name}> takes no argument. ${REFUSES} Remove what follows the name.`,
    };
  }
  if (lower === "authnprovideralias" || lower === "authzprovideralias") {
    if (n >= 2) return null;
    return {
      at: "name",
      severity: "error",
      message: `<${name}> needs two arguments: the provider it is built on and the new name. ${REFUSES}`,
    };
  }
  if (ONE_PATH.has(lower)) {
    const tilde = args[0]!.value === "~" && TAKES_TILDE.has(lower);
    const most = tilde ? 2 : 1;
    if (n < most) return null;
    if (n === most) {
      const isPattern = tilde || lower.endsWith("match");
      const broken = isPattern ? patternFault(args[n - 1]!.value) : null;
      if (!broken) return null;
      return {
        at: "extra",
        from: n - 1,
        severity: "error",
        message: `The pattern of this <${name}> is not a valid regular expression: ${broken.problem}. ${REFUSES} ${broken.advice}`,
      };
    }
    return {
      at: "extra",
      from: most,
      severity: "error",
      message: `<${name}> takes one ${tilde ? "pattern after the ~" : "argument"}, and this tag has more. ${REFUSES} Put a path with spaces in quotes.`,
    };
  }
  if (lower === "if" || lower === "elseif") {
    if (n === 1) {
      if (args[0]!.value.trim() !== "") return null;
      return {
        at: "name",
        severity: "error",
        message: `<${name}> has an empty condition. The server cannot read it and ${andRefuses(fileKind, live)}. Write the test between the quotes, such as "%{HTTPS} == 'on'".`,
      };
    }
    return {
      at: "extra",
      from: 1,
      severity: "error",
      message: `<${name}> takes its whole expression as one argument, and this tag has ${n}. ${REFUSES} Put the expression in quotes.`,
      fixes: quoteExpression(section),
    };
  }
  if (FIRST_WORD_ONLY.has(lower)) {
    const test = testedWord(args);
    const first = args[0]!;
    if (first.quote !== null && /^!./.test(first.value)) {
      const word = first.value.slice(1);
      return {
        at: "first",
        severity: "warning",
        message: `The "!" stands inside the quotes, so the server takes it as part of the name and not as "not". Nothing is called "${first.value}", so the server always skips this section. Put the "!" before the quotes: !${first.quote}${word}${first.quote}.`,
        fixes:
          first.range.start.line === first.range.end.line
            ? [
                {
                  title: 'Move the "!" before the quotes',
                  // It turns a block the server never read into one it may read.
                  applicability: "manual",
                  edits: [
                    {
                      range: first.range,
                      newText: `!${first.quote}${word}${first.quote}`,
                    },
                  ],
                },
              ]
            : [],
      };
    }
    if (test.value === "") {
      return {
        at: "name",
        severity: "error",
        message: test.negated
          ? `<${name}> needs a name after the "!". ${REFUSES} Write what to test for.`
          : `<${name}> needs an argument, and the server takes an empty "" as none. ${REFUSES} Write what to test for.`,
      };
    }
    if (n <= test.at + 1) return null;
    return {
      at: "extra",
      from: test.at + 1,
      severity: "warning",
      message: `<${name}> tests "${test.negated ? "!" : ""}${test.value}" only. The server ignores the other words of the tag without a message. Remove them.`,
    };
  }
  if (lower === "proxy") {
    // After the URL the server takes settings only, each as key=value.
    const stray = args.findIndex(
      (arg, index) => index >= 1 && !arg.value.includes("="),
    );
    if (stray === -1) return null;
    return {
      at: "extra",
      from: stray,
      severity: "error",
      message: `<${name}> takes one URL. The server reads every word after it as a setting of the form key=value, finds no "=" in "${args[stray]!.value}" and ${andRefuses(fileKind, live)}. Remove the word, or write it as key=value.`,
    };
  }
  return null;
}

/** An address of a `<VirtualHost>` tag after the first: something with a dot, a colon or a star in it. */
const looksLikeAddress = (word: string): boolean =>
  /[.:*]/.test(word) && !/[^\w.:*[\]${}%-]/.test(word);

/**
 * True when a tag with these arguments is one the server takes, and none of
 * them looks like something else that was written on the same line. Used for
 * a tag whose ">" is missing, to tell whether that is all it needs.
 */
export function tagIsComplete(
  section: Section,
  args: readonly Argument[],
): boolean {
  if (args.some((arg) => !arg.closed)) return false;
  if (judgeSection({ ...section, args: [...args] }, "server")) return false;
  const lower = section.name.toLowerCase();
  const others = args.slice(1);
  switch (lower) {
    case "virtualhost":
      return others.every((arg) => looksLikeAddress(arg.value));
    case "limit":
    case "limitexcept":
      return args.every((arg) => /^[A-Z-]+$/.test(arg.value));
    case "macro":
      return others.every((arg) => /^[$%@&]./.test(arg.value));
    case "authnprovideralias":
      return args.length === 2;
    case "authzprovideralias":
      return args.length <= 3;
    case "proxy":
      return true;
    default:
      // Sections of other modules: how many words they take is not known.
      return args.length <= 1 || ONE_PATH.has(lower);
  }
}

const sectionArguments: Rule = {
  meta: {
    id: "section-arguments",
    severity: "error",
    description:
      "A section tag has no argument where it needs one, or more than it takes.",
    url: `${MANUAL}sections.html`,
  },
  check({ document, catalog, model, report }) {
    for (const section of walk(document.nodes)) {
      if (section.type !== "section") continue;
      if (!nameIsFixed(section) || !argsAreFixed(section)) continue;
      // A tag without its ">" is reported as that; its words are not final.
      if (section.args.length > 0 && !section.closingBracket) continue;
      if (entriesFor(catalog, section).length === 0) continue;
      const where = model.context(section);
      if (!where.checked) continue;
      const finding = judgeSection(section, where.fileKind, where.live);
      if (!finding) continue;
      const at =
        finding.at === "extra"
          ? spanOf(
              section.args[finding.from ?? 0]!.range,
              section.args[section.args.length - 1]!.range,
            )
          : finding.at === "first"
            ? section.args[0]!.range
            : section;
      report({
        at,
        severity: unlessSkipped(finding.severity, where.live),
        message: finding.message,
        fixes: finding.fixes ?? [],
      });
    }
  },
};

export const argumentRules: Rule[] = [
  wrongArgumentCount,
  invalidKeyword,
  ignoredArguments,
  hashNotAComment,
  sectionArguments,
];
