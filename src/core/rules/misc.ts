/**
 * Small mistakes the server accepts without a word: a log nickname nobody
 * defined, an error page written as plain text, expiry and substitution
 * rules that are never switched on, and `${NAME}` with no `Define`. The last
 * rule is about words the server refuses: `Require all deny`.
 */
import {
  findConfigVariables,
  patternFault,
  subnetFault,
  valuePositions,
  type ConfigModel,
} from "../analysis/index.ts";
import type {
  Argument,
  Directive,
  Document,
  Position,
  Range,
  Section,
} from "../ast.ts";
import type { Fix, Severity } from "../diagnostic.ts";
import { once, readWith } from "./access.ts";
import { editDistance } from "./structure/names.ts";
import { refuses, unlessSkipped } from "./structure/shared.ts";
import type { Rule } from "./types.ts";
import { lineEnding } from "./vhost-listen.ts";

/** True when the final value of an argument is known. */
const isKnown = (arg: Argument | null | undefined): arg is Argument =>
  arg != null && !arg.templated && arg.variables === undefined;

const lineNumber = (node: Directive | Section): number =>
  node.range.start.line + 1;

/** A directive as the user wrote it, on one line. */
const lineOf = (directive: Directive): string =>
  `${directive.name} ${directive.rawArgs.trim().replace(/\s+/g, " ")}`.trim();

/** True when the file cannot show every line that applies: a fragment or a `.htaccess`. */
const isPartial = (model: ConfigModel): boolean =>
  model.fileKind === "htaccess" || !model.wholeConfig;

/**
 * True when the module is certainly not loaded. Its directives do not load
 * then, which is another rule's finding, and a note on what they would do
 * is noise.
 */
const isMissing = (model: ConfigModel, identifier: string): boolean =>
  model.modules.isLoaded(identifier) === "no";

/**
 * The candidate that looks like a misspelling of `name`: one letter off, or
 * two for a long name. Short names are that close to too many words.
 */
