/**
 * Finds the first mistake in an httpd expression that the server refuses.
 *
 * It follows the server's own reader (`server/util_expr_scan.l` and
 * `util_expr_parse.y` of httpd 2.4.72), with its odd corners: a quote in
 * `%{req:'X'}` stops the server, `10.1` is two numbers put together, and a
 * regular expression ends at the next mark, also after a backslash. Checked against
 * `httpd -t` 2.4.67 with generated expressions.
 */
import { subnetFault } from "./address.ts";
import type { ExprMode } from "./expr.ts";
import { patternFault } from "./regex.ts";

/** The kinds of name an expression can use. */
export type ExprNameKind =
  | "variable"
  | "function"
  | "list function"
  | "operator";

export interface ExprFault {
  /** Where the piece in question stands in the expression text. */
  start: number;
  end: number;
  /** What is wrong, as a sentence. */
  problem: string;
  /** What to do, as a sentence. */
  advice: string;
  /**
   * Set when the expression is written correctly and only a name in it is
   * not one of the server's own. A module from elsewhere could add it.
   */
  unknown?: { kind: ExprNameKind; name: string };
}

const setOf = (names: string): ReadonlySet<string> =>
  new Set(names.trim().split(/\s+/));

/** Every variable of the server, of all 2.4 releases. */
export const EXPR_VARIABLES: ReadonlySet<string> = setOf(`
  TIME_YEAR TIME_MON TIME_DAY TIME_HOUR TIME_MIN TIME_SEC TIME_WDAY TIME
  SERVER_SOFTWARE API_VERSION
  HTTP_USER_AGENT HTTP_PROXY_CONNECTION HTTP_REFERER HTTP_COOKIE
  HTTP_FORWARDED HTTP_HOST HTTP_ACCEPT
  REQUEST_METHOD REQUEST_SCHEME REQUEST_URI REQUEST_FILENAME REMOTE_HOST
  REMOTE_IDENT REMOTE_USER SERVER_ADMIN SERVER_NAME SERVER_PORT
  SERVER_PROTOCOL SCRIPT_FILENAME PATH_INFO QUERY_STRING IS_SUBREQ
  DOCUMENT_ROOT AUTH_TYPE THE_REQUEST CONTENT_TYPE HANDLER REQUEST_LOG_ID
  SCRIPT_USER SCRIPT_GROUP DOCUMENT_URI LAST_MODIFIED CONTEXT_PREFIX
  CONTEXT_DOCUMENT_ROOT REQUEST_STATUS REMOTE_ADDR SERVER_PROTOCOL_VERSION
  SERVER_PROTOCOL_VERSION_MAJOR SERVER_PROTOCOL_VERSION_MINOR REMOTE_PORT
  HTTPS IPV6 CONN_LOG_ID CONN_REMOTE_ADDR HTTP2
`);

/** Functions that give a text. `ssl` comes with mod_ssl, `hc` with mod_proxy_hcheck. */
export const EXPR_FUNCTIONS: ReadonlySet<string> = setOf(`
  osenv env resp req http note reqenv req_novary tolower toupper escape
  unescape file filesize base64 unbase64 sha1 md5 ldap ssl hc
`);

const UNARY = "nzRTdefsLhxFUA";
const BINARY = setOf("ipmatch fnmatch strmatch strcmatch");
const COMPARISONS = setOf(
  "== = != < <= > >= -eq -ne -lt -le -gt -ge eq ne lt le gt ge",
);

/**
 * How deep brackets and calls may nest here. The server reads deeper ones,
 * but nobody writes them, so such an expression is not judged.
 */
const DEEPEST = 100;

type TokenType =
  | "end"
  | "true"
  | "false"
  | "not"
  | "and"
  | "or"
  | "compare"
  | "match"
  | "in"
  | "unary"
  | "binary"
  | "dot"
  | "number"
  | "name"
  | "backreference"
  | "quote"
  | "variable"
  | "regex"
  | "mark"
  | "other";

interface Token {
  type: TokenType;
  start: number;
  end: number;
  text: string;
}

const WORD_TOKENS = new Map<string, TokenType>([
  ["and", "and"],
  ["or", "or"],
  ["not", "not"],
  ["true", "true"],
  ["false", "false"],
  ["in", "in"],
  ["lt", "compare"],
  ["le", "compare"],
  ["gt", "compare"],
  ["ge", "compare"],
  ["ne", "compare"],
  ["eq", "compare"],
]);

