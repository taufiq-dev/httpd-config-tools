import { describe, expect, it } from "vitest";
import { analyzeText, contains, toSpan } from "./analysis.ts";

const NESTED = [
  "ServerName www.example.com", // 0
  "<VirtualHost *:80>", // 1
  "  <Directory /srv/www>", // 2
  "    Require all granted", // 3
  "  </Directory>", // 4
  "  DocumentRoot /srv/www", // 5
  "</VirtualHost>", // 6
  "Listen 80", // 7
  "",
].join("\n");

describe("positions", () => {
  it("turns a position into an offset and back", () => {
    const analysis = analyzeText("Listen 80\nServerName a\n");
    expect(analysis.offsetAt({ line: 1, character: 3 })).toBe(13);
    expect(analysis.positionAt(13)).toEqual({ line: 1, character: 3 });
    expect(analysis.lineCount).toBe(3);
  });

  it("stops at the end of a line when the character is past it", () => {
    const analysis = analyzeText("Listen 80\r\nServerName a");
    expect(analysis.offsetAt({ line: 0, character: 99 })).toBe(9);
    expect(analysis.offsetAt({ line: 9, character: 0 })).toBe(23);
    expect(analysis.offsetAt({ line: -1, character: 4 })).toBe(0);
  });

  it("gives a line without its line ending, also for CRLF", () => {
    const analysis = analyzeText("Listen 80\r\nServerName a\r\n");
    expect(analysis.lineText(0)).toBe("Listen 80");
    expect(analysis.lineText(1)).toBe("ServerName a");
    expect(analysis.lineText(2)).toBe("");
    expect(analysis.lineText(7)).toBe("");
  });
});

describe("statements", () => {
  it("finds the first line of a statement that a backslash continues", () => {
    const analysis = analyzeText(
      "Listen 80\nCustomLog logs/a \\\n  common \\\n  env=x\n",
    );
    expect(analysis.firstLineOf(0)).toBe(0);
    expect(analysis.firstLineOf(2)).toBe(1);
    expect(analysis.firstLineOf(3)).toBe(1);
    expect(analysis.firstLineOf(99)).toBe(4);
  });

  it("finds what starts and what closes on a line", () => {
    const analysis = analyzeText(NESTED);
    expect(analysis.startingOn(0)).toMatchObject({ name: "ServerName" });
    expect(analysis.startingOn(2)).toMatchObject({
      type: "section",
      name: "Directory",
    });
    expect(analysis.startingOn(4)).toBeUndefined();
    expect(analysis.closingOn(4)).toMatchObject({ name: "Directory" });
    expect(analysis.closingOn(6)).toMatchObject({ name: "VirtualHost" });
    expect(analysis.closingOn(5)).toBeUndefined();
  });
});

const names = (text: string, line: number): string[] =>
  analyzeText(text)
    .enclosing(line)
    .map((section) => section.name);

describe("enclosing", () => {
  it("lists the sections around a line, outermost first", () => {
    expect(names(NESTED, 0)).toEqual([]);
    expect(names(NESTED, 3)).toEqual(["VirtualHost", "Directory"]);
    expect(names(NESTED, 5)).toEqual(["VirtualHost"]);
    expect(names(NESTED, 7)).toEqual([]);
  });

  it("does not count the line of the opening tag as inside", () => {
    expect(names(NESTED, 1)).toEqual([]);
    expect(names(NESTED, 2)).toEqual(["VirtualHost"]);
  });

  it("lets a section that is never closed run to the end of the file", () => {
    const text =
      "<VirtualHost *:80>\n  <Directory /srv/www>\n    Require all granted\n\n";
    expect(names(text, 2)).toEqual(["VirtualHost", "Directory"]);
    expect(names(text, 4)).toEqual(["VirtualHost", "Directory"]);
  });

  it("ends a section that is never closed where the section around it closes", () => {
    const text =
      "<VirtualHost *:80>\n  <Directory /srv/www>\n    Require all granted\n</VirtualHost>\nListen 80\n";
    expect(names(text, 2)).toEqual(["VirtualHost", "Directory"]);
    expect(names(text, 4)).toEqual([]);
  });
});

describe("contains and toSpan", () => {
  const range = {
    start: { line: 1, character: 4 },
    end: { line: 2, character: 3 },
  };

  it("counts both ends as inside", () => {
    expect(contains(range, { line: 1, character: 4 })).toBe(true);
    expect(contains(range, { line: 2, character: 3 })).toBe(true);
    expect(contains(range, { line: 1, character: 90 })).toBe(true);
  });

  it("refuses a point before the start or after the end", () => {
    expect(contains(range, { line: 1, character: 3 })).toBe(false);
    expect(contains(range, { line: 2, character: 4 })).toBe(false);
    expect(contains(range, { line: 0, character: 5 })).toBe(false);
    expect(contains(range, { line: 3, character: 0 })).toBe(false);
  });

  it("drops the offsets of a range of the syntax tree", () => {
    const node = analyzeText("Listen 80\n").document.nodes[0]!;
    expect(toSpan(node.range)).toEqual({
      start: { line: 0, character: 0 },
      end: { line: 0, character: 9 },
    });
  });
});
