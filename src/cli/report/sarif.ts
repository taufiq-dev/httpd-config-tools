/**
 * SARIF 2.1.0, the format that code scanning services read (GitHub code
 * scanning among them).
 *
 * Paths below the working folder are written from that folder, with the
 * base id `%SRCROOT%`, which is what GitHub expects for a file of the
 * repository. A path that could not be checked becomes a notification of
 * the run, and the run is marked as not successful. So does a rule that
 * crashed: its findings are missing from the results.
 */
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import {
  fixApplicability,
  type Diagnostic,
  type Severity,
} from "../../core/diagnostic.ts";
import type { RuleMeta } from "../../core/rules/types.ts";
import { PROGRAM } from "../io.ts";
import {
  crashMessage,
  inOneText,
  jsonAt,
  jsonList,
  toPlaces,
  type LintRun,
  type Pieces,
  type PlaceRange,
} from "./model.ts";

export interface SarifContext {
  version: string;
  /** Every rule and check the run could report, for the list of rules in the file. */
  rules: readonly RuleMeta[];
}

const LEVEL: Readonly<Record<Severity, "error" | "warning" | "note">> = {
  error: "error",
  warning: "warning",
  information: "note",
  hint: "note",
};

function location(file: string) {
  if (isAbsolute(file)) return { uri: pathToFileURL(file).href };
  return {
    uri: file.split("/").map(encodeURIComponent).join("/"),
    uriBaseId: "%SRCROOT%",
  };
}

const region = ({ start, end }: PlaceRange) => ({
  startLine: start.line,
  startColumn: start.column,
  endLine: end.line,
  endColumn: end.column,
});

type RuleIndex = ReadonlyMap<string, number>;

const ruleIndexOf = (context: SarifContext): RuleIndex =>
  new Map(context.rules.map((rule, index) => [rule.id, index] as const));

function toResult(file: string, diagnostic: Diagnostic, indexOf: RuleIndex) {
  const ruleIndex = indexOf.get(diagnostic.rule);
  return {
    ruleId: diagnostic.rule,
    ...(ruleIndex === undefined ? {} : { ruleIndex }),
    level: LEVEL[diagnostic.severity],
    message: { text: diagnostic.message },
    locations: [
      {
        physicalLocation: {
          artifactLocation: location(file),
          region: region(toPlaces(diagnostic.range)),
        },
      },
    ],
    ...(diagnostic.fixes && diagnostic.fixes.length > 0
      ? {
          fixes: diagnostic.fixes.map((fix) => ({
            description: { text: fix.title },
            // SARIF has no field for this, so it is a property.
            properties: { applicability: fixApplicability(fix) },
            artifactChanges: [
              {
                artifactLocation: location(file),
                replacements: fix.edits.map(({ range, newText }) => ({
                  deletedRegion: region(toPlaces(range)),
                  ...(newText === ""
                    ? {}
                    : { insertedContent: { text: newText } }),
                })),
              },
            ],
          })),
        }
      : {}),
  };
}

/** The results of a run, made one at a time. */
function* resultsOf(run: LintRun, context: SarifContext) {
  const indexOf = ruleIndexOf(context);
  for (const { file, diagnostics } of run.reports) {
    for (const diagnostic of diagnostics) {
      yield toResult(file, diagnostic, indexOf);
    }
  }
}

const SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";
const VERSION = "2.1.0";

/** Every part of the one run of the log but its results, which come last. */
function runWithoutResults(run: LintRun, context: SarifContext) {
  return {
    tool: {
      driver: {
        name: PROGRAM,
        version: context.version,
        rules: context.rules.map((rule) => ({
          id: rule.id,
          shortDescription: { text: rule.description },
          ...(rule.url === undefined ? {} : { helpUri: rule.url }),
          defaultConfiguration: { level: LEVEL[rule.severity] },
        })),
      },
    },
    // Columns count UTF-16 code units, as the parser does.
    columnKind: "utf16CodeUnits",
    invocations: [
      {
        executionSuccessful:
          run.failures.length === 0 && run.crashes.length === 0,
        toolExecutionNotifications: [
          ...run.failures.map(({ file, message }) => ({
            level: "error",
            message: { text: message },
            locations: [
              { physicalLocation: { artifactLocation: location(file) } },
            ],
          })),
          ...run.crashes.map((crash) => ({
            level: "error",
            message: { text: crashMessage(crash) },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: location(crash.file),
                },
              },
            ],
            associatedRule: { id: crash.rule },
          })),
        ],
      },
    ],
  };
}

export function toSarif(run: LintRun, context: SarifContext) {
  return {
    $schema: SCHEMA,
    version: VERSION,
    runs: [
      {
        ...runWithoutResults(run, context),
        results: [...resultsOf(run, context)],
      },
    ],
  };
}

/**
 * The log result by result. The text is the one
 * `JSON.stringify(toSarif(run, context), null, 2)` gives, but it is never
 * held as one string: the log of a run with very many findings is longer
 * than a string can be.
 */
export function* sarifPieces(run: LintRun, context: SarifContext): Pieces {
  // The run is an item of a list in the top object: two levels deep.
  const rest = jsonAt(runWithoutResults(run, context), 2);
  const close = "\n    }";
  yield `{\n  "$schema": ${JSON.stringify(SCHEMA)},\n  "version": ${JSON.stringify(VERSION)},\n  "runs": [\n    `;
  // `results` is the last key of the run, so it goes in front of the brace
  // that closes the run.
  yield rest.slice(0, rest.length - close.length);
  yield ',\n      "results": ';
  yield* jsonList(resultsOf(run, context), 3);
  yield `${close}\n  ]\n}\n`;
}

export const sarif = (run: LintRun, context: SarifContext): string =>
  inOneText(sarifPieces(run, context));
