/** The `lint` command: checks files and reports what is wrong. */
import { dirname, resolve } from "node:path";
import {
  SERVER_VERSION_SHAPE,
  isServerVersion,
  mergeConfig,
  readRuleSetting,
  toLintOptions,
  type ToolConfig,
} from "../core/config.ts";
import type { Severity } from "../core/diagnostic.ts";
import type { LintOptions, RuleFailure } from "../core/lint.ts";
import { oneOf, parseOptions, wholeNumber, type OptionTable } from "./args.ts";
import { unifiedDiff } from "./diff.ts";
import {
  findFiles,
  outsideMessage,
  type Failure,
  type Target,
} from "./discover.ts";
import { fixText, safeFix, type Checked } from "./fix.ts";
import {
  EXIT_FINDINGS,
  EXIT_OK,
  EXIT_USAGE,
  PROGRAM,
  UsageError,
  plural,
  printable,
  readAll,
  writePieces,
  type CliDeps,
  type CliIo,
} from "./io.ts";
import { decodeText, readTextFile, reasonOf } from "./read.ts";
import { githubPieces } from "./report/github.ts";
import { jsonPieces } from "./report/json.ts";
import {
  countFindings,
  crashMessage,
  type FileReport,
  type LintRun,
  type RuleCrash,
} from "./report/model.ts";
import { sarifPieces } from "./report/sarif.ts";
import { stylishPieces } from "./report/stylish.ts";
import { knownRules } from "./rules-command.ts";
import {
  createSettings,
  settingsOfRun,
  settingsTrace,
  whyRead,
  type FileSettings,
} from "./settings.ts";
import { replaceFile } from "./write.ts";
import { shortMessage } from "../core/short-message.ts";

const COMMAND = "lint";

export const LINT_OPTIONS: OptionTable = {
  format: { type: "value", short: "f" },
  config: { type: "value", short: "c" },
  "no-config": { type: "flag" },
  rule: { type: "list" },
  templates: { type: "value" },
  "whole-config": { type: "flag" },
  fragment: { type: "flag" },
  "assume-modules-loaded": { type: "flag" },
  "known-variable": { type: "list" },
  "known-define": { type: "list" },
  "static-module": { type: "list" },
  "server-version": { type: "value" },
  "no-inline-config": { type: "flag" },
  "report-unused-disable": { type: "flag" },
  "max-warnings": { type: "value" },
  quiet: { type: "flag", short: "q" },
  fix: { type: "flag" },
  "fix-dry-run": { type: "flag" },
  debug: { type: "flag" },
  stdin: { type: "flag" },
  "stdin-filename": { type: "value" },
};

const FORMATS = ["stylish", "json", "github", "sarif"] as const;
export const TEMPLATE_WORDS = ["on", "off", "auto"] as const;
export const STDIN_NAME = "<stdin>";

export const templatesOf = (
  word: (typeof TEMPLATE_WORDS)[number] | undefined,
): Pick<ToolConfig, "templates"> =>
  word === undefined
    ? {}
    : word === "auto"
      ? { templates: "auto" }
      : { templates: word === "on" };

/** `--rule id=severity`, checked against the rules that exist. */
function ruleSettings(
  words: readonly string[],
  known: ReadonlySet<string>,
): Record<string, Severity | "off"> {
  const rules: Record<string, Severity | "off"> = {};
  for (const word of words) {
    const split = word.lastIndexOf("=");
    const id = word.slice(0, Math.max(split, 0));
    // "info", the word the report prints, is taken for "information".
    const setting = readRuleSetting(word.slice(split + 1));
    if (id === "" || setting === undefined) {
      throw new UsageError(
        `"--rule" must look like ID=SEVERITY, not "${word}". SEVERITY is "off", "error", "warning", "information" or "hint".`,
        COMMAND,
      );
    }
    if (!known.has(id)) {
      throw new UsageError(
        `Unknown rule "${id}". Run "${PROGRAM} rules" to see every rule.`,
        COMMAND,
      );
    }
    rules[id] = setting;
  }
  return rules;
}

const LIST_OPTIONS = [
  ["known-variable", "knownVariables"],
  ["known-define", "knownDefines"],
  ["static-module", "staticModules"],
] as const;

type ListKey = (typeof LIST_OPTIONS)[number][1];

