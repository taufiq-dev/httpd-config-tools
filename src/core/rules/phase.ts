/**
 * Rules about the order of a request: a variable or a header is read at a
 * moment when the line that sets it has not run yet. The server accepts
 * every line these rules report.
 */
import {
  phaseRank,
  type ConfigModel,
  type EnvReader,
  type EnvResolution,
  type EnvSetter,
  type HeaderLine,
} from "../analysis/index.ts";
import {
  ancestors,
  type Argument,
  type Directive,
  type Document,
  type Section,
} from "../ast.ts";
import type { Fix, Severity } from "../diagnostic.ts";
import { nonceReaders } from "./csp-headers.ts";
import { isPartial, isRequestHeader, setEarlyByMacro } from "./setenvif.ts";
import type { Rule } from "./types.ts";

// Severity in this file. A read that always finds the variable empty makes
// a condition that never holds: a warning, as for a line that never applies
// in the other rule groups. It is an error when the harm is direct: the
// read decides who gets in (`Require env`, `Require expr`, `Allow`,
// `Deny`), or a rewrite condition is true for every request because of it.
// In a file that is only a part of a configuration each level is one lower.
//
// Fixes in this file are all "manual": each one changes what the server
// does with a request.

const MANUAL = "https://httpd.apache.org/docs/2.4";

/** The moment mod_env (`SetEnv`, `PassEnv`) and mod_ssl (`HTTPS`, `SSL_*`) set their variables. */
const FIXUPS_ENV = phaseRank("fixups-env");

/** The moment a SetEnvIf line inside a section runs. */
const HEADER_PARSER = phaseRank("header-parser");

/** True when the final text of an argument is not known: it is missing, or holds a template tag or a `${...}`. */
const unsure = (argument: Argument | null | undefined): boolean =>
  !argument || argument.templated || (argument.variables?.length ?? 0) > 0;

const isModEnv = (setter: EnvSetter): boolean =>
  setter.kind === "SetEnv" || setter.kind === "PassEnv";

/** The reader as the user wrote it: `RewriteCond`, `<If>`, `Require env`. */
const readerWord = (reader: EnvReader): string => {
  if (reader.node.type === "section") return `<${reader.node.name}>`;
  return reader.kind === "require-env"
    ? `${reader.node.name} env`
    : reader.node.name;
};

/** The text a reader's range covers. */
const textAt = (document: Document, reader: EnvReader): string =>
  document.text.slice(reader.range.start.offset, reader.range.end.offset);

const lineOf = (directive: Directive): number => directive.range.start.line + 1;

/** One step down, for a file that is only part of a configuration. */
const inFragment = (
  model: ConfigModel,
  lower: Severity,
): Severity | undefined => (isPartial(model) ? lower : undefined);

/**
 * The level of a read that always finds its variable empty: an error when
 * it decides who gets in, a warning otherwise, and one step down in a file
 * that is only part of a configuration.
 */
const emptyReadSeverity = (model: ConfigModel, harm: boolean): Severity => {
  if (harm) return isPartial(model) ? "warning" : "error";
  return isPartial(model) ? "information" : "warning";
};

/** True when a macro used around the reader may set its variable with SetEnvIf or a RewriteRule. */
const macroMaySetEarly = (model: ConfigModel, reader: EnvReader): boolean =>
  setEarlyByMacro(model, reader.node, reader.name, reader.context) !== "no";

// env-setenv-too-late

/**
 * The fix that turns the one `SetEnv` line of a variable into a `SetEnvIf`
 * line that always matches. Null unless the new line certainly runs before
 * the reader and sets the same value.
 */
