/**
 * Rules about the arguments of mod_setenvif: `SetEnvIf`, `SetEnvIfNoCase`,
 * `SetEnvIfExpr`, `BrowserMatch` and `BrowserMatchNoCase`, and the value of
 * `SetEnv`. The server accepts every line these rules report.
 */
import {
  hasCapturingGroup,
  scanExpr,
  type ConfigModel,
  type EnvSetter,
  type ExprRegex,
  type NodeContext,
  type SetEnvIfLine,
  type SetterMatch,
  type Tri,
} from "../analysis/index.ts";
import type { Argument, Directive, Node, Range } from "../ast.ts";
import type { Fix, Severity } from "../diagnostic.ts";
import type { Rule } from "./types.ts";

// Severity in this file. A line that the server accepts and that never does
// its work is a warning, as in the other rule groups. It is an error when
// the harm is direct: the variable it should set decides who gets in
// (`accessHarm`), or the server answers 500.
//
// Fixes in this file are all "manual". Each one makes a line work that did
// nothing before, or changes a value, so the server behaves differently
// afterwards. A person has to agree to that.

const MANUAL = "https://httpd.apache.org/docs/2.4/mod/mod_setenvif.html";

const FAMILY = [
  "SetEnvIf",
  "SetEnvIfNoCase",
  "SetEnvIfExpr",
  "BrowserMatch",
  "BrowserMatchNoCase",
];

/** True when the final text of an argument is not known: it is missing, or holds a template tag or a `${...}`. */
const unsure = (argument: Argument | null | undefined): boolean =>
  !argument || argument.templated || (argument.variables?.length ?? 0) > 0;

const words = (text: string): Set<string> => new Set(text.split(" "));

/** A `$0` to `$9` that the server replaces. `\$1` is a literal dollar sign. */
const BACKREFERENCE = /(?<!\\)\$[0-9]/;

const span = (from: Argument, to: Argument): Range => ({
  start: from.range.start,
  end: to.range.end,
});

/**
 * True when lines that the file does not show can set a variable: the file
 * is one part of a configuration, or a .htaccess file under a main config.
 */
export const isPartial = (model: ConfigModel): boolean =>
  !model.wholeConfig || model.fileKind === "htaccess";

const isModEnv = (setter: EnvSetter): boolean =>
  setter.kind === "SetEnv" || setter.kind === "PassEnv";

/** True when the setter's place can apply to the requests the reader sees. */
export const reaches = (match: SetterMatch): boolean =>
  match.scope === "same" ||
  match.scope === "enclosing" ||
  match.scope === "enclosed" ||
  match.scope === "unknown";

/**
 * Whether a macro used around `node` may set the variable before mod_env
 * runs, with a line of the SetEnvIf family or a RewriteRule: "yes" when
 * such a line names it, "unknown" when a body may set a name that is not
 * known, as with a parameter. A `SetEnv` in a body does not count: it runs
 * as late as one outside. A rule that says "nothing sets this in time" asks
 * here first.
 */
export function setEarlyByMacro(
  model: ConfigModel,
  node: Node,
  variable: string,
  where?: NodeContext,
): Tri {
  const key = variable.toLowerCase();
  let answer: Tri = "no";
  for (const use of model.macros.usesReaching(node, where)) {
    const named = use.setters.some(
      (setter) =>
        setter.key === key &&
        !setter.unset &&
        (setter.kind === "SetEnvIf" || setter.kind === "RewriteRule"),
    );
    if (named) return "yes";
    if (use.opaque) answer = "unknown";
  }
  return answer;
}

const accessCache = new WeakMap<ConfigModel, Set<string>>();

/**
 * The variables that decide access: those an access control line reads, and
 * those tested by a SetEnvIf line that sets one of them. Worked out once
 * for the file, so a long chain costs one pass.
 */
function accessVariables(model: ConfigModel): Set<string> {
  const known = accessCache.get(model);
  if (known) return known;
  /** For a variable, the variables tested by the lines that set it. */
  const testedFor = new Map<string, string[]>();
  const queue: string[] = [];
  for (const reader of model.env.readers) {
    if (reader.accessControl) queue.push(reader.key);
    if (reader.kind !== "setenvif-attribute") continue;
    if (reader.node.type !== "directive") continue;
    for (const setter of model.env.settersIn(reader.node)) {
      const tested = testedFor.get(setter.key);
      if (tested) tested.push(reader.key);
      else testedFor.set(setter.key, [reader.key]);
    }
  }
  const found = new Set<string>();
  for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
    if (found.has(key)) continue;
    found.add(key);
    queue.push(...(testedFor.get(key) ?? []));
  }
  accessCache.set(model, found);
  return found;
}

/**
 * The variable of a line that decides who gets in: `Require env`,
 * `Require expr`, `Allow` or `Deny` reads it, or a line that feeds one of
 * those does. Null when the line has none. A line of this kind that does
 * not work opens a door or locks everyone out, which is an error and not a
 * warning.
 */
function accessVariableOf(
  model: ConfigModel,
  directive: Directive,
): string | null {
  const used = accessVariables(model);
  if (used.size === 0) return null;
  const setter = model.env
    .settersIn(directive)
    .find((each) => used.has(each.key));
  return setter?.name ?? null;
}

/** What a finding on such a line adds: the level, and the sentence that says why. */
interface AccessHarm {
  severity: Severity | undefined;
  note: string;
}

function accessHarm(model: ConfigModel, directive: Directive): AccessHarm {
  const variable = accessVariableOf(model, directive);
  return variable === null
    ? { severity: undefined, note: "" }
    : {
        severity: "error",
        note: ` An access rule reads ${variable}, so who gets in depends on this line.`,
      };
}

