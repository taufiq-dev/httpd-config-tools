import { describe, expect, it } from "vitest";
import { envReadsInExpr, hasCapturingGroup, scanExpr } from "./expr.ts";
import { cpuMs } from "../../testing/cpu-time.ts";

describe("scanExpr", () => {
  it("lists variables and function calls with their places", () => {
    const text = "reqenv('A') == 'x' && %{HTTP_HOST} =~ /^(www)\\./";
    const scan = scanExpr(text);
    expect(scan.references.map((r) => [r.type, r.name, r.arg, r.form])).toEqual(
      [
        ["function", "reqenv", "A", "call"],
        ["variable", "HTTP_HOST", null, "percent"],
      ],
    );
    const first = scan.references[0]!;
    expect(text.slice(first.start, first.end)).toBe("reqenv('A')");
    const second = scan.references[1]!;
    expect(text.slice(second.start, second.end)).toBe("%{HTTP_HOST}");
  });

  it("reads %{name:arg} as a function call", () => {
    const scan = scanExpr("%{reqenv:REQUEST_ID} != ''");
    expect(scan.references).toHaveLength(1);
    expect(scan.references[0]).toMatchObject({
      type: "function",
      name: "reqenv",
      arg: "REQUEST_ID",
      form: "percent",
    });
  });

  it("lowers function names, which httpd matches without case", () => {
    const scan = scanExpr("ReqEnv('A') == '1' || %{ENV:B} == '2'");
    expect(scan.references.map((r) => r.name)).toEqual(["reqenv", "env"]);
  });

  it("accepts either quote style for the argument", () => {
    const scan = scanExpr("reqenv(\"A\") == '1' && reqenv('B') == '2'");
    expect(scan.references.map((r) => r.arg)).toEqual(["A", "B"]);
  });

  it("gives a null argument when the argument is computed", () => {
    const scan = scanExpr("md5(reqenv('A')) == 'x'");
    const md5 = scan.references.find((r) => r.name === "md5");
    expect(md5?.arg).toBeNull();
    // The inner call is still found.
    expect(scan.references.find((r) => r.name === "reqenv")?.arg).toBe("A");
  });

  it("finds a nested %{...} inside a function reference", () => {
    // httpd -t accepts: Header set X "expr=%{base64:%{reqenv:UNIQUE_ID}}"
    const scan = scanExpr("%{base64:%{reqenv:UNIQUE_ID}}", "string");
    const names = scan.references.map((r) => [r.name, r.arg]);
    expect(names).toContainEqual(["base64", null]);
    expect(names).toContainEqual(["reqenv", "UNIQUE_ID"]);
  });

  it("finds %{...} inside a string literal of a condition", () => {
    const scan = scanExpr("'%{HTTP_HOST}' == 'a' && \"x%{reqenv:V}\" != ''");
    expect(scan.references.map((r) => r.name)).toEqual(["HTTP_HOST", "reqenv"]);
  });

  it("does not take words inside a string literal for calls", () => {
    const scan = scanExpr("%{REQUEST_URI} == 'reqenv(\\'A\\')'");
    expect(scan.references.map((r) => r.name)).toEqual(["REQUEST_URI"]);
  });

  describe("string mode (a Header value that starts with expr=)", () => {
    it("treats call syntax as literal text", () => {
      // httpd -t: Header set X "expr=md5('a') nosuch(  " is Syntax OK.
      const scan = scanExpr("md5('a') nosuch(  ", "string");
      expect(scan.references).toEqual([]);
    });

    it("still reads %{...}", () => {
      const scan = scanExpr("addr=%{REMOTE_ADDR} id=%{reqenv:ID}", "string");
      expect(scan.references.map((r) => [r.type, r.name, r.arg])).toEqual([
        ["variable", "REMOTE_ADDR", null],
        ["function", "reqenv", "ID"],
      ]);
    });
  });

  describe("regular expressions", () => {
    it("reads a /.../ literal", () => {
      // httpd -t: <If "%{REQUEST_URI} =~ /a\\.b/"> is Syntax OK.
      const scan = scanExpr("%{REQUEST_URI} =~ /a\\.b/");
      expect(scan.regexes[0]).toMatchObject({ pattern: "a\\.b", flags: "" });
    });

    it("ends the pattern at the first delimiter, escaped or not", () => {
      // httpd -t: <If "%{REQUEST_URI} =~ /a\/b/"> fails to compile.
      const scan = scanExpr("%{REQUEST_URI} =~ /a\\/b/");
      expect(scan.regexes).toHaveLength(1);
      expect(scan.regexes[0]?.pattern).toBe("a\\");
    });

    it("reads the m#...# form, where a slash is plain text", () => {
      // httpd -t: <If "%{REQUEST_URI} =~ m#a/b#"> is Syntax OK.
      const scan = scanExpr("%{REQUEST_URI} =~ m#^/(s..)/#");
      expect(scan.regexes).toEqual([
        expect.objectContaining({
          operator: "=~",
          pattern: "^/(s..)/",
          capturing: true,
        }),
      ]);
    });

    it("reads flags and the negated operator", () => {
      const scan = scanExpr("%{HTTP_HOST} !~ /^www\\./i");
      expect(scan.regexes[0]).toMatchObject({
        operator: "!~",
        pattern: "^www\\.",
        flags: "i",
        capturing: false,
      });
    });

    it("does not read a pattern's text as references", () => {
      const scan = scanExpr("%{REQUEST_URI} =~ m#reqenv('A')#");
      expect(scan.references.map((r) => r.name)).toEqual(["REQUEST_URI"]);
    });

    it("lists every regex of the expression in order", () => {
      const scan = scanExpr(
        "%{REQUEST_URI} =~ m#^/(tr)/# && %{REQUEST_METHOD} =~ /(GE)T/",
      );
      expect(scan.regexes.map((r) => r.pattern)).toEqual(["^/(tr)/", "(GE)T"]);
    });
  });
});

