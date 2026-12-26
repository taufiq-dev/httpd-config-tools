import { analyze } from "./analysis/index.ts";
import {
  walk,
  type Comment,
  type Document,
  type LineInfo,
  type Range,
} from "./ast.ts";
import { defaultCatalog } from "./catalog-data.ts";
import type { Catalog } from "./catalog.ts";
import type { Diagnostic, Severity } from "./diagnostic.ts";
import { parse } from "./parser.ts";
import { allRules } from "./rules/index.ts";
import {
  NOT_APACHE_CONFIG,
  notApacheConfig,
} from "./rules/not-apache-config.ts";
import type { Rule, RuleContext } from "./rules/types.ts";
import {
  UNUSED_DISABLE_COMMENT,
  unusedDisableComment,
  unusedDisableMessage,
} from "./rules/unused-disable-comment.ts";

export interface LintOptions {
  /** `.htaccess` files allow fewer directives and have no server-level context. Default "server". */
  fileKind?: "server" | "htaccess";
  /**
   * Read `{{...}}` as template tags. "auto" (the default) decides from the
   * text, see `looksLikeTemplate`. True makes no difference for a text
   * without `{{`.
   */
  templates?: boolean | "auto";
  /** Per rule id: a severity to use, or "off". */
  rules?: Record<string, Severity | "off">;
  /**
   * Whether the file is a complete server configuration. By default this is
   * decided from the content, see `ConfigModel.wholeConfig`: the file is
   * taken as complete when it has a `ServerRoot` line, or both a `Listen`
   * line and a `LoadModule` line for an MPM, and no `Include` or
   * `IncludeOptional` line. A `.htaccess` file never is. In every other
   * file the rules that need the whole configuration go quiet.
   *
   * It also decides whether a module that no `LoadModule` line names counts
   * as missing, see `ModuleModel.listIsPart`.
   */
  wholeConfig?: boolean;
  /** Take every module as loaded, whatever the LoadModule lines say. */
  assumeModulesLoaded?: boolean;
  /** Request environment variables that are set outside this file. */
  knownVariables?: string[];
  /**
   * Prefixes of request environment variables that modules outside the
   * server distribution set, such as `GEOIP_` or `OIDC_`. A read of a name
   * with one of them is never reported as unset. Replaces the built-in list.
   */
  knownVariablePrefixes?: string[];
  /**
   * Names that are defined outside this file: with `-D NAME` on the command
   * line, or in the environment the server is started with. `<IfDefine NAME>`
   * is then true and `${NAME}` counts as defined.
   */
  knownDefines?: string[];
  /**
   * Modules compiled into the server binary, by `LoadModule` identifier or
   * source file name (`log_config_module`, `mod_log_config.c`). They count as
   * loaded without a `LoadModule` line. `core`, `http_core` and `mod_so` are
   * always taken as built in.
   */
  staticModules?: string[];
  /** The directive catalog to check against. Defaults to the one shipped with the tool. */
  catalog?: Catalog;
  /**
   * Run these rules in place of the built-in ones (`defaultRules`). For
   * tests, and for programs that bring rules of their own. The gate for text
   * that is not Apache configuration is a rule like the others: it runs only
   * when the list holds it.
   */
  ruleList?: readonly Rule[];
  /**
   * The httpd release the configuration is written for, such as "2.4.41".
   * A value that is not a release number is ignored.
   *
   * Without it the patch level is not known. The model
   * (`ConfigModel.serverVersion`) takes only the release line from the
   * catalog, such as 2.4, so `<IfVersion >= 2.4.41>` is then neither true
   * nor false. `serverAtLeast` and `serverVersionOf` from `rules/types.ts`
   * answer for a rule, and they fall back to the full release the catalog
   * was built from.
   */
  serverVersion?: string;
  /**
   * Whether the comments that switch rules off are read: `# httpd-lint:
   * disable`, `enable` and `disable-next-line`. Default true. With false
   * every such comment is plain text and no finding is silenced.
   */
  inlineConfig?: boolean;
  /**
   * Report a comment that switches rules off and silences nothing, as rule
   * "unused-disable-comment". Default false. Like the gate, the rule is at
   * work only when the rule list holds it. See
   * `rules/unused-disable-comment.ts` for what is left alone.
   */
  reportUnusedDisable?: boolean;
}

