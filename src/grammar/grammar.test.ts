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
/** The directive name carries two scopes. The last one is the innermost, so it wins in a theme. */
const NAME = [
  "keyword.other.directive.httpd-config",
  "support.function.directive.httpd-config",
];

/** The text of the tokens that are directive names, in order. */
const directiveNames = (line: Token[]): string[] =>
  line
    .filter((token) => hasScope(token.scopes, "keyword.other.directive"))
    .map((token) => token.text);

const lines = (...text: string[]): Promise<Token[][]> =>
  tokenize(text.join("\n"));

describe("directive names", () => {
  it("takes the first word of a line as the directive", async () => {
    const line = await tokenizeLine("ServerName www.example.com");
    expect(scopesOf(line, "ServerName")).toEqual([S, DIRECTIVE, ...NAME]);
    expect(directiveNames(line)).toEqual(["ServerName"]);
  });

  it("does so for a name nobody has heard of", async () => {
    const line = await tokenizeLine("MyThirdPartyDirective on");
    expect(scopesOf(line, "MyThirdPartyDirective")).toEqual([
      S,
      DIRECTIVE,
      ...NAME,
    ]);
    expect(innermost(line, "on")).toBe(
      "constant.language.boolean.httpd-config",
    );
  });

  it("allows whitespace before the name", async () => {
    const line = await tokenizeLine("  \tListen 80");
    expect(directiveNames(line)).toEqual(["Listen"]);
  });

  it("never takes a later word for a directive", async () => {
    const line = await tokenizeLine("Use ServerName Listen Header");
    expect(directiveNames(line)).toEqual(["Use"]);
  });

  it("starts a new directive on every line", async () => {
    const [first, second] = await lines("KeepAlive On", "Timeout 60");
    expect(directiveNames(first!)).toEqual(["KeepAlive"]);
    expect(directiveNames(second!)).toEqual(["Timeout"]);
  });
});

describe("comments", () => {
  it("scopes a line that starts with # as a comment", async () => {
    const line = await tokenizeLine("# a comment");
    expect(scopesOf(line, "#")).toEqual([
      S,
      "comment.line.number-sign.httpd-config",
      "punctuation.definition.comment.httpd-config",
    ]);
    expect(scopesOf(line, " a comment")).toEqual([
      S,
      "comment.line.number-sign.httpd-config",
    ]);
  });

  it("allows whitespace before the #", async () => {
    const line = await tokenizeLine("    # indented");
    expect(textIn(line, "comment.line.number-sign")).toBe("# indented");
  });

  it.each([
    "Listen 80 # not a comment",
    "ErrorDocument 404 /missing.html#top",
    'Header set X-A "v" # c',
  ])("does not treat a # later in the line as a comment: %s", async (text) => {
    const line = await tokenizeLine(text);
    expect(textIn(line, "comment")).toBe("");
    expect(textIn(line, DIRECTIVE)).toBe(text);
  });

  it("does not read a commented-out directive as a directive", async () => {
    const line = await tokenizeLine('#ServerName "www.example.com" 80');
    expect(directiveNames(line)).toEqual([]);
    expect(textIn(line, "string")).toBe("");
    expect(textIn(line, "constant.numeric")).toBe("");
  });
});

describe("line continuation", () => {
  it("keeps a directive open after a trailing backslash", async () => {
    const [first, second, third] = await lines(
      "ServerAlias a.example.com \\",
      "  b.example.com On \\",
      "  80",
      "Listen 81",
    );
    expect(scopesOf(first!, "\\")).toEqual([
      S,
      DIRECTIVE,
      "constant.character.escape.line-continuation.httpd-config",
    ]);
    expect(directiveNames(second!)).toEqual([]);
    expect(scopesOf(second!, "On")).toEqual([
      S,
      DIRECTIVE,
      "constant.language.boolean.httpd-config",
    ]);
    expect(scopesOf(third!, "80")).toEqual([
      S,
      DIRECTIVE,
      "constant.numeric.integer.httpd-config",
    ]);
  });

  it("starts a new directive after the continued one ends", async () => {
    const all = await lines("ServerAlias a \\", "  b", "Listen 81");
    expect(directiveNames(all[1]!)).toEqual([]);
    expect(directiveNames(all[2]!)).toEqual(["Listen"]);
  });

  it("keeps a comment open after a trailing backslash", async () => {
    const [first, second, third] = await lines(
      "# a comment \\",
      'ServerName "swallowed.example.com"',
      "ServerName real.example.com",
    );
    expect(innermost(first!, "\\")).toBe(
      "constant.character.escape.line-continuation.httpd-config",
    );
    expect(second!).toEqual([
      {
        text: 'ServerName "swallowed.example.com"',
        scopes: [S, "comment.line.number-sign.httpd-config"],
      },
    ]);
    expect(directiveNames(third!)).toEqual(["ServerName"]);
  });

  it("does not continue when whitespace follows the backslash", async () => {
    const [first, second] = await lines("Define A b \\ ", "Listen 80");
    expect(textIn(first!, "constant.character.escape")).toBe("");
    expect(directiveNames(second!)).toEqual(["Listen"]);
  });

  it("ends the statement at a line of only whitespace", async () => {
    const all = await lines("ServerAlias a \\", "   ", "Listen 80");
    expect(directiveNames(all[2]!)).toEqual(["Listen"]);
  });

  it("carries a quoted string over a continuation", async () => {
    const [first, second] = await lines('ErrorLog "a \\', '  b" On');
    expect(scopesOf(first!, "\\")).toEqual([
      S,
      DIRECTIVE,
      "string.quoted.double.httpd-config",
      "constant.character.escape.line-continuation.httpd-config",
    ]);
    expect(textIn(second!, "string.quoted.double")).toBe('  b"');
    expect(innermost(second!, "On")).toBe(
      "constant.language.boolean.httpd-config",
    );
  });
});