const names = (text: string): string[] =>
  scanExpr(text, "string").references.map((r) => text.slice(r.start, r.end));

describe("%{...} in very long texts", () => {
  it("matches the braces, nested, closed too often and never closed", () => {
    expect(names("%{A} %{ %{B} } %{C")).toEqual(["%{A}", "%{ %{B} }"]);
    expect(names("%{x:%{A}%{B}} } %{C}")).toEqual([
      "%{x:%{A}%{B}}",
      "%{A}",
      "%{B}",
      "%{C}",
    ]);
    // The first two are never closed.
    expect(names("%{a %{b %{C}")).toEqual(["%{C}"]);
  });

  it.each(["%{", "%{a:", "%{a", "%{a:%{b}"])(
    "reads %s once, however often it is repeated",
    (piece) => {
      const text = piece.repeat(120_000);
      const start = cpuMs();
      scanExpr(text);
      scanExpr(text, "string");
      scanExpr(`'${text}'`);
      expect(cpuMs() - start).toBeLessThan(2000);
    },
  );

  it("follows names nested thousands of levels deep", () => {
    const depth = 50_000;
    const text = "%{a:".repeat(depth) + "}".repeat(depth);
    const start = cpuMs();
    expect(scanExpr(text, "string").references).toHaveLength(depth);
    expect(cpuMs() - start).toBeLessThan(2000);
  });
});

describe("hasCapturingGroup", () => {
  it.each([
    ["^/(a|b)/", true],
    ["(?<name>x)", true],
    ["(?P<name>x)", true],
    ["^/(?:a|b)/", false],
    ["^/[(]x", false],
    ["a\\(b", false],
    ["(?=x)y", false],
    ["(?i)abc", false],
    ["plain", false],
    ["(?:a)(b)", true],
  ])("%s -> %s", (pattern, expected) => {
    expect(hasCapturingGroup(pattern)).toBe(expected);
  });
});

describe("envReadsInExpr", () => {
  it("tells reqenv, env and osenv apart", () => {
    const reads = envReadsInExpr(
      "-n reqenv('A') || %{ENV:B} == '1' || osenv('C') == '2' || %{env:D} == '3'",
    );
    expect(reads.map((r) => [r.fn, r.name])).toEqual([
      ["reqenv", "A"],
      ["env", "B"],
      ["osenv", "C"],
      ["env", "D"],
    ]);
  });

  it("does not list plain expression variables", () => {
    // %{HTTPS} and %{REMOTE_ADDR} are not the environment.
    expect(envReadsInExpr("%{HTTPS} == 'on' && %{REMOTE_ADDR} != ''")).toEqual(
      [],
    );
  });

  it("does not list a read whose name is computed", () => {
    expect(envReadsInExpr("reqenv(%{HTTP_X}) == '1'")).toEqual([]);
  });

  it("finds the four spellings the UNIQUE_ID rule looks for", () => {
    for (const text of [
      "reqenv('UNIQUE_ID') =~ /(.+)/",
      "REQENV(\"UNIQUE_ID\") != ''",
      "%{reqenv:UNIQUE_ID} != ''",
      "%{env:UNIQUE_ID} != ''",
      "env('UNIQUE_ID') != ''",
    ]) {
      expect(envReadsInExpr(text).map((r) => r.name)).toEqual(["UNIQUE_ID"]);
    }
  });

  it("gives the place of each read", () => {
    const text = "x %{reqenv:ID} y";
    const [read] = envReadsInExpr(text, "string");
    expect(text.slice(read!.start, read!.end)).toBe("%{reqenv:ID}");
  });
});
