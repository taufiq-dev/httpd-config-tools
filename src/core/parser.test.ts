import { describe, expect, it } from "vitest";
import type { Directive, Node, Range, Section } from "./ast.ts";
import { isConditional, isConditionalName, walk } from "./ast.ts";
import { parse, type ParseOptions } from "./parser.ts";
import { cpuMs } from "./testing/cpu-time.ts";

const directive = (node: Node | undefined): Directive => {
  if (node?.type !== "directive") throw new Error("not a directive");
  return node;
};
const section = (node: Node | undefined): Section => {
  if (node?.type !== "section") throw new Error("not a section");
  return node;
};
const values = (node: Directive | Section) => node.args.map((arg) => arg.value);

describe("directives", () => {
  it("splits a line into a name and arguments", () => {
    const doc = parse("ServerName  www.example.com\n");
    const node = directive(doc.nodes[0]);
    expect(node.name).toBe("ServerName");
    expect(values(node)).toEqual(["www.example.com"]);
    expect(node.rawArgs).toBe("www.example.com");
    expect(doc.problems).toEqual([]);
  });

  it("ignores leading and trailing whitespace", () => {
    const node = directive(parse("  \tListen 80  \t\n").nodes[0]);
    expect(node.name).toBe("Listen");
    expect(values(node)).toEqual(["80"]);
    expect(node.range.start.character).toBe(3);
    expect(node.range.end.character).toBe(12);
  });

  it("reads double and single quoted arguments, with escapes", () => {
    const node = directive(
      parse(`Header set X "a \\"b\\" c" 'd e' f\\g "h\\\\"\n`).nodes[0],
    );
    expect(values(node)).toEqual(["set", "X", 'a "b" c', "d e", "f\\g", "h\\"]);
    expect(node.args[2]!.quote).toBe('"');
    expect(node.args[3]!.quote).toBe("'");
    expect(node.args[4]!.quote).toBeNull();
  });

  it("keeps an escape that is not a quote or a backslash", () => {
    const node = directive(parse(`RewriteRule "^/a\\.b$" -\n`).nodes[0]);
    expect(values(node)).toEqual(["^/a\\.b$", "-"]);
  });

  it("treats a quote in the middle of a word as text", () => {
    const node = directive(parse(`SetEnv A b"c d"\n`).nodes[0]);
    expect(values(node)).toEqual(["A", 'b"c', 'd"']);
  });

  it("starts a new argument after a closing quote", () => {
    const node = directive(parse(`Foo "a"b\n`).nodes[0]);
    expect(values(node)).toEqual(["a", "b"]);
  });

  it("keeps an empty quoted argument", () => {
    const node = directive(parse(`Header set X ""\n`).nodes[0]);
    expect(values(node)).toEqual(["set", "X", ""]);
  });

  it("reports a quote that is never closed", () => {
    const doc = parse(`ErrorLog "logs/error.log\n`);
    expect(values(directive(doc.nodes[0]))).toEqual(["logs/error.log"]);
    expect(doc.problems.map((p) => p.code)).toEqual(["unclosed-quote"]);
  });

  it("does not treat # inside a line as a comment", () => {
    const node = directive(parse("ServerAdmin a # b\n").nodes[0]);
    expect(values(node)).toEqual(["a", "#", "b"]);
  });

  it("gives every argument its range in the text", () => {
    const text = `  Alias /a "/srv/a b"\n`;
    const node = directive(parse(text).nodes[0]);
    for (const arg of node.args) {
      expect(text.slice(arg.range.start.offset, arg.range.end.offset)).toBe(
        arg.raw,
      );
    }
    expect(node.args[1]!.raw).toBe('"/srv/a b"');
    expect(node.nameRange.start).toEqual({ line: 0, character: 2, offset: 2 });
  });
});

describe("comments and blank lines", () => {
  it("reads a comment at the start of a line, after any whitespace", () => {
    const doc = parse("# one\n   # two\n\nListen 80\n");
    expect(doc.nodes.map((n) => n.type)).toEqual([
      "comment",
      "comment",
      "directive",
    ]);
    expect(doc.lines.map((l) => l.kind)).toEqual([
      "comment",
      "comment",
      "blank",
      "directive",
      "blank",
    ]);
  });
});

describe("line continuation", () => {
  it("joins a line that ends in a backslash with the next", () => {
    const text = "Header set X \\\n    value\nListen 80\n";
    const doc = parse(text);
    const node = directive(doc.nodes[0]);
    expect(values(node)).toEqual(["set", "X", "value"]);
    expect(node.range.start.line).toBe(0);
    expect(node.range.end.line).toBe(1);
    expect(node.args[2]!.range.start).toEqual({
      line: 1,
      character: 4,
      offset: 19,
    });
    expect(doc.lines.map((l) => l.kind)).toEqual([
      "directive",
      "continuation",
      "directive",
      "blank",
    ]);
  });

  it("joins without adding a space", () => {
    const node = directive(parse("ServerName exam\\\nple.com\n").nodes[0]);
    expect(values(node)).toEqual(["example.com"]);
  });

  it("continues a comment too", () => {
    const doc = parse("# a \\\nListen 80\nListen 81\n");
    expect(doc.nodes.map((n) => n.type)).toEqual(["comment", "directive"]);
  });

  it("handles CRLF line endings", () => {
    const doc = parse("Listen 80\r\nHeader set X \\\r\n  y\r\n");
    expect(values(directive(doc.nodes[0]))).toEqual(["80"]);
    expect(values(directive(doc.nodes[1]))).toEqual(["set", "X", "y"]);
  });
});