describe("section tags", () => {
  it("scopes the brackets, the name and the arguments apart", async () => {
    const line = await tokenizeLine("<Directory /srv/www>");
    expect(scopesOf(line, "<")).toEqual([
      S,
      OPEN_TAG,
      "punctuation.definition.tag.begin.httpd-config",
    ]);
    expect(scopesOf(line, "Directory")).toEqual([
      S,
      OPEN_TAG,
      "entity.name.tag.httpd-config",
    ]);
    expect(scopesOf(line, "/srv/www")).toEqual([
      S,
      OPEN_TAG,
      "string.unquoted.argument.httpd-config",
    ]);
    expect(scopesOf(line, ">")).toEqual([
      S,
      OPEN_TAG,
      "punctuation.definition.tag.end.httpd-config",
    ]);
  });

  it("scopes a closing tag", async () => {
    const line = await tokenizeLine("  </Directory>");
    expect(scopesOf(line, "</")).toEqual([
      S,
      CLOSE_TAG,
      "punctuation.definition.tag.begin.httpd-config",
    ]);
    expect(scopesOf(line, "Directory")).toEqual([
      S,
      CLOSE_TAG,
      "entity.name.tag.httpd-config",
    ]);
    expect(scopesOf(line, ">")).toEqual([
      S,
      CLOSE_TAG,
      "punctuation.definition.tag.end.httpd-config",
    ]);
  });

  it("ends the opening tag at the last > of the line", async () => {
    const line = await tokenizeLine("<IfVersion >= 2.4>");
    expect(innermost(line, ">=")).toBe(
      "keyword.operator.comparison.httpd-config",
    );
    expect(innermost(line, "2.4")).toBe(
      "constant.numeric.decimal.httpd-config",
    );
    expect(textIn(line, "punctuation.definition.tag.end")).toBe(">");
    expect(line.at(-1)).toEqual({
      text: ">",
      scopes: [S, OPEN_TAG, "punctuation.definition.tag.end.httpd-config"],
    });
  });

  it("keeps a > inside a quoted argument out of the tag's end", async () => {
    const line = await tokenizeLine('<If "%{REQUEST_URI} =~ m#^/a>b#">');
    expect(textIn(line, "string.quoted.double")).toBe(
      '"%{REQUEST_URI} =~ m#^/a>b#"',
    );
    expect(textIn(line, "punctuation.definition.tag.end")).toBe(">");
    expect(line.at(-1)!.text).toBe(">");
    expect(textIn(line, "comment")).toBe("");
  });

  it("does not let an unclosed quote swallow the closing bracket", async () => {
    const line = await tokenizeLine('<Directory "/srv/www>');
    expect(textIn(line, "string.quoted.double")).toBe('"/srv/www');
    expect(innermost(line, ">")).toBe(
      "punctuation.definition.tag.end.httpd-config",
    );
  });

  it("keeps a tag open over a continuation", async () => {
    const [first, second, third] = await lines(
      "<VirtualHost 192.0.2.1:80 \\",
      "    192.0.2.2:80>",
      "ServerName www.example.com",
    );
    expect(hasScope(scopesOf(first!, "\\"), OPEN_TAG)).toBe(true);
    expect(scopesOf(second!, "192.0.2.2")).toEqual([
      S,
      OPEN_TAG,
      "constant.numeric.ip-address.ipv4.httpd-config",
    ]);
    expect(innermost(second!, ">")).toBe(
      "punctuation.definition.tag.end.httpd-config",
    );
    expect(directiveNames(third!)).toEqual(["ServerName"]);
  });

  it("scopes a variable and a negation in the arguments", async () => {
    const vhost = await tokenizeLine("<VirtualHost *:${PORT}>");
    expect(scopesOf(vhost, "PORT")).toEqual([
      S,
      OPEN_TAG,
      "variable.other.define.httpd-config",
    ]);
    const negated = await tokenizeLine("<IfModule !mod_ssl.c>");
    expect(innermost(negated, "!")).toBe(
      "keyword.operator.logical.httpd-config",
    );
    expect(innermost(negated, "mod_ssl.c")).toBe(
      "string.unquoted.argument.httpd-config",
    );
  });

  it("shows text after the closing bracket as ignored", async () => {
    const closing = await tokenizeLine("</VirtualHost> # end of site");
    expect(scopesOf(closing, "# end of site")).toEqual([
      S,
      "comment.line.ignored.httpd-config",
    ]);
  });

  it("starts a new line after a tag", async () => {
    const [, second] = await lines("<VirtualHost *:80>", "ServerName a");
    expect(directiveNames(second!)).toEqual(["ServerName"]);
  });
});

