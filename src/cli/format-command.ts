/** The `format` command: prints, checks or rewrites files with tidy indentation. */
import { dirname, resolve } from "node:path";
import {
  mergeConfig,
  toFormatOptions,
  toLintOptions,
  type ToolConfig,
} from "../core/config.ts";
import type { FormatOptions } from "../core/format.ts";
import { NOT_APACHE_CONFIG } from "../core/rules/not-apache-config.ts";
import { oneOf, parseOptions, type OptionTable } from "./args.ts";
import { findFiles, outsideMessage, type Failure } from "./discover.ts";
import {
  EXIT_FINDINGS,
  EXIT_OK,
  EXIT_USAGE,
  PROGRAM,
  UsageError,
  plural,
  printable,
  printableName,
  readAll,
  type CliDeps,
  type CliIo,
} from "./io.ts";
import {
  STDIN_NAME,
  TEMPLATE_WORDS,
  fileCrashMessage,
  stackOf,
  templatesOf,
} from "./lint-command.ts";
import { decodeText, readTextFile, reasonOf } from "./read.ts";
import {
  createSettings,
  settingsOfRun,
  settingsTrace,
  whyRead,
} from "./settings.ts";
import { replaceFile } from "./write.ts";
import { shortMessage } from "../core/short-message.ts";

const COMMAND = "format";

export const FORMAT_OPTIONS: OptionTable = {
  check: { type: "flag" },
  write: { type: "flag", short: "w" },
  indent: { type: "value" },
  templates: { type: "value" },
  config: { type: "value", short: "c" },
  "no-config": { type: "flag" },
  debug: { type: "flag" },
  stdin: { type: "flag" },
  "stdin-filename": { type: "value" },
};

const MAX_INDENT = 16;

/**
 * Why a text the checker does not take for Apache configuration is left as
 * it is. The language server refuses such a text for the same reason.
 */
export const FOREIGN_REFUSAL = `It does not look like an Apache configuration file, and formatting it as one would spoil its layout. If the file is for Apache, switch the rule "${NOT_APACHE_CONFIG}" off, in the settings file or with a comment in the file.`;

/** `--indent tab` or `--indent 4`. The limits are those of the settings file. */
function indentOf(word: string | undefined): Pick<ToolConfig, "indent"> {
  if (word === undefined) return {};
  if (word === "tab") return { indent: "tab" };
  const spaces = /^\d+$/.test(word) ? Number(word) : 0;
  if (spaces < 1 || spaces > MAX_INDENT) {
    throw new UsageError(
      `"--indent" must be "tab" or a number of spaces from 1 to ${MAX_INDENT}, not "${word}".`,
      COMMAND,
    );
  }
  return { indent: spaces };
}