describe("sections", () => {
  it("nests directives inside sections", () => {
    const doc = parse(
      [
        "<VirtualHost *:443>",
        "  ServerName a",
        '  <Directory "/srv/a b">',
        "    Options -Indexes",
        "  </Directory>",
        "</VirtualHost>",
        "",
      ].join("\n"),
    );
    expect(doc.problems).toEqual([]);
    const vhost = section(doc.nodes[0]);
    expect(vhost.name).toBe("VirtualHost");
    expect(values(vhost)).toEqual(["*:443"]);
    const dir = section(vhost.children[1]);
    expect(values(dir)).toEqual(["/srv/a b"]);
    expect(dir.parent).toBe(vhost);
    expect(directive(dir.children[0]).parent).toBe(dir);
    expect(vhost.range.end.line).toBe(5);
    expect(vhost.closeRange?.start.line).toBe(5);
    expect(doc.lines.map((l) => l.depth)).toEqual([0, 1, 1, 2, 1, 0, 0]);
    expect(doc.lines.map((l) => l.kind).slice(0, 6)).toEqual([
      "section-open",
      "directive",
      "section-open",
      "directive",
      "section-close",
      "section-close",
    ]);
  });

  it("reads a section without arguments", () => {
    const doc = parse("<RequireAll>\nRequire all granted\n</RequireAll>\n");
    const node = section(doc.nodes[0]);
    expect(node.name).toBe("RequireAll");
    expect(node.args).toEqual([]);
    expect(doc.problems).toEqual([]);
  });

  it("matches closing tags without regard to case", () => {
    expect(parse("<IfModule a>\n</ifmodule>\n").problems).toEqual([]);
  });

  it("keeps an expression with > in it as one argument", () => {
    const node = section(
      parse(`<If "%{REQUEST_URI} =~ m#^/a>b#">\n</If>\n`).nodes[0],
    );
    expect(values(node)).toEqual(["%{REQUEST_URI} =~ m#^/a>b#"]);
  });

  it("reports an opening tag without >", () => {
    const doc = parse("<Directory /srv\n</Directory>\n");
    expect(doc.problems.map((p) => p.code)).toEqual([
      "missing-closing-bracket",
    ]);
    expect(values(section(doc.nodes[0]))).toEqual(["/srv"]);
  });

  it("reports a section that is never closed", () => {
    const doc = parse("<VirtualHost *:80>\nServerName a\n");
    expect(doc.problems.map((p) => p.code)).toEqual(["unclosed-section"]);
    expect(doc.problems[0]!.range.start.line).toBe(0);
  });

  it("reports a closing tag with nothing open", () => {
    const doc = parse("</Directory>\nListen 80\n");
    expect(doc.problems.map((p) => p.code)).toEqual(["stray-closing-tag"]);
    expect(doc.nodes.map((n) => n.type)).toEqual(["directive"]);
  });

  it("reports the wrong closing tag and keeps the section open", () => {
    const doc = parse("<Directory /a>\n</Files>\n</Directory>\n");
    expect(doc.problems.map((p) => p.code)).toEqual(["mismatched-closing-tag"]);
    expect(doc.problems[0]!.message).toBe(
      "Expected </Directory> but saw </Files>.",
    );
  });

  it("ends the open section at a wrong closing tag when nothing else ends it", () => {
    const doc = parse(
      "<RequireAny>\nRequire ip 10.0.0.0/8\n</RequireAll>\n" +
        "<Files a.php>\nRequire all denied\n</Files>\n",
    );
    expect(doc.problems.map((p) => p.code)).toEqual(["mismatched-closing-tag"]);
    const [first, second] = doc.nodes.map((node) => section(node));
    expect([first!.name, second!.name]).toEqual(["RequireAny", "Files"]);
    expect(first!.children).toHaveLength(1);
    expect(first!.closeRange!.start.line).toBe(2);
    expect(second!.parent).toBeNull();
  });

  it("gives each closing tag to one section only when it looks for an end", () => {
    // The </RequireAny> at the end belongs to the second section.
    const doc = parse(
      "<RequireAny>\n</RequireAll>\n<RequireAny>\n</RequireAny>\n",
    );
    expect(doc.problems.map((p) => p.code)).toEqual(["mismatched-closing-tag"]);
    expect(doc.nodes).toHaveLength(2);
    // Here it does end the section, and the wrong tag is a line too many.
    const extra = parse(
      "<VirtualHost *:80>\n</Files>\nServerName a\n</VirtualHost>\n",
    );
    expect(extra.nodes).toHaveLength(1);
    expect(section(extra.nodes[0]).children).toHaveLength(1);
  });

  it("closes inner sections when an outer one is closed", () => {
    const doc = parse(
      "<VirtualHost *:80>\n<Directory /a>\n</VirtualHost>\nListen 80\n",
    );
    expect(doc.problems.map((p) => p.code)).toEqual(["unclosed-section"]);
    expect(doc.nodes.map((n) => n.type)).toEqual(["section", "directive"]);
  });
});

