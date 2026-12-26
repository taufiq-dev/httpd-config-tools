/**
 * Timing tests for the model on large files. Each builds a file of a shape
 * that once cost time growing with the square of its size, asks the model
 * the questions rules ask at every node, and checks the time against a
 * generous limit: a slow machine passes, a quadratic step does not.
 */
import { describe, expect, it } from "vitest";
import { defaultCatalog } from "../catalog-data.ts";
import { parse } from "../parser.ts";
import { analyze, type ConfigModel } from "./index.ts";
import { testCatalog } from "./test-support.ts";
import { cpuMs } from "../testing/cpu-time.ts";

const HEAD = [
  "ServerRoot /usr/local/apache2",
  "Listen 80",
  "LoadModule rewrite_module modules/mod_rewrite.so",
  "LoadModule headers_module modules/mod_headers.so",
  "",
].join("\n");

/** Builds the model and asks every per-node question once. The milliseconds it took, and the model. */
function timeQueries(text: string): { ms: number; model: ConfigModel } {
  const document = parse(text);
  const start = cpuMs();
  const model = analyze(document, testCatalog(), {});
  let answers = 0;
  for (const node of model.nodes) {
    if (node.type !== "directive" && node.type !== "section") continue;
    model.context(node);
    if (model.optionsAt(node).has("Indexes") === "yes") answers++;
    if (model.allowOverrideAt(node).set) answers++;
    if (model.nearestInScope(node, "RewriteEngine")) answers++;
    if (model.coverOf(node)) answers++;
    if (model.macros.maySetVariable(node, "site") !== "no") answers++;
    model.optionsModel.enabledElsewhere(node, "Indexes");
    model.directivesMaybeInScope(node, "Options");
  }
  for (const reader of model.env.readers) model.env.resolve(reader);
  answers += model.virtualHosts.length + model.listenFacts.lines.length;
  answers += model.modules.isLoaded("headers_module") === "yes" ? 1 : 0;
  answers += model.templates.marks.length;
  const ms = cpuMs() - start;
  // The work was really done.
  expect(answers).toBeGreaterThan(0);
  return { ms, model };
}

/** A file with that many `<Directory>` sections side by side. */
const siblings = (count: number): string => {
  let text = HEAD;
  for (let i = 0; i < count; i++) {
    text += [
      `<Directory "/srv/www/site${i}">`,
      "  Options +Indexes",
      "  AllowOverride None",
      "  RewriteEngine On",
      "  RewriteRule ^a$ b",
      '  Header set X-A "%{site}e"',
      "</Directory>",
      "",
    ].join("\n");
  }
  return text;
};

/** Above every limit below, so a slow run fails on its number and not on the clock. */
const TIMEOUT = 60_000;

