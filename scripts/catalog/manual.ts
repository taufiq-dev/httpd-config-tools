/**
 * Reads the Apache manual's module pages (`docs/manual/mod/*.xml`): every
 * module, and every directive with its syntax, contexts and first paragraph.
 */
import type { ManualContext } from "../../src/core/catalog.ts";
import { buildEntities } from "./entities.ts";
import {
  inlineMarkdown,
  plainText,
  shortenMarkdown,
  shortenText,
  type LinkContext,
} from "./markdown.ts";
import type { Problem } from "./problems.ts";
import {
  childNamed,
  childrenNamed,
  childText,
  parseXml,
  rawText,
  type XmlElement,
} from "./xml.ts";

/** The longest summary kept for an editor hover, unless its first sentence alone is longer. */
export const SUMMARY_LIMIT = 400;

/** The same for a note that says what to use in place of a deprecated name. */
export const NOTE_LIMIT = 220;

/** The manual's page on upgrading from 2.2, by its path in the checkout. */
export const UPGRADING_PAGE = "docs/manual/upgrading.xml";

const CONTEXTS: ReadonlySet<string> = new Set<ManualContext>([
  "server config",
  "virtual host",
  "directory",
  ".htaccess",
  "proxy section",
]);

const isContext = (value: string): value is ManualContext =>
  CONTEXTS.has(value);

export interface ManualModule {
  name: string;
  /** The page's file name without `.xml`; it is also the page's name on the web. */
  page: string;
  identifier: string | null;
  sourceFile: string | null;
  status: string | null;
  description: string;
  docUrl: string;
}

export interface ManualDirective {
  name: string;
  section: boolean;
  /** `ManualModule.name` of the page that documents it. */
  module: string;
  description: string;
  syntax: string;
  default: string | null;
  contexts: ManualContext[];
  override: string[];
  status: string | null;
  compatibility: string | null;
  docUrl: string;
  /** The first paragraph of the usage text as Markdown. */
  summary: string | null;
  /** The first paragraph of a leading note titled "... is deprecated", cut at a sentence end. */
  deprecationNote: string | null;
  /** The first paragraph of the usage text as plain sentences, when it says the name is an old one. */
  oldNameNote: string | null;
}

export interface Manual {
  /** The release, such as `2.4.72`. */
  version: string;
  modules: ManualModule[];
  directives: ManualDirective[];
  problems: Problem[];
  /** How many entries only point at another page. */
  stubs: number;
  /** The root element of the page on upgrading from 2.2, and the address of that page. */
  upgrading: { root: XmlElement; url: string };
}

interface PendingDirective {
  directive: ManualDirective;
  page: string;
  usage: XmlElement | undefined;
}

interface Stub {
  name: string;
  page: string;
  /** The page that holds the real entry. */
  location: string;
}

const lower = (text: string): string => text.toLowerCase();

/** The text of a `<note>` that says the directive itself is deprecated. */
function deprecationNote(
  usage: XmlElement | undefined,
  name: string,
): string | null {
  if (usage === undefined) return null;
  for (const note of childrenNamed(usage, "note")) {
    const title = childText(note, "title") ?? "";
    if (!/\bdeprecated\b/i.test(title) || !title.includes(name)) continue;
    const text = plainText(childNamed(note, "p"));
    return text === null ? null : shortenText(text, NOTE_LIMIT) || null;
  }
  return null;
}

/** How a usage text says that the name only exists for old configurations. */
const OLD_NAME = /\b(?:old|older|former) name\b|\bbackwards? compatib/i;

/** The first paragraph of a usage text when it says the name is an old one. */
function oldNameNote(usage: XmlElement | undefined): string | null {
  const text = plainText(usage ? childNamed(usage, "p") : undefined);
  if (text === null || !OLD_NAME.test(text)) return null;
  return shortenText(text, NOTE_LIMIT) || null;
}

/**
 * Reads the manual. `read` returns the text of a file of the checkout, by
 * its path from the checkout's root.
 */
