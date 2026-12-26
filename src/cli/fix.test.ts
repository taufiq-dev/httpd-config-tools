import { describe, expect, it } from "vitest";
import type { Position, Range } from "../core/ast.ts";
import type { Diagnostic, Fix, TextEdit } from "../core/diagnostic.ts";
import { applyEdits, fixText, safeFix, type Checked } from "./fix.ts";

/** A position on line 0: the tests here use one-line texts and offsets only. */
const at = (offset: number): Position => ({
  line: 0,
  character: offset,
  offset,
});
const span = (start: number, end: number): Range => ({
  start: at(start),
  end: at(end),
});
const edit = (start: number, end: number, newText: string): TextEdit => ({
  range: span(start, end),
  newText,
});

function finding(rule: string, where: number, ...fixes: Fix[]): Diagnostic {
  return {
    rule,
    severity: "warning",
    message: `${rule} at ${where}`,
    range: span(where, where + 1),
    ...(fixes.length > 0 ? { fixes } : {}),
  };
}

describe("applyEdits", () => {
  it("makes edits whatever order they are given in", () => {
    expect(applyEdits("abcdef", [edit(4, 6, "X"), edit(0, 1, "YY")])).toBe(
      "YYbcdX",
    );
  });

  it("inserts and deletes", () => {
    expect(applyEdits("abc", [edit(1, 1, "-"), edit(2, 3, "")])).toBe("a-b");
  });

  it("allows edits that touch", () => {
    expect(applyEdits("abcd", [edit(0, 2, "X"), edit(2, 4, "Y")])).toBe("XY");
  });

  it("returns the text for no edits", () => {
    expect(applyEdits("abc", [])).toBe("abc");
  });

  it("refuses edits that overlap", () => {
    expect(applyEdits("abcdef", [edit(0, 3, "X"), edit(2, 4, "Y")])).toBeNull();
  });

  it("refuses an edit outside the text or backwards", () => {
    expect(applyEdits("abc", [edit(2, 9, "X")])).toBeNull();
    expect(applyEdits("abc", [edit(2, 1, "X")])).toBeNull();
  });
});

/** A fix that its rule marked as safe. The tests of `fixText` use only these. */
const safe = (title: string, ...edits: TextEdit[]): Fix => ({
  title,
  edits,
  applicability: "safe",
});

describe("safeFix", () => {
  const fix = safe("one");
  const manual: Fix = { title: "by hand", edits: [], applicability: "manual" };
  const unmarked: Fix = { title: "not marked", edits: [] };

  it("gives the fix of a finding with exactly one safe fix", () => {
    expect(safeFix(finding("r", 0, fix))).toBe(fix);
  });

  it("gives nothing for no fix or a choice of safe fixes", () => {
    expect(safeFix(finding("r", 0))).toBeUndefined();
    expect(safeFix(finding("r", 0, fix, fix))).toBeUndefined();
  });

  it("gives nothing for a fix that needs a person", () => {
    expect(safeFix(finding("r", 0, manual))).toBeUndefined();
  });

  // A rule has to say that a fix is safe. It is never assumed.
  it("gives nothing for a fix that is not marked", () => {
    expect(safeFix(finding("r", 0, unmarked))).toBeUndefined();
  });

  it("gives the one safe fix among fixes that need a person", () => {
    expect(safeFix(finding("r", 0, manual, fix, unmarked))).toBe(fix);
  });
});

const clean: Checked = { diagnostics: [], syntaxProblems: 0 };

const found = (...diagnostics: Diagnostic[]): Checked => ({
  diagnostics,
  syntaxProblems: 0,
});

/** Reports every "x" with a fix that turns it into "o". */
const noX = (text: string): Checked =>
  found(
    ...[...text.matchAll(/x/g)].map((match) =>
      finding(
        "no-x",
        match.index,
        safe("write o", edit(match.index, match.index + 1, "o")),
      ),
    ),
  );

/** Reports every "t" while there are two or more; each fix removes one. */
const noTwins = (text: string): Checked => {
  const twins = [...text.matchAll(/t/g)];
  if (twins.length < 2) return clean;
  return found(
    ...twins.map((match) =>
      finding(
        "no-twins",
        match.index,
        safe("remove", edit(match.index, match.index + 1, "")),
      ),
    ),
  );
};

/** Reports a "?" at the start with two fixes to choose from. */
const pickOne = (text: string): Checked =>
  text.startsWith("?")
    ? found(
        finding(
          "pick",
          0,
          safe("L", edit(0, 1, "L")),
          safe("R", edit(0, 1, "R")),
        ),
      )
    : clean;

