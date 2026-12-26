import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  SEARCH_LIMIT,
  changedBlocks,
  headerName,
  linesOf,
  unifiedDiff,
} from "./diff.ts";
import { removeWorkspaces, workspace } from "./test-support.ts";
import { cpuMs } from "../core/testing/cpu-time.ts";

afterAll(removeWorkspaces);

/** Stops the test with a message when a diff is not what `applyDiff` can follow. */
function must(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`The diff is wrong: ${message}`);
}

/**
 * Applies a unified diff to a text, the way `patch` does, but strictly:
 * every line of a hunk must be where the hunk says it is, and every count
 * in a hunk header must be right. Written for the tests, apart from the
 * code it checks.
 */
function applyDiff(before: string, diff: string): string {
  const old = linesOf(before);
  const result: string[] = [];
  let position = 0;
  const rows = diff.split("\n");
  // The text ends with a line feed, so the last piece is empty.
  must(rows.pop() === "", "it does not end with a line feed");
  must(rows[0]?.startsWith("--- ") === true, "no --- line");
  must(rows[1]?.startsWith("+++ ") === true, "no +++ line");
  let index = 2;
  while (index < rows.length) {
    const head = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/.exec(
      rows[index]!,
    );
    must(head !== null, `"${rows[index]}" is not a hunk header`);
    index++;
    const oldCount = head[2] === undefined ? 1 : Number(head[2]);
    const newCount = head[4] === undefined ? 1 : Number(head[4]);
    const oldStart = Number(head[1]) - (oldCount === 0 ? 0 : 1);
    const newStart = Number(head[3]) - (newCount === 0 ? 0 : 1);
    must(oldStart >= position, "a hunk starts before the last one ended");
    while (position < oldStart) result.push(old[position++]!);
    must(
      result.length === newStart,
      `a hunk says +${head[3]} at the wrong place`,
    );
    let seenOld = 0;
    let seenNew = 0;
    while (index < rows.length && !rows[index]!.startsWith("@@")) {
      const mark = rows[index]![0];
      let line = `${rows[index]!.slice(1)}\n`;
      index++;
      if (rows[index] === "\\ No newline at end of file") {
        line = line.slice(0, -1);
        index++;
      }
      must(mark === " " || mark === "-" || mark === "+", `the mark "${mark}"`);
      if (mark !== "+") {
        must(old[position] === line, `line ${position + 1} is not ${line}`);
        position++;
        seenOld++;
      }
      if (mark !== "-") {
        result.push(line);
        seenNew++;
      }
    }
    must(
      seenOld === oldCount,
      `a hunk says ${oldCount} old lines, has ${seenOld}`,
    );
    must(
      seenNew === newCount,
      `a hunk says ${newCount} new lines, has ${seenNew}`,
    );
  }
  while (position < old.length) result.push(old[position++]!);
  return result.join("");
}

