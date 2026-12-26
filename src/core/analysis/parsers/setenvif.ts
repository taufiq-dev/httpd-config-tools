/** mod_setenvif: `SetEnvIf`, `SetEnvIfNoCase`, `SetEnvIfExpr`, `BrowserMatch` and `BrowserMatchNoCase`. */
import { nameIs, type Argument, type Directive } from "../../ast.ts";

/**
 * How mod_setenvif reads the first argument of `SetEnvIf`:
 *
 * - "special": one of six names that read a value of the request itself
 *   (`Remote_Addr`, `Request_URI` ...). A request header cannot fake them.
 * - "oid": `OID("...")`, which the manual lists as an extension of the
 *   client certificate. It is kept apart so that rules leave it alone. The
 *   2.4.67 source has no code for it and reads it as a "header-regex".
 * - "header-regex": the argument has a character outside `[-A-Za-z0-9_]`,
 *   so it is a regular expression over the names of the request headers.
 * - "name": a request header of that name and, only when the request has no
 *   such header, the request environment variable of that name.
 */
export type AttributeKind = "special" | "oid" | "header-regex" | "name";

/** The six attributes that are not header names. Compared without case. */
export const SPECIAL_ATTRIBUTES: readonly string[] = [
  "Remote_Addr",
  "Remote_Host",
  "Server_Addr",
  "Request_Method",
  "Request_Protocol",
  "Request_URI",
];

const SPECIAL_LOWER = new Set(SPECIAL_ATTRIBUTES.map((n) => n.toLowerCase()));

/**
 * Says which of the four kinds an attribute is.
 *
 *     classifyAttribute("REQUEST_URI")    // "special"
 *     classifyAttribute("User-Agent")     // "name"
 *     classifyAttribute("^X-Forwarded-")  // "header-regex"
 *     classifyAttribute("%{HTTP_HOST}")   // "header-regex" (it can never match)
 */
export function classifyAttribute(attribute: string): AttributeKind {
  if (SPECIAL_LOWER.has(attribute.toLowerCase())) return "special";
  if (/^oid\(/i.test(attribute)) return "oid";
  return /^[-A-Za-z0-9_]*$/.test(attribute) ? "name" : "header-regex";
}

export interface SetEnvIfVariable {
  arg: Argument;
  /** The variable name, without `!` and without the value. */
  name: string;
  /**
   * The text after the first `=`. Null for a bare `VAR` and for `!VAR`.
   * A bare `VAR` and an empty `VAR=` both set the variable to `1`.
   */
  value: string | null;
  /** True for `!VAR`, which removes the variable. */
  unset: boolean;
}

/** Cuts one `VAR`, `!VAR` or `VAR=value` word. */
export function parseEnvWord(arg: Argument): SetEnvIfVariable {
  const text = arg.value;
  if (text.startsWith("!")) {
    return { arg, name: text.slice(1), value: null, unset: true };
  }
  const equals = text.indexOf("=");
  return equals === -1
    ? { arg, name: text, value: null, unset: false }
    : {
        arg,
        name: text.slice(0, equals),
        value: text.slice(equals + 1),
        unset: false,
      };
}

export type SetEnvIfFamily =
  | "SetEnvIf"
  | "SetEnvIfNoCase"
  | "SetEnvIfExpr"
  | "BrowserMatch"
  | "BrowserMatchNoCase";

export interface SetEnvIfLine {
  directive: Directive;
  family: SetEnvIfFamily;
  /** True when the regular expression ignores case. */
  noCase: boolean;
  /**
   * The attribute that is tested. For `BrowserMatch` it is the `User-Agent`
   * header and `arg` is null; for `SetEnvIfExpr` there is none.
   */
  attribute: {
    arg: Argument | null;
    value: string;
    kind: AttributeKind;
  } | null;
  /** The regular expression; null for `SetEnvIfExpr`. */
  regex: Argument | null;
  /** The expression of `SetEnvIfExpr`. */
  expression: Argument | null;
  /** The variables that are set or removed when the test holds. */
  variables: SetEnvIfVariable[];
}

const FAMILIES: Readonly<Record<string, SetEnvIfFamily>> = {
  setenvif: "SetEnvIf",
  setenvifnocase: "SetEnvIfNoCase",
  setenvifexpr: "SetEnvIfExpr",
  browsermatch: "BrowserMatch",
  browsermatchnocase: "BrowserMatchNoCase",
};

/**
 * Reads a line of the `SetEnvIf` family. Null for other directives.
 *
 *     SetEnvIf Request_URI "\.gif$" object_is_image=gif !no_log
 *     // attribute { value: "Request_URI", kind: "special" }, regex "\.gif$",
 *     // variables [{ name: "object_is_image", value: "gif" }, { name: "no_log", unset: true }]
 */
export function parseSetEnvIf(directive: Directive): SetEnvIfLine | null {
  if (
    !nameIs(
      directive,
      "SetEnvIf",
      "SetEnvIfNoCase",
      "SetEnvIfExpr",
      "BrowserMatch",
      "BrowserMatchNoCase",
    )
  ) {
    return null;
  }
  const family = FAMILIES[directive.name.toLowerCase()]!;
  const args = directive.args;
  let attribute: SetEnvIfLine["attribute"] = null;
  let regex: Argument | null = null;
  let expression: Argument | null = null;
  let rest: Argument[];
  if (family === "SetEnvIfExpr") {
    expression = args[0] ?? null;
    rest = args.slice(1);
  } else if (family === "SetEnvIf" || family === "SetEnvIfNoCase") {
    const arg = args[0];
    if (arg && !arg.templated) {
      attribute = { arg, value: arg.value, kind: classifyAttribute(arg.value) };
    }
    regex = args[1] ?? null;
    rest = args.slice(2);
  } else {
    attribute = { arg: null, value: "User-Agent", kind: "name" };
    regex = args[0] ?? null;
    rest = args.slice(1);
  }
  return {
    directive,
    family,
    noCase: family === "SetEnvIfNoCase" || family === "BrowserMatchNoCase",
    attribute,
    regex,
    expression,
    variables: rest.filter((arg) => !arg.templated).map(parseEnvWord),
  };
}
