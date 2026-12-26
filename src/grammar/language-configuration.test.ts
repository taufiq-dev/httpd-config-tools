/**
 * The editor reads language-configuration.json with JavaScript regular
 * expressions, so these tests do the same and replay what it does with them.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

interface EnterRule {
  beforeText: string;
  afterText?: string;
  previousLineText?: string;
  action: { indent: "none" | "indent" | "indentOutdent" | "outdent" };
}

interface LanguageConfiguration {
  comments: { lineComment: string; blockComment?: [string, string] };
  brackets: [string, string][];
  autoClosingPairs: { open: string; close: string; notIn?: string[] }[];
  surroundingPairs: [string, string][];
  folding: { markers: { start: string; end: string } };
  indentationRules: {
    increaseIndentPattern: string;
    decreaseIndentPattern: string;
  };
  wordPattern: string;
  onEnterRules: EnterRule[];
}

const file = path.resolve(
  import.meta.dirname,
  "../../language-configuration.json",
);
const config = JSON.parse(
  await readFile(file, "utf8"),
) as LanguageConfiguration;

const increase = new RegExp(config.indentationRules.increaseIndentPattern);
const decrease = new RegExp(config.indentationRules.decreaseIndentPattern);
const foldStart = new RegExp(config.folding.markers.start);
const foldEnd = new RegExp(config.folding.markers.end);

/** What Enter does after `before`, by the first rule that matches, as in the editor. */
function enterAction(before: string, previous: string): string | undefined {
  const rule = config.onEnterRules.find(
    (candidate) =>
      new RegExp(candidate.beforeText).test(before) &&
      (candidate.previousLineText === undefined ||
        new RegExp(candidate.previousLineText).test(previous)),
  );
  return rule?.action.indent;
}

/** The words of a text, as suggestions and hovers see them. */
const words = (text: string): string[] =>
  text.match(new RegExp(config.wordPattern, "g")) ?? [];

describe("comments and pairs", () => {
  it("toggles comments with # and has no block comment", () => {
    expect(config.comments).toEqual({ lineComment: "#" });
  });

  it("does not list < and > as brackets", () => {
    // As brackets, the < of `<IfVersion >= 2.4>` would pair with the > of >=.
    const characters = config.brackets.flat();
    expect(characters).not.toContain("<");
    expect(characters).not.toContain(">");
    expect(config.brackets).toEqual([
      ["{", "}"],
      ["(", ")"],
      ["[", "]"],
    ]);
  });

  it("does not close < on its own, but can wrap a selection in < >", () => {
    expect(config.autoClosingPairs.map((pair) => pair.open)).not.toContain("<");
    expect(config.surroundingPairs).toContainEqual(["<", ">"]);
  });

  it("does not close a quote typed inside a string or a comment", () => {
    const quote = config.autoClosingPairs.find((pair) => pair.open === '"');
    expect(quote).toEqual({
      open: '"',
      close: '"',
      notIn: ["string", "comment"],
    });
    // An apostrophe is far more often part of a word than the start of a string.
    expect(config.autoClosingPairs.map((pair) => pair.open)).not.toContain("'");
  });
});