describe("template tags", () => {
  it("keeps a tag with spaces as part of one argument", () => {
    const node = directive(
      parse(
        `Header set Content-Security-Policy "{{safe csp}}"\nListen {{ port }}\n`,
      ).nodes[0],
    );
    expect(values(node)).toEqual([
      "set",
      "Content-Security-Policy",
      "{{safe csp}}",
    ]);
    expect(node.args[2]!.templated).toBe(true);
    expect(node.args[0]!.templated).toBe(false);
    const listen = directive(parse("Listen {{ port }}\n").nodes[0]);
    expect(values(listen)).toEqual(["{{ port }}"]);
  });

  it("reads tags in a section's arguments", () => {
    const doc = parse("<VirtualHost *:{{port}}>\n</VirtualHost>\n");
    expect(doc.problems).toEqual([]);
    expect(section(doc.nodes[0]).args[0]!.templated).toBe(true);
  });

  it("makes a line of only tags a template line, at the depth around it", () => {
    const doc = parse(
      [
        "<VirtualHost *:80>",
        "  {{#each aliases}}",
        "  ServerAlias {{this}}",
        "  {{/each}}",
        "  {{{{raw}}}}",
        "  {{this}}",
        "</VirtualHost>",
      ].join("\n"),
    );
    const vhost = section(doc.nodes[0]);
    expect(vhost.children.map((n) => n.type)).toEqual([
      "template",
      "directive",
      "template",
      "template",
      "template",
    ]);
    expect(doc.lines.map((l) => l.depth)).toEqual([0, 1, 1, 1, 1, 1, 0]);
    expect(doc.problems).toEqual([]);
  });

  it("sets block tags before a directive or comment aside", () => {
    const doc = parse(
      "{{#each paths}}{{#if @first}}# note\n{{/if}}RewriteCond %{REQUEST_URI} !^/a/\n",
    );
    expect(doc.nodes.map((n) => n.type)).toEqual(["comment", "directive"]);
    expect(doc.nodes[0]!.templatePrefix?.text).toBe(
      "{{#each paths}}{{#if @first}}",
    );
    const node = directive(doc.nodes[1]);
    expect(node.name).toBe("RewriteCond");
    expect(node.templatePrefix?.text).toBe("{{/if}}");
    expect(node.nameRange.start.character).toBe(7);
  });

  it("reads braces as plain text when templates are off", () => {
    const node = directive(
      parse("Listen {{ port }}\n", { templates: false }).nodes[0],
    );
    expect(values(node)).toEqual(["{{", "port", "}}"]);
  });

  it("ends a closing tag before block tags written right after it", () => {
    const text =
      "{{#each hosts}}<VirtualHost *:80>\nServerName {{name}}\n</VirtualHost>{{/each}}{{! done }}\n";
    const doc = parse(text);
    expect(doc.problems).toEqual([]);
    const vhost = section(doc.nodes[0]);
    expect(doc.nodes).toHaveLength(1);
    expect(vhost.templatePrefix?.text).toBe("{{#each hosts}}");
    expect(vhost.closeRange?.start).toMatchObject({ line: 2, character: 0 });
    expect(vhost.closeRange?.end).toMatchObject({ line: 2, character: 14 });
    expect(vhost.closeTrailing?.text).toBe("{{/each}}{{! done }}");
    expect(doc.lines.map((l) => l.kind)).toEqual([
      "section-open",
      "directive",
      "section-close",
      "blank",
    ]);
  });

  it("still reports a closing tag with other text glued to it", () => {
    const value = parse("<A>\n</A>{{name}}\n");
    expect(value.problems.map((p) => p.code)).toEqual([
      "missing-closing-bracket",
    ]);
    const mixed = parse("<A>\n</A>{{/if}}x\n");
    expect(mixed.problems.map((p) => p.code)).toEqual([
      "missing-closing-bracket",
    ]);
    const off = parse("<A>\n</A>{{/each}}\n", { templates: false });
    expect(off.problems.map((p) => p.code)).toEqual([
      "missing-closing-bracket",
    ]);
  });

  it("takes a conditional section's closing tag as alone on its line when only block tags follow", () => {
    for (const end of ["</IfModule>{{/if}}", "</IfModule> {{/if}} {{/each}}"]) {
      const doc = parse(`<IfModule ssl_module>\nSSLEngine on\n${end}\n`);
      expect(doc.problems).toEqual([]);
      expect(section(doc.nodes[0]).closeAcceptedWhen).toBeUndefined();
    }
    const text = parse("<IfModule ssl_module>\n</IfModule> {{/if}} note\n");
    expect(section(text.nodes[0]).closeAcceptedWhen).toBe("skipped");
    const off = parse("<IfModule ssl_module>\n</IfModule> {{/if}}\n", {
      templates: false,
    });
    expect(section(off.nodes[0]).closeAcceptedWhen).toBe("skipped");
  });

  it("does not end an opening tag at the > of a partial", () => {
    const doc = parse("<VirtualHost *:{{port}}>{{> common}}\n</VirtualHost>\n");
    expect(doc.problems).toEqual([]);
    const vhost = section(doc.nodes[0]);
    expect(vhost.rawArgs).toBe("*:{{port}}");
    expect(vhost.closingBracket?.start.character).toBe(23);
    expect(vhost.openTrailing?.text).toBe("{{> common}}");
    const inside = section(parse("<If {{> condition}}>\n</If>\n").nodes[0]);
    expect(inside.rawArgs).toBe("{{> condition}}");
  });
});

const kinds = (text: string) => parse(text).lines.map((l) => l.kind);