const numbered = (count: number, prefix = "line"): string =>
  Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}\n`).join(
    "",
  );

describe("linesOf", () => {
  it("keeps the line ends, and a last line without one", () => {
    expect(linesOf("a\nb\r\n\nc")).toEqual(["a\n", "b\r\n", "\n", "c"]);
    expect(linesOf("")).toEqual([]);
    expect(linesOf("\n")).toEqual(["\n"]);
  });
});

/** The blocks for two words, each letter standing for a line. */
const blocks = (a: string, b: string, limit?: number) =>
  changedBlocks([...a], [...b], limit);

describe("changedBlocks", () => {
  it("finds nothing in two equal lists", () => {
    expect(blocks("abc", "abc")).toEqual([]);
    expect(blocks("", "")).toEqual([]);
  });

  it("finds one changed line", () => {
    expect(blocks("abcde", "abXde")).toEqual([
      { aStart: 2, aEnd: 3, bStart: 2, bEnd: 3 },
    ]);
  });

  it("finds a line that was added and a line that was removed", () => {
    expect(blocks("abc", "abXc")).toEqual([
      { aStart: 2, aEnd: 2, bStart: 2, bEnd: 3 },
    ]);
    expect(blocks("abXc", "abc")).toEqual([
      { aStart: 2, aEnd: 3, bStart: 2, bEnd: 2 },
    ]);
  });

  it("finds changes at both ends", () => {
    expect(blocks("abcdef", "Xbcde")).toEqual([
      { aStart: 0, aEnd: 1, bStart: 0, bEnd: 1 },
      { aStart: 5, aEnd: 6, bStart: 5, bEnd: 5 },
    ]);
  });

  it("keeps what two changes have between them", () => {
    // The shortest way from one to the other keeps "b", "d" and "f".
    expect(blocks("abcdefg", "bXdYfgZ")).toEqual([
      { aStart: 0, aEnd: 1, bStart: 0, bEnd: 0 },
      { aStart: 2, aEnd: 3, bStart: 1, bEnd: 2 },
      { aStart: 4, aEnd: 5, bStart: 3, bEnd: 4 },
      { aStart: 7, aEnd: 7, bStart: 6, bEnd: 7 },
    ]);
  });

  it("handles an empty side", () => {
    expect(blocks("", "ab")).toEqual([
      { aStart: 0, aEnd: 0, bStart: 0, bEnd: 2 },
    ]);
    expect(blocks("ab", "")).toEqual([
      { aStart: 0, aEnd: 2, bStart: 0, bEnd: 0 },
    ]);
  });

  it("gives one block for everything between the ends when the search is given up", () => {
    expect(blocks("abcdefg", "aXcdeYg", 1)).toEqual([
      { aStart: 1, aEnd: 6, bStart: 1, bEnd: 6 },
    ]);
    // With room to search, the three lines in the middle are kept.
    expect(blocks("abcdefg", "aXcdeYg", 4)).toHaveLength(2);
  });
});

describe("unifiedDiff", () => {
  it("is empty for two equal texts", () => {
    expect(unifiedDiff("a.conf", "x\n", "x\n")).toBe("");
  });

  it("shows a changed line with three lines around it", () => {
    const before = numbered(10);
    const after = before.replace("line 5\n", "LINE 5\n");
    expect(unifiedDiff("conf/httpd.conf", before, after)).toBe(
      [
        "--- a/conf/httpd.conf",
        "+++ b/conf/httpd.conf",
        "@@ -2,7 +2,7 @@",
        " line 2",
        " line 3",
        " line 4",
        "-line 5",
        "+LINE 5",
        " line 6",
        " line 7",
        " line 8",
        "",
      ].join("\n"),
    );
  });

  it("puts changes that are close into one hunk and others into two", () => {
    const before = numbered(30);
    const close = before
      .replace("line 5\n", "LINE 5\n")
      .replace("line 11\n", "LINE 11\n");
    expect(unifiedDiff("a", before, close).match(/^@@/gm)).toHaveLength(1);
    const apart = before
      .replace("line 5\n", "LINE 5\n")
      .replace("line 13\n", "LINE 13\n");
    const diff = unifiedDiff("a", before, apart);
    expect(diff.match(/^@@.*$/gm)).toEqual([
      "@@ -2,7 +2,7 @@",
      "@@ -10,7 +10,7 @@",
    ]);
  });

  it("counts the lines of the new text when lines were added before", () => {
    const before = numbered(20);
    const after = before
      .replace("line 2\n", "line 2\nnew a\nnew b\n")
      .replace("line 15\n", "");
    expect(unifiedDiff("a", before, after).match(/^@@.*$/gm)).toEqual([
      "@@ -1,5 +1,7 @@",
      "@@ -12,7 +14,6 @@",
    ]);
  });

  it("writes a removed first line and an added last line", () => {
    expect(unifiedDiff("a", "x\ny\n", "y\n")).toBe(
      "--- a/a\n+++ b/a\n@@ -1,2 +1 @@\n-x\n y\n",
    );
    expect(unifiedDiff("a", "x\n", "x\ny\n")).toBe(
      "--- a/a\n+++ b/a\n@@ -1 +1,2 @@\n x\n+y\n",
    );
  });

  it("writes a text that becomes empty, and one that was empty", () => {
    expect(unifiedDiff("a", "x\n", "")).toBe(
      "--- a/a\n+++ b/a\n@@ -1 +0,0 @@\n-x\n",
    );
    expect(unifiedDiff("a", "", "x\n")).toBe(
      "--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+x\n",
    );
  });

  it("says when a last line has no line end", () => {
    expect(unifiedDiff("a", "x\ny", "x\nz")).toBe(
      [
        "--- a/a",
        "+++ b/a",
        "@@ -1,2 +1,2 @@",
        " x",
        "-y",
        "\\ No newline at end of file",
        "+z",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );
    // Only the line end differs.
    expect(unifiedDiff("a", "x", "x\n")).toBe(
      "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n\\ No newline at end of file\n+x\n",
    );
    // The last line is only context.
    expect(unifiedDiff("a", "x\ny", "X\ny")).toBe(
      "--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n-x\n+X\n y\n\\ No newline at end of file\n",
    );
  });

  it("keeps a carriage return in the line it ends", () => {
    expect(unifiedDiff("a", "x\r\ny\r\n", "x\r\nz\r\n")).toBe(
      "--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n x\r\n-y\r\n+z\r\n",
    );
  });

  it("writes the whole path of a file outside the working folder without the first slash", () => {
    expect(unifiedDiff("/etc/apache2/ports.conf", "a\n", "b\n")).toMatch(
      /^--- a\/etc\/apache2\/ports\.conf\n\+\+\+ b\/etc\/apache2\/ports\.conf\n/,
    );
  });

  // Each of these was made by changing a text in a known way. The diff has
  // to lead from the old text to exactly the new one.
  it.each([
    [
      "a change in the middle",
      numbered(50),
      (text: string) => text.replace("line 25\n", "changed\n"),
    ],
    [
      "many changes",
      numbered(200),
      (text: string) => text.replace(/line (\d*7)\n/g, "seven $1\nmore\n"),
    ],
    [
      "lines removed",
      numbered(60),
      (text: string) => text.replace(/line \d*3\n/g, ""),
    ],
    ["everything new", numbered(12), () => numbered(9, "other")],
    [
      "a last line without a line end",
      `${numbered(8)}end`,
      (text: string) => text.replace("line 2\n", ""),
    ],
    [
      "a line end added at the end",
      `${numbered(8)}end`,
      (text: string) => `${text}\n`,
    ],
    [
      "a line end removed at the end",
      numbered(8),
      (text: string) => text.slice(0, -1),
    ],
    [
      "repeated lines",
      "a\nb\na\nb\na\nb\na\n",
      (text: string) => text.replace("b\na\nb", "b\nb"),
    ],
    [
      "CRLF line ends",
      numbered(20).replaceAll("\n", "\r\n"),
      (text: string) => text.replace("line 9\r\n", "nine\r\n"),
    ],
    ["blank lines", "\n\n\nx\n\n\n", (text: string) => text.replace("x\n", "")],
  ])("leads from the old text to the new one: %s", (_name, before, change) => {
    const after = change(before);
    expect(after).not.toBe(before);
    expect(applyDiff(before, unifiedDiff("a.conf", before, after))).toBe(after);
  });

  it("leads to the new text for many made-up changes", () => {
    // A fixed sequence of numbers, so a failure can be repeated.
    let seed = 12345;
    const random = (below: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % below;
    };
    for (let round = 0; round < 300; round++) {
      const lines = Array.from(
        { length: random(40) },
        () => `${"abcd"[random(4)]}\n`,
      );
      const changed = [...lines];
      for (let edits = random(6); edits > 0; edits--) {
        const at = random(changed.length + 1);
        if (random(2) === 0) changed.splice(at, random(3));
        else changed.splice(at, 0, `${"abcdX"[random(5)]}\n`);
      }
      const before = lines.join("") + (random(5) === 0 ? "tail" : "");
      const after = changed.join("") + (random(5) === 0 ? "tail" : "");
      const diff = unifiedDiff("a", before, after);
      // Equal texts give no diff at all, which cannot be applied.
      const led =
        before === after
          ? diff === ""
            ? after
            : "a diff for two equal texts"
          : applyDiff(before, diff);
      expect(led).toBe(after);
    }
  });

  it("finds the few changed lines of a long file quickly", () => {
    const before = numbered(60_000);
    const after = before
      .replace("line 10\n", "ten\n")
      .replace("line 30000\n", "")
      .replace("line 59990\n", "line 59990\nadded\n");
    const start = cpuMs();
    const diff = unifiedDiff("big.conf", before, after);
    expect(cpuMs() - start).toBeLessThan(2000);
    expect(diff.match(/^@@/gm)).toHaveLength(3);
    expect(diff.split("\n").length).toBeLessThan(40);
    expect(applyDiff(before, diff)).toBe(after);
  });

  it("still gives a right diff when two long texts share nothing", () => {
    const before = numbered(SEARCH_LIMIT + 50, "old");
    const after = numbered(SEARCH_LIMIT + 50, "new");
    const start = cpuMs();
    const diff = unifiedDiff("a", before, after);
    expect(cpuMs() - start).toBeLessThan(5000);
    expect(applyDiff(before, diff)).toBe(after);
  });
});

describe("headerName", () => {
  it("leaves a plain name as it is", () => {
    expect(headerName("a", "conf/httpd.conf")).toBe("a/conf/httpd.conf");
    expect(headerName("b", "caf\u00E9.conf")).toBe("b/caf\u00E9.conf");
  });

  it("puts a tab after a name with a space, as diff does", () => {
    expect(headerName("a", "my site.conf")).toBe("a/my site.conf\t");
  });

  // Printed as it is, such a name could start a new line of the diff.
  it("writes a name with a control character or a quote in quotes", () => {
    expect(headerName("a", "x\ny.conf")).toBe(String.raw`"a/x\ny.conf"`);
    expect(headerName("a", 'say "hi".conf')).toBe(
      String.raw`"a/say \"hi\".conf"`,
    );
    expect(headerName("a", "back\\slash")).toBe(String.raw`"a/back\\slash"`);
    expect(headerName("a", "esc\u001B[2J")).toBe(String.raw`"a/esc\033[2J"`);
    expect(headerName("a", "c1\u009B")).toBe(String.raw`"a/c1\302\233"`);
  });
});

const hasPatch = spawnSync("patch", ["--version"]).status === 0;

/** Writes the old text to a file, gives the diff to `patch` and reads the file back. */
function patched(name: string, before: string, after: string): string {
  const cwd = workspace({ [name]: before });
  execFileSync("patch", ["-p1", "--silent"], {
    cwd,
    input: unifiedDiff(name, before, after),
  });
  return readFileSync(join(cwd, name), "utf8");
}

/** The program `patch` is what people feed the diff to. */
describe.skipIf(!hasPatch)("a diff given to patch", () => {
  it.each([
    [
      "changes in three places",
      numbered(40),
      (text: string) =>
        text
          .replace("line 3\n", "three\n")
          .replace("line 20\n", "")
          .replace("line 38\n", "line 38\nnew\n"),
    ],
    [
      "a last line that gets its line end",
      `${numbered(5)}end`,
      (text: string) => `${text}\n`,
    ],
    [
      "a last line that loses its line end",
      numbered(5),
      (text: string) => text.slice(0, -1),
    ],
    [
      "a first line removed",
      numbered(5),
      (text: string) => text.replace("line 1\n", ""),
    ],
  ])("gives the new text: %s", (_name, before, change) => {
    const after = change(before);
    expect(patched("conf/httpd.conf", before, after)).toBe(after);
  });

  it("gives the new text for a file with a space in its name", () => {
    expect(patched("my site.conf", "a\nb\n", "a\nc\n")).toBe("a\nc\n");
  });
});