describe("timing", () => {
  it(
    "1,000 sibling <Directory> sections",
    () => {
      const { ms, model } = timeQueries(siblings(1000));
      expect(model.scope.plainDirectories).toHaveLength(1000);
      expect(ms).toBeLessThan(1000);
    },
    TIMEOUT,
  );

  it(
    "32,000 sibling <Directory> sections: no step compares every pair",
    () => {
      // 512 million pairs: one cheap look at each already takes many seconds.
      const { ms, model } = timeQueries(siblings(32_000));
      expect(model.scope.plainDirectories).toHaveLength(32_000);
      expect(ms).toBeLessThan(6000);
    },
    TIMEOUT,
  );

  it(
    "1,500 <Directory> sections, each a level below the one before",
    () => {
      let text = HEAD;
      let path = "/srv";
      for (let i = 0; i < 1500; i++) {
        path += `/d${i}`;
        text += [
          `<Directory "${path}">`,
          "  Options +Indexes",
          "  AllowOverride None",
          "  RewriteEngine On",
          "  RewriteRule ^a$ b",
          "</Directory>",
          "",
        ].join("\n");
      }
      const { ms, model } = timeQueries(text);
      const last = model.scope.plainDirectories.at(-1)!;
      expect(model.coverOf(last.section)?.sections).toHaveLength(1500);
      expect(model.optionsAt(last.section).chain).toHaveLength(1501);
      // Some answers here are lists as long as the nesting is deep, so the
      // work grows with the square of the depth. It took over a minute once.
      expect(ms).toBeLessThan(10_000);
    },
    TIMEOUT,
  );

  it(
    "3,000 nested <Directory> sections: questions about lines in other places",
    () => {
      let text = HEAD;
      let path = "/srv";
      for (let i = 0; i < 3000; i++) {
        path += "/a";
        text += [
          `<Directory "${path}">`,
          "  Options +Indexes",
          "  RewriteEngine On",
          "</Directory>",
          "",
        ].join("\n");
      }
      const document = parse(text);
      const start = cpuMs();
      const model = analyze(document, testCatalog(), {});
      let answers = 0;
      for (const node of model.nodes) {
        if (node.type !== "directive" && node.type !== "section") continue;
        // Lines below the node: found from an index, not by a look at every Options line.
        if (model.optionsModel.isEnabledElsewhere(node, "Indexes")) answers++;
        answers += model.optionsModel.enabledElsewhere(node, "Indexes").length;
        // Nothing here is uncertain, and no line has these names: neither
        // question may walk the 3,000 layers for each node.
        answers += model.directivesMaybeInScope(node, "Options").length;
        if (model.nearestInScope(node, "Satisfy")) answers++;
        answers += model.directivesInScope(node, "Satisfy", "Order").length;
        // The nearest line is the first one a loop sees.
        for (const found of model.scope.eachInScope(node, "Options")) {
          if (found.distance >= 0) answers++;
          break;
        }
      }
      const ms = cpuMs() - start;
      expect(answers).toBeGreaterThan(9000);
      // Took over nine seconds with a list per node and a walk per question.
      expect(ms).toBeLessThan(3000);
    },
    TIMEOUT,
  );

  it(
    "one variable set in 10,000 sibling sections and read in 10,000 others",
    () => {
      // 60,000 lines. With a full list of setters kept for every reader
      // this is 100 million entries, more than the memory holds.
      const count = 10_000;
      let text = HEAD;
      for (let i = 0; i < count; i++) {
        text += `<Directory "/srv/www/set${i}">\n  SetEnv SITE s${i}\n</Directory>\n`;
      }
      for (let i = 0; i < count; i++) {
        text += `<Directory "/srv/www/read${i}">\n  Header set X-Site "%{SITE}e"\n</Directory>\n`;
      }
      const document = parse(text);
      const start = cpuMs();
      const model = analyze(document, testCatalog(), {});
      let entries = 0;
      for (const reader of model.env.readers) {
        const resolution = model.env.resolve(reader);
        expect(resolution.status).toBe("out-of-scope");
        entries += resolution.setterCount;
        entries += resolution.reaching.length + resolution.visible.length;
        if (resolution.removed !== "no") entries++;
        // The full list is made when a rule asks, and not kept.
        if (resolution.setters[0]!.scope === "sibling") entries++;
      }
      const ms = cpuMs() - start;
      expect(model.env.readers).toHaveLength(count);
      expect(entries).toBe(count * count + count);
      expect(ms).toBeLessThan(1500);
    },
    TIMEOUT,
  );

  it(
    "one variable set in 10,000 sections and read 10,000 times at server level",
    () => {
      const count = 10_000;
      let text = HEAD;
      for (let i = 0; i < count; i++) {
        text += `<Directory "/srv/www/set${i}">\n  SetEnv SITE s${i}\n</Directory>\n`;
      }
      text += 'Header set X-Site "%{SITE}e"\n'.repeat(count);
      const document = parse(text);
      const start = cpuMs();
      const model = analyze(document, testCatalog(), {});
      let partly = 0;
      // Every setter reaches every reader, so the lists are long. The
      // status needs one of them.
      for (const reader of model.env.readers) {
        if (model.env.resolve(reader).status === "partly") partly++;
      }
      const ms = cpuMs() - start;
      expect(partly).toBe(count);
      expect(ms).toBeLessThan(1500);
    },
    TIMEOUT,
  );

  it(
    "3,000 nested <IfModule> sections",
    () => {
      const depth = 3000;
      const text =
        HEAD +
        "<IfModule mod_headers.c>\n".repeat(depth) +
        'Header set X-A "%{site}e"\n' +
        "</IfModule>\n".repeat(depth);
      const { ms, model } = timeQueries(text);
      const header = model.directives("Header")[0]!;
      expect(model.context(header).conditionals).toHaveLength(depth);
      expect(ms).toBeLessThan(500);
    },
    TIMEOUT,
  );

  it(
    "a 2 MB file of virtual hosts",
    () => {
      let text = HEAD;
      let hosts = 0;
      while (text.length < 2_000_000) {
        hosts++;
        text += [
          "<VirtualHost *:80>",
          `  ServerName host${hosts}.example.com`,
          `  DocumentRoot "/srv/www/host${hosts}"`,
          `  <Directory "/srv/www/host${hosts}">`,
          "    Options Indexes FollowSymLinks",
          "    AllowOverride None",
          "    Require all granted",
          "  </Directory>",
          `  Header set X-Host "host${hosts}"`,
          `  SetEnvIf Request_URI "^/api" api_${hosts}`,
          `  CustomLog "logs/host${hosts}.log" combined env=api_${hosts}`,
          "</VirtualHost>",
          "",
        ].join("\n");
      }
      const { ms, model } = timeQueries(text);
      expect(model.virtualHosts).toHaveLength(hosts);
      expect(model.env.readers.length).toBeGreaterThanOrEqual(hosts);
      expect(ms).toBeLessThan(3000);
    },
    TIMEOUT,
  );

  it(
    "2,000 Define and LoadModule lines, each asked about",
    () => {
      let text = "";
      for (let i = 0; i < 2000; i++) {
        text += `Define NAME_${i} value${i}\nLoadModule m${i}_module modules/mod_m${i}.so\n`;
      }
      for (let i = 0; i < 2000; i++) {
        text += `<IfModule m${i}_module>\n  Listen \${NAME_${i}}\n</IfModule>\n`;
      }
      const document = parse(text);
      const start = cpuMs();
      const model = analyze(document, testCatalog(), {});
      let known = 0;
      for (const node of model.nodes) {
        if (node.type !== "directive" || node.name !== "Listen") continue;
        if (model.finalValue(node.args[0], node) !== null) known++;
        if (model.context(node).live === "yes") known++;
      }
      const ms = cpuMs() - start;
      expect(known).toBe(4000);
      expect(ms).toBeLessThan(1500);
    },
    TIMEOUT,
  );

  it(
    "30,000 <IfModule> sections, each with a name of its own",
    () => {
      let text = "";
      for (let i = 0; i < 30_000; i++) {
        text += `<IfModule a${i}_module>\nFoo\n</IfModule>\n`;
      }
      const document = parse(text);
      // The catalog of the tool: each name is compared with all its modules.
      const catalog = defaultCatalog();
      const start = cpuMs();
      const model = analyze(document, catalog, {});
      let unknown = 0;
      for (const node of model.nodes) {
        if (node.type !== "section") continue;
        if (model.modules.ifModule(node)?.result === "unknown") unknown++;
      }
      const ms = cpuMs() - start;
      expect(unknown).toBe(30_000);
      expect(ms).toBeLessThan(1500);
    },
    TIMEOUT,
  );
});

