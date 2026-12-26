import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import type { Document, Node, Position, Range } from "./ast.ts";
import { parse } from "./parser.ts";
import { disagreements, outline } from "./testing/conformance.ts";
import type {
  ConformanceCase,
  ConformanceFile,
  HttpdRecord,
} from "./testing/conformance.ts";

// The cases are read as text: the file is large, and importing it would make
// the compiler work out a type for every case.
const file = JSON.parse(
  readFileSync(new URL("./parser-cases.json", import.meta.url), "utf8"),
) as ConformanceFile;

/** A real httpd configuration has no template tags, so the cases have none. */
const asHttpd = (input: string): Document => parse(input, { templates: false });

interface Runnable {
  id: string;
  /** The start of the case's title, for the name of the test. */
  about: string;
  input: string;
  item: ConformanceCase;
}

const runnable: Runnable[] = file.cases.flatMap((item) =>
  item.input === null
    ? []
    : [
        {
          id: item.id,
          about:
            item.title.length > 90
              ? `${item.title.slice(0, 90)}...`
              : item.title,
          input: item.input,
          item,
        },
      ],
);

/** The cases whose answer from httpd can be held against the parser's. */
const compared = runnable.filter(
  ({ item }) => item.skip === undefined && item.differs === undefined,
);

describe("conformance with httpd", () => {
  it.each(runnable)("$id gives the pinned tree: $about", ({ input, item }) => {
    expect(outline(asHttpd(input))).toEqual(item.expect);
  });

  it.each(compared)("$id agrees with what httpd answered", (entry) => {
    expect(disagreements(entry.item.httpd, asHttpd(entry.input))).toEqual([]);
  });
});

describe("the conformance cases", () => {
  const ids = file.cases.map((item) => item.id);

  it("hold every row of the table of experiments once", () => {
    const rows = Array.from(
      { length: 316 },
      (_, index) => `T${String(index + 1).padStart(3, "0")}`,
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(rows.filter((id) => !ids.includes(id))).toEqual([]);
  });

  it("say why whenever httpd's answer is not compared", () => {
    const unexplained = file.cases.filter(
      (item) =>
        item.skip === "" ||
        item.differs === "" ||
        (item.skip !== undefined && item.differs !== undefined) ||
        (item.input === null && item.skip === undefined),
    );
    expect(unexplained.map((item) => item.id)).toEqual([]);
  });

  // A new case that is not compared has to be counted here by hand.
  it("leave httpd's answer out for a known number of cases only", () => {
    const skipped = file.cases.filter((item) => item.skip !== undefined);
    const tooLarge = skipped.filter((item) => item.input === null);
    const different = file.cases.filter((item) => item.differs !== undefined);
    expect(file.cases).toHaveLength(401);
    expect(skipped).toHaveLength(47);
    expect(tooLarge.map((item) => item.id)).toEqual([
      "T239",
      "T240",
      "T241",
      "T259",
    ]);
    expect(different.map((item) => item.id)).toEqual([
      "T252",
      "T254",
      "T255",
      "T256",
      "T257",
    ]);
    expect(compared).toHaveLength(349);
  });

  it("pin a result for every case that has an input", () => {
    const unpinned = runnable.filter(({ item }) => item.expect === undefined);
    expect(unpinned.map(({ id }) => id)).toEqual([]);
  });
});

/** The record of an unknown directive on line 1. */
const unknownName = (name: string): HttpdRecord => ({
  status: "error",
  class: "B",
  line: 1,
  message: `Invalid command '${name}', perhaps misspelled or defined by a module not included in the server configuration`,
});

/** What is wrong when httpd says the Define on line 1 has too many words. */
const refusedDefine = (text: string): string[] =>
  disagreements(
    {
      status: "error",
      class: "A",
      line: 1,
      message: "Define takes 1-2 arguments, Define a variable",
    },
    asHttpd(text),
  );

describe("the comparison with httpd's answer", () => {
  it("finds a problem that httpd does not have", () => {
    const found = disagreements({ status: "ok" }, asHttpd("</Directory>\n"));
    expect(found).toEqual([
      "httpd accepts the input, parser: stray-closing-tag",
    ]);
  });

  it("finds a missing problem", () => {
    const record: HttpdRecord = {
      status: "error",
      class: "A",
      line: 1,
      message: "<file>:1: <Directory> was not closed.",
    };
    const closed = asHttpd("<Directory /srv/www>\n</Directory>\n");
    expect(disagreements(record, closed)).toHaveLength(1);
    expect(disagreements(record, asHttpd("<Directory /srv/www>\n"))).toEqual(
      [],
    );
  });

  it("finds a wrong argument, line, depth and name in the tree", () => {
    const document = asHttpd(
      "<Location /a>\nHeader set X-A \\\n  b\n</Location>\n",
    );
    const open: [number, number, string] = [0, 1, "<Location /a>"];
    const check = (tree: [number, number, string][]) =>
      disagreements({ status: "ok", tree }, document);
    expect(check([open, [1, 3, "Header set X-A   b"]])).toEqual([]);
    expect(check([open, [1, 3, "Header set X-A b"]])).toHaveLength(1);
    expect(check([open, [1, 2, "Header set X-A   b"]])).toHaveLength(1);
    expect(check([open, [0, 3, "Header set X-A   b"]])).toHaveLength(1);
    expect(check([open, [1, 3, "Footer set X-A   b"]])).toHaveLength(1);
    expect(check([open])).toHaveLength(1);
  });

  it("splices a kept conditional section and drops a skipped one", () => {
    const document = asHttpd(
      "<IfModule a>\nHeader set A 1\n</IfModule>\n" +
        "<IfModule b>\nHeader set B 2\nDefine V b\n</IfModule>\nDefine W w\n",
    );
    const check = (kept: boolean[]) =>
      disagreements(
        {
          status: "ok",
          kept,
          tree: [[0, 2, "Header set A 1"]],
          defines: { W: "w" },
        },
        document,
      );
    expect(check([true, false])).toEqual([]);
    expect(check([false, true])).not.toEqual([]);
  });

  it("finds a value that was read differently", () => {
    const document = asHttpd('Define A "x y"\nDefine B\n');
    const check = (defines: Record<string, string | null>) =>
      disagreements({ status: "ok", defines }, document);
    expect(check({ A: "x y", B: null })).toEqual([]);
    expect(check({ A: "x", B: null })).toHaveLength(1);
    expect(check({ A: "x y" })).toHaveLength(1);
    expect(check({ A: "x y", B: null, C: null })).toHaveLength(1);
  });

  it("finds a name that was read differently", () => {
    const document = asHttpd("Foo> a\n");
    expect(disagreements(unknownName("Foo"), document)).toEqual([]);
    expect(disagreements(unknownName("Foo>"), document)).toHaveLength(1);
  });

  it("finds an error text that was read differently", () => {
    const document = asHttpd("Error [a \\\n b]\n");
    const check = (message: string) =>
      disagreements(
        { status: "error", class: "B", line: 2, message },
        document,
      );
    expect(check("[a  b]")).toEqual([]);
    expect(check("[a b]")).toHaveLength(1);
  });

  it("finds a word count that httpd refuses", () => {
    expect(refusedDefine("Define A b c\n")).toEqual([]);
    expect(refusedDefine('Define A "b c"\n')).toHaveLength(1);
  });
});

/** Every node of a document, in order. */
const allNodes = (nodes: readonly Node[]): Node[] =>
  nodes.flatMap((node) =>
    node.type === "section" ? [node, ...allNodes(node.children)] : [node],
  );

/** Every range a node carries. */
function rangesOf(node: Node): Range[] {
  const ranges = [node.range, ...(node.continuations ?? [])];
  if (node.brokenContinuation) ranges.push(node.brokenContinuation);
  if (node.type !== "directive" && node.type !== "section") return ranges;
  ranges.push(node.nameRange, node.argsRange);
  ranges.push(...node.args.map((arg) => arg.range));
  if (node.nameBracket) ranges.push(node.nameBracket);
  if (node.type === "section") {
    ranges.push(node.openRange);
    if (node.closeRange) ranges.push(node.closeRange);
    if (node.closingBracket) ranges.push(node.closingBracket);
    if (node.openTrailing) ranges.push(node.openTrailing.range);
    if (node.closeTrailing) ranges.push(node.closeTrailing.range);
  }
  return ranges;
}

/** Where each line of a text starts. */
function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (
    let at = text.indexOf("\n");
    at !== -1;
    at = text.indexOf("\n", at + 1)
  ) {
    starts.push(at + 1);
  }
  return starts;
}

