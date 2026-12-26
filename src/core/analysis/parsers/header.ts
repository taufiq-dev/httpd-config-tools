/**
 * mod_headers: `Header` and `RequestHeader` lines and the `%` format of
 * their values.
 */
import { nameIs, type Argument, type Directive } from "../../ast.ts";

export interface FormatToken {
  /** The letter after `%` or after `%{...}`: `e`, `s`, `t`, `D`, `l`, `i`, `b`. Empty when the text ends first. */
  spec: string;
  /** The text between the braces of `%{...}x`; null when there are none. */
  arg: string | null;
  /** False for a letter mod_headers does not know (`httpd -t` rejects those). */
  known: boolean;
  /** Where the token starts and ends in the value. */
  start: number;
  end: number;
}

/** `%t %D %l %i %b` and, with a name in braces, `%{NAME}e` and `%{NAME}s`. */
const HEADER_SPECS = "tDlibes";

/**
 * Splits a `Header` value into its `%` tokens. `%%` is a literal percent
 * sign and is not listed.
 *
 *     parseHeaderFormat("id=%{UNIQUE_ID}e at %t")
 *     // [{ spec: "e", arg: "UNIQUE_ID", start: 3, end: 16 }, { spec: "t", arg: null, start: 20, end: 22 }]
 */
export function parseHeaderFormat(value: string): FormatToken[] {
  const tokens: FormatToken[] = [];
  let i = 0;
  while (i < value.length) {
    if (value[i] !== "%") {
      i++;
      continue;
    }
    const start = i;
    if (value[i + 1] === "%") {
      i += 2;
      continue;
    }
    let arg: string | null = null;
    i++;
    if (value[i] === "{") {
      const close = value.indexOf("}", i);
      if (close === -1) {
        tokens.push({ spec: "", arg: null, known: false, start, end: i + 1 });
        break;
      }
      arg = value.slice(i + 1, close);
      i = close + 1;
    }
    const spec = value[i] ?? "";
    if (spec !== "") i++;
    tokens.push({
      spec,
      arg,
      known: spec !== "" && HEADER_SPECS.includes(spec),
      start,
      end: i,
    });
  }
  return tokens;
}

/**
 * The expression of a value that starts with `expr=`, or null. Every
 * `Header` and `RequestHeader` value that begins that way is an expression
 * string, whatever the writer meant.
 */
export function exprOfValue(value: string): string | null {
  return value.startsWith("expr=") ? value.slice(5) : null;
}

export type HeaderAction =
  | "set"
  | "setifempty"
  | "add"
  | "append"
  | "merge"
  | "unset"
  | "echo"
  | "edit"
  | "edit*"
  | "note";

const ACTIONS: ReadonlySet<string> = new Set<HeaderAction>([
  "set",
  "setifempty",
  "add",
  "append",
  "merge",
  "unset",
  "echo",
  "edit",
  "edit*",
  "note",
]);

/** The actions that give the header a value. */
const VALUE_ACTIONS: ReadonlySet<string> = new Set<HeaderAction>([
  "set",
  "setifempty",
  "add",
  "append",
  "merge",
]);

export interface HeaderLine {
  directive: Directive;
  /** `Header` edits the response, `RequestHeader` the request. */
  direction: "response" | "request";
  /**
   * Which of mod_headers' two response tables the line edits. A line without
   * the word is "onsuccess". Null for `RequestHeader`, which has one table.
   */
  table: "onsuccess" | "always" | null;
  /** The `always` or `onsuccess` word, when written. */
  tableArg: Argument | null;
  /** The action in lower case; null when the word is not an action or holds a template tag. */
  action: HeaderAction | null;
  actionArg: Argument | null;
  /** The header name without a trailing colon; null when missing or templated. */
  name: string | null;
  nameArg: Argument | null;
  /** The value. For `edit` and `edit*` this is the regular expression. */
  value: Argument | null;
  /** The replacement text of `edit` and `edit*`. */
  replacement: Argument | null;
  /** The last word when it is `early`, `env=...` or `expr=...`. */
  clause: Argument | null;
  /** True for `early`: the line runs before the request is mapped to anything. */
  early: boolean;
  /** `env=VAR` or `env=!VAR`. */
  envCondition: { name: string; negated: boolean } | null;
  /** The condition of an `expr=...` clause. */
  exprCondition: string | null;
  /** The expression when the value (or the replacement of an edit) starts with `expr=`. */
  valueExpr: string | null;
  /** The `%` tokens of the value (of the replacement for an edit). Empty when it is an expression. */
  format: FormatToken[];
  /** The argument `format` and `valueExpr` were read from. */
  formatArg: Argument | null;
  /** True for set, setifempty, add, append and merge. */
  setsValue: boolean;
}

