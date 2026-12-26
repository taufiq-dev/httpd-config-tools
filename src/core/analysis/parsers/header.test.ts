import { describe, expect, it } from "vitest";
import type { Directive } from "../../ast.ts";
import { parse } from "../../parser.ts";
import { exprOfValue, parseHeaderFormat, parseHeaderLine } from "./header.ts";

const line = (text: string) => {
  const node = parse(text + "\n").nodes[0] as Directive;
  const parsed = parseHeaderLine(node);
  if (!parsed) throw new Error("not a header line");
  return parsed;
};

describe("parseHeaderFormat", () => {
  it("lists the tokens with their places", () => {
    const value = "id=%{UNIQUE_ID}e at %t";
    const tokens = parseHeaderFormat(value);
    expect(tokens.map((t) => [t.spec, t.arg, t.known])).toEqual([
      ["e", "UNIQUE_ID", true],
      ["t", null, true],
    ]);
    expect(value.slice(tokens[0]!.start, tokens[0]!.end)).toBe("%{UNIQUE_ID}e");
    expect(value.slice(tokens[1]!.start, tokens[1]!.end)).toBe("%t");
  });

  it("knows every letter httpd -t accepts and skips %%", () => {
    // httpd -t: Header set X "100%% %t %D %l %i %b %{A}e %{B}s" is Syntax OK.
    const tokens = parseHeaderFormat("100%% %t %D %l %i %b %{A}e %{B}s");
    expect(tokens.map((t) => t.spec).join("")).toBe("tDlibes");
    expect(tokens.every((t) => t.known)).toBe(true);
    expect(tokens.at(-2)?.arg).toBe("A");
    expect(tokens.at(-1)?.arg).toBe("B");
  });

  it("marks a letter mod_headers rejects", () => {
    // httpd -t: Header set X "%q" fails with "Unrecognized header format %q".
    expect(parseHeaderFormat("%q")).toEqual([
      expect.objectContaining({ spec: "q", known: false }),
    ]);
  });

  it("gives an empty spec when the text ends after the percent sign", () => {
    expect(parseHeaderFormat("50%")[0]?.spec).toBe("");
  });

  it("finds nothing in plain text", () => {
    expect(parseHeaderFormat("max-age=31536000")).toEqual([]);
  });
});

describe("exprOfValue", () => {
  it("takes any value that starts with expr= as an expression", () => {
    expect(exprOfValue("expr=%{REMOTE_ADDR}")).toBe("%{REMOTE_ADDR}");
    expect(exprOfValue("expr=mc2")).toBe("mc2");
  });

  it("gives null for other values", () => {
    expect(exprOfValue("a expr=b")).toBeNull();
    expect(exprOfValue("%{X}e")).toBeNull();
  });
});

