import { DiagnosticSeverity, DiagnosticTag } from "vscode-languageserver";
import { describe, expect, it } from "vitest";
import type { Range } from "../core/ast.ts";
import type { Diagnostic } from "../core/diagnostic.ts";
import { lint } from "../core/lint.ts";
import {
  fixesOf,
  sameFinding,
  SOURCE,
  toLspDiagnostic,
} from "./diagnostics.ts";

const range: Range = {
  start: { line: 2, character: 4, offset: 30 },
  end: { line: 2, character: 10, offset: 36 },
};

const finding: Diagnostic = {
  rule: "limit-method-spelling",
  severity: "warning",
  message: "Method names are upper case.",
  range,
  url: "https://example.com/rules#limit-method-spelling",
  fixes: [
    {
      title: 'Write "GET"',
      edits: [{ range, newText: "GET" }],
    },
  ],
};

const severity = (value: Diagnostic["severity"]) =>
  toLspDiagnostic({ ...finding, severity: value }).severity;
const tags = (rule: string) => toLspDiagnostic({ ...finding, rule }).tags;

describe("toLspDiagnostic", () => {
  it("carries the rule id, the link, the source and the place", () => {
    expect(toLspDiagnostic(finding)).toEqual({
      range: {
        start: { line: 2, character: 4 },
        end: { line: 2, character: 10 },
      },
      severity: DiagnosticSeverity.Warning,
      code: "limit-method-spelling",
      codeDescription: {
        href: "https://example.com/rules#limit-method-spelling",
      },
      source: SOURCE,
      message: "Method names are upper case.",
      data: {
        fixes: [
          {
            title: 'Write "GET"',
            edits: [
              {
                range: {
                  start: { line: 2, character: 4 },
                  end: { line: 2, character: 10 },
                },
                newText: "GET",
              },
            ],
            safe: false,
          },
        ],
      },
    });
  });

  it("says which fixes are safe: the ones a rule marked so, and no other", () => {
    const [plain] = finding.fixes!;
    const safeOf = (fixes: Diagnostic["fixes"]) =>
      fixesOf(toLspDiagnostic({ ...finding, fixes })).map((fix) => fix.safe);
    expect(safeOf([{ ...plain!, applicability: "safe" }])).toEqual([true]);
    expect(safeOf([{ ...plain!, applicability: "manual" }])).toEqual([false]);
    expect(safeOf([plain!])).toEqual([false]);
  });

  it("maps every severity", () => {
    expect(severity("error")).toBe(DiagnosticSeverity.Error);
    expect(severity("warning")).toBe(DiagnosticSeverity.Warning);
    expect(severity("information")).toBe(DiagnosticSeverity.Information);
    expect(severity("hint")).toBe(DiagnosticSeverity.Hint);
  });

  it("leaves the link out when the rule has none", () => {
    const { url: _url, ...withoutUrl } = finding;
    expect(toLspDiagnostic(withoutUrl)).not.toHaveProperty("codeDescription");
  });

  it("marks a finding about a deprecated name, and no other", () => {
    expect(tags("deprecated-directive")).toEqual([DiagnosticTag.Deprecated]);
    expect(tags("directive-deprecated")).toEqual([DiagnosticTag.Deprecated]);
    expect(tags("limit-method-spelling")).toBeUndefined();
    expect(tags("undeprecated")).toBeUndefined();
  });

  it("marks the checker's finding about a deprecated directive", () => {
    const found = lint("NameVirtualHost *:80\n").diagnostics.find(
      (diagnostic) => diagnostic.rule === "deprecated-directive",
    );
    expect(found).toBeDefined();
    expect(toLspDiagnostic(found!).tags).toEqual([DiagnosticTag.Deprecated]);
  });

  it("converts what the checker really reports", () => {
    const text = "<Limit get>\n  Require all denied\n</Limit>\n";
    const found = lint(text, { fileKind: "htaccess" }).diagnostics.find(
      (diagnostic) => diagnostic.rule === "limit-method-spelling",
    );
    expect(found).toBeDefined();
    const converted = toLspDiagnostic(found!);
    expect(converted.code).toBe("limit-method-spelling");
    expect(converted.range.start.line).toBe(0);
    expect(converted.range.start).not.toHaveProperty("offset");
    expect(converted.codeDescription?.href).toMatch(/^https:\/\//);
  });
});

describe("fixesOf", () => {
  it("reads the fixes back", () => {
    expect(fixesOf(toLspDiagnostic(finding)).map((fix) => fix.title)).toEqual([
      'Write "GET"',
    ]);
  });

  it("takes a fix for safe only when the data says exactly that", () => {
    const converted = toLspDiagnostic(finding);
    const sent = (safe: unknown) =>
      fixesOf({
        ...converted,
        data: { fixes: [{ title: "A fix", edits: [], safe }] },
      }).map((fix) => fix.safe);
    expect(sent(true)).toEqual([true]);
    expect(sent("yes")).toEqual([false]);
    expect(sent(1)).toEqual([false]);
    expect(sent(undefined)).toEqual([false]);
  });

  it("gives nothing for a diagnostic without data or with other data", () => {
    const converted = toLspDiagnostic(finding);
    expect(fixesOf({ ...converted, data: undefined })).toEqual([]);
    expect(fixesOf({ ...converted, data: "x" })).toEqual([]);
    expect(fixesOf({ ...converted, data: { fixes: [{ title: 1 }] } })).toEqual(
      [],
    );
  });
});

describe("a very long name in a message", () => {
  it("is cut, as on the command line", () => {
    const name = "x".repeat(100_000);
    const message = `${name} is not a directive of any Apache module.`;
    const sent = toLspDiagnostic({ ...finding, message }).message as string;
    expect(sent.length).toBeLessThan(400);
    expect(sent).toMatch(/more characters\] is not a directive/);
  });
});

describe("sameFinding", () => {
  it("compares rule, text and place", () => {
    const a = toLspDiagnostic(finding);
    expect(sameFinding(a, { ...a, data: undefined })).toBe(true);
    expect(sameFinding(a, { ...a, code: "other" })).toBe(false);
    expect(sameFinding(a, { ...a, message: "Other." })).toBe(false);
    expect(
      sameFinding(a, {
        ...a,
        range: { ...a.range, start: { line: 2, character: 5 } },
      }),
    ).toBe(false);
  });
});
