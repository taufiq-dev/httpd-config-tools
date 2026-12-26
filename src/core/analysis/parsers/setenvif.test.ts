import { describe, expect, it } from "vitest";
import type { Directive } from "../../ast.ts";
import { parse } from "../../parser.ts";
import {
  classifyAttribute,
  parseEnvWord,
  parseSetEnvIf,
  SPECIAL_ATTRIBUTES,
} from "./setenvif.ts";

const first = (text: string): Directive =>
  parse(text + "\n").nodes[0] as Directive;
const line = (text: string) => {
  const parsed = parseSetEnvIf(first(text));
  if (!parsed) throw new Error("not a SetEnvIf line");
  return parsed;
};

describe("classifyAttribute", () => {
  it("knows the six special names, without case", () => {
    expect(SPECIAL_ATTRIBUTES).toHaveLength(6);
    for (const name of [
      "Remote_Addr",
      "Remote_Host",
      "Server_Addr",
      "Request_Method",
      "Request_Protocol",
      "Request_URI",
    ]) {
      expect(classifyAttribute(name)).toBe("special");
      expect(classifyAttribute(name.toUpperCase())).toBe("special");
      expect(classifyAttribute(name.toLowerCase())).toBe("special");
    }
  });

  it("knows the OID form of the manual", () => {
    expect(classifyAttribute('OID("2.16.840.1.113730.1.13")')).toBe("oid");
    expect(classifyAttribute('oid("2.16.840.1.113730.1.13")')).toBe("oid");
  });

  it("takes any character outside letters, digits, - and _ for a regex over header names", () => {
    expect(classifyAttribute("^X-Foo.*")).toBe("header-regex");
    expect(classifyAttribute("X-Forwarded-(For|Host)")).toBe("header-regex");
    expect(classifyAttribute("%{HTTP_HOST}")).toBe("header-regex");
    expect(classifyAttribute("a.b")).toBe("header-regex");
  });

  it("takes a plain name for a header first, then a variable", () => {
    expect(classifyAttribute("Host")).toBe("name");
    expect(classifyAttribute("User-Agent")).toBe("name");
    expect(classifyAttribute("UNIQUE_ID")).toBe("name");
    // Not special: these look like server values but are read as headers.
    expect(classifyAttribute("Remote_User")).toBe("name");
    expect(classifyAttribute("Request_Uri2")).toBe("name");
    expect(classifyAttribute("HTTPS")).toBe("name");
  });
});

const word = (text: string) => parseEnvWord(first(`X ${text}`).args[0]!);

describe("parseEnvWord", () => {
  it("reads VAR, VAR=value, VAR= and !VAR", () => {
    expect(word("BARE")).toMatchObject({
      name: "BARE",
      value: null,
      unset: false,
    });
    expect(word("A=b")).toMatchObject({ name: "A", value: "b", unset: false });
    expect(word("EMPTY=")).toMatchObject({
      name: "EMPTY",
      value: "",
      unset: false,
    });
    expect(word("!GONE")).toMatchObject({
      name: "GONE",
      value: null,
      unset: true,
    });
  });

  it("cuts at the first equals sign only", () => {
    expect(word("A=b=c")).toMatchObject({ name: "A", value: "b=c" });
  });

  it("reads a quoted token as one variable with spaces in its value", () => {
    expect(word('"C_Q2=a b"')).toMatchObject({ name: "C_Q2", value: "a b" });
  });
});

describe("parseSetEnvIf", () => {
  it("returns null for other directives", () => {
    expect(parseSetEnvIf(first("SetEnv A b"))).toBeNull();
  });

  it("reads attribute, regex and variables", () => {
    const parsed = line(
      'SetEnvIf Request_URI "\\.gif$" object_is_image=gif !no_log',
    );
    expect(parsed.family).toBe("SetEnvIf");
    expect(parsed.noCase).toBe(false);
    expect(parsed.attribute).toMatchObject({
      value: "Request_URI",
      kind: "special",
    });
    expect(parsed.regex?.value).toBe("\\.gif$");
    expect(parsed.expression).toBeNull();
    expect(parsed.variables.map((v) => [v.name, v.value, v.unset])).toEqual([
      ["object_is_image", "gif", false],
      ["no_log", null, true],
    ]);
  });

  it("marks the case-insensitive forms", () => {
    expect(line("SetEnvIfNoCase Host example site=1").noCase).toBe(true);
    expect(line("BrowserMatchNoCase bot is_bot").noCase).toBe(true);
    expect(line("BrowserMatch bot is_bot").noCase).toBe(false);
  });

  it("gives BrowserMatch the User-Agent header as its attribute", () => {
    // httpd -t: BrowserMatch "Mozilla/2" nokeepalive !x a=b is Syntax OK.
    const parsed = line('BrowserMatch "Mozilla/2" nokeepalive !x a=b');
    expect(parsed.family).toBe("BrowserMatch");
    expect(parsed.attribute).toEqual({
      arg: null,
      value: "User-Agent",
      kind: "name",
    });
    expect(parsed.regex?.value).toBe("Mozilla/2");
    expect(parsed.variables.map((v) => v.name)).toEqual([
      "nokeepalive",
      "x",
      "a",
    ]);
  });

  it("gives SetEnvIfExpr an expression and no attribute", () => {
    const parsed = line("SetEnvIfExpr \"reqenv('internal') == '1'\" trusted");
    expect(parsed.family).toBe("SetEnvIfExpr");
    expect(parsed.attribute).toBeNull();
    expect(parsed.regex).toBeNull();
    expect(parsed.expression?.value).toBe("reqenv('internal') == '1'");
    expect(parsed.variables.map((v) => v.name)).toEqual(["trusted"]);
  });

  it("splits a value quoted on its own the way the server does", () => {
    // Measured: C_QUOTED="a b" sets C_QUOTED to the text "a and makes a variable named b".
    const parsed = line('SetEnvIf Host . C_QUOTED="a b"');
    expect(parsed.variables.length).toBeGreaterThan(1);
  });

  it("has no variables when the line gives none", () => {
    // httpd -t: SetEnvIf Host x fails with "Missing envariable expression".
    expect(line("SetEnvIf Host x").variables).toEqual([]);
  });

  it("classifies the attribute of a chained test as a plain name", () => {
    expect(line("SetEnvIf internal 1 trusted").attribute?.kind).toBe("name");
  });
});