describe("parseHeaderLine", () => {
  it("returns null for other directives and for no arguments", () => {
    const nodes = parse("SetEnv A b\nHeader\n").nodes as Directive[];
    expect(parseHeaderLine(nodes[0]!)).toBeNull();
    expect(parseHeaderLine(nodes[1]!)).toBeNull();
  });

  it("reads table, action, name, value and env clause", () => {
    const parsed = line('Header always set X-Id "%{UNIQUE_ID}e" env=HAS_ID');
    expect(parsed).toMatchObject({
      direction: "response",
      table: "always",
      action: "set",
      name: "X-Id",
      early: false,
      envCondition: { name: "HAS_ID", negated: false },
      exprCondition: null,
      valueExpr: null,
      setsValue: true,
    });
    expect(parsed.value?.value).toBe("%{UNIQUE_ID}e");
    expect(parsed.format.map((t) => t.arg)).toEqual(["UNIQUE_ID"]);
    expect(parsed.formatArg).toBe(parsed.value);
  });

  it("puts a line without the word in the onsuccess table", () => {
    expect(line("Header set X y").table).toBe("onsuccess");
    expect(line("Header set X y").tableArg).toBeNull();
    expect(line("Header onsuccess set X y").table).toBe("onsuccess");
    expect(line("Header onsuccess set X y").tableArg?.value).toBe("onsuccess");
  });

  it("matches the table word and the action without case, and drops a trailing colon", () => {
    // httpd -t: Header ONSUCCESS SET X: y is Syntax OK.
    expect(line("Header ONSUCCESS SET X: y")).toMatchObject({
      table: "onsuccess",
      action: "set",
      name: "X",
    });
  });

  it("gives RequestHeader no table, and does not read 'always' as one", () => {
    // httpd -t rejects: RequestHeader always set X y
    const parsed = line("RequestHeader always set X y");
    expect(parsed.direction).toBe("request");
    expect(parsed.table).toBeNull();
    expect(parsed.action).toBeNull();
    expect(line("RequestHeader set X y")).toMatchObject({
      table: null,
      action: "set",
      name: "X",
    });
  });

  it("reads the negated env clause and the early word", () => {
    expect(line("Header set X y env=!A").envCondition).toEqual({
      name: "A",
      negated: true,
    });
    const early = line("Header set X y early");
    expect(early.early).toBe(true);
    expect(early.envCondition).toBeNull();
  });

  it("matches the clause without case", () => {
    // httpd -t: Header set X y ENV=A and Header set X y EARLY are Syntax OK.
    expect(line("Header set X y ENV=A").envCondition?.name).toBe("A");
    expect(line("Header set X y EARLY").early).toBe(true);
  });

  it("reads an expr= clause as a condition", () => {
    const parsed = line("Header set X y \"expr=reqenv('A') == '1'\"");
    expect(parsed.exprCondition).toBe("reqenv('A') == '1'");
    expect(parsed.valueExpr).toBeNull();
    expect(parsed.value?.value).toBe("y");
  });

  it("reads a value that starts with expr= as an expression string", () => {
    const parsed = line('Header set X "expr=%{REMOTE_ADDR}"');
    expect(parsed.valueExpr).toBe("%{REMOTE_ADDR}");
    expect(parsed.format).toEqual([]);
    expect(parsed.clause).toBeNull();
  });

  it("takes the third word of unset as the clause", () => {
    // httpd -t: Header unset X env=A is Syntax OK.
    const parsed = line("Header unset X env=A");
    expect(parsed).toMatchObject({
      action: "unset",
      name: "X",
      setsValue: false,
      envCondition: { name: "A", negated: false },
    });
    expect(parsed.value).toBeNull();
  });

  it("reads echo with a clause", () => {
    // httpd -t: Header echo ^TS env=A is Syntax OK.
    const parsed = line("Header echo ^TS env=A");
    expect(parsed.action).toBe("echo");
    expect(parsed.name).toBe("^TS");
    expect(parsed.envCondition?.name).toBe("A");
  });

  it("reads edit: regex, replacement, clause", () => {
    // httpd -t: Header edit X a b env=A and Header always edit* X a b early are Syntax OK.
    const parsed = line("Header edit X a b env=A");
    expect(parsed.action).toBe("edit");
    expect(parsed.value?.value).toBe("a");
    expect(parsed.replacement?.value).toBe("b");
    expect(parsed.envCondition?.name).toBe("A");
    const star = line("Header always edit* X a b early");
    expect(star).toMatchObject({
      table: "always",
      action: "edit*",
      early: true,
    });
    expect(star.replacement?.value).toBe("b");
  });

  it("reads the format of an edit from the replacement", () => {
    const parsed = line('Header edit Set-Cookie "^(.*)$" "$1; id=%{ID}e"');
    expect(parsed.format.map((t) => t.arg)).toEqual(["ID"]);
    expect(parsed.formatArg).toBe(parsed.replacement);
  });

  it("knows which actions give the header a value", () => {
    const sets = (action: string) => line(`Header ${action} X y`).setsValue;
    expect(["set", "setifempty", "add", "append", "merge"].map(sets)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(line("Header note X n").setsValue).toBe(false);
    expect(line("Header note X n").action).toBe("note");
    expect(line("Header unset X").setsValue).toBe(false);
  });

  it("gives a null action for a word that is not one", () => {
    const parsed = line("Header frobnicate X y");
    expect(parsed.action).toBeNull();
    expect(parsed.actionArg?.value).toBe("frobnicate");
  });

  it("finds the Content-Security-Policy line whatever the case of the name", () => {
    const parsed = line(
      "Header always set content-security-policy: \"script-src 'nonce-%{CSP_NONCE}e'\"",
    );
    expect(parsed.name?.toLowerCase()).toBe("content-security-policy");
    expect(parsed.format.map((t) => t.arg)).toEqual(["CSP_NONCE"]);
  });
});
