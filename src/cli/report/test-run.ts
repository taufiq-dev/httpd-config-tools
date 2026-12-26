/** One made-up run with every kind of finding, shared by the tests of the output formats. */
import type { Range } from "../../core/ast.ts";
import type { Diagnostic } from "../../core/diagnostic.ts";
import type { LintRun } from "./model.ts";

/** A range from zero-based lines and characters. The offsets are not used by any format. */
export const range = (
  line: number,
  character: number,
  endLine: number,
  endCharacter: number,
): Range => ({
  start: { line, character, offset: 0 },
  end: { line: endLine, character: endCharacter, offset: 0 },
});

const foo: Diagnostic = {
  rule: "no-foo",
  severity: "error",
  message: "Foo is not allowed here. Use Bar.",
  range: range(2, 0, 2, 3),
  fixes: [
    {
      title: "Write Bar",
      edits: [{ range: range(2, 0, 2, 3), newText: "Bar" }],
      applicability: "safe",
    },
  ],
  url: "https://example.com/rules#no-foo",
};

const baz: Diagnostic = {
  rule: "odd-baz",
  severity: "warning",
  message: "Baz is odd.",
  range: range(11, 4, 11, 7),
  url: "https://example.com/odd-baz",
};

const qux: Diagnostic = {
  rule: "note-qux",
  severity: "information",
  message: "Qux is worth a look.",
  range: range(99, 0, 99, 3),
};

const quux: Diagnostic = {
  rule: "tip-quux",
  severity: "hint",
  message: "Quux could be shorter.",
  // An empty range: a place between two characters.
  range: range(100, 0, 100, 0),
  fixes: [
    {
      title: "Remove it",
      edits: [{ range: range(100, 0, 101, 0), newText: "" }],
    },
    {
      title: "Write Qx",
      edits: [{ range: range(100, 0, 100, 4), newText: "Qx" }],
    },
  ],
};

const wide: Diagnostic = {
  rule: "wide-section",
  severity: "warning",
  message: "Wide: 50%, done\nnow.",
  range: range(0, 0, 2, 7),
};

export const sampleRun: LintRun = {
  reports: [
    { file: "conf/httpd.conf", diagnostics: [foo, baz, qux, quux] },
    { file: "conf/clean.conf", diagnostics: [] },
    { file: "sites/a b,c:d.conf", diagnostics: [wide] },
  ],
  failures: [{ file: "missing.conf", message: "No such file or folder." }],
  crashes: [],
};

/** The same run with a rule that crashed on one of its files. */
export const crashedRun: LintRun = {
  ...sampleRun,
  failures: [],
  crashes: [{ file: "conf/clean.conf", rule: "odd-baz", detail: "boom" }],
};

export const cleanRun: LintRun = {
  reports: [
    { file: "a.conf", diagnostics: [] },
    { file: "b.conf", diagnostics: [] },
  ],
  failures: [],
  crashes: [],
};
