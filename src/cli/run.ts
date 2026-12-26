/**
 * The program as a function: arguments and the outside world in, exit code
 * out. `main.ts` connects it to the process; tests call it directly.
 */
import packageJson from "../../package.json" with { type: "json" };
import { defaultCatalog } from "../core/catalog-data.ts";
import { format } from "../core/format.ts";
import { defaultRules, lint } from "../core/lint.ts";
import { formatCommand } from "./format-command.ts";
import { HELP_TEXTS, MAIN_HELP } from "./help.ts";
import {
  EXIT_OK,
  EXIT_USAGE,
  PROGRAM,
  UsageError,
  printable,
  type CliDeps,
  type CliIo,
} from "./io.ts";
import { lintCommand } from "./lint-command.ts";
import { rulesCommand } from "./rules-command.ts";

const COMMANDS = ["lint", "format", "rules", "help"] as const;

const wantsHelp = (args: readonly string[]): boolean => {
  const end = args.indexOf("--");
  return args
    .slice(0, end === -1 ? args.length : end)
    .some((arg) => arg === "--help" || arg === "-h");
};

function helpFor(topic: string | undefined): string {
  if (topic === undefined) return MAIN_HELP;
  const text = HELP_TEXTS[topic];
  if (text === undefined) {
    const topics = Object.keys(HELP_TEXTS);
    throw new UsageError(
      `There is no help for "${topic}". There is help for ${topics.slice(0, -1).join(", ")} and ${topics.at(-1)}.`,
    );
  }
  return text;
}

async function dispatch(
  argv: readonly string[],
  io: CliIo,
  deps: CliDeps,
): Promise<number> {
  const [first, ...rest] = argv;
  if (first === undefined) {
    io.stderr.write(MAIN_HELP);
    return EXIT_USAGE;
  }
  if (first === "--version" || first === "-V") {
    io.stdout.write(`${deps.version}\n`);
    return EXIT_OK;
  }
  if (first === "--help" || first === "-h") {
    io.stdout.write(MAIN_HELP);
    return EXIT_OK;
  }
  if (first === "help") {
    if (wantsHelp(rest)) {
      io.stdout.write(helpFor("help"));
      return EXIT_OK;
    }
    if (rest.length > 1) {
      throw new UsageError('"help" takes one command.', "help");
    }
    io.stdout.write(helpFor(rest[0]));
    return EXIT_OK;
  }
  if (first.startsWith("-")) {
    throw new UsageError(
      `The command comes first, and "${first}" is an option. The commands are ${COMMANDS.join(", ")}.`,
    );
  }
  if (first !== "lint" && first !== "format" && first !== "rules") {
    throw new UsageError(
      `There is no command "${first}". The commands are ${COMMANDS.join(", ")}.`,
    );
  }
  if (wantsHelp(rest)) {
    io.stdout.write(helpFor(first));
    return EXIT_OK;
  }
  if (first === "lint") return lintCommand(rest, io, deps);
  if (first === "format") return formatCommand(rest, io, deps);
  return rulesCommand(rest, io, deps);
}

export async function run(
  argv: readonly string[],
  io: CliIo,
  deps: Partial<CliDeps> = {},
): Promise<number> {
  try {
    return await dispatch(argv, io, {
      rules: deps.rules ?? defaultRules,
      catalog: deps.catalog ?? defaultCatalog(),
      lint: deps.lint ?? lint,
      format: deps.format ?? format,
      version: deps.version ?? packageJson.version,
    });
  } catch (error) {
    if (error instanceof UsageError) {
      const topic = error.command === undefined ? "" : ` ${error.command}`;
      // The message may repeat a word of the command line.
      io.stderr.write(
        `${PROGRAM}: ${printable(error.message)}\nRun "${PROGRAM} help${topic}" to see how it is used.\n`,
      );
      return EXIT_USAGE;
    }
    const detail =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
    io.stderr.write(
      `${PROGRAM}: the program crashed. This is a bug, please report it.\n${detail}\n`,
    );
    return EXIT_USAGE;
  }
}
