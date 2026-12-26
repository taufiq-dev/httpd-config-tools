/**
 * Workflow commands of GitHub Actions. Printed in a workflow run, each line
 * becomes an annotation on the file and line it names, so findings show up
 * in the pull request.
 */
import type { Severity } from "../../core/diagnostic.ts";
import {
  crashMessage,
  inOneText,
  toPlaces,
  type LintRun,
  type Pieces,
} from "./model.ts";

const COMMAND: Readonly<Record<Severity, string>> = {
  error: "error",
  warning: "warning",
  information: "notice",
  hint: "notice",
};

/** The runner reads `%`, carriage return and line feed in a message as part of the command. */
const escapeMessage = (text: string): string =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/** In a property, `:` and `,` end the value as well. */
const escapeProperty = (text: string): string =>
  escapeMessage(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

/** One command on a line of its own. */
function command(
  name: string,
  properties: readonly (readonly [string, string | number])[],
  message: string,
): string {
  const list = properties
    .map(([key, value]) => `${key}=${escapeProperty(String(value))}`)
    .join(",");
  return `::${name} ${list}::${escapeMessage(message)}\n`;
}

/** The report command by command. */
export function* githubPieces(run: LintRun): Pieces {
  for (const { file, message } of run.failures) {
    yield command("error", [["file", file]], message);
  }
  for (const crash of run.crashes) {
    yield command(
      "error",
      [
        ["file", crash.file],
        ["title", crash.rule],
      ],
      crashMessage(crash),
    );
  }
  for (const { file, diagnostics } of run.reports) {
    for (const { range, severity, rule, message } of diagnostics) {
      const { start, end } = toPlaces(range);
      const oneLine = start.line === end.line;
      yield command(
        COMMAND[severity],
        [
          ["file", file],
          ["line", start.line],
          // GitHub takes columns only for a finding on one line.
          ...(oneLine
            ? ([
                ["col", start.column],
                ...(end.column > start.column
                  ? ([["endColumn", end.column]] as const)
                  : []),
              ] as const)
            : ([["endLine", end.line]] as const)),
          ["title", rule],
        ],
        message,
      );
    }
  }
}

export const github = (run: LintRun): string => inOneText(githubPieces(run));
