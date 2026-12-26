/**
 * Checks on the grammar file itself: that it is what the editor expects, that
 * every pattern compiles, and that every name in it is one a theme can match.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { compilePattern, GRAMMAR_PATH, SCOPE_NAME } from "./tokenize.ts";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const grammar = JSON.parse(await readFile(GRAMMAR_PATH, "utf8")) as JsonObject;

/** Every object in the file, at any depth. */
function* objects(value: Json): Generator<JsonObject> {
  if (Array.isArray(value)) {
    for (const item of value) yield* objects(item);
  } else if (isObject(value)) {
    yield value;
    for (const item of Object.values(value)) yield* objects(item);
  }
}

/** The string values of the given keys, wherever they are in the file. */
function valuesOf(...keys: string[]): string[] {
  const found: string[] = [];
  for (const object of objects(grammar)) {
    for (const key of keys) {
      const value = object[key];
      if (typeof value === "string") found.push(value);
    }
  }
  return found;
}

interface Manifest {
  contributes?: {
    grammars?: { language?: string; scopeName: string; path: string }[];
  };
}

const root = path.resolve(import.meta.dirname, "../..");
const manifest = JSON.parse(
  await readFile(path.join(root, "package.json"), "utf8"),
) as Manifest;
const contributed = manifest.contributes?.grammars;

const patterns = valuesOf("match", "begin", "end", "while");
const scopes = valuesOf("name", "contentName")
  // The grammar's own display name is the one `name` that is not a scope.
  .filter((name) => name !== grammar["name"])
  .flatMap((name) => name.split(" "));

describe("the grammar file", () => {
  it("has the scope name and display name the manifest refers to", () => {
    expect(grammar["scopeName"]).toBe(SCOPE_NAME);
    expect(grammar["name"]).toBe("Apache httpd Config");
  });

  // Runs once the manifest contributes a grammar. Until then there is nothing to compare.
  it.skipIf(!contributed)("is the file the manifest points at", () => {
    const entry = contributed?.find((item) => item.scopeName === SCOPE_NAME);
    expect(entry?.language).toBe("httpd-config");
    expect(path.resolve(root, entry?.path ?? "")).toBe(GRAMMAR_PATH);
  });

  it("has patterns and a repository", () => {
    expect(Array.isArray(grammar["patterns"])).toBe(true);
    expect(isObject(grammar["repository"])).toBe(true);
    expect(patterns.length).toBeGreaterThan(40);
    expect(scopes.length).toBeGreaterThan(40);
  });

  it("spells out only the few directive names it refines", () => {
    // Older grammars listed every directive and fell behind httpd. Here a
    // name appears only where a rule adds detail for that one directive.
    const spelledOut = new Set(
      patterns.flatMap((pattern) => pattern.match(/[A-Z][A-Za-z]{3,}/g) ?? []),
    );
    expect([...spelledOut].toSorted()).toEqual([
      "Define",
      "Header",
      "Limit",
      "LimitExcept",
      "LoadModule",
      "RequestHeader",
      "RewriteCond",
      "RewriteRule",
      "UnDefine",
    ]);
  });

  it("includes only rules that exist", () => {
    const repository = grammar["repository"];
    if (!isObject(repository)) throw new Error("no repository");
    const includes = valuesOf("include");
    expect(includes.length).toBeGreaterThan(20);
    const rules = Object.keys(repository);
    expect(
      includes.filter(
        (include) =>
          !include.startsWith("#") || !rules.includes(include.slice(1)),
      ),
    ).toEqual([]);
  });

  it("uses every rule of the repository", () => {
    const repository = grammar["repository"];
    if (!isObject(repository)) throw new Error("no repository");
    const used = new Set(valuesOf("include").map((name) => name.slice(1)));
    expect(Object.keys(repository).filter((name) => !used.has(name))).toEqual(
      [],
    );
  });
});

describe("the patterns", () => {
  it("rejects a pattern the engine cannot compile", async () => {
    // Guards the test below: it must be able to fail.
    await expect(compilePattern("(unclosed")).rejects.toThrow(
      "unmatched parenthesis",
    );
    await expect(compilePattern("[z-a]")).rejects.toThrow("empty range");
    await expect(compilePattern("\\g<9>")).rejects.toThrow("undefined group");
  });

  it.each(patterns.map((pattern) => [pattern]))(
    "compiles %s",
    async (pattern) => {
      await expect(compilePattern(pattern)).resolves.toBeUndefined();
    },
  );

  it("never ends a rule that spans lines with $", () => {
    // The engine sees the line with a line feed added, and $ matches both
    // before and after it, so `(?<!\\)$` would close the rule on a continued
    // line. The rules here look for the line feed itself.
    const ends = valuesOf("end");
    expect(ends.length).toBeGreaterThan(15);
    expect(ends.filter((end) => end.includes("$"))).toEqual([]);
  });
});

describe("the scope names", () => {
  const roots = [
    "comment",
    "constant",
    "entity",
    "invalid",
    "keyword",
    "markup",
    "meta",
    "punctuation",
    "storage",
    "string",
    "support",
    "variable",
  ];

  it.each([...new Set(scopes)].map((scope) => [scope]))(
    "%s follows the naming conventions",
    (scope) => {
      expect(scope).toMatch(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/);
      expect(roots).toContain(scope.split(".")[0]);
      // The language comes last. Template tags are named for the template language.
      expect(scope).toMatch(/\.(?:httpd-config|handlebars)$/);
    },
  );

  it("names the directive so that the more specific colour wins", () => {
    // The last scope in a name is the innermost, and a theme colours a token
    // by its innermost scope that has a rule. `support.function` is coloured
    // in the fuller themes; the plain ones fall back to `keyword`.
    const names = valuesOf("name").filter((name) =>
      name.includes("keyword.other.directive"),
    );
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(name).toBe(
        "keyword.other.directive.httpd-config support.function.directive.httpd-config",
      );
    }
  });
});
