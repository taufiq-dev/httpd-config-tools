import { describe, expect, it } from "vitest";
import { createServerVersion, parseVersion } from "./version.ts";

describe("parseVersion", () => {
  it("reads one to three numbers", () => {
    expect(parseVersion("2.4.41")).toEqual({ major: 2, minor: 4, patch: 41 });
    expect(parseVersion(" 2.4 ")).toEqual({ major: 2, minor: 4, patch: null });
    expect(parseVersion("3")).toEqual({ major: 3, minor: 0, patch: null });
  });

  it.each(["", "2.4.x", "v2.4", "2.4.41.1", "latest", "2..4"])(
    "gives null for %j",
    (text) => {
      expect(parseVersion(text)).toBeNull();
    },
  );
});

describe("createServerVersion", () => {
  it("prefers the option, and falls back to the release line of the catalog", () => {
    expect(createServerVersion("2.4.41", "2.4.67")).toMatchObject({
      text: "2.4.41",
      major: 2,
      minor: 4,
      patch: 41,
      source: "option",
    });
    // The catalog describes the newest release; the server may be older.
    expect(createServerVersion(undefined, "2.4.67")).toMatchObject({
      text: "2.4",
      patch: null,
      source: "catalog",
    });
    expect(createServerVersion("nonsense", "2.4.67").source).toBe("catalog");
    expect(createServerVersion("2.4", "2.4.67")).toMatchObject({
      text: "2.4",
      patch: null,
      source: "option",
    });
  });

  it("answers atLeast and before with three values", () => {
    const exact = createServerVersion("2.4.41", "2.4.67");
    expect(exact.atLeast("2.4.41")).toBe("yes");
    expect(exact.atLeast("2.4.9")).toBe("yes");
    expect(exact.atLeast("2.4.47")).toBe("no");
    expect(exact.atLeast("2.2")).toBe("yes");
    expect(exact.atLeast("2.5")).toBe("no");
    expect(exact.before("2.4.47")).toBe("yes");
    expect(exact.before("2.4.41")).toBe("no");
    expect(exact.atLeast("soon")).toBe("unknown");

    const line = createServerVersion(undefined, "2.4.67");
    expect(line.atLeast("2.4")).toBe("yes");
    expect(line.atLeast("2.4.0")).toBe("yes");
    expect(line.atLeast("2.4.47")).toBe("unknown");
    expect(line.before("2.4.47")).toBe("unknown");
    expect(line.atLeast("2.5.0")).toBe("no");
    expect(line.before("2.5")).toBe("yes");
    expect(line.atLeast("2.2.34")).toBe("yes");
  });

  // Each row was checked with `httpd -t` on 2.4.67.
  it.each([
    [[">=", "2.4"], "yes"],
    [[">=", "2.4.99"], "no"],
    [["2.4"], "no"],
    [["=", "2.4.1"], "no"],
    [["==", "2.4"], "no"],
    [["=", "2.4.67"], "yes"],
    [["!>=", "2.4.99"], "yes"],
    [["!=", "2.4.1"], "yes"],
    [["~", "^2\\.4\\.6"], "yes"],
    [["~", "4\\.67$"], "yes"],
    [["=", "/^2\\.4\\.6/"], "yes"],
    [["!~", "^2\\.2"], "yes"],
    [["<", "3"], "yes"],
    [[">", "2"], "yes"],
    [[">", "2.4"], "yes"],
    [["<=", "2.4.67"], "yes"],
    [["<", "2.4.67"], "no"],
  ] as const)("<IfVersion %j> on 2.4.67 is %s", (words, result) => {
    const test = createServerVersion("2.4.67", "2.4.67").test(words);
    expect(test.valid).toBe(true);
    expect(test.result).toBe(result);
  });

  // The server stops with an error at each of these.
  it.each([
    [[">=", "2.4.x"]],
    [[">=2.4"]],
    [[">=", "2.4.67.1"]],
    [["=>", "2.4"]],
    [["!", ">=", "2.4.99"]],
    [[]],
  ] as const)("refuses <IfVersion %j>", (words) => {
    expect(createServerVersion("2.4.67", "2.4.67").test(words)).toMatchObject({
      valid: false,
      result: "unknown",
    });
  });

  it("describes the test it read", () => {
    const version = createServerVersion("2.4.67", "2.4.67");
    expect(version.test(["!>=", "2.4.99"])).toEqual({
      operator: ">=",
      negated: true,
      regex: false,
      operand: "2.4.99",
      valid: true,
      result: "yes",
    });
    expect(version.test(["=", "/^2\\.2/"])).toMatchObject({
      operator: "=",
      regex: true,
      operand: "^2\\.2",
      result: "no",
    });
    expect(version.test(["2.4.67"])).toMatchObject({ operator: "=" });
  });

  it("is unknown for a comparison that turns on a patch level it does not have", () => {
    const line = createServerVersion(undefined, "2.4.67");
    expect(line.test([">=", "2.4.50"]).result).toBe("unknown");
    expect(line.test(["=", "2.4.0"]).result).toBe("unknown");
    expect(line.test(["~", "^2\\.4"]).result).toBe("unknown");
    expect(line.test(["<", "2.4"]).result).toBe("no");
    expect(line.test([">", "2.2.99"]).result).toBe("yes");
    expect(line.test(["=", "2.2.3"]).result).toBe("no");
  });

  it("is unknown for a regular expression it cannot run", () => {
    const version = createServerVersion("2.4.67", "2.4.67");
    expect(version.test(["~", "(2"]).result).toBe("unknown");
    expect(version.test(["~", "[[:digit:]]"]).result).toBe("unknown");
  });
});
