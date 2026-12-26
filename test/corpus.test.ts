/**
 * Runs the tool over the files in `corpus/`: configurations that the Apache
 * server accepts and that do what they say, so nothing in them may raise an
 * alarm.
 *
 * Three checks per file. The parser must report no Problems. lint() must
 * report no errors and no warnings, with every setting left at its default,
 * and so with templates found by lint() itself. And the template detection
 * must be right: a file is taken for a template only when it is one.
 *
 * `corpus/README.md` says where each file comes from, how it was checked,
 * and what to do when a rule reports something here.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Diagnostic } from "../src/core/diagnostic.ts";
import { lint, looksLikeTemplate } from "../src/core/lint.ts";
import { parse } from "../src/core/parser.ts";

/** Set to false to skip the lint() check, for work on the parser alone. */
const LINT_CHECK_ENABLED = true;

const folder = fileURLToPath(new URL("./corpus/", import.meta.url));

/** What a corpus file ends in. The templates end in `.conf` too. */
const CONFIG_FILE = /\.(?:conf|htaccess)$/;
/** Files that belong to the corpus but are not configs: its notes, licenses and the templates' sample values. */
const OTHER_FILE =
  /(?:^|\/)(?:README\.md|LICENSE|NOTICE|\.gitattributes)$|\.values\.json$/;

interface CorpusFile {
  /** The path below `corpus/`, with forward slashes. */
  name: string;
  text: string;
  fileKind: "server" | "htaccess";
  /** A template has `{{...}}` tags that are filled in before the server reads the file. */
  template: boolean;
}

const names = readdirSync(folder, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) =>
    relative(folder, join(entry.parentPath, entry.name)).split(sep).join("/"),
  )
  .toSorted();

const read = (name: string): CorpusFile => ({
  name,
  text: readFileSync(join(folder, name), "utf8"),
  fileKind: name.endsWith(".htaccess") ? "htaccess" : "server",
  template: name.startsWith("templates/"),
});

const files = names.filter((name) => CONFIG_FILE.test(name)).map(read);
const plainFiles = files.filter((file) => !file.template);
const lintFiles = LINT_CHECK_ENABLED ? files : [];

const inFolder = (prefix: string): string[] =>
  names.filter((name) => name.startsWith(prefix) && CONFIG_FILE.test(name));

const textOf = (name: string): string =>
  files.find((file) => file.name === name)?.text ?? "";

/** The findings a user would see as a complaint, one readable line each. */
const alarms = (diagnostics: Diagnostic[]): string[] =>
  diagnostics
    .filter(
      (diagnostic) =>
        diagnostic.severity === "error" || diagnostic.severity === "warning",
    )
    .map(
      (diagnostic) =>
        `${diagnostic.rule} (${diagnostic.severity}) line ${diagnostic.range.start.line + 1}: ${diagnostic.message}`,
    );

describe("the corpus", () => {
  it("has the server's sample files, our own files and the templates", () => {
    expect(inFolder("httpd-2.4.72/")).toHaveLength(13);
    expect(inFolder("handwritten/").length).toBeGreaterThanOrEqual(15);
    expect(inFolder("templates/").length).toBeGreaterThanOrEqual(1);
    expect(
      inFolder("handwritten/").filter((name) => name.endsWith(".htaccess"))
        .length,
    ).toBeGreaterThanOrEqual(3);
  });

  it("holds no file that the checks below would skip without saying so", () => {
    expect(
      names.filter((name) => !CONFIG_FILE.test(name) && !OTHER_FILE.test(name)),
    ).toEqual([]);
  });

  it("still has the line endings and tabs that some files are there for", () => {
    const crlf = textOf("handwritten/crlf-line-endings.conf");
    expect(crlf).toContain("\r\n");
    expect(crlf.replaceAll("\r\n", "")).not.toContain("\n");
    expect(textOf("handwritten/tabs-and-case.conf")).toContain("\t");
    expect(textOf("handwritten/no-final-newline.conf")).toMatch(/[^\n]$/);
  });

  it("is read by a parser that does report a broken file", () => {
    const broken = '<Directory "/srv/www">\nRequire all granted\n';
    expect(parse(broken).problems).not.toEqual([]);
  });
});

describe("the parser on a corpus file", () => {
  it.each(files)("$name has no problems", ({ text }) => {
    expect(parse(text).problems).toEqual([]);
  });

  // A file that is not a template is plain text for the server, braces and
  // all, so it must also parse cleanly when template tags are not looked for.
  it.each(plainFiles)(
    "$name has no problems with template tags switched off",
    ({ text }) => {
      expect(parse(text, { templates: false }).problems).toEqual([]);
    },
  );
});

describe("template detection on a corpus file", () => {
  // Several plain files hold "{{" or "}}": JSON log formats, a pattern with a
  // count, text in braces. None of them is a template.
  it("has plain files with braces in them, so that the check means something", () => {
    const withBraces = plainFiles.filter(
      ({ text }) => text.includes("{{") || text.includes("}}"),
    );
    expect(withBraces.length).toBeGreaterThanOrEqual(2);
  });

  it.each(files)("$name is a template: $template", ({ text, template }) => {
    expect(looksLikeTemplate(text)).toBe(template);
    expect(lint(text).document.templates).toBe(template);
  });

  // A template whose block tags are gone still has its value tags. That is
  // the widened detection: before it, such a file was read as plain text.
  it.each(files.filter((file) => file.template))(
    "$name is still found by its value tags alone",
    ({ text }) => {
      const noBlocks = text
        .split("\n")
        .filter((line) => !/\{\{\s*[#/^!>]|\{\{\s*else\b/.test(line))
        .join("\n");
      expect(noBlocks).toContain("{{");
      expect(looksLikeTemplate(noBlocks)).toBe(true);
    },
  );
});

describe("lint on a corpus file", () => {
  it("runs over every file, or over none while the check is switched off", () => {
    expect([0, files.length]).toContain(lintFiles.length);
  });

  it.each(lintFiles)(
    "$name has no errors or warnings",
    ({ text, fileKind }) => {
      expect(alarms(lint(text, { fileKind }).diagnostics)).toEqual([]);
    },
  );
});
