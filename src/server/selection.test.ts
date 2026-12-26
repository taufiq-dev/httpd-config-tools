import type { SelectionRange } from "vscode-languageserver";
import { describe, expect, it } from "vitest";
import { contains } from "./analysis.ts";
import { selectionRangeAt } from "./selection.ts";
import { analysisAt, textIn } from "./test-support.ts";

function chain(marked: string): string[] {
  const { analysis, point } = analysisAt(marked);
  const texts: string[] = [];
  let range: SelectionRange | undefined = selectionRangeAt(analysis, point);
  while (range) {
    texts.push(textIn(analysis, range.range));
    range = range.parent;
  }
  return texts;
}

const CONFIG =
  "<VirtualHost *:80>\n  <Directory /srv/www>\n    Require all granted\n  </Directory>\n</VirtualHost>\n";

describe("selectionRangeAt", () => {
  it("grows from the word to the statement, each section and the file", () => {
    const marked = CONFIG.replace("all granted", "a@@ll granted");
    expect(chain(marked)).toEqual([
      "all",
      "Require all granted",
      "<Directory /srv/www>\n    Require all granted\n  </Directory>",
      "<VirtualHost *:80>\n  <Directory /srv/www>\n    Require all granted\n  </Directory>\n</VirtualHost>",
      CONFIG,
    ]);
  });

  it("selects the name of a directive first", () => {
    expect(chain("Lis@@ten 80\nListen 81\n").slice(0, 2)).toEqual([
      "Listen",
      "Listen 80",
    ]);
  });

  it("grows from an argument of a tag to the tag and then the section", () => {
    const marked = CONFIG.replace("/srv/www", "/srv@@/www");
    expect(chain(marked).slice(0, 3)).toEqual([
      "/srv/www",
      "<Directory /srv/www>",
      "<Directory /srv/www>\n    Require all granted\n  </Directory>",
    ]);
  });

  it("starts at the closing tag when the cursor is on it", () => {
    const marked = CONFIG.replace("</Directory>", "</Direc@@tory>");
    expect(chain(marked).slice(0, 2)).toEqual([
      "</Directory>",
      "<Directory /srv/www>\n    Require all granted\n  </Directory>",
    ]);
  });

  it("gives the whole file for a blank line outside every section", () => {
    expect(chain("Listen 80\n@@\nListen 81\n")).toEqual([
      "Listen 80\n\nListen 81\n",
    ]);
  });

  it("gives no range twice", () => {
    // The name, the statement and the file are all "Listen" here.
    expect(chain("Lis@@ten")).toEqual(["Listen"]);
    expect(chain("@@")).toEqual([""]);
  });

  it("gives ranges that each hold the one before", () => {
    const { analysis, point } = analysisAt(
      CONFIG.replace("all granted", "a@@ll granted"),
    );
    const ranges: SelectionRange[] = [];
    let range: SelectionRange | undefined = selectionRangeAt(analysis, point);
    while (range) {
      ranges.push(range);
      range = range.parent;
    }
    const held = ranges
      .slice(1)
      .map(
        (outer, index) =>
          contains(outer.range, ranges[index]!.range.start) &&
          contains(outer.range, ranges[index]!.range.end),
      );
    expect(held).toEqual([true, true, true, true]);
  });
});
