/**
 * Reads the options of one command. Node's `parseArgs` splits the words;
 * the checks are done here, so every message is in the tool's own words and
 * does not change with the version of Node.
 */
import { parseArgs } from "node:util";
import { UsageError } from "./io.ts";

export interface OptionSpec {
  /** "flag" takes no value, "value" takes one, "list" may be given many times. */
  type: "flag" | "value" | "list";
  short?: string;
}

export type OptionTable = Readonly<Record<string, OptionSpec>>;

export interface ParsedArgs {
  has(name: string): boolean;
  /** The value of a "value" option; the last one when it is given twice. */
  value(name: string): string | undefined;
  list(name: string): string[];
  /** Every word that is not an option, in order. */
  paths: string[];
  /** True when `-` stood among the paths: read standard input. */
  dash: boolean;
}

export function parseOptions(
  args: readonly string[],
  table: OptionTable,
  command: string,
): ParsedArgs {
  const { tokens } = parseArgs({
    args: [...args],
    options: Object.fromEntries(
      Object.entries(table).map(([name, spec]) => [
        name,
        {
          type:
            spec.type === "flag" ? ("boolean" as const) : ("string" as const),
          multiple: spec.type === "list",
          ...(spec.short === undefined ? {} : { short: spec.short }),
        },
      ]),
    ),
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  const flags = new Set<string>();
  const values = new Map<string, string[]>();
  const paths: string[] = [];
  let dash = false;
  let optionsEnded = false;

  for (const token of tokens) {
    if (token.kind === "option-terminator") {
      optionsEnded = true;
      continue;
    }
    if (token.kind === "positional") {
      // An unset variable in a script leaves "". Taken as a path it would
      // stand for the working folder, and all of it would be worked on.
      if (token.value === "") {
        throw new UsageError(
          "A path is empty. Look for a variable without a value in the command.",
          command,
        );
      }
      // After `--` a lone dash is a file name like any other.
      if (token.value === "-" && !optionsEnded) dash = true;
      else paths.push(token.value);
      continue;
    }
    const spec = table[token.name];
    if (!spec) {
      throw new UsageError(`Unknown option "${token.rawName}".`, command);
    }
    const written = `--${token.name}`;
    if (spec.type === "flag") {
      if (token.value !== undefined) {
        throw new UsageError(`"${written}" takes no value.`, command);
      }
      flags.add(token.name);
      continue;
    }
    // `--format --quiet` is a forgotten value, not the value "--quiet".
    // An empty value is what an unset variable leaves behind.
    const forgotten =
      token.value === undefined ||
      token.value === "" ||
      (!token.inlineValue &&
        token.value.startsWith("-") &&
        token.value.length > 1);
    if (forgotten) {
      throw new UsageError(
        `"${written}" needs a value. Write it as ${written}=VALUE when the value starts with a dash.`,
        command,
      );
    }
    const list = values.get(token.name) ?? [];
    list.push(token.value!);
    values.set(token.name, list);
  }

  return {
    has: (name) => flags.has(name),
    value: (name) => values.get(name)?.at(-1),
    list: (name) => values.get(name) ?? [],
    paths,
    dash,
  };
}

/** Reads the value of an option that allows only a few words. */
export function oneOf<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  option: string,
  command: string,
): T | undefined {
  if (value === undefined) return undefined;
  const found = allowed.find((item) => item === value);
  if (found === undefined) {
    const choices = allowed.map((item) => `"${item}"`);
    const last = choices.pop()!;
    throw new UsageError(
      `"${option}" must be ${choices.join(", ")} or ${last}, not "${value}".`,
      command,
    );
  }
  return found;
}

/** Reads a whole number that is zero or more. */
export function wholeNumber(
  value: string | undefined,
  option: string,
  command: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new UsageError(
      `"${option}" must be a whole number, 0 or more, not "${value}".`,
      command,
    );
  }
  return Number(value);
}
