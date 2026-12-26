/**
 * Tokenizes text with the TextMate grammar of this project the way VS Code
 * does, without VS Code: the same two libraries and the same state carried
 * from one line to the next. Used by the grammar tests.
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { IOnigLib } from "vscode-textmate";

export const SCOPE_NAME = "source.httpd-config";

export const GRAMMAR_PATH = path.resolve(
  import.meta.dirname,
  "../../syntaxes/httpd-config.tmLanguage.json",
);

export interface Token {
  text: string;
  /** From the outermost scope (the grammar's own) to the innermost. */
  scopes: string[];
}

// Both libraries are CommonJS bundles. Loading them with `require` gives the
// same objects under Node and under Vitest, which a namespace import does not.
const require = createRequire(import.meta.url);
const oniguruma =
  require("vscode-oniguruma") as typeof import("vscode-oniguruma");
const vsctm = require("vscode-textmate") as typeof import("vscode-textmate");

let engine: Promise<IOnigLib> | undefined;

/** The regular expression engine VS Code uses for grammars, loaded once. */
function loadEngine(): Promise<IOnigLib> {
  engine ??= (async () => {
    const wasm = await readFile(
      require.resolve("vscode-oniguruma/release/onig.wasm"),
    );
    await oniguruma.loadWASM(wasm);
    return {
      createOnigScanner: (patterns: string[]) =>
        new oniguruma.OnigScanner(patterns),
      createOnigString: (text: string) => new oniguruma.OnigString(text),
    };
  })();
  return engine;
}

const registry = new vsctm.Registry({
  onigLib: loadEngine(),
  async loadGrammar(scopeName) {
    if (scopeName !== SCOPE_NAME) return null;
    // The file name tells the library to read JSON. Without it, it expects a plist.
    return vsctm.parseRawGrammar(
      await readFile(GRAMMAR_PATH, "utf8"),
      GRAMMAR_PATH,
    );
  },
});

/** One array of tokens for each line of `text`. */
export async function tokenize(text: string): Promise<Token[][]> {
  const grammar = await registry.loadGrammar(SCOPE_NAME);
  if (!grammar) throw new Error(`no grammar for ${SCOPE_NAME}`);
  let state = vsctm.INITIAL;
  return text.split(/\r?\n/).map((line) => {
    const result = grammar.tokenizeLine(line, state);
    state = result.ruleStack;
    return result.tokens
      .map((token) => ({
        text: line.slice(token.startIndex, token.endIndex),
        scopes: token.scopes,
      }))
      .filter((token) => token.text !== "");
  });
}

/** The tokens of a text that is a single line. */
export async function tokenizeLine(text: string): Promise<Token[]> {
  const lines = await tokenize(text);
  if (lines.length !== 1) throw new Error("expected a single line");
  return lines[0]!;
}

const show = (line: Token[]): string =>
  line.map((token) => JSON.stringify(token.text)).join(" ");

/** The scopes of the first token whose text is exactly `text`. */
export function scopesOf(line: Token[], text: string): string[] {
  const token = line.find((candidate) => candidate.text === text);
  if (!token)
    throw new Error(`no token ${JSON.stringify(text)} in: ${show(line)}`);
  return token.scopes;
}

/** The innermost scope of the first token whose text is exactly `text`. */
export function innermost(line: Token[], text: string): string {
  return scopesOf(line, text).at(-1)!;
}

/** True when `scope`, or a scope under it such as `scope.x`, is in the list. */
export function hasScope(scopes: string[], scope: string): boolean {
  return scopes.some(
    (candidate) => candidate === scope || candidate.startsWith(`${scope}.`),
  );
}

/** The text of every token under `scope`, joined: what a theme would colour with it. */
export function textIn(line: Token[], scope: string): string {
  return line
    .filter((token) => hasScope(token.scopes, scope))
    .map((token) => token.text)
    .join("");
}

/**
 * Compiles one pattern with the engine the editor uses. A pattern that is
 * fine as a JavaScript regular expression can still fail here, and the other
 * way round, so this is the only check that counts.
 */
export async function compilePattern(pattern: string): Promise<void> {
  await loadEngine();
  new oniguruma.OnigScanner([pattern]).dispose();
}