interface ExprRewrite {
  /** The new first argument, quotes included. */
  test: string;
  fix: Fix;
}

/**
 * Turns `SetEnvIf NAME regex vars...` into
 * `SetEnvIfExpr "<operand> =~ /regex/" vars...`, where `operand` reads the
 * value the writer meant. Null when the regex cannot be carried over as
 * written, or when the new line would not fill `$0` to `$9` the same way.
 */
function rewriteAsExpr(
  line: SetEnvIfLine,
  operand: string,
): ExprRewrite | null {
  const { directive, regex } = line;
  const attribute = line.attribute?.arg;
  if (!attribute || !regex || unsure(regex) || !regex.closed) return null;
  if (directive.continuations) return null;
  if (regex.value === "" || /[\r\n]/.test(regex.value)) return null;
  // The text between the new quotes goes through the same unescaping as the
  // old argument did, so it can be copied as written when it has no quote.
  const inner = regex.quote === null ? regex.raw : regex.raw.slice(1, -1);
  if (inner.includes('"')) return null;
  if (regex.quote === "'" && inner.includes("\\")) return null;
  let open: string;
  let close: string;
  if (!regex.value.includes("/")) [open, close] = ["/", "/"];
  else if (!regex.value.includes("#")) [open, close] = ["m#", "#"];
  else return null;
  // SetEnvIfExpr fills $0 to $9 only from a regex that has a group.
  const usesGroups = line.variables.some(
    (variable) => variable.value !== null && BACKREFERENCE.test(variable.value),
  );
  if (usesGroups && !hasCapturingGroup(regex.value)) return null;
  const test = `"${operand} =~ ${open}${inner}${close}${line.noCase ? "i" : ""}"`;
  return {
    test,
    fix: {
      title: `Replace with SetEnvIfExpr ${test}`,
      // The line then reads another value, and its regex moves into an expression: worth a look.
      applicability: "manual",
      edits: [
        { range: directive.nameRange, newText: "SetEnvIfExpr" },
        { range: span(attribute, regex), newText: test },
      ],
    },
  };
}

// setenvif-expr-attribute