describe("quoted strings", () => {
  it("scopes a double quoted string and its quotes", async () => {
    const line = await tokenizeLine('DocumentRoot "/srv/www/my site"');
    const string = "string.quoted.double.httpd-config";
    expect(line.slice(1).filter((token) => token.text.trim() !== "")).toEqual([
      {
        text: '"',
        scopes: [
          S,
          DIRECTIVE,
          string,
          "punctuation.definition.string.begin.httpd-config",
        ],
      },
      { text: "/srv/www/my site", scopes: [S, DIRECTIVE, string] },
      {
        text: '"',
        scopes: [
          S,
          DIRECTIVE,
          string,
          "punctuation.definition.string.end.httpd-config",
        ],
      },
    ]);
  });

  it("scopes a single quoted string", async () => {
    const line = await tokenizeLine("Define GREETING 'hello \"world\"'");
    expect(textIn(line, "string.quoted.single")).toBe("'hello \"world\"'");
    expect(textIn(line, "string.quoted.double")).toBe("");
  });

  it("opens a string only at the start of a word", async () => {
    const line = await tokenizeLine('Define A a"b c"d');
    expect(textIn(line, "string")).toBe("");
  });

  it("knows the two escapes of a double quoted string", async () => {
    const line = await tokenizeLine(String.raw`Define A "a \" b \\ c \' d \n"`);
    expect(
      line
        .filter((token) => hasScope(token.scopes, "constant.character.escape"))
        .map((token) => token.text),
    ).toEqual(['\\"', "\\\\"]);
    expect(textIn(line, "string.quoted.double")).toBe(
      String.raw`"a \" b \\ c \' d \n"`,
    );
  });

  it("knows the two escapes of a single quoted string", async () => {
    const line = await tokenizeLine(String.raw`Define A 'a \' b \\ c \" d'`);
    expect(
      line
        .filter((token) => hasScope(token.scopes, "constant.character.escape"))
        .map((token) => token.text),
    ).toEqual(["\\'", "\\\\"]);
    expect(textIn(line, "string.quoted.single")).toBe(
      String.raw`'a \' b \\ c \" d'`,
    );
  });

  it("ends the string at an escaped backslash followed by the quote", async () => {
    const line = await tokenizeLine(String.raw`Define A "C:\\" On`);
    expect(textIn(line, "string.quoted.double")).toBe(String.raw`"C:\\"`);
    expect(innermost(line, "On")).toBe(
      "constant.language.boolean.httpd-config",
    );
  });
});

describe("numbers and fixed words", () => {
  it("scopes a whole-word integer", async () => {
    const line = await tokenizeLine("Timeout 60");
    expect(scopesOf(line, "60")).toEqual([
      S,
      DIRECTIVE,
      "constant.numeric.integer.httpd-config",
    ]);
  });

  it("leaves digits inside a word alone", async () => {
    const line = await tokenizeLine(
      "ProxyPass /app2 http://127.0.0.1:8080/v2 retry=5",
    );
    expect(textIn(line, "constant.numeric")).toBe("");
  });

  it("scopes On and Off in any case", async () => {
    for (const word of ["On", "off", "ON", "Off"]) {
      const line = await tokenizeLine(`RewriteEngine ${word}`);
      expect(scopesOf(line, word)).toEqual([
        S,
        DIRECTIVE,
        "constant.language.boolean.httpd-config",
      ]);
    }
  });

  it("does not scope on or off inside a longer word", async () => {
    const line = await tokenizeLine("ServerAlias on.example.com offline");
    expect(textIn(line, "constant.language")).toBe("");
  });

  it("scopes an address with a port", async () => {
    const line = await tokenizeLine("Listen 192.0.2.10:8443");
    expect(scopesOf(line, "192.0.2.10")).toEqual([
      S,
      DIRECTIVE,
      "constant.numeric.ip-address.ipv4.httpd-config",
    ]);
    expect(innermost(line, ":")).toBe(
      "punctuation.separator.port.httpd-config",
    );
    expect(scopesOf(line, "8443")).toEqual([
      S,
      DIRECTIVE,
      "constant.numeric.integer.port.httpd-config",
    ]);
  });

  it("scopes the port after a wildcard, a host name and an IPv6 address", async () => {
    const vhost = await tokenizeLine("<VirtualHost *:443>");
    expect(innermost(vhost, "*")).toBe(
      "constant.language.wildcard.httpd-config",
    );
    expect(innermost(vhost, "443")).toBe(
      "constant.numeric.integer.port.httpd-config",
    );
    const named = await tokenizeLine("ServerName www.example.com:8080");
    expect(innermost(named, "8080")).toBe(
      "constant.numeric.integer.port.httpd-config",
    );
    const v6 = await tokenizeLine("Listen [2001:db8::a00:20ff:fea7:ccea]:80");
    expect(innermost(v6, "[2001:db8::a00:20ff:fea7:ccea]")).toBe(
      "constant.numeric.ip-address.ipv6.httpd-config",
    );
    expect(innermost(v6, "80")).toBe(
      "constant.numeric.integer.port.httpd-config",
    );
  });

  it("does not take the last group of an IPv6 address for a port", async () => {
    const line = await tokenizeLine("Require ip 2001:db8::8080");
    expect(textIn(line, "constant.numeric")).toBe("");
  });
});

