import { describe, expect, it } from "vitest";
import { both, either, fromBoolean, negate, type Tri } from "./tri.ts";

const ALL: Tri[] = ["yes", "no", "unknown"];

describe("three-valued answers", () => {
  it("turns a boolean into yes or no", () => {
    expect(fromBoolean(true)).toBe("yes");
    expect(fromBoolean(false)).toBe("no");
  });

  it("both: one no decides, then one unknown", () => {
    const table = ALL.map((a) => ALL.map((b) => both(a, b)));
    expect(table).toEqual([
      ["yes", "no", "unknown"],
      ["no", "no", "no"],
      ["unknown", "no", "unknown"],
    ]);
  });

  it("either: one yes decides, then one unknown", () => {
    const table = ALL.map((a) => ALL.map((b) => either(a, b)));
    expect(table).toEqual([
      ["yes", "yes", "yes"],
      ["yes", "no", "unknown"],
      ["yes", "unknown", "unknown"],
    ]);
  });

  it("negate leaves unknown alone", () => {
    expect(ALL.map(negate)).toEqual(["no", "yes", "unknown"]);
  });
});
