/**
 * Runs every rule against its example file in `fixtures/<rule-id>.conf`.
 *
 * A fixture starts with one comment line that says what the rule finds. After
 * it comes a list of snippets. A line starting with `#== FLAG` starts a
 * snippet the rule must report; `#== OK` starts one it must stay silent on.
 * The text after the colon says why. Tags in square brackets on that line:
 *
 *   [own-modules]  the snippet's LoadModule lines are the whole module list
 *                  (otherwise every module is taken as loaded)
 *   [fragment]     lint it as a config fragment, not a whole configuration
 *   [htaccess]     lint it as a .htaccess file
 *   [t-fails]      httpd -t itself rejects the snippet (information only)
 *
 * Rule and file belong together: a rule without a fixture fails the suite,
 * and so does a fixture named after no rule, unless the id is on `RETIRED`.
 *
 * `fixtures/README.md` has the full description of the format.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultRules, lint } from "../lint.ts";

const folder = new URL("./fixtures/", import.meta.url);

const KNOWN_TAGS = ["own-modules", "fragment", "htaccess", "t-fails"];
/** A rule needs this many snippets of each kind, so that both of its answers are tested. */
const MIN_SNIPPETS = 3;
/**
 * Rules that were taken out of the tool and whose fixture file is kept, as a
 * record of what the rule found. Their snippets are not run. Keep the list
 * short: when nobody needs the record any more, delete the file and the
 * entry. It is empty today.
 */
const RETIRED: readonly string[] = [];

interface Snippet {
  expect: "FLAG" | "OK";
  why: string;
  tags: string[];
  text: string;
  line: number;
}

interface Fixture {
  id: string;
  /** The text of the first line when it is a one-sentence comment, otherwise empty. */
  description: string;
  snippets: Snippet[];
}

function split(text: string): Snippet[] {
  const snippets: Snippet[] = [];
  let current: Snippet | undefined;
  text.split("\n").forEach((line, index) => {
    const head = /^#== (FLAG|OK)\b([^:]*)(?::\s*(.*))?$/.exec(line);
    if (head) {
      current = {
        expect: head[1] as "FLAG" | "OK",
        tags: [...(head[2] ?? "").matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]!),
        why: head[3] ?? "",
        text: "",
        line: index + 1,
      };
      snippets.push(current);
    } else if (current) {
      current.text += line + "\n";
    }
  });
  return snippets;
}

function read(file: string): Fixture {
  const text = readFileSync(new URL(file, folder), "utf8");
  const first = /^# (\S.*\.)\n/.exec(text);
  return {
    id: file.slice(0, -5),
    description: first?.[1] ?? "",
    snippets: split(text),
  };
}

const count = (fixture: Fixture, kind: Snippet["expect"]): number =>
  fixture.snippets.filter((snippet) => snippet.expect === kind).length;

// The rules lint() runs by default: the gate for text that is not Apache
// configuration, and every rule of the rule list.
const known = new Set(defaultRules.map((rule) => rule.meta.id));
const fixtures = readdirSync(folder)
  .filter((name) => name.endsWith(".conf"))
  .toSorted()
  .map(read);
const cases = fixtures.filter((fixture) => known.has(fixture.id));

describe("rule fixtures", () => {
  it("has a fixture for every rule", () => {
    const withFixture = new Set(fixtures.map((fixture) => fixture.id));
    expect([...known].filter((id) => !withFixture.has(id))).toEqual([]);
  });

  // A fixture named after no rule is never run. That happens when a rule is
  // renamed or removed and its file is forgotten, or when a file name has a
  // slip in it.
  it("has a rule for every fixture, unless the rule is retired", () => {
    const orphans = fixtures
      .map((fixture) => fixture.id)
      .filter((id) => !known.has(id) && !RETIRED.includes(id));
    expect(orphans).toEqual([]);
  });

  it("lists as retired only rules that are gone and still have a fixture", () => {
    const withFixture = new Set(fixtures.map((fixture) => fixture.id));
    expect(
      RETIRED.filter((id) => known.has(id) || !withFixture.has(id)),
    ).toEqual([]);
  });

  it("starts every fixture with a one-sentence description", () => {
    const without = fixtures
      .filter((fixture) => fixture.description === "")
      .map((fixture) => fixture.id);
    expect(without).toEqual([]);
  });

  it("uses only tags the harness knows", () => {
    const unknown = fixtures.flatMap((fixture) =>
      fixture.snippets.flatMap((snippet) =>
        snippet.tags
          .filter((tag) => !KNOWN_TAGS.includes(tag))
          .map((tag) => `${fixture.id} line ${snippet.line}: [${tag}]`),
      ),
    );
    expect(unknown).toEqual([]);
  });

  it("has enough snippets of both kinds in every fixture", () => {
    const tooFew = fixtures
      .filter(
        (fixture) =>
          count(fixture, "FLAG") < MIN_SNIPPETS ||
          count(fixture, "OK") < MIN_SNIPPETS,
      )
      .map((fixture) => fixture.id);
    expect(tooFew).toEqual([]);
  });

  describe.each(cases)("$id", ({ id, snippets }) => {
    it.each(snippets)("$expect line $line: $why", (snippet) => {
      const { diagnostics } = lint(snippet.text, {
        fileKind: snippet.tags.includes("htaccess") ? "htaccess" : "server",
        wholeConfig: !snippet.tags.includes("fragment"),
        assumeModulesLoaded: !snippet.tags.includes("own-modules"),
        // Off by default, and the only way to see `unused-disable-comment`.
        reportUnusedDisable: true,
      });
      const reported = diagnostics.some((d) => d.rule === id);
      expect(reported).toBe(snippet.expect === "FLAG");
    });
  });
});