describe("references", () => {
  it("scopes a ${NAME} reference", async () => {
    const line = await tokenizeLine("DocumentRoot ${DOCROOT}/public");
    expect(scopesOf(line, "${")).toEqual([
      S,
      DIRECTIVE,
      "variable.other.define.httpd-config",
      "punctuation.definition.variable.begin.httpd-config",
    ]);
    expect(scopesOf(line, "DOCROOT")).toEqual([
      S,
      DIRECTIVE,
      "variable.other.define.httpd-config",
    ]);
    expect(scopesOf(line, "}")).toEqual([
      S,
      DIRECTIVE,
      "variable.other.define.httpd-config",
      "punctuation.definition.variable.end.httpd-config",
    ]);
    expect(scopesOf(line, "/public")).toEqual([S, DIRECTIVE]);
  });

  it("scopes a ${NAME} reference inside a string", async () => {
    const line = await tokenizeLine('ErrorLog "${LOG_DIR}/error.log"');
    expect(scopesOf(line, "LOG_DIR")).toEqual([
      S,
      DIRECTIVE,
      "string.quoted.double.httpd-config",
      "variable.other.define.httpd-config",
    ]);
  });

  it("leaves a ${ that is never closed alone", async () => {
    const line = await tokenizeLine("Define A ${B");
    expect(textIn(line, "variable")).toBe("A");
  });

  it("scopes a %{VARIABLE} reference", async () => {
    const line = await tokenizeLine("RewriteCond %{HTTP_HOST} ^www");
    expect(scopesOf(line, "%{")).toEqual([
      S,
      DIRECTIVE,
      "variable.language.httpd-config",
      "punctuation.definition.variable.begin.httpd-config",
    ]);
    expect(scopesOf(line, "HTTP_HOST")).toEqual([
      S,
      DIRECTIVE,
      "variable.language.httpd-config",
    ]);
  });

  it("scopes the letter after a %{NAME}e style reference", async () => {
    const line = await tokenizeLine("Header set X-Request-Id %{UNIQUE_ID}e");
    expect(textIn(line, "variable.language")).toBe("%{UNIQUE_ID}e");
    expect(scopesOf(line, "e")).toEqual([
      S,
      DIRECTIVE,
      "variable.language.httpd-config",
      "storage.type.format.httpd-config",
    ]);
  });

  it("does not take the start of a following word for that letter", async () => {
    const line = await tokenizeLine(
      "RewriteRule ^ https://%{HTTP_HOST}example [L]",
    );
    expect(textIn(line, "variable.language")).toBe("%{HTTP_HOST}");
  });

  it("scopes format references inside a string", async () => {
    const line = await tokenizeLine(
      String.raw`LogFormat "%h \"%{Referer}i\" %{%Y-%m-%d %H:%M:%S}t" combined`,
    );
    expect(scopesOf(line, "Referer")).toEqual([
      S,
      DIRECTIVE,
      "string.quoted.double.httpd-config",
      "variable.language.httpd-config",
    ]);
    expect(textIn(line, "variable.language")).toBe(
      "%{Referer}i%{%Y-%m-%d %H:%M:%S}t",
    );
    expect(textIn(line, "string.quoted.double")).toBe(
      String.raw`"%h \"%{Referer}i\" %{%Y-%m-%d %H:%M:%S}t"`,
    );
  });

  it("follows nested braces in a format reference", async () => {
    const line = await tokenizeLine("SetEnv HOST64 %{base64:%{HTTP_HOST}}e x");
    expect(textIn(line, "variable.language")).toBe("%{base64:%{HTTP_HOST}}e");
  });

  it("scopes $1 and %1 back-references", async () => {
    const line = await tokenizeLine("RewriteRule ^/a/(.*)$ /b/$1?host=%1");
    const reference = [
      S,
      DIRECTIVE,
      "variable.language.back-reference.httpd-config",
    ];
    expect(scopesOf(line, "$1")).toEqual(reference);
    expect(scopesOf(line, "%1")).toEqual(reference);
  });

  it("does not read URL encoding or a plain percent sign as a reference", async () => {
    const line = await tokenizeLine('Redirect /a%20b /c%2Fd "100%" %7Euser');
    expect(textIn(line, "variable")).toBe("");
  });

  it("scopes an env=NAME clause", async () => {
    const line = await tokenizeLine(
      "CustomLog logs/access_log combined env=!dontlog",
    );
    const clause = [S, DIRECTIVE, "meta.env-clause.httpd-config"];
    expect(scopesOf(line, "env")).toEqual([
      ...clause,
      "keyword.other.env.httpd-config",
    ]);
    expect(scopesOf(line, "=")).toEqual([
      ...clause,
      "keyword.operator.assignment.httpd-config",
    ]);
    expect(scopesOf(line, "!")).toEqual([
      ...clause,
      "keyword.operator.logical.httpd-config",
    ]);
    expect(scopesOf(line, "dontlog")).toEqual([
      ...clause,
      "variable.other.environment.httpd-config",
    ]);
  });

  it("does not see an env= clause inside a longer word", async () => {
    const line = await tokenizeLine("SetEnv myenv=1 x");
    expect(textIn(line, "meta.env-clause")).toBe("");
  });
});