/**
 * Reads a `Header` or `RequestHeader` line the way mod_headers does.
 *
 *     Header always set X-Id "%{UNIQUE_ID}e" env=HAS_ID
 *     // table "always", action "set", name "X-Id",
 *     // format [%{UNIQUE_ID}e], envCondition { name: "HAS_ID", negated: false }
 *
 * Returns null for any other directive and for a line with no arguments.
 */
export function parseHeaderLine(directive: Directive): HeaderLine | null {
  const response = nameIs(directive, "Header");
  if (!response && !nameIs(directive, "RequestHeader")) return null;
  const args = directive.args;
  if (args.length === 0) return null;

  let index = 0;
  let table: HeaderLine["table"] = response ? "onsuccess" : null;
  let tableArg: Argument | null = null;
  const first = args[0]!.value.toLowerCase();
  if (response && (first === "always" || first === "onsuccess")) {
    table = first;
    tableArg = args[0]!;
    index = 1;
  }

  const actionArg = args[index] ?? null;
  const actionWord = actionArg?.value.toLowerCase() ?? "";
  const action =
    actionArg && !actionArg.templated && ACTIONS.has(actionWord)
      ? (actionWord as HeaderAction)
      : null;
  const nameArg = args[index + 1] ?? null;
  const name =
    nameArg && !nameArg.templated ? nameArg.value.replace(/:$/, "") : null;

  // After the name come, at most: value, replacement, clause. Which of the
  // three a word is depends on the action.
  const rest = args.slice(index + 2, index + 5);
  let value: Argument | null = null;
  let replacement: Argument | null = null;
  let clause: Argument | null = null;
  if (action === "unset" || action === "echo") {
    clause = rest[0] ?? null;
  } else if (action === "edit" || action === "edit*") {
    value = rest[0] ?? null;
    replacement = rest[1] ?? null;
    clause = rest[2] ?? null;
  } else {
    value = rest[0] ?? null;
    clause = rest[1] ?? null;
  }

  let early = false;
  let envCondition: HeaderLine["envCondition"] = null;
  let exprCondition: string | null = null;
  if (clause && !clause.templated) {
    const text = clause.value;
    const lower = text.toLowerCase();
    if (lower === "early") {
      early = true;
    } else if (lower.startsWith("env=")) {
      const negated = text[4] === "!";
      envCondition = { name: text.slice(negated ? 5 : 4), negated };
    } else if (lower.startsWith("expr=")) {
      exprCondition = text.slice(5);
    }
  }

  const formatArg =
    action === "edit" || action === "edit*" ? replacement : value;
  const formatText = formatArg && !formatArg.templated ? formatArg.value : null;
  const valueExpr = formatText === null ? null : exprOfValue(formatText);
  const format =
    formatText === null || valueExpr !== null
      ? []
      : parseHeaderFormat(formatText);

  return {
    directive,
    direction: response ? "response" : "request",
    table,
    tableArg,
    action,
    actionArg,
    name,
    nameArg,
    value,
    replacement,
    clause,
    early,
    envCondition,
    exprCondition,
    valueExpr,
    format,
    formatArg,
    setsValue: action !== null && VALUE_ACTIONS.has(action),
  };
}
