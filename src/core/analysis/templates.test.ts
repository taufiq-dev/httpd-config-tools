import { describe, expect, it } from "vitest";
import type { TemplateLine } from "../ast.ts";
import { parse } from "../parser.ts";
import {
  templateLineKind,
  templateTagKind,
  templateTags,
} from "./templates.ts";
import { analyze } from "./index.ts";
import { build, conf, testCatalog } from "./test-support.ts";

describe("templateTags", () => {
  it("lists the tags of a text in order", () => {
    expect(templateTags("a {{x}} b {{#if y}}c{{/if}} {{!-- n }} --}}")).toEqual(
      ["{{x}}", "{{#if y}}", "{{/if}}", "{{!-- n }} --}}"],
    );
    expect(templateTags("no tags")).toEqual([]);
  });
});

describe("templateTagKind", () => {
  it.each([
    ["{{#if tls}}", "block"],
    ["{{/if}}", "block"],
    ["{{^tls}}", "block"],
    ["{{else}}", "block"],
    ["{{else if x}}", "block"],
    ["{{~#each hosts~}}", "block"],
    ["{{{{raw}}}}", "block"],
    ["{{! note }}", "comment"],
    ["{{!-- note --}}", "comment"],
    ["{{~! note }}", "comment"],
    ["{{name}}", "content"],
    ["{{{name}}}", "content"],
    ["{{> partial}}", "content"],
    ["{{elsewhere}}", "content"],
  ] as const)("%s is %s", (tag, kind) => {
    expect(templateTagKind(tag)).toBe(kind);
  });
});

/** The template lines of a text, with the kind of each. */
const lineKinds = (...lines: string[]): [string, string][] =>
  parse(conf(...lines))
    .nodes.filter((node): node is TemplateLine => node.type === "template")
    .map((line) => [line.text.trim(), templateLineKind(line)]);

describe("templateLineKind", () => {
  it("is content as soon as one tag is filled with text", () => {
    expect(
      lineKinds("{{#if a}}", "{{#if a}} {{> part}}", "{{! n }}", "{{extra}}"),
    ).toEqual([
      ["{{#if a}}", "block"],
      ["{{#if a}} {{> part}}", "content"],
      ["{{! n }}", "comment"],
      ["{{extra}}", "content"],
    ]);
  });

  it("takes the lines of a comment over several lines as comment", () => {
    expect(
      lineKinds(
        "{{!-- a note",
        "Listen {{port}}",
        "{{#each hosts}}",
        "the end --}}",
      ),
    ).toEqual([
      ["{{!-- a note", "comment"],
      ["Listen {{port}}", "comment"],
      ["{{#each hosts}}", "comment"],
      ["the end --}}", "comment"],
    ]);
  });

  it("still sees block tags before the start and after the end of such a comment", () => {
    expect(
      lineKinds("{{#if a}} {{!-- a note", "more", "the end --}} {{/if}}"),
    ).toEqual([
      ["{{#if a}} {{!-- a note", "block"],
      ["more", "comment"],
      ["the end --}} {{/if}}", "block"],
    ]);
  });

  it("is code for a line of a Lua block", () => {
    const { document, s } = build(
      conf("<LuaHookFixups>", "  return {{1}}", "</LuaHookFixups>"),
    );
    const line = s("LuaHookFixups").children[0]!;
    expect(document.nodes).toHaveLength(1);
    expect(line.type).toBe("template");
    expect(templateLineKind(line as TemplateLine)).toBe("code");
  });
});

