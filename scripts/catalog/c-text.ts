/**
 * Small readers for C source text. They do not parse C; they know just
 * enough about comments, strings, brackets and `#define` to pull command
 * table entries out of the httpd source.
 */

/** The index of the quote that closes the string or character literal opened at `open`. */
export function literalEnd(source: string, open: number): number {
  const quote = source[open];
  let index = open + 1;
  while (index < source.length && source[index] !== quote) {
    if (source[index] === "\\") index++;
    index++;
  }
  return index;
}

/** Replaces comments by spaces. Line breaks and string literals stay, so offsets and line numbers still fit. */
export function stripComments(source: string): string {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "/" && next === "*") {
      const close = source.indexOf("*/", index + 2);
      const stop = close < 0 ? source.length : close + 2;
      out += source.slice(index, stop).replace(/[^\n]/g, " ");
      index = stop;
    } else if (char === "/" && next === "/") {
      const lineEnd = source.indexOf("\n", index);
      const stop = lineEnd < 0 ? source.length : lineEnd;
      out += " ".repeat(stop - index);
      index = stop;
    } else if (char === '"' || char === "'") {
      const stop = Math.min(literalEnd(source, index) + 1, source.length);
      out += source.slice(index, stop);
      index = stop;
    } else {
      out += char;
      index++;
    }
  }
  return out;
}

/** The index of the bracket that closes the one at `open`, or -1. Brackets inside literals do not count. */
export function matchingBracket(source: string, open: number): number {
  const opener = source[open];
  const closer = opener === "{" ? "}" : opener === "(" ? ")" : "]";
  let depth = 0;
  for (let index = open; index < source.length; index++) {
    const char = source[index];
    if (char === '"' || char === "'") index = literalEnd(source, index);
    else if (char === opener) depth++;
    else if (char === closer && --depth === 0) return index;
  }
  return -1;
}

export interface CallArguments {
  /** The arguments, split at top-level commas; null when the call is never closed. */
  args: string[] | null;
  /** The index just after the closing bracket. */
  end: number;
}

/** Reads the arguments of a call. `start` is the index just after its opening bracket. */
export function readCallArguments(
  source: string,
  start: number,
): CallArguments {
  const args: string[] = [];
  let depth = 0;
  let current = "";
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (char === '"' || char === "'") {
      const stop = literalEnd(source, index);
      current += source.slice(index, stop + 1);
      index = stop;
    } else if (char === "(") {
      depth++;
      current += char;
    } else if (char === ")" && depth === 0) {
      args.push(current);
      return {
        args: args.map((arg) => arg.replace(/\\\n/g, " ").trim()),
        end: index + 1,
      };
    } else if (char === ")") {
      depth--;
      current += char;
    } else if (char === "," && depth === 0) {
      args.push(current);
      current = "";
    } else current += char;
  }
  return { args: null, end: source.length };
}

/** The text a C string literal stands for. */
export function decodeCString(literal: string): string {
  return literal
    .slice(1, -1)
    .replace(/\\([0-7]{1,3}|x[0-9a-fA-F]+|[\s\S])/g, (_, escape: string) => {
      if (escape === "n") return "\n";
      if (escape === "t") return "\t";
      if (escape === "r") return "\r";
      if (/^[0-7]+$/.test(escape)) {
        return String.fromCharCode(Number.parseInt(escape, 8));
      }
      if (escape.length > 1 && escape.startsWith("x")) {
        return String.fromCharCode(Number.parseInt(escape.slice(1), 16));
      }
      return escape;
    });
}

/**
 * The value of adjacent string literals and string macros, as the compiler
 * joins them: `"SSL" "Engine"`, or `BEGIN_MACRO` with that name in `defines`.
 * Null when a word is neither.
 */