function setEnvIfFix(
  model: ConfigModel,
  reader: EnvReader,
  resolution: EnvResolution,
): { line: string; fix: Fix } | null {
  const setters = model.env.settersOf(reader.key);
  if (setters.length !== 1) return null;
  const match = resolution.reaching[0];
  if (!match) return null;
  const setter = match.setter;
  const directive = setter.directive;
  if (setter.kind !== "SetEnv" || resolution.auto !== null) return null;
  if (directive.continuations || directive.args.length !== 2) return null;
  const [name, value] = directive.args as [Argument, Argument];
  if (unsure(name) || unsure(value)) return null;
  // SetEnvIf replaces $N and reads a backslash as an escape; "VAR=" sets 1.
  if (value.value === "" || /[$\\"&\r\n]/.test(value.value)) return null;
  if (!/^[^!=\s"'][^=\s"']*$/.test(name.value)) return null;
  if (model.modules.isLoaded("setenvif_module") === "no") return null;

  // The new line must cover every request of the reader and run before it.
  if (match.scope !== "same" && match.scope !== "enclosing") return null;
  const newRank = phaseRank(
    setter.serverLevel ? "post-read-request" : "header-parser",
  );
  const readRank = phaseRank(reader.phase);
  if (newRank > readRank) return null;
  const written = directive.range.start.offset < reader.node.range.start.offset;
  if (newRank === readRank && match.scope === "same" && !written) return null;

  const word = `${name.value}=${value.value}`;
  const line = `SetEnvIf Request_URI "^" ${/[\s']/.test(word) ? `"${word}"` : word}`;
  return {
    line,
    fix: {
      title: `Replace with ${line}`,
      // The variable then exists earlier, for every line that reads it: access rules may change.
      applicability: "manual",
      edits: [
        {
          range: { start: directive.nameRange.start, end: value.range.end },
          newText: line,
        },
      ],
    },
  };
}

/** What to do about a `PassEnv` variable, by the way it is read. */
function passEnvAdvice(reader: EnvReader): string {
  const env = `env('${reader.name}')`;
  if (reader.kind === "require-env" || reader.kind === "access-compat-env") {
    return `Use Require expr "-n ${env}" instead, which reads the server's own environment.`;
  }
  if (reader.kind === "setenvif-attribute") {
    return `Use SetEnvIfExpr with ${env} instead, which reads the server's own environment.`;
  }
  return `Read it with ${env} instead, which looks in the server's own environment.`;
}

const setEnvTooLate: Rule = {
  meta: {
    id: "env-setenv-too-late",
    severity: "warning",
    description:
      "A variable set with SetEnv or PassEnv is read by a directive that runs before SetEnv does.",
    url: `${MANUAL}/mod/mod_env.html#setenv`,
  },
  check({ model, report }) {
    /** The variables whose "always" note was given. */
    const noted = new Set<string>();

    const early = (reader: EnvReader): void => {
      // osenv() never looks at the request, so SetEnv is not what it waits for.
      if (reader.kind === "osenv") return;
      // "SetEnvIf X-Request-Id ..." means the header, whatever SetEnv does.
      if (reader.forgeable && isRequestHeader(reader.name)) return;
      const resolution = model.env.resolve(reader);
      if (resolution.status !== "too-late") return;
      const inScope = resolution.reaching;
      if (inScope.length === 0) return;
      if (!inScope.every((match) => isModEnv(match.setter))) return;
      // A macro that the file uses may set the variable early.
      if (macroMaySetEarly(model, reader)) return;
      // env() and %{ENV:} find a PassEnv variable in the server's own environment.
      if (reader.osFallback && (resolution.passEnv || resolution.startup)) {
        return;
      }
      const passEnv = inScope.find((match) => match.setter.kind === "PassEnv");
      const setterWord = (passEnv ?? inScope[0]!).setter.directive.name;
      const change = passEnv ? null : setEnvIfFix(model, reader, resolution);
      let advice: string;
      if (passEnv) advice = passEnvAdvice(reader);
      else if (change) advice = `Set it early instead: ${change.line}.`;
      else if (phaseRank(reader.phase) < HEADER_PARSER) {
        advice =
          "Set it with SetEnvIf at server level instead, outside every section.";
      } else advice = "Set it with SetEnvIf instead, which runs early.";
      report({
        at: reader.range,
        // "Require env" then refuses everyone, or "Require not env" nobody.
        severity: emptyReadSeverity(model, reader.accessControl),
        message: `${readerWord(reader)} is evaluated before ${setterWord} runs, so ${reader.name} is still unset here. ${advice}`,
        fixes: change ? [change.fix] : undefined,
      });
    };

    /** `Header always` reaches responses that are made before SetEnv runs. */
    const onAlways = (reader: EnvReader): void => {
      if (reader.node.type !== "directive" || noted.has(reader.key)) return;
      // A nonce is of no use on those responses; the nonce rules look at it.
      if (nonceReaders(model).has(reader)) return;
      if (reader.kind !== "header-format" && reader.kind !== "env-condition") {
        return;
      }
      if (model.headerLine(reader.node)?.table !== "always") return;
      const resolution = model.env.resolve(reader);
      if (resolution.auto || resolution.known || resolution.opaque) return;
      const inScope = resolution.reaching;
      if (inScope.length === 0) return;
      if (!inScope.every((match) => isModEnv(match.setter))) return;
      if (macroMaySetEarly(model, reader)) return;
      noted.add(reader.key);
      const setterWord = inScope[0]!.setter.directive.name;
      let effect: string;
      if (reader.kind === "header-format") {
        effect = `"always" sends "(null)" for ${reader.name} on those responses`;
      } else if (reader.negated) {
        effect = `${reader.name} is unset on those responses and this line always applies to them`;
      } else {
        effect = `${reader.name} is unset on those responses and this line is skipped for them`;
      }
      report({
        at: reader.range,
        severity: "information",
        message: `${setterWord} has not run when the server answers early, as with a 403 from Require or a redirect, so ${effect}. Set ${reader.name} with SetEnvIf if they need it.`,
      });
    };

    for (const reader of model.env.readers) {
      if (reader.phase === "early-headers") continue;
      if (phaseRank(reader.phase) < FIXUPS_ENV) early(reader);
      else onAlways(reader);
    }
  },
};

// env-unique-id-at-server-level

const uniqueIdServerLevel: Rule = {
  meta: {
    id: "env-unique-id-at-server-level",
    severity: "warning",
    description:
      "UNIQUE_ID is read by SetEnvIf or SetEnvIfExpr at server level, where it is only set when mod_unique_id is loaded before mod_setenvif.",
    url: `${MANUAL}/mod/mod_unique_id.html`,
  },
  check({ model, options, report }) {
    const attributeRuleOn =
      options.rules?.["setenvif-server-variable-attribute"] !== "off";
    for (const reader of model.env.readersOf("UNIQUE_ID")) {
      // Only the SetEnvIf family reads at this moment; inside a section it runs later.
      if (reader.phase !== "post-read-request") continue;
      if (reader.node.type !== "directive" || reader.kind === "osenv") continue;
      // "SetEnvIf UNIQUE_ID ..." is reported once, by the rule about attributes.
      if (reader.kind === "setenvif-attribute" && attributeRuleOn) continue;
      const resolution = model.env.resolve(reader);
      if (resolution.known || resolution.visible.length > 0) continue;
      // Without the module the variable is never set, which is another rule's finding.
      if (model.modules.isLoaded("unique_id_module") === "no") continue;
      const remedy =
        'Move the line into a section such as <Location "/">, where it runs after mod_unique_id.';
      const order = model.modules.loadOrder(
        "unique_id_module",
        "setenvif_module",
      );
      if (order === "first") {
        report({
          at: reader.range,
          severity: "information",
          message: `UNIQUE_ID is set here only because mod_unique_id is loaded before mod_setenvif. Move the line into a section such as <Location "/">, where it does not depend on that order.`,
        });
      } else if (order === "second") {
        report({
          at: reader.range,
          message: `mod_setenvif is loaded before mod_unique_id, so this line runs first and UNIQUE_ID is still empty. ${remedy}`,
        });
      } else {
        report({
          at: reader.range,
          message: `At server level UNIQUE_ID is empty here unless mod_unique_id is loaded before mod_setenvif. ${remedy}`,
        });
      }
    }
  },
};

// env-ssl-variable-too-late

const HTTPS_IN_REWRITE = /^%\{ENV:HTTPS\}$/i;
const HTTPS_IN_EXPR =
  /^(?:%\{(?:reqenv|env):HTTPS\}|(?:reqenv|env)\(\s*(['"])HTTPS\1\s*\))$/i;
/** A CondPattern that compares with `on` or `off`, the two values `%{HTTPS}` has. */
const ON_OR_OFF_PATTERN = /^(?:=?(?:on|off)|\^(?:on|off)\$)$/;
const ON_OR_OFF_COMPARISON = /^\s*(?:==|!=)\s*'(?:on|off)'/;

/**
 * The fix that reads the server's own `%{HTTPS}` instead of the
 * environment variable. Only where the result is compared with `on` or
 * `off`: `%{HTTPS}` is never empty, so a test for an empty value would
 * change its meaning.
 */
function httpsFix(
  model: ConfigModel,
  document: Document,
  reader: EnvReader,
): Fix | null {
  if (reader.key !== "https") return null;
  const written = textAt(document, reader);
  const fix: Fix = {
    title: "Replace with %{HTTPS}",
    // The condition then tells TLS requests from the others, which it never did.
    applicability: "manual",
    edits: [{ range: reader.range, newText: "%{HTTPS}" }],
  };
  if (reader.kind === "rewrite-env") {
    if (reader.node.type !== "directive") return null;
    const condition = model.rewriteCond(reader.node);
    if (!condition || condition.isExpr || condition.pattern === null) {
      return null;
    }
    if (!HTTPS_IN_REWRITE.test(written)) return null;
    if (condition.testString !== written) return null;
    return ON_OR_OFF_PATTERN.test(condition.pattern) ? fix : null;
  }
  if (reader.kind !== "reqenv" && reader.kind !== "env") return null;
  if (!HTTPS_IN_EXPR.test(written)) return null;
  const after = document.text.slice(
    reader.range.end.offset,
    reader.range.end.offset + 20,
  );
  return ON_OR_OFF_COMPARISON.test(after) ? fix : null;
}

/** What to read instead of the environment variable, by the kind of reader. */
function tlsAdvice(reader: EnvReader): string {
  const upper = reader.name.toUpperCase();
  const https = upper === "HTTPS";
  switch (reader.kind) {
    case "rewrite-env":
      return https ? "Use %{HTTPS} instead." : `Use %{SSL:${upper}} instead.`;
    case "require-env":
    case "access-compat-env":
      return https
        ? `Use Require expr "%{HTTPS} == 'on'" instead.`
        : `Use Require expr with %{${upper}} instead.`;
    case "setenvif-attribute":
      return https
        ? `Use SetEnvIfExpr "%{HTTPS} == 'on'" instead.`
        : `Use SetEnvIfExpr with %{${upper}} instead.`;
    default:
      return `Use %{${upper}} instead, which the server fills in itself.`;
  }
}

/**
 * True for a read of HTTPS or an SSL_ variable at a moment before mod_ssl
 * sets it. `env-ssl-variable-too-late` answers for these reads; the rule
 * about variables that are never set leaves them to it.
 */
export const readsTlsVariableEarly = (reader: EnvReader): boolean =>
  (reader.key === "https" || reader.key.startsWith("ssl_")) &&
  reader.phase !== "early-headers" &&
  phaseRank(reader.phase) < FIXUPS_ENV &&
  reader.kind !== "osenv";

/** A CondPattern that compares text: `=text`, with `=""` for the empty text. */
const EQUALS_PATTERN = /^=(.*)$/s;
/** A CondPattern that is not a regular expression: a comparison or a file test. */
const NOT_A_REGEX = /^(?:[<>]|-[A-Za-z]{1,2}(?:\s|$))/;

/**
 * Whether a `RewriteCond` that tests nothing but the variable holds when
 * the variable is empty: "yes" for `!=on`, "no" for `=on`. "unknown" when
 * the line tests more than the variable, or in a way not followed here.
 */
function holdsWhenEmpty(
  model: ConfigModel,
  document: Document,
  reader: EnvReader,
): "yes" | "no" | "unknown" {
  if (reader.kind !== "rewrite-env" || reader.node.type !== "directive") {
    return "unknown";
  }
  const condition = model.rewriteCond(reader.node);
  if (!condition || condition.isExpr || condition.pattern === null) {
    return "unknown";
  }
  if (condition.testString !== textAt(document, reader)) return "unknown";
  const { pattern } = condition;
  if (/[%$]/.test(pattern.replace(/\$$/, ""))) return "unknown";
  let matches: boolean;
  const equals = EQUALS_PATTERN.exec(pattern);
  if (equals) matches = equals[1] === "" || equals[1] === '""';
  else if (NOT_A_REGEX.test(pattern)) return "unknown";
  else {
    try {
      matches = new RegExp(pattern).test("");
    } catch {
      return "unknown";
    }
  }
  return matches !== condition.negated ? "yes" : "no";
}

const sslEnvTooEarly: Rule = {
  meta: {
    id: "env-ssl-variable-too-late",
    severity: "warning",
    description:
      "The HTTPS or an SSL_ environment variable is read before mod_ssl sets it.",
    url: `${MANUAL}/mod/mod_ssl.html#envvars`,
  },
  check({ model, document, options, report }) {
    const attributeRuleOn =
      options.rules?.["setenvif-server-variable-attribute"] !== "off";
    for (const reader of model.env.readers) {
      if (!readsTlsVariableEarly(reader)) continue;
      // "SetEnvIf HTTPS ..." is reported once, by the rule about attributes.
      if (reader.kind === "setenvif-attribute" && attributeRuleOn) continue;
      const resolution = model.env.resolve(reader);
      // A line of the file sets a variable of this name for these requests,
      // as in "SetEnvIf X-Forwarded-Proto https HTTPS=on" behind a proxy.
      // When that line runs too late, the rules about SetEnv and about
      // sections say so. A line for other requests changes nothing here.
      if (resolution.reaching.length > 0) continue;
      if (resolution.known || resolution.opaque) continue;
      if (macroMaySetEarly(model, reader)) continue;
      const lead = `mod_ssl sets the ${reader.name} environment variable only after ${readerWord(reader)} is evaluated`;
      if (isPartial(model)) {
        // Another file may set the variable early, which is common behind a proxy.
        report({
          at: reader.range,
          severity: "information",
          message: `${lead}, so it is empty here unless a line in another file sets it earlier. ${tlsAdvice(reader)}`,
        });
        continue;
      }
      // With such a line elsewhere, the writer may want the proxy's answer
      // here too, and %{HTTPS} would not give it.
      const elsewhere = resolution.setterCount > 0;
      const fix = elsewhere ? null : httpsFix(model, document, reader);
      // "RewriteCond %{ENV:HTTPS} !=on" before a redirect to https never
      // stops redirecting.
      const always = holdsWhenEmpty(model, document, reader) === "yes";
      report({
        at: reader.range,
        severity: reader.accessControl || always ? "error" : undefined,
        message: `${lead}, so it is always empty here${
          always
            ? " and this condition is true for every request, with TLS or without"
            : ""
        }. ${tlsAdvice(reader)}`,
        fixes: fix ? [fix] : undefined,
      });
    }
  },
};

// env-directory-setenvif-too-late

const isInside = (directive: Directive, section: Section): boolean =>
  ancestors(directive).includes(section);

const directorySetEnvIfInIf: Rule = {
  meta: {
    id: "env-directory-setenvif-too-late",
    severity: "warning",
    description:
      "A variable that a SetEnvIf inside a directory section sets is read earlier, by an <If> condition or a server-level RewriteCond.",
    url: `${MANUAL}/sections.html#merging`,
  },
  check({ model, report }) {
    for (const reader of model.env.readers) {
      const inCondition = reader.phase === "if-conditions";
      if (!inCondition && reader.phase !== "translate-name") continue;
      if (reader.kind === "osenv") continue;
      const resolution = model.env.resolve(reader);
      if (resolution.status !== "too-late") continue;
      if (reader.osFallback && (resolution.passEnv || resolution.startup)) {
        continue;
      }
      const node = reader.node;
      // A line inside the <If> itself only runs once the condition is decided.
      const late = resolution.reaching.filter(
        (match) =>
          node.type !== "section" || !isInside(match.setter.directive, node),
      );
      const perDirectory = late.find(
        (match) =>
          !match.setter.serverLevel &&
          (match.setter.kind === "SetEnvIf" ||
            match.setter.kind === "RewriteRule"),
      );
      if (!perDirectory) continue;
      // A macro that the file uses may set the variable at server level too.
      if (macroMaySetEarly(model, reader)) continue;
      const setter = perDirectory.setter;
      const section = setter.context.directories.at(-1)?.section;
      const where = section
        ? `inside <${section.name}>`
        : "of a .htaccess file";
      const what = `the ${setter.directive.name} ${where} (line ${lineOf(setter.directive)})`;
      const remedy =
        model.fileKind === "htaccess"
          ? "Test the request itself in the condition instead of the variable."
          : "Move that line to server level, outside every section.";
      report({
        at: reader.range,
        severity: inFragment(model, "information"),
        message: inCondition
          ? `${readerWord(reader)} conditions are evaluated before ${what} runs, so ${reader.name} is still unset here. ${remedy}`
          : `Server-level rewrite rules run before ${what}, so ${reader.name} is still unset here. ${remedy}`,
      });
    }
  },
};

// header-early-env and header-early-in-section

/** The fix that takes the word `early`, and the space before it, off a line. */
function removeEarly(directive: Directive, line: HeaderLine): Fix | null {
  const clause = line.clause;
  if (!clause) return null;
  const before = directive.args[directive.args.indexOf(clause) - 1];
  if (!before || before.range.end.line !== clause.range.end.line) return null;
  return {
    title: `Remove "${clause.raw}"`,
    // The line then runs at another moment of the request, which the writer may not want.
    applicability: "manual",
    edits: [
      {
        range: { start: before.range.end, end: clause.range.end },
        newText: "",
      },
    ],
  };
}

const headerEarlyEnv: Rule = {
  meta: {
    id: "header-early-env",
    severity: "warning",
    description:
      'A Header or RequestHeader with "early" reads an environment variable, and none is set that early.',
    url: `${MANUAL}/mod/mod_headers.html#early`,
  },
  check({ model, report }) {
    for (const reader of model.env.readers) {
      if (reader.phase !== "early-headers") continue;
      if (reader.node.type !== "directive") continue;
      // env() can still find a name in the server's own environment.
      if (reader.kind !== "header-format" && reader.kind !== "reqenv") continue;
      // After an internal redirect the REDIRECT_ copies exist from the start.
      if (/^redirect_/i.test(reader.name)) continue;
      // Inside a section the line never runs at all: header-early-in-section.
      if (reader.context.perDirectory) continue;
      const line = model.headerLine(reader.node);
      if (!line?.early) continue;
      const fix = removeEarly(reader.node, line);
      report({
        at: reader.range,
        message: `With "early" this line runs before any environment variable is set, so ${
          reader.kind === "header-format"
            ? `%{${reader.name}}e prints "(null)"`
            : `${reader.name} is empty here`
        }. Remove "early".`,
        fixes: fix ? [fix] : undefined,
      });
    }
  },
};

const headerEarlyInSection: Rule = {
  meta: {
    id: "header-early-in-section",
    severity: "warning",
    description:
      'A Header or RequestHeader with "early" is inside a section, where it is ignored.',
    url: `${MANUAL}/mod/mod_headers.html#early`,
  },
  check({ model, report }) {
    for (const directive of model.directives("Header", "RequestHeader")) {
      const line = model.headerLine(directive);
      if (!line?.early || !line.clause) continue;
      const context = model.context(directive);
      if (!context.perDirectory) continue;
      const section = context.directories.at(-1)?.section;
      const fix = removeEarly(directive, line);
      report({
        at: line.clause.range,
        message: `The server runs "early" lines only at server or virtual-host level, so ${
          section ? `inside <${section.name}>` : "in a .htaccess file"
        } this line does nothing. Remove "early"${
          section ? ", or move the line out of the section" : ""
        }.`,
        fixes: fix ? [fix] : undefined,
      });
    }
  },
};

export const rules: Rule[] = [
  setEnvTooLate,
  uniqueIdServerLevel,
  sslEnvTooEarly,
  directorySetEnvIfInIf,
  headerEarlyEnv,
  headerEarlyInSection,
];
