import { describe, expect, it } from "vitest";
import { json, jsonPieces, toJsonReport } from "./json.ts";
import { sarif, sarifPieces, toSarif } from "./sarif.ts";
import { cleanRun, crashedRun, range, sampleRun } from "./test-run.ts";

const place = (line: number, column: number) => ({ line, column });

describe("json", () => {
  it("writes every finding with its file, place, rule and fixes", () => {
    const expected = {
      findings: [
        {
          file: "conf/httpd.conf",
          range: { start: place(3, 1), end: place(3, 4) },
          severity: "error",
          rule: "no-foo",
          message: "Foo is not allowed here. Use Bar.",
          url: "https://example.com/rules#no-foo",
          fixes: [
            {
              title: "Write Bar",
              applicability: "safe",
              edits: [
                {
                  range: { start: place(3, 1), end: place(3, 4) },
                  newText: "Bar",
                },
              ],
            },
          ],
        },
        {
          file: "conf/httpd.conf",
          range: { start: place(12, 5), end: place(12, 8) },
          severity: "warning",
          rule: "odd-baz",
          message: "Baz is odd.",
          url: "https://example.com/odd-baz",
          fixes: [],
        },
        {
          file: "conf/httpd.conf",
          range: { start: place(100, 1), end: place(100, 4) },
          severity: "information",
          rule: "note-qux",
          message: "Qux is worth a look.",
          url: null,
          fixes: [],
        },
        {
          file: "conf/httpd.conf",
          range: { start: place(101, 1), end: place(101, 1) },
          severity: "hint",
          rule: "tip-quux",
          message: "Quux could be shorter.",
          url: null,
          fixes: [
            {
              title: "Remove it",
              // A fix that its rule did not mark is one for a person.
              applicability: "manual",
              edits: [
                {
                  range: { start: place(101, 1), end: place(102, 1) },
                  newText: "",
                },
              ],
            },
            {
              title: "Write Qx",
              applicability: "manual",
              edits: [
                {
                  range: { start: place(101, 1), end: place(101, 5) },
                  newText: "Qx",
                },
              ],
            },
          ],
        },
        {
          file: "sites/a b,c:d.conf",
          range: { start: place(1, 1), end: place(3, 8) },
          severity: "warning",
          rule: "wide-section",
          message: "Wide: 50%, done\nnow.",
          url: null,
          fixes: [],
        },
      ],
      unreadable: [
        { file: "missing.conf", message: "No such file or folder." },
      ],
      crashed: [],
      summary: {
        files: 3,
        errors: 1,
        warnings: 2,
        information: 1,
        hints: 1,
      },
    };
    // Compared as text, so the order of the keys is pinned too.
    expect(json(sampleRun)).toBe(`${JSON.stringify(expected, null, 2)}\n`);
  });

  it("keeps every key when nothing was found", () => {
    expect(json(cleanRun)).toBe(
      [
        "{",
        '  "findings": [],',
        '  "unreadable": [],',
        '  "crashed": [],',
        '  "summary": {',
        '    "files": 2,',
        '    "errors": 0,',
        '    "warnings": 0,',
        '    "information": 0,',
        '    "hints": 0',
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("lists a rule that crashed with the file it crashed on", () => {
    const report = JSON.parse(json(crashedRun)) as {
      findings: unknown[];
      crashed: unknown[];
    };
    expect(report.crashed).toEqual([
      {
        file: "conf/clean.conf",
        rule: "odd-baz",
        message:
          'Bug in httpd-config-tools: the rule "odd-baz" crashed on conf/clean.conf (boom). Its findings are missing; the other rules ran. Please report this.',
      },
    ]);
    expect(report.findings).toHaveLength(5);
  });
});

describe("the json and sarif reports in pieces", () => {
  const context = { version: "9.9.9", rules: [] };

  it.each([
    ["with every kind of finding", sampleRun],
    ["with a crash", crashedRun],
    ["with no finding", cleanRun],
    ["with no file", { reports: [], failures: [], crashes: [] }],
  ])("are the text JSON.stringify gives for a run %s", (_what, run) => {
    expect(json(run)).toBe(`${JSON.stringify(toJsonReport(run), null, 2)}\n`);
    expect(sarif(run, context)).toBe(
      `${JSON.stringify(toSarif(run, context), null, 2)}\n`,
    );
  });

  // The report of half a million findings is longer than a string can be,
  // so no piece may grow with the number of findings.
  it("come finding by finding", () => {
    const many = {
      reports: [
        {
          file: "a.conf",
          diagnostics: Array.from({ length: 5000 }, () => ({
            rule: "odd-baz",
            severity: "warning" as const,
            message: "Baz is odd.",
            range: range(0, 0, 0, 3),
          })),
        },
      ],
      failures: [],
      crashes: [],
    };
    for (const pieces of [jsonPieces(many), sarifPieces(many, context)]) {
      let count = 0;
      let longest = 0;
      for (const piece of pieces) {
        count += 1;
        longest = Math.max(longest, piece.length);
      }
      expect(count).toBeGreaterThan(5000);
      expect(longest).toBeLessThan(2000);
    }
  });

  it("hold no ##[ that a log would run, and still say it", () => {
    const run = {
      ...cleanRun,
      failures: [{ file: "##[error]a.conf", message: "No." }],
    };
    const text = json(run);
    expect(text).not.toContain("##[");
    expect(JSON.parse(text)).toMatchObject({ unreadable: run.failures });
    expect(sarif(run, context)).not.toContain("##[");
  });
});