/** Text that is an expression, not a regular expression for a header value. */
const EXPRESSION_SHAPE =
  /%\{|==|!=|=~|!~|&&|\|\||\b(?:reqenv|req|env)\s*\(|^\s*!?\s*-[A-Za-z]+\s|^\s*(?:true|false)\s*$/i;

/**
 * The expression with its strings and regular expressions replaced by
 * spaces, so that only operators and names are left to look at. Every
 * character keeps its place.
 */
function operatorsOf(text: string, regexes: readonly ExprRegex[]): string {
  const starts = new Map(regexes.map((regex) => [regex.start, regex.end]));
  let out = "";
  let i = 0;
  while (i < text.length) {
    let end = starts.get(i);
    const ch = text[i]!;
    if (end === undefined && (ch === "'" || ch === '"')) {
      end = i + 1;
      while (end < text.length && text[end] !== ch) {
        end += text[end] === "\\" ? 2 : 1;
      }
      end = Math.min(end + 1, text.length);
    }
    if (end === undefined) {
      out += ch;
      i++;
    } else {
      out += " ".repeat(Math.max(end, i + 1) - i);
      i = Math.max(end, i + 1);
    }
  }
  return out;
}

/** The words an expression may hold that are neither a call nor an operator such as `-eq`. */
const EXPRESSION_WORDS = new Set(["true", "false", "in"]);

/**
 * False when the text has a bare word, as in `foo == bar`. The expression
 * parser refuses one, so SetEnvIfExpr with this text would stop the server
 * from starting.
 */
function hasOnlyExpressionWords(text: string): boolean {
  const scan = scanExpr(text);
  let bare = operatorsOf(text, scan.regexes);
  for (const reference of scan.references) {
    if (reference.form !== "percent") continue;
    bare =
      bare.slice(0, reference.start) +
      " ".repeat(reference.end - reference.start) +
      bare.slice(reference.end);
  }
  for (const word of bare.matchAll(/(?<![-\w$])[A-Za-z_]\w*/g)) {
    if (EXPRESSION_WORDS.has(word[0].toLowerCase())) continue;
    if (!/^\s*\(/.test(bare.slice(word.index + word[0].length))) return false;
  }
  return true;
}

const exprAttribute: Rule = {
  meta: {
    id: "setenvif-expr-attribute",
    severity: "warning",
    description:
      '"SetEnvIf Expr" tests a request header named Expr; it does not evaluate an expression.',
    url: `${MANUAL}#setenvifexpr`,
  },
  check({ model, report }) {
    for (const directive of model.directives("SetEnvIf", "SetEnvIfNoCase")) {
      const [attribute, test] = directive.args;
      if (!attribute || unsure(attribute)) continue;
      if (attribute.value.toLowerCase() !== "expr") continue;
      const noCase = directive.name.toLowerCase() === "setenvifnocase";
      const isExpression =
        test !== undefined &&
        !unsure(test) &&
        EXPRESSION_SHAPE.test(test.value);
      if (!isExpression) {
        report({
          at: attribute.range,
          // A header of that name may be meant.
          severity: "information",
          message: `${directive.name} ${attribute.raw} tests a request header named "Expr" with a regular expression. If an expression was meant, use SetEnvIfExpr.`,
        });
        continue;
      }
      // Clients send no such header, so the variable is never set, and a
      // client that does send one sets it at will.
      const harm = accessHarm(model, directive);
      // The line can be carried over as it is when the expression is one
      // argument and a variable follows it.
      const oneArgument =
        test.quote !== null || /^(?:true|false)$/i.test(test.value);
      const sameLine =
        directive.nameRange.start.line === attribute.range.end.line;
      const fixable =
        !noCase &&
        oneArgument &&
        sameLine &&
        directive.args.length > 2 &&
        hasOnlyExpressionWords(test.value);
      report({
        at: attribute.range,
        severity: harm.severity,
        message: `${directive.name} ${attribute.raw} tests a request header named "Expr" with a regular expression; it does not evaluate an expression. Use SetEnvIfExpr${
          noCase
            ? ', and put the "i" flag on a regex inside the expression if case must not matter'
            : ""
        }.${harm.note}`,
        fixes: fixable
          ? [
              {
                title: "Replace with SetEnvIfExpr",
                // The server refuses to start when the text is not a valid expression.
                applicability: "manual",
                edits: [
                  {
                    range: {
                      start: directive.nameRange.start,
                      end: attribute.range.end,
                    },
                    newText: "SetEnvIfExpr",
                  },
                ],
              },
            ]
          : undefined,
      });
    }
  },
};

// setenvif-server-variable-attribute

/** CGI names of request headers, with the header each one stands for. */
const HEADER_OF: Readonly<Record<string, string>> = {
  HTTP_HOST: "Host",
  HTTP_USER_AGENT: "User-Agent",
  HTTP_REFERER: "Referer",
  HTTP_COOKIE: "Cookie",
  HTTP_ACCEPT: "Accept",
  HTTP_FORWARDED: "Forwarded",
  HTTP_PROXY_CONNECTION: "Proxy-Connection",
  CONTENT_TYPE: "Content-Type",
  CONTENT_LENGTH: "Content-Length",
};

/** Expression variables whose value is final before the first SetEnvIf line runs. */
const READY_IN_EXPR = words(
  "QUERY_STRING THE_REQUEST HTTPS SERVER_NAME SERVER_PORT SERVER_PROTOCOL " +
    "SERVER_ADMIN SERVER_SOFTWARE REQUEST_SCHEME REMOTE_PORT IPV6 IS_SUBREQ " +
    "API_VERSION TIME TIME_YEAR TIME_MON TIME_DAY TIME_HOUR TIME_MIN TIME_SEC " +
    "TIME_WDAY CONN_REMOTE_ADDR",
);

/** Expression variables that are only known once the request is mapped to a file. */
const MAPPED_IN_EXPR = words(
  "DOCUMENT_ROOT REQUEST_FILENAME SCRIPT_FILENAME PATH_INFO CONTEXT_PREFIX " +
    "CONTEXT_DOCUMENT_ROOT",
);

/** Values the server works out after every SetEnvIf line has run. */
const SET_LATER = words("REMOTE_USER REMOTE_IDENT AUTH_TYPE HANDLER");

/** CGI and mod_rewrite names that are not expression variables. */
const NOT_IN_EXPR = words(
  "SCRIPT_NAME PATH_TRANSLATED GATEWAY_INTERFACE SCRIPT_URL SCRIPT_URI",
);

type ServerVariableKind =
  | "header"
  | "ready"
  | "tls"
  | "mapped"
  | "later"
  | "other"
  | "forgeable";

/** `HTTP_X_FORWARDED_FOR` gives `X-Forwarded-For`. */
const headerFromCgiName = (upper: string): string =>
  upper
    .slice(5)
    .split("_")
    .map((part) => part.charAt(0) + part.slice(1).toLowerCase())
    .join("-");

/**
 * Says what kind of server variable a SetEnvIf attribute names, or null for
 * anything that can be a real request header.
 */
function serverVariableKind(written: string): ServerVariableKind | null {
  const upper = written.toUpperCase();
  // A single word in mixed case may be a header of that name ("Time").
  const oneCase = written === upper || written === written.toLowerCase();
  if (!upper.includes("_") && !oneCase) return null;
  if (upper === "UNIQUE_ID") return "forgeable";
  if (upper.startsWith("REDIRECT_") && upper.length > 9) return "forgeable";
  // mod_session's variable, not a copy of a request header.
  if (upper === "HTTP_SESSION") return null;
  if (upper in HEADER_OF) return "header";
  if (/^HTTP_[A-Z0-9]+(?:_[A-Z0-9]+)*$/.test(upper)) return "header";
  if (READY_IN_EXPR.has(upper)) return "ready";
  if (upper.startsWith("SSL_") && upper.length > 4) return "tls";
  if (MAPPED_IN_EXPR.has(upper)) return "mapped";
  if (SET_LATER.has(upper)) return "later";
  if (NOT_IN_EXPR.has(upper)) return "other";
  return null;
}

const serverVariableAttribute: Rule = {
  meta: {
    id: "setenvif-server-variable-attribute",
    severity: "warning",
    description:
      "SetEnvIf is given the name of a server variable, which it reads as a request header that the client controls.",
    url: `${MANUAL}#setenvif`,
  },
  check({ model, report }) {
    for (const directive of model.directives("SetEnvIf", "SetEnvIfNoCase")) {
      const line = model.setEnvIf(directive);
      const attribute = line?.attribute;
      if (!line || !attribute?.arg || attribute.kind !== "name") continue;
      if (unsure(attribute.arg)) continue;
      const kind = serverVariableKind(attribute.value);
      if (kind === null) continue;
      const context = model.context(directive);
      const resolution = model.env.resolveAt(
        attribute.value,
        directive,
        context.perDirectory ? "header-parser" : "post-read-request",
      );
      if (resolution.known) continue;
      // A line of the file sets a variable of this name in time: the
      // writer's own variable, which setenvif-env-chain-spoofable looks at.
      if (resolution.visible.length > 0) continue;
      // SetEnv and PassEnv run too late for it: env-setenv-too-late says so.
      if (resolution.reaching.some((match) => isModEnv(match.setter))) continue;
      const upper = attribute.value.toUpperCase();
      // HTTPS and the SSL_ names are the ones configs set by hand, behind a
      // proxy that ends TLS. A line that is not followed here may do that.
      const setByHand = upper === "HTTPS" || kind === "tls";
      if (setByHand && resolution.opaque) continue;
      const macro = setEarlyByMacro(model, directive, attribute.value);
      if (macro === "yes" || (setByHand && macro === "unknown")) continue;
      // A setter that runs later or for other requests. The line is still
      // wrong, but the writer means that variable, so no rewrite is offered.
      const stray =
        resolution.setterCount === 0
          ? undefined
          : model.env
              .settersOf(attribute.value)
              .find((setter) => !setter.unset);
      const raw = attribute.arg.raw;
      const lead = `${directive.name} reads ${raw} as the name of a request header`;
      const sees = stray
        ? `The ${stray.directive.name} on line ${stray.directive.range.start.line + 1} does not set ${raw} before this line runs, so ${directive.name} sees only a request header of that name, which a client can send`
        : `${lead}, so it sees only what a client sends under that name`;
      if (kind === "forgeable") {
        const rewrite = rewriteAsExpr(line, `reqenv('${attribute.value}')`);
        const variable = line.variables[0]?.name || "VAR";
        const example =
          rewrite?.test ??
          (upper === "UNIQUE_ID"
            ? `"reqenv('UNIQUE_ID') =~ /(.+)/" ${variable}=$1`
            : `"reqenv('${attribute.value}') =~ /regex/"`);
        // At server level mod_setenvif may run before mod_unique_id, and the
        // new line would read an empty value: env-unique-id-at-server-level.
        const inSection =
          upper === "UNIQUE_ID" && !context.perDirectory
            ? ', inside a section such as <Location "/">, where UNIQUE_ID is set by then'
            : "";
        report({
          at: attribute.arg.range,
          message: `${directive.name} looks for a request header named ${raw} before the variable, so a client can choose the value. Read the variable only${inSection}: SetEnvIfExpr ${example}.`,
          fixes: rewrite ? [rewrite.fix] : undefined,
        });
        continue;
      }
      // The server sets it in time here, as SCRIPT_URL inside a <Directory>.
      if (resolution.status === "auto") continue;
      // The test sees what a client sends, or nothing at all.
      const harm = accessHarm(model, directive);

      if (kind === "header") {
        const header = HEADER_OF[upper] ?? headerFromCgiName(upper);
        report({
          at: attribute.arg.range,
          severity: harm.severity,
          message: `${
            stray
              ? `${sees}. To test the request header, write its name: ${header}.`
              : `${lead}, and browsers send no header with that name. Write the header name instead: ${header}.`
          }${harm.note}`,
          fixes: stray
            ? undefined
            : [
                {
                  title: `Replace ${raw} with ${header}`,
                  // The line starts to match real requests, so its variables are set where they were not before.
                  applicability: "manual",
                  edits: [{ range: attribute.arg.range, newText: header }],
                },
              ],
        });
        continue;
      }
      if (kind === "ready" || kind === "tls") {
        const rewrite =
          kind === "ready" ? rewriteAsExpr(line, `%{${upper}}`) : null;
        const example = rewrite?.test ?? `"%{${upper}} =~ /regex/"`;
        const advice = `To test the server's own value, use SetEnvIfExpr ${example}.`;
        if (setByHand && !stray && isPartial(model)) {
          // Another file may set the variable early, which is common behind a
          // proxy. The same level as env-ssl-variable-too-late gives such a read.
          report({
            at: attribute.arg.range,
            severity: "information",
            message: `Unless another file sets a variable named ${upper} earlier, ${directive.name} sees only a request header of that name, which a client can send. ${advice}`,
          });
          continue;
        }
        report({
          at: attribute.arg.range,
          severity: harm.severity,
          message: `${sees}. ${advice}${harm.note}`,
          fixes: rewrite && !stray ? [rewrite.fix] : undefined,
        });
        continue;
      }
      let tail: string;
      if (kind === "mapped") {
        tail = `To test the server's own value, use SetEnvIfExpr with %{${upper}} inside a section such as <Directory>, where the server knows it.`;
      } else if (kind === "later") {
        tail = `The server sets its own ${upper} after every SetEnvIf line has run, so test it in a line that runs later, such as Header with "expr=".`;
      } else {
        tail = `The server's own ${upper} does not exist when this line runs; to test the request path, use Request_URI.`;
      }
      report({
        at: attribute.arg.range,
        severity: harm.severity,
        message: `${sees}. ${tail}${harm.note}`,
      });
    }
  },
};

// setenvif-attribute-not-a-name

const NAME_CHARS = "[-A-Za-z0-9_]";
const PERCENT_FORM = /^%\{([^{}]+)\}([A-Za-z]?)$/;
const SPACED_WORDS = new RegExp(`^${NAME_CHARS}+(?:\\s+${NAME_CHARS}+)+$`);
const FUNCTION_CALL =
  /^(?:req|http|req_novary|reqenv|env|osenv|note|resp)\(\s*(['"])[^'"]*\1\s*\)$/i;
const NAME_WITH_COLON = new RegExp(`^(${NAME_CHARS}+):$`);
/**
 * True when a pattern only matches text with a space or a tab in it. No
 * header name has one.
 */
function needsWhitespace(pattern: string): boolean {
  // In a group or beside "|" the space may belong to a part that is optional,
  // and "(?x)" makes the server skip it.
  if (/[(|]/.test(pattern)) return false;
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    let ch = pattern[i]!;
    const escaped = ch === "\\";
    if (escaped) ch = pattern[++i] ?? "";
    if (inClass) {
      if (!escaped && ch === "]") inClass = false;
    } else if (!escaped && ch === "[") inClass = true;
    else if (ch === " " || ch === "\t") {
      // "a ?b" and "a *b" also match without the space.
      if (!/[?*{]/.test(pattern[i + 1] ?? "")) return true;
    }
  }
  return false;
}
const NAME_EQUALS = new RegExp(`^${NAME_CHARS}+=${NAME_CHARS}*$`);

interface AttributeAdvice {
  /** What to do, as a sentence. */
  text: string;
  /** The header name that was certainly meant, when there is one. */
  header?: string;
}

const writeHeader = (name: string): AttributeAdvice => ({
  text: `Write the header name: ${name}.`,
  header: name,
});

/**
 * What to write instead of an attribute that can never match a header name.
 * Null for an attribute that is a header name or may be a deliberate pattern
 * over header names.
 */
function adviceForAttribute(value: string): AttributeAdvice | null {
  if (/%\{[A-Za-z]/.test(value)) {
    const form = PERCENT_FORM.exec(value);
    const name = form?.[1] ?? "";
    if (form && /^[-A-Za-z0-9_]+$/.test(name)) {
      const upper = name.toUpperCase();
      if (form[2] === "i") return writeHeader(name);
      if (form[2] === "e") {
        return {
          text: `Use SetEnvIfExpr "reqenv('${name}') =~ /regex/" instead.`,
        };
      }
      if (form[2] === "" && serverVariableKind(upper) === "header") {
        return writeHeader(HEADER_OF[upper] ?? headerFromCgiName(upper));
      }
      if (form[2] === "") {
        return { text: `Use SetEnvIfExpr "%{${name}} =~ /regex/" instead.` };
      }
    }
    return {
      text: "Write a header name here, or test an expression with SetEnvIfExpr.",
    };
  }
  if (SPACED_WORDS.test(value)) {
    return {
      text: `Write the header name with hyphens: ${value.split(/\s+/).join("-")}.`,
    };
  }
  if (FUNCTION_CALL.test(value)) {
    return {
      text: `Use SetEnvIfExpr "${value.replaceAll('"', "'")} =~ /regex/" instead.`,
    };
  }
  const colon = NAME_WITH_COLON.exec(value);
  if (colon) {
    return {
      text: `Write the header name without the colon: ${colon[1]}.`,
      header: colon[1],
    };
  }
  if (NAME_EQUALS.test(value)) {
    return {
      text: "Write the arguments in this order: header name, regular expression, variables to set.",
    };
  }
  if (needsWhitespace(value)) {
    return { text: "Write a header name here; none has a space." };
  }
  return null;
}

const attributeNotAName: Rule = {
  meta: {
    id: "setenvif-attribute-not-a-name",
    severity: "warning",
    description:
      "The first argument of SetEnvIf is written as %{VAR} or holds a space, so it is taken as a pattern over header names and never matches.",
    url: `${MANUAL}#setenvif`,
  },
  check({ model, report }) {
    for (const directive of model.directives("SetEnvIf", "SetEnvIfNoCase")) {
      const attribute = model.setEnvIf(directive)?.attribute;
      if (!attribute?.arg || attribute.kind !== "header-regex") continue;
      if (unsure(attribute.arg)) continue;
      const advice = adviceForAttribute(attribute.value);
      if (advice === null) continue;
      const { header } = advice;
      // The variables of the line are never set.
      const harm = accessHarm(model, directive);
      report({
        at: attribute.arg.range,
        severity: harm.severity,
        message: `${directive.name} takes ${attribute.arg.raw} as a pattern for request header names, and no header name matches it, so this line never applies. ${advice.text}${harm.note}`,
        fixes:
          header === undefined
            ? undefined
            : [
                {
                  title: `Replace ${attribute.arg.raw} with ${header}`,
                  // The line starts to match requests, so its variables are set where they were not before.
                  applicability: "manual",
                  edits: [{ range: attribute.arg.range, newText: header }],
                },
              ],
      });
    }
  },
};

// setenvif-value-not-expanded

const FUNCTIONS =
  "md5|sha1|base64|unbase64|escape|unescape|tolower|toupper|req|http|" +
  "req_novary|resp|reqenv|env|osenv|note|file|filesize|ldap|replace";
/** A call whose argument is a string, a `%{...}` or another call: text that was meant to be evaluated. */
const FUNCTION_IN_VALUE = new RegExp(
  `\\b(?:${FUNCTIONS})\\(\\s*(?:['"]|%\\{|(?:${FUNCTIONS})\\()`,
  "i",
);
/** The inside of a `%{...}` that names a variable or a function, as opposed to a date format. */
const REFERENCE = /^[A-Za-z_][-A-Za-z0-9_]*(?::.*)?$/s;

interface Piece {
  start: number;
  end: number;
}

/** The index after the `%{...}` that opens at `at`, or -1 when it is not closed. */
function percentEnd(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text.startsWith("%{", i)) {
      depth++;
      i++;
    } else if (text[i] === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** The index after the `)` that closes the `(` at `open`, or the end of the text. */
function callEnd(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

/** The first `%{NAME}` or `%{function:...}` of a value, with the format letter after it. */
function percentPiece(value: string): Piece | null {
  for (
    let at = value.indexOf("%{");
    at !== -1;
    at = value.indexOf("%{", at + 2)
  ) {
    const close = percentEnd(value, at);
    if (close === -1) return null;
    if (!REFERENCE.test(value.slice(at + 2, close - 1))) continue;
    // "%{NAME}e" and "%{NAME}i" are the header and log formats.
    const letter = /^[a-z](?![A-Za-z0-9_])/i.test(value.slice(close));
    return { start: at, end: letter ? close + 1 : close };
  }
  return null;
}

/** The first part of a value that the writer expected the server to evaluate. */
function unexpandedPiece(value: string): Piece | null {
  const percent = percentPiece(value);
  const found = FUNCTION_IN_VALUE.exec(value);
  const call = found
    ? {
        start: found.index,
        end: callEnd(value, value.indexOf("(", found.index)),
      }
    : null;
  if (percent && call) return call.start < percent.start ? call : percent;
  return percent ?? call;
}

/** The variable a piece copies, when it is nothing but a read of one variable. */
function copiedVariable(piece: string): string | null {
  const match =
    /^%\{([-A-Za-z0-9_]+)\}e$/.exec(piece) ??
    /^%\{(?:reqenv|env):([-A-Za-z0-9_]+)\}$/i.exec(piece) ??
    /^(?:reqenv|env)\(\s*['"]([-A-Za-z0-9_]+)['"]\s*\)$/i.exec(piece);
  return match?.[1] ?? null;
}

/** How a RewriteRule reads a variable. mod_ssl's own are not in the environment yet when it runs. */
const rewriteSource = (variable: string): string => {
  const upper = variable.toUpperCase();
  if (upper === "HTTPS") return "%{HTTPS}";
  return upper.startsWith("SSL_") ? `%{SSL:${upper}}` : `%{ENV:${variable}}`;
};

const valueNotExpanded: Rule = {
  meta: {
    id: "setenvif-value-not-expanded",
    severity: "warning",
    description:
      "A value of SetEnv or of the SetEnvIf family holds %{...} or a function call, which is stored as literal text.",
    url: `${MANUAL}#setenvif`,
  },
  check({ model, report }) {
    const check = (
      directive: Directive,
      argument: Argument,
      name: string,
      value: string,
      offset: number,
      family: boolean,
    ): void => {
      const piece = unexpandedPiece(value);
      if (!piece) return;
      const text = value.slice(piece.start, piece.end);
      const copied = copiedVariable(text);
      const header = /^%\{([-A-Za-z0-9_]+)\}i$/.exec(text)?.[1];
      let advice: string;
      if (copied !== null) {
        advice = `To copy ${copied}, use RewriteRule ^ - [E=${name}:${rewriteSource(copied)}].`;
      } else if (header !== undefined) {
        advice = `To copy the header, use SetEnvIf ${header} "(.*)" ${name}=$1.`;
      } else {
        advice = `Compute the value in the test of a SetEnvIfExpr line and capture it with a group, as in SetEnvIfExpr "... =~ /(.+)/" ${name}=$1.`;
      }
      report({
        at: model.rangeIn(argument, offset + piece.start, offset + piece.end),
        message: `${directive.name} stores ${text} as literal text: ${
          family
            ? "only $0 to $9 are replaced in a value"
            : "nothing in the value is evaluated"
        }. ${advice}`,
      });
    };

    for (const directive of model.directives("SetEnv")) {
      const [name, value] = directive.args;
      if (!name || !value || directive.args.length !== 2) continue;
      if (unsure(name) || unsure(value)) continue;
      check(directive, value, name.value, value.value, 0, false);
    }
    for (const directive of model.directives(...FAMILY)) {
      const line = model.setEnvIf(directive);
      if (!line) continue;
      for (const variable of line.variables) {
        if (variable.value === null || unsure(variable.arg)) continue;
        check(
          directive,
          variable.arg,
          variable.name,
          variable.value,
          variable.name.length + 1,
          true,
        );
      }
    }
  },
};

// setenvif-quoted-value-split

/** `VAR="text` or `VAR='text`: a quote that opens in the middle of a word and is not closed in it. */
const OPENING_WORD = /^([^=!"'\s][^="'\s]*)=(["'])(.*)$/s;

const list = (names: string[]): string =>
  names.length === 1
    ? names[0]!
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * Square brackets set the pieces of a split value apart: each one holds a
 * quote mark of its own, and quote marks around it could not be told from it.
 */
const piece = (text: string): string => `[${text}]`;

const quotedValueSplit: Rule = {
  meta: {
    id: "setenvif-quoted-value-split",
    severity: "warning",
    description:
      'VAR="two words" in the SetEnvIf family is split at the space into two variables.',
    url: `${MANUAL}#setenvif`,
  },
  check({ model, document, report }) {
    for (const directive of model.directives(...FAMILY)) {
      const line = model.setEnvIf(directive);
      if (!line) continue;
      const args = directive.args;
      // The variables come after the attribute and the regex, or after the one test.
      const start =
        line.family === "SetEnvIf" || line.family === "SetEnvIfNoCase" ? 2 : 1;
      for (let i = start; i < args.length; i++) {
        const opening = args[i]!;
        if (opening.quote !== null || unsure(opening)) continue;
        const match = OPENING_WORD.exec(opening.raw);
        if (!match) continue;
        const name = match[1]!;
        const quote = match[2]!;
        if (match[3]!.includes(quote)) continue;
        // The words up to the one that ends in the same quote. The other
        // kind of quote inside a word is plain text, as in "it's fine".
        let j = i + 1;
        while (
          j < args.length &&
          args[j]!.quote === null &&
          !unsure(args[j]) &&
          !args[j]!.raw.includes(quote)
        ) {
          j++;
        }
        const closing = args[j];
        if (!closing || closing.quote !== null || unsure(closing)) continue;
        if (!closing.raw.endsWith(quote)) continue;
        if (closing.raw.slice(0, -1).includes(quote)) continue;

        const range = span(opening, closing);
        const written = document.text.slice(
          range.start.offset,
          range.end.offset,
        );
        const inside = written.slice(name.length + 2, -1);
        // The new quotes must not be a character of the value.
        const wrap = inside.includes('"') ? "'" : '"';
        const whole = `${wrap}${name}=${inside}${wrap}`;
        const extras = args
          .slice(i + 1, j + 1)
          .map((word) => word.raw.replace(/=.*$/s, ""));
        const sameLine = range.start.line === range.end.line;
        report({
          at: range,
          message: `The server splits this at the space: ${name} gets the value ${piece(opening.raw.slice(name.length + 1))}, with the quote mark in it, and ${
            extras.length === 1
              ? `a second variable named ${piece(extras[0]!)} is set`
              : `variables named ${list(extras.map(piece))} are set`
          }. Quote the whole argument: ${sameLine ? whole : `"${name}=..."`}.`,
          fixes:
            sameLine && !written.includes("\\")
              ? [
                  {
                    title: `Quote the whole argument: ${whole}`,
                    // The variable gets another value, and the extra variables are gone.
                    applicability: "manual",
                    edits: [{ range, newText: whole }],
                  },
                ]
              : undefined,
        });
        i = j;
      }
    }
  },
};

// setenvif-env-chain-spoofable

/** Request headers that a config may also use as a variable name by accident of spelling. */
const REQUEST_HEADERS = words(
  "accept authorization cache-control connection cookie date dnt expect " +
    "forwarded from host origin pragma range referer te upgrade user-agent " +
    "via warning",
);
const REQUEST_HEADER_PREFIX =
  /^(?:x-|sec-|accept-|if-|proxy-|content-|access-control-)/;

/** True for a name that is a usual request header, so testing it means the header. */
export const isRequestHeader = (name: string): boolean => {
  const lower = name.toLowerCase();
  return REQUEST_HEADERS.has(lower) || REQUEST_HEADER_PREFIX.test(lower);
};

const envChainSpoofable: Rule = {
  meta: {
    id: "setenvif-env-chain-spoofable",
    severity: "information",
    description:
      "A SetEnvIf tests a variable set by an earlier SetEnvIf, which a client can override with a request header of the same name.",
    url: `${MANUAL}#setenvif`,
  },
  check({ model, report }) {
    for (const reader of model.env.readers) {
      if (reader.kind !== "setenvif-attribute") continue;
      if (reader.node.type !== "directive") continue;
      if (isRequestHeader(reader.name)) continue;
      const line = model.setEnvIf(reader.node);
      if (!line) continue;
      // mod_env runs later than every SetEnvIf, so a visible setter is a
      // SetEnvIf-family line or a RewriteRule.
      if (model.env.resolve(reader).visible.length === 0) continue;
      const rewrite = rewriteAsExpr(line, `reqenv('${reader.name}')`);
      const example = rewrite?.test ?? `"reqenv('${reader.name}') =~ /regex/"`;
      const forAccess = accessVariableOf(model, reader.node) !== null;
      const severity: Severity = forAccess ? "warning" : "information";
      report({
        at: reader.range,
        severity,
        message: `A client can choose the result of this test by sending a request header named "${reader.name}"${
          forAccess
            ? ", and the result is used for access control"
            : `, which ${reader.node.name} reads before the variable`
        }. Use SetEnvIfExpr ${example}, which reads the variable only.`,
        fixes: rewrite ? [rewrite.fix] : undefined,
      });
    }
  },
};

// setenvifexpr-backref-without-match

/**
 * What `$0` to `$9` hold at one moment of evaluating an expression:
 *
 * - "none": no regex with a group has run. The value is undefined: the
 *   server answers 500 (AH01505) or uses what an earlier line left.
 * - "filled": the last regex with a group that ran has matched.
 * - "literal": it has not matched. The server then stores the text `$1`.
 *
 * Measured on httpd 2.4.67. A regex without a group changes nothing.
 */
type Captures = "none" | "filled" | "literal";

/** The states the captures can be in when a part of an expression ends true, and when it ends false. */
interface Outcome {
  whenTrue: Set<Captures>;
  whenFalse: Set<Captures>;
}

type ExprPart =
  /** A test without a regex that has a group: it changes no capture. */
  | { type: "test" }
  | { type: "match"; negated: boolean }
  | { type: "not"; part: ExprPart }
  | { type: "and" | "or"; parts: ExprPart[] };

const union = (a: Set<Captures>, b: Set<Captures>): Set<Captures> =>
  new Set([...a, ...b]);

/**
 * Follows the server through a part: it goes from left to right and stops
 * at an "&&" or "||" as soon as the result is known, so a match to the
 * right of a true "||" branch is not tried.
 */
function follow(part: ExprPart, before: Set<Captures>): Outcome {
  switch (part.type) {
    case "test":
      return { whenTrue: before, whenFalse: before };
    case "match": {
      const hit = new Set<Captures>(["filled"]);
      const miss = new Set<Captures>(["literal"]);
      return part.negated
        ? { whenTrue: miss, whenFalse: hit }
        : { whenTrue: hit, whenFalse: miss };
    }
    case "not": {
      const inner = follow(part.part, before);
      return { whenTrue: inner.whenFalse, whenFalse: inner.whenTrue };
    }
    default: {
      const and = part.type === "and";
      let reached = before;
      let stopped = new Set<Captures>();
      for (const each of part.parts) {
        // No path of the expression gets this far.
        if (reached.size === 0) break;
        const outcome = follow(each, reached);
        stopped = union(stopped, and ? outcome.whenFalse : outcome.whenTrue);
        reached = and ? outcome.whenTrue : outcome.whenFalse;
      }
      return and
        ? { whenTrue: reached, whenFalse: stopped }
        : { whenTrue: stopped, whenFalse: reached };
    }
  }
}

/**
 * Reads the "&&", "||", "!" and parentheses of an expression. `operators`
 * is the text as `operatorsOf` gives it, so strings and regexes are blank.
 * Null when the text does not have the shape of an expression, or has a
 * regex with a group where a value is expected.
 */
function readExprParts(
  operators: string,
  regexes: readonly ExprRegex[],
): ExprPart | null {
  const matches = new Map(regexes.map((regex) => [regex.start, regex]));
  let i = 0;
  let failed = false;

  // A regex is blank in `operators`, so its start must not be skipped over.
  const skipSpace = (): void => {
    while (
      i < operators.length &&
      !matches.has(i) &&
      /\s/.test(operators[i]!)
    ) {
      i++;
    }
  };
  const startsWith = (word: string): boolean => operators.startsWith(word, i);

  const readOr = (): ExprPart => {
    const parts = [readAnd()];
    for (skipSpace(); startsWith("||"); skipSpace()) {
      i += 2;
      parts.push(readAnd());
    }
    return parts.length === 1 ? parts[0]! : { type: "or", parts };
  };
  const readAnd = (): ExprPart => {
    const parts = [readNot()];
    for (skipSpace(); startsWith("&&"); skipSpace()) {
      i += 2;
      parts.push(readNot());
    }
    return parts.length === 1 ? parts[0]! : { type: "and", parts };
  };
  const readNot = (): ExprPart => {
    skipSpace();
    // "!=" and "!~" compare; a lone "!" turns the next part around.
    if (startsWith("!") && !/[=~]/.test(operators[i + 1] ?? "")) {
      i++;
      return { type: "not", part: readNot() };
    }
    return readTest();
  };
  /** One comparison, call or group: everything up to the next "&&", "||" or ")". */
  const readTest = (): ExprPart => {
    let group: ExprPart | null = null;
    let match: ExprRegex | null = null;
    let plain = false;
    let pieces = 0;
    while (i < operators.length) {
      skipSpace();
      if (i >= operators.length) break;
      if (startsWith("&&") || startsWith("||") || startsWith(")")) break;
      const regex = matches.get(i);
      if (regex) {
        i = regex.end;
        if (regex.capturing) {
          if (match) failed = true;
          match = regex;
        }
        plain = true;
      } else if (startsWith("(")) {
        i++;
        group = readOr();
        skipSpace();
        if (startsWith(")")) i++;
        else failed = true;
      } else {
        i++;
        plain = true;
      }
      pieces++;
    }
    if (pieces === 0) failed = true;
    // Parentheses alone are a group of the expression. Next to other
    // words they hold the arguments of a call, as in md5(...).
    if (group && !plain && pieces === 1) return group;
    if (group && hasMatch(group)) failed = true;
    return match
      ? { type: "match", negated: match.operator === "!~" }
      : { type: "test" };
  };
  const hasMatch = (part: ExprPart): boolean => {
    if (part.type === "match") return true;
    if (part.type === "test") return false;
    return part.type === "not"
      ? hasMatch(part.part)
      : part.parts.some(hasMatch);
  };

  const whole = readOr();
  skipSpace();
  return failed || i < operators.length ? null : whole;
}

const backrefWithoutMatch: Rule = {
  meta: {
    id: "setenvifexpr-backref-without-match",
    severity: "error",
    description:
      "A SetEnvIfExpr value uses $0 to $9, but the expression can be true without a =~ match that fills them.",
    url: `${MANUAL}#setenvifexpr`,
  },
  check({ model, report }) {
    for (const directive of model.directives("SetEnvIfExpr")) {
      const line = model.setEnvIf(directive);
      const expression = line?.expression;
      if (!line || !expression || unsure(expression)) continue;
      let at: Range | null = null;
      let reference = "";
      for (const variable of line.variables) {
        if (variable.value === null || unsure(variable.arg)) continue;
        const match = BACKREFERENCE.exec(variable.value);
        if (!match) continue;
        const offset = variable.name.length + 1 + match.index;
        at = model.rangeIn(variable.arg, offset, offset + 2);
        reference = match[0];
        break;
      }
      if (at === null) continue;

      const { regexes } = scanExpr(expression.value);
      if (!regexes.some((regex) => regex.capturing)) {
        const why = regexes.some((regex) => regex.operator === "=~")
          ? "the regular expression of =~ has no group, so not even $0 is filled in"
          : "the expression has no =~ match with a group";
        report({
          at,
          message: `${reference} has no value here: ${why}. The server answers 500 (AH01505) or stores leftover data; capture the value with a group, as in =~ /(.+)/.`,
        });
        continue;
      }
      const parts = readExprParts(
        operatorsOf(expression.value, regexes),
        regexes,
      );
      // An expression this rule cannot follow is left alone.
      if (parts === null) continue;
      const states = follow(parts, new Set<Captures>(["none"])).whenTrue;
      // Always filled; or never true, which is not this rule's finding.
      if (states.size === 0) continue;
      if (states.size === 1 && states.has("filled")) continue;
      const remedy =
        "Join a =~ match that has a group with && and put it last.";
      if (states.size === 1 && states.has("literal")) {
        report({
          at,
          message: `Whenever this expression is true, the last =~ match with a group has failed, so the server stores the literal text ${reference}. ${remedy}`,
        });
      } else if (states.has("none")) {
        report({
          at,
          severity: "warning",
          message: `This expression can be true before any =~ match with a group has run, and the server then answers 500 (AH01505) or stores leftover data${
            states.has("literal")
              ? `; after a failed match it stores the literal text ${reference}`
              : ""
          }. ${remedy}`,
        });
      } else {
        report({
          at,
          severity: "warning",
          message: `This expression can be true after the =~ match with the group has failed, and ${reference} is then stored as the literal text ${reference}. ${remedy}`,
        });
      }
    }
  },
};

export const rules: Rule[] = [
  exprAttribute,
  serverVariableAttribute,
  attributeNotAName,
  valueNotExpanded,
  quotedValueSplit,
  envChainSpoofable,
  backrefWithoutMatch,
];
