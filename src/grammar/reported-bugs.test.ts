/**
 * One test for each highlighting bug that users reported against older Apache
 * grammars, and for each case an early draft of this grammar got wrong. The
 * expected results follow what httpd itself does with the line.
 */
import { describe, expect, it } from "vitest";
import type { Token } from "./tokenize.ts";
import {
  hasScope,
  innermost,
  SCOPE_NAME as S,
  scopesOf,
  textIn,
  tokenize,
  tokenizeLine,
} from "./tokenize.ts";

const DIRECTIVE = "meta.directive.httpd-config";
const OPEN_TAG = "meta.tag.section.begin.httpd-config";
const CLOSE_TAG = "meta.tag.section.end.httpd-config";
const NAME = [
  "keyword.other.directive.httpd-config",
  "support.function.directive.httpd-config",
];

const directiveNames = (line: Token[]): string[] =>
  line
    .filter((token) => hasScope(token.scopes, "keyword.other.directive"))
    .map((token) => token.text);

const tagNames = (line: Token[]): string[] =>
  line
    .filter((token) => hasScope(token.scopes, "entity.name.tag"))
    .map((token) => token.text);

const lines = (...text: string[]): Promise<Token[][]> =>
  tokenize(text.join("\n"));

describe("bugs reported against older grammars", () => {
  it("does not colour a directive name inside an argument", async () => {
    const setenvif = await tokenizeLine(
      "SetEnvIfNoCase ^User-Agent$ bot is_bot",
    );
    expect(directiveNames(setenvif)).toEqual(["SetEnvIfNoCase"]);
    expect(scopesOf(setenvif, " ^User-Agent$ bot is_bot")).toEqual([
      S,
      DIRECTIVE,
    ]);

    const header = await tokenizeLine(
      'Header set X-Content-Type-Options "nosniff"',
    );
    expect(directiveNames(header)).toEqual(["Header"]);
    expect(header.map((token) => token.text)).toContain(
      "X-Content-Type-Options",
    );

    const path = await tokenizeLine("DocumentRoot /srv/www/Options/html");
    expect(directiveNames(path)).toEqual(["DocumentRoot"]);
    expect(scopesOf(path, " /srv/www/Options/html")).toEqual([S, DIRECTIVE]);
  });

  it("scopes quoted strings whole, spaces and apostrophes included", async () => {
    const nosniff = await tokenizeLine(
      'Header set X-Content-Type-Options "nosniff"',
    );
    expect(textIn(nosniff, "string.quoted.double")).toBe('"nosniff"');

    const apostrophe = await tokenizeLine(
      `ErrorDocument 404 "Not found: it's gone"`,
    );
    expect(scopesOf(apostrophe, "Not found: it's gone")).toEqual([
      S,
      DIRECTIVE,
      "string.quoted.double.httpd-config",
    ]);
    expect(textIn(apostrophe, "string.quoted.single")).toBe("");

    const alias = await tokenizeLine('Alias "/a b" "/srv/a b"');
    expect(
      alias
        .filter((token) => innermost([token], token.text).startsWith("string."))
        .map((token) => token.text),
    ).toEqual(["/a b", "/srv/a b"]);
  });

  it("ends a word at its closing quote and ignores a quote inside a word", async () => {
    const afterQuote = await tokenizeLine('Define A "a"b');
    expect(textIn(afterQuote, "string.quoted.double")).toBe('"a"');
    const inside = await tokenizeLine("Define A don't On");
    expect(textIn(inside, "string")).toBe("");
    expect(innermost(inside, "On")).toBe(
      "constant.language.boolean.httpd-config",
    );
  });

  it.each([
    "ErrorLogFormat",
    "SSLUseStapling",
    "Protocols",
    "SSLProxyCheckPeerName",
    "IndexStyleSheet",
    "H2Push",
    "NotInventedYet",
  ])("colours %s, which no list of names had", async (name) => {
    const line = await tokenizeLine(`${name} value`);
    expect(scopesOf(line, name)).toEqual([S, DIRECTIVE, ...NAME]);
  });

  it("does not care about the case of a name", async () => {
    const section = await tokenizeLine("<ifmodule mod_ssl.c>");
    expect(scopesOf(section, "ifmodule")).toEqual([
      S,
      OPEN_TAG,
      "entity.name.tag.httpd-config",
    ]);
    const directive = await tokenizeLine("servername www.example.com");
    expect(directiveNames(directive)).toEqual(["servername"]);
    const header = await tokenizeLine("HEADER SET X-A b");
    expect(innermost(header, "SET")).toBe("keyword.other.action.httpd-config");
    const limit = await tokenizeLine("<limit GET>");
    expect(innermost(limit, "GET")).toBe(
      "constant.language.http-method.httpd-config",
    );
  });

  it.each([
    ["<Macro vhost $name $port>", "Macro"],
    ["<If \"%{HTTPS} == 'on'\">", "If"],
    ["<Else>", "Else"],
    ["<ElseIf \"-R '192.0.2.0/24'\">", "ElseIf"],
    ["<MDomain example.com>", "MDomain"],
    ["<RequireAll>", "RequireAll"],
    ["</RequireAll>", "RequireAll"],
    ["<NotASectionAnyoneKnows x>", "NotASectionAnyoneKnows"],
  ])("takes %s for a section tag", async (text, name) => {
    const line = await tokenizeLine(text);
    expect(tagNames(line)).toEqual([name]);
    expect(line.at(-1)).toEqual({
      text: ">",
      scopes: [
        S,
        text.startsWith("</") ? CLOSE_TAG : OPEN_TAG,
        "punctuation.definition.tag.end.httpd-config",
      ],
    });
  });

  it("does not scope the arguments of ServerAlias as paths", async () => {
    const alias = await tokenizeLine("ServerAlias www2.example.org 10.0.0.1");
    expect(textIn(alias, "string")).toBe("");
    expect(scopesOf(alias, " www2.example.org ")).toEqual([S, DIRECTIVE]);
  });

  it.each([
    "MyHeader set X-A b",
    "HeaderName set X-A b",
    "XLoadModule ssl_module modules/mod_ssl.so",
    "LoadModuleFile ssl_module modules/mod_ssl.so",
    "RewriteRuleSet ^ - [L]",
    "UnDefined NAME",
  ])("does not refine a longer name: %s", async (text) => {
    const line = await tokenizeLine(text);
    const name = text.slice(0, text.indexOf(" "));
    expect(line).toEqual([
      { text: name, scopes: [S, DIRECTIVE, ...NAME] },
      { text: text.slice(name.length), scopes: [S, DIRECTIVE] },
    ]);
  });

  it("scopes RewriteCond arguments for what they are, flags at the end of the line too", async () => {
    const cond = await tokenizeLine("RewriteCond %{HTTP_HOST} !^www\\. [NC]");
    expect(textIn(cond, "variable.language")).toBe("%{HTTP_HOST}");
    expect(textIn(cond, "string")).toBe("");
    expect(scopesOf(cond, " !^www\\. ")).toEqual([S, DIRECTIVE]);
    expect(textIn(cond, "meta.flags")).toBe("[NC]");
    expect(cond.at(-1)!.text).toBe("]");

    const rule = await tokenizeLine(
      "RewriteRule ^ https://%1%{REQUEST_URI} [R=301,L]",
    );
    expect(textIn(rule, "meta.flags")).toBe("[R=301,L]");
    expect(textIn(rule, "variable.language")).toBe("%1%{REQUEST_URI}");
  });

  it("scopes ${...} and %{...} everywhere, whatever the name", async () => {
    const define = await tokenizeLine("ProxyPass / http://${SRV}:8080/");
    expect(textIn(define, "variable.other.define")).toBe("${SRV}");
    const rewrite = await tokenizeLine("RewriteRule ^ - [E=X:%{MY_OWN_VAR}]");
    expect(textIn(rewrite, "variable.language")).toBe("%{MY_OWN_VAR}");
    const cond = await tokenizeLine('RewriteCond "%{Whatever}x" ^a$');
    expect(scopesOf(cond, "Whatever")).toEqual([
      S,
      DIRECTIVE,
      "string.quoted.double.httpd-config",
      "variable.language.httpd-config",
    ]);
  });

  it("marks the continuation backslash and does not start the next line afresh", async () => {
    const [first, second] = await lines(
      "RewriteCond %{HTTP_HOST} \\",
      "    Listen [NC]",
    );
    expect(innermost(first!, "\\")).toBe(
      "constant.character.escape.line-continuation.httpd-config",
    );
    expect(directiveNames(second!)).toEqual([]);
    expect(textIn(second!, "meta.flags")).toBe("[NC]");
  });

  it("scopes numbers only as whole words outside strings", async () => {
    const cidr = await tokenizeLine("Require ip 10.0.0.0/8");
    expect(
      cidr.filter((token) => hasScope(token.scopes, "constant.numeric")),
    ).toEqual([
      {
        text: "10.0.0.0/8",
        scopes: [S, DIRECTIVE, "constant.numeric.ip-address.ipv4.httpd-config"],
      },
    ]);
    const piped = await tokenizeLine(
      'CustomLog "|/usr/local/apache2/bin/rotatelogs /var/log/access.log 86400" common',
    );
    expect(textIn(piped, "constant.numeric")).toBe("");
    const inWords = await tokenizeLine("Alias /v2 /srv/www2/app-3");
    expect(textIn(inWords, "constant.numeric")).toBe("");
  });

  it("uses the scope names that colour themes know", async () => {
    const [comment, tag, directive] = await lines(
      "# note",
      "<VirtualHost *:80>",
      'ServerName "www.example.com" 80 ${X}',
    );
    expect(innermost(comment!, " note")).toBe(
      "comment.line.number-sign.httpd-config",
    );
    expect(innermost(tag!, "VirtualHost")).toBe("entity.name.tag.httpd-config");
    expect(innermost(tag!, "<")).toBe(
      "punctuation.definition.tag.begin.httpd-config",
    );
    expect(scopesOf(directive!, "ServerName")).toContain(
      "keyword.other.directive.httpd-config",
    );
    expect(innermost(directive!, "www.example.com")).toBe(
      "string.quoted.double.httpd-config",
    );
    expect(innermost(directive!, "80")).toBe(
      "constant.numeric.integer.httpd-config",
    );
    expect(innermost(directive!, "X")).toBe(
      "variable.other.define.httpd-config",
    );
  });

  it("continues a comment that ends in a backslash", async () => {
    const all = await lines(
      "#Require expr ( -R '192.0.2.0/24' \\",
      '#        && "%{REQUEST_URI}" =~ m#^/admin# ) \\',
      "        || %{HTTP_HOST} == 'www.example.com'",
      "SSLEngine on",
    );
    for (const line of all.slice(0, 3)) {
      expect(
        line.every((token) =>
          hasScope(token.scopes, "comment.line.number-sign"),
        ),
      ).toBe(true);
      expect(directiveNames(line)).toEqual([]);
      expect(textIn(line, "string")).toBe("");
    }
    expect(directiveNames(all[3]!)).toEqual(["SSLEngine"]);
  });

  it("ends an unclosed string at the end of its line", async () => {
    const [first, second] = await lines(
      'Header set X-A "never closed',
      'ServerName "www.example.com"',
    );
    expect(textIn(first!, "string.quoted.double")).toBe('"never closed');
    expect(directiveNames(second!)).toEqual(["ServerName"]);
    expect(textIn(second!, "string.quoted.double")).toBe('"www.example.com"');
  });

  it("does not take a < in the middle of a line for a tag", async () => {
    const line = await tokenizeLine("RewriteCond %{REQUEST_URI} <foo");
    expect(tagNames(line)).toEqual([]);
    expect(textIn(line, "punctuation.definition.tag")).toBe("");
    expect(scopesOf(line, " <foo")).toEqual([S, DIRECTIVE]);
  });

  it("keeps the string state when a template tag sits inside a string", async () => {
    const [first, second] = await lines(
      'RewriteRule "^/{{ .Path }}/(.*)$" "/app/$1" [L]',
      "Listen 80",
    );
    expect(
      first!
        .filter((token) =>
          hasScope(token.scopes, "punctuation.definition.string"),
        )
        .map((token) => token.text),
    ).toEqual(['"', '"', '"', '"']);
    expect(textIn(first!, "meta.embedded.inline.handlebars")).toBe(
      "{{ .Path }}",
    );
    expect(textIn(first!, "meta.flags")).toBe("[L]");
    expect(directiveNames(second!)).toEqual(["Listen"]);
  });

  it("does not start a comment at a # inside a pattern", async () => {
    const [first, second] = await lines(
      "RewriteRule ^/a#b$ /c#d [NE]",
      '<If "%{REQUEST_URI} =~ m#^/x#">',
    );
    expect(textIn(first!, "comment")).toBe("");
    expect(textIn(first!, "meta.flags")).toBe("[NE]");
    expect(textIn(second!, "comment")).toBe("");
  });

  it("does not leave the rest of the file as a string after a quoted pattern", async () => {
    const [first, second] = await lines(
      String.raw`RewriteRule "^/a\"b'$" /c`,
      "ServerName www.example.com",
    );
    expect(textIn(first!, "string.quoted.double")).toBe(String.raw`"^/a\"b'$"`);
    expect(scopesOf(first!, " /c")).toEqual([S, DIRECTIVE]);
    expect(second!.some((token) => hasScope(token.scopes, "string"))).toBe(
      false,
    );
  });
});