describe("many variables on one line", () => {
  const COUNT = 20_000;
  const repeat = (piece: string): string => piece.repeat(COUNT);

  it.each([
    ["a Header value", `Header set X-A "${repeat("%{a}e")}"`, COUNT],
    ["a log format", `LogFormat "${repeat("%{a}e")}" long`, COUNT],
    [
      "a header expression",
      `Header set X-A "expr=${repeat("%{reqenv:a}")}"`,
      COUNT,
    ],
    ["a RewriteCond", `RewriteCond "${repeat("%{ENV:a}")}" x`, COUNT],
    [
      "a RewriteCond over two lines",
      `RewriteCond \\\n "${repeat("%{ENV:a}")}" x`,
      COUNT,
    ],
  ])("%s is walked once, not once for each", (_name, line, count) => {
    const text = `${HEAD}${line}\n`;
    const model = analyze(parse(text), testCatalog(), {});
    const start = cpuMs();
    const { readers } = model.env;
    expect(cpuMs() - start).toBeLessThan(1500);
    expect(readers).toHaveLength(count);
    const { range } = readers.at(-1)!;
    expect(text.slice(range.start.offset, range.end.offset)).toMatch(
      /^%\{(?:ENV:|reqenv:)?a\}e?$/,
    );
  });
});
