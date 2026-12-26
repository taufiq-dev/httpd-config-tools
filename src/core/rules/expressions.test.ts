/** What the fixture cannot show for `invalid-expression`: places, wording, and when it keeps quiet. */
import { describe, expect, it } from "vitest";
import type { Diagnostic } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";

const run = (text: string, options: LintOptions = {}): Diagnostic[] =>
  lint(text, {
    wholeConfig: true,
    assumeModulesLoaded: true,
    ...options,
  }).diagnostics.filter((found) => found.rule === "invalid-expression");

const under = (text: string, { range }: Diagnostic): string =>
  text.slice(range.start.offset, range.end.offset);

describe("invalid-expression", () => {
  it.each([
    ['<If "%{HTTPS} == on">\n</If>\n', "on"],
    ['<If "%{HTTP_HOST} == \\"a\\" && b">\n</If>\n', "b"],
    ['SetEnvIfExpr "%{HTTPS} == on" SECURE\n', "on"],
    ['Require expr "%{HTTPS} == on"\n', "on"],
    ["Require expr %{HTTPS} == on\n", "on"],
    ["Require not expr %{HTTPS} \\\n  == on\n", "on"],
    ['RewriteCond expr "%{HTTPS} == on"\nRewriteRule ^a$ b\n', "on"],
    ['Header set X-A b "expr=%{HTTPS} == on"\n', "on"],
    ['RequestHeader set X-A "expr=a %{NOPE}"\n', "%{NOPE}"],
    ['Header edit X-A b "expr=%{NOPE}"\n', "%{NOPE}"],
    ['CustomLog logs/a "%h" "expr=%{HTTPS} == on"\n', "on"],
  ])("underlines the piece in %j", (text, piece) => {
    const found = run(text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("error");
    expect(under(text, found[0]!)).toBe(piece);
  });

  it("says what is wrong, what it costs and what to write", () => {
    const text = '<If "%{HTTP_HOST} == example.com">\n</If>\n';
    expect(run(text)[0]!.message).toBe(
      "The text example.com is not in quotes. The server refuses to start. Put quotes around it: 'example.com'.",
    );
    expect(run(text, { fileKind: "htaccess" })[0]!.message).toContain(
      "Every request for this folder fails with an error 500.",
    );
  });

  it.each([
    ["%{REQUEST_STATU} == 5", "Did you mean %{REQUEST_STATUS}?"],
    [
      "%{HTTP_X_FORWARDED_PROTO} == 'a'",
      "For the request header write %{HTTP:X-Forwarded-Proto}.",
    ],
    [
      "-n %{UNIQUE_ID}",
      "For an environment variable write %{reqenv:UNIQUE_ID}.",
    ],
    ["-n tolowr('A')", "Did you mean tolower?"],
  ])("%s gets a hint", (expression, hint) => {
    expect(run(`<If "${expression}">\n</If>\n`)[0]!.message).toContain(hint);
  });

  it("asks for quotes around an expression that falls apart into words", () => {
    const [found] = run("SetEnvIfExpr %{HTTPS} == 'on' SECURE\n");
    expect(found!.message).toContain("Put the whole expression in quotes.");
  });

  it("keeps quiet about an unknown name when a module from elsewhere is loaded", () => {
    const load = "LoadModule geo_module modules/mod_geo.so\n";
    const text = `${load}<If "%{GEO_COUNTRY} == 'SG'">\n</If>\n`;
    expect(run(text)).toEqual([]);
    // A mistake in the writing is one with any module.
    expect(run(text.replace("'SG'", "SG"))).toHaveLength(1);
  });

  it("is less sure where a line may be skipped, and about a name in a part", () => {
    const text = '<IfDefine X>\nRequire expr "%{HTTPS} == on"\n</IfDefine>\n';
    expect(run(text)[0]!.severity).toBe("warning");
    const name = '<If "-n %{GEO}">\n</If>\n';
    expect(run(name)[0]!.severity).toBe("error");
    expect(run(name, { wholeConfig: false })[0]!.severity).toBe("warning");
  });

  it("leaves alone what is filled in later, skipped, or another rule's", () => {
    for (const text of [
      '<If "%{HTTPS} == ${VALUE}">\n</If>\n',
      'Require expr "%{HTTPS} == ${VALUE}"\n',
      'RewriteCond expr "%{HTTPS} == ${VALUE}"\nRewriteRule ^a$ b\n',
      '<If "%{HTTPS} == {{ value }}">\n</If>\n',
      '<Macro M $v>\n<If "%{HTTPS} == $v">\n</If>\n</Macro>\n',
      '<If "">\n</If>\n',
      "<If %{HTTPS} == on>\n</If>\n",
      'Header set X-A b expr=%{HTTPS} == "on"\n',
      "RewriteCond %{HTTPS} on\nRewriteRule ^a$ b\n",
      "Require all granted\n",
    ]) {
      expect({ text, found: run(text) }).toEqual({ text, found: [] });
    }
  });
});
