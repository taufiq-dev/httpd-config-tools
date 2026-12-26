import { SymbolKind, type DocumentSymbol } from "vscode-languageserver";
import { describe, expect, it } from "vitest";
import { analyzeText, contains } from "./analysis.ts";
import { documentSymbols } from "./symbols.ts";
import { textIn } from "./test-support.ts";

const symbols = (text: string): DocumentSymbol[] =>
  documentSymbols(analyzeText(text));

/** The tree as indented names, one per line. */
const outline = (list: DocumentSymbol[], depth = 0): string[] =>
  list.flatMap((symbol) => [
    `${"  ".repeat(depth)}${symbol.name}${symbol.detail ? ` (${symbol.detail})` : ""}`,
    ...outline(symbol.children ?? [], depth + 1),
  ]);

const CONFIG = [
  "Listen 80",
  "<VirtualHost *:80>",
  "  ServerName www.example.com",
  "  <Directory   /srv/www>",
  "    <Limit GET   POST>",
  "    </Limit>",
  "  </Directory>",
  "</VirtualHost>",
  "<IfModule mod_ssl.c>",
  "  <VirtualHost *:443>",
  "  </VirtualHost>",
  "</IfModule>",
  "",
].join("\n");

describe("documentSymbols", () => {
  it("gives the sections as a tree, with the server name of a virtual host", () => {
    expect(outline(symbols(CONFIG))).toEqual([
      "VirtualHost *:80 (www.example.com)",
      "  Directory /srv/www",
      "    Limit GET POST",
      "IfModule mod_ssl.c",
      "  VirtualHost *:443",
    ]);
  });

  it("leaves directives out", () => {
    expect(symbols("Listen 80\nServerName www.example.com\n")).toEqual([]);
  });

  it("covers the whole section, and selects its name", () => {
    const analysis = analyzeText(CONFIG);
    const host = documentSymbols(analysis)[0]!;
    expect(host.range.start).toEqual({ line: 1, character: 0 });
    expect(host.range.end).toEqual({ line: 7, character: 14 });
    expect(textIn(analysis, host.selectionRange)).toBe("VirtualHost");
    expect(host.kind).toBe(SymbolKind.Class);
    expect(host.children![0]!.kind).toBe(SymbolKind.Namespace);
  });

  it("keeps every selection inside its range, also in a broken file", () => {
    const broken =
      "<VirtualHost *:80>\n  <Directory /srv/www>\n<>\n</>\n<Macro VHost $port>\n";
    const check = (list: DocumentSymbol[]): void => {
      for (const symbol of list) {
        expect(symbol.name).not.toBe("");
        expect(contains(symbol.range, symbol.selectionRange.start)).toBe(true);
        expect(contains(symbol.range, symbol.selectionRange.end)).toBe(true);
        check(symbol.children ?? []);
      }
    };
    const found = symbols(broken);
    expect(found.length).toBeGreaterThan(0);
    check(found);
  });

  it("shows a macro as a function and joins a tag written over two lines", () => {
    const found = symbols("<Macro VHost \\\n   $port>\n</Macro>\n");
    expect(found[0]!.name).toBe("Macro VHost $port");
    expect(found[0]!.kind).toBe(SymbolKind.Function);
  });
});