/** Rare input is still valid input: nothing in it may be marked as an error. */
const noError = (line: Token[]) =>
  expect(line.some((token) => hasScope(token.scopes, "invalid"))).toBe(false);

describe("rare forms of the first word", () => {
  it("accepts a quoted directive name", async () => {
    const line = await tokenizeLine('"ServerSignature" Off');
    expect(directiveNames(line)).toEqual(['"ServerSignature"']);
    expect(innermost(line, "Off")).toBe(
      "constant.language.boolean.httpd-config",
    );
    noError(line);
  });

  it("accepts a name that is a ${...} reference", async () => {
    const line = await tokenizeLine("${DN} Prod");
    expect(scopesOf(line, "DN")).toEqual([
      S,
      DIRECTIVE,
      ...NAME,
      "variable.other.define.httpd-config",
    ]);
    expect(scopesOf(line, " Prod")).toEqual([S, DIRECTIVE]);
    noError(line);
  });

  it("accepts a > at the end of a directive name", async () => {
    const line = await tokenizeLine("ServerTokens> Prod");
    expect(directiveNames(line)).toEqual(["ServerTokens>"]);
    noError(line);
  });

  it("ends a section name at whitespace and nowhere else", async () => {
    const line = await tokenizeLine("<Location/x>");
    expect(tagNames(line)).toEqual(["Location/x"]);
    expect(innermost(line, ">")).toBe(
      "punctuation.definition.tag.end.httpd-config",
    );
    noError(line);
  });
});

