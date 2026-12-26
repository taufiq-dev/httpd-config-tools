/** mod_authz_core: the `Require` line. */
import { nameIs, type Argument, type Directive } from "../../ast.ts";

export interface RequireLine {
  directive: Directive;
  /** True for `Require not ...`. */
  negated: boolean;
  /** The provider in lower case (`all`, `env`, `expr`, `valid-user`, `ip` ...); null when missing or templated. */
  provider: string | null;
  providerArg: Argument | null;
  /** The words after the provider. */
  args: Argument[];
  /**
   * For `Require expr`: the expression. It is the rest of the line as
   * written, with one pair of surrounding double quotes removed.
   */
  expression: string | null;
}

/**
 * Reads `Require [not] provider words...`. Null for other directives.
 *
 *     Require not env BLOCKED          // negated, provider "env", args ["BLOCKED"]
 *     Require expr "%{HTTPS} == 'on'"  // provider "expr", expression "%{HTTPS} == 'on'"
 */
export function parseRequire(directive: Directive): RequireLine | null {
  if (!nameIs(directive, "Require")) return null;
  let index = 0;
  const negated = directive.args[0]?.value.toLowerCase() === "not";
  if (negated) index = 1;
  const providerArg = directive.args[index] ?? null;
  const provider =
    providerArg && !providerArg.templated
      ? providerArg.value.toLowerCase()
      : null;
  let expression: string | null = null;
  if (provider === "expr") {
    const match = /^\s*(?:not\s+)?\S+\s*(.*)$/is.exec(directive.rawArgs);
    let rest = match?.[1]?.trim() ?? "";
    if (rest.length >= 2 && rest.startsWith('"') && rest.endsWith('"')) {
      rest = rest.slice(1, -1);
    }
    expression = rest;
  }
  return {
    directive,
    negated,
    provider,
    providerArg,
    args: directive.args.slice(index + 1),
    expression,
  };
}
