import { describe, expect, it } from "vitest";
import { oneOf, parseOptions, wholeNumber, type OptionTable } from "./args.ts";
import { UsageError } from "./io.ts";

const table: OptionTable = {
  format: { type: "value", short: "f" },
  quiet: { type: "flag", short: "q" },
  rule: { type: "list" },
};

const parse = (...args: string[]) => parseOptions(args, table, "lint");

const usageErrorOf = (action: () => unknown): UsageError => {
  try {
    action();
  } catch (error) {
    if (error instanceof UsageError) return error;
    throw error;
  }
  throw new Error("nothing was thrown");
};

const messageOf = (action: () => unknown): string =>
  usageErrorOf(action).message;

describe("parseOptions", () => {
  it("reads flags, values, lists and paths in any order", () => {
    const parsed = parse(
      "a.conf",
      "--rule",
      "x=off",
      "-q",
      "--format=json",
      "--rule=y=error",
      "b.conf",
    );
    expect(parsed.has("quiet")).toBe(true);
    expect(parsed.value("format")).toBe("json");
    expect(parsed.list("rule")).toEqual(["x=off", "y=error"]);
    expect(parsed.paths).toEqual(["a.conf", "b.conf"]);
    expect(parsed.dash).toBe(false);
  });

  it("gives nothing for options that were not written", () => {
    const parsed = parse("a.conf");
    expect(parsed.has("quiet")).toBe(false);
    expect(parsed.value("format")).toBeUndefined();
    expect(parsed.list("rule")).toEqual([]);
  });

  it("takes the last value of an option given twice", () => {
    expect(parse("-f", "json", "-f", "github").value("format")).toBe("github");
  });

  it("reads short options, also glued together and with their value", () => {
    const parsed = parse("-qf", "json");
    expect(parsed.has("quiet")).toBe(true);
    expect(parsed.value("format")).toBe("json");
    expect(parse("-fjson").value("format")).toBe("json");
  });

  it("reads a lone dash as standard input, but not after --", () => {
    expect(parse("-").dash).toBe(true);
    expect(parse("-").paths).toEqual([]);
    const literal = parse("--", "-", "--quiet");
    expect(literal.dash).toBe(false);
    expect(literal.paths).toEqual(["-", "--quiet"]);
    expect(literal.has("quiet")).toBe(false);
  });

  it("refuses an option it does not know", () => {
    expect(messageOf(() => parse("--nope"))).toBe('Unknown option "--nope".');
    expect(messageOf(() => parse("-x"))).toBe('Unknown option "-x".');
  });

  it("refuses a value for a flag", () => {
    expect(messageOf(() => parse("--quiet=yes"))).toBe(
      '"--quiet" takes no value.',
    );
  });

  it("refuses a value option without a value", () => {
    const expected =
      '"--format" needs a value. Write it as --format=VALUE when the value starts with a dash.';
    expect(messageOf(() => parse("--format"))).toBe(expected);
    expect(messageOf(() => parse("--format", "--quiet"))).toBe(expected);
    expect(messageOf(() => parse("-f", "-q"))).toBe(expected);
  });

  it("refuses a value that is empty, as an unset variable leaves it", () => {
    const expected =
      '"--format" needs a value. Write it as --format=VALUE when the value starts with a dash.';
    expect(messageOf(() => parse("--format="))).toBe(expected);
    expect(messageOf(() => parse("--format", ""))).toBe(expected);
    expect(messageOf(() => parse("-f", ""))).toBe(expected);
  });

  it("refuses a path that is empty, before and after --", () => {
    const expected =
      "A path is empty. Look for a variable without a value in the command.";
    expect(messageOf(() => parse(""))).toBe(expected);
    expect(messageOf(() => parse("a.conf", ""))).toBe(expected);
    expect(messageOf(() => parse("--", ""))).toBe(expected);
  });

  it("takes a value that starts with a dash when it is glued on", () => {
    expect(parse("--format=-x").value("format")).toBe("-x");
  });

  it("names the command in the error, for the hint that follows", () => {
    expect(usageErrorOf(() => parse("--nope")).command).toBe("lint");
  });
});

describe("oneOf", () => {
  const words = ["on", "off", "auto"] as const;

  it("passes an allowed word and an absent one", () => {
    expect(oneOf("off", words, "--templates", "lint")).toBe("off");
    expect(oneOf(undefined, words, "--templates", "lint")).toBeUndefined();
  });

  it("names the allowed words when the word is another", () => {
    expect(messageOf(() => oneOf("yes", words, "--templates", "lint"))).toBe(
      '"--templates" must be "on", "off" or "auto", not "yes".',
    );
  });
});

describe("wholeNumber", () => {
  it("reads 0 and larger whole numbers", () => {
    expect(wholeNumber("0", "--max-warnings", "lint")).toBe(0);
    expect(wholeNumber("12", "--max-warnings", "lint")).toBe(12);
    expect(wholeNumber(undefined, "--max-warnings", "lint")).toBeUndefined();
  });

  it.each(["-1", "1.5", "two", "", "1e3"])("refuses %j", (word) => {
    expect(messageOf(() => wholeNumber(word, "--max-warnings", "lint"))).toBe(
      `"--max-warnings" must be a whole number, 0 or more, not "${word}".`,
    );
  });
});
