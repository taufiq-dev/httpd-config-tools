import { describe, expect, it } from "vitest";
import { analyzeText } from "./analysis.ts";
import { foldingRanges } from "./folding.ts";

const folds = (text: string) =>
  foldingRanges(analyzeText(text)).map(
    ({ startLine, endLine, kind }) =>
      `${startLine}-${endLine}${kind ? ` ${kind}` : ""}`,
  );

describe("foldingRanges", () => {
  it("folds a section up to the line before its closing tag", () => {
    const text = [
      "<VirtualHost *:80>", // 0
      "  ServerName www.example.com", // 1
      "  <Directory /srv/www>", // 2
      "    Require all granted", // 3
      "  </Directory>", // 4
      "</VirtualHost>", // 5
      "",
    ].join("\n");
    expect(folds(text)).toEqual(["0-4", "2-3"]);
  });

  it("does not fold an empty section or one that is never closed", () => {
    expect(folds("<Directory /srv/www>\n</Directory>\n")).toEqual([]);
    expect(
      folds("<Directory /srv/www>\n  Require all granted\n  Options None\n"),
    ).toEqual([]);
  });

  it("folds a statement that a backslash continues", () => {
    expect(
      folds(
        'Listen 80\nLogFormat "%h %l %u" \\\n  "%r" \\\n  combined\nListen 81\n',
      ),
    ).toEqual(["1-3"]);
  });

  it("folds a block of comment lines as a comment", () => {
    expect(folds("# One.\n# Two.\n# Three.\nListen 80\n# Alone.\n")).toEqual([
      "0-2 comment",
    ]);
  });

  it("splits comment blocks at a blank line", () => {
    expect(folds("# One.\n# Two.\n\n# Three.\n# Four.\n")).toEqual([
      "0-1 comment",
      "3-4 comment",
    ]);
  });

  it("gives the folds in the order of the file", () => {
    const text =
      "# a\n# b\n<IfModule mod_ssl.c>\n  Listen 443 \\\n    https\n</IfModule>\n";
    expect(folds(text)).toEqual(["0-1 comment", "2-4", "3-4"]);
  });

  it("has nothing to fold in an empty file", () => {
    expect(folds("")).toEqual([]);
  });
});