describe("rewrite flags", () => {
  it("scopes the flag list of a RewriteRule", async () => {
    const line = await tokenizeLine("RewriteRule ^/old$ /new [R=301,L]");
    const flags = [S, DIRECTIVE, "meta.flags.httpd-config"];
    expect(textIn(line, "meta.flags")).toBe("[R=301,L]");
    expect(scopesOf(line, "[")).toEqual([
      ...flags,
      "punctuation.definition.flags.begin.httpd-config",
    ]);
    expect(scopesOf(line, "R")).toEqual([
      ...flags,
      "storage.modifier.flag.httpd-config",
    ]);
    expect(scopesOf(line, "=")).toEqual([
      ...flags,
      "keyword.operator.assignment.httpd-config",
    ]);
    expect(scopesOf(line, "301")).toEqual([
      ...flags,
      "constant.numeric.integer.httpd-config",
    ]);
    expect(scopesOf(line, ",")).toEqual([
      ...flags,
      "punctuation.separator.flag.httpd-config",
    ]);
    expect(scopesOf(line, "L")).toEqual([
      ...flags,
      "storage.modifier.flag.httpd-config",
    ]);
    expect(scopesOf(line, "]")).toEqual([
      ...flags,
      "punctuation.definition.flags.end.httpd-config",
    ]);
  });

  it("scopes a reference inside a flag value", async () => {
    const line = await tokenizeLine("RewriteRule ^ - [E=HOST:%{HTTP_HOST},NC]");
    expect(textIn(line, "variable.language")).toBe("%{HTTP_HOST}");
    expect(textIn(line, "storage.modifier.flag")).toBe("ENC");
  });

  it("does not take a character class for a flag list", async () => {
    const line = await tokenizeLine("RewriteCond %{REQUEST_URI} [A-Z]");
    expect(textIn(line, "meta.flags")).toBe("");
  });

  it("scopes flags only on rewrite lines", async () => {
    const line = await tokenizeLine("Require ip [fe80]");
    expect(textIn(line, "meta.flags")).toBe("");
  });
});

