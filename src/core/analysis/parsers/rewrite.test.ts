import { describe, expect, it } from "vitest";
import type { Directive } from "../../ast.ts";
import { parse } from "../../parser.ts";
import {
  findRewriteVariables,
  parseEnvFlag,
  parseRewriteCond,
  parseRewriteFlags,
  parseRewriteRule,
  REWRITE_VARIABLES,
  rewriteEnvReads,
  splitRewriteArgs,
} from "./rewrite.ts";

const first = (text: string): Directive =>
  parse(text + "\n").nodes[0] as Directive;
const rule = (text: string) => {
  const parsed = parseRewriteRule(first(text));
  if (!parsed) throw new Error("not a RewriteRule");
  return parsed;
};
const cond = (text: string) => {
  const parsed = parseRewriteCond(first(text));
  if (!parsed) throw new Error("not a RewriteCond");
  return parsed;
};

describe("splitRewriteArgs", () => {
  it("splits on spaces and keeps a backslash before a space", () => {
    const args = splitRewriteArgs('^/a\\ b$ "/c d" [L]');
    expect(args.map((a) => a.value)).toEqual(["^/a\\ b$", "/c d", "[L]"]);
    expect(args.map((a) => a.quote)).toEqual([null, '"', null]);
  });

  it("has no escape inside quotes", () => {
    const args = splitRewriteArgs('"^/p\\"x" /q [L]');
    expect(args.map((a) => a.value)).toEqual(["^/p\\", 'x"', "/q"]);
  });

  it("returns at most three arguments", () => {
    expect(splitRewriteArgs("a b c d e").map((a) => a.value)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("gives the place of each value without its quotes", () => {
    const raw = '  ^/x$  "/y z"';
    const args = splitRewriteArgs(raw);
    expect(args.map((a) => raw.slice(a.start, a.end))).toEqual([
      "^/x$",
      "/y z",
    ]);
  });

  it("accepts single quotes", () => {
    expect(splitRewriteArgs("'a b' c").map((a) => a.value)).toEqual([
      "a b",
      "c",
    ]);
  });

  it("returns nothing for blank text", () => {
    expect(splitRewriteArgs("   ")).toEqual([]);
  });
});

const keys = (text: string) => parseRewriteFlags(text)!.map((f) => f.key);

describe("parseRewriteFlags", () => {
  it("is null unless the argument is bracketed", () => {
    expect(parseRewriteFlags("L,R")).toBeNull();
    expect(parseRewriteFlags("[L")).toBeNull();
  });

  it("splits on commas and maps long names to their short key", () => {
    // httpd -t: [l,r=301,env=A:b,Redirect] is Syntax OK.
    const flags = parseRewriteFlags("[l,r=301,env=A:b,Redirect]")!;
    expect(flags.map((f) => [f.name, f.key, f.value])).toEqual([
      ["l", "L", null],
      ["r", "R", "301"],
      ["env", "E", "A:b"],
      ["Redirect", "R", null],
    ]);
  });

  it("lists no flag for an empty item", () => {
    // httpd -t rejects [] itself ("unknown flag ''"), so there is nothing to list.
    expect(parseRewriteFlags("[]")).toEqual([]);
    expect(parseRewriteFlags("[L,,R]")!.map((f) => f.key)).toEqual(["L", "R"]);
  });

  it("keeps an unknown flag under its own upper-case name", () => {
    // httpd -t: [ZZ] fails with "unknown flag 'ZZ'".
    expect(parseRewriteFlags("[ZZ]")!.map((f) => f.key)).toEqual(["ZZ"]);
  });

  it("gives the place of each flag inside the argument", () => {
    const text = "[L,E=A:b]";
    const flags = parseRewriteFlags(text)!;
    expect(text.slice(flags[1]!.start, flags[1]!.end)).toBe("E=A:b");
  });

  it("reads the long names of the common flags", () => {
    expect(keys("[last,nocase,ornext,qsappend,passthrough,proxy]")).toEqual([
      "L",
      "NC",
      "OR",
      "QSA",
      "PT",
      "P",
    ]);
    expect(keys("[forbidden,gone,next,chain,skip=2,type=text/html]")).toEqual([
      "F",
      "G",
      "N",
      "C",
      "S",
      "T",
    ]);
  });
});

const change = (text: string) => parseEnvFlag(parseRewriteFlags(text)![0]!);

describe("parseEnvFlag", () => {
  it("reads the four forms httpd accepts", () => {
    // httpd -t: [E=A,E=!B,E=C:,E=D:x:y] is Syntax OK.
    expect(change("[E=A]")).toMatchObject({
      name: "A",
      value: null,
      unset: false,
    });
    expect(change("[E=!B]")).toMatchObject({
      name: "B",
      value: null,
      unset: true,
    });
    expect(change("[E=C:]")).toMatchObject({
      name: "C",
      value: "",
      unset: false,
    });
    expect(change("[E=D:x:y]")).toMatchObject({ name: "D", value: "x:y" });
  });

  it("reads the long spelling", () => {
    expect(change("[env=A:1]")).toMatchObject({ name: "A", value: "1" });
  });

  it("is null for other flags and for an E without a value", () => {
    expect(change("[L]")).toBeNull();
    expect(change("[E]")).toBeNull();
    expect(change("[E=]")).toBeNull();
  });
});

describe("mod_rewrite variables", () => {
  it("knows the plain names of lookup_variable", () => {
    for (const name of [
      "HTTP_HOST",
      "REMOTE_ADDR",
      "REQUEST_URI",
      "REQUEST_FILENAME",
      "HTTPS",
      "THE_REQUEST",
      "TIME_YEAR",
      "API_VERSION",
      "IS_SUBREQ",
    ]) {
      expect(REWRITE_VARIABLES.has(name)).toBe(true);
    }
    // UNIQUE_ID is not one: a bare %{UNIQUE_ID} expands to nothing.
    expect(REWRITE_VARIABLES.has("UNIQUE_ID")).toBe(false);
  });

  it("finds references with and without a prefix", () => {
    const text = "%{HTTP_HOST}/%{ENV:SITE}/%{HTTP:X-Fwd}/%{SSL:SSL_PROTOCOL}";
    const found = findRewriteVariables(text);
    expect(found.map((v) => [v.prefix, v.name, v.known])).toEqual([
      [null, "HTTP_HOST", true],
      ["ENV", "SITE", true],
      ["HTTP", "X-Fwd", true],
      ["SSL", "SSL_PROTOCOL", true],
    ]);
    expect(text.slice(found[1]!.start, found[1]!.end)).toBe("%{ENV:SITE}");
  });

  it("marks a plain name mod_rewrite does not know", () => {
    const [variable] = findRewriteVariables("%{UNIQUE_ID}");
    expect(variable).toMatchObject({
      prefix: null,
      name: "UNIQUE_ID",
      known: false,
    });
  });

  it("matches names and prefixes without case", () => {
    // Measured: %{env:X} and %{Env:X} both give the value.
    expect(
      findRewriteVariables("%{env:A}%{Env:B}").map((v) => v.prefix),
    ).toEqual(["ENV", "ENV"]);
    expect(findRewriteVariables("%{http_host}")[0]?.known).toBe(true);
  });

  it("skips an escaped percent sign and back-references", () => {
    expect(findRewriteVariables("\\%{HTTP_HOST} %1 $1 ${map:key}")).toEqual([]);
  });

  it("lists only the ENV reads with a plain name", () => {
    const reads = rewriteEnvReads(
      "%{ENV:A}-%{HTTP_HOST}-%{ENV:%{HTTP:X}}-%{env:B}",
    );
    expect(reads.map((v) => v.name)).toEqual(["A", "B"]);
  });
});

describe("parseRewriteRule", () => {
  it("returns null for other directives", () => {
    expect(parseRewriteRule(first("RewriteCond a b"))).toBeNull();
  });

  it("reads pattern, substitution, flags and env changes", () => {
    const parsed = rule("RewriteRule ^/old/(.*)$ /new/$1 [R=301,L,E=MOVED:1]");
    expect(parsed).toMatchObject({
      pattern: "^/old/(.*)$",
      negated: false,
      substitution: "/new/$1",
      flagsValid: true,
    });
    expect(parsed.hasFlag("R")).toBe(true);
    expect(parsed.hasFlag("r")).toBe(true);
    expect(parsed.hasFlag("P")).toBe(false);
    expect(parsed.flag("R")?.value).toBe("301");
    expect(parsed.env).toEqual([
      expect.objectContaining({ name: "MOVED", value: "1", unset: false }),
    ]);
  });

  it("finds a redirect written with its long name", () => {
    expect(rule("RewriteRule ^ /x [redirect=302]").hasFlag("R")).toBe(true);
  });

  it("strips the ! of a negated pattern", () => {
    expect(rule("RewriteRule !^/api/ - [F]")).toMatchObject({
      pattern: "^/api/",
      negated: true,
      substitution: "-",
    });
  });

  it("takes a space inside the flags as the end of the argument", () => {
    // httpd -t: [L, R=301 ,E=A:b] fails with "bad flag delimiters".
    const parsed = rule("RewriteRule ^/a$ /b [L, R=301 ,E=A:b]");
    expect(parsed.flagsValid).toBe(false);
    expect(parsed.flags).toEqual([]);
  });

  it("reads quoted flags that hold a space", () => {
    // httpd -t: "[L,E=A:b c]" is Syntax OK.
    const parsed = rule('RewriteRule ^/a$ /b "[L,E=A:b c]"');
    expect(parsed.flagsValid).toBe(true);
    expect(parsed.env[0]).toMatchObject({ name: "A", value: "b c" });
  });

  it("has no flags and stays valid without a third argument", () => {
    const parsed = rule("RewriteRule ^/a$ /b");
    expect(parsed.flags).toEqual([]);
    expect(parsed.flagsValid).toBe(true);
    expect(parsed.env).toEqual([]);
  });

  it("lists every E flag, set and unset", () => {
    const parsed = rule("RewriteRule ^ - [E=A,E=!B,E=C:%{ENV:UNIQUE_ID}]");
    expect(parsed.env.map((e) => [e.name, e.value, e.unset])).toEqual([
      ["A", null, false],
      ["B", null, true],
      ["C", "%{ENV:UNIQUE_ID}", false],
    ]);
  });
});

describe("parseRewriteCond", () => {
  it("returns null for other directives", () => {
    expect(parseRewriteCond(first("RewriteRule a b"))).toBeNull();
  });

  it("reads test string, pattern and flags", () => {
    // httpd -t: [nc,ornext] is Syntax OK.
    const parsed = cond("RewriteCond %{ENV:MAINTENANCE} !=1 [nc,ornext]");
    expect(parsed).toMatchObject({
      testString: "%{ENV:MAINTENANCE}",
      pattern: "=1",
      negated: true,
      isExpr: false,
      flagsValid: true,
    });
    expect(parsed.hasFlag("NC")).toBe(true);
    expect(parsed.hasFlag("OR")).toBe(true);
  });

  it("knows the expr form, whatever its case", () => {
    const parsed = cond("RewriteCond EXPR \"! reqenv('A') == '1'\"");
    expect(parsed.isExpr).toBe(true);
    // The ! belongs to the expression, not to mod_rewrite.
    expect(parsed.negated).toBe(false);
    expect(parsed.pattern).toBe("! reqenv('A') == '1'");
  });
});