describe("cases an early draft got wrong", () => {
  it("<IfVersion >= 2.4> does not end at the > of >=", async () => {
    const line = await tokenizeLine("<IfVersion >= 2.4>");
    expect(line.filter((token) => token.text.trim() !== "")).toEqual([
      {
        text: "<",
        scopes: [S, OPEN_TAG, "punctuation.definition.tag.begin.httpd-config"],
      },
      {
        text: "IfVersion",
        scopes: [S, OPEN_TAG, "entity.name.tag.httpd-config"],
      },
      {
        text: ">=",
        scopes: [S, OPEN_TAG, "keyword.operator.comparison.httpd-config"],
      },
      {
        text: "2.4",
        scopes: [S, OPEN_TAG, "constant.numeric.decimal.httpd-config"],
      },
      {
        text: ">",
        scopes: [S, OPEN_TAG, "punctuation.definition.tag.end.httpd-config"],
      },
    ]);
  });

  it("a directive after a template tag on the same line is a directive", async () => {
    const line = await tokenizeLine("{{#if ssl}}SSLEngine on{{/if}}");
    expect(scopesOf(line, "SSLEngine")).toEqual([S, DIRECTIVE, ...NAME]);
    expect(scopesOf(line, "on")).toEqual([
      S,
      DIRECTIVE,
      "constant.language.boolean.httpd-config",
    ]);
    expect(textIn(line, "meta.embedded.block.handlebars")).toBe(
      "{{#if ssl}}{{/if}}",
    );
  });

  it("two backslashes at the end of a line still continue it", async () => {
    // httpd joins the lines and keeps one backslash: `Define FOO a\\` and
    // `b` on the next line give FOO the value `a\b`.
    const [first, second, third] = await lines(
      "Define FOO a\\\\",
      "b",
      "Listen 80",
    );
    expect(
      first!
        .filter((token) =>
          hasScope(token.scopes, "constant.character.escape.line-continuation"),
        )
        .map((token) => token.text),
    ).toEqual(["\\"]);
    expect(first!.at(-1)!.text).toBe("\\");
    expect(second!).toEqual([{ text: "b", scopes: [S, DIRECTIVE] }]);
    expect(directiveNames(third!)).toEqual(["Listen"]);
  });

  it("a line that starts with # after a continuation is not a comment", async () => {
    // httpd joins lines before it looks for comments: `Define FOO a \` and
    // `# b` on the next line fail with "Define takes 1-2 arguments".
    const [, second, third] = await lines(
      "ServerAlias a.example.com \\",
      "# b.example.com",
      "# a real comment",
    );
    expect(second!).toEqual([
      { text: "# b.example.com", scopes: [S, DIRECTIVE] },
    ]);
    expect(textIn(third!, "comment.line.number-sign")).toBe("# a real comment");
  });

  it("Listen 1.2.3.4:80 has a numeric address and port", async () => {
    const line = await tokenizeLine("Listen 1.2.3.4:80");
    expect(line.filter((token) => token.text.trim() !== "").slice(1)).toEqual([
      {
        text: "1.2.3.4",
        scopes: [S, DIRECTIVE, "constant.numeric.ip-address.ipv4.httpd-config"],
      },
      {
        text: ":",
        scopes: [S, DIRECTIVE, "punctuation.separator.port.httpd-config"],
      },
      {
        text: "80",
        scopes: [S, DIRECTIVE, "constant.numeric.integer.port.httpd-config"],
      },
    ]);
  });

  it("text after the closing > of a tag has a scope", async () => {
    const [first, second] = await lines("<VirtualHost *:80> # c", "Listen 80");
    expect(innermost(first!, ">")).toBe(
      "punctuation.definition.tag.end.httpd-config",
    );
    expect(first!.at(-1)).toEqual({
      text: "# c",
      scopes: [S, "comment.line.ignored.httpd-config"],
    });
    expect(directiveNames(second!)).toEqual(["Listen"]);
  });

  it("a > in the text after a tag moves the end of the tag, as in httpd", async () => {
    // httpd takes the last > of the line, so here the argument is `/tmp> # a `.
    const line = await tokenizeLine("<Directory /tmp> # a > b");
    expect(textIn(line, "punctuation.definition.tag.end")).toBe(">");
    expect(textIn(line, "comment.line.ignored")).toBe("b");
    expect(textIn(line, "string.unquoted.argument")).toBe("/tmp>#a");
  });
});