describe("template facts of a file", () => {
  it("has nothing to say about a file without tags", () => {
    const { model, d } = build(conf("Listen 80", "Listen 81"));
    expect(model.templates).toMatchObject({
      any: false,
      marks: [],
      hasContentLine: false,
      hasPartial: false,
    });
    expect(model.templates.separated(d("Listen", 0), d("Listen", 1))).toBe(
      false,
    );
    expect(model.templates.span(d("Listen", 0))).toBe(
      model.templates.span(d("Listen", 1)),
    );
  });

  it("separates two lines with a block tag between them", () => {
    const { model, d } = build(
      conf(
        "Listen 80",
        "Listen 81",
        "{{#if tls}}",
        "Listen 443",
        "{{/if}}",
        "Listen 8080",
      ),
    );
    const { templates } = model;
    const [a, b, c, e] = [0, 1, 2, 3].map((nth) => d("Listen", nth));
    expect(templates.any).toBe(true);
    expect(templates.marks.map((mark) => mark.kind)).toEqual([
      "block",
      "block",
    ]);
    expect(templates.separated(a!, b!)).toBe(false);
    expect(templates.separated(a!, c!)).toBe(true);
    expect(templates.separated(c!, a!)).toBe(true);
    expect(templates.separated(c!, e!)).toBe(true);
    expect(templates.separatedByBlock(a!, c!)).toBe(true);
    expect(templates.span(a!)).toBe(templates.span(b!));
    expect(new Set([a, c, e].map((node) => templates.span(node!))).size).toBe(
      3,
    );
  });

  it("does not separate on a comment tag", () => {
    const { model, d } = build(
      conf(
        "Listen 80",
        "{{! the TLS port }}",
        "{{!-- two",
        "lines --}}",
        "Listen 443",
      ),
    );
    expect(model.templates.any).toBe(true);
    expect(model.templates.marks).toEqual([]);
    expect(model.templates.separated(d("Listen", 0), d("Listen", 1))).toBe(
      false,
    );
  });

  it("tells a filled-in line from a block tag", () => {
    const { model, d } = build(
      conf("Listen 80", "{{> more_ports}}", "Listen 443"),
    );
    const { templates } = model;
    expect(templates.hasContentLine).toBe(true);
    expect(templates.hasPartial).toBe(true);
    expect(templates.marks.map((mark) => mark.kind)).toEqual(["content"]);
    expect(templates.separated(d("Listen", 0), d("Listen", 1))).toBe(true);
    expect(templates.separatedByBlock(d("Listen", 0), d("Listen", 1))).toBe(
      false,
    );
  });

  it("counts block tags written in front of a statement", () => {
    const { model, d } = build(
      conf("Listen 80", "{{#if tls}}Listen 443", "{{/if}}", "Listen 8080"),
    );
    const { templates } = model;
    expect(templates.marks[0]).toMatchObject({
      kind: "block",
      node: d("Listen", 1),
    });
    expect(templates.separated(d("Listen", 0), d("Listen", 1))).toBe(true);
    expect(templates.separated(d("Listen", 1), d("Listen", 2))).toBe(true);
  });

  it("does not count a tag inside an argument", () => {
    const { model, d } = build(conf("Listen {{port}}", "Listen 443"));
    expect(model.templates.any).toBe(false);
    expect(model.templates.hasContentLine).toBe(false);
    expect(model.templates.separated(d("Listen", 0), d("Listen", 1))).toBe(
      false,
    );
  });

  it("ends the span of a line whose block closes on the line itself", () => {
    const { model, d } = build(
      conf(
        "Listen 80",
        "{{#if alt}}Listen 8080{{/if}}",
        "Listen 8080",
        "{{#if tls}}Listen 443 {{/if}}",
        "Listen 443",
      ),
    );
    const { templates } = model;
    const [first, inAlt, afterAlt, inTls, afterTls] = [0, 1, 2, 3, 4].map(
      (nth) => d("Listen", nth),
    );
    // The line belongs to the block its tag opens, and the next one does not.
    expect(templates.span(inAlt!)).not.toBe(templates.span(afterAlt!));
    expect(templates.separated(inAlt!, afterAlt!)).toBe(true);
    expect(templates.separatedByBlock(afterAlt!, inAlt!)).toBe(true);
    expect(templates.span(inTls!)).not.toBe(templates.span(afterTls!));
    expect(
      new Set(
        [first, inAlt, afterAlt, inTls, afterTls].map((node) =>
          templates.span(node!),
        ),
      ).size,
    ).toBe(5);
    expect(templates.marks.map((mark) => [mark.kind, mark.node])).toEqual([
      ["block", inAlt],
      ["block", inAlt],
      ["block", inTls],
      ["block", inTls],
    ]);
  });

  it("keeps a line with a block tag in front together with the lines of the same block", () => {
    const { model, d } = build(
      conf(
        "Listen 80",
        "{{#if tls}}Listen 443",
        "Listen 8443",
        "{{/if}}",
        "Listen 8080",
      ),
    );
    const { templates } = model;
    expect(templates.span(d("Listen", 1))).toBe(templates.span(d("Listen", 2)));
    expect(templates.span(d("Listen", 0))).not.toBe(
      templates.span(d("Listen", 1)),
    );
    expect(templates.span(d("Listen", 2))).not.toBe(
      templates.span(d("Listen", 3)),
    );
  });

  it("adds no mark for a block that opens and closes inside one argument", () => {
    const { model, d } = build(
      conf(
        "Listen 80",
        "ServerName {{#if a}}a{{else}}b{{/if}}.example",
        "Listen 81",
      ),
    );
    expect(model.templates.marks).toEqual([]);
    expect(model.templates.any).toBe(false);
    expect(model.templates.separated(d("Listen", 0), d("Listen", 1))).toBe(
      false,
    );
    expect(model.templates.inBlock(d("Listen", 1))).toBe(false);
  });

  it("marks a block tag in an argument or a comment that changes an outer block", () => {
    const { model, d } = build(
      conf(
        "Listen 80 {{#if tls}}",
        "Listen 443",
        "# end of TLS {{/if}}",
        "Listen 8080",
        "{{#if a}}",
        "ServerName a.example {{else}}",
        "ServerName b.example",
        "{{/if}}",
      ),
    );
    const { templates } = model;
    expect(templates.any).toBe(true);
    expect(templates.separated(d("Listen", 0), d("Listen", 1))).toBe(true);
    expect(templates.separated(d("Listen", 1), d("Listen", 2))).toBe(true);
    expect(templates.separated(d("ServerName", 0), d("ServerName", 1))).toBe(
      true,
    );
    expect([0, 1, 2].map((nth) => templates.inBlock(d("Listen", nth)))).toEqual(
      [false, true, false],
    );
  });

  it("says whether a node stands inside a template block", () => {
    const { model, d, s, document } = build(
      conf(
        "Listen 80",
        "{{#each hosts}}",
        "<VirtualHost *:80>",
        "  ServerName {{name}}",
        "  {{#if tls}}SSLEngine on",
        "  {{else}}",
        "  SSLEngine off",
        "  {{/if}}",
        "</VirtualHost>",
        "{{/each}}",
        "{{/if}}",
        "{{^quiet}}LogLevel info{{/quiet}}",
        "LogLevel warn",
        "{{! a note }}",
        "{{> more}}",
        "Listen 81",
      ),
    );
    const { templates } = model;
    expect(templates.inBlock(d("Listen", 0))).toBe(false);
    expect(templates.inBlock(s("VirtualHost"))).toBe(true);
    expect(templates.inBlock(d("ServerName"))).toBe(true);
    expect(templates.inBlock(d("SSLEngine", 0))).toBe(true);
    expect(templates.inBlock(d("SSLEngine", 1))).toBe(true);
    // The tag in front of a line counts for the line; a block that ends on it is over after it.
    expect(templates.inBlock(d("LogLevel", 0))).toBe(true);
    expect(templates.inBlock(d("LogLevel", 1))).toBe(false);
    // The stray {{/if}} closes nothing, and neither tag below opens a block.
    expect(templates.inBlock(d("Listen", 1))).toBe(false);
    // A line of tags is inside the blocks that are open in front of it.
    const lines = document.nodes.filter((node) => node.type === "template");
    expect(lines.map((line) => templates.inBlock(line))).toEqual([
      false,
      true,
      false,
      false,
      false,
    ]);
    expect(templates.inBlock(document.nodes[2]!)).toBe(true);
  });

  it("reads raw blocks and the short else", () => {
    const { model, d } = build(
      conf(
        "{{{{raw}}}}",
        "Listen 80",
        "{{{{/raw}}}}",
        "Listen 81",
        "{{#if a}}",
        "Listen 82",
        "{{^}}",
        "Listen 83",
        "{{/if}}",
        "Listen 84",
      ),
    );
    expect(
      [0, 1, 2, 3, 4].map((nth) => model.templates.inBlock(d("Listen", nth))),
    ).toEqual([true, false, true, true, false]);
  });

  it("says whether a section holds a tag that changes what is read", () => {
    const { model, s } = build(
      conf(
        "<VirtualHost *:80>",
        "  {{#if tls}}",
        "  SSLEngine on",
        "  {{/if}}",
        "</VirtualHost>",
        "<VirtualHost *:81>",
        "  {{! a note }}",
        "  ServerName a.example",
        "</VirtualHost>",
        "{{#if extra}}<VirtualHost *:82>",
        "</VirtualHost>",
        "{{/if}}",
      ),
    );
    expect(model.templates.inside(s("VirtualHost", 0))).toBe(true);
    expect(model.templates.inside(s("VirtualHost", 1))).toBe(false);
    expect(model.templates.inside(s("VirtualHost", 2))).toBe(true);
  });

  it("keeps the kind of each template line", () => {
    const { model, document } = build(conf("{{#if a}}", "{{name}}", "{{/if}}"));
    expect(
      document.nodes.map((node) =>
        model.templates.kindOf(node as TemplateLine),
      ),
    ).toEqual(["block", "content", "block"]);
  });
});

