import { describe, expect, it } from "vitest";
import type { RuleMeta } from "../../core/rules/types.ts";
import { sarif, toSarif } from "./sarif.ts";
import { cleanRun, crashedRun, range, sampleRun } from "./test-run.ts";

const rules: RuleMeta[] = [
  {
    id: "no-foo",
    severity: "error",
    description: "Foo is used.",
    url: "https://example.com/rules#no-foo",
  },
  { id: "odd-baz", severity: "warning", description: "Baz is used." },
  { id: "note-qux", severity: "information", description: "Qux." },
  { id: "tip-quux", severity: "hint", description: "Quux." },
];
const context = { version: "9.9.9", rules };

const inRepository = (uri: string) => ({ uri, uriBaseId: "%SRCROOT%" });

const region = (
  startLine: number,
  startColumn: number,
  endLine: number,
  endColumn: number,
) => ({ startLine, startColumn, endLine, endColumn });

const at = (uri: string, ...numbers: [number, number, number, number]) => [
  {
    physicalLocation: {
      artifactLocation: inRepository(uri),
      region: region(...numbers),
    },
  },
];

describe("sarif", () => {
  it("writes a SARIF 2.1.0 log with the rules, the findings and what could not be read", () => {
    const expected = {
      $schema: "https://json.schemastore.org/sarif-2.1.0.json",
      version: "2.1.0",
      runs: [
        {
          tool: {
            driver: {
              name: "httpd-config-tools",
              version: "9.9.9",
              rules: [
                {
                  id: "no-foo",
                  shortDescription: { text: "Foo is used." },
                  helpUri: "https://example.com/rules#no-foo",
                  defaultConfiguration: { level: "error" },
                },
                {
                  id: "odd-baz",
                  shortDescription: { text: "Baz is used." },
                  defaultConfiguration: { level: "warning" },
                },
                {
                  id: "note-qux",
                  shortDescription: { text: "Qux." },
                  defaultConfiguration: { level: "note" },
                },
                {
                  id: "tip-quux",
                  shortDescription: { text: "Quux." },
                  defaultConfiguration: { level: "note" },
                },
              ],
            },
          },
          columnKind: "utf16CodeUnits",
          invocations: [
            {
              executionSuccessful: false,
              toolExecutionNotifications: [
                {
                  level: "error",
                  message: { text: "No such file or folder." },
                  locations: [
                    {
                      physicalLocation: {
                        artifactLocation: inRepository("missing.conf"),
                      },
                    },
                  ],
                },
              ],
            },
          ],
          results: [
            {
              ruleId: "no-foo",
              ruleIndex: 0,
              level: "error",
              message: { text: "Foo is not allowed here. Use Bar." },
              locations: at("conf/httpd.conf", 3, 1, 3, 4),
              fixes: [
                {
                  description: { text: "Write Bar" },
                  properties: { applicability: "safe" },
                  artifactChanges: [
                    {
                      artifactLocation: inRepository("conf/httpd.conf"),
                      replacements: [
                        {
                          deletedRegion: region(3, 1, 3, 4),
                          insertedContent: { text: "Bar" },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              ruleId: "odd-baz",
              ruleIndex: 1,
              level: "warning",
              message: { text: "Baz is odd." },
              locations: at("conf/httpd.conf", 12, 5, 12, 8),
            },
            {
              ruleId: "note-qux",
              ruleIndex: 2,
              level: "note",
              message: { text: "Qux is worth a look." },
              locations: at("conf/httpd.conf", 100, 1, 100, 4),
            },
            {
              ruleId: "tip-quux",
              ruleIndex: 3,
              level: "note",
              message: { text: "Quux could be shorter." },
              locations: at("conf/httpd.conf", 101, 1, 101, 1),
              fixes: [
                {
                  description: { text: "Remove it" },
                  // A fix that its rule did not mark is one for a person.
                  properties: { applicability: "manual" },
                  artifactChanges: [
                    {
                      artifactLocation: inRepository("conf/httpd.conf"),
                      // Nothing is put in the place of a removed text.
                      replacements: [{ deletedRegion: region(101, 1, 102, 1) }],
                    },
                  ],
                },
                {
                  description: { text: "Write Qx" },
                  properties: { applicability: "manual" },
                  artifactChanges: [
                    {
                      artifactLocation: inRepository("conf/httpd.conf"),
                      replacements: [
                        {
                          deletedRegion: region(101, 1, 101, 5),
                          insertedContent: { text: "Qx" },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              // A rule that is not in the list has no index.
              ruleId: "wide-section",
              level: "warning",
              message: { text: "Wide: 50%, done\nnow." },
              locations: at("sites/a%20b%2Cc%3Ad.conf", 1, 1, 3, 8),
            },
          ],
        },
      ],
    };
    expect(sarif(sampleRun, context)).toBe(
      `${JSON.stringify(expected, null, 2)}\n`,
    );
  });

  it("marks a run without unreadable paths as successful", () => {
    const [run] = toSarif(cleanRun, context).runs;
    expect(run!.invocations).toEqual([
      { executionSuccessful: true, toolExecutionNotifications: [] },
    ]);
    expect(run!.results).toEqual([]);
  });

  it("marks a run with a crashed rule as not successful and names the rule", () => {
    const [run] = toSarif(crashedRun, context).runs;
    expect(run!.invocations).toEqual([
      {
        executionSuccessful: false,
        toolExecutionNotifications: [
          {
            level: "error",
            message: {
              text: 'Bug in httpd-config-tools: the rule "odd-baz" crashed on conf/clean.conf (boom). Its findings are missing; the other rules ran. Please report this.',
            },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: inRepository("conf/clean.conf"),
                },
              },
            ],
            associatedRule: { id: "odd-baz" },
          },
        ],
      },
    ]);
    // The findings of the other rules are all still there.
    expect(run!.results).toHaveLength(5);
  });

  it("writes a file outside the working folder as a file address", () => {
    const outside = {
      reports: [
        {
          file: "/srv/www/my site/.htaccess",
          diagnostics: [
            {
              rule: "odd-baz",
              severity: "warning" as const,
              message: "Baz is odd.",
              range: range(0, 0, 0, 3),
            },
          ],
        },
      ],
      failures: [],
      crashes: [],
    };
    const [result] = toSarif(outside, context).runs[0]!.results;
    expect(result!.locations[0]!.physicalLocation.artifactLocation).toEqual({
      uri: "file:///srv/www/my%20site/.htaccess",
    });
  });
});