const SIGN_TOKENS: readonly [string, TokenType][] = [
  ["%{", "variable"],
  ["=~", "match"],
  ["!~", "match"],
  ["==", "compare"],
  ["!=", "compare"],
  ["<=", "compare"],
  [">=", "compare"],
  ["&&", "and"],
  ["||", "or"],
  ["=", "compare"],
  ["<", "compare"],
  [">", "compare"],
  ["!", "not"],
  [".", "dot"],
  ["/", "regex"],
  ["'", "quote"],
  ['"', "quote"],
  ["(", "mark"],
  [")", "mark"],
  ["{", "mark"],
  ["}", "mark"],
  [",", "mark"],
  [":", "mark"],
];

/** The tokens that stand between two values or two tests, or before a value. */
const OPERATORS: ReadonlySet<TokenType> = new Set<TokenType>([
  "and",
  "or",
  "compare",
  "match",
  "in",
  "unary",
  "binary",
  "dot",
]);

const BLANKS = /[ \t\n]*/y;
const NAME = /[a-zA-Z][a-zA-Z0-9_]*/y;
const NUMBER = /-?[0-9]+/y;
const DASH_WORD = /-[a-zA-Z_][a-zA-Z0-9_]*/y;
const REGEX_START = /m[/#$%^,;:_?|\-!.'"]/y;
const ESCAPE = /\\(?:([0-9]+)|[\s\S])/y;
const PLAIN = /[^\\\n"'%}$]+/y;
/** What a reader takes for one word: up to a blank, a bracket or an operator. */
const LOOSE_WORD = /[^\s()&|,{}'"]+/y;

const matchAt = (
  expression: RegExp,
  text: string,
  at: number,
): RegExpExecArray | null => {
  expression.lastIndex = at;
  return expression.exec(text);
};

const cut = (text: string): string =>
  text.length > 48 ? `${text.slice(0, 45)}...` : text;

class Reader {
  fault: ExprFault | null = null;
  /** A name the server does not have. The reading goes on: a mistake in the writing comes first. */
  unknown: ExprFault | null = null;
  tooDeep = false;
  private at = 0;
  private depth = 0;
  private readonly text: string;
  private token: Token = { type: "end", start: 0, end: 0, text: "" };
  /** Where the last regular expression between slashes ended; -1 when there is none. */
  private slashesEnd = -1;

  constructor(text: string) {
    this.text = text;
  }

  // Each method that reads returns false when it stopped at a mistake.

  condition(): boolean {
    this.advance();
    if (!this.expression()) return false;
    if (this.token.type === "end") return true;
    // A "/" or "m#" here starts a regular expression. When nothing closes
    // it, the server takes all of it for the end of the text.
    if (
      this.token.type === "regex" &&
      !this.text.includes(this.token.text.at(-1)!, this.token.end)
    ) {
      return true;
    }
    return this.unexpected();
  }

  string(): boolean {
    return this.content(null) !== undefined;
  }

  private stop(
    start: number,
    end: number,
    problem: string,
    advice: string,
  ): false {
    this.fault ??= { start, end, problem, advice };
    return false;
  }

  /** Reads the next token, from `at`. */
  private advance(): void {
    const { text } = this;
    const start = this.at + matchAt(BLANKS, text, this.at)![0].length;
    const set = (type: TokenType, length: number): void => {
      this.at = start + length;
      this.token = {
        type,
        start,
        end: this.at,
        text: text.slice(start, this.at),
      };
    };
    if (start >= text.length) return set("end", 0);
    const name = matchAt(NAME, text, start)?.[0];
    if (name !== undefined) {
      // "m#" starts a regular expression, "my" does not: the longer one wins.
      if (name.length <= 2 && matchAt(REGEX_START, text, start)) {
        return set("regex", 2);
      }
      return set(WORD_TOKENS.get(name) ?? "name", name.length);
    }
    const number = matchAt(NUMBER, text, start)?.[0];
    if (number !== undefined) return set("number", number.length);
    const dash = matchAt(DASH_WORD, text, start)?.[0];
    if (dash !== undefined) {
      if (dash === "-in") return set("in", 3);
      if (COMPARISONS.has(dash)) return set("compare", dash.length);
      return set(dash.length === 2 ? "unary" : "binary", dash.length);
    }
    if (/^\$[0-9]/.test(text.slice(start, start + 2))) {
      return set("backreference", 2);
    }
    const sign = SIGN_TOKENS.find(([written]) =>
      text.startsWith(written, start),
    );
    if (sign) return set(sign[1], sign[0].length);
    return set("other", text.codePointAt(start)! > 0xffff ? 2 : 1);
  }

  private expression(): boolean {
    if (++this.depth > DEEPEST) {
      this.tooDeep = true;
      return false;
    }
    for (;;) {
      while (this.token.type === "not") this.advance();
      if (!this.test()) return false;
      if (this.token.type !== "and" && this.token.type !== "or") break;
      this.advance();
    }
    this.depth--;
    return true;
  }

  /** One test: a comparison, `-f word`, `true`, or an expression in brackets. */
  private test(): boolean {
    const first = this.token;
    if (first.type === "true" || first.type === "false") {
      this.advance();
      return true;
    }
    if (first.type === "mark" && first.text === "(") {
      this.advance();
      if (!this.expression()) return false;
      if (!this.isMark(")")) {
        if (this.token.type !== "end") return this.unexpected();
        return this.stop(
          first.start,
          first.end,
          'A "(" has no ")" that closes it.',
          'Add the ")".',
        );
      }
      this.advance();
      return true;
    }
    if (first.type === "unary") {
      this.advance();
      const letter = first.text[1]!;
      const known = UNARY.includes(letter);
      if (!known) this.notKnown(first, "operator", first.text);
      const value = this.word(first);
      if (value === undefined) return false;
      return letter !== "R" || this.subnet(first, value);
    }
    if (this.word(null) === undefined) return false;
    const operator = this.token;
    switch (operator.type) {
      case "compare":
        this.advance();
        return this.word(operator) !== undefined;
      case "binary": {
        this.advance();
        const name = operator.text.slice(1).toLowerCase();
        if (!BINARY.has(name)) {
          this.notKnown(operator, "operator", operator.text);
        }
        const value = this.word(operator);
        if (value === undefined) return false;
        return name !== "ipmatch" || this.subnet(operator, value);
      }
      case "match":
        this.advance();
        return this.regex(operator);
      case "in":
        this.advance();
        return this.list(operator);
      default:
        break;
    }
    const value = this.text.slice(first.start, this.endOfLast(first));
    const noTest =
      operator.type === "end" ||
      operator.type === "and" ||
      operator.type === "or" ||
      this.isMark(")");
    if (!noTest) return this.unexpected();
    return this.stop(
      first.start,
      first.start + value.length,
      `${cut(value)} is a value and not a test.`,
      `Compare it with something, or write -n ${cut(value)} to ask whether it has any text.`,
    );
  }

  /** Where the text before the current token ends, without the blanks. */
  private endOfLast(first: Token): number {
    let end = this.token.start;
    while (end > first.end && /\s/.test(this.text[end - 1]!)) end--;
    return end;
  }

  private isMark(sign: string): boolean {
    return this.token.type === "mark" && this.token.text === sign;
  }

  /**
   * Reads one value, or several put together with ".". Gives its text when
   * the server knows it already: one string without a variable. Null for
   * any other value, undefined after a mistake.
   */
  private word(after: Token | null): string | null | undefined {
    if (++this.depth > DEEPEST) {
      this.tooDeep = true;
      return undefined;
    }
    let value = this.piece(after);
    while (value !== undefined && this.token.type === "dot") {
      const dot = this.token;
      this.advance();
      value = this.piece(dot) === undefined ? undefined : null;
    }
    this.depth--;
    return value;
  }

  private piece(after: Token | null): string | null | undefined {
    const { token } = this;
    switch (token.type) {
      case "number":
      case "backreference":
        this.advance();
        return null;
      case "quote": {
        const value = this.content(token);
        if (value === undefined) return undefined;
        this.advance();
        return value;
      }
      case "variable":
        if (!this.variable(token.start)) return undefined;
        this.advance();
        return null;
      case "name": {
        const open =
          token.end + matchAt(BLANKS, this.text, token.end)![0].length;
        if (this.text[open] !== "(") break;
        if (!EXPR_FUNCTIONS.has(token.text.toLowerCase())) {
          this.notKnown(token, "function", token.text);
        }
        return this.call(token) ? null : undefined;
      }
      default:
        break;
    }
    this.noValue(after);
    return undefined;
  }

  /** `name(word)`, with the name as the current token. */
  private call(name: Token): boolean {
    this.advance();
    const open = this.token;
    this.advance();
    if (this.word(open) === undefined) return false;
    if (!this.isMark(")")) {
      if (this.token.type !== "end") return this.unexpected();
      return this.stop(
        name.start,
        open.end,
        `The "(" after ${name.text} has no ")" that closes it.`,
        'Add the ")".',
      );
    }
    this.advance();
    return true;
  }

  /** `in {'a', 'b'}` or `in PeerExtList('...')`. */
  private list(operator: Token): boolean {
    const { token } = this;
    if (token.type === "name") {
      const known = token.text.toLowerCase() === "peerextlist";
      if (!known) this.notKnown(token, "list function", token.text);
      const open = token.end + matchAt(BLANKS, this.text, token.end)![0].length;
      if (this.text[open] === "(") return this.call(token);
    }
    if (!this.isMark("{")) {
      const end = token.type === "end" ? operator.end : this.looseEnd(token);
      return this.stop(
        operator.start,
        end,
        `After "${operator.text}" comes a list in curly brackets.`,
        `Write it as in %{REQUEST_METHOD} ${operator.text} {'GET', 'HEAD'}.`,
      );
    }
    do {
      const before = this.token;
      this.advance();
      if (this.word(before) === undefined) return false;
    } while (this.isMark(","));
    if (!this.isMark("}")) {
      if (this.token.type !== "end") return this.unexpected();
      return this.stop(
        token.start,
        token.end,
        'A "{" has no "}" that closes it.',
        'Add the "}".',
      );
    }
    this.advance();
    return true;
  }

  private regex(operator: Token): boolean {
    const { token, text } = this;
    if (token.type !== "regex") {
      const nothing = token.type === "end";
      const quoted = token.type === "quote";
      return this.stop(
        nothing ? operator.start : token.start,
        nothing ? operator.end : this.looseEnd(token),
        `After "${operator.text}" comes a regular expression between two slashes${quoted ? ", not one in quotes" : ""}.`,
        `Write it as in ${operator.text} /^www/, or ${operator.text} m#^/app/# when it has a slash in it.`,
      );
    }
    const mark = token.text.at(-1)!;
    const close = text.indexOf(mark, token.end);
    if (close === -1) {
      return this.stop(
        token.start,
        text.length,
        `The regular expression has no "${mark}" that closes it.`,
        `Add the "${mark}" at its end.`,
      );
    }
    const pattern = text.slice(token.end, close);
    const backslashes = /\\*$/.exec(pattern)![0].length;
    if (backslashes % 2 === 1) return this.endsEarly(close, mark);
    const fault = patternFault(pattern);
    if (fault) {
      const start = token.end + fault.index;
      return this.stop(
        start,
        start + 1,
        `"${cut(pattern)}" is not a valid regular expression: ${fault.problem}.`,
        fault.advice,
      );
    }
    this.at = close + 1 + (text[close + 1] === "i" ? 1 : 0);
    this.slashesEnd = mark === "/" ? this.at : -1;
    this.advance();
    return true;
  }

  /** The regular expression ends at `close`, before the writer meant it to. */
  private endsEarly(close: number, mark: string): false {
    return this.stop(
      close,
      close + 1,
      `The regular expression ends at this "${mark}": the next one closes it, also after a backslash.`,
      `Use a mark that is not in the pattern, as in m${mark === "#" ? "!" : "#"}...${mark === "#" ? "!" : "#"}.`,
    );
  }

  /** `-R` and `-ipmatch` take a fixed address. `value` is null when it is not one string. */
  private subnet(operator: Token, value: string | null): boolean {
    const end = this.endOfLast(operator);
    if (value === null) {
      return this.stop(
        operator.start,
        end,
        `${operator.text} takes a fixed address in quotes.`,
        `Write it as in ${operator.text} '10.0.0.0/8'.`,
      );
    }
    // The server's text ends at a zero character.
    const fault = subnetFault(value.split("\0")[0]!);
    if (fault === null) return true;
    const start =
      operator.end + matchAt(BLANKS, this.text, operator.end)![0].length;
    return this.stop(
      start,
      end,
      `"${cut(value)}" is not an address that the server can read.`,
      fault,
    );
  }

  /**
   * Reads the text of a string after its opening quote (or, without one,
   * the whole text) and leaves `at` after the closing quote. Gives the text
   * when it holds nothing that is filled in, null when it does, and
   * undefined after a mistake.
   */
  private content(open: Token | null): string | null | undefined {
    const { text } = this;
    let value: string | null = "";
    const add = (piece: string): void => {
      if (value !== null) value += piece;
    };
    let i = open ? open.end : 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (open && ch === open.text) {
        this.at = i + 1;
        return value;
      }
      if (ch === "\\" && i + 1 < text.length) {
        const escape = this.escape(i);
        if (escape === null) return undefined;
        add(escape.text);
        i = escape.end;
      } else if (text.startsWith("%{", i)) {
        if (!this.variable(i)) return undefined;
        value = null;
        i = this.at;
      } else if (ch === "$" && /[0-9]/.test(text[i + 1] ?? "")) {
        value = null;
        i += 2;
      } else if (ch === "\\" && !open) {
        this.stop(
          i,
          i + 1,
          "The text ends in a single backslash.",
          "Write two for a backslash itself, or remove it.",
        );
        return undefined;
      } else {
        const plain = matchAt(PLAIN, text, i)?.[0] ?? ch;
        add(plain);
        i += plain.length;
      }
    }
    this.at = i;
    if (!open) return value;
    this.stop(
      open.start,
      text.length,
      `The text ${cut(text.slice(open.start))} has no ${open.text === '"' ? "double" : "single"} quote that closes it.`,
      "Add the quote at the end of the text.",
    );
    return undefined;
  }

  /** `\n`, `\'` or an octal number such as `\101`. */
  private escape(at: number): { text: string; end: number } | null {
    const match = matchAt(ESCAPE, this.text, at)!;
    const end = at + match[0].length;
    const digits = match[1];
    if (digits === undefined) return { text: match[0][1]!, end };
    const code = Number.parseInt(digits, 8);
    if (/^[0-7]{1,3}$/.test(digits) && code <= 0xff) {
      return { text: String.fromCharCode(code), end };
    }
    this.stop(
      at,
      end,
      `${cut(match[0])} is not a character number the server can read.`,
      "After a backslash it takes one to three digits from 0 to 7, up to \\377. For a backslash itself, write two.",
    );
    return null;
  }

  /** Reads `%{NAME}` or `%{function:text}` that starts at `start`, and leaves `at` after its `}`. */
  private variable(start: number): boolean {
    if (++this.depth > DEEPEST) {
      this.tooDeep = true;
      return false;
    }
    const { text } = this;
    const name = matchAt(NAME, text, start + 2)?.[0] ?? "";
    let i = start + 2 + name.length;
    const next = text[i];
    const neverClosed = (): false =>
      this.stop(
        start,
        Math.min(text.length, start + 48),
        `${cut(text.slice(start))} has no "}" that closes the "%{".`,
        'Add the "}" after the name.',
      );
    if (next === undefined) return neverClosed();
    if (name === "" || (next !== "}" && next !== ":")) {
      const close = text.indexOf("}", i);
      if (close === -1 || /[\s'"]/.test(text.slice(start, close))) {
        if (name !== "" && /[\s'"=!<>)]/.test(next)) return neverClosed();
      }
      const end = close === -1 ? i + 1 : close + 1;
      return this.stop(
        start,
        end,
        `${cut(text.slice(start, end))} does not name a variable.`,
        "A name starts with a letter and has only letters, digits and _ in it. A request header is %{HTTP:Name-Of-Header}.",
      );
    }
    if (next === "}") {
      this.at = i + 1;
      this.depth--;
      if (!this.knowsVariable(name)) {
        const token = { start, end: this.at };
        this.notKnown(token, "variable", name);
      }
      return true;
    }
    if (!EXPR_FUNCTIONS.has(name.toLowerCase())) {
      const token = { start: start + 2, end: i };
      this.notKnown(token, "function", name);
    }
    i++;
    let empty = true;
    while (i < text.length && text[i] !== "}") {
      const ch = text[i]!;
      if (ch === "\\" && i + 1 < text.length) {
        const escape = this.escape(i);
        if (escape === null) return false;
        i = escape.end;
      } else if (text.startsWith("%{", i)) {
        if (!this.variable(i)) return false;
        i = this.at;
      } else if (ch === "'" || ch === '"') {
        // The server's reader has no rule for a quote here and gives up.
        return this.stop(
          i,
          i + 1,
          `The server cannot read a quote inside "%{${name}:".`,
          `Leave the quotes out, as in %{req:Accept}, or write it as in req('Accept').`,
        );
      } else {
        i += matchAt(PLAIN, text, i)?.[0].length ?? 1;
      }
      empty = false;
    }
    if (i >= text.length) return neverClosed();
    this.at = i + 1;
    this.depth--;
    if (!empty) return true;
    return this.stop(
      start,
      this.at,
      `${cut(text.slice(start, this.at))} has nothing after the ":".`,
      "Write the name the function should look up.",
    );
  }

  private knowsVariable(name: string): boolean {
    const upper = name.toUpperCase();
    return EXPR_VARIABLES.has(upper) || /^(?:SSL|HC)_/.test(upper);
  }

  private notKnown(
    at: { start: number; end: number },
    kind: ExprNameKind,
    name: string,
  ): void {
    this.unknown ??= {
      start: at.start,
      end: at.end,
      problem: `Expressions have no ${kind} called ${cut(name)}.`,
      advice: "",
      unknown: { kind, name },
    };
  }

  /** The end of the word that starts at a token, as a person reads it. */
  private looseEnd(token: Token): number {
    if (token.type === "quote") {
      const close = this.text.indexOf(token.text, token.end);
      return close === -1 ? this.text.length : close + 1;
    }
    const word = matchAt(LOOSE_WORD, this.text, token.start)?.[0].length ?? 0;
    return Math.max(token.end, token.start + word);
  }

  /** The current token stands where a value has to. */
  private noValue(after: Token | null): false {
    const { token, text } = this;
    const ends =
      OPERATORS.has(token.type) ||
      token.type === "end" ||
      (token.type === "mark" && !"{:".includes(token.text));
    if (ends) {
      const from = after ?? token;
      return this.stop(
        from.start,
        Math.max(from.end, token.type === "end" ? from.end : token.end),
        after
          ? `Nothing stands after "${after.text}" to work with.`
          : token.type === "end"
            ? "The expression ends where a test is expected."
            : `Nothing stands before "${token.text}" to work with.`,
        `Write the missing part. Empty text is ''.`,
      );
    }
    const end = this.looseEnd(token);
    const word = text.slice(token.start, end);
    if (/^[\w./-]/.test(word)) {
      return this.stop(
        token.start,
        end,
        `The text ${cut(word)} is not in quotes.`,
        `Put quotes around it: '${cut(word)}'.`,
      );
    }
    return this.unexpected();
  }

  /** The current token does not belong where it stands. */
  private unexpected(): false {
    const { token, text } = this;
    const end = this.looseEnd(token);
    const word = cut(text.slice(token.start, end));
    if (token.start === this.slashesEnd && token.type === "name") {
      return this.stop(
        token.start,
        end,
        `The regular expression ends at the "/" before ${word}, and only the letter i can follow it.`,
        "For a pattern with a slash in it use another mark, as in m#^/app/#.",
      );
    }
    if (token.text === ")") {
      return this.stop(
        token.start,
        token.end,
        'A ")" has no "(" before it.',
        "Remove it, or add the bracket that opens.",
      );
    }
    if (token.text === "&" || token.text === "|") {
      return this.stop(
        token.start,
        token.end,
        `A single "${token.text}" means nothing in an expression.`,
        `Write "${token.text}${token.text}" for "${token.text === "&" ? "and" : "or"}".`,
      );
    }
    return this.stop(
      token.start,
      end,
      `The server does not expect ${word} here.`,
      'Two tests are joined with "&&" or "||", and text stands in quotes.',
    );
  }
}

/**
 * The first mistake in an expression, or null when the server takes it.
 *
 *     expressionFault("%{HTTP_HOST} == example.com")
 *     // { start: 16, end: 27, problem: "The text example.com is not in quotes." ... }
 *     expressionFault("%{REQUEST_STATU} == 503")!.unknown
 *     // { kind: "variable", name: "REQUEST_STATU" }
 */
export function expressionFault(
  text: string,
  mode: ExprMode = "condition",
): ExprFault | null {
  const reader = new Reader(text);
  if (mode === "string") reader.string();
  else reader.condition();
  if (reader.tooDeep) return null;
  return reader.fault ?? reader.unknown;
}