export async function formatCommand(
  args: readonly string[],
  io: CliIo,
  deps: CliDeps,
): Promise<number> {
  const parsed = parseOptions(args, FORMAT_OPTIONS, COMMAND);
  const check = parsed.has("check");
  const write = parsed.has("write");
  const fromStdin = parsed.has("stdin") || parsed.dash;
  const stdinFilename = parsed.value("stdin-filename");
  const configFile = parsed.value("config");
  const overrides: ToolConfig = {
    ...indentOf(parsed.value("indent")),
    ...templatesOf(
      oneOf(parsed.value("templates"), TEMPLATE_WORDS, "--templates", COMMAND),
    ),
  };

  if (check && write) {
    throw new UsageError(
      '"--check" changes nothing and "--write" rewrites files. Give one of them.',
      COMMAND,
    );
  }
  if (configFile !== undefined && parsed.has("no-config")) {
    throw new UsageError(
      '"--config" and "--no-config" say opposite things. Give one of them.',
      COMMAND,
    );
  }
  if (fromStdin && parsed.paths.length > 0) {
    throw new UsageError("Give paths or standard input, not both.", COMMAND);
  }
  if (!fromStdin && parsed.paths.length === 0) {
    throw new UsageError(
      'Nothing to format. Give a file, a folder or a pattern, or "-" to read standard input.',
      COMMAND,
    );
  }
  if (stdinFilename !== undefined && !fromStdin) {
    throw new UsageError(
      '"--stdin-filename" names the text of standard input. Add "--stdin" or "-".',
      COMMAND,
    );
  }
  if (write && fromStdin) {
    throw new UsageError(
      '"--write" rewrites files, and standard input is not a file. Leave it out to get the formatted text on standard output.',
      COMMAND,
    );
  }

  const settings = createSettings(
    {
      none: parsed.has("no-config"),
      ...(configFile === undefined ? {} : { file: configFile }),
    },
    io.cwd,
  );
  const say = (line: string) =>
    io.stderr.write(`${PROGRAM}: ${printable(line)}\n`);
  /** One file name on a line of its own, whatever characters the name holds. */
  const list = (file: string) => io.stdout.write(`${printableName(file)}\n`);

  const found = fromStdin ? undefined : findFiles(parsed.paths, io.cwd);
  if (found && !check && !write && found.targets.length > 1) {
    throw new UsageError(
      `Without "--check" or "--write" the formatted text of one file is printed, and ${found.targets.length} files were given.`,
      COMMAND,
    );
  }
  const stdinName = stdinFilename ?? STDIN_NAME;
  const uses = settingsOfRun(
    settings,
    found?.targets,
    {
      file: stdinName,
      folder:
        stdinFilename === undefined
          ? io.cwd
          : dirname(resolve(io.cwd, stdinFilename)),
    },
    io.cwd,
  );
  const configs: ToolConfig[] = uses.map((use) =>
    mergeConfig(use.settings.config, overrides),
  );
  const options: FormatOptions[] = configs.map(toFormatOptions);
  const debug = parsed.has("debug");
  if (debug) for (const line of settingsTrace(uses, io.cwd)) say(line);
  const broken = settings.problems();
  if (broken.length > 0) {
    for (const { file, message } of broken) say(`${file}: ${message}`);
    for (const line of whyRead(broken, uses)) say(line);
    say("The settings file must be right before anything is formatted.");
    return EXIT_USAGE;
  }

  const failures: Failure[] = [...(found?.failures ?? [])];
  let refused = 0;
  let changed = 0;
  let total = 0;

  // The checker's own test for text that is not Apache configuration: a
  // YAML or JSON file that a search or a pattern brought in. Formatted as
  // Apache configuration, such a file loses its layout. The rule is asked
  // with the settings of the file, so switching it off there, or with a
  // comment in the file, lets the formatter work.
  const gate = deps.rules.find((rule) => rule.meta.id === NOT_APACHE_CONFIG);
  const isForeign = (text: string, index: number, path?: string): boolean =>
    gate !== undefined &&
    deps
      .lint(text, {
        ...toLintOptions(configs[index]!, path),
        catalog: deps.catalog,
        ruleList: [gate],
      })
      .diagnostics.some((finding) => finding.rule === NOT_APACHE_CONFIG);

  /**
   * Formats one text and reports it, all but writing a file. Returns the
   * new text when it differs from the old one, else null.
   */
  const formatOne = (
    file: string,
    text: string,
    index: number,
    path?: string,
  ): string | null => {
    total += 1;
    const result = isForeign(text, index, path)
      ? { refused: FOREIGN_REFUSAL, text, changed: false }
      : deps.format(text, options[index]);
    if (result.refused !== undefined) {
      refused += 1;
      // The reason may repeat a name from the file, of any length.
      say(`${file}: not formatted. ${shortMessage(result.refused)}`);
      return null;
    }
    if (!check && !write) io.stdout.write(result.text);
    if (!result.changed) return null;
    changed += 1;
    if (check) list(file);
    return result.text;
  };

  /**
   * Whatever the work on one file throws is a bug of the tool, and it must
   * not end the run: the file is reported, and the other files are still
   * formatted.
   */
  const guarded = <T>(file: string, work: () => T): T | null => {
    try {
      return work();
    } catch (error) {
      failures.push({ file, message: fileCrashMessage("formatted", error) });
      if (debug) for (const line of stackOf(error)) say(line);
      return null;
    }
  };

  if (found) {
    found.targets.forEach((target, index) => {
      const read = readTextFile(target.path);
      if (!read.ok) {
        failures.push({ file: target.file, message: read.message });
        return;
      }
      const text = guarded(target.file, () =>
        formatOne(target.file, read.text, index, target.path),
      );
      if (text === null || !write) return;
      // A search came upon this file through a link that leads out of the
      // folder. It is read like any other, but never written to.
      if (target.outside) {
        failures.push({
          file: target.file,
          message: outsideMessage(target.outside),
        });
        return;
      }
      try {
        replaceFile(target.path, text, undefined, read.text);
      } catch (error) {
        failures.push({
          file: target.file,
          message: `The formatted text could not be written: ${reasonOf(error)}`,
        });
        return;
      }
      list(target.file);
    });
  } else {
    const read = decodeText(await readAll(io.stdin));
    if (read.ok) {
      guarded(stdinName, () =>
        formatOne(stdinName, read.text, 0, stdinFilename),
      );
    } else failures.push({ file: stdinName, message: read.message });
  }

  for (const { file, message } of failures) say(`${file}: ${message}`);
  if (check && changed > 0) {
    // "--write" cannot take standard input, so it is not named there.
    say(
      fromStdin
        ? "Standard input is not formatted."
        : `${changed} of ${plural(total, "file")} would change. Run "${PROGRAM} format --write" to format ${changed === 1 ? "it" : "them"}.`,
    );
  }
  if (failures.length > 0) return EXIT_USAGE;
  return refused > 0 || (check && changed > 0) ? EXIT_FINDINGS : EXIT_OK;
}