function similar(name: string, candidates: Iterable<string>): string | null {
  if (name.length < 4) return null;
  const lower = name.toLowerCase();
  let best: string | null = null;
  let bestDistance = name.length < 8 ? 2 : 3;
  for (const candidate of candidates) {
    // A word that much longer or shorter cannot be near enough.
    if (Math.abs(candidate.length - name.length) >= bestDistance) continue;
    const distance = editDistance(lower, candidate.toLowerCase(), bestDistance);
    if (distance > 0 && distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/** How many pairs of names one file may have compared for "Did you mean". */
const SUGGESTION_BUDGET = 20_000;

/**
 * `similar` for one file: each name is looked up once, and the search stops
 * when the file has so many unknown names that hints no longer help. That
 * keeps a file with thousands of names fast.
 */
function suggester(
  candidates: () => readonly string[],
): (name: string) => string | null {
  const answers = new Map<string, string | null>();
  let left = SUGGESTION_BUDGET;
  return (name) => {
    const key = name.toLowerCase();
    const answer = answers.get(key);
    if (answer !== undefined) return answer;
    const list = candidates();
    if (list.length > left) return null;
    left -= list.length;
    const guess = similar(name, list);
    answers.set(key, guess);
    return guess;
  };
}

/**
 * The fix that writes a new line above a directive, with the same indent.
 * Null when the directive does not start its line.
 *
 * A person has to choose it. The new line switches a feature on, so the
 * server starts to do something it did not do before: it adds headers, or
 * rewrites pages.
 */
function insertLineAbove(
  document: Document,
  directive: Directive,
  line: string,
): Fix | null {
  const { text } = document;
  const { start } = directive.range;
  const lineStart = start.offset - start.character;
  const indent = text.slice(lineStart, start.offset);
  if (indent.trim() !== "") return null;
  const at: Position = { line: start.line, character: 0, offset: lineStart };
  return {
    title: `Add "${line}" above this line`,
    edits: [
      {
        range: { start: at, end: at },
        newText: indent + line + lineEnding(document),
      },
    ],
    applicability: "manual",
  };
}

// customlog-undefined-nickname

/** Names that main configuration files define by habit. */
const USUAL_NICKNAMES: ReadonlySet<string> = new Set([
  "common",
  "combined",
  "combinedio",
  "vhost_combined",
  "referer",
  "agent",
]);

const NICKNAME = /^[\w.-]+$/;

const customLogUndefinedNickname: Rule = {
  meta: {
    id: "customlog-undefined-nickname",
    severity: "warning",
    description:
      "CustomLog names a log format that no LogFormat defines, so that word is written on every line.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_log_config.html#customlog",
  },
  check({ model, report }) {
    const logs = model.directives("CustomLog");
    if (logs.length === 0 || model.templates.hasContentLine) return;
    if (isMissing(model, "log_config_module")) return;
    // A nickname may be defined anywhere, also below the CustomLog line. A
    // LogFormat in a section that may be skipped still counts.
    const defined = new Map<string, string>();
    for (const format of model.everyDirective("LogFormat")) {
      const nickname = format.args[1];
      if (nickname === undefined) continue;
      // A nickname that is not final could be any name.
      if (!isKnown(nickname)) return;
      defined.set(nickname.value.toLowerCase(), nickname.value);
    }
    const partial = isPartial(model);
    const suggest = suggester(once(() => [...defined.values()]));

    for (const directive of logs) {
      const line = model.customLog(directive);
      const arg = line?.formatArg;
      if (!line || !isKnown(arg) || line.nickname === null) continue;
      const name = line.nickname;
      // One plain word. Anything else is meant as text, or is a placeholder
      // that a build step fills in.
      if (!NICKNAME.test(name)) continue;
      const lower = name.toLowerCase();
      if (defined.has(lower)) continue;
      // The main file almost always defines these.
      if (partial && USUAL_NICKNAMES.has(lower)) continue;

      const guess = suggest(name);
      const advice = guess
        ? `Did you mean "${guess}"?`
        : "Define it with LogFormat, or fix the name.";
      report({
        at: arg.range,
        message: partial
          ? `No LogFormat in this file defines the nickname "${name}", and if no other file does, the server writes the text "${name}" on every log line. ${advice}`
          : `No LogFormat defines the nickname "${name}", so the server writes the text "${name}" on every log line. ${advice}`,
        ...(partial ? { severity: "information" as const } : {}),
      });
    }
  },
};

// errordocument-text-looks-like-path

const FILE_EXTENSION = /\.[A-Za-z0-9]{2,5}$/;
/** `http://...`, or any other `scheme:` start: httpd redirects to those. */
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

const errorDocumentTextLooksLikePath: Rule = {
  meta: {
    id: "errordocument-text-looks-like-path",
    severity: "warning",
    description:
      "The ErrorDocument argument looks like a file name without a leading /, so it is sent as the message text.",
    url: "https://httpd.apache.org/docs/2.4/mod/core.html#errordocument",
  },
  check({ model, report }) {
    for (const directive of model.directives("ErrorDocument")) {
      if (directive.args.length !== 2) continue;
      const arg = directive.args[1];
      if (!isKnown(arg)) continue;
      const text = arg.value;
      if (/\s/.test(text) || !FILE_EXTENSION.test(text)) continue;
      if (text.startsWith("/") || URL_SCHEME.test(text)) continue;
      // An expression builds the text at request time, and a placeholder
      // is filled in before the server reads the file.
      if (text.includes("%{") || text.includes("{{")) continue;

      // "./page.html" is meant as "/page.html". Where "../" leads is not known.
      const climbs = text.startsWith("../");
      const page = text.replace(/^(?:\.\/)+/, "");
      const dropped = text.length - page.length;
      const edit = climbs ? null : model.exactRangeIn(arg, 0, dropped);
      const advice = climbs
        ? 'Write the URL path of the page, starting with "/".'
        : `Write "/${page}" to serve the file.`;
      report({
        at: arg.range,
        message: `Without a leading "/" the server sends the text "${text}" as the error page. ${advice}`,
        fixes: edit
          ? [
              {
                title:
                  dropped === 0 ? 'Add the leading "/"' : `Write "/${page}"`,
                edits: [{ range: edit, newText: "/" }],
                // The page may live below another folder than the document root.
                applicability: "manual",
              },
            ]
          : [],
      });
    }
  },
};

// expires-without-active and substitute-without-filter share this shape:
// lines that do nothing until another line switches the feature on.

/**
 * True when a line that switches a feature on may reach requests that the
 * node's own line applies to: it sits in a section inside the node's place
 * (which inherits the node's line), or in one that cannot be told apart.
 */
function reachesPartOf(
  model: ConfigModel,
  node: Directive,
  switches: readonly Directive[],
): boolean {
  return switches.some((other) => {
    const down = model.scopeRelation(node, other);
    if (down === "enclosing" || down === "unknown") return true;
    return model.scopeRelation(other, node) === "unknown";
  });
}

/** The first of the directives in each section, so one section gives one report. */
function firstPerScope(
  model: ConfigModel,
  directives: readonly Directive[],
): Directive[] {
  const seen = new Set<Section | null>();
  const first: Directive[] = [];
  for (const directive of directives) {
    const scope = model.context(directive).scope;
    if (seen.has(scope)) continue;
    seen.add(scope);
    first.push(directive);
  }
  return first;
}

/** True for `ExpiresActive On`. */
const isOn = (directive: Directive): boolean =>
  directive.args[0]?.value.toLowerCase() === "on";

const expiresWithoutActive: Rule = {
  meta: {
    id: "expires-without-active",
    severity: "warning",
    description:
      "ExpiresDefault or ExpiresByType is used where ExpiresActive is not On.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_expires.html#expiresactive",
  },
  check({ model, document, report }) {
    const lines = model.directives("ExpiresDefault", "ExpiresByType");
    if (lines.length === 0 || model.templates.hasContentLine) return;
    if (isMissing(model, "expires_module")) return;
    const switches = model.directives("ExpiresActive");
    // A switch whose value is not final may be On. The server refuses one
    // that is neither On nor Off, and invalid-keyword says so. What the
    // lines below it do then is beside the point.
    if (
      switches.some(
        ({ args: [value] }) =>
          !isKnown(value) || !/^(?:on|off)$/i.test(value.value),
      )
    ) {
      return;
    }
    const switchedOn = switches.filter(isOn);
    const partial = isPartial(model);
    const effect =
      "the server adds no Expires or Cache-Control header and this line does nothing";

    const { templates } = model;

    for (const directive of firstPerScope(model, lines)) {
      // A macro used for these requests may hold the switch.
      if (model.macros.mayBring(directive, "ExpiresActive") !== "no") continue;
      // The nearest ExpiresActive decides; in one section the last line
      // wins. An Off that may not be read with this line (it stands in a
      // section that may be skipped, or in another block of a template)
      // decides nothing, and an On of that kind may still apply.
      let off: Directive | null = null;
      let mayBeOn = false;
      let passedUnsure = false;
      for (const entry of model.scope.eachInScope(directive, "ExpiresActive")) {
        const other = entry.directive;
        if (isOn(other)) {
          mayBeOn = true;
          break;
        }
        const sure =
          readWith(model, other, directive) &&
          !templates.separated(other, directive);
        if (sure) {
          off = other;
          break;
        }
        passedUnsure = true;
      }
      if (mayBeOn || reachesPartOf(model, directive, switchedOn)) continue;

      const severity: Severity | undefined = partial
        ? "information"
        : undefined;
      if (off) {
        report({
          at: directive,
          message: `"${lineOf(off)}" on line ${lineNumber(off)} applies here, so ${effect}. Set ExpiresActive to On.`,
          ...(severity ? { severity } : {}),
        });
        continue;
      }
      // In a part of the configuration the line may be redundant. Next to
      // an Off that may be read, or in a template, its place is not certain.
      const fix =
        partial || passedUnsure || templates.marks.length > 0
          ? null
          : // With the line the server starts to send Expires and Cache-Control headers.
            insertLineAbove(document, directive, "ExpiresActive On");
      report({
        at: directive,
        message: partial
          ? `This file does not set "ExpiresActive On" for this line, and without it ${effect}. Add it unless another file does.`
          : `ExpiresActive is not On here, so ${effect}. Add "ExpiresActive On".`,
        ...(severity ? { severity } : {}),
        fixes: fix ? [fix] : [],
      });
    }
  },
};

// substitute-without-filter

/** The directives that can put a filter into the output chain. */
const FILTER_SWITCHES = [
  "SetOutputFilter",
  "AddOutputFilter",
  "AddOutputFilterByType",
  "FilterProvider",
];

/** True when the line names the SUBSTITUTE filter, or a name that is not final. */
const namesSubstitute = (directive: Directive): boolean =>
  directive.args.some((arg) => !isKnown(arg) || /substitute/i.test(arg.value));

const SUBSTITUTE_SWITCH = "AddOutputFilterByType SUBSTITUTE text/html";

const substituteWithoutFilter: Rule = {
  meta: {
    id: "substitute-without-filter",
    severity: "warning",
    description:
      "A Substitute rule is used where the SUBSTITUTE filter is not switched on.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_substitute.html#substitute",
  },
  check({ model, document, report }) {
    const lines = model.directives("Substitute");
    if (lines.length === 0 || model.templates.hasContentLine) return;
    if (isMissing(model, "substitute_module")) return;
    const partial = isPartial(model);
    const everySwitch = model
      .directives(...FILTER_SWITCHES)
      .filter(namesSubstitute);
    // The fix line needs mod_filter. In a template, what is rendered around
    // the new line is not known.
    const canFix =
      !partial &&
      model.modules.isLoaded("filter_module") === "yes" &&
      model.templates.marks.length === 0;

    for (const directive of firstPerScope(model, lines)) {
      // A macro used for these requests may hold the switch.
      if (model.macros.mayBring(directive, ...FILTER_SWITCHES) !== "no") {
        continue;
      }
      const inScope = model
        .directivesInScope(directive, ...FILTER_SWITCHES)
        .some((entry) => namesSubstitute(entry.directive));
      if (inScope || reachesPartOf(model, directive, everySwitch)) continue;
      const fix = canFix
        ? // Which content types to filter is the user's choice.
          insertLineAbove(document, directive, SUBSTITUTE_SWITCH)
        : null;
      report({
        at: directive,
        message: partial
          ? `Nothing in this file switches the SUBSTITUTE filter on for this rule, and without that the server never applies it. Add "${SUBSTITUTE_SWITCH}" unless another file does.`
          : `No directive switches the SUBSTITUTE filter on here, so the server never applies this rule. Add "${SUBSTITUTE_SWITCH}" or "SetOutputFilter SUBSTITUTE".`,
        ...(partial ? { severity: "information" as const } : {}),
        fixes: fix ? [fix] : [],
      });
    }
  },
};

// substitute-variable-not-expanded

interface SubstituteRule {
  /** Where the replacement starts and ends in the argument's value. */
  replacementStart: number;
  replacementEnd: number;
}

/**
 * Splits `s<d>pattern<d>replacement<d>flags` the way mod_substitute does:
 * the character after `s` is the delimiter, and it cannot be escaped.
 */
function parseSubstitute(value: string): SubstituteRule | null {
  if (value.length < 3 || value[0]!.toLowerCase() !== "s") return null;
  const delimiter = value[1]!;
  const patternEnd = value.indexOf(delimiter, 2);
  if (patternEnd === -1) return null;
  const replacementStart = patternEnd + 1;
  const close = value.indexOf(delimiter, replacementStart);
  return {
    replacementStart,
    replacementEnd: close === -1 ? value.length : close,
  };
}

/**
 * `%{NAME}` with the format letter that may follow it, as in `%{NAME}e`. A
 * letter that starts a longer word is not a format letter.
 */
const PERCENT_VARIABLE = /%\{([^}]*)\}?(?:[A-Za-z](?![A-Za-z0-9_]))?/;

const substituteVariableNotExpanded: Rule = {
  meta: {
    id: "substitute-variable-not-expanded",
    severity: "warning",
    description:
      "The replacement of a Substitute rule holds %{...}, which is inserted as literal text.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_substitute.html#substitute",
  },
  check({ model, report }) {
    for (const directive of model.directives("Substitute")) {
      const arg = directive.args[0];
      if (!isKnown(arg)) continue;
      const rule = parseSubstitute(arg.value);
      if (!rule) continue;
      const replacement = arg.value.slice(
        rule.replacementStart,
        rule.replacementEnd,
      );
      const match = PERCENT_VARIABLE.exec(replacement);
      if (!match) continue;
      const start = rule.replacementStart + match.index;
      const name = match[1]!.trim();
      const hint = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
        ? ` To print a variable in a page, use a server-side include, <!--#echo var="${name}" -->.`
        : " Use a server-side include to print a variable in a page.";
      report({
        at: model.rangeIn(arg, start, start + match[0].length),
        message: `Substitute does not fill in "${match[0]}": the server puts that text into the page as it is.${hint}`,
      });
    }
  },
};

// undefined-config-variable

/** mod_proxy reads `${NAME}` itself, per request, on lines with this keyword. */
const INTERPOLATING = new Set([
  "proxypass",
  "proxypassmatch",
  "proxypassreverse",
  "proxypassreversecookiedomain",
  "proxypassreversecookiepath",
]);

const interpolates = (node: Directive | Section): boolean =>
  node.type === "directive" &&
  INTERPOLATING.has(node.name.toLowerCase()) &&
  node.args.some((arg) => arg.value.toLowerCase() === "interpolate");

/** A name that a `Define` line can set: one word. */
const PLAIN_NAME = /^[\w.-]+$/;

/** How to tell the checker about a name that the environment of the server sets. */
const KNOWN_DEFINES =
  "the knownDefines setting (--known-define on the command line)";

const undefinedConfigVariable: Rule = {
  meta: {
    id: "undefined-config-variable",
    severity: "warning",
    description: "${NAME} is used but no Define sets NAME.",
    url: "https://httpd.apache.org/docs/2.4/mod/core.html#define",
  },
  check({ model, document, report }) {
    // Cheap way out for the many files that use no ${...} at all.
    if (!document.text.includes("${") || model.templates.hasContentLine) return;
    const partial = isPartial(model);
    /** The `Define NAME value` lines that run or may run. */
    const defineLines = model.defines.lines.filter(
      (line) =>
        line.kind === "define" &&
        line.name !== null &&
        line.value !== null &&
        line.active !== "no",
    );

    const definesByName = new Map<string, typeof defineLines>();
    for (const line of defineLines) {
      const key = line.name!.toLowerCase();
      const list = definesByName.get(key);
      if (list) list.push(line);
      else definesByName.set(key, [line]);
    }
    const suggest = suggester(
      once(() => [...new Set(defineLines.map((line) => line.name!))]),
    );

    for (const node of model.nodes) {
      if (node.type !== "directive" && node.type !== "section") continue;
      if (!node.rawArgs.includes("${")) continue;
      if (!model.context(node).checked || interpolates(node)) continue;
      // The words after the name of a <Macro> are its parameters.
      if (node.type === "section" && model.section(node).kind === "macro") {
        continue;
      }
      for (const argument of node.args) {
        if (argument.templated || !argument.value.includes("${")) continue;
        // Where each character of the value stands in the file. Worked out
        // once per argument, however many references it holds.
        const positions = once(() => valuePositions(argument, document.text));
        const rangeOf = (from: number, to: number): Range => {
          const places = positions();
          const start = places?.[from];
          const end = places?.[to];
          return start && end ? { start, end } : argument.range;
        };
        for (const reference of findConfigVariables(argument.value)) {
          // httpd keeps a name with ":" without a warning; mod_rewrite maps look like that.
          if (reference.hasColon) continue;
          const { name } = reference;
          if (model.defines.valueAt(name, node).state !== "no") continue;
          const written = `\${${name}}`;
          const kept = `the server keeps the text "${written}" in this value and warns AH00111`;
          const below = definesByName
            .get(name.toLowerCase())
            ?.find(
              (line) =>
                line.directive.range.start.offset > node.range.start.offset,
            );
          // The server also fills ${NAME} in from the environment it starts
          // with, which no file shows. So without a sign of a mistake the
          // finding is a note, and it says what to do when the name is set
          // there. Two signs make it a warning: a Define for the name further
          // down, and a Define for a name one or two letters away.
          let message: string;
          let certain = true;
          if (below) {
            message = `${written} is defined on line ${lineNumber(below.directive)}, below this line, and the server reads the file from the top. Here ${kept}, so move the Define line up.`;
          } else if (partial) {
            certain = false;
            message = `No Define line above gives ${written} a value in this file. Unless another file or the environment the server starts with sets it, ${kept}. Define it above this line or in the file that includes this one, or name it in ${KNOWN_DEFINES}.`;
          } else {
            const guess = suggest(name);
            if (guess) {
              message = `No Define line above gives ${written} a value. Did you mean \${${guess}}? Unless the environment the server starts with sets ${name}, ${kept}.`;
            } else if (!PLAIN_NAME.test(name)) {
              // A name of more than one word: no environment holds such a name.
              message = `No Define line above gives ${written} a value, so ${kept}.`;
            } else {
              certain = false;
              message = `No Define line above gives ${written} a value. Unless the environment the server starts with sets ${name}, ${kept}. Add "Define ${name} value" above this line, or name ${name} in ${KNOWN_DEFINES} if the environment sets it.`;
            }
          }
          report({
            at: rangeOf(reference.start, reference.end),
            message,
            ...(certain ? {} : { severity: "information" as const }),
          });
        }
      }
    }
  },
};

// invalid-value

/** One word that the server refuses. */
interface ValueFault {
  at: Argument | Directive;
  /** The part to underline and to replace, when that is not all of `at`. */
  range?: Range;
  /** What is wrong, as one sentence. */
  what: string;
  /** What to write instead, as one sentence. */
  advice: string;
  /** The text to put in place of the argument, when there is one good reading. */
  replacement?: string;
  /** Set when the replacement is likely, but not the only reading. */
  guess?: boolean;
  /** Lower than an error when the file alone cannot settle it. */
  severity?: Severity;
}

type ValueCheck = (directive: Directive, model: ConfigModel) => ValueFault[];

/**
 * A word that a build or deploy step fills in, such as `@ADDRESS@`,
 * `%IP%`, `<address>` or `BACKEND_IP`. What the server reads in its place
 * is not known.
 */
const PLACEHOLDER = /[@$%{}<>]|^__|^[A-Z][A-Z0-9]*_[A-Z0-9_]*$/;

/**
 * Marks of a template language, and `%NAME%`, in a value that may hold a "%"
 * of its own. `{%{name}` is no mark: it is a field after a brace, as in JSON.
 */
const FILLED_IN = /\{\{|\{%(?!\{)|<%|%[A-Z][A-Z0-9_]+%|@[A-Z][A-Z0-9_]*@/;

/** The same as `isSettled`, for a value that is a format or a pattern. */
const isPlainText = (arg: Argument | null | undefined): arg is Argument =>
  isKnown(arg) && arg.closed && arg.value !== "" && !FILLED_IN.test(arg.value);

/** True when the server certainly reads this very word. */
const isSettled = (arg: Argument | null | undefined): arg is Argument =>
  isKnown(arg) &&
  arg.closed &&
  arg.value !== "" &&
  !PLACEHOLDER.test(arg.value);

/** The one word of the list that is at most `limit` slips away; null when none is, or several are. */
function nearest(
  word: string,
  known: Iterable<string>,
  limit: number,
): string | null {
  const lower = word.toLowerCase();
  let best: string | null = null;
  let bestDistance = limit + 1;
  for (const candidate of known) {
    const distance = editDistance(lower, candidate.toLowerCase(), limit);
    if (distance > limit || distance > bestDistance) continue;
    best = distance === bestDistance ? null : candidate;
    bestDistance = distance;
  }
  return best;
}

const isGuess = (word: string, better: string): boolean =>
  editDistance(word.toLowerCase(), better, 1) > 1;

/** The same argument with another value, keeping its quotes. */
const inQuotesOf = (arg: Argument, value: string): string =>
  arg.quote === null ? value : arg.quote + value + arg.quote;

/** `"a"`, `"a" or "b"`, `"a", "b" or "c"`. */
function orWords(words: readonly string[]): string {
  const quoted = words.map((word) => `"${word}"`);
  return quoted.length < 2
    ? quoted.join("")
    : `${quoted.slice(0, -1).join(", ")} or ${quoted.at(-1)}`;
}

/** A directive that takes one word of a fixed list, in any letter case. */
function oneOf(
  words: readonly string[],
  meant: Readonly<Record<string, string>>,
): ValueCheck {
  return (directive) => {
    const [arg] = directive.args;
    if (directive.args.length !== 1 || !isSettled(arg)) return [];
    const lower = arg.value.toLowerCase();
    if (words.includes(lower)) return [];
    const better = meant[lower] ?? nearest(lower, words, 1);
    return [
      {
        at: arg,
        what: `${directive.name} takes ${orWords(words)}, not "${arg.value}".`,
        advice: better ? `Write "${better}".` : "Write one of these words.",
        ...(better ? { replacement: inQuotesOf(arg, better) } : {}),
      },
    ];
  };
}

// Addresses

const refusedAddress = (arg: Argument, advice: string): ValueFault => ({
  at: arg,
  what: `"${arg.value}" is not an address that the server can read.`,
  advice,
});

/**
 * The addresses after `Require ip`, and those of mod_remoteip, where a word
 * may be a host name too ("names") or has to be an address ("addresses").
 */
function subnetFaults(
  args: readonly Argument[],
  kind: "require" | "names" | "addresses",
): ValueFault[] {
  const takesNames = kind === "names";
  const faults: ValueFault[] = [];
  for (const arg of args) {
    if (!isSettled(arg)) continue;
    const { value } = arg;
    if (/[,\s]/.test(value)) {
      faults.push(
        refusedAddress(arg, "Write addresses with spaces between them."),
      );
    } else if (
      (takesNames ? /^[\d.]+-[\d.]+$/ : /^[\d.:a-f]+-[\d.:a-f]+$/i).test(value)
    ) {
      faults.push(
        refusedAddress(arg, 'Write a range with a mask, as in "10.0.0.0/24".'),
      );
    } else if (value.includes("*")) {
      faults.push(
        refusedAddress(arg, 'Write only the first numbers, as in "10.1".'),
      );
    } else if (value.startsWith("[")) {
      faults.push(refusedAddress(arg, "Leave out the brackets."));
    } else if (/^\d+(?:\.\d+){3}:\d+$/.test(value)) {
      faults.push(refusedAddress(arg, "Leave out the port."));
    } else if (!value.includes(":") && !/^[\d.]+(?:\/|$)/.test(value)) {
      if (takesNames) continue;
      faults.push(
        refusedAddress(
          arg,
          kind === "addresses"
            ? "Write the address in place of the name."
            : value.toLowerCase() === "localhost"
              ? 'Use "Require local" for the machine itself.'
              : 'Use "Require host" for a host name.',
        ),
      );
    } else {
      const advice = subnetFault(value);
      if (!advice) continue;
      // "all" is a word of Require. It means nothing to mod_remoteip.
      const noMask = kind !== "require" && /\/\s*\+?0+$/.test(value);
      faults.push(
        refusedAddress(arg, noMask ? "A mask of 0 is not allowed." : advice),
      );
    }
  }
  return faults;
}

/**
 * `Allow from` and `Deny from`. A word that is not made like an address is
 * a host name there, so only digits, dots and what follows a "/" can be wrong.
 */
const allowFrom: ValueCheck = (directive) => {
  const [from, ...clients] = directive.args;
  // A line with one word is a finding of wrong-argument-count.
  if (!from || clients.length === 0) return [];
  if (isSettled(from) && from.value.toLowerCase() !== "from") {
    return [
      {
        at: from,
        what: `The first word after ${directive.name} must be "from", not "${from.value}".`,
        advice: `Write "${directive.name} from", and then the clients.`,
        ...(nearest(from.value, ["from"], 1)
          ? { replacement: inQuotesOf(from, "from") }
          : {}),
      },
    ];
  }
  return clients.flatMap((arg) => {
    if (!isSettled(arg) || !/^[\d.]+(?:\/.*)?$/.test(arg.value)) return [];
    // ".5" and the like are the end of a host name.
    if (arg.value.startsWith(".")) return [];
    const advice = subnetFault(arg.value);
    return advice ? [refusedAddress(arg, advice)] : [];
  });
};

/** Directives that take networks and no host names. */
const networks: ValueCheck = ({ args, hashArgIndex }) =>
  subnetFaults(args.slice(0, hashArgIndex), "addresses");

/** `RemoteIPInternalProxy` and `RemoteIPTrustedProxy`. Whether a name is found is up to DNS. */
const remoteIpProxies: ValueCheck = ({ args, hashArgIndex }) =>
  subnetFaults(args.slice(0, hashArgIndex), "names");

/** True for a number that is no port. The server cuts off what does not fit 32 bits, so a longer one is not judged. */
const isNoPort = (digits: string): boolean => {
  const port = Number(digits);
  return port === 0 || (port > 65535 && port < 2 ** 31);
};

const PORT_RANGE = "A port is a number from 1 to 65535.";

/** `Listen`: the server wants the port as the last part of the first word. */
const listenPort: ValueCheck = (directive) => {
  const [arg, second] = directive.args;
  // `Listen PORT` and `Listen *:PORT` are examples that somebody fills in.
  if (!isSettled(arg) || /(?:^|:)[A-Z]{2,}$/.test(arg.value)) return [];
  if (directive.hashArgIndex === 0) return [];
  const { value } = arg;
  const digits = /(?:^|:)(\d+)$/.exec(value)?.[1];
  if (digits !== undefined) {
    if (value === `:${digits}`) {
      return [
        {
          at: arg,
          what: `"${value}" has no address before the colon.`,
          advice: `Write "${digits}" for every address.`,
          replacement: inQuotesOf(arg, digits),
        },
      ];
    }
    if (!isNoPort(digits)) return [];
    return [
      { at: arg, what: `"${digits}" is not a port.`, advice: PORT_RANGE },
    ];
  }
  const what = `Listen needs a port number at the end of its first word, and "${value}" has none.`;
  // `80;` and `80,`: the mark at the end belongs to another language.
  const marked = /^((?:.*:)?\d+)[;,]$/.exec(value)?.[1];
  if (marked !== undefined && !/[,;]/.test(marked)) {
    return [
      {
        at: arg,
        what,
        advice: `Write "${marked}".`,
        replacement: inQuotesOf(arg, marked),
        // `Listen 80, 443` was meant to open two ports.
        guess: second !== undefined,
      },
    ];
  }
  const several = /^\d+(?:,\d+)+$/.test(value);
  const bareAddress = /^(?:\*|localhost|\d+(?:\.\d+){3}|\[[\da-f:.]+\])$/i.test(
    value,
  );
  const port = /^\d+$/.test(second?.value ?? "") ? second!.value : null;
  return [
    {
      at: arg,
      what,
      advice: several
        ? "Write one Listen line for each port."
        : bareAddress
          ? `Add the port with a colon, as in "${value}:${port ?? "80"}".`
          : 'Write the port as in "Listen 8080", or an address and a port as in "Listen 192.0.2.1:8080".',
    },
  ];
};

/**
 * The addresses of a `<VirtualHost>` tag. A port that is not a number makes
 * the server drop the address, and it starts all the same. Only what it
 * refuses is a fault here.
 */
function virtualHostFaults(section: Section): ValueFault[] {
  return section.args.slice(0, section.hashArgIndex).flatMap((arg) => {
    if (!isSettled(arg)) return [];
    const digits = /^(?:(?:[^:]*|\[[^\]]*\]):)?(\d+)$/.exec(arg.value)?.[1];
    if (digits === undefined) return [];
    if (isNoPort(digits)) {
      return [
        { at: arg, what: `"${digits}" is not a port.`, advice: PORT_RANGE },
      ];
    }
    if (arg.value !== digits) return [];
    return [
      {
        at: arg,
        what: `<VirtualHost> needs an address, and "${digits}" is only a port.`,
        advice: `Write "*:${digits}" for every address.`,
        replacement: inQuotesOf(arg, `*:${digits}`),
        guess: true,
      },
    ];
  });
}

/** The operator and the version of an `<IfVersion>` tag. */
function ifVersionFaults(section: Section, model: ConfigModel): ValueFault[] {
  const [first, second] = section.args;
  const info = model.section(section);
  const test = info.kind === "conditional" ? info.version : null;
  if (!first || section.args.length > 2 || test?.valid !== false) return [];
  if (!section.args.every(isKnown)) return [];
  if (/^!?(?:==?|[<>]=?|~)$/.test(first.value)) {
    // A missing version is a tag without its second word.
    if (!second) return [];
    return [
      {
        at: second,
        what: `"${second.value}" is not a version.`,
        advice: 'Write one to three numbers with dots, such as "2.4.41".',
      },
    ];
  }
  const glued = /^(!?(?:==?|[<>]=?|~))(\d.*)$/.exec(first.value);
  if (!second) {
    return [
      {
        at: first,
        what: `"${first.value}" is not a version.`,
        advice: glued
          ? `Put a space after "${glued[1]}".`
          : 'Write one to three numbers with dots, such as "2.4.41".',
        ...(glued && first.quote === null
          ? { replacement: `${glued[1]} ${glued[2]}` }
          : {}),
      },
    ];
  }
  if (first.value === "!") {
    return [
      {
        at: first,
        what: "A lone ! is no comparison of <IfVersion>.",
        advice: 'Write it right before the comparison, as in "!>= 2.4".',
      },
    ];
  }
  const turned = { "=>": ">=", "=<": "<=" }[first.value];
  return [
    {
      at: first,
      what: `<IfVersion> knows no comparison "${first.value}".`,
      advice: turned
        ? `Write "${turned}".`
        : "The comparisons are =, >, >=, <, <= and ~, each with an optional ! before it.",
      ...(turned ? { replacement: inQuotesOf(first, turned) } : {}),
    },
  ];
}

// Providers

/** The providers of `Require` that the modules of the server distribution bring. */
const AUTHZ_PROVIDERS = [
  "all",
  "env",
  "method",
  "expr",
  "ip",
  "host",
  "forward-dns",
  "local",
  "user",
  "valid-user",
  "group",
  "file-owner",
  "file-group",
  "dbm-group",
  "dbm-file-group",
  "dbd-group",
  "dbd-login",
  "dbd-logout",
  "ldap-user",
  "ldap-group",
  "ldap-dn",
  "ldap-attribute",
  "ldap-filter",
  "ldap-search",
];

/** The providers of `AuthBasicProvider` and `AuthDigestProvider` in the server distribution. */
const AUTHN_PROVIDERS = ["anon", "dbd", "dbm", "file", "ldap", "socache"];

/** The names a file gives to providers of its own. */
function readOwnProviders(
  model: ConfigModel,
  kind: "authn" | "authz",
): Set<string | undefined> {
  const authz = kind === "authz";
  const names: (string | undefined)[] = [
    ...model
      .sectionsNamed(authz ? "AuthzProviderAlias" : "AuthnProviderAlias")
      .map((section) => section.args[1]?.value),
    ...model
      .directives(
        ...(authz
          ? ["LuaAuthzProvider", "PerlAddAuthzProvider"]
          : ["PerlAddAuthnProvider"]),
      )
      .map((directive) => directive.args[0]?.value),
  ];
  return new Set(names);
}

const PROVIDERS_OF = new WeakMap<
  ConfigModel,
  Map<string, Set<string | undefined>>
>();

/** The same, read once per file. */
function ownProviders(
  model: ConfigModel,
  kind: "authn" | "authz",
): Set<string | undefined> {
  let known = PROVIDERS_OF.get(model);
  if (!known) PROVIDERS_OF.set(model, (known = new Map()));
  let names = known.get(kind);
  if (!names) known.set(kind, (names = readOwnProviders(model, kind)));
  return names;
}

/**
 * The fault of a provider name that is a known one with a slip in it. Any
 * other unknown name may come from a module that is not part of the server
 * distribution, so nothing is said about it. A name of three letters is too
 * close to other short names: only its letter case is judged, and whether it
 * is a longer name with its last letter missing, as in "fil".
 */
function providerFault(
  arg: Argument,
  kind: "authn" | "authz",
  model: ConfigModel,
): ValueFault | null {
  const { value } = arg;
  const known = kind === "authz" ? AUTHZ_PROVIDERS : AUTHN_PROVIDERS;
  if (known.includes(value)) return null;
  const lower = value.toLowerCase();
  const sameLetters = known.includes(lower);
  // "ldap1" and "file2" are names people give to a provider alias.
  if (!sameLetters && (/\d/.test(value) || value.length < 3)) return null;
  const better = sameLetters
    ? lower
    : nearest(
        value,
        known.filter(
          (name) =>
            name.length > 3 && (value.length > 3 || name.startsWith(lower)),
        ),
        1,
      );
  if (!better || ownProviders(model, kind).has(value)) return null;
  const partial = isPartial(model);
  const section =
    kind === "authz" ? "<AuthzProviderAlias>" : "<AuthnProviderAlias>";
  return {
    at: arg,
    what: sameLetters
      ? `The names of providers are case-sensitive, and none is called "${value}".`
      : `No module of the server brings a provider called "${value}".`,
    advice: partial
      ? `Write "${better}", unless ${section} in another file defines "${value}".`
      : `Write "${better}".`,
    replacement: inQuotesOf(arg, better),
    ...(partial ? { severity: "warning" as const } : {}),
  };
}

const providerList: ValueCheck = (directive, model) =>
  directive.args
    .filter(isSettled)
    .map((arg) => providerFault(arg, "authn", model))
    .filter((fault) => fault !== null);

/** The methods the server knows without a `RegisterHttpMethod` line. */
const METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "OPTIONS",
  "TRACE",
  "CONNECT",
  "PROPFIND",
  "PROPPATCH",
  "MKCOL",
  "COPY",
  "MOVE",
  "LOCK",
  "UNLOCK",
  "REPORT",
  "VERSION-CONTROL",
  "CHECKOUT",
  "UNCHECKOUT",
  "CHECKIN",
  "UPDATE",
  "LABEL",
  "MKWORKSPACE",
  "MKACTIVITY",
  "BASELINE-CONTROL",
  "MERGE",
]);

/**
 * The methods after `Require method`. A method that is like none of the
 * known ones may be brought by a module, so nothing is said about it.
 */
function methodFaults(
  args: readonly Argument[],
  model: ConfigModel,
): ValueFault[] {
  const partial = isPartial(model);
  let registered: Set<string> | undefined;
  return args.flatMap((arg): ValueFault[] => {
    if (!isSettled(arg) || METHODS.has(arg.value)) return [];
    const { value } = arg;
    if (/^[A-Z]+(?:,[A-Z]*)+$/i.test(value)) {
      return [
        {
          at: arg,
          what: `The server reads "${value}" as the name of one method.`,
          advice: "Write the methods with spaces between them.",
        },
      ];
    }
    const upper = value.toUpperCase();
    if (METHODS.has(upper)) {
      return [
        {
          at: arg,
          what: `Method names are case-sensitive, and the server knows no method "${value}".`,
          advice: `Write "${upper}".`,
          replacement: inQuotesOf(arg, upper),
        },
      ];
    }
    registered ??= new Set(
      model
        .everyDirective("RegisterHttpMethod")
        .flatMap((directive) => directive.args.map((name) => name.value)),
    );
    const better = nearest(value, METHODS, 1);
    // TRACK is a method of another server, not a slip of TRACE.
    if (!better || upper === "TRACK" || registered.has(value)) return [];
    return [
      {
        at: arg,
        what: `The server knows no method "${value}".`,
        advice: partial
          ? `Write "${better}", unless RegisterHttpMethod in another file names "${value}".`
          : `Write "${better}".`,
        replacement: inQuotesOf(arg, better),
        ...(partial ? { severity: "warning" as const } : {}),
      },
    ];
  });
}

/** An address, or the first numbers of one, where the name of a provider belongs. */
const ADDRESS_LIKE =
  /^(?:\d{1,3}(?:\.\d{1,3}){1,3}\.?(?:\/[\d.]+)?|(?=[^:]*:[^:]*:)[\da-f:.]+(?:\/\d+)?)$/i;

/**
 * A `Require` line whose first word is no provider, but whose words show
 * together what was meant: `granted all`, `valid user`, `10.0.0.0/8`.
 */
function requireShapeFault(
  provider: Argument,
  args: readonly Argument[],
  model: ConfigModel,
): ValueFault | null {
  const name = provider.value;
  const lower = name.toLowerCase();
  if (AUTHZ_PROVIDERS.includes(lower)) return null;
  if (ownProviders(model, "authz").has(name)) return null;
  const what = `Require needs a provider name first, and "${name}" is none.`;
  if (ADDRESS_LIKE.test(name)) {
    return {
      at: provider,
      what,
      advice: `Write "ip ${name}".`,
      replacement: `ip ${inQuotesOf(provider, name)}`,
    };
  }
  const [first, second] = args;
  if (second || (first && !isSettled(first))) return null;
  const next = first?.value.toLowerCase();
  const both: Range | undefined = first && {
    start: provider.range.start,
    end: first.range.end,
  };
  if (lower === "granted" || lower === "denied") {
    if (first && next !== "all") return null;
    return {
      at: provider,
      ...(both ? { range: both } : {}),
      what,
      advice: `Write "all ${lower}".`,
      replacement: `all ${lower}`,
    };
  }
  if (lower === "valid" && next === "user") {
    return {
      at: provider,
      range: both!,
      what,
      advice: 'Write "valid-user", with a hyphen.',
      replacement: "valid-user",
    };
  }
  const meansAll =
    lower === "any" || (name.length < 5 && nearest(lower, ["all"], 1) !== null);
  if (meansAll && (next === "granted" || next === "denied")) {
    const partial = isPartial(model);
    return {
      at: provider,
      what,
      advice: partial
        ? `Write "all ${next}", unless <AuthzProviderAlias> in another file defines "${name}".`
        : `Write "all ${next}".`,
      replacement: "all",
      ...(partial ? { severity: "warning" as const } : {}),
    };
  }
  return null;
}

/**
 * `Require not ...` in a place where one line that matches is enough. The
 * server refuses it there: it could never let anyone in.
 */
function negatedRequireFault(
  directive: Directive,
  model: ConfigModel,
): ValueFault | null {
  const where = model.context(directive);
  // Outside of every section of a server config, the line may be in a file
  // that is included inside a <RequireAll>.
  if (where.scope === null && model.fileKind !== "htaccess") return null;
  if (where.providerAlias) return null;
  const around = where.requireContainers[0]?.which;
  if (around === "RequireAll") return null;
  return {
    at: directive,
    what:
      around === "RequireNone"
        ? 'The server takes no "Require not" inside <RequireNone>, which turns its lines around already.'
        : 'A "Require not" line cannot let anyone in, so the server does not take it where one matching line is enough.',
    advice:
      around === "RequireNone"
        ? 'Remove the "not", or use <RequireAll>.'
        : 'Put it in <RequireAll> together with a line that allows, such as "Require all granted".',
  };
}

const requireWords: ValueCheck = (directive, model) => {
  const line = model.require(directive);
  const provider = line?.providerArg;
  if (!line || !isSettled(provider)) return [];
  // The words from a "#" on are a comment that the server does not know as
  // one. hash-not-a-comment reports them.
  if (directive.hashArgIndex !== undefined) return [];
  const name = provider.value;
  const shape = requireShapeFault(provider, line.args, model);
  if (shape) return [shape];
  const fault = providerFault(provider, "authz", model);
  if (fault) return [fault];
  if (name === "ip") {
    return line.args.length > 0
      ? subnetFaults(line.args, "require")
      : [
          {
            at: provider,
            what: '"Require ip" needs at least one address after it.',
            advice: "Add the address, or remove the line.",
          },
        ];
  }
  if (name === "method") return methodFaults(line.args, model);
  if (name !== "all") return [];
  const [word, extra] = line.args;
  if (!word) {
    return [
      {
        at: provider,
        what: '"Require all" needs "granted" or "denied" after it.',
        advice: "Write one of the two.",
      },
    ];
  }
  if (!isSettled(word) || (extra && !isSettled(extra))) return [];
  const words = ["granted", "denied"];
  const right = words.includes(word.value.toLowerCase());
  if (extra) {
    return [
      {
        at: extra,
        what: `"Require all" takes one word, "granted" or "denied", and "${extra.value}" is one too many.`,
        advice: "Remove it, or give it a Require line of its own.",
      },
    ];
  }
  if (right) {
    // The server compares the rest of the line as it is written.
    return word.quote === null
      ? []
      : [
          {
            at: word,
            what: `"Require all" takes its word without quotes only.`,
            advice: `Write ${word.value}.`,
            replacement: word.value,
          },
        ];
  }
  const meant: Readonly<Record<string, string>> = {
    allow: "granted",
    allowed: "granted",
    grant: "granted",
    deny: "denied",
  };
  const lower = word.value.toLowerCase();
  const better = meant[lower] ?? nearest(lower, words, 2);
  return [
    {
      at: word,
      what: `"Require all" takes "granted" or "denied", not "${word.value}".`,
      advice: better ? `Write "${better}".` : "Write one of the two.",
      ...(better ? { replacement: better } : {}),
    },
  ];
};

const requireValues: ValueCheck = (directive, model) => {
  const faults = requireWords(directive, model);
  // A word the server does not know is the first thing to repair.
  if (faults.length > 0) return faults;
  const line = model.require(directive);
  if (!line?.negated || !isSettled(line.providerArg)) return [];
  if (directive.hashArgIndex !== undefined) return [];
  const misplaced = negatedRequireFault(directive, model);
  return misplaced ? [misplaced] : [];
};

// TLS

const PROTOCOLS = ["all", "SSLv2", "SSLv3", "TLSv1", "TLSv1.1", "TLSv1.2"];

/** The protocol a word stands for, when it is `SSLProtocol`'s name for it in another spelling. */
function protocolMeant(word: string): string | null {
  const lower = word.toLowerCase();
  const known = [...PROTOCOLS, "TLSv1.3"].find(
    (name) => name.toLowerCase() === lower,
  );
  if (known) return known;
  // TLSv1.0, TLS1.2, TLSv1_2, TLSv12, TLS-1.2
  const match = /^tls[ _-]?v?1(?:[._]?([0-3]))?$/.exec(lower);
  if (!match) return null;
  return match[1] === undefined || match[1] === "0"
    ? "TLSv1"
    : `TLSv1.${match[1]}`;
}

/**
 * `SSLProtocol` and `SSLProxyProtocol`. Whether SSLv3 and TLSv1.3 are there
 * depends on the TLS library, so nothing is said about these two.
 */
const protocolList: ValueCheck = (directive) => {
  const faults: ValueFault[] = [];
  for (const arg of directive.args) {
    // From a "#" on, hash-not-a-comment has the line.
    if (arg.quote === null && arg.value.startsWith("#")) break;
    if (!isSettled(arg)) continue;
    const parts = arg.value.split(/[,\s]+/).filter((part) => part !== "");
    const better = parts.map((part) => {
      const sign = /^[+-]/.exec(part)?.[0] ?? "";
      const name = protocolMeant(part.slice(sign.length));
      return name === null ? null : sign + name;
    });
    const whole = parts.length === 1 && parts[0] === arg.value;
    if (whole && better[0]?.toLowerCase() === arg.value.toLowerCase()) {
      if (/^\+?sslv2$/i.test(arg.value)) {
        faults.push({
          at: arg,
          what: `The server no longer has SSLv2, so it does not take "${arg.value}".`,
          advice: "Remove it.",
        });
      }
      continue;
    }
    const text = better.includes(null) ? null : better.join(" ");
    const several = parts.length > 1 || !whole;
    faults.push({
      at: arg,
      what:
        several && text
          ? `Protocols are separated by spaces, and the server reads "${arg.value}" as one name.`
          : `"${arg.value}" is not a protocol that ${directive.name} knows.`,
      advice: text
        ? `Write ${text === "" ? "a protocol" : text}.`
        : "The names are all, SSLv3, TLSv1, TLSv1.1, TLSv1.2 and TLSv1.3.",
      ...(text ? { replacement: text } : {}),
    });
  }
  return faults;
};

const VERIFY_WORDS = ["none", "optional", "require", "optional_no_ca"];

/** `SSLVerifyClient` and `SSLProxyVerify`. "on" and "off" are not in the manual, but the server takes them. */
const verifyLevel: ValueCheck = (directive, model) => {
  const value = directive.args[0]?.value.toLowerCase();
  if (value === "on" || value === "off") return [];
  return oneOf(VERIFY_WORDS, {
    required: "require",
    "optional-no-ca": "optional_no_ca",
    yes: "require",
    no: "none",
  })(directive, model);
};

// Status codes and redirects

/**
 * True for a status code that `ErrorDocument` takes in 2.4.67, which was
 * tried for each number from 100 to 599. 418 and 425 are refused there, but
 * they are real codes that a later release may add, so they pass here.
 */
const isStatusCode = (code: number): boolean =>
  (code >= 100 && code <= 102) ||
  (code >= 200 && code <= 208) ||
  code === 226 ||
  (code >= 300 && code <= 308 && code !== 306) ||
  (code >= 400 && code <= 431 && ![419, 420, 427, 430].includes(code)) ||
  code === 451 ||
  (code >= 500 && code <= 511 && code !== 509);

const errorDocumentCode: ValueCheck = (directive) => {
  const [arg, page] = directive.args;
  if (directive.args.length !== 2 || !isSettled(arg)) return [];
  // The server reads the digits at the start and drops the rest: "404x" is 404.
  const code = Number.parseInt(arg.value, 10);
  if (isStatusCode(code)) return [];
  const swapped = page !== undefined && /^\d{3}$/.test(page.value);
  return [
    {
      at: arg,
      what: `"${arg.value}" is not a status code that ErrorDocument knows.`,
      advice: swapped
        ? "The code comes first, then the page."
        : "Write a code with three digits, such as 404.",
    },
  ];
};

const REDIRECT_WORDS: Readonly<Record<string, number>> = {
  permanent: 301,
  temp: 302,
  seeother: 303,
  gone: 410,
};

/** The status a first word of `Redirect` stands for; null when it is no status. */
function redirectStatus(word: string): number | null {
  if (/^\d/.test(word)) return Number.parseInt(word, 10);
  return REDIRECT_WORDS[word.toLowerCase()] ?? null;
}

const HOST_LIKE = /^[\w-]+(?:\.[\w-]+)+(?:\/|$)/;

const redirectValues: ValueCheck = (directive, model) => {
  const { args } = directive;
  const match = directive.name.toLowerCase() === "redirectmatch";
  const plain = directive.name.toLowerCase() === "redirect";
  const [first] = args;
  if (!isKnown(first) || args.length > 3) return [];
  const status = plain || match ? redirectStatus(first.value) : null;
  const target = args.at(-1)!;
  if (args.length === 3) {
    if (!plain && !match) return [];
    if (status === null) {
      if (!isSettled(first)) return [];
      const better = nearest(first.value, Object.keys(REDIRECT_WORDS), 2);
      return [
        {
          at: first,
          what: `"${first.value}" is not a status that ${directive.name} knows, and with three words the first must be one.`,
          advice: better
            ? `Write "${better}".`
            : "Write permanent, temp, seeother, gone or a number, or put quotes around a path with a space in it.",
          ...(better
            ? {
                replacement: inQuotesOf(first, better),
                guess: isGuess(first.value, better),
              }
            : {}),
        },
      ];
    }
    if (status < 300 || status > 399) {
      return [
        {
          at: target,
          what: `${directive.name} takes no target with the status "${first.value}", which is not a redirect.`,
          advice: "Remove the target, or use a status from 300 to 399.",
        },
      ];
    }
  } else if (
    args.length === 2 ? status !== null : plain && first.value !== ""
  ) {
    // One word, or a status and one word: a target inside a section, and a
    // path without a target outside of one.
    const perDirectory =
      model.fileKind === "htaccess" || model.context(directive).perDirectory;
    const settled = match ? args.every(isKnown) : args.every(isSettled);
    if (perDirectory || !settled) return [];
    const code = status ?? 302;
    if (code < 300 || code > 399) return [];
    const isUrl = URL_SCHEME.test(target.value);
    return [
      {
        at: target,
        what: `${directive.name} needs ${match ? "a pattern" : "a URL path"} and a target here, and this line has only one of the two.`,
        advice: isUrl
          ? `To redirect every request, write "/" before the target.`
          : "Add the target.",
        ...(isUrl && plain
          ? {
              replacement: `/ ${inQuotesOf(target, target.value)}`,
              guess: true,
            }
          : {}),
      },
    ];
  } else if (args.length === 1) {
    return [];
  }
  // RedirectMatch does not look at its target.
  if (match || !isSettled(target)) return [];
  if (/^(?:\/|[A-Za-z0-9+.-]+:)/.test(target.value)) return [];
  return [
    {
      at: target,
      what: `The target "${target.value}" is neither a path that starts with "/" nor a URL.`,
      advice: HOST_LIKE.test(target.value)
        ? `Write "https://${target.value}".`
        : "Write the whole target, and put quotes around a path or a target with a space in it.",
    },
  ];
};

// Proxy parameters

/** The settings of one backend server, as `ProxyPass` and `BalancerMember` take them. */
const WORKER_KEYS = [
  "min",
  "max",
  "smax",
  "acquire",
  "timeout",
  "connectiontimeout",
  "iobuffersize",
  "receivebuffersize",
  "responsefieldsize",
  "keepalive",
  "disablereuse",
  "enablereuse",
  "addressttl",
  "route",
  "redirect",
  "status",
  "retry",
  "ttl",
  "ping",
  "lbset",
  "loadfactor",
  "flushpackets",
  "flushwait",
  "flusher",
  "upgrade",
  "secret",
  "mapping",
  "hcinterval",
  "hcpasses",
  "hcfails",
  "hcmethod",
  "hcuri",
  "hcexpr",
  "hctemplate",
];

/** The settings of a balancer. `timeout` is in both lists. */
const BALANCER_KEYS = [
  "stickysession",
  "stickysessionsep",
  "nofailover",
  "timeout",
  "maxattempts",
  "lbmethod",
  "scolonpathdelim",
  "failonstatus",
  "failontimeout",
  "nonce",
  "growth",
  "forcerecovery",
];

const PROXY_KEYS = [...new Set([...WORKER_KEYS, ...BALANCER_KEYS])];

/** The words of `ProxyPass` that stand alone. */
const PROXY_WORDS = ["nocanon", "interpolate", "noquery"];

const ON_OFF_KEYS: ReadonlySet<string> = new Set([
  "keepalive",
  "disablereuse",
  "enablereuse",
  "nofailover",
  "scolonpathdelim",
  "failontimeout",
  "forcerecovery",
]);

const LB_METHODS = ["byrequests", "bytraffic", "bybusyness", "heartbeat"];

/** What the parameters of a line are for; null when that is not known. */
type ProxyKind = "worker" | "balancer" | null;

const kindOfUrl = (url: string | null): ProxyKind =>
  url === null || PLACEHOLDER.test(url)
    ? null
    : /^balancer:/i.test(url)
      ? "balancer"
      : "worker";

/** The fault of the value of a known key, with the value to write when one is clear. */
function proxyValueFault(
  key: string,
  value: string,
): { takes: string; better: string | null } | null {
  const lower = value.toLowerCase();
  if (ON_OFF_KEYS.has(key) || key === "flushpackets") {
    const auto = key === "flushpackets";
    if (/^(?:on|off)$/.test(lower) || (auto && lower === "auto")) return null;
    const better = /^(?:yes|true|1|enabled?)$/.test(lower)
      ? "On"
      : /^(?:no|false|0|disabled?)$/.test(lower)
        ? "Off"
        : null;
    return { takes: auto ? "On, Off or Auto" : "On or Off", better };
  }
  if (key === "timeout" || key === "ttl") {
    // The server reads the whole seconds at the start: "0.5" is 0.
    return Number.parseInt(value, 10) >= 1
      ? null
      : { takes: "a time of at least one second", better: null };
  }
  if (key === "loadfactor") {
    const factor = Number.parseFloat(value);
    return factor >= 1 && factor <= 100
      ? null
      : { takes: "a number from 1 to 100", better: null };
  }
  if (key === "lbmethod") {
    if (LB_METHODS.includes(value)) return null;
    // Another module may bring a method of its own, so only a slip counts.
    const better = nearest(value, LB_METHODS, 2);
    return better ? { takes: orWords(LB_METHODS), better } : null;
  }
  return null;
}

/** Checks the `key=value` words of a proxy line. */
function proxyParameterFaults(
  directive: Directive,
  words: readonly Argument[],
  kind: ProxyKind,
): ValueFault[] {
  const isPass = /^proxypass/i.test(directive.name);
  const faults: ValueFault[] = [];
  for (const arg of words) {
    if (arg.quote === null && arg.value.startsWith("#")) break;
    if (!isKnown(arg) || !arg.closed) continue;
    const equals = arg.value.indexOf("=");
    const key = (equals === -1 ? arg.value : arg.value.slice(0, equals)).trim();
    const lower = key.toLowerCase();
    if (key === "" || PLACEHOLDER.test(key)) continue;
    if (PROXY_WORDS.includes(lower) && isPass) {
      if (equals !== -1) {
        faults.push({
          at: arg,
          what: `"${key}" is a word of its own and takes no value.`,
          advice: `Write "${key}".`,
        });
      }
      continue;
    }
    const known = PROXY_KEYS.includes(lower);
    if (equals === -1) {
      if (!known) {
        // The server stops at the first of these. One more is often the rest
        // of the same slip, as in "retry = 5".
        if (faults.length > 0) continue;
        faults.push({
          at: arg,
          what: `"${key}" is no setting of ${directive.name}: a setting has the form key=value.`,
          advice: "Remove it, or write it as key=value.",
        });
        continue;
      }
      faults.push({
        at: arg,
        what: `"${key}" needs a value after it, with "=" and no spaces.`,
        advice: `Write "${key}=" and the value as one word.`,
      });
      continue;
    }
    const value = arg.value.slice(equals + 1);
    if (!known) {
      const better =
        lower === "connecttimeout"
          ? "connectiontimeout"
          : lower === "retries" && kind !== "balancer"
            ? "retry"
            : nearest(
                lower,
                kind === "worker"
                  ? WORKER_KEYS
                  : kind === "balancer"
                    ? BALANCER_KEYS
                    : PROXY_KEYS,
                lower.length >= 8 ? 2 : lower.length >= 5 ? 1 : 0,
              );
      // A key that is like no other may be one of a later release.
      if (!better) continue;
      faults.push({
        at: arg,
        what: `${directive.name} has no parameter "${key}".`,
        advice: `Write "${better}=${value}".`,
        replacement: inQuotesOf(arg, `${better}=${value}`),
        guess: isGuess(lower, better),
      });
      continue;
    }
    if (kind === "worker" && !WORKER_KEYS.includes(lower)) {
      faults.push({
        at: arg,
        what: `"${key}" is a setting of a balancer, and this line is about one backend server.`,
        advice: `Set it for the balancer, as in "ProxySet ${arg.value}" inside its <Proxy> section, or remove it.`,
      });
      continue;
    }
    if (kind === "balancer" && !BALANCER_KEYS.includes(lower)) {
      faults.push({
        at: arg,
        what: `"${key}" is a setting of one backend server, and this line is about a balancer.`,
        advice: "Put it on the BalancerMember lines.",
      });
      continue;
    }
    if (PLACEHOLDER.test(value)) continue;
    const fault = proxyValueFault(lower, value);
    if (!fault) continue;
    faults.push({
      at: arg,
      what: `"${key}" takes ${fault.takes}, not "${value}".`,
      advice: fault.better
        ? `Write "${key}=${fault.better}".`
        : "Write such a value, or remove the parameter.",
      ...(fault.better
        ? {
            replacement: inQuotesOf(arg, `${key}=${fault.better}`),
            guess: lower === "lbmethod" && isGuess(value, fault.better),
          }
        : {}),
    });
  }
  return faults;
}

/** `localhost:3000/`, `backend`, `[::1]:80/`: a host, with a port and a path or without. */
const BARE_HOST =
  /^(?:\[[\da-f:.]+\]|[a-z\d](?:[a-z\d.-]*[a-z\d])?)(?::\d+)?(?:\/.*)?$/i;

/**
 * The backend of a proxy line has to be a full URL. Measured with
 * `httpd -t` 2.4.67. Only the slips with a clear reading are reported.
 */
function proxyTargetFault(
  directive: Directive,
  url: Argument,
): ValueFault | null {
  // In ProxyPassMatch, $1 stands for a group of the pattern.
  if (!isKnown(url) || !url.closed) return null;
  const { value } = url;
  if (PLACEHOLDER.test(value.replace(/\$\d/g, ""))) return null;
  const word = value.split("=", 1)[0]!.toLowerCase();
  if (
    value.includes("=") ? PROXY_KEYS.includes(word) : PROXY_WORDS.includes(word)
  ) {
    return {
      at: url,
      what: `${directive.name} has no backend URL in front of "${value}".`,
      advice: 'Write the URL first, as in "http://127.0.0.1:8080/".',
    };
  }
  if (/^\/(?!\/)/.test(value)) {
    return {
      at: url,
      what: `"${value}" is a path, and ${directive.name} needs the full URL of the backend.`,
      advice:
        'Write it with a scheme and a host, as in "http://127.0.0.1:8080/".',
    };
  }
  if (/^unix:[^|]*\|?$/i.test(value)) {
    const slash = directive.args[0]!.value.endsWith("/") ? "/" : "";
    return {
      at: url,
      what: `"${value}" names a socket and no backend URL.`,
      advice: `Write the URL after it, as in "${value.replace("|", "")}|http://localhost${slash}".`,
    };
  }
  const noSlash = /^(https?|wss?|ajp|fcgi|scgi|uwsgi|h2c?):([^/].*)$/i.exec(
    value,
  );
  if (noSlash && !BARE_HOST.test(value) && BARE_HOST.test(noSlash[2]!)) {
    const full = `${noSlash[1]}://${noSlash[2]}`;
    return {
      at: url,
      what: `"${value}" has no "//" after the scheme.`,
      advice: `Write "${full}".`,
      replacement: inQuotesOf(url, full),
    };
  }
  const oneSlash = /^(https?|wss?|ajp|fcgi|scgi|uwsgi|h2c?):\/([^/].*)$/i.exec(
    value,
  );
  const better = oneSlash
    ? `${oneSlash[1]}://${oneSlash[2]}`
    : BARE_HOST.test(value)
      ? `http://${value}`
      : null;
  if (better === null) return null;
  return {
    at: url,
    what: oneSlash
      ? `"${value}" has only one slash after the scheme.`
      : `"${value}" is no full URL: the scheme is missing.`,
    advice: oneSlash
      ? `Write "${better}".`
      : `Write "${better}", or another scheme if the backend does not speak HTTP.`,
    replacement: inQuotesOf(url, better),
    guess: oneSlash === null,
  };
}

const proxyPassParameters: ValueCheck = (directive, model) => {
  const { args } = directive;
  const { perDirectory } = model.context(directive);
  let index = perDirectory ? 0 : 1;
  if (args[0]?.value === "~") index++;
  const url = args[index];
  // "ProxyPass /path !" proxies nothing, and the server skips the rest.
  if (!url || url.value === "!") return [];
  const kind = kindOfUrl(model.finalValue(url, directive));
  const words = args.slice(index + 1);
  const next = words[0]?.value;
  if (
    perDirectory &&
    next !== undefined &&
    !next.includes("=") &&
    !PROXY_WORDS.includes(next.toLowerCase()) &&
    !PROXY_KEYS.includes(next.toLowerCase())
  ) {
    // directive-not-allowed-here reports this word, or the path before it.
    if (/^[/^]/.test(url.value)) return [];
    words.shift();
  }
  const target = proxyTargetFault(directive, url);
  return [
    ...(target ? [target] : []),
    ...proxyParameterFaults(directive, words, kind),
  ];
};

const isSetting = (arg: Argument): boolean =>
  arg.value.includes("=") &&
  PROXY_KEYS.includes(arg.value.split("=", 1)[0]!.toLowerCase());

const balancerMember: ValueCheck = (directive, model) => {
  const { args } = directive;
  // The settings may also stand before the URL.
  const names = args.filter((arg) => !isSetting(arg));
  const [first] = names;
  if (!first) return [];
  const name = model.finalValue(first, directive);
  const named = name !== null && /^balancer:/i.test(name);
  const others = named ? names.slice(1) : names;
  const url = others.find((arg) => arg.value.includes("://")) ?? others[0];
  const faults = proxyParameterFaults(
    directive,
    args.filter((arg) => arg !== url && !(named && arg === first)),
    "worker",
  );
  // In a part of a configuration the line may be meant for the <Proxy>
  // section of the file that includes this one.
  const where = model.context(directive);
  const outside =
    !where.inProxy &&
    !where.perDirectory &&
    !isPartial(model) &&
    name !== null &&
    !named &&
    !PLACEHOLDER.test(name);
  const target = url && !outside ? proxyTargetFault(directive, url) : null;
  if (target) faults.unshift(target);
  if (outside) {
    faults.unshift({
      at: directive,
      what: "Outside a <Proxy> section BalancerMember must name its balancer first.",
      advice: `Move the line into the <Proxy "balancer://..."> section, or write "BalancerMember balancer://name ${first.value}".`,
    });
  }
  return faults;
};

/** The section a `ProxySet` line sets something for: the nearest `<Proxy>` or `<ProxyMatch>` around it. */
function proxySectionOf(directive: Directive): Section | null {
  for (let node = directive.parent; node; node = node.parent) {
    if (/^proxy(?:match)?$/i.test(node.name)) return node;
  }
  return null;
}

const proxySetParameters: ValueCheck = (directive, model) => {
  const section = proxySectionOf(directive);
  // Outside a <Proxy> section the URL comes first.
  const url = section ? section.args[0] : directive.args[0];
  if (!url) return [];
  const value = model.finalValue(url, section ?? directive);
  // A pattern can stand for both kinds.
  const certain = value !== null && /^[a-z][a-z0-9+.-]*:/i.test(value);
  const words = section ? directive.args : directive.args.slice(1);
  return proxyParameterFaults(
    directive,
    words,
    certain ? kindOfUrl(value) : null,
  );
};

const HEADER_ACTIONS = [
  "set",
  "setifempty",
  "add",
  "append",
  "merge",
  "unset",
  "edit",
  "edit*",
];
/** The actions that only `Header` has, not `RequestHeader`. */
const RESPONSE_ACTIONS = ["echo", "note"];
/** Words people write for an action of another name. */
const HEADER_ACTION_MEANT: Readonly<Record<string, string>> = {
  remove: "unset",
  delete: "unset",
  replace: "edit",
};

/** The first word of a `Header` line after `always`: what to do with the header. */
const headerAction: ValueCheck = (directive) => {
  const response = directive.name.toLowerCase() === "header";
  const [first, second] = directive.args;
  const condition = /^(?:always|onsuccess)$/i;
  const arg = response && condition.test(first?.value ?? "") ? second : first;
  if (!isSettled(arg)) return [];
  const words = response
    ? [...HEADER_ACTIONS, ...RESPONSE_ACTIONS]
    : HEADER_ACTIONS;
  const isAction = (word: string): boolean =>
    words.includes(word.toLowerCase());
  if (isAction(arg.value)) return [];
  if (!response && condition.test(arg.value)) {
    return [
      {
        at: arg,
        what: `RequestHeader does not know the word "${arg.value}". Only Header takes it.`,
        advice: "Remove the word.",
      },
    ];
  }
  // "Header alway set X-A b": the word before the action is the wrong one.
  const before =
    response && arg === first && isAction(second?.value ?? "")
      ? nearest(arg.value, ["always", "onsuccess"], 2)
      : null;
  const meant = HEADER_ACTION_MEANT[arg.value.toLowerCase()];
  const better = before ?? meant ?? nearest(arg.value, words, 1);
  return [
    {
      at: arg,
      what: `"${arg.value}" is not an action of ${directive.name}.`,
      advice: better ? `Write "${better}".` : `Write ${orWords(words)}.`,
      ...(better ? { replacement: inQuotesOf(arg, better) } : {}),
      guess: meant !== undefined && before === null,
    },
  ];
};

// Formats

/** What may follow a "%" in one kind of format. Each letter was tried with httpd 2.4.67. */
interface FormatSyntax {
  /** The format as the start of a sentence. */
  name: string;
  letters: string;
  /** Fields of more than one letter. */
  long?: RegExp;
  /** Characters that may stand between the "%" and the letter, next to `{name}`. */
  modifiers?: RegExp;
  /** A backslash takes the meaning from the character after it. */
  escapes?: boolean;
  /** `% ` with nothing between is a mark of its own. */
  space?: boolean;
  /** A "%" as the last character stands for itself. */
  lastPercent?: boolean;
  /** Other modules can add letters. */
  open?: boolean;
  /** What to write for a name in braces without its letter: `rest` is what follows the "}". */
  forName: (field: string, rest: string) => string;
}

const ACCESS_LOG: FormatSyntax = {
  name: "A log format",
  letters: "abcefhiklmnopqrstuvxABCDHILOPRSTUVX",
  long: /^\^(?:ti|to|FB)/,
  modifiers: /[!<>\d,]/,
  open: true,
  forName: (field, rest) =>
    `Write "${field}i${rest}" for a request header, "${field}o${rest}" for a response header or "${field}e${rest}" for a variable.`,
};

const ERROR_LOG: FormatSyntax = {
  name: "An error log format",
  letters: "aeiklmntvAEFLMPTV",
  modifiers: /[-+\d]/,
  escapes: true,
  space: true,
  open: true,
  forName: (field, rest) =>
    `Write "${field}i${rest}" for a request header or "${field}e${rest}" for a variable.`,
};

const HEADER_FORMAT: FormatSyntax = {
  name: "A header value",
  letters: "beilstD",
  lastPercent: true,
  forName: (field, rest) =>
    `Write "${field}e${rest}" for a variable, or "${field}s${rest}" for a variable of mod_ssl.`,
};

const PLAIN_PERCENT = 'Write "%%" for a plain percent sign.';

/** Text for a message, cut when it is long. */
const short = (text: string): string =>
  text.length > 60 ? `${text.slice(0, 57)}...` : text;

/** The first field of a format that the server cannot read, and whether the format has a field `%M`. */
function readFormat(
  arg: Argument,
  syntax: FormatSyntax,
  model: ConfigModel,
): { fault: ValueFault | null; message: boolean } {
  const { value } = arg;
  let message = false;
  let i = 0;
  while (i < value.length) {
    const start = i++;
    if (value[start] === "\\" && syntax.escapes) i++;
    if (value[start] !== "%") continue;
    if (value[i] === "%" || (syntax.space && value[i] === " ")) {
      i++;
      continue;
    }
    if (syntax.lastPercent && i === value.length) break;
    let named = false;
    let open = false;
    while (i < value.length) {
      if (value[i] === "{" && !(named && syntax === HEADER_FORMAT)) {
        const close = value.indexOf("}", i);
        named = true;
        open = close === -1;
        i = open ? value.length : close + 1;
        // The server passes over a second "}" as well.
        while (value[i] === "}") i++;
      } else if (syntax.modifiers?.test(value[i]!)) i++;
      else break;
    }
    const letter = value[i] ?? "";
    const long = syntax.long?.exec(value.slice(i, i + 3))?.[0];
    if (long || (letter !== "" && syntax.letters.includes(letter))) {
      if (letter === "M") message = true;
      i += long?.length ?? 1;
      continue;
    }
    const field = short(value.slice(start, i));
    // The letter goes after the first "}": the next one may be the end of
    // a JSON object, and the server would drop it.
    const nameEnd = value.indexOf("}", start) + 1;
    const rest = short(value.slice(nameEnd, i));
    const forName = (): string =>
      syntax.forName(short(value.slice(start, nameEnd)), rest);
    const fault = (what: string, advice: string, end: number): ValueFault => ({
      at: arg,
      range: model.rangeIn(arg, start, end),
      what,
      advice,
    });
    if (open) {
      return {
        message,
        fault: fault(
          `"${field}" has no "}" after the name.`,
          "Close it, and write the letter of the field after it.",
          i,
        ),
      };
    }
    if (/^[A-Za-z]$/.test(letter)) {
      const unknown = fault(
        `${syntax.name} has no field "${field}${letter}".`,
        named
          ? forName()
          : `Write another letter, or "%%" for a plain percent sign.`,
        i + 1,
      );
      if (syntax.open) {
        // A module of another maker can add a letter. The file does not say.
        unknown.severity = "warning";
        unknown.advice = `Write another letter, or "%%" for a plain percent sign, unless a module from elsewhere adds this field.`;
      }
      return { message, fault: unknown };
    }
    return {
      message,
      fault: named
        ? fault(
            `"${field}" needs a letter right after the ${rest.startsWith("}") ? 'first "}"' : '"}"'}.`,
            forName(),
            i,
          )
        : fault(
            `${syntax.name} takes a "%" only with the letter of a field after it.`,
            PLAIN_PERCENT,
            i,
          ),
    };
  }
  return { fault: null, message };
}

function formatFaults(
  arg: Argument | null | undefined,
  syntax: FormatSyntax,
  model: ConfigModel,
): ValueFault[] {
  if (!isPlainText(arg)) return [];
  const { fault } = readFormat(arg, syntax, model);
  return fault ? [fault] : [];
}

const logFormat: ValueCheck = ({ args }, model) =>
  args.length <= 2 ? formatFaults(args[0], ACCESS_LOG, model) : [];

/** `CustomLog` and `GlobalLog`: a format, and a condition as the third word. */
const customLog: ValueCheck = (directive, model) => {
  const { args, name } = directive;
  const [, format, condition] = args;
  if (args.length > 3) return [];
  const faults = formatFaults(format, ACCESS_LOG, model);
  if (faults.length > 0 || !condition) return faults;
  if (directive.hashArgIndex !== undefined || !isPlainText(condition)) {
    return [];
  }
  const { value } = condition;
  if (/^(?:env|expr)=./i.test(value)) return [];
  const isName = /^!?(?!(?:env|expr)$)[A-Za-z_][\w-]*$/i.test(value);
  return [
    {
      at: condition,
      what: `The third word of ${name} is a condition that starts with "env=" or "expr=", and "${short(value)}" is none.`,
      advice: value.includes("%")
        ? "Put the whole format in quotes."
        : isName
          ? `Write "env=${value}" if it names a variable, or remove it.`
          : "Write the whole condition, or remove the word.",
      ...(isName
        ? { replacement: inQuotesOf(condition, `env=${value}`), guess: true }
        : {}),
    },
  ];
};

const errorLogFormat: ValueCheck = ({ args, hashArgIndex }, model) => {
  if (args.length === 0 || args.length > 2 || hashArgIndex !== undefined) {
    return [];
  }
  const kind = args.length === 2 ? args[0]! : null;
  const format = args.at(-1)!;
  if (kind && !isPlainText(kind)) return [];
  if (kind && !/^(?:connection|request)$/i.test(kind.value)) {
    return [
      {
        at: kind,
        what: `Before the format ErrorLogFormat takes "connection" or "request", not "${short(kind.value)}".`,
        advice: "Write one of the two, or put the whole format in quotes.",
      },
    ];
  }
  if (!isPlainText(format)) return [];
  const { fault, message } = readFormat(format, ERROR_LOG, model);
  if (fault) return [fault];
  if (kind && message) {
    return [
      {
        at: format,
        what: `The format for each ${kind.value.toLowerCase()} cannot hold "%M", the message.`,
        advice: 'Move "%M" to the main ErrorLogFormat.',
      },
    ];
  }
  if (kind || message) return [];
  return [
    {
      at: format,
      what: 'The main ErrorLogFormat needs "%M", which stands for the message.',
      advice: 'Add "%M" where the message belongs.',
    },
  ];
};

const EXPIRES_BASE = /^[anm]/i;
/** The start of each unit is enough for the server: "mon", "min", "h". */
const EXPIRES_UNIT = /^(?:y|mo|w|d|h|mi|s)/i;

/** `ExpiresDefault` and the second word of `ExpiresByType`. */
const expiresTime: ValueCheck = (directive) => {
  const byType = directive.name.toLowerCase() === "expiresbytype";
  const { args } = directive;
  const arg = args[byType ? 1 : 0];
  if (args.length !== (byType ? 2 : 1)) return [];
  const type = byType ? args[0] : undefined;
  if (isSettled(type) && !type.value.includes("/")) {
    return [
      {
        at: type,
        what: `"${short(type.value)}" is not a content type: it has no slash.`,
        advice: 'Write the whole type, such as "text/css".',
      },
    ];
  }
  if (!isSettled(arg)) return [];
  const { value } = arg;
  // "A3600" is the short form. The server reads no words after such a start.
  if (/^[AM]/.test(value)) return [];
  const [base, ...words] = value.split(/\s+/).filter((word) => word !== "");
  if (base === undefined) return [];
  const fault = (what: string, advice: string): ValueFault[] => [
    { at: arg, what, advice },
  ];
  if (!EXPIRES_BASE.test(base)) {
    const seconds = /^\d+$/.test(value) ? value : null;
    const start = /^(?:plus|\d+)$/i.test(base) && words.length > 0;
    return [
      {
        at: arg,
        what: `A time of expiry starts with "access", "now" or "modification", not "${short(base)}".`,
        advice: seconds
          ? `Write "access plus ${seconds} seconds".`
          : start
            ? `Write "access ${/^plus$/i.test(base) ? value : `plus ${value}`}".`
            : 'Write it as in "access plus 1 month".',
        ...(seconds
          ? { replacement: `"access plus ${seconds} seconds"`, guess: true }
          : {}),
      },
    ];
  }
  if (/^p/i.test(words[0] ?? "")) words.shift();
  for (let i = 0; i < words.length; i += 2) {
    const count = words[i]!;
    const unit = words[i + 1];
    if (!/^\d/.test(count)) {
      return fault(
        `"${short(value)}" has "${short(count)}" where a number belongs.`,
        'Write it as in "access plus 1 month 15 days".',
      );
    }
    if (unit === undefined) {
      return fault(
        `"${short(value)}" ends in a number without a unit.`,
        /^\d+$/.test(count)
          ? "Add seconds, minutes, hours, days, weeks, months or years after it."
          : 'Put a space between the number and the unit, as in "1 day".',
      );
    }
    if (!EXPIRES_UNIT.test(unit)) {
      return fault(
        `"${short(unit)}" is not a unit of time.`,
        "The units are seconds, minutes, hours, days, weeks, months and years.",
      );
    }
  }
  return [];
};

/** The numbers a directive takes. Each was tried with httpd 2.4.67. */
interface NumberRange {
  module: string;
  least: number;
  most?: number;
  /** True when the server refuses anything after the digits. Otherwise it reads the digits at the start. */
  whole?: boolean;
  /** True for a number of bytes. */
  bytes?: boolean;
}

/** Directives with one number, in lower case. */
const NUMBERS: Readonly<Record<string, NumberRange>> = {
  limitrequestbody: {
    module: "core_module",
    least: 0,
    whole: true,
    bytes: true,
  },
  limitrequestfields: { module: "core_module", least: 0 },
  limitrequestfieldsize: { module: "core_module", least: 0 },
  limitrequestline: { module: "core_module", least: 0 },
  limitxmlrequestbody: { module: "core_module", least: 0 },
  listenbacklog: { module: "core_module", least: 1 },
  deflatebuffersize: { module: "deflate_module", least: 1 },
  deflatecompressionlevel: { module: "deflate_module", least: 1, most: 9 },
  deflatememlevel: { module: "deflate_module", least: 1, most: 9 },
  deflatewindowsize: { module: "deflate_module", least: 1, most: 15 },
  deflateinflatelimitrequestbody: {
    module: "deflate_module",
    least: 0,
    whole: true,
    bytes: true,
  },
  dbdexptime: { module: "dbd_module", least: 0, whole: true },
  dbdkeep: { module: "dbd_module", least: 0, whole: true },
  dbdmax: { module: "dbd_module", least: 0, whole: true },
  dbdmin: { module: "dbd_module", least: 0, whole: true },
  proxytimeout: { module: "proxy_module", least: 1 },
  sslverifydepth: { module: "ssl_module", least: 0 },
  sslproxyverifydepth: { module: "ssl_module", least: 0 },
  sslsessioncachetimeout: { module: "ssl_module", least: 0 },
};

const BYTES: Readonly<Record<string, number>> = {
  k: 1024,
  m: 1024 ** 2,
  g: 1024 ** 3,
};

/** `10M` as a number of bytes. Null for any other word. */
function bytesOf(value: string): string | null {
  const size = /^(\d{1,5})([kmg])i?b?$/i.exec(value);
  return size ? String(Number(size[1]) * BYTES[size[2]!.toLowerCase()]!) : null;
}

const numberIn =
  ({ least, most, whole, bytes }: NumberRange): ValueCheck =>
  ({ args, name }) => {
    const [arg] = args;
    if (args.length !== 1 || !isSettled(arg) || /^[\s+]/.test(arg.value)) {
      return [];
    }
    const { value } = arg;
    const digits = whole ? /^-?\d+$/ : /^-?\d+/;
    const number = Number(digits.exec(value)?.[0] ?? (whole ? Number.NaN : 0));
    // What the server makes of a number that does not fit is not judged.
    if (number >= 2 ** 31) return [];
    if (number >= least && number <= (most ?? Infinity)) return [];
    const size = bytes ? bytesOf(value) : null;
    const range =
      most !== undefined
        ? `a number from ${least} to ${most}`
        : bytes
          ? "a plain number of bytes"
          : least === 0
            ? "a whole number of at least 0"
            : `a number that is at least ${least}`;
    return [
      {
        at: arg,
        what: `${name} takes ${range}, not "${short(value)}".`,
        advice: size
          ? `Write "${size}" for ${value}.`
          : "Write such a number, or remove the line.",
        ...(size ? { replacement: inQuotesOf(arg, size), guess: true } : {}),
      },
    ];
  };

/** `VirtualDocumentRoot` and its relatives: a path with parts of the host name in it. */
const virtualPath: ValueCheck = ({ args, name }, model) => {
  const [arg] = args;
  if (args.length !== 1 || !isPlainText(arg)) return [];
  const { value } = arg;
  if (value.toLowerCase() === "none") return [];
  if (!value.startsWith("/")) {
    // A drive letter, and a placeholder that may stand for the folder.
    if (/^(?:[A-Za-z]:|[@$<_[])/.test(value)) return [];
    return [
      {
        at: arg,
        what: `${name} needs a full path or the word none, and "${short(value)}" is neither.`,
        advice: 'Write the whole path, as in "/srv/www/%0".',
      },
    ];
  }
  for (let at = value.indexOf("%"); at !== -1; at = value.indexOf("%", at)) {
    const field = /^%(?:%|p|-?\d+\+?(?:\.-?\d+\+?|(?!\.|\d|\+)))/.exec(
      value.slice(at, at + 64),
    );
    if (field) {
      at += field[0].length;
      continue;
    }
    const dotted = /^%-?\d+\+?\./.exec(value.slice(at))?.[0];
    const end = at + (dotted?.length ?? Math.min(2, value.length - at));
    const text = value.slice(at, end);
    return [
      {
        at: arg,
        range: model.rangeIn(arg, at, end),
        what: dotted
          ? `After "${text}" the server expects the number of a letter in that part of the name.`
          : `"${text}" is not a part of the host name that ${name} knows.`,
        advice: dotted
          ? "Write a number after the dot, or put a slash or another character in its place."
          : 'Write "%0" for the whole name, "%1" for its first part, or "%%" for a plain percent sign.',
      },
    ];
  }
  return [];
};

// Patterns

/** The finding for an argument that is a regular expression, when the server cannot compile it. */
function patternFaults(arg: Argument | null | undefined): ValueFault[] {
  if (!isKnown(arg) || !arg.closed || arg.value.includes("{{")) return [];
  const fault = patternFault(arg.value);
  if (!fault) return [];
  return [
    {
      at: arg,
      what: `"${arg.value}" is not a valid regular expression: ${fault.problem}.`,
      advice: fault.advice,
    },
  ];
}

const headerValues: ValueCheck = (directive, model) => {
  const faults = headerAction(directive, model);
  if (faults.length > 0) return faults;
  const line = model.headerLine(directive);
  if (!line) return [];
  const isEdit = /^edit\*?$/.test(line.action ?? "");
  // With no replacement the line is refused for that.
  if (isEdit && !line.replacement) return [];
  const broken = isEdit ? patternFaults(line.value) : [];
  if (broken.length > 0) return broken;
  // A word too many is a finding of wrong-argument-count, which explains it.
  const value = line.action === "note" ? line.value : line.formatArg;
  if (!value || value.value.startsWith("expr=")) return [];
  return isEdit || line.setsValue || line.action === "note"
    ? formatFaults(value, HEADER_FORMAT, model)
    : [];
};

/** `SetEnvIf` and `BrowserMatch`: a line with too few words is a finding of wrong-argument-count. */
const setEnvIfPattern: ValueCheck = (directive, model) => {
  const line = model.setEnvIf(directive);
  return line && line.variables.length > 0 ? patternFaults(line.regex) : [];
};

/** A directive that takes a pattern and a target. */
const patternAndTarget: ValueCheck = ({ args }) =>
  args.length === 2 ? patternFaults(args[0]) : [];

/** `ProxyPassMatch`: inside a section the pattern is that of the section, and the first word is the target. */
const proxyPassMatch: ValueCheck = (directive, model) => [
  ...(directive.args.length >= 2 && !model.context(directive).perDirectory
    ? patternFaults(directive.args[0])
    : []),
  ...proxyPassParameters(directive, model),
];

const redirectMatch: ValueCheck = (directive, model) => {
  const faults = redirectValues(directive, model);
  const { args } = directive;
  const [first, second] = args;
  if (faults.length > 0 || !isKnown(first) || !second) return faults;
  if (args.length === 3) return patternFaults(second);
  if (args.length > 3) return [];
  if (redirectStatus(first.value) === null) return patternFaults(first);
  // A status and one word: inside a section the word is a target.
  const perDirectory =
    model.fileKind === "htaccess" || model.context(directive).perDirectory;
  return perDirectory ? [] : patternFaults(second);
};

/** What to check, by directive in lower case, with the module that brings the directive. */
const VALUE_CHECKS: Readonly<
  Record<string, { module: string; access?: boolean; check: ValueCheck }>
> = {
  require: { module: "authz_core_module", access: true, check: requireValues },
  order: {
    module: "access_compat_module",
    access: true,
    check: oneOf(["allow,deny", "deny,allow", "mutual-failure"], {
      "allow,denied": "allow,deny",
      "denied,allow": "deny,allow",
      "deny,allowed": "deny,allow",
      "allowed,deny": "allow,deny",
    }),
  },
  allow: { module: "access_compat_module", access: true, check: allowFrom },
  deny: { module: "access_compat_module", access: true, check: allowFrom },
  satisfy: {
    module: "access_compat_module",
    access: true,
    check: oneOf(["any", "all"], {}),
  },
  authbasicprovider: {
    module: "auth_basic_module",
    access: true,
    check: providerList,
  },
  authdigestprovider: {
    module: "auth_digest_module",
    access: true,
    check: providerList,
  },
  header: { module: "headers_module", check: headerValues },
  requestheader: { module: "headers_module", check: headerValues },
  setenvif: { module: "setenvif_module", check: setEnvIfPattern },
  setenvifnocase: { module: "setenvif_module", check: setEnvIfPattern },
  browsermatch: { module: "setenvif_module", check: setEnvIfPattern },
  browsermatchnocase: { module: "setenvif_module", check: setEnvIfPattern },
  listen: { module: "core_module", check: listenPort },
  logformat: { module: "log_config_module", check: logFormat },
  customlog: { module: "log_config_module", check: customLog },
  globallog: { module: "log_config_module", check: customLog },
  errorlogformat: { module: "core_module", check: errorLogFormat },
  ...Object.fromEntries(
    Object.entries(NUMBERS).map(([name, range]) => [
      name,
      { module: range.module, check: numberIn(range) },
    ]),
  ),
  expiresdefault: { module: "expires_module", check: expiresTime },
  expiresbytype: { module: "expires_module", check: expiresTime },
  remoteipinternalproxy: { module: "remoteip_module", check: remoteIpProxies },
  remoteiptrustedproxy: { module: "remoteip_module", check: remoteIpProxies },
  remoteipproxyprotocolexceptions: {
    module: "remoteip_module",
    check: networks,
  },
  virtualdocumentroot: { module: "vhost_alias_module", check: virtualPath },
  virtualdocumentrootip: { module: "vhost_alias_module", check: virtualPath },
  virtualscriptalias: { module: "vhost_alias_module", check: virtualPath },
  virtualscriptaliasip: { module: "vhost_alias_module", check: virtualPath },
  aliasmatch: { module: "alias_module", check: patternAndTarget },
  scriptaliasmatch: { module: "alias_module", check: patternAndTarget },
  proxyremotematch: { module: "proxy_module", check: patternAndTarget },
  sslverifyclient: { module: "ssl_module", access: true, check: verifyLevel },
  sslproxyverify: { module: "ssl_module", access: true, check: verifyLevel },
  sslprotocol: { module: "ssl_module", check: protocolList },
  sslproxyprotocol: { module: "ssl_module", check: protocolList },
  errordocument: { module: "core_module", check: errorDocumentCode },
  redirect: { module: "alias_module", check: redirectValues },
  redirectpermanent: { module: "alias_module", check: redirectValues },
  redirecttemp: { module: "alias_module", check: redirectValues },
  redirectmatch: { module: "alias_module", check: redirectMatch },
  proxypass: { module: "proxy_module", check: proxyPassParameters },
  proxypassmatch: { module: "proxy_module", check: proxyPassMatch },
  balancermember: { module: "proxy_module", check: balancerMember },
  proxyset: { module: "proxy_module", check: proxySetParameters },
};

const invalidValue: Rule = {
  meta: {
    id: "invalid-value",
    severity: "error",
    description:
      "A line holds a word, an address, a port, a number, a format or a pattern that the server refuses.",
    url: "https://httpd.apache.org/docs/2.4/mod/directives.html",
  },
  check({ model, report }) {
    const reportFault = (
      node: Directive | Section,
      fault: ValueFault,
      access = false,
    ): void => {
      const { at, replacement } = fault;
      const where = model.context(node);
      const range = fault.range ?? ("type" in at ? null : at.range);
      report({
        at: range ?? node,
        message: `${fault.what} ${refuses(where.fileKind, where.live)} ${fault.advice}`,
        severity: unlessSkipped(fault.severity ?? "error", where.live),
        fixes:
          replacement === undefined || !range
            ? []
            : [
                {
                  title: `Replace with ${replacement}`,
                  edits: [{ range, newText: replacement }],
                  // The server refuses the line and the word has one
                  // reading. An access line is still for a person to
                  // decide: it says who gets in.
                  applicability: access || fault.guess ? "manual" : "safe",
                },
              ],
      });
    };
    for (const [name, { module, access, check }] of Object.entries(
      VALUE_CHECKS,
    )) {
      const lines = model.directives(name);
      if (lines.length === 0 || isMissing(model, module)) continue;
      for (const directive of lines) {
        for (const fault of check(directive, model)) {
          reportFault(directive, fault, access);
        }
      }
    }
    if (model.fileKind !== "htaccess") {
      for (const { section } of model.virtualHosts) {
        for (const fault of virtualHostFaults(section)) {
          reportFault(section, fault);
        }
      }
    }
    if (isMissing(model, "version_module")) return;
    for (const section of model.sectionsNamed("IfVersion")) {
      for (const fault of ifVersionFaults(section, model)) {
        reportFault(section, fault);
      }
    }
  },
};

export const rules: Rule[] = [
  customLogUndefinedNickname,
  errorDocumentTextLooksLikePath,
  expiresWithoutActive,
  substituteWithoutFilter,
  substituteVariableNotExpanded,
  undefinedConfigVariable,
  invalidValue,
];
