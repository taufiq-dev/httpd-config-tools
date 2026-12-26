import { describe, expect, it } from "vitest";
import type { Directive } from "../../ast.ts";
import { parse } from "../../parser.ts";
import { parseRequire } from "./require.ts";

const line = (text: string) => {
  const parsed = parseRequire(parse(text + "\n").nodes[0] as Directive);
  if (!parsed) throw new Error("not a Require line");
  return parsed;
};

describe("parseRequire", () => {
  it("returns null for other directives", () => {
    expect(
      parseRequire(parse("Allow from all\n").nodes[0] as Directive),
    ).toBeNull();
  });

  it("reads provider and words", () => {
    const parsed = line("Require env allow_admin other");
    expect(parsed.negated).toBe(false);
    expect(parsed.provider).toBe("env");
    expect(parsed.args.map((a) => a.value)).toEqual(["allow_admin", "other"]);
    expect(parsed.expression).toBeNull();
  });

  it("reads the not form", () => {
    const parsed = line("Require NOT Env BLOCKED");
    expect(parsed.negated).toBe(true);
    expect(parsed.provider).toBe("env");
    expect(parsed.args.map((a) => a.value)).toEqual(["BLOCKED"]);
  });

  it("lowers the provider", () => {
    expect(line("Require ALL granted").provider).toBe("all");
    expect(line("Require valid-user").args).toEqual([]);
  });

  it("gives the expression of a quoted Require expr", () => {
    expect(line("Require expr \"%{HTTPS} == 'on'\"").expression).toBe(
      "%{HTTPS} == 'on'",
    );
  });

  it("gives the expression of an unquoted Require expr, with its spaces", () => {
    expect(line("Require expr reqenv('A') == 'x'").expression).toBe(
      "reqenv('A') == 'x'",
    );
    expect(line("Require not expr reqenv('A') == 'x'").expression).toBe(
      "reqenv('A') == 'x'",
    );
  });

  it("has a null provider when there is none", () => {
    expect(line("Require").provider).toBeNull();
  });
});