describe("template comments over several lines", () => {
  it("reads the lines of a {{!-- --}} comment as comment text", () => {
    const text = [
      "<VirtualHost *:80>",
      "  {{!-- The old setup:",
      "  ServerName old.example.com",
      "",
      "  </VirtualHost>",
      "  <Directory /srv/www>",
      "  --}}",
      "  ServerName www.example.com",
      "</VirtualHost>",
      "",
    ].join("\n");
    const doc = parse(text);
    expect(doc.problems).toEqual([]);
    expect(doc.nodes).toHaveLength(1);
    const vhost = section(doc.nodes[0]);
    expect(
      vhost.children.map((n) => (n.type === "template" ? n.comment : n.type)),
    ).toEqual([true, true, true, true, true, "directive"]);
    expect(vhost.children.map((n) => n.range.start.line)).toEqual([
      1, 2, 4, 5, 6, 7,
    ]);
    expect(vhost.children[1]).toMatchObject({
      type: "template",
      text: "ServerName old.example.com",
    });
    expect(kinds(text)).toEqual([
      "section-open",
      "template",
      "template",
      "blank",
      "template",
      "template",
      "template",
      "directive",
      "section-close",
      "blank",
    ]);
    expect(doc.lines.map((l) => l.depth)).toEqual([
      0, 1, 1, 1, 1, 1, 1, 1, 0, 0,
    ]);
  });

  it("reads the short form {{! }} the same way, up to the first }}", () => {
    const doc = parse("{{! one\nServerName a }} Listen 80\nListen 81\n");
    expect(doc.problems).toEqual([]);
    expect(doc.nodes.map((n) => n.type)).toEqual([
      "template",
      "directive",
      "directive",
    ]);
    const listen = directive(doc.nodes[1]);
    expect(listen.templatePrefix?.text).toBe("ServerName a }}");
    expect(values(listen)).toEqual(["80"]);
    expect(listen.nameRange.start).toMatchObject({ line: 1, character: 16 });
  });

  it("lets }} stand inside a {{!-- --}} comment", () => {
    const doc = parse(
      "{{!-- {{name}} is filled in\nlater }} --}}{{#if a}}Listen 80\n{{!-- a }} b --}}Listen 81\nHeader set X {{!-- a }} b --}}\n",
    );
    expect(doc.problems).toEqual([]);
    expect(doc.nodes.map((n) => n.type)).toEqual([
      "template",
      "directive",
      "directive",
      "directive",
    ]);
    expect(doc.nodes[1]!.templatePrefix?.text).toBe("later }} --}}{{#if a}}");
    expect(doc.nodes[2]!.templatePrefix?.text).toBe("{{!-- a }} b --}}");
    expect(values(directive(doc.nodes[3]))).toEqual([
      "set",
      "X",
      "{{!-- a }} b --}}",
    ]);
  });

  it("cuts a statement where a comment starts that ends on a later line", () => {
    const doc = parse(
      'Header set X "{{!-- one line --}}" {{!-- more\nUnknownWord here\n--~}}\nListen 80\n',
    );
    expect(doc.problems).toEqual([]);
    const header = directive(doc.nodes[0]);
    expect(values(header)).toEqual(["set", "X", "{{!-- one line --}}"]);
    expect(header.range.end).toMatchObject({ line: 0, character: 34 });
    expect(doc.nodes.slice(1).map((n) => n.type)).toEqual([
      "template",
      "template",
      "directive",
    ]);
    expect(doc.nodes[2]).toMatchObject({ text: "--~}}", comment: true });
  });

  it("joins lines inside a comment as everywhere else", () => {
    const text = "{{!--\nServerName a \\\n  b --}}\nListen 80\n";
    const doc = parse(text);
    expect(kinds(text)).toEqual([
      "template",
      "template",
      "continuation",
      "directive",
      "blank",
    ]);
    expect(doc.nodes.map((n) => n.type)).toEqual([
      "template",
      "template",
      "directive",
    ]);
  });

  it("does not take a comment with no end as a comment", () => {
    const doc = parse("{{!-- never closed\nListen 80\nListen {{port}}\n");
    expect(doc.nodes.map((n) => n.type)).toEqual([
      "template",
      "directive",
      "directive",
    ]);
    expect(doc.nodes[0]).not.toHaveProperty("comment");
    // The short form needs "}}" on a later line; the one on its own line
    // ended it already.
    const short = parse("Listen 80 {{! a }}\nListen 81\n{{! b\nListen 82\n");
    expect(short.nodes.map((n) => n.type)).toEqual([
      "directive",
      "directive",
      "template",
      "directive",
    ]);
  });

  it("reads the same text as statements when templates are off", () => {
    const doc = parse("{{!-- note\nListen 80\n--}}\n", { templates: false });
    expect(doc.nodes.map((n) => n.type)).toEqual([
      "directive",
      "directive",
      "directive",
    ]);
  });

  it("stays quick with many comment starts that never end", () => {
    const text = "Listen 80 {{!-- a\n".repeat(20000);
    const started = cpuMs();
    const doc = parse(text);
    expect(doc.nodes).toHaveLength(20000);
    expect(cpuMs() - started).toBeLessThan(2000);
  });
});

describe("robustness", () => {
  it("parses an empty text", () => {
    const doc = parse("");
    expect(doc.nodes).toEqual([]);
    expect(doc.lines).toEqual([{ kind: "blank", depth: 0 }]);
  });

  it("parses a last line with no newline", () => {
    expect(directive(parse("Listen 80").nodes[0]).name).toBe("Listen");
  });

  it("has one line entry per line of text", () => {
    const text = "<A>\n\n# c\nB \\\n c\n</A>";
    expect(parse(text).lines).toHaveLength(text.split("\n").length);
  });
});

/** The codes of the problems a text has. */
const codes = (text: string): string[] =>
  parse(text).problems.map((problem) => problem.code);

/** The codes of the problems when a `<Location>` section ends with this line. */
const closed = (close: string): string[] => codes(`<Location /a>\n${close}\n`);

/** The text a range covers. */
const textAt = (text: string, range: Range | undefined): string | undefined =>
  range && text.slice(range.start.offset, range.end.offset);