describe("refinements for a few directives", () => {
  it("scopes the condition, the action and the header name of Header", async () => {
    const line = await tokenizeLine('Header always set X-Frame-Options "DENY"');
    expect(scopesOf(line, "Header")).toEqual([S, DIRECTIVE, ...NAME]);
    expect(scopesOf(line, "always")).toEqual([
      S,
      DIRECTIVE,
      "storage.modifier.condition.httpd-config",
    ]);
    expect(scopesOf(line, "set")).toEqual([
      S,
      DIRECTIVE,
      "keyword.other.action.httpd-config",
    ]);
    expect(scopesOf(line, "X-Frame-Options")).toEqual([
      S,
      DIRECTIVE,
      "entity.other.attribute-name.header.httpd-config",
    ]);
    expect(textIn(line, "string.quoted.double")).toBe('"DENY"');
  });

  it("does the same for RequestHeader and for edit*", async () => {
    const unset = await tokenizeLine("RequestHeader unset Proxy early");
    expect(innermost(unset, "unset")).toBe("keyword.other.action.httpd-config");
    expect(innermost(unset, "Proxy")).toBe(
      "entity.other.attribute-name.header.httpd-config",
    );
    const edit = await tokenizeLine("Header edit* Set-Cookie ^(.*)$ $1;Secure");
    expect(innermost(edit, "edit*")).toBe("keyword.other.action.httpd-config");
  });

  it("leaves a Header line with an unknown action as plain arguments", async () => {
    const line = await tokenizeLine('Header frobnicate X-A "b"');
    expect(directiveNames(line)).toEqual(["Header"]);
    expect(textIn(line, "keyword.other.action")).toBe("");
    expect(textIn(line, "entity.other.attribute-name")).toBe("");
    expect(textIn(line, "string.quoted.double")).toBe('"b"');
  });

  it("scopes the module identifier and the path of LoadModule", async () => {
    const line = await tokenizeLine("LoadModule ssl_module modules/mod_ssl.so");
    expect(scopesOf(line, "LoadModule")).toEqual([S, DIRECTIVE, ...NAME]);
    expect(scopesOf(line, "ssl_module")).toEqual([
      S,
      DIRECTIVE,
      "entity.name.type.module.httpd-config",
    ]);
    expect(scopesOf(line, "modules/mod_ssl.so")).toEqual([
      S,
      DIRECTIVE,
      "string.unquoted.path.httpd-config",
    ]);
  });

  it("uses the string rule for a quoted LoadModule path", async () => {
    const line = await tokenizeLine(
      'LoadModule ssl_module "/usr/local/apache2/modules/mod_ssl.so"',
    );
    expect(innermost(line, "ssl_module")).toBe(
      "entity.name.type.module.httpd-config",
    );
    expect(textIn(line, "string.quoted.double")).toBe(
      '"/usr/local/apache2/modules/mod_ssl.so"',
    );
  });

  it("scopes the method list of Limit and LimitExcept", async () => {
    const limit = await tokenizeLine("<Limit GET POST>");
    const method = [S, OPEN_TAG, "constant.language.http-method.httpd-config"];
    expect(scopesOf(limit, "Limit")).toEqual([
      S,
      OPEN_TAG,
      "entity.name.tag.httpd-config",
    ]);
    expect(scopesOf(limit, "GET")).toEqual(method);
    expect(scopesOf(limit, "POST")).toEqual(method);
    expect(innermost(limit, ">")).toBe(
      "punctuation.definition.tag.end.httpd-config",
    );
    const except = await tokenizeLine("<LimitExcept OPTIONS>");
    expect(scopesOf(except, "LimitExcept")).toEqual([
      S,
      OPEN_TAG,
      "entity.name.tag.httpd-config",
    ]);
    expect(scopesOf(except, "OPTIONS")).toEqual(method);
  });

  it("scopes the name that Define sets like a reference to it", async () => {
    const line = await tokenizeLine("Define DOCROOT /srv/www");
    expect(scopesOf(line, "DOCROOT")).toEqual([
      S,
      DIRECTIVE,
      "variable.other.define.httpd-config",
    ]);
  });

  it("gives an unknown directive with the same arguments plain scopes", async () => {
    const line = await tokenizeLine(
      'Frobnicate always set GET ssl_module "x" 80',
    );
    expect(scopesOf(line, "Frobnicate")).toEqual([S, DIRECTIVE, ...NAME]);
    expect(scopesOf(line, " always set GET ssl_module ")).toEqual([
      S,
      DIRECTIVE,
    ]);
    expect(textIn(line, "string.quoted.double")).toBe('"x"');
    expect(innermost(line, "80")).toBe("constant.numeric.integer.httpd-config");
  });
});

describe("regular expressions", () => {
  it("gives an unquoted pattern no scope of its own", async () => {
    const line = await tokenizeLine("RedirectMatch ^/(a|b)/[^/]+\\.html$ /c");
    expect(line.slice(1)).toEqual([
      { text: " ^/(a|b)/[^/]+\\.html$ /c", scopes: [S, DIRECTIVE] },
    ]);
  });

  it("scopes a quoted pattern as a string and nothing more", async () => {
    const line = await tokenizeLine('<FilesMatch "\\.(gif|jpe?g|png)$">');
    expect(scopesOf(line, "\\.(gif|jpe?g|png)$")).toEqual([
      S,
      OPEN_TAG,
      "string.quoted.double.httpd-config",
    ]);
    expect(textIn(line, "string.regexp")).toBe("");
  });
});

