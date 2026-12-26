import { describe, expect, it } from "vitest";
import { format, type FormatOptions } from "../core/format.ts";
import { formatDocument, formatRange, indentText } from "./formatting.ts";
import { applyEdits } from "./test-support.ts";

const SPACES_2 = { tabSize: 2, insertSpaces: true };
const TABS = { tabSize: 8, insertSpaces: false };

const MESSY =
  "<VirtualHost *:80>\nServerName www.example.com\n  <Directory /srv/www>\nRequire all granted\n</Directory>\n</VirtualHost>\n";

/** An edit that indents a line by two spaces. */
const edit = (line: number, offset: number) => ({
  range: {
    start: { line, character: 0, offset },
    end: { line, character: 0, offset },
  },
  newText: "  ",
});

const lines = (from: number, to: number) => ({
  start: { line: from, character: 0 },
  end: { line: to, character: 0 },
});

describe("indentText", () => {
  it("follows the editor: a tab, or as many spaces as the tab size", () => {
    expect(indentText(TABS)).toBe("\t");
    expect(indentText(SPACES_2)).toBe("  ");
    expect(indentText({ tabSize: 4, insertSpaces: true })).toBe("    ");
  });

  it("falls back to four spaces for a tab size that makes no sense", () => {
    expect(indentText({ tabSize: 0, insertSpaces: true })).toBe("    ");
    expect(indentText({ tabSize: 2.5, insertSpaces: true })).toBe("    ");
    expect(indentText({ tabSize: 400, insertSpaces: true })).toHaveLength(16);
  });
});

describe("formatDocument", () => {
  it("gives small edits that lead to the formatter's text", () => {
    const { edits, refused } = formatDocument(MESSY, SPACES_2);
    expect(refused).toBeUndefined();
    expect(applyEdits(MESSY, edits)).toBe(format(MESSY, { indent: "  " }).text);
    expect(applyEdits(MESSY, edits)).toBe(
      "<VirtualHost *:80>\n  ServerName www.example.com\n  <Directory /srv/www>\n    Require all granted\n  </Directory>\n</VirtualHost>\n",
    );
    // One edit for each line that changes, not one for the whole file.
    expect(edits).toHaveLength(3);
    expect(
      edits.every((one) => one.range.start.line === one.range.end.line),
    ).toBe(true);
    expect(edits[0]!.range.start).not.toHaveProperty("offset");
  });

  it("indents with tabs when the editor does", () => {
    expect(applyEdits(MESSY, formatDocument(MESSY, TABS).edits)).toContain(
      "\n\t\tRequire all granted\n",
    );
  });

  it("has no edits for a file that is formatted already", () => {
    const tidy = format(MESSY, { indent: "  " }).text;
    expect(formatDocument(tidy, SPACES_2)).toEqual({ edits: [] });
  });

  it("changes nothing and gives the reason when the formatter refuses", () => {
    const open = "<VirtualHost *:80>\nServerName www.example.com\n";
    const { edits, refused } = formatDocument(open, SPACES_2);
    expect(edits).toEqual([]);
    expect(refused).toContain("<VirtualHost> was not closed");
  });

  it("passes the templates setting on", () => {
    const seen: FormatOptions[] = [];
    formatDocument("Listen 80\n", TABS, true, (text, options) => {
      seen.push(options ?? {});
      return { text, changed: false, edits: [] };
    });
    expect(seen).toEqual([{ indent: "\t", templates: true }]);
  });
});

describe("formatRange", () => {
  it("formats only the selected lines", () => {
    const { edits, refused } = formatRange(MESSY, lines(1, 2), SPACES_2);
    expect(refused).toBeUndefined();
    expect(applyEdits(MESSY, edits)).toBe(
      "<VirtualHost *:80>\n  ServerName www.example.com\n  <Directory /srv/www>\nRequire all granted\n</Directory>\n</VirtualHost>\n",
    );
  });

  it("counts a selection that ends inside a line as holding that line", () => {
    const range = {
      start: { line: 3, character: 4 },
      end: { line: 4, character: 2 },
    };
    expect(applyEdits(MESSY, formatRange(MESSY, range, SPACES_2).edits)).toBe(
      "<VirtualHost *:80>\nServerName www.example.com\n  <Directory /srv/www>\n    Require all granted\n  </Directory>\n</VirtualHost>\n",
    );
  });

  it("gives the same as the whole document when everything is selected", () => {
    const whole = formatDocument(MESSY, SPACES_2).edits;
    expect(formatRange(MESSY, lines(0, 6), SPACES_2).edits).toEqual(whole);
  });

  it("has no edits when the selected lines are fine", () => {
    expect(formatRange(MESSY, lines(0, 1), SPACES_2)).toEqual({ edits: [] });
    expect(formatRange(MESSY, lines(2, 3), SPACES_2)).toEqual({ edits: [] });
  });

  it("keeps an edit that takes out a blank line at the end of the selection", () => {
    const text = "Listen 80\n\n\n\nListen 81\n";
    const { edits } = formatRange(text, lines(1, 4), SPACES_2);
    expect(applyEdits(text, edits)).toBe(format(text).text);
    expect(edits.length).toBeGreaterThan(0);
  });

  it("changes nothing when the whole file cannot be formatted", () => {
    const open = "<VirtualHost *:80>\nServerName www.example.com\n";
    const { edits, refused } = formatRange(open, lines(1, 2), SPACES_2);
    expect(edits).toEqual([]);
    expect(refused).toContain("was not closed");
  });

  it("changes nothing when the part does not lead to the same end result", () => {
    // A formatter whose second pass gives another text than the first:
    // the part cannot be proven, so it must not be applied.
    let calls = 0;
    const odd = (text: string) => {
      calls++;
      return calls === 1
        ? { text: "  a\n  b\n", changed: true, edits: [edit(0, 0), edit(1, 2)] }
        : { text: `${text}!`, changed: true, edits: [] };
    };
    const { edits, refused } = formatRange(
      "a\nb\n",
      lines(0, 1),
      SPACES_2,
      "auto",
      odd,
    );
    expect(calls).toBe(2);
    expect(edits).toEqual([]);
    expect(refused).toContain("Format the whole document");
  });
});
