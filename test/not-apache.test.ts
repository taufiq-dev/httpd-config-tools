/**
 * The gate for text that is not Apache configuration, on real texts.
 *
 * `not-apache/` holds files of other kinds: configs of other servers, JSON,
 * YAML, INI, scripts, prose. Each of them must get the one finding of the
 * rule `not-apache-config` and nothing else. The files of `corpus/` and the
 * snippets of the rule fixtures are Apache configuration, and none of them
 * may get it.
 *
 * The rule's two numbers (how many statements it needs, and how few of them
 * may look like Apache's) were chosen from what these texts score. The last
 * tests keep a wide gap between the two sides, so that a change that narrows
 * it shows up here before it shows up as a false alarm.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { defaultCatalog } from "../src/core/catalog-data.ts";
import { lint, looksLikeTemplate } from "../src/core/lint.ts";
import { parse } from "../src/core/parser.ts";
import {
  MIN_STATEMENTS,
  NOT_APACHE_CONFIG,
  measureApacheLikeness,
} from "../src/core/rules/not-apache-config.ts";

interface Sample {
  name: string;
  text: string;
}

const folderOf = (path: string): string =>
  fileURLToPath(new URL(path, import.meta.url));

function read(folder: string, wanted: RegExp): Sample[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && wanted.test(entry.name))
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return {
        name: relative(folder, path).split(sep).join("/"),
        text: readFileSync(path, "utf8"),
      };
    })
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

const foreign = read(folderOf("./not-apache/"), /\.txt$/);
const corpus = read(folderOf("./corpus/"), /\.(?:conf|htaccess)$/);

/** Every snippet of every rule fixture but the gate's own, which holds foreign text on purpose. */
const snippets: Sample[] = read(
  folderOf("../src/core/rules/fixtures/"),
  /\.conf$/,
)
  .filter(({ name }) => name !== `${NOT_APACHE_CONFIG}.conf`)
  .flatMap(({ name, text }) =>
    text
      .split(/^#== .*$/m)
      .slice(1)
      .map((snippet, index) => ({
        name: `${name} snippet ${index + 1}`,
        text: snippet,
      })),
  );

const catalog = defaultCatalog();

/** The share of statements that look like Apache's, read as plain text. */
function score({ text }: Sample): { statements: number; share: number } {
  const likeness = measureApacheLikeness(
    parse(text, { templates: false }),
    catalog,
  );
  return {
    statements: likeness.statements,
    share:
      likeness.statements === 0 ? 1 : likeness.apacheLike / likeness.statements,
  };
}

const gateFindings = (samples: Sample[]): string[] =>
  samples
    .filter(({ text, name }) =>
      lint(text, {
        fileKind: name.endsWith(".htaccess") ? "htaccess" : "server",
      }).diagnostics.some((found) => found.rule === NOT_APACHE_CONFIG),
    )
    .map(({ name }) => name);

describe("texts that are not Apache configuration", () => {
  it("has at least twenty of them, of the kinds people open by mistake", () => {
    expect(foreign.length).toBeGreaterThanOrEqual(20);
    const names = foreign.map(({ name }) => name);
    for (const kind of [
      "nginx.conf.txt",
      "package.json.txt",
      "docker-compose.yml.txt",
      "php.ini.txt",
      "deploy.sh.txt",
      "Caddyfile.txt",
      "haproxy.cfg.txt",
      "README.md.txt",
    ]) {
      expect(names).toContain(kind);
    }
  });

  it.each(foreign)("$name gets the one finding and no other", ({ text }) => {
    const { diagnostics, failures } = lint(text);
    expect(failures).toEqual([]);
    expect(diagnostics.map((found) => found.rule)).toEqual([NOT_APACHE_CONFIG]);
    expect(diagnostics[0]!.severity).toBe("information");
    expect(diagnostics[0]!.range.start.line).toBe(0);
  });

  it.each(foreign)("$name is not taken for a template", ({ text }) => {
    expect(looksLikeTemplate(text)).toBe(false);
  });

  // With the gate switched off the old picture is back. This is what the
  // gate saves the user from.
  it("would get a screen of findings without the gate", () => {
    const nginx = foreign.find(({ name }) => name === "nginx.conf.txt")!;
    const { diagnostics } = lint(nginx.text, {
      rules: { [NOT_APACHE_CONFIG]: "off" },
    });
    expect(diagnostics.length).toBeGreaterThan(20);
  });
});

describe("Apache configuration", () => {
  it("has files and snippets to check", () => {
    expect(corpus.length).toBeGreaterThan(30);
    expect(snippets.length).toBeGreaterThan(500);
  });

  it("never gets the finding on a corpus file", () => {
    expect(gateFindings(corpus)).toEqual([]);
  });

  it("never gets the finding on a snippet of a rule fixture", () => {
    expect(gateFindings(snippets)).toEqual([]);
  });

  it("never gets it on a corpus file read as plain text either", () => {
    const tripped = corpus
      .filter(({ text }) =>
        lint(text, { templates: false }).diagnostics.some(
          (found) => found.rule === NOT_APACHE_CONFIG,
        ),
      )
      .map(({ name }) => name);
    expect(tripped).toEqual([]);
  });
});

/** The scores of the samples that are large enough for the rule to judge. */
const large = (samples: Sample[]) =>
  samples
    .map((sample) => ({ name: sample.name, ...score(sample) }))
    .filter(({ statements }) => statements >= MIN_STATEMENTS);

describe("the gap between the two sides", () => {
  it("is wide: Apache texts score a half or more", () => {
    const low = large([...corpus, ...snippets]).filter(
      ({ share }) => share < 0.5,
    );
    expect(low).toEqual([]);
  });

  it("is wide: the other texts score a fifth or less", () => {
    const scores = large(foreign);
    expect(scores).toHaveLength(foreign.length);
    expect(scores.filter(({ share }) => share > 0.2)).toEqual([]);
  });
});