describe("what httpd reads that an editor would not guess", () => {
  it("joins a line to the next when the backslash is doubled and a line is empty", () => {
    const text = "SetEnv A x\\\\\n\ny\nSetEnv B z\n";
    const doc = parse(text);
    const node = directive(doc.nodes[0]);
    expect(values(node)).toEqual(["A", "xy"]);
    expect(node.continuations?.map((range) => range.start.offset)).toEqual([
      11, 10,
    ]);
    expect(doc.lines.map((line) => line.kind)).toEqual([
      "directive",
      "continuation",
      "continuation",
      "directive",
      "blank",
    ]);
  });

  it("does not join after a backslash that whitespace follows", () => {
    const text = "SetEnv A b\\ \nSetEnv C d\n";
    const doc = parse(text);
    const node = directive(doc.nodes[0]);
    expect(values(node)).toEqual(["A", "b\\"]);
    expect(node.continuations).toBeUndefined();
    expect(textAt(text, node.brokenContinuation)).toBe("\\");
    expect(node.brokenContinuation?.start.character).toBe(10);
    expect(doc.nodes).toHaveLength(2);
  });

  it("keeps a backslash at the very end of the text", () => {
    expect(values(directive(parse("SetEnv A b\\").nodes[0]))).toEqual([
      "A",
      "b\\",
    ]);
  });

  it("records a comment that takes the next line with it", () => {
    const doc = parse("# note \\\nListen 80\nListen 81\n");
    expect(doc.nodes).toHaveLength(2);
    expect(doc.nodes[0]!.type).toBe("comment");
    expect(doc.nodes[0]!.continuations).toHaveLength(1);
  });

  it("reads a lone carriage return, a vertical tab and a form feed as spaces", () => {
    const node = directive(parse("SetEnv\rA\x0b\x0cb\n").nodes[0]);
    expect(values(node)).toEqual(["A", "b"]);
  });

  it("does not read a no-break space as a space", () => {
    expect(directive(parse("SetEnv\u00a0A b\n").nodes[0]).name).toBe(
      "SetEnv\u00a0A",
    );
  });

  it("drops what follows a NUL on its line, the continuation included", () => {
    const doc = parse("SetEnv A b\0 junk \\\nSetEnv C d\n");
    expect(values(directive(doc.nodes[0]))).toEqual(["A", "b"]);
    expect(values(directive(doc.nodes[1]))).toEqual(["C", "d"]);
  });

  it("records the first NUL of every line that has one", () => {
    const doc = parse("SetEnv A b\0 x\0 y\nListen 80\n\0\n  \0SetEnv C d");
    expect(doc.nulCharacters).toEqual([
      {
        start: { line: 0, character: 10, offset: 10 },
        end: { line: 0, character: 11, offset: 11 },
      },
      {
        start: { line: 2, character: 0, offset: 27 },
        end: { line: 2, character: 1, offset: 28 },
      },
      {
        start: { line: 3, character: 2, offset: 31 },
        end: { line: 3, character: 3, offset: 32 },
      },
    ]);
    expect(doc.nodes).toHaveLength(2);
    expect(doc.lines.map((l) => l.kind)).toEqual([
      "directive",
      "directive",
      "blank",
      "blank",
    ]);
    expect(parse("Listen 80\n")).not.toHaveProperty("nulCharacters");
  });

  it("keeps a byte order mark in the first word and records it", () => {
    const doc = parse("\ufeffListen 80\n");
    expect(directive(doc.nodes[0]).name).toBe("\ufeffListen");
    expect(doc.bom).toEqual({
      start: { line: 0, character: 0, offset: 0 },
      end: { line: 0, character: 1, offset: 1 },
    });
    expect(parse("Listen 80\n").bom).toBeUndefined();
  });

  it("takes quotes off the first word", () => {
    const doc = parse('"Listen" 80\n\'<Location\' /a>\n"</Location>"\n');
    expect(directive(doc.nodes[0]).name).toBe("Listen");
    expect(textAt(doc.text, directive(doc.nodes[0]).nameRange)).toBe(
      '"Listen"',
    );
    const location = section(doc.nodes[1]);
    expect(location.name).toBe("Location");
    expect(location.closeRange).not.toBeNull();
    expect(doc.problems).toEqual([]);
  });

  it("ignores a line whose first word is empty", () => {
    const doc = parse('"" Listen 80\nListen 81\n');
    expect(doc.nodes).toHaveLength(1);
    expect(doc.ignoredLines).toHaveLength(1);
    expect(textAt(doc.text, doc.ignoredLines?.[0])).toBe('"" Listen 80');
    expect(doc.lines[0]).toEqual({ kind: "directive", depth: 0 });
    expect(doc.problems).toEqual([]);
  });

  it("drops one > from the end of a directive's name", () => {
    const text = "Listen> 80\nListen>> 81\na/b> c\n>\n";
    const doc = parse(text);
    const first = directive(doc.nodes[0]);
    expect(first.name).toBe("Listen");
    expect(textAt(text, first.nameBracket)).toBe(">");
    expect(first.nameBracket?.start.character).toBe(6);
    expect(textAt(text, first.nameRange)).toBe("Listen");
    expect(directive(doc.nodes[1]).name).toBe("Listen>");
    // Not when the second character is a slash.
    expect(directive(doc.nodes[2]).name).toBe("a/b>");
    expect(directive(doc.nodes[2]).nameBracket).toBeUndefined();
    expect(directive(doc.nodes[3]).name).toBe("");
  });

  it("records an argument that looks like a comment", () => {
    const node = directive(parse("Listen 80 # the port\n").nodes[0]);
    expect(values(node)).toEqual(["80", "#", "the", "port"]);
    expect(node.hashArgIndex).toBe(1);
    expect(directive(parse('Listen 80 "#"\n').nodes[0]).hashArgIndex).toBe(
      undefined,
    );
  });

  it("records references to variables and does not fill them in", () => {
    const doc = parse(
      "Define ROOT /srv/www\n<Directory ${ROOT}/a>\n${D} x${A}${B} y\n</Directory>\nListen ${\n",
    );
    const directory = section(doc.nodes[1]);
    expect(values(directory)).toEqual(["${ROOT}/a"]);
    expect(directory.args[0]!.variables).toEqual(["ROOT"]);
    const inner = directive(directory.children[0]);
    expect(inner.name).toBe("${D}");
    expect(inner.nameVariables).toEqual(["D"]);
    expect(inner.args[0]!.variables).toEqual(["A", "B"]);
    expect(inner.args[1]!.variables).toBeUndefined();
    expect(directive(doc.nodes[2]).args[0]!.variables).toBeUndefined();
    expect(doc.problems).toEqual([]);
  });

  it("lets a variable bring a tag's name or its >", () => {
    const text = "<${KIND} /a>\n</Location>\n<Location ${REST}\n</Location>\n";
    expect(parse(text).problems).toEqual([]);
  });
});

