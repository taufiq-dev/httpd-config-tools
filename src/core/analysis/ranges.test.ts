import { describe, expect, it } from "vitest";
import type { Directive } from "../ast.ts";
import { parse } from "../parser.ts";
import {
  exactRangeWithin,
  rangeWithin,
  rawArgsRange,
  valuePositions,
} from "./ranges.ts";

const firstDirective = (text: string): Directive => {
  const node = parse(text).nodes[0];
  if (node?.type !== "directive") throw new Error("not a directive");
  return node;
};

describe("rangeWithin", () => {
  it("maps a part of an unquoted argument", () => {
    const text = "Header set X-Id a%{UNIQUE_ID}e\n";
    const directive = firstDirective(text);
    const range = rangeWithin(directive.args[2]!, 1, 14);
    expect(text.slice(range.start.offset, range.end.offset)).toBe(
      "%{UNIQUE_ID}e",
    );
    expect(range.start.line).toBe(0);
    expect(range.start.character).toBe(text.indexOf("%"));
  });

  it("skips the opening quote of a quoted argument", () => {
    const text = 'Header set X-Id "id %{UNIQUE_ID}e"\n';
    const directive = firstDirective(text);
    const range = rangeWithin(directive.args[2]!, 3, 16);
    expect(text.slice(range.start.offset, range.end.offset)).toBe(
      "%{UNIQUE_ID}e",
    );
  });

  it("follows an escaped quote inside quotes", () => {
    const text = 'Header set X-Id "a \\"q\\" %{V}e"\n';
    const directive = firstDirective(text);
    const argument = directive.args[2]!;
    expect(argument.value).toBe('a "q" %{V}e');
    const range = rangeWithin(argument, 6, 11);
    expect(text.slice(range.start.offset, range.end.offset)).toBe("%{V}e");
    // The escaped quote itself covers both characters of the source.
    const quote = rangeWithin(argument, 2, 3);
    expect(text.slice(quote.start.offset, quote.end.offset)).toBe('\\"');
  });

  it("follows a doubled backslash, in and out of quotes", () => {
    const text = 'SetEnv A b\\\\c "d\\\\e f"\n';
    const directive = firstDirective(text);
    const [, plain, quoted] = directive.args;
    expect(plain!.value).toBe("b\\c");
    expect(quoted!.value).toBe("d\\e f");
    const c = rangeWithin(plain!, 2, 3);
    expect(text.slice(c.start.offset, c.end.offset)).toBe("c");
    const f = rangeWithin(quoted!, 4, 5);
    expect(text.slice(f.start.offset, f.end.offset)).toBe("f");
  });

  it("follows an argument that is continued on the next line", () => {
    const text = 'Header set X-Id "one \\\ntwo %{V}e"\n';
    const directive = firstDirective(text);
    const argument = directive.args[2]!;
    expect(argument.value).toBe("one two %{V}e");
    // Without the file text the lines cannot be followed.
    expect(rangeWithin(argument, 8, 13)).toEqual(argument.range);
    expect(exactRangeWithin(argument, 8, 13)).toBeNull();
    const range = rangeWithin(argument, 8, 13, text);
    expect(text.slice(range.start.offset, range.end.offset)).toBe("%{V}e");
    expect(range.start).toMatchObject({ line: 1, character: 4 });
    expect(exactRangeWithin(argument, 8, 13, text)).toEqual(range);
  });

  it("follows a continued line that ends in CR LF", () => {
    const text = "SetEnv NAME one\\\r\ntwo\r\n";
    const argument = firstDirective(text).args[1]!;
    expect(argument.value).toBe("onetwo");
    const range = rangeWithin(argument, 3, 6, text);
    expect(text.slice(range.start.offset, range.end.offset)).toBe("two");
    expect(range.start).toMatchObject({ line: 1, character: 0 });
  });

  it("clamps offsets to the value", () => {
    const directive = firstDirective("SetEnv NAME value\n");
    const argument = directive.args[0]!;
    const range = rangeWithin(argument, 2, 99);
    expect(range.end.offset).toBe(argument.range.end.offset);
    expect(range.start.offset).toBe(argument.range.start.offset + 2);
  });
});

describe("valuePositions", () => {
  it("gives one position per character of the value, and the end", () => {
    const text = 'SetEnv NAME "a\\"b"\n';
    const argument = firstDirective(text).args[1]!;
    const positions = valuePositions(argument)!;
    expect(positions).toHaveLength(argument.value.length + 1);
    expect(positions.map((position) => text[position.offset])).toEqual([
      "a",
      "\\",
      "b",
      '"',
    ]);
  });
});

describe("rawArgsRange", () => {
  it("places a part of the raw argument text", () => {
    const text = "RewriteRule ^a$ /b [E=A:1,L]\n";
    const directive = firstDirective(text);
    const at = directive.rawArgs.indexOf("E=A:1");
    const range = rawArgsRange(directive, at, at + 5, text)!;
    expect(text.slice(range.start.offset, range.end.offset)).toBe("E=A:1");
  });

  it("places it on the right line when the statement is continued", () => {
    const text = "RewriteRule ^a$ /b \\\n  [E=A:1,L]\n";
    const directive = firstDirective(text);
    const at = directive.rawArgs.indexOf("E=A:1");
    const range = rawArgsRange(directive, at, at + 5, text)!;
    expect(text.slice(range.start.offset, range.end.offset)).toBe("E=A:1");
    expect(range.start.line).toBe(1);
  });
});