/** The model of a text read with template tags switched off. */
const unread = (...lines: string[]) => {
  const document = parse(conf(...lines), { templates: false });
  const model = analyze(document, testCatalog(), {});
  return { document, model, templates: model.templates };
};

describe("tags in a file read with template tags switched off", () => {
  it("lists the tags the parser took for plain text", () => {
    const { templates, model } = unread(
      "Listen {{port}}",
      "{{#if tls}}",
      "Listen 443",
      "{{/if}}",
      "{{! note }}",
      'Header set X "{{{value}}}"',
    );
    expect(templates.enabled).toBe(false);
    // Nothing was read as a tag.
    expect(templates).toMatchObject({ any: false, marks: [] });
    expect(model.directives("Listen")[0]!.args[0]!.templated).toBe(false);
    expect(templates.unreadTags.map((tag) => [tag.text, tag.kind])).toEqual([
      ["{{port}}", "content"],
      ["{{#if tls}}", "block"],
      ["{{/if}}", "block"],
      ["{{! note }}", "comment"],
      ["{{{value}}}", "content"],
    ]);
    const first = templates.unreadTags[0]!;
    expect([first.offset, first.end]).toEqual([7, 15]);
  });

  it("finds the unread tags of one node", () => {
    const { templates, model } = unread(
      "Listen {{port}}",
      "Listen 80",
      "<VirtualHost {{address}}:80>",
      "  ServerName {{name}}",
      "</VirtualHost>",
    );
    const [templated, plain] = model.directives("Listen");
    expect(templates.unreadTagsIn(templated!).map((tag) => tag.text)).toEqual([
      "{{port}}",
    ]);
    expect(templates.unreadTagsIn(plain!)).toEqual([]);
    // For a section only its opening tag counts.
    const host = model.sectionsNamed("VirtualHost")[0]!;
    expect(templates.unreadTagsIn(host).map((tag) => tag.text)).toEqual([
      "{{address}}",
    ]);
  });

  it("says whether a node stands inside an unread block", () => {
    const { templates, model } = unread(
      "Listen 80",
      "{{#if tls}}",
      "Listen 443",
      "{{/if}}",
      "Listen 8080",
    );
    expect(
      model.directives("Listen").map((line) => templates.inBlock(line)),
    ).toEqual([false, true, false]);
  });

  it("does not take braces that are no tag for one", () => {
    const { templates } = unread(
      'LogFormat "{{\\"host\\":\\"%h\\"}}" json',
      "RewriteRule ^/a{{2}}/ -",
      'Header set X "${{ matrix.node }}"',
      "RewriteCond %{ENV:{{x}}} on",
    );
    expect(templates.unreadTags).toEqual([]);
  });

  it("has no unread tags when tags were read, or when there are none", () => {
    const read = build(conf("Listen {{port}}", "{{#if a}}", "{{/if}}"));
    expect(read.model.templates.enabled).toBe(true);
    expect(read.model.templates.unreadTags).toEqual([]);
    expect(read.model.templates.unreadTagsIn(read.d("Listen"))).toEqual([]);
    const plain = unread("Listen 80");
    expect(plain.templates.unreadTags).toEqual([]);
    expect(plain.templates.inBlock(plain.model.directives("Listen")[0]!)).toBe(
      false,
    );
  });
});