describe("opening and closing tags, as httpd reads them", () => {
  it("ends an opening tag at the last > of the line", () => {
    const text = "<Directory /a> # note\nListen 80\n</Directory> done\n";
    const doc = parse(text);
    const node = section(doc.nodes[0]);
    expect(values(node)).toEqual(["/a"]);
    expect(textAt(text, node.closingBracket)).toBe(">");
    expect(node.closingBracket?.start.character).toBe(13);
    expect(node.openTrailing?.text).toBe("# note");
    expect(textAt(text, node.openTrailing?.range)).toBe("# note");
    expect(node.closeTrailing?.text).toBe("done");
    expect(textAt(text, node.closeRange ?? undefined)).toBe("</Directory>");
    expect(node.children).toHaveLength(1);
    expect(doc.problems).toEqual([]);
  });

  it("takes text with a > after the tag into the arguments", () => {
    const node = section(parse("<Location /a> <Location /b>\n").nodes[0]);
    expect(values(node)).toEqual(["/a>", "<Location", "/b"]);
    expect(node.openTrailing).toBeUndefined();
  });

  it("reads a name that is glued to its >", () => {
    const text = "<Limit> GET POST>\n</Limit>\n";
    const doc = parse(text);
    const node = section(doc.nodes[0]);
    expect(node.name).toBe("Limit");
    expect(textAt(text, node.nameBracket)).toBe(">");
    expect(node.nameBracket?.start.character).toBe(6);
    expect(values(node)).toEqual(["GET", "POST"]);
    expect(doc.problems).toEqual([]);
    // Without the space the ">" is in the middle of the name.
    expect(section(parse("<Limit>GET POST>\n").nodes[0]).name).toBe(
      "Limit>GET",
    );
  });

  it("accepts a tag that is a name alone without its >", () => {
    const doc = parse("<Else\nListen 80\n</Else>\n");
    expect(section(doc.nodes[0]).name).toBe("Else");
    expect(section(doc.nodes[0]).closingBracket).toBeUndefined();
    expect(doc.problems).toEqual([]);
  });

  it("reports a section with an empty name", () => {
    expect(codes("< Location /a>\n</>\n")).toEqual(["empty-section-name"]);
    expect(codes("<>\n</>\n")).toEqual(["empty-section-name"]);
  });

  it("wants a closing tag to be one word that ends in >", () => {
    expect(closed("</Location>")).toEqual([]);
    expect(closed("  </location>  ")).toEqual([]);
    expect(closed("</Location> and more")).toEqual([]);
    expect(closed("</Location >")).toEqual(["missing-closing-bracket"]);
    expect(closed("</Location")).toEqual(["missing-closing-bracket"]);
    expect(closed("</Location>>")).toEqual(["mismatched-closing-tag"]);
  });

  it("uses mod_version's own rule for the > of <IfVersion>", () => {
    const first = (text: string) => section(parse(text).nodes[0]);
    expect(values(first("<IfVersion >= 2.4>\n</IfVersion>\n"))).toEqual([
      ">=",
      "2.4",
    ]);
    expect(values(first("<IfVersion < 2.5 >\n</IfVersion>\n"))).toEqual([
      "<",
      "2.5",
    ]);
    const junk = first("<IfVersion >= 2.4> junk\n</IfVersion>\n");
    expect(junk.openTrailing?.text).toBe("junk");
    const broken = parse("<IfVersion >= 2.4\n</IfVersion>\n");
    expect(values(section(broken.nodes[0]))).toEqual([">=", "2.4"]);
    expect(broken.problems.map((problem) => problem.code)).toEqual([
      "missing-closing-bracket",
    ]);
  });
});

describe("conditional sections", () => {
  it("keeps one tree, with the conditional section as a node", () => {
    const doc = parse(
      "<Directory /a>\n<IfModule mod_x.c>\nListen 80\n</IfModule>\n</Directory>\n",
    );
    const inner = section(section(doc.nodes[0]).children[0]);
    expect(inner.name).toBe("IfModule");
    expect(isConditional(inner)).toBe(true);
    expect(isConditional(section(doc.nodes[0]))).toBe(false);
    expect(isConditionalName("ifdefine")).toBe(true);
    expect(isConditionalName("if")).toBe(false);
  });

  it("does not report a conditional section that the text leaves open", () => {
    const doc = parse("<IfModule mod_x.c>\n<Directory /a>\nListen 80\n");
    expect(doc.problems).toEqual([]);
    const outer = section(doc.nodes[0]);
    expect(outer.closeRange).toBeNull();
    expect(outer.closeAcceptedWhen).toBe("kept");
    expect(section(outer.children[0]).closeAcceptedWhen).toBe("kept");
  });

  it("still reports a section around an open conditional section", () => {
    expect(codes("<Directory /a>\n<IfModule mod_x.c>\nListen 80\n")).toEqual([
      "unclosed-section",
    ]);
  });

  it("records a closing tag that httpd takes only when it skips the body", () => {
    for (const close of ["</IfModule> junk", '"</IfModule>"']) {
      const doc = parse(`<IfModule mod_x.c>\nListen 80\n${close}\n`);
      expect(doc.problems).toEqual([]);
      expect(section(doc.nodes[0]).closeAcceptedWhen).toBe("skipped");
    }
    const plain = parse("<IfModule mod_x.c>\nListen 80\n  </IfModule>  \n");
    expect(section(plain.nodes[0]).closeAcceptedWhen).toBeUndefined();
  });

  it("reports what httpd refuses whether it keeps the body or skips it", () => {
    expect(codes("<IfModule mod_x.c>\nListen 80\n</IfModule\n")).toEqual([
      "missing-closing-bracket",
    ]);
    expect(codes("<IfModule mod_x.c>\n</IfDefine>\n")).toEqual([
      "mismatched-closing-tag",
    ]);
    expect(codes("<IfModule mod_x.c>\n<Directory /a>\n</IfModule>\n")).toEqual([
      "unclosed-section",
    ]);
    expect(codes("<IfModule mod_x.c>\n</IfModule>\n</IfModule>\n")).toEqual([
      "stray-closing-tag",
    ]);
  });

  it("asks nothing of an opening tag inside a conditional section", () => {
    expect(
      codes("<IfModule mod_x.c>\n<Directory /a\n</Directory>\n</IfModule>\n"),
    ).toEqual([]);
    expect(codes("<IfModule mod_x.c>\n< a>\n</>\n</IfModule>\n")).toEqual([]);
  });
});

