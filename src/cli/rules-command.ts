/** The `rules` command: lists every rule. */
import { RULE_DOCS_URL } from "../core/lint.ts";
import type { Rule, RuleMeta } from "../core/rules/types.ts";
import { oneOf, parseOptions, type OptionTable } from "./args.ts";
import { EXIT_OK, UsageError, type CliDeps, type CliIo } from "./io.ts";

const COMMAND = "rules";

export const RULES_OPTIONS: OptionTable = {
  format: { type: "value", short: "f" },
};

const FORMATS = ["stylish", "json"] as const;

/**
 * Every rule in the order of the ids, each with the address that its
 * findings carry.
 */
export function knownRules(rules: readonly Rule[]): RuleMeta[] {
  return rules
    .map(({ meta }) => ({ ...meta, url: meta.url ?? RULE_DOCS_URL + meta.id }))
    .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function rulesCommand(
  args: readonly string[],
  io: CliIo,
  deps: CliDeps,
): number {
  const parsed = parseOptions(args, RULES_OPTIONS, COMMAND);
  const format =
    oneOf(parsed.value("format"), FORMATS, "--format", COMMAND) ?? "stylish";
  if (parsed.paths.length > 0 || parsed.dash) {
    throw new UsageError(
      `"rules" takes no paths, but got "${parsed.paths[0] ?? "-"}".`,
      COMMAND,
    );
  }
  const rules = knownRules(deps.rules);
  if (format === "json") {
    const list = rules.map(({ id, severity, description, url }) => ({
      id,
      severity,
      description,
      url: url ?? null,
    }));
    io.stdout.write(`${JSON.stringify({ rules: list }, null, 2)}\n`);
    return EXIT_OK;
  }
  const idWidth = Math.max(...rules.map((rule) => rule.id.length));
  const severityWidth = Math.max(...rules.map((rule) => rule.severity.length));
  for (const { id, severity, description } of rules) {
    io.stdout.write(
      `${id.padEnd(idWidth)}  ${severity.padEnd(severityWidth)}  ${description}\n`,
    );
  }
  return EXIT_OK;
}
