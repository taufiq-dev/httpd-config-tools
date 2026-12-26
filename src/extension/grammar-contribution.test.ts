/**
 * What `package.json` tells the editor about the grammar, beyond its path:
 * where brackets are pairs, and which text counts as a string.
 *
 * The editor pairs brackets (colours, the red of a bracket without a
 * partner, jump to the other bracket) in every token that is no string and
 * no comment, unless the grammar entry says otherwise. A pattern is full of
 * brackets that are no pairs: `\)$` and `^(x)[)]$` are valid, and were drawn
 * as errors. So `balancedBracketScopes` names the only places where a
 * bracket is one half of a pair: the marks the grammar itself has matched.
 *
 * The editor also opens no suggestion list while the cursor is in a string,
 * and the grammar colours an argument without quotes in a section tag as a
 * string. `tokenTypes` keeps the colour and tells the editor that such text
 * is no string, so module names are offered while `<IfModule mod_rew` is
 * typed.
 *
 * The tests read the text as the editor does: with the same library, the
 * same options built from `package.json`, and the editor's own rule for
 * which tokens it searches for brackets.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { IGrammar, IOnigLib } from "vscode-textmate";
import { beforeAll, describe, expect, it } from "vitest";

const root = (name: string): string =>
  fileURLToPath(new URL(`../../${name}`, import.meta.url));

type TokenType = "string" | "comment" | "other" | "regex";

interface GrammarEntry {
  language: string;
  scopeName: string;
  path: string;
  balancedBracketScopes?: string[];
  unbalancedBracketScopes?: string[];
  tokenTypes?: Record<string, TokenType>;
}

const manifest = JSON.parse(readFileSync(root("package.json"), "utf8")) as {
  contributes: { grammars: GrammarEntry[] };
};
const entry = manifest.contributes.grammars[0]!;
const grammarText = readFileSync(root(entry.path), "utf8");
const { brackets } = JSON.parse(
  readFileSync(root("language-configuration.json"), "utf8"),
) as { brackets: [string, string][] };

// Both libraries are CommonJS bundles, loaded the way the grammar tests do.
const require = createRequire(import.meta.url);
const oniguruma =
  require("vscode-oniguruma") as typeof import("vscode-oniguruma");
const vsctm = require("vscode-textmate") as typeof import("vscode-textmate");

/** The numbers the library uses for the kinds of text, in the editor's order. */
const TYPE_NUMBER: Record<TokenType, number> = {
  other: 0,
  comment: 1,
  string: 2,
  regex: 3,
};

let grammar: IGrammar;

beforeAll(async () => {
  await oniguruma.loadWASM(
    readFileSync(require.resolve("vscode-oniguruma/release/onig.wasm")),
  );
  const onigLib: IOnigLib = {
    createOnigScanner: (patterns: string[]) =>
      new oniguruma.OnigScanner(patterns),
    createOnigString: (text: string) => new oniguruma.OnigString(text),
  };
  const registry = new vsctm.Registry({
    onigLib: Promise.resolve(onigLib),
    loadGrammar: (scopeName) =>
      Promise.resolve(
        scopeName === entry.scopeName
          ? vsctm.parseRawGrammar(grammarText, root(entry.path))
          : null,
      ),
  });
  // The editor builds these options from the grammar entry in the same way.
  const loaded = await registry.loadGrammarWithConfiguration(
    entry.scopeName,
    1,
    {
      tokenTypes: Object.fromEntries(
        Object.entries(entry.tokenTypes ?? {}).map(([selector, type]) => [
          selector,
          TYPE_NUMBER[type],
        ]),
      ),
      balancedBracketSelectors: entry.balancedBracketScopes ?? ["*"],
      unbalancedBracketSelectors: entry.unbalancedBracketScopes ?? [],
    },
  );
  if (!loaded) throw new Error("The grammar did not load.");
  grammar = loaded;
});

interface Piece {
  text: string;
  /** 0 other, 1 comment, 2 string, 3 regular expression. */
  type: number;
  /** True when the editor looks for brackets in this piece. */
  paired: boolean;
}

/** The pieces of each line, with what the editor is told about each. */
function read(text: string): Piece[][] {
  let state = vsctm.INITIAL;
  return text.split("\n").map((line) => {
    const result = grammar.tokenizeLine2(line, state);
    state = result.ruleStack;
    const pieces: Piece[] = [];
    // Two numbers for each piece: where it starts, and its properties.
    for (let at = 0; at < result.tokens.length; at += 2) {
      const start = result.tokens[at]!;
      const end = result.tokens[at + 2] ?? line.length;
      const metadata = result.tokens[at + 1]!;
      const type = (metadata & 0x300) >>> 8;
      pieces.push({
        text: line.slice(start, end),
        type,
        // The editor's rule: the piece is no string and no comment, and the
        // grammar entry allows brackets in it.
        paired: type === 0 && (metadata & 0x400) !== 0,
      });
    }
    return pieces;
  });
}

/** The brackets the editor pairs in a text, and those it finds no partner for. */
function pair(text: string): { seen: string; alone: string } {
  const closes = new Map(brackets.map(([open, close]) => [close, open]));
  const opens = new Set(brackets.map(([open]) => open));
  const open: string[] = [];
  let seen = "";
  let alone = "";
  for (const line of read(text)) {
    for (const piece of line) {
      if (!piece.paired) continue;
      for (const character of piece.text) {
        if (opens.has(character)) {
          seen += character;
          open.push(character);
        } else if (closes.has(character)) {
          seen += character;
          // A closing bracket without its opening one is drawn as an error.
          if (open.at(-1) === closes.get(character)) open.pop();
          else alone += character;
        }
      }
    }
  }
  return { seen, alone: alone + open.join("") };
}