describe("bodies that are not configuration", () => {
  it("keeps the body of a macro as a tree and asks nothing of its tags", () => {
    const doc = parse(
      "<Macro Site $name>\n<VirtualHost *:80>\nServerName $name\n</Macro>\nUse Site www.example.com\n</VirtualHost>\n",
    );
    const macro = section(doc.nodes[0]);
    expect(macro.name).toBe("Macro");
    expect(section(macro.children[0]).name).toBe("VirtualHost");
    // The macro leaves a section open for the text after "Use".
    expect(doc.problems).toEqual([]);
  });

  it("still checks the text when no macro changes the nesting", () => {
    const doc = parse(
      "<Macro Site $name>\nServerName $name\n</Macro>\nUse Site a\n</VirtualHost>\n",
    );
    expect(doc.problems.map((problem) => problem.code)).toEqual([
      "stray-closing-tag",
    ]);
  });

  it("keeps the lines of a <Perl> section as code", () => {
    const doc = parse(
      "<Perl>\n# </Directory>\nmy $x = '<Location>';\n</perl>\n</Perl>\nListen 80\n",
    );
    const perl = section(doc.nodes[0]);
    expect(perl.children.map((node) => node.type)).toEqual([
      "template",
      "template",
      "template",
    ]);
    const line = perl.children[0]!;
    expect(line.type === "template" && line.code).toBe(true);
    expect(line.type === "template" && line.text).toBe("# </Directory>");
    expect(perl.closeRange).not.toBeNull();
    expect(doc.nodes).toHaveLength(2);
    expect(doc.problems).toEqual([]);
  });

  it("keeps the lines of a mod_lua block as code", () => {
    const doc = parse(
      "<LuaHookFixups early>\nif x < 1 then return end\n</LuaHookFixups>\nListen 80\n",
    );
    const block = section(doc.nodes[0]);
    expect(values(block)).toEqual(["early"]);
    expect(block.children).toHaveLength(1);
    expect(doc.nodes).toHaveLength(2);
    expect(doc.problems).toEqual([]);
  });

  it("hides the lines between =pod and =cut, and those after __END__", () => {
    const doc = parse(
      "=pod\n</Directory>\n=cut\nListen 80\n__END__\n</Directory>\n",
    );
    expect(
      doc.nodes.map((node) =>
        node.type === "directive" ? node.name : node.type,
      ),
    ).toEqual(["=pod", "template", "=cut", "Listen", "__END__", "template"]);
    expect(doc.problems).toEqual([]);
  });

  it("reads template tags as plain text when templates are off", () => {
    const doc = parse("{{#each hosts}}\nListen {{port}}\n{{/each}}\n", {
      templates: false,
    });
    expect(doc.nodes.map((node) => node.type)).toEqual([
      "directive",
      "directive",
      "directive",
    ]);
    expect(directive(doc.nodes[0]).name).toBe("{{#each");
    expect(directive(doc.nodes[2]).name).toBe("{{/each}}");
  });
});

/** Each template comment of several lines, as its whole text and the text of the mark that ends it. */
const comments = (text: string, options?: ParseOptions) =>
  parse(text, options).templateComments?.map((comment) => [
    textAt(text, comment.range),
    textAt(text, comment.endRange),
  ]);

describe("where the template comments of several lines are", () => {
  it("gives each comment from its {{ to the end of the mark that ends it", () => {
    const text = [
      "<VirtualHost *:80>",
      "  {{#if a}}{{!-- one",
      "      two",
      "  --}}",
      "  Listen 80 {{~! short",
      "  }} Listen 81",
      "  {{!-- three",
      "  four --~}}{{/if}}",
      "</VirtualHost>",
      "",
    ].join("\n");
    const doc = parse(text);
    expect(comments(text)).toEqual([
      ["{{!-- one\n      two\n  --}}", "--}}"],
      ["{{~! short\n  }}", "}}"],
      ["{{!-- three\n  four --~}}", "--~}}"],
    ]);
    expect(
      doc.templateComments!.map(({ range, endRange }) => [
        range.start.line,
        range.start.character,
        range.end.line,
        range.end.character,
        endRange.start.line,
        endRange.start.character,
      ]),
    ).toEqual([
      [1, 11, 3, 6, 3, 2],
      [4, 12, 5, 4, 5, 2],
      [6, 2, 7, 12, 7, 7],
    ]);
  });

  it("leaves the field out when there is none", () => {
    for (const text of [
      "Listen 80\n",
      "{{!-- on one line --}}\nListen {{port}} {{! short }}\n",
      "{{!-- never closed\nListen 80\n",
    ]) {
      expect(parse(text)).not.toHaveProperty("templateComments");
    }
    expect(parse("{{!-- a\nb --}}\n", { templates: false })).not.toHaveProperty(
      "templateComments",
    );
  });

  it("gives positions in the text when a backslash joins lines inside the comment", () => {
    const text = "{{!-- a \\\n b\n c \\\n d --}} Listen 80\n";
    const doc = parse(text);
    expect(comments(text)).toEqual([
      ["{{!-- a \\\n b\n c \\\n d --}}", "--}}"],
    ]);
    expect(doc.templateComments![0]!.endRange.start).toEqual({
      line: 3,
      character: 3,
      offset: text.indexOf("--}}"),
    });
  });

  it("ends a comment at the end of the text when its mark is never read", () => {
    // The mark is seen ahead, behind a NUL character, where no line holds it.
    const text = "{{!-- a\nb\n\0 --}}\nc\n";
    const doc = parse(text);
    expect(comments(text)).toEqual([["{{!-- a\nb\n\0 --}}\nc", ""]]);
    expect(doc.nodes.map((n) => n.type === "template" && n.comment)).toEqual([
      true,
      true,
      true,
    ]);
  });
});