export interface RuleFailure {
  rule: string;
  /** What the rule threw. A bug in the tool, never a problem in the file. */
  error: unknown;
}

export interface LintResult {
  document: Document;
  diagnostics: Diagnostic[];
  /** Rules that crashed on this file. The other rules still ran. */
  failures: RuleFailure[];
}

/** Where each rule is explained; the rule id is the anchor. */
export const RULE_DOCS_URL =
  "https://github.com/taufiq-dev/httpd-config-tools/blob/main/docs/rules.md#";

/** The two rules the checker runs in its own way. They have a fixed place in the list. */
const RUN_APART: ReadonlySet<string> = new Set([
  NOT_APACHE_CONFIG,
  UNUSED_DISABLE_COMMENT,
]);

/**
 * The rules `lint()` runs when `LintOptions.ruleList` is not given: the gate
 * for text that is not Apache configuration, then every rule of `allRules`,
 * then the rule for comments that silence nothing, which is quiet unless
 * `LintOptions.reportUnusedDisable` is set.
 */
export const defaultRules: readonly Rule[] = [
  notApacheConfig,
  ...allRules.filter((rule) => !RUN_APART.has(rule.meta.id)),
  unusedDisableComment,
];

const BLOCK_TAG = /\{\{\{\{|\{\{~?\s*(?:[#/^>]|else\b)/;

// The parts of a value tag, as Handlebars and Mustache write them.
const NAME = String.raw`[A-Za-z_][\w-]*`;
/** `name`, `a.b`, `a/b`, `../name`, `@index`, `this`, `.`, `.Values.port`. */
const PATH = String.raw`(?:(?:\.\.\/)*@?${NAME}|\.(?:${NAME})?)(?:[./]${NAME})*`;
const ARGUMENT = String.raw`(?:${PATH}|"[^"\n]*"|'[^'\n]*'|-?\d+(?:\.\d+)?)`;
/** `helper arg`, with one to three arguments and a helper that is not `this`. */
const HELPER_CALL = String.raw`(?!this\b)${NAME}(?:[ \t]+(?:${NAME}=)?${ARGUMENT}){1,3}`;
/** `name | default("x")`, as Jinja writes a value with filters. */
const FILTERS = String.raw`(?:\s*\|\s*${NAME}(?:\([^)\n]*\))?)*`;

/**
 * A value tag: `{{name}}`, `{{{name}}}`, `{{a.b}}`, `{{@index}}`,
 * `{{helper arg}}`. What is in the braces has to be a name, a path or a
 * helper call, because `{{` and `}}` turn up in plain configuration too.
 * None of these is a tag:
 *
 * - `LogFormat "{{\"a\":\"%h\"}}"`: JSON, a quote follows the braces.
 * - `"%{%Y-%m-%d}t\"}}"` and `%{base64:%{HTTP_HOST}}e`: only `}}`.
 * - `/a{{2}}/`: a number, as in a pattern.
 * - `%{ENV:{{x}}}`: the braces are inside a `%{...}` lookup.
 * - `${{ matrix.node }}`: a `$` stands before the braces.
 */
const VALUE_TAG = new RegExp(
  String.raw`(?<![{$\\])(?<!%\{[\w-]*:)(?:\{\{\{~?\s*${PATH}\s*~?\}\}\}|\{\{[~-]?\s*(?:${HELPER_CALL}|${PATH}${FILTERS})\s*[~-]?\}\})(?!\})`,
  "g",
);

/**
 * True when the value tag at `index` counts as a sign of a template. It does
 * not in a comment, and not in a `Substitute` line: the pattern there is
 * text of the pages the server sends, and pages are full of such tags.
 */
function tagCounts(text: string, index: number): boolean {
  const start = text.lastIndexOf("\n", index - 1) + 1;
  return lineCounts(text, start);
}

const FIRST_WORD = /[ \t]*(#|[^\s#]+)/y;

/** The same for every tag of the line that starts at `start`. */
function lineCounts(text: string, start: number): boolean {
  FIRST_WORD.lastIndex = start;
  const word = FIRST_WORD.exec(text)?.[1];
  return word !== "#" && word?.toLowerCase() !== "substitute";
}

/**
 * True when the text looks like a config template. It does when it has
 *
 * - a block tag, such as `{{#each x}}`, `{{/if}}`, `{{else}}` or
 *   `{{> partial}}`, or
 * - a value tag that is a plain name, a path or a helper call, such as
 *   `ServerName {{hostname}}`, `{{{name}}}`, `{{a.b}}`, `{{@index}}` or
 *   `{{safe value}}`.
 *
 * Braces alone are not enough: a JSON `LogFormat` starts with `{{` and ends
 * with `}}` and is no template. See `VALUE_TAG` for what is left out.
 */
export function looksLikeTemplate(text: string): boolean {
  if (!text.includes("{{")) return false;
  if (BLOCK_TAG.test(text)) return true;
  VALUE_TAG.lastIndex = 0;
  // The answer is the same for every tag of a line, so the line is looked at
  // once. A line of very many tags would otherwise cost the square of its
  // length.
  let lineEnd = -1;
  for (let match = VALUE_TAG.exec(text); match; match = VALUE_TAG.exec(text)) {
    if (match.index < lineEnd) continue;
    if (tagCounts(text, match.index)) return true;
    lineEnd = text.indexOf("\n", match.index);
    if (lineEnd === -1) return false;
  }
  return false;
}

/**
 * Whether to read the text with template tags. `setting` decides, with one
 * exception: a text without `{{` has no tag, so it is never read as a
 * template. It would be parsed the same, but some checks are more careful
 * with a template. Being told to expect tags must not change what is said
 * about a file that has none.
 */
export function resolveTemplates(
  text: string,
  setting: boolean | "auto" | undefined,
): boolean {
  return setting === undefined || setting === "auto"
    ? looksLikeTemplate(text)
    : setting && text.includes("{{");
}

const isRange = (value: object): value is Range =>
  "start" in value && "end" in value;

/**
 * Comments that silence rules:
 *
 *     # httpd-lint: disable                  every rule, from this line on
 *     # httpd-lint: disable rule-a rule-b    these rules, from this line on
 *     # httpd-lint: enable                   every rule is back on
 *     # httpd-lint: enable rule-a            this rule is back on
 *     # httpd-lint: disable-next-line        every rule, for the next statement
 *     # httpd-lint: disable-next-line rule-a
 *
 * The rule ids are separated by spaces or commas. What each comment does:
 *
 * - `disable` and `enable` hold from the line of the comment to the end of
 *   the file, or to the next comment that says otherwise. A later comment
 *   wins: `enable rule-a` switches that rule back on after a `disable`
 *   without ids, and `enable` without ids ends every `disable` before it.
 * - `disable-next-line` holds for the next statement: the next directive,
 *   section tag or template line, with every line a backslash joins to it.
 *   Blank lines and other comments may stand in between, and they are
 *   covered too. So two such comments, one above the other, both hold for
 *   the statement below them. Of a section only the opening tag is covered,
 *   not the lines inside.
 */
const DIRECTIVE =
  /^\s*httpd-lint:\s*(disable-next-line|disable|enable)(?:[\s,]+(.*))?$/;

/** Stands for "every rule" where a rule id is expected. No rule has this id. */
const EVERY_RULE = "";

/** One thing a comment switches off: a rule, or every rule. */
interface Switch {
  /** The rule id, or `EVERY_RULE`. */
  id: string;
  /** Set when the comment silenced a finding because of this entry. */
  used: boolean;
}

/** A `disable` or `disable-next-line` comment. */
interface SuppressionComment {
  node: Comment;
  /** One per rule id the comment names; a single one for every rule when it names none. */
  switches: Switch[];
  /** How many rule ids the comment names. */
  named: number;
}

/** A `disable` or `enable` comment, as it changes one rule or all of them. */
interface SwitchEvent {
  line: number;
  /** What switches the rule off from this line on; null when it is back on. */
  by: Switch | null;
}

/**
 * The `disable-next-line` comments above one statement. Each covers the
 * lines from the one after itself to the end of that statement.
 */
interface NextLineGroup {
  /** For each comment, the first line it covers. Ascending. */
  firsts: number[];
  /** The last line of the statement. */
  last: number;
  comments: SuppressionComment[];
  /** For a rule id, or `EVERY_RULE`: the index of the first comment that names it. */
  earliest: Map<string, number>;
  /**
   * For a rule with a silenced finding: how many comments of the group stood
   * above the lowest such finding. Those of them that name the rule, or no
   * rule, silenced something.
   */
  reach: Map<string, number>;
}

interface Suppressions {
  /**
   * True when a comment switches the rule off on that line. What did so is
   * kept, for `comments()`.
   */
  silences(rule: string, line: number): boolean;
  /**
   * The `disable` comments that switch the rule off wherever they stand in
   * the file: those that name it, or else those that name no rule.
   */
  anywhere(rule: string): Switch[];
  /**
   * The `disable` and `disable-next-line` comments of the file, in order,
   * with `used` set on what has silenced a finding so far.
   */
  comments(): readonly SuppressionComment[];
}

const NO_SUPPRESSIONS: Suppressions = {
  silences: () => false,
  anywhere: () => [],
  comments: () => [],
};

/** How many of the ascending `values` are at most `limit`. */
function countUpTo<T>(
  values: readonly T[],
  limit: number,
  key: (value: T) => number,
): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (key(values[middle]!) <= limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

const lineOf = (event: SwitchEvent): number => event.line;
const firstLineOf = (group: NextLineGroup): number => group.firsts[0]!;
const itself = (line: number): number => line;

/**
 * The last line of the statement that follows a `disable-next-line` comment.
 * `from` is the line after the comment. Blank lines and comments are passed
 * over. With no statement left, it is the last line of the file.
 */
function endOfNextStatement(lines: readonly LineInfo[], from: number): number {
  let line = from;
  // A continuation line met here belongs to a comment.
  while (
    line < lines.length &&
    (lines[line]!.kind === "blank" ||
      lines[line]!.kind === "comment" ||
      lines[line]!.kind === "continuation")
  ) {
    line++;
  }
  while (line + 1 < lines.length && lines[line + 1]!.kind === "continuation") {
    line++;
  }
  return Math.min(line, lines.length - 1);
}

/**
 * Reads the comments once. Every question after that is answered by a search
 * in sorted lists, so a file with very many such comments costs no more per
 * finding than a file with one.
 */
function readSuppressions(document: Document): Suppressions {
  const comments: SuppressionComment[] = [];
  /** Every switch of a `disable` comment, for `anywhere`. */
  const disabled: Switch[] = [];
  /** The `disable` and `enable` comments without ids, in the order of the lines. */
  const forAll: SwitchEvent[] = [];
  /** The same for each rule that such a comment names. */
  const forRule = new Map<string, SwitchEvent[]>();
  const groups: NextLineGroup[] = [];

  /** What `disable` and `enable` have left the rule switched off by on `line`, or null. */
  const switchedOffBy = (rule: string, line: number): Switch | null => {
    const all = forAll[countUpTo(forAll, line, lineOf) - 1];
    const events = forRule.get(rule);
    const own = events?.[countUpTo(events, line, lineOf) - 1];
    // The later comment wins. A comment without ids ends what comments
    // above it said about single rules.
    if (own && (!all || own.line > all.line)) return own.by;
    return all?.by ?? null;
  };

  const addForRule = (rule: string, event: SwitchEvent): void => {
    const events = forRule.get(rule);
    if (events) events.push(event);
    else forRule.set(rule, [event]);
  };

  for (const node of walk(document.nodes)) {
    if (node.type !== "comment") continue;
    const match = DIRECTIVE.exec(node.text);
    if (!match) continue;
    const ids = [...new Set((match[2] ?? "").split(/[\s,]+/).filter(Boolean))];
    const line = node.range.start.line;

    if (match[1] === "enable") {
      if (ids.length === 0) forAll.push({ line, by: null });
      for (const id of ids) addForRule(id, { line, by: null });
      continue;
    }

    const switches: Switch[] = (ids.length > 0 ? ids : [EVERY_RULE]).map(
      (id) => ({ id, used: false }),
    );
    const comment: SuppressionComment = { node, switches, named: ids.length };
    comments.push(comment);

    if (match[1] === "disable-next-line") {
      const first = node.range.end.line + 1;
      let group = groups.at(-1);
      // A comment inside the lines of the group before it has the same
      // statement below it.
      if (!group || first > group.last) {
        group = {
          firsts: [],
          last: endOfNextStatement(document.lines, first),
          comments: [],
          earliest: new Map(),
          reach: new Map(),
        };
        groups.push(group);
      }
      for (const { id } of switches) {
        if (!group.earliest.has(id))
          group.earliest.set(id, group.firsts.length);
      }
      group.firsts.push(first);
      group.comments.push(comment);
      continue;
    }

    disabled.push(...switches);
    if (ids.length === 0) {
      forAll.push({ line, by: switches[0]! });
      continue;
    }
    for (const entry of switches) {
      // A rule that is off already stays with the comment that did it, so
      // this one is seen to add nothing.
      if (switchedOffBy(entry.id, line) === null) {
        addForRule(entry.id, { line, by: entry });
      }
    }
  }

  const nextLineSilences = (rule: string, line: number): boolean => {
    const group = groups[countUpTo(groups, line, firstLineOf) - 1];
    if (!group || line > group.last) return false;
    const above = countUpTo(group.firsts, line, itself);
    const first = Math.min(
      group.earliest.get(rule) ?? above,
      group.earliest.get(EVERY_RULE) ?? above,
    );
    if (first >= above) return false;
    if (above > (group.reach.get(rule) ?? 0)) group.reach.set(rule, above);
    return true;
  };

  /** Sets `used` on the `disable-next-line` comments from what the groups kept. */
  const settle = (): void => {
    for (const group of groups) {
      if (group.reach.size === 0) continue;
      const furthest = Math.max(...group.reach.values());
      group.comments.forEach((comment, index) => {
        for (const entry of comment.switches) {
          const reach =
            entry.id === EVERY_RULE
              ? furthest
              : (group.reach.get(entry.id) ?? 0);
          if (reach > index) entry.used = true;
        }
      });
    }
  };

  return {
    silences(rule, line) {
      const nextLine = nextLineSilences(rule, line);
      const by = switchedOffBy(rule, line);
      if (by) by.used = true;
      return nextLine || by !== null;
    },
    anywhere(rule) {
      const byName = disabled.filter((entry) => entry.id === rule);
      return byName.length > 0
        ? byName
        : disabled.filter((entry) => entry.id === EVERY_RULE);
    },
    comments() {
      settle();
      return comments;
    },
  };
}

const compare = (a: Diagnostic, b: Diagnostic): number =>
  a.range.start.offset - b.range.start.offset ||
  a.range.end.offset - b.range.end.offset ||
  a.rule.localeCompare(b.rule);

/**
 * Checks a text that is parsed already. `lint()` is `parse()` and then this,
 * so a program that holds the tree, such as the language server, does not
 * have the text read a second time.
 *
 * `options.templates` is not looked at: `document.templates` says how the
 * text was read.
 */
export function lintDocument(
  document: Document,
  options: LintOptions = {},
): LintResult {
  const catalog = options.catalog ?? defaultCatalog();
  const model = analyze(document, catalog, options);
  const suppressions =
    options.inlineConfig === false
      ? NO_SUPPRESSIONS
      : readSuppressions(document);
  const diagnostics: Diagnostic[] = [];
  const failures: RuleFailure[] = [];

  /**
   * Runs one rule. `silenced` says whether a finding on a line is dropped;
   * by default the comments decide.
   */
  const run = (
    rule: Rule,
    silenced: (line: number) => boolean = (line) =>
      suppressions.silences(rule.meta.id, line),
  ) => {
    const setting = options.rules?.[rule.meta.id];
    if (setting === "off") return;
    const context: RuleContext = {
      document,
      catalog,
      model,
      options,
      report({ at, message, severity, fixes }) {
        const range = isRange(at) ? at : at.nameRange;
        if (silenced(range.start.line)) return;
        diagnostics.push({
          rule: rule.meta.id,
          severity: setting ?? severity ?? rule.meta.severity,
          message,
          range,
          ...(fixes && fixes.length > 0 ? { fixes } : {}),
          url: rule.meta.url ?? RULE_DOCS_URL + rule.meta.id,
        });
      },
    };
    try {
      rule.check(context);
    } catch (error) {
      failures.push({ rule: rule.meta.id, error });
    }
  };

  const rules = options.ruleList ?? defaultRules;
  // The rule for comments that silence nothing. Like the gate, it is at work
  // only when the rule list holds it.
  const unusedSetting = options.rules?.[UNUSED_DISABLE_COMMENT];
  const reporter =
    options.reportUnusedDisable === true && unusedSetting !== "off"
      ? rules.find((rule) => rule.meta.id === UNUSED_DISABLE_COMMENT)
      : undefined;

  // The gate runs first. Its finding is on line 1, where the comment that
  // switches it off may stand itself, so a "disable" comment anywhere in the
  // file counts. When the gate reports, nothing else is worth saying.
  const gate = rules.find((rule) => rule.meta.id === NOT_APACHE_CONFIG);
  const gateOff = suppressions.anywhere(NOT_APACHE_CONFIG);
  if (gate && gateOff.length === 0) {
    run(gate);
    if (diagnostics.length > 0) return { document, diagnostics, failures };
  } else if (reporter && gateOff.length > 0) {
    // To know whether those comments silence anything, the gate is asked
    // what it would have said. That is done without the gate in the rule
    // list too: a program that runs the gate itself must not be told that
    // the comment which keeps the gate quiet can be removed.
    run(gate ?? notApacheConfig, () => {
      for (const entry of gateOff) entry.used = true;
      return true;
    });
  }
  for (const rule of rules) if (rule !== gate) run(rule);

  // One finding for every comment that silenced nothing, or less than it
  // names. These findings are not silenced by a comment themselves.
  if (reporter && unusedSetting !== "off") {
    // A rule that did not run to its end cannot show a comment to be unused.
    const unknown = new Set(failures.map((failure) => failure.rule));
    const judged = (id: string): boolean =>
      id === EVERY_RULE
        ? unknown.size === 0
        : !unknown.has(id) && options.rules?.[id] !== "off";
    for (const { node, switches, named } of suppressions.comments()) {
      const unused = switches.filter(
        (entry) => !entry.used && judged(entry.id),
      );
      if (unused.length === 0) continue;
      diagnostics.push({
        rule: UNUSED_DISABLE_COMMENT,
        severity: unusedSetting ?? reporter.meta.severity,
        message: unusedDisableMessage(
          unused.map((entry) => entry.id).filter((id) => id !== EVERY_RULE),
          named,
        ),
        range: node.range,
        url: reporter.meta.url ?? RULE_DOCS_URL + UNUSED_DISABLE_COMMENT,
      });
    }
  }
  return { document, diagnostics: diagnostics.toSorted(compare), failures };
}

export function lint(text: string, options: LintOptions = {}): LintResult {
  const templates = resolveTemplates(text, options.templates);
  return lintDocument(parse(text, { templates }), options);
}
