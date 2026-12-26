/**
 * Finds the variable and function references in an httpd expression
 * (`<If "...">`, `SetEnvIfExpr`, `Require expr`, `expr=` in mod_headers).
 *
 * This is not a full parser of the expression grammar: `expr-check.ts` looks
 * for mistakes in one. It reads just enough (strings, regular
 * expressions, `%{...}`, calls) to say what an expression looks at.
 */

export interface ExprReference {
  /** `%{NAME}` is a "variable"; `name(arg)` and `%{name:arg}` are a "function". */
  type: "variable" | "function";
  /** A variable's name as written; a function's name in lower case. */
  name: string;
  /**
   * The function's argument when it is plain text (`reqenv('X')` gives `X`).
   * Null for a variable, and for an argument that is computed
   * (`md5(reqenv('X'))`, `%{base64:%{HTTP_HOST}}`).
   */
  arg: string | null;
  /** "percent" for `%{...}`, "call" for `name(...)`. */
  form: "percent" | "call";
  /** Where the reference starts and ends in the expression text. */
  start: number;
  end: number;
}

export interface ExprRegex {
  operator: "=~" | "!~";
  pattern: string;
  flags: string;
  /** True when the pattern has a group that fills `$1`. */
  capturing: boolean;
  start: number;
  end: number;
}

export interface ExprScan {
  references: ExprReference[];
  regexes: ExprRegex[];
}

/**
 * How the text is read. A condition (`<If>`, `SetEnvIfExpr`, `Require expr`,
 * the `expr=` clause of `Header`) has operators and calls. A string (a
 * `Header` value that starts with `expr=`) is literal text in which only
 * `%{...}` is special.
 */
export type ExprMode = "condition" | "string";

/** The functions that read one request environment variable, and where each looks. */
export type EnvFunction = "reqenv" | "env" | "osenv";

export interface ExprEnvRead {
  /** `reqenv` reads notes and the request environment; `env` also the server's own start-up environment; `osenv` only that. */
  fn: EnvFunction;
  name: string;
  start: number;
  end: number;
}

const ID_START = /[A-Za-z_]/;
const ID_CHAR = /[A-Za-z0-9_]/;
/** The characters httpd accepts after `m` as a regex delimiter. */
const REGEX_DELIMITERS = "/#$%^,;:_?|-!.'\"";

/**
 * True when a regular expression has a group that captures (`(...)` or a
 * named group), as opposed to `(?:...)`, lookarounds and option groups.
 *
 *     hasCapturingGroup("^/(a|b)/")     // true
 *     hasCapturingGroup("^/(?:a|b)/")   // false
 *     hasCapturingGroup("^/[(]x")       // false
 */
export function hasCapturingGroup(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      i++;
    } else if (inClass) {
      if (ch === "]") inClass = false;
    } else if (ch === "[") {
      inClass = true;
      // A "]" right after "[" or "[^" is a literal.
      if (pattern[i + 1] === "^") i++;
      if (pattern[i + 1] === "]") i++;
    } else if (ch === "(") {
      if (pattern[i + 1] !== "?") return true;
      const after = pattern.slice(i + 2, i + 4);
      if (after[0] === "P" && after[1] === "<") return true;
      if (after[0] === "'") return true;
      if (after[0] === "<" && after[1] !== "=" && after[1] !== "!") return true;
    }
  }
  return false;
}

/**
 * For each `%{` in the text that is closed, the index after its `}`. One
 * pass finds them all. A search from every `%{` on its own would read the
 * rest of the text again for each one that is never closed.
 */
function matchBraces(text: string): Map<number, number> {
  const ends = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "%" && text[i + 1] === "{") {
      open.push(i);
      i++;
    } else if (text[i] === "}") {
      const start = open.pop();
      if (start !== undefined) ends.set(start, i + 1);
    }
  }
  return ends;
}

/**
 * Reads an expression and lists what it refers to.
 *
 *     scanExpr("reqenv('A') == 'x' && %{HTTP_HOST} =~ /^(www)\\./")
 *     // references: reqenv('A') as a function with arg "A", HTTP_HOST as a variable
 *     // regexes: one "=~" with pattern "^(www)\\.", capturing
 */