describe("walk", () => {
  /** The same order, worked out with a function that calls itself. */
  const inOrder = (nodes: readonly Node[], into: Node[] = []): Node[] => {
    for (const node of nodes) {
      into.push(node);
      if (node.type === "section") inOrder(node.children, into);
    }
    return into;
  };

  it("gives every node, parents before children, in the order written", () => {
    const text = [
      "# one",
      "<A>",
      "  x 1",
      "  <B>",
      "    <C>",
      "    </C>",
      "    y 2",
      "  </B>",
      "  <D>",
      "  </D>",
      "  {{#if a}}",
      "  z 3",
      "</A>",
      "<E>",
      "</E>",
      "w 4",
      "",
    ].join("\n");
    const doc = parse(text);
    const walked = [...walk(doc.nodes)];
    expect(
      walked.map((node) =>
        node.type === "directive" || node.type === "section"
          ? node.name
          : node.type,
      ),
    ).toEqual([
      "comment",
      "A",
      "x",
      "B",
      "C",
      "y",
      "D",
      "template",
      "z",
      "E",
      "w",
    ]);
    expect(walked).toEqual(inOrder(doc.nodes));
    expect([...walk([])]).toEqual([]);
    expect([...walk(section(doc.nodes[1]).children)]).toHaveLength(7);
  });

  it("can be stopped early and started again", () => {
    const doc = parse("<A>\n<B>\nx 1\n</B>\n</A>\ny 2\n");
    const seen: string[] = [];
    for (const node of walk(doc.nodes)) {
      seen.push(node.type);
      if (seen.length === 2) break;
    }
    expect(seen).toEqual(["section", "section"]);
    expect([...walk(doc.nodes)]).toHaveLength(4);
  });

  it("sees children that are added to a section while it is being read", () => {
    const doc = parse("<A>\n</A>\n<B>\n</B>\n");
    const [a, b] = [section(doc.nodes[0]), section(doc.nodes[1])];
    const extra = directive(parse("x 1\n").nodes[0]);
    const seen: Node[] = [];
    for (const node of walk(doc.nodes)) {
      seen.push(node);
      if (node === a) a.children.push(extra);
    }
    expect(seen).toEqual([a, extra, b]);
  });

  it("walks a file nested tens of thousands of sections deep", () => {
    // A walk that calls itself once per level runs out of stack long before
    // this depth, and pays for every level at every node on the way there.
    const depth = 50000;
    const doc = parse("<A>\nx 1\n".repeat(depth) + "</A>\n".repeat(depth));
    expect(doc.problems).toEqual([]);
    let count = 0;
    let deepest: Node | undefined;
    const started = cpuMs();
    for (const node of walk(doc.nodes)) {
      count++;
      deepest = node;
    }
    expect(cpuMs() - started).toBeLessThan(2000);
    expect(count).toBe(2 * depth);
    expect(directive(deepest).name).toBe("x");
    let levels = 0;
    for (let parent = deepest!.parent; parent; parent = parent.parent) levels++;
    expect(levels).toBe(depth);
  });
});

/** The arguments of the first directive of a template. */
const templateArgs = (text: string) => {
  const [node] = parse(text, { templates: true }).nodes;
  return node?.type === "directive" ? node.args : [];
};

describe("lines made to be slow", () => {
  // Each of these took from several seconds to a minute when the reader went
  // over the rest of the line again for every tag, word or joined line.
  const braces = "{{".repeat(120_000);
  it.each([
    ["opening braces in quotes", `Header set X-A "${braces}"\n`],
    ["opening braces without quotes", `Header set X-A ${braces}\n`],
    [
      "openings of long comments",
      `Header set X-A ${"{{!--".repeat(100_000)}\n`,
    ],
    ["variables", `ProxyPass ${"${a} ".repeat(180_000)}\n`],
    ["joined lines", `${"a\\\n".repeat(300_000)}\n`],
    ["wrong closing tags", `<A>\n${"</B>\n".repeat(150_000)}</A>\n`],
  ])("reads very many %s in little time", (_name, text) => {
    const started = cpuMs();
    parse(text, { templates: true });
    expect(cpuMs() - started).toBeLessThan(1500);
  });

  it("still finds the tags after an opening that is never closed", () => {
    // "{{{" has no "}}}" on the line, so the tag is the "{{ ... }}" in it.
    expect(
      templateArgs("X {{{a b}} {{ c d }} e\n").map((arg) => arg.raw),
    ).toEqual(["{{{a b}}", "{{ c d }}", "e"]);
    expect(
      templateArgs("X ${A} b${C}c d ${E}${F}\n").map((arg) => arg.variables),
    ).toEqual([["A"], ["C"], undefined, ["E", "F"]]);
  });
});