export function evalStringExpression(
  expression: string,
  defines: ReadonlyMap<string, string>,
): string | null {
  const tokens = expression.match(/"(?:[^"\\]|\\[\s\S])*"|[A-Za-z_]\w*|\S/g);
  let out = "";
  for (const token of tokens ?? []) {
    const defined = defines.get(token);
    if (token.startsWith('"')) out += decodeCString(token);
    else if (defined !== undefined) out += defined;
    else return null;
  }
  return tokens === null ? null : out;
}

export interface MacroFunction {
  params: string[];
  body: string;
}

/**
 * Expands a function-like macro by text, with the two preprocessor
 * operators: `#x` makes a string of the argument and `a##b` glues words.
 */
export function expandMacro(macro: MacroFunction, args: string[]): string {
  const names = macro.params.map((name) => name.replace(/\W/g, "")).join("|");
  if (names === "") return macro.body;
  const value = (name: string): string =>
    args[macro.params.indexOf(name)] ?? "";
  return macro.body
    .replace(
      new RegExp(`(#{1,2})?\\s*\\b(${names})\\b`, "g"),
      (whole: string, operator: string | undefined, name: string) => {
        if (operator === "#") return JSON.stringify(value(name));
        if (operator === "##") return `##${value(name)}`;
        return whole.replace(name, () => value(name));
      },
    )
    .replace(/\s*##\s*/g, "");
}

export interface Define {
  name: string;
  /** The parameter names of a function-like macro; null for a plain one. */
  params: string[] | null;
  /** The replacement text, with line continuations joined. */
  body: string;
  start: number;
  end: number;
}

/** Every `#define` of a comment-free source. */
export function readDefines(source: string): Define[] {
  const pattern =
    /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)(\(([^)]*)\))?((?:[^\n\\]|\\\n|\\.)*)/gm;
  const defines: Define[] = [];
  for (const match of source.matchAll(pattern)) {
    const [whole, name, call, params, body] = match;
    if (name === undefined) continue;
    defines.push({
      name,
      params:
        call === undefined
          ? null
          : (params ?? "")
              .split(",")
              .map((param) => param.trim())
              .filter((param) => param !== ""),
      body: (body ?? "").replace(/\\\n/g, " ").trim(),
      start: match.index,
      end: match.index + whole.length,
    });
  }
  return defines;
}

/** Include guards and the C++ guard say nothing about a build. */
const NOISE = /^!defined\((?:[A-Z0-9_]+_H_*|__cplusplus)\)$/;

/**
 * The preprocessor conditions in force at each line (index 0 is line 1).
 * `#else` and `#elif` branches carry the negated condition of the branch
 * before them.
 */
export function conditionsByLine(source: string): string[][] {
  const stack: string[][] = [];
  const result: string[][] = [];
  const lines = source.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const first = index;
    const match = /^\s*#\s*(if|ifdef|ifndef|elif|else|endif)\b(.*)$/.exec(
      lines[index] ?? "",
    );
    if (match) {
      let rest = match[2] ?? "";
      while (rest.endsWith("\\") && index + 1 < lines.length) {
        rest = rest.slice(0, -1) + (lines[++index] ?? "");
      }
      rest = rest.replace(/\s+/g, " ").trim();
      const kind = match[1];
      const top = stack.at(-1);
      if (kind === "if") stack.push([rest]);
      else if (kind === "ifdef") stack.push([`defined(${rest})`]);
      else if (kind === "ifndef") stack.push([`!defined(${rest})`]);
      else if (kind === "endif") stack.pop();
      else if (top !== undefined) {
        top.push(`!(${top.pop() ?? ""})`);
        if (kind === "elif") top.push(rest);
      }
    }
    const active = stack.flat().filter((condition) => !NOISE.test(condition));
    for (let line = first; line <= index; line++) result[line] = active;
  }
  return result;
}

/** Turns an offset into a line number, counting from 1. */
export function lineCounter(source: string): (offset: number) => number {
  const starts = [0];
  for (let index = 0; index < source.length; index++) {
    if (source[index] === "\n") starts.push(index + 1);
  }
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((starts[middle] ?? 0) <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
}