/** What the command line says, laid over the settings file. */
interface Overrides {
  config: ToolConfig;
  /** Names that are added to the lists of the settings file. */
  lists: Record<ListKey, string[]>;
}

function settingsWith(
  { config }: FileSettings,
  overrides: Overrides,
): ToolConfig {
  const merged = mergeConfig(config, overrides.config);
  for (const [, key] of LIST_OPTIONS) {
    if (overrides.lists[key].length > 0) {
      merged[key] = [...(config[key] ?? []), ...overrides.lists[key]];
    }
  }
  return merged;
}

interface CheckedText extends Checked {
  failures: RuleFailure[];
}

const detailOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Where in the program an error came from, line by line, for `--debug`. */
export const stackOf = (error: unknown): string[] =>
  error instanceof Error && error.stack !== undefined
    ? error.stack.split("\n")
    : [];

/**
 * The sentence for a file the tool itself failed on. `done` is what did not
 * happen to it: "checked" or "formatted".
 */
export const fileCrashMessage = (done: string, error: unknown): string =>
  `Bug in ${PROGRAM}: this file could not be ${done} (${shortMessage(detailOf(error))}). The other files were still worked on. Please report this.`;

export async function lintCommand(
  args: readonly string[],
  io: CliIo,
  deps: CliDeps,
): Promise<number> {
  const parsed = parseOptions(args, LINT_OPTIONS, COMMAND);
  const givenFormat = oneOf(
    parsed.value("format"),
    FORMATS,
    "--format",
    COMMAND,
  );
  const format = givenFormat ?? "stylish";
  const templates = oneOf(
    parsed.value("templates"),
    TEMPLATE_WORDS,
    "--templates",
    COMMAND,
  );
  const maxWarnings = wholeNumber(
    parsed.value("max-warnings"),
    "--max-warnings",
    COMMAND,
  );
  const quiet = parsed.has("quiet");
  const fix = parsed.has("fix");
  const dryRun = parsed.has("fix-dry-run");
  const debug = parsed.has("debug");
  const serverVersion = parsed.value("server-version");
  const fromStdin = parsed.has("stdin") || parsed.dash;
  const stdinFilename = parsed.value("stdin-filename");
  const configFile = parsed.value("config");

  if (parsed.has("whole-config") && parsed.has("fragment")) {
    throw new UsageError(
      '"--whole-config" and "--fragment" say opposite things. Give one of them.',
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
      'Nothing to check. Give a file, a folder or a pattern, or "-" to read standard input.',
      COMMAND,
    );
  }
  if (stdinFilename !== undefined && !fromStdin) {
    throw new UsageError(
      '"--stdin-filename" names the text of standard input. Add "--stdin" or "-".',
      COMMAND,
    );
  }
  if (fix && dryRun) {
    throw new UsageError(
      '"--fix" writes the files and "--fix-dry-run" writes nothing. Give one of them.',
      COMMAND,
    );
  }
  if (fix && fromStdin) {
    throw new UsageError(
      '"--fix" rewrites files, and standard input is not a file. "--fix-dry-run" shows what would change.',
      COMMAND,
    );
  }
  if (dryRun && givenFormat !== undefined) {
    throw new UsageError(
      '"--fix-dry-run" prints a diff in place of the report, so "--format" has nothing to write. Leave one of them out.',
      COMMAND,
    );
  }
  if (serverVersion !== undefined && !isServerVersion(serverVersion)) {
    throw new UsageError(
      `"--server-version" must be ${SERVER_VERSION_SHAPE}, not "${serverVersion}".`,
      COMMAND,
    );
  }

  const rules = knownRules(deps.rules);
  const ruleIds = new Set(rules.map((rule) => rule.id));
  const overrides: Overrides = {
    config: {
      ...templatesOf(templates),
      ...(parsed.has("whole-config") ? { wholeConfig: true } : {}),
      ...(parsed.has("fragment") ? { wholeConfig: false } : {}),
      ...(parsed.has("assume-modules-loaded")
        ? { assumeModulesLoaded: true }
        : {}),
      ...(serverVersion === undefined ? {} : { serverVersion }),
      ...(parsed.has("no-inline-config") ? { inlineConfig: false } : {}),
      ...(parsed.has("report-unused-disable")
        ? { reportUnusedDisable: true }
        : {}),
      ...(parsed.list("rule").length > 0
        ? { rules: ruleSettings(parsed.list("rule"), ruleIds) }
        : {}),
    },
    lists: {
      knownVariables: parsed.list("known-variable"),
      knownDefines: parsed.list("known-define"),
      staticModules: parsed.list("static-module"),
    },
  };

  const settings = createSettings(
    {
      none: parsed.has("no-config"),
      ...(configFile === undefined ? {} : { file: configFile }),
    },
    io.cwd,
  );
  const say = (line: string) =>
    io.stderr.write(`${PROGRAM}: ${printable(line)}\n`);

  /**
   * Writes the report in the format that was asked for, piece by piece: the
   * report of a large run is longer than one string can be.
   */
  const report = (run: LintRun): Promise<void> =>
    writePieces(
      io.stdout,
      format === "json"
        ? jsonPieces(run)
        : format === "github"
          ? githubPieces(run)
          : format === "sarif"
            ? sarifPieces(run, { version: deps.version, rules })
            : stylishPieces(run, {
                color:
                  io.isTTY && !io.env["NO_COLOR"] && io.env["TERM"] !== "dumb",
                fixHint: !fix,
              }),
    );

  // Every settings file is read before the first file is checked, so a
  // broken one stops the run instead of half of it.
  const found = fromStdin ? undefined : findFiles(parsed.paths, io.cwd);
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
  if (debug) for (const line of settingsTrace(uses, io.cwd)) say(line);
  const broken = settings.problems();
  if (broken.length > 0) {
    for (const { file, message } of broken) say(`${file}: ${message}`);
    for (const line of whyRead(broken, uses)) say(line);
    say("The settings file must be right before anything is checked.");
    // A program that reads the report still gets a whole one. It names the
    // settings file, and no file counts as checked.
    if (!dryRun) await report({ reports: [], failures: broken, crashes: [] });
    return EXIT_USAGE;
  }
  const warned = new Set<string>();
  for (const { config, source } of uses.map((use) => use.settings)) {
    if (source === undefined || warned.has(source)) continue;
    warned.add(source);
    for (const id of Object.keys(config.rules ?? {})) {
      if (!ruleIds.has(id)) {
        say(`${source}: there is no rule "${id}". The entry is ignored.`);
      }
    }
  }

  const check = (text: string, options: LintOptions): CheckedText => {
    const result = deps.lint(text, options);
    return {
      // A message repeats names from the file, and a name can be megabytes
      // long. The range of the finding says where the whole name is.
      diagnostics: result.diagnostics.map((diagnostic) => {
        const message = shortMessage(diagnostic.message);
        return message === diagnostic.message
          ? diagnostic
          : { ...diagnostic, message };
      }),
      syntaxProblems: result.document.problems.length,
      failures: result.failures,
    };
  };

  /**
   * The options for one text. The rules that run are the rules that
   * `--rule` is checked against and that the reports list.
   */
  const optionsFor = (
    index: number,
    path: string | undefined,
  ): LintOptions => ({
    ...toLintOptions(settingsWith(uses[index]!.settings, overrides), path),
    catalog: deps.catalog,
    ruleList: deps.rules,
  });

  const reports: FileReport[] = [];
  const failures: Failure[] = [...(found?.failures ?? [])];
  const crashes: RuleCrash[] = [];
  let wouldFix = 0;

  /** A rule that crashed is told at once, and the run fails at its end. */
  const noteCrashes = (file: string, crashed: readonly RuleFailure[]) => {
    for (const { rule, error } of crashed) {
      const crash = { file, rule, detail: shortMessage(detailOf(error)) };
      crashes.push(crash);
      say(crashMessage(crash));
    }
  };

  /**
   * Checks one text and keeps its findings for the report. With `--fix` the
   * text is repaired first and written with `write`; with `--fix-dry-run`
   * the repair is shown as a diff and the findings are those of the text
   * as it is.
   */
  const checkOne = (
    file: string,
    text: string,
    options: LintOptions,
    write?: (text: string) => void,
    outside?: Target["outside"],
  ): void => {
    if ((!fix && !dryRun) || (fix && outside)) {
      const checked = check(text, options);
      noteCrashes(file, checked.failures);
      reports.push({ file, diagnostics: checked.diagnostics });
      // A search came upon this file through a link that leads out of the
      // folder. It is checked like any other, but never written to.
      if (
        outside &&
        checked.diagnostics.some((finding) => safeFix(finding) !== undefined)
      ) {
        failures.push({ file, message: outsideMessage(outside) });
      }
      return;
    }
    const run = fixText(text, (next) => check(next, options));
    for (const { rule, reason } of run.rejected) {
      say(
        `Bug in ${PROGRAM}: the fix of the rule "${rule}" was not used on ${file}, because ${reason}. Please report this.`,
      );
    }
    if (dryRun) {
      if (run.applied > 0) {
        wouldFix += run.applied;
        io.stdout.write(unifiedDiff(file, text, run.text));
        say(`Would fix ${plural(run.applied, "finding")} in ${file}.`);
      }
      if (run.stoppedEarly) {
        say(
          `${file}: stopped after ${run.applied} fixes. There are more to apply.`,
        );
      }
      noteCrashes(file, run.first.failures);
      reports.push({ file, diagnostics: run.first.diagnostics });
      return;
    }
    if (run.applied > 0) {
      try {
        write!(run.text);
      } catch (error) {
        failures.push({
          file,
          message: `The fixes could not be written: ${reasonOf(error)}`,
        });
        return;
      }
      say(`Fixed ${plural(run.applied, "finding")} in ${file}.`);
    }
    if (run.stoppedEarly) {
      say(`${file}: stopped after ${run.applied} fixes. Run again to go on.`);
    }
    noteCrashes(file, run.checked.failures);
    reports.push({ file, diagnostics: run.checked.diagnostics });
  };

  /**
   * Does the work for one file. Whatever it throws is a bug of the tool,
   * and it must not end the run: the file is listed with what could not be
   * read, and the other files are still checked and reported.
   */
  const guarded = (file: string, work: () => void): void => {
    try {
      work();
    } catch (error) {
      failures.push({ file, message: fileCrashMessage("checked", error) });
      if (debug) for (const line of stackOf(error)) say(line);
    }
  };

  if (found) {
    found.targets.forEach((target, index) => {
      const read = readTextFile(target.path);
      if (!read.ok) {
        failures.push({ file: target.file, message: read.message });
        return;
      }
      guarded(target.file, () =>
        checkOne(
          target.file,
          read.text,
          optionsFor(index, target.path),
          (text) => replaceFile(target.path, text, undefined, read.text),
          target.outside,
        ),
      );
    });
  } else {
    const read = decodeText(await readAll(io.stdin));
    if (read.ok) {
      guarded(stdinName, () =>
        checkOne(stdinName, read.text, optionsFor(0, stdinFilename)),
      );
    } else {
      failures.push({ file: stdinName, message: read.message });
    }
  }

  for (const { file, message } of failures) say(`${file}: ${message}`);

  // `--quiet` hides what is not an error. `--max-warnings` still counts
  // the warnings, so the two can be used together.
  const counts = countFindings(reports);
  if (dryRun) {
    // The diff stands in place of the report. The findings still decide
    // the exit code: nothing was written, so they are all still there.
    if (wouldFix === 0 && reports.length > 0) {
      say("No finding has a fix that is safe to apply. Nothing would change.");
    }
  } else {
    await report({
      reports: quiet
        ? reports.map(({ file, diagnostics }) => ({
            file,
            diagnostics: diagnostics.filter(
              (diagnostic) => diagnostic.severity === "error",
            ),
          }))
        : reports,
      failures,
      crashes,
    });
  }

  const tooManyWarnings =
    maxWarnings !== undefined && counts.warnings > maxWarnings;
  if (tooManyWarnings) {
    say(
      `${plural(counts.warnings, "warning")}, and --max-warnings allows ${maxWarnings}.`,
    );
  }
  if (crashes.length > 0) {
    // Said last, where the reader of a long CI log looks first.
    const ids = [...new Set(crashes.map((crash) => crash.rule))].toSorted();
    say(
      `The run fails: ${ids.length === 1 ? "a rule" : "rules"} crashed (${ids.join(", ")}), so findings are missing.`,
    );
  }
  if (failures.length > 0 || crashes.length > 0) return EXIT_USAGE;
  return counts.errors > 0 || tooManyWarnings ? EXIT_FINDINGS : EXIT_OK;
}