/** True when a position names a place of the text, on the line it says. */
function isSound(position: Position, text: string, starts: number[]): boolean {
  const start = starts[position.line];
  const next = starts[position.line + 1] ?? text.length + 1;
  return (
    start !== undefined &&
    position.offset === start + position.character &&
    position.offset < next
  );
}

/** The ranges of a parsed text that do not lie soundly in it. */
function unsoundRanges(text: string): Range[] {
  const document = asHttpd(text);
  const starts = lineStartsOf(text);
  const ranges = [
    ...allNodes(document.nodes).flatMap(rangesOf),
    ...document.problems.map((problem) => problem.range),
    ...(document.ignoredLines ?? []),
  ];
  return ranges.filter(
    (range) =>
      !isSound(range.start, text, starts) ||
      !isSound(range.end, text, starts) ||
      range.start.offset > range.end.offset,
  );
}

/** The arguments on one line whose range does not hold their text. */
function misplacedArguments(text: string): string[] {
  return allNodes(asHttpd(text).nodes).flatMap((node) =>
    node.type === "directive" || node.type === "section"
      ? node.args
          // An argument that a backslash splits over two lines has a line
          // break in its range that is not in its text.
          .filter((arg) => arg.range.start.line === arg.range.end.line)
          .filter(
            (arg) =>
              text.slice(arg.range.start.offset, arg.range.end.offset) !==
              arg.raw,
          )
          .map((arg) => arg.raw)
      : [],
  );
}

describe("positions, for every conformance input", () => {
  it("put every range inside the text, on the line it names", () => {
    const bad = runnable.filter(({ input }) => unsoundRanges(input).length > 0);
    expect(bad.map(({ id }) => id)).toEqual([]);
  });

  it("give each argument the range of its text", () => {
    const bad = runnable.filter(
      ({ input }) => misplacedArguments(input).length > 0,
    );
    expect(bad.map(({ id }) => id)).toEqual([]);
  });

  it("give one line record for every line of the text", () => {
    const bad = runnable.filter(({ input }) => {
      const { lines } = asHttpd(input);
      const count = input.split("\n").length;
      return lines.length !== count || Object.keys(lines).length !== count;
    });
    expect(bad.map(({ id }) => id)).toEqual([]);
  });
});

describe("the templates option, for every conformance input", () => {
  const plain = runnable.filter(({ input }) => !input.includes("{{"));

  it("changes nothing for a text without template tags", () => {
    const changed = plain.filter(
      ({ input, item }) =>
        !isDeepStrictEqual(outline(parse(input)), item.expect),
    );
    expect(plain.length).toBeGreaterThan(380);
    expect(changed.map(({ id }) => id)).toEqual([]);
  });
});