export function readManual(read: (path: string) => string): Manual {
  const problems: Problem[] = [];
  const entities = buildEntities(read("docs/manual/style/version.ent"));
  const docsBase = `https://httpd.apache.org/docs/${entities["httpd.docs"] ?? "2.4"}/mod/`;
  const version = ["major", "minor", "patch"]
    .map((part) => entities[`httpd.${part}`] ?? "?")
    .join(".");
  const parse = (file: string): XmlElement =>
    parseXml(read(`docs/manual/mod/${file}`), file, entities);

  const modules: ManualModule[] = [];
  const pending: PendingDirective[] = [];
  const stubs: Stub[] = [];
  const pageFiles = childrenNamed(parse("allmodules.xml"), "modulefile").map(
    (node) => rawText(node).trim(),
  );
  for (const file of pageFiles) {
    const root = parse(file);
    const page = file.replace(/\.xml$/, "");
    const moduleName = childText(root, "name");
    if (root.name !== "modulesynopsis" || moduleName === undefined) {
      problems.push({
        kind: "unexpected-root",
        message: `${file}: not a module page (root element <${root.name}>)`,
      });
      continue;
    }
    const module: ManualModule = {
      name: moduleName,
      page,
      identifier: childText(root, "identifier") ?? null,
      sourceFile: childText(root, "sourcefile") ?? null,
      status: childText(root, "status") ?? null,
      description: plainText(childNamed(root, "description")) ?? "",
      docUrl: `${docsBase}${page}.html`,
    };
    modules.push(module);
    for (const synopsis of childrenNamed(root, "directivesynopsis")) {
      const name = childText(synopsis, "name");
      const description = plainText(childNamed(synopsis, "description"));
      const location = synopsis.attrs["location"];
      if (name !== undefined && location !== undefined) {
        stubs.push({ name, page, location });
        continue;
      }
      if (name === undefined || name === "" || description === null) {
        problems.push({
          kind: "incomplete-entry",
          message: `${file}: an entry without a name or a description (${name ?? "no name"})`,
        });
        continue;
      }
      const contexts: ManualContext[] = [];
      const contextList = childNamed(synopsis, "contextlist");
      for (const node of contextList
        ? childrenNamed(contextList, "context")
        : []) {
        // One value is written over two lines ("virtual\nhost").
        const value = rawText(node).replace(/\s+/g, " ").trim();
        if (isContext(value)) contexts.push(value);
        else {
          problems.push({
            kind: "unknown-context",
            message: `${file}: ${name} lists the context "${value}", which the catalog does not know`,
          });
        }
      }
      const usage = childNamed(synopsis, "usage");
      pending.push({
        page,
        usage,
        directive: {
          name,
          section: synopsis.attrs["type"] === "section",
          module: module.name,
          description,
          syntax: plainText(childNamed(synopsis, "syntax"), "\n") ?? name,
          default: plainText(childNamed(synopsis, "default"), "\n"),
          contexts,
          override: (childText(synopsis, "override") ?? "")
            .split(",")
            .map((part) => part.trim())
            .filter((part) => part !== ""),
          status: childText(synopsis, "status") ?? module.status,
          compatibility: plainText(childNamed(synopsis, "compatibility")),
          // The anchor is the lower-cased name plus the entry's idtype, which
          // keeps a section apart from a directive of the same name.
          docUrl: `${module.docUrl}#${lower(name)}${synopsis.attrs["idtype"] ?? ""}`,
          summary: null,
          deprecationNote: deprecationNote(usage, name),
          oldNameNote: oldNameNote(usage),
        },
      });
    }
  }

  // Links need every entry to be known, so the summaries come last.
  const byPage = new Map<string, ManualDirective[]>();
  const byName = new Map<string, ManualDirective[]>();
  const add = (
    map: Map<string, ManualDirective[]>,
    key: string,
    directive: ManualDirective,
  ): void => {
    const list = map.get(key);
    if (list) list.push(directive);
    else map.set(key, [directive]);
  };
  for (const { page, directive } of pending) {
    add(byPage, `${page}#${lower(directive.name)}`, directive);
    add(byName, lower(directive.name), directive);
  }
  const pick = (
    found: ManualDirective[] | undefined,
    section: boolean,
  ): ManualDirective | undefined =>
    found?.find((directive) => directive.section === section) ?? found?.[0];

  for (const stub of stubs) {
    const target = pick(
      byPage.get(`${stub.location}#${lower(stub.name)}`),
      false,
    );
    if (!target) {
      problems.push({
        kind: "unresolved-stub",
        message: `${stub.page}: ${stub.name} points at ${stub.location}, which has no such directive`,
      });
      continue;
    }
    if (target.name !== stub.name) {
      problems.push({
        kind: "stub-spelling",
        message: `${stub.page}: ${stub.name} is spelt ${target.name} on its real page (${stub.location})`,
      });
    }
    add(byPage, `${stub.page}#${lower(stub.name)}`, target);
  }

  const pageOf = new Map(modules.map((module) => [module.name, module.page]));
  const moduleUrls = new Map(
    modules.map((module) => [module.name, module.docUrl]),
  );
  // A text does not link to the entry it belongs to: the reader is there.
  const linksFor = (page: string, self: ManualDirective): LinkContext => ({
    pageUrl: `${docsBase}${page}.html`,
    moduleUrl: (name) => moduleUrls.get(name),
    directiveUrl(name, section, module) {
      const targetPage = module === undefined ? page : pageOf.get(module);
      const onPage = byPage.get(`${targetPage}#${lower(name)}`);
      const anywhere = byName.get(lower(name));
      const unique = anywhere?.length === 1 ? anywhere : undefined;
      const target = pick(onPage ?? unique, section);
      return target === self ? undefined : target?.docUrl;
    },
  });
  for (const { page, usage, directive } of pending) {
    const paragraph = usage ? childNamed(usage, "p") : undefined;
    if (!paragraph) continue;
    const markdown = inlineMarkdown(paragraph, linksFor(page, directive));
    // A few entries hold a placeholder such as "..." and nothing else, and
    // a few only announce the example that follows them.
    if (/[A-Za-z]/.test(markdown)) {
      directive.summary = shortenMarkdown(markdown, SUMMARY_LIMIT) || null;
    }
  }

  const docsRoot = docsBase.replace(/mod\/$/, "");
  return {
    version,
    modules,
    directives: pending.map(({ directive }) => directive),
    problems,
    stubs: stubs.length,
    upgrading: {
      root: parseXml(read(UPGRADING_PAGE), "upgrading.xml", entities),
      url: `${docsRoot}upgrading.html`,
    },
  };
}