describe("brackets in a valid line", () => {
  it("are no pairs inside a pattern, so none is drawn as an error", () => {
    // Each line passes `httpd -t` (2.4.67).
    for (const line of [
      "RewriteCond %{QUERY_STRING} \\)$",
      "RewriteRule ^a\\(b$ - [F]",
      "RewriteRule ^(x)[)]$ - [L]",
      "RewriteRule ^/a\\[1\\]$ /b [R=302,L]",
      'SetEnvIf Request_URI "\\)$" bad',
      "SetEnvIfNoCase User-Agent ^Mozilla/[1-4]\\.[0-9]+\\) old",
      "<DirectoryMatch ^/srv/www/(.+)/[a-z]\\)>",
      "<FilesMatch \\.(gif|jpe?g)$>",
      "Define PAIR (a",
      "# a comment with a lone bracket )",
    ]) {
      expect([line, pair(line).alone]).toEqual([line, ""]);
    }
  });

  it("are pairs where the grammar has matched both halves", () => {
    expect(pair("RewriteRule ^(x)[)]$ - [L,R=301]")).toEqual({
      seen: "[]",
      alone: "",
    });
    expect(pair("RewriteCond %{QUERY_STRING} \\)$")).toEqual({
      seen: "{}",
      alone: "",
    });
    expect(pair("DocumentRoot ${ROOT}/htdocs")).toEqual({
      seen: "{}",
      alone: "",
    });
    expect(pair("RewriteRule ^ - [E=HOST:%{HTTP_HOST},L]")).toEqual({
      seen: "[{}]",
      alone: "",
    });
    expect(pair("<If %{REQUEST_URI} =~ m#^/(a|b)#>")).toEqual({
      seen: "{}",
      alone: "",
    });
  });

  it("are pairs around a template tag", () => {
    expect(pair("ServerName {{hostname}}")).toEqual({
      seen: "{{}}",
      alone: "",
    });
    expect(pair("{{#each hosts}}\nListen {{port}}\n{{/each}}")).toEqual({
      seen: "{{}}{{}}{{}}",
      alone: "",
    });
  });

  it("are left alone in every argument of the sample configuration files", () => {
    // The files httpd ships with are valid, so no bracket in them is alone.
    const folder = root("test/corpus/httpd-2.4.72");
    const samples = readdirSync(folder, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".conf"))
      .toSorted();
    expect(samples.length).toBeGreaterThan(10);
    for (const name of samples) {
      const text = readFileSync(`${folder}/${name}`, "utf8");
      expect([name, pair(text).alone]).toEqual([name, ""]);
    }
  });
});

/** The kind of the piece of a line that holds `text`, see `Piece.type`. */
const typeOf = (line: string, text: string): number | undefined =>
  read(line)[0]!.find((piece) => piece.text.includes(text))?.type;

describe("an argument without quotes", () => {
  it("is no string for the editor in a section tag, so suggestions open while it is typed", () => {
    // The editor opens no list by itself while the cursor is in a string.
    expect(typeOf("<IfModule mod_rew", "mod_rew")).toBe(0);
    expect(typeOf("<IfModule !mod_rewrite.c>", "mod_rewrite.c")).toBe(0);
    expect(typeOf("<IfDefine SS", "SS")).toBe(0);
    expect(typeOf("<VirtualHost *:80>", "80")).toBe(0);
    // As in a directive, where the grammar gives such text no scope of its own.
    expect(typeOf("LoadModule rew", "rew")).toBe(0);
    expect(typeOf("LoadModule a_module modules/mod_a.so", "mod_a.so")).toBe(0);
  });

  it("is still a string when it has quotes, and a comment is a comment", () => {
    expect(typeOf('<Directory "/srv/www">', "/srv/www")).toBe(2);
    expect(typeOf('ServerAdmin "a b"', "a b")).toBe(2);
    expect(typeOf("# IfModule mod_rew", "mod_rew")).toBe(1);
  });

  it("covers every scope the grammar has for text without quotes", () => {
    const unquoted = [
      ...new Set(grammarText.match(/string\.unquoted\.[\w.-]+/g)),
    ].toSorted();
    expect(unquoted.length).toBeGreaterThan(0);
    expect(
      Object.entries(entry.tokenTypes ?? {})
        .filter(([, type]) => type === "other")
        .map(([selector]) => selector)
        .toSorted(),
    ).toEqual(unquoted);
  });
});

describe("the grammar entry", () => {
  it("names only scopes the grammar has", () => {
    const selectors = [
      ...(entry.balancedBracketScopes ?? []),
      ...(entry.unbalancedBracketScopes ?? []),
      ...Object.keys(entry.tokenTypes ?? {}),
    ];
    expect(selectors.length).toBeGreaterThan(0);
    const unknown = selectors.filter(
      (selector) => !grammarText.includes(`"${selector}"`),
    );
    expect(unknown).toEqual([]);
  });

  it("pairs brackets in no scope by default", () => {
    // "*" would pair them in every argument again.
    expect(entry.balancedBracketScopes).toBeDefined();
    expect(entry.balancedBracketScopes).not.toContain("*");
  });
});
