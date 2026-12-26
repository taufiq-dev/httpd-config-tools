/** mod_log_config: the `%` format of `LogFormat` and `CustomLog`, and the `CustomLog` line. */
import { nameIs, type Argument, type Directive } from "../../ast.ts";

export interface LogFormatToken {
  /** The format letter: `h`, `r`, `e`, `i`, `n` ... or a `^xx` form such as `^ti`. */
  spec: string;
  /** The text between the braces of `%{...}x`; null when there are none. */
  arg: string | null;
  /** Where the token starts and ends in the format. */
  start: number;
  end: number;
}

/**
 * Splits a log format into its `%` tokens. Status conditions (`%!200,304`)
 * and the `<` `>` request choosers are skipped over; `%%` is not listed.
 *
 *     parseLogFormat('%h "%r" %>s %{VAR}e')
 *     // specs h, r, s, e; the last one has arg "VAR"
 */
export function parseLogFormat(format: string): LogFormatToken[] {
  const tokens: LogFormatToken[] = [];
  let i = 0;
  while (i < format.length) {
    if (format[i] !== "%") {
      i++;
      continue;
    }
    const start = i;
    i++;
    if (format[i] === "%") {
      i++;
      continue;
    }
    while (i < format.length && /[!<>0-9,]/.test(format[i]!)) i++;
    let arg: string | null = null;
    if (format[i] === "{") {
      const close = format.indexOf("}", i);
      if (close === -1) break;
      arg = format.slice(i + 1, close);
      i = close + 1;
    }
    let spec = format[i] ?? "";
    if (spec === "^") spec = format.slice(i, i + 3);
    i += spec.length;
    tokens.push({ spec, arg, start, end: i });
  }
  return tokens;
}

export interface CustomLogLine {
  directive: Directive;
  /** The file or pipe. */
  target: Argument | null;
  /** The second argument: a format string or the nickname of a `LogFormat`. */
  formatArg: Argument | null;
  /** The nickname, when the second argument has no `%`. */
  nickname: string | null;
  /** The tokens of the format, when the second argument is a format string. */
  format: LogFormatToken[];
  /** `env=VAR` or `env=!VAR`. */
  envCondition: { name: string; negated: boolean } | null;
  /** The condition of an `expr=...` clause. */
  exprCondition: string | null;
  clause: Argument | null;
}

/**
 * Reads `CustomLog file format|nickname [env=[!]VAR | expr=...]`
 * (`GlobalLog` has the same shape). Null for other directives.
 */
export function parseCustomLog(directive: Directive): CustomLogLine | null {
  if (!nameIs(directive, "CustomLog", "GlobalLog")) return null;
  const [target, formatArg, clause] = directive.args;
  const text = formatArg && !formatArg.templated ? formatArg.value : null;
  const isFormat = text !== null && text.includes("%");
  let envCondition: CustomLogLine["envCondition"] = null;
  let exprCondition: string | null = null;
  if (clause && !clause.templated) {
    const lower = clause.value.toLowerCase();
    if (lower.startsWith("env=")) {
      const negated = clause.value[4] === "!";
      envCondition = { name: clause.value.slice(negated ? 5 : 4), negated };
    } else if (lower.startsWith("expr=")) {
      exprCondition = clause.value.slice(5);
    }
  }
  return {
    directive,
    target: target ?? null,
    formatArg: formatArg ?? null,
    nickname: text !== null && !isFormat ? text : null,
    format: isFormat ? parseLogFormat(text) : [],
    envCondition,
    exprCondition,
    clause: clause ?? null,
  };
}
