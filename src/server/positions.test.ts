import { TextDocument } from "vscode-languageserver-textdocument";
import { describe, expect, it } from "vitest";
import { createTranslator, mapRanges, readPoint } from "./positions.ts";

const translatorOf = (text: string) =>
  createTranslator(TextDocument.create("file:///srv/www/a.conf", "x", 1, text));

describe("readPoint", () => {
  it("takes a position as it is", () => {
    expect(readPoint({ line: 3, character: 7 })).toEqual({
      line: 3,
      character: 7,
    });
  });

  it("makes numbers whole and not negative", () => {
    expect(readPoint({ line: 1.9, character: -4 })).toEqual({
      line: 1,
      character: 0,
    });
    expect(readPoint({ line: Infinity, character: 1e308 })).toEqual({
      line: Number.MAX_SAFE_INTEGER,
      character: Number.MAX_SAFE_INTEGER,
    });
  });

  it.each([
    null,
    undefined,
    5,
    "1:2",
    [1, 2],
    {},
    { line: 1 },
    { line: "1", character: "2" },
    { line: null, character: 0 },
    { line: Number.NaN, character: 0 },
  ])("refuses %j", (value) => {
    expect(readPoint(value)).toBeUndefined();
  });
});

describe("a position an editor sent", () => {
  const text = "Listen 80\r\nKeepAlive On\n";

  it("stays where it is when it exists", () => {
    expect(translatorOf(text).point({ line: 1, character: 4 })).toEqual({
      line: 1,
      character: 4,
    });
  });

  it("past the end of a line becomes the end of the line, before the line ending", () => {
    const places = translatorOf(text);
    expect(places.point({ line: 0, character: 50 })).toEqual({
      line: 0,
      character: 9,
    });
    // Between the carriage return and the line feed is no place either.
    expect(places.point({ line: 0, character: 10 })).toEqual({
      line: 0,
      character: 9,
    });
  });

  it("past the last line becomes the end of the text", () => {
    expect(translatorOf(text).point({ line: 99, character: 3 })).toEqual({
      line: 2,
      character: 0,
    });
    expect(translatorOf("").point({ line: 4, character: 4 })).toEqual({
      line: 0,
      character: 0,
    });
  });

  it("with a negative number becomes the start", () => {
    expect(translatorOf(text).point({ line: -1, character: -1 })).toEqual({
      line: 0,
      character: 0,
    });
    expect(translatorOf(text).point({ line: 1, character: -2 })).toEqual({
      line: 1,
      character: 0,
    });
  });

  it("between the two halves of a character moves in front of the character", () => {
    const places = translatorOf("# \u{1F600} x\n");
    expect(places.point({ line: 0, character: 3 })).toEqual({
      line: 0,
      character: 2,
    });
    expect(places.point({ line: 0, character: 4 })).toEqual({
      line: 0,
      character: 4,
    });
  });

  it("is nothing when it is not a position", () => {
    expect(translatorOf(text).point("x")).toBeUndefined();
    expect(translatorOf(text).span({ start: { line: 0, character: 0 } })).toBe(
      undefined,
    );
  });
});

describe("a text with a carriage return that ends no line for httpd", () => {
  // The editor sees four lines, the parser three.
  const text = "Listen 80\rListen 81\nFooBar x\n";
  const places = translatorOf(text);

  it("is seen as such", () => {
    expect(places.sameLines).toBe(false);
    expect(translatorOf("Listen 80\r\nListen 81\n").sameLines).toBe(true);
  });

  it("turns the editor's position into the parser's", () => {
    expect(places.point({ line: 1, character: 7 })).toEqual({
      line: 0,
      character: 17,
    });
    expect(places.point({ line: 2, character: 3 })).toEqual({
      line: 1,
      character: 3,
    });
  });

  it("turns the ranges of an answer into the editor's, at any depth, and leaves the answer itself alone", () => {
    const range = {
      start: { line: 1, character: 0 },
      end: { line: 1, character: 6 },
    };
    const answer = [{ range, data: { fixes: [{ edits: [{ range }] }] } }];
    const inEditor = {
      start: { line: 2, character: 0 },
      end: { line: 2, character: 6 },
    };
    expect(places.toEditor(answer)).toEqual([
      { range: inEditor, data: { fixes: [{ edits: [{ range: inEditor }] }] } },
    ]);
    expect(answer[0]!.range.start.line).toBe(1);
    expect(places.toParser(places.toEditor(answer))).toEqual(answer);
  });

  it("gives the editor's line of a parser line", () => {
    expect(places.editorLine(0)).toBe(0);
    expect(places.editorLine(1)).toBe(2);
    expect(places.editorLine(2)).toBe(3);
  });

  it("puts a place at the lone carriage return on the editor's line that ends there", () => {
    expect(
      places.toEditor({
        start: { line: 0, character: 9 },
        end: { line: 0, character: 10 },
      }),
    ).toEqual({
      start: { line: 0, character: 9 },
      end: { line: 1, character: 0 },
    });
  });
});

describe("mapRanges", () => {
  it("follows a chain that is thousands of ranges deep", () => {
    interface Link {
      range: { start: object; end: object };
      parent?: Link;
    }
    const range = {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 1 },
    };
    let chain: Link = { range };
    for (let depth = 0; depth < 20_000; depth++) {
      chain = { range, parent: chain };
    }
    const moved = mapRanges(chain, ({ line, character }) => ({
      line: line + 1,
      character,
    }));
    let deepest = moved;
    while (deepest.parent) deepest = deepest.parent;
    expect(deepest.range.start).toEqual({ line: 1, character: 0 });
  });
});
