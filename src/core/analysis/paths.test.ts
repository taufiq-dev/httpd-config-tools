import { describe, expect, it } from "vitest";
import { hasWildcard, normalizeDirectoryPath, pathRelation } from "./paths.ts";
import { cpuMs } from "../testing/cpu-time.ts";

describe("normalizeDirectoryPath", () => {
  it("drops trailing slashes and keeps the root", () => {
    expect(normalizeDirectoryPath("/srv/www/")).toBe("/srv/www");
    expect(normalizeDirectoryPath("/srv/www///")).toBe("/srv/www");
    expect(normalizeDirectoryPath("/")).toBe("/");
    expect(normalizeDirectoryPath("/srv/www")).toBe("/srv/www");
    expect(normalizeDirectoryPath("///")).toBe("/");
    expect(normalizeDirectoryPath("")).toBe("");
  });

  it("does not search a long run of slashes once per slash", () => {
    const path = `${"/".repeat(240_000)}a`;
    const started = cpuMs();
    expect(normalizeDirectoryPath(path)).toBe(path);
    expect(cpuMs() - started).toBeLessThan(500);
  });
});

describe("hasWildcard", () => {
  it("knows the shell wildcards", () => {
    expect(hasWildcard("/home/*/public_html")).toBe(true);
    expect(hasWildcard("/srv/www/site?")).toBe(true);
    expect(hasWildcard("/srv/www/[ab]")).toBe(true);
    expect(hasWildcard("/srv/www/a.b")).toBe(false);
  });
});

describe("pathRelation", () => {
  it.each([
    ["/srv/www", "/srv/www", "same"],
    ["/srv/www/", "/srv/www", "same"],
    ["/srv/www", "/srv/www/app", "ancestor"],
    ["/srv/www/app", "/srv/www", "descendant"],
    ["/", "/srv/www", "ancestor"],
    ["/srv/www", "/", "descendant"],
    // A prefix that does not end on a slash is another directory.
    ["/srv/www", "/srv/wwwroot", "unrelated"],
    ["/srv/www/a", "/srv/www/b", "unrelated"],
    ["/srv/a", "/var/a", "unrelated"],
  ] as const)("%s vs %s is %s", (a, b, expected) => {
    expect(pathRelation(a, b)).toBe(expected);
  });

  it("compares wildcard paths by their fixed part", () => {
    expect(pathRelation("/home/*", "/home/a/b")).toBe("unknown");
    expect(pathRelation("/home/*/public_html", "/home/*/public_html")).toBe(
      "same",
    );
    expect(pathRelation("/home", "/home/*/public")).toBe("ancestor");
    expect(pathRelation("/home/*/public", "/home")).toBe("descendant");
    expect(pathRelation("/home/*", "/srv/www")).toBe("unrelated");
    expect(pathRelation("/srv/www", "/home/*")).toBe("unrelated");
    expect(pathRelation("/srv/www/a*", "/srv/www/b*")).toBe("unknown");
  });
});