describe("template tags", () => {
  const VALUE = "meta.embedded.inline.handlebars";
  const BLOCK = "meta.embedded.block.handlebars";

  it("scopes a value tag inside a string", async () => {
    const line = await tokenizeLine('DocumentRoot "/srv/{{appName}}/public"');
    const string = "string.quoted.double.httpd-config";
    expect(scopesOf(line, "{{")).toEqual([
      S,
      DIRECTIVE,
      string,
      VALUE,
      "punctuation.section.embedded.begin.handlebars",
    ]);
    expect(scopesOf(line, "appName")).toEqual([
      S,
      DIRECTIVE,
      string,
      VALUE,
      "variable.other.handlebars",
    ]);
    expect(scopesOf(line, "}}")).toEqual([
      S,
      DIRECTIVE,
      string,
      VALUE,
      "punctuation.section.embedded.end.handlebars",
    ]);
    expect(scopesOf(line, "/public")).toEqual([S, DIRECTIVE, string]);
  });

  it("does not let quotes inside a tag end the string around it", async () => {
    const line = await tokenizeLine('Header set X-A "{{join "a" b}}" env=ok');
    expect(textIn(line, "string.quoted.double.httpd-config")).toBe(
      '"{{join "a" b}}"',
    );
    expect(innermost(line, "join")).toBe("support.function.handlebars");
    expect(innermost(line, '"a"')).toBe("string.quoted.double.handlebars");
    expect(textIn(line, "meta.env-clause")).toBe("env=ok");
  });

  it("scopes a value tag inside a word", async () => {
    const line = await tokenizeLine("ServerName httpd-{{version}}.example.com");
    expect(scopesOf(line, " httpd-")).toEqual([S, DIRECTIVE]);
    expect(scopesOf(line, "version")).toEqual([
      S,
      DIRECTIVE,
      VALUE,
      "variable.other.handlebars",
    ]);
    expect(scopesOf(line, ".example.com")).toEqual([S, DIRECTIVE]);
  });

  it("scopes a value tag in a section tag", async () => {
    const line = await tokenizeLine("<VirtualHost *:{{port}}>");
    expect(scopesOf(line, "port")).toEqual([
      S,
      OPEN_TAG,
      VALUE,
      "variable.other.handlebars",
    ]);
    expect(line.at(-1)).toEqual({
      text: ">",
      scopes: [S, OPEN_TAG, "punctuation.definition.tag.end.httpd-config"],
    });
  });

  it("scopes a block tag alone on a line", async () => {
    const [open, body, close] = await lines(
      "{{#each sites}}",
      "ServerAlias {{this}}",
      "{{/each}}",
    );
    expect(scopesOf(open!, "{{")).toEqual([
      S,
      BLOCK,
      "punctuation.section.embedded.begin.handlebars",
    ]);
    expect(scopesOf(open!, "#each")).toEqual([
      S,
      BLOCK,
      "keyword.control.handlebars",
    ]);
    expect(scopesOf(open!, "sites")).toEqual([
      S,
      BLOCK,
      "variable.other.handlebars",
    ]);
    expect(directiveNames(open!)).toEqual([]);
    expect(directiveNames(body!)).toEqual(["ServerAlias"]);
    expect(innermost(body!, "this")).toBe("variable.language.handlebars");
    expect(scopesOf(close!, "/each")).toEqual([
      S,
      BLOCK,
      "keyword.control.handlebars",
    ]);
  });

  it.each([
    ["{{#if ssl}}", "#if"],
    ["{{/if}}", "/if"],
    ["{{else}}", "else"],
    ["{{else if other}}", "else if"],
    ["{{^items}}", "^"],
    ["{{> vhost-common}}", ">"],
    ["{{~#unless off~}}", "#unless"],
  ])("gives the block tag %s its own scope", async (tag, keyword) => {
    const line = await tokenizeLine(tag);
    expect(textIn(line, BLOCK)).toBe(tag);
    expect(textIn(line, VALUE)).toBe("");
    expect(textIn(line, "keyword.control.handlebars")).toBe(keyword);
  });

  it("does not give a value tag the scope of a block tag", async () => {
    const value = await tokenizeLine("ServerAdmin {{admin}}");
    expect(textIn(value, VALUE)).toBe("{{admin}}");
    expect(textIn(value, BLOCK)).toBe("");
  });

  it("scopes a template comment as a comment", async () => {
    const short = await tokenizeLine("{{! generated, do not edit }}");
    expect(textIn(short, "comment.block.handlebars")).toBe(
      "{{! generated, do not edit }}",
    );
    const long = await lines(
      "{{!-- a note",
      "over two lines --}}",
      "Listen 80",
    );
    expect(textIn(long[0]!, "comment.block.handlebars")).toBe("{{!-- a note");
    expect(textIn(long[1]!, "comment.block.handlebars")).toBe(
      "over two lines --}}",
    );
    expect(directiveNames(long[2]!)).toEqual(["Listen"]);
  });

  it("reads the directive that follows a block tag on the same line", async () => {
    const line = await tokenizeLine("{{/if}}RewriteCond %{HTTPS} off");
    expect(textIn(line, BLOCK)).toBe("{{/if}}");
    expect(scopesOf(line, "RewriteCond")).toEqual([S, DIRECTIVE, ...NAME]);
    expect(innermost(line, "HTTPS")).toBe("variable.language.httpd-config");
    expect(innermost(line, "off")).toBe(
      "constant.language.boolean.httpd-config",
    );
  });

  it("scopes a value that stands between two block tags", async () => {
    const flag = await tokenizeLine(
      "ProxyPreserveHost {{#keep}}On{{/keep}}{{^keep}}Off{{/keep}}",
    );
    const boolean = [S, DIRECTIVE, "constant.language.boolean.httpd-config"];
    expect(scopesOf(flag, "On")).toEqual(boolean);
    expect(scopesOf(flag, "Off")).toEqual(boolean);
    const port = await tokenizeLine("Listen {{#if tls}}443{{else}}80{{/if}}");
    expect(textIn(port, "constant.numeric.integer")).toBe("44380");
    const path = await tokenizeLine('ErrorLog {{#if dir}}"logs/my app"{{/if}}');
    expect(textIn(path, "string.quoted.double")).toBe('"logs/my app"');
  });

  it("scopes the dot that stands for the current item", async () => {
    const line = await tokenizeLine("Listen {{.}}");
    expect(scopesOf(line, ".")).toEqual([
      S,
      DIRECTIVE,
      VALUE,
      "variable.language.handlebars",
    ]);
  });

  it("reads a comment or a section tag that follows block tags", async () => {
    const comment = await tokenizeLine("{{#each xs}}{{#if @first}}# first one");
    expect(textIn(comment, BLOCK)).toBe("{{#each xs}}{{#if @first}}");
    expect(textIn(comment, "comment.line.number-sign")).toBe("# first one");
    const tag = await tokenizeLine("{{#if ssl}}<VirtualHost *:443>{{/if}}");
    expect(scopesOf(tag, "VirtualHost")).toEqual([
      S,
      OPEN_TAG,
      "entity.name.tag.httpd-config",
    ]);
    expect(textIn(tag, BLOCK)).toBe("{{#if ssl}}{{/if}}");
    expect(textIn(tag, "comment")).toBe("");
  });

  it("scopes {{{...}}} and {{{{...}}}} tags", async () => {
    const triple = await tokenizeLine("Include {{{includePath}}}");
    expect(scopesOf(triple, "{{{")).toEqual([
      S,
      DIRECTIVE,
      VALUE,
      "punctuation.section.embedded.begin.handlebars",
    ]);
    expect(innermost(triple, "includePath")).toBe("variable.other.handlebars");
    expect(innermost(triple, "}}}")).toBe(
      "punctuation.section.embedded.end.handlebars",
    );
    const [open, , close] = await lines(
      "{{{{raw}}}}",
      "Listen 80",
      "{{{{/raw}}}}",
    );
    expect(scopesOf(open!, "{{{{")).toEqual([
      S,
      BLOCK,
      "punctuation.section.embedded.begin.handlebars",
    ]);
    expect(innermost(open!, "raw")).toBe("keyword.control.handlebars");
    expect(innermost(close!, "/raw")).toBe("keyword.control.handlebars");
    expect(innermost(close!, "}}}}")).toBe(
      "punctuation.section.embedded.end.handlebars",
    );
  });

  it("does not call a line that starts with a value tag a directive", async () => {
    const [alone, withMore, next] = await lines(
      "{{extraConfig}}",
      '{{indent}}ServerName "a"',
      "Listen 80",
    );
    expect(textIn(alone!, VALUE)).toBe("{{extraConfig}}");
    expect(directiveNames(alone!)).toEqual([]);
    expect(directiveNames(withMore!)).toEqual([]);
    expect(textIn(withMore!, "string.quoted.double")).toBe('"a"');
    expect(directiveNames(next!)).toEqual(["Listen"]);
  });

  it("scopes a tag with spaces, a helper call and a comment tag in a comment line", async () => {
    const spaced = await tokenizeLine("Listen {{ port }}");
    expect(textIn(spaced, VALUE)).toBe("{{ port }}");
    const helper = await tokenizeLine("ServerAdmin {{safe admin}}");
    expect(innermost(helper, "safe")).toBe("support.function.handlebars");
    expect(innermost(helper, "admin")).toBe("variable.other.handlebars");
    const comment = await tokenizeLine("# managed by {{ tool }}");
    expect(scopesOf(comment, "tool")).toEqual([
      S,
      "comment.line.number-sign.httpd-config",
      VALUE,
      "variable.other.handlebars",
    ]);
  });

  it("leaves braces alone when no tag is closed on the line", async () => {
    const quantifier = await tokenizeLine("RewriteRule ^/a{{2 /b");
    expect(textIn(quantifier, "meta.embedded")).toBe("");
    const json = await tokenizeLine(
      String.raw`LogFormat "{{\"host\":\"%h\"}}" json`,
    );
    expect(textIn(json, "meta.embedded")).toBe("");
    expect(textIn(json, "string.quoted.double")).toBe(
      String.raw`"{{\"host\":\"%h\"}}"`,
    );
  });

  it("does not take }} of a format reference for the end of a tag", async () => {
    const line = await tokenizeLine('Header set X "%{base64:%{HTTP_HOST}}e"');
    expect(textIn(line, "meta.embedded")).toBe("");
    expect(textIn(line, "variable.language")).toBe("%{base64:%{HTTP_HOST}}e");
  });
});