/** Reports "s" with a fix that leaves the "s" where it is, next to every "x". */
const stubbornAndNoX = (text: string): Checked =>
  found(
    ...(text.includes("s")
      ? [
          finding(
            "stubborn",
            text.indexOf("s"),
            safe("add a dash", edit(0, 0, "-")),
          ),
        ]
      : []),
    ...noX(text).diagnostics,
  );

/** Reports "q" with a fix that writes a quote, which counts as a syntax problem. */
const openQuote = (text: string): Checked => ({
  diagnostics: text.includes("q")
    ? [
        finding(
          "quote",
          text.indexOf("q"),
          safe(
            "open a quote",
            edit(text.indexOf("q"), text.indexOf("q") + 1, '"'),
          ),
        ),
      ]
    : [],
  syntaxProblems: text.includes('"') ? 1 : 0,
});

/** Always reports one finding whose fix has these edits. */
const withEdits = (edits: TextEdit[]) => (): Checked =>
  found(finding("broken", 0, safe("t", ...edits)));

/** Reports every "x" with a fix that its rule did not mark as safe. */
const byHand = (text: string): Checked =>
  found(
    ...[...text.matchAll(/x/g)].map((match) =>
      finding("no-x", match.index, {
        title: "write o",
        edits: [edit(match.index, match.index + 1, "o")],
      }),
    ),
  );

describe("fixText", () => {
  it("applies fixes until none is left and returns the last check", () => {
    expect(fixText("axbxc", noX)).toEqual({
      text: "aoboc",
      first: noX("axbxc"),
      checked: clean,
      applied: 2,
      rejected: [],
      stoppedEarly: false,
    });
  });

  it("leaves a text without fixable findings alone", () => {
    const run = fixText("abc", () => found(finding("plain", 0)));
    expect(run.text).toBe("abc");
    expect(run.applied).toBe(0);
    expect(run.checked.diagnostics).toHaveLength(1);
  });

  it("checks again after each fix, so two fixes for one fault do not both run", () => {
    expect(fixText("atbtc", noTwins).text).toBe("abtc");
  });

  it("leaves a fix alone that its rule did not mark as safe", () => {
    const run = fixText("axb", byHand);
    expect(run.text).toBe("axb");
    expect(run.applied).toBe(0);
    expect(run.rejected).toEqual([]);
  });

  it("gives the check of the text as it was", () => {
    const run = fixText("axb", noX);
    expect(run.first.diagnostics).toHaveLength(1);
    expect(run.checked.diagnostics).toHaveLength(0);
  });

  it("does not choose between two fixes", () => {
    const run = fixText("?abc", pickOne);
    expect(run.text).toBe("?abc");
    expect(run.applied).toBe(0);
    expect(run.rejected).toEqual([]);
  });

  it("takes back a fix that leaves its finding in place, and goes on with other rules", () => {
    const run = fixText("sx", stubbornAndNoX);
    expect(run.text).toBe("so");
    expect(run.applied).toBe(1);
    expect(run.rejected).toEqual([
      { rule: "stubborn", reason: "the finding is still there after it" },
    ]);
    expect(run.checked.diagnostics.map((left) => left.rule)).toEqual([
      "stubborn",
    ]);
  });

  it("takes back a fix that adds a syntax problem", () => {
    const run = fixText("aqb", openQuote);
    expect(run.text).toBe("aqb");
    expect(run.rejected).toEqual([
      { rule: "quote", reason: "it leaves a new syntax problem behind" },
    ]);
  });

  it("takes back a fix whose edits cannot be made", () => {
    expect(fixText("abc", withEdits([edit(1, 99, "")])).rejected).toEqual([
      {
        rule: "broken",
        reason: "its edits overlap or point outside the text",
      },
    ]);
    expect(fixText("abc", withEdits([edit(1, 2, "b")])).rejected).toEqual([
      { rule: "broken", reason: "it changes nothing" },
    ]);
  });

  it("stops at the limit and says so", () => {
    const run = fixText("xxxxx", noX, 3);
    expect(run.text).toBe("oooxx");
    expect(run.applied).toBe(3);
    expect(run.stoppedEarly).toBe(true);
    expect(run.checked.diagnostics).toHaveLength(2);
  });

  it("does not call it early when the limit is just enough", () => {
    const run = fixText("xxx", noX, 3);
    expect(run.text).toBe("ooo");
    expect(run.stoppedEarly).toBe(false);
  });
});