export function scanExpr(text: string, mode: ExprMode = "condition"): ExprScan {
  const references: ExprReference[] = [];
  const regexes: ExprRegex[] = [];

  // Found on first use: most expressions have no "%{" at all.
  let braceEnds: Map<number, number> | undefined;
  /** The index after the `}` of the `%{` at `at`; undefined when it is never closed. */
  const braceEnd = (at: number): number | undefined => {
    braceEnds ??= matchBraces(text);
    return braceEnds.get(at);
  };

  /**
   * Reads `%{...}` that starts at `at`. Returns where to go on reading:
   * after its `}`, or inside it when its argument holds more of them.
   */
  const percent = (at: number): number => {
    const i = braceEnd(at);
    if (i === undefined) return at + 2;
    const inner = text.slice(at + 2, i - 1);
    const colon = inner.indexOf(":");
    if (colon === -1) {
      references.push({
        type: "variable",
        name: inner,
        arg: null,
        form: "percent",
        start: at,
        end: i,
      });
      return i;
    }
    const arg = inner.slice(colon + 1);
    const computed = arg.includes("%{");
    references.push({
      type: "function",
      name: inner.slice(0, colon).toLowerCase(),
      arg: computed ? null : arg,
      form: "percent",
      start: at,
      end: i,
    });
    return computed ? at + 2 + colon + 1 : i;
  };

  /** Finds every `%{...}` between two indexes of literal text. */
  const percents = (from: number, to: number): void => {
    let i = from;
    while (i < to) {
      if (text.startsWith("%{", i)) i = percent(i);
      else i++;
    }
  };

  /** The index after the string literal that opens at `at`. */
  const stringEnd = (at: number): number => {
    const quote = text[at];
    let i = at + 1;
    while (i < text.length && text[i] !== quote) {
      i += text[i] === "\\" ? 2 : 1;
    }
    return Math.min(i + 1, text.length);
  };

  if (mode === "string") {
    percents(0, text.length);
    return { references, regexes };
  }

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      const end = stringEnd(i);
      percents(i + 1, end - 1);
      i = end;
    } else if (text.startsWith("%{", i)) {
      const end = braceEnd(i) ?? i + 2;
      percents(i, end);
      i = end;
    } else if ((ch === "=" || ch === "!") && text[i + 1] === "~") {
      const start = i;
      i += 2;
      while (i < text.length && /\s/.test(text[i]!)) i++;
      let delimiter: string | null = null;
      if (text[i] === "/") {
        delimiter = "/";
        i++;
      } else if (
        text[i] === "m" &&
        i + 1 < text.length &&
        REGEX_DELIMITERS.includes(text[i + 1]!)
      ) {
        delimiter = text[i + 1]!;
        i += 2;
      }
      if (delimiter === null) continue;
      // httpd has no escape for the delimiter: the next one always ends the pattern.
      const close = text.indexOf(delimiter, i);
      if (close === -1) {
        i = text.length;
        continue;
      }
      const pattern = text.slice(i, close);
      i = close + 1;
      const flagsStart = i;
      while (i < text.length && /[a-zA-Z]/.test(text[i]!)) i++;
      regexes.push({
        operator: ch === "=" ? "=~" : "!~",
        pattern,
        flags: text.slice(flagsStart, i),
        capturing: hasCapturingGroup(pattern),
        start,
        end: i,
      });
    } else if (ID_START.test(ch) && (i === 0 || !ID_CHAR.test(text[i - 1]!))) {
      const start = i;
      while (i < text.length && ID_CHAR.test(text[i]!)) i++;
      const name = text.slice(start, i);
      let open = i;
      while (open < text.length && /\s/.test(text[open]!)) open++;
      if (text[open] !== "(") continue;
      // A call. Its argument is plain text when it is one string literal.
      let inner = open + 1;
      while (inner < text.length && /\s/.test(text[inner]!)) inner++;
      let arg: string | null = null;
      let end = open + 1;
      const quote = text[inner];
      if (quote === "'" || quote === '"') {
        const literalEnd = stringEnd(inner);
        let close = literalEnd;
        while (close < text.length && /\s/.test(text[close]!)) close++;
        const literal = text.slice(inner + 1, literalEnd - 1);
        if (text[close] === ")" && !literal.includes("%{")) {
          arg = literal.replace(/\\(.)/g, "$1");
          end = close + 1;
        }
      }
      references.push({
        type: "function",
        name: name.toLowerCase(),
        arg,
        form: "call",
        start,
        end: arg === null ? open + 1 : end,
      });
      // Go on after the "(" so that calls inside the argument are found too.
      i = arg === null ? open + 1 : end;
    } else {
      i++;
    }
  }
  return { references, regexes };
}

const ENV_FUNCTIONS = new Set<string>(["reqenv", "env", "osenv"]);

/**
 * The request environment variables an expression reads by name.
 *
 *     envReadsInExpr("-n reqenv('A') || %{ENV:B} == '1'")
 *     // [{ fn: "reqenv", name: "A" }, { fn: "env", name: "B" }]
 *
 * A plain `%{HTTPS}` or `%{REMOTE_ADDR}` is an expression variable, not the
 * environment, and is not listed.
 */
export function envReadsInExpr(
  text: string,
  mode: ExprMode = "condition",
): ExprEnvRead[] {
  const reads: ExprEnvRead[] = [];
  for (const reference of scanExpr(text, mode).references) {
    if (reference.type !== "function" || reference.arg === null) continue;
    if (!ENV_FUNCTIONS.has(reference.name)) continue;
    reads.push({
      fn: reference.name as EnvFunction,
      name: reference.arg,
      start: reference.start,
      end: reference.end,
    });
  }
  return reads;
}
