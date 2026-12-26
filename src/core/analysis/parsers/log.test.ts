import { describe, expect, it } from "vitest";
import type { Directive } from "../../ast.ts";
import { parse } from "../../parser.ts";
import { parseCustomLog, parseLogFormat } from "./log.ts";

const first = (text: string): Directive =>
  parse(text + "\n").nodes[0] as Directive;

describe("parseLogFormat", () => {
  it("lists letters and braces", () => {
    const format = '%h "%r" %>s %{VAR}e';
    const tokens = parseLogFormat(format);
    expect(tokens.map((t) => [t.spec, t.arg])).toEqual([
      ["h", null],
      ["r", null],
      ["s", null],
      ["e", "VAR"],
    ]);
    const last = tokens.at(-1)!;
    expect(format.slice(last.start, last.end)).toBe("%{VAR}e");
  });

  it("skips status conditions and request choosers", () => {
    const tokens = parseLogFormat(
      "%!200,304{User-Agent}i %<{X}e %400,501{Referer}i",
    );
    expect(tokens.map((t) => [t.spec, t.arg])).toEqual([
      ["i", "User-Agent"],
      ["e", "X"],
      ["i", "Referer"],
    ]);
  });

  it("does not list %% and reads notes apart from the environment", () => {
    const tokens = parseLogFormat("%h %{ratio}n%% %{User-Agent}i");
    expect(tokens.map((t) => [t.spec, t.arg])).toEqual([
      ["h", null],
      ["n", "ratio"],
      ["i", "User-Agent"],
    ]);
  });

  it("reads the three-character ^ forms", () => {
    const tokens = parseLogFormat("%{name}^ti %{name}^to");
    expect(tokens.map((t) => [t.spec, t.arg])).toEqual([
      ["^ti", "name"],
      ["^to", "name"],
    ]);
  });
});

describe("parseCustomLog", () => {
  it("returns null for other directives", () => {
    expect(parseCustomLog(first("ErrorLog logs/error.log"))).toBeNull();
  });

  it("reads a format string and an env clause", () => {
    const parsed = parseCustomLog(
      first('CustomLog "logs/api.log" "%h %U %{REQ}e" env=IS_API'),
    );
    expect(parsed?.target?.value).toBe("logs/api.log");
    expect(parsed?.nickname).toBeNull();
    expect(parsed?.format.map((t) => t.spec)).toEqual(["h", "U", "e"]);
    expect(parsed?.envCondition).toEqual({ name: "IS_API", negated: false });
  });

  it("takes a second argument without a percent sign as a nickname", () => {
    const parsed = parseCustomLog(
      first("CustomLog logs/access.log combined env=!dontlog"),
    );
    expect(parsed?.nickname).toBe("combined");
    expect(parsed?.format).toEqual([]);
    expect(parsed?.envCondition).toEqual({ name: "dontlog", negated: true });
  });

  it("reads an expr= clause", () => {
    const parsed = parseCustomLog(
      first("CustomLog logs/a.log common \"expr=reqenv('A') == '1'\""),
    );
    expect(parsed?.exprCondition).toBe("reqenv('A') == '1'");
    expect(parsed?.envCondition).toBeNull();
  });

  it("reads GlobalLog the same way", () => {
    expect(
      parseCustomLog(first("GlobalLog logs/all.log common"))?.nickname,
    ).toBe("common");
  });
});
