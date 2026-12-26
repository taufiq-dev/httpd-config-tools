import { describe, expect, it } from "vitest";
import { onOneLine, stylish } from "./stylish.ts";
import { cleanRun, crashedRun, range, sampleRun } from "./test-run.ts";
import { cpuMs } from "../../core/testing/cpu-time.ts";

const plain = { color: false, fixHint: true };

const fix = (applicability?: "safe" | "manual") => ({
  title: "Write Bar",
  edits: [{ range: range(0, 0, 0, 3), newText: "Bar" }],
  ...(applicability ? { applicability } : {}),
});

/** An error with the given ways to repair it. */
const finding = (...fixes: ReturnType<typeof fix>[]) => ({
  rule: "no-foo",
  severity: "error" as const,
  message: "Foo.",
  range: range(0, 0, 0, 3),
  fixes,
});

describe("stylish", () => {
  it("groups findings by file and ends with a summary", () => {
    expect(stylish(sampleRun, plain)).toBe(
      [
        "conf/httpd.conf",
        "  3:1    error    Foo is not allowed here. Use Bar.  no-foo",
        "  12:5   warning  Baz is odd.  odd-baz",
        "  100:1  info     Qux is worth a look.  note-qux",
        "  101:1  hint     Quux could be shorter.  tip-quux",
        "",
        "sites/a b,c:d.conf",
        "  1:1  warning  Wide: 50%, done now.  wide-section",
        "",
        "1 error, 2 warnings, 1 info and 1 hint in 2 of 3 files. 1 can be repaired with --fix.",
        "",
      ].join("\n"),
    );
  });

  it("leaves the fix hint out when asked to", () => {
    expect(stylish(sampleRun, { color: false, fixHint: false })).toContain(
      "\n1 error, 2 warnings, 1 info and 1 hint in 2 of 3 files.\n",
    );
  });

  it("says so when nothing was found", () => {
    expect(stylish(cleanRun, plain)).toBe("No problems in 2 files.\n");
  });

  // The summary is what a person reads last. It must not call a run clean
  // or complete when a rule gave up.
  it("says in the summary that a rule crashed", () => {
    expect(stylish(crashedRun, plain)).toContain(
      "\n1 error, 2 warnings, 1 info and 1 hint in 2 of 3 files. 1 can be repaired with --fix. 1 rule crashed. The report is not complete.\n",
    );
    const twoRules = {
      ...cleanRun,
      crashes: [
        { file: "a.conf", rule: "odd-baz", detail: "boom" },
        { file: "b.conf", rule: "odd-baz", detail: "boom" },
        { file: "b.conf", rule: "no-foo", detail: "bang" },
      ],
    };
    expect(stylish(twoRules, plain)).toBe(
      "No problems in 2 files, but 2 rules crashed. The report is not complete.\n",
    );
    expect(stylish(twoRules, { color: true, fixHint: true })).not.toContain(
      "\u001B[32m",
    );
  });

  it("counts only the fixes that --fix would apply", () => {
    const run = {
      reports: [
        {
          file: "a.conf",
          diagnostics: [
            finding(fix("safe")),
            finding(fix("manual")),
            finding(fix()),
            finding(fix("safe"), fix("safe")),
            finding(fix("manual"), fix("safe")),
          ],
        },
      ],
      failures: [],
      crashes: [],
    };
    expect(stylish(run, plain)).toContain(
      "\n5 errors in 1 of 1 file. 2 can be repaired with --fix.\n",
    );
  });

  it("writes one file and one finding in the singular", () => {
    const run = {
      reports: [
        {
          file: "a.conf",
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
    expect(stylish(run, plain)).toBe(
      "a.conf\n  1:1  warning  Baz is odd.  odd-baz\n\n1 warning in 1 of 1 file.\n",
    );
    expect(
      stylish(
        {
          reports: [run.reports[0]!].map((report) => ({
            ...report,
            diagnostics: [],
          })),
          failures: [],
          crashes: [],
        },
        plain,
      ),
    ).toBe("No problems in 1 file.\n");
  });

  it("prints nothing when no file was checked", () => {
    expect(
      stylish(
        { reports: [], failures: [{ file: "x", message: "y" }], crashes: [] },
        plain,
      ),
    ).toBe("");
  });

  it("colours the parts on a terminal and keeps the columns straight", () => {
    const ESC = "\u001B[";
    expect(stylish(sampleRun, { color: true, fixHint: true })).toBe(
      [
        `${ESC}4mconf/httpd.conf${ESC}24m`,
        `  ${ESC}2m3:1  ${ESC}22m  ${ESC}31merror  ${ESC}39m  Foo is not allowed here. Use Bar.  ${ESC}2mno-foo${ESC}22m`,
        `  ${ESC}2m12:5 ${ESC}22m  ${ESC}33mwarning${ESC}39m  Baz is odd.  ${ESC}2modd-baz${ESC}22m`,
        `  ${ESC}2m100:1${ESC}22m  ${ESC}34minfo   ${ESC}39m  Qux is worth a look.  ${ESC}2mnote-qux${ESC}22m`,
        `  ${ESC}2m101:1${ESC}22m  ${ESC}2mhint   ${ESC}22m  Quux could be shorter.  ${ESC}2mtip-quux${ESC}22m`,
        "",
        `${ESC}4msites/a b,c:d.conf${ESC}24m`,
        `  ${ESC}2m1:1${ESC}22m  ${ESC}33mwarning${ESC}39m  Wide: 50%, done now.  ${ESC}2mwide-section${ESC}22m`,
        "",
        `${ESC}1m${ESC}31m1 error, 2 warnings, 1 info and 1 hint in 2 of 3 files.${ESC}39m${ESC}22m 1 can be repaired with --fix.`,
        "",
      ].join("\n"),
    );
  });

  it("colours the summary by the worst finding", () => {
    const ESC = "\u001B[";
    expect(stylish(cleanRun, { color: true, fixHint: true })).toBe(
      `${ESC}32mNo problems in 2 files.${ESC}39m\n`,
    );
    const warningsOnly = {
      reports: [sampleRun.reports[2]!],
      failures: [],
      crashes: [],
    };
    expect(stylish(warningsOnly, { color: true, fixHint: true })).toContain(
      `${ESC}1m${ESC}33m1 warning in 1 of 1 file.${ESC}39m${ESC}22m\n`,
    );
  });

  // A message may repeat words of the checked file, and a file may be
  // called anything. Neither may move the cursor or clear the screen.
  it("spells out control characters in a file name and in a message", () => {
    const run = {
      reports: [
        {
          file: "a\u001B[2J\tb\r.conf",
          diagnostics: [
            {
              rule: "no-foo",
              severity: "error" as const,
              message: "\u001B[31mFoo\u0007 is\u009B odd.\u007F",
              range: range(0, 0, 0, 3),
            },
          ],
        },
      ],
      failures: [],
      crashes: [],
    };
    expect(stylish(run, plain)).toBe(
      [
        String.raw`a\x1B[2J\tb\r.conf`,
        String.raw`  1:1  error  \x1B[31mFoo\x07 is\x9B odd.\x7F  no-foo`,
        "",
        "1 error in 1 of 1 file.",
        "",
      ].join("\n"),
    );
  });

  it("keeps the colours it adds itself", () => {
    const run = {
      reports: [
        {
          file: "a\u001B.conf",
          diagnostics: [
            {
              rule: "no-foo",
              severity: "error" as const,
              message: "Foo.",
              range: range(0, 0, 0, 3),
            },
          ],
        },
      ],
      failures: [],
      crashes: [],
    };
    expect(stylish(run, { color: true, fixHint: true })).toContain(
      "\u001B[4m" + String.raw`a\x1B.conf` + "\u001B[24m",
    );
  });

  // A generated file can have a finding on every line. Passing them all to
  // one function call as arguments is more than the engine takes.
  it("prints a file with 200,000 findings", () => {
    const diagnostics = Array.from({ length: 200_000 }, (_, line) => ({
      rule: "odd-baz",
      severity: "warning" as const,
      message: "Baz is odd.",
      range: range(line, 0, line, 3),
    }));
    const lines = stylish(
      {
        reports: [{ file: "big.conf", diagnostics }],
        failures: [],
        crashes: [],
      },
      plain,
    ).split("\n");
    expect(lines).toHaveLength(200_004);
    expect(lines[1]).toBe("  1:1       warning  Baz is odd.  odd-baz");
    expect(lines[200_000]).toBe("  200000:1  warning  Baz is odd.  odd-baz");
    expect(lines[200_002]).toBe("200000 warnings in 1 of 1 file.");
  });
});

describe("onOneLine", () => {
  it("makes one space of a line break and the blank characters around it", () => {
    expect(onOneLine("a  \n\t b\r\nc")).toBe("a b c");
    expect(onOneLine("  a  b  ")).toBe("  a  b  ");
  });

  // A pattern that starts with \s* takes the square of this length: some
  // minutes for this text.
  it("is quick on a message with a long run of spaces", () => {
    const gap = " ".repeat(2_000_000);
    const start = cpuMs();
    expect(onOneLine(`a${gap}b\nc`)).toHaveLength(gap.length + 4);
    expect(cpuMs() - start).toBeLessThan(2000);
  });
});

describe("a file name that a log would run as a command", () => {
  it("does not start a line with ::", () => {
    const run = {
      reports: [{ file: "::error::pwned", diagnostics: [finding()] }],
      failures: [],
      crashes: [],
    };
    expect(stylish(run, plain).split("\n")[0]).toBe("./::error::pwned");
  });
});