describe("indentation", () => {
  it("indents after an opening tag, also one with a > in its arguments", () => {
    const lines = [
      "<VirtualHost *:80>",
      "  <Directory /srv/www>",
      "<IfVersion >= 2.4>",
      '<If "%{REQUEST_URI} =~ m#a>b#">',
      "<IfModule mod_ssl.c>  ",
    ];
    expect(lines.filter((line) => increase.test(line))).toEqual(lines);
  });

  it("does not indent after anything else", () => {
    const lines = [
      "</VirtualHost>",
      "ServerName www.example.com",
      "# <VirtualHost *:80>",
      "<VirtualHost *:80",
      "RewriteCond %{REQUEST_URI} <foo>",
    ];
    expect(lines.filter((line) => increase.test(line))).toEqual([]);
  });

  it("moves a closing tag back out", () => {
    const closing = ["</VirtualHost>", "    </IfVersion>", "</If>  "];
    expect(closing.filter((line) => decrease.test(line))).toEqual(closing);
    const others = ["<VirtualHost *:80>", "ServerName a", "# </If>"];
    expect(others.filter((line) => decrease.test(line))).toEqual([]);
  });

  it("keeps the indent of a continued statement and takes it back after it", () => {
    // Typing these six lines, the editor decides each indent after Enter.
    //   <IfVersion >= 2.4>
    //     ServerAlias a \
    //       b \
    //       c
    //     Listen 1
    //   </IfVersion>
    expect(enterAction("<IfVersion >= 2.4>", "")).toBeUndefined();
    expect(enterAction("  ServerAlias a \\", "<IfVersion >= 2.4>")).toBe(
      "indent",
    );
    expect(enterAction("    b \\", "  ServerAlias a \\")).toBe("none");
    expect(enterAction("    c", "    b \\")).toBe("outdent");
    expect(enterAction("  Listen 1", "    c")).toBeUndefined();
  });

  it("does not treat a backslash followed by a space as a continuation", () => {
    expect(enterAction("Define A b \\ ", "")).toBeUndefined();
  });
});

describe("folding", () => {
  it("folds from an opening tag to a closing tag", () => {
    expect(foldStart.test("<VirtualHost *:80>")).toBe(true);
    expect(foldStart.test("  <IfVersion >= 2.4>")).toBe(true);
    expect(foldEnd.test("  </IfVersion>")).toBe(true);
  });

  it("does not mix the two up, or fold at a tag in a comment or an argument", () => {
    expect(foldStart.test("</VirtualHost>")).toBe(false);
    expect(foldEnd.test("<VirtualHost *:80>")).toBe(false);
    expect(foldStart.test("# <VirtualHost *:80>")).toBe(false);
    expect(foldStart.test("RewriteCond %{REQUEST_URI} <foo")).toBe(false);
    expect(foldEnd.test("# </VirtualHost>")).toBe(false);
  });
});

describe("words", () => {
  it("takes a directive name as one word", () => {
    expect(words("ServerName")).toEqual(["ServerName"]);
    expect(words("  SSLCertificateFile x")).toEqual([
      "SSLCertificateFile",
      "x",
    ]);
  });

  it("takes a path, a host name and a header name as one word each", () => {
    expect(words("/usr/local/apache2/conf/httpd.conf")).toEqual([
      "/usr/local/apache2/conf/httpd.conf",
    ]);
    expect(words('Include "conf/extra/httpd-vhosts.conf"')).toEqual([
      "Include",
      "conf/extra/httpd-vhosts.conf",
    ]);
    expect(words("www.example.com mod_ssl.c X-Frame-Options")).toEqual([
      "www.example.com",
      "mod_ssl.c",
      "X-Frame-Options",
    ]);
  });

  it("leaves the punctuation around a word out of it", () => {
    expect(words("<VirtualHost *:80>")).toEqual(["VirtualHost", "80"]);
    expect(words("%{HTTP_HOST} ${PORT} $1")).toEqual([
      "HTTP_HOST",
      "PORT",
      "1",
    ]);
    expect(words("Options -Indexes +FollowSymLinks")).toEqual([
      "Options",
      "Indexes",
      "FollowSymLinks",
    ]);
    expect(words("env=!dontlog [R=301,L]")).toEqual([
      "env",
      "dontlog",
      "R",
      "301",
      "L",
    ]);
    expect(words("{{#each sites}}")).toEqual(["each", "sites"]);
  });

  it("never matches an empty word", () => {
    // The editor refuses a word pattern that can match nothing.
    expect(new RegExp(config.wordPattern).test("")).toBe(false);
    expect(words("  \t ")).toEqual([]);
  });
});
