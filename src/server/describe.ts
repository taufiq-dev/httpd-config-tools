/** The Markdown text shown for a directive, a section or a module, in hovers and in the completion list. */
import type {
  Catalog,
  CatalogDirective,
  CatalogModule,
} from "../core/catalog.ts";

/**
 * Inline code. The fence is one backtick longer than the longest run of
 * backticks in the text, as Markdown asks: a code span ends at a run of the
 * same length as the one it starts with. So no text can end the span early
 * and go on as a link or an image. The text may come from the file that is
 * open, and anyone may have written it.
 *
 *     code("Listen 80")  // `Listen 80`
 *     code("a``b")       // ``` a``b ```
 */
export function code(text: string): string {
  // A code span is one line. A line break in it would also let a blank line
  // end the paragraph, and with it the span.
  const line = text.replace(/\s*[\r\n]+\s*/g, " ");
  // Nothing can stand between two fences, so an empty text is given as a
  // pair of quotes.
  if (line === "") return '`""`';
  let longest = 0;
  for (const run of line.match(/`+/g) ?? []) {
    longest = Math.max(longest, run.length);
  }
  const fence = "`".repeat(longest + 1);
  // A backtick at either end would join the fence. One space on each side
  // is taken off again by the reader; so is a pair of spaces that the text
  // has itself, unless it is spaces only.
  const padded =
    longest > 0 ||
    (line.startsWith(" ") && line.endsWith(" ") && line.trim() !== "");
  return padded ? `${fence} ${line} ${fence}` : `${fence}${line}${fence}`;
}

/** `<Directory>` for a section, the bare name for a directive. */
export function displayName(entry: CatalogDirective): string {
  return entry.section ? `<${entry.name}>` : entry.name;
}

function moduleLine(entry: CatalogDirective, catalog: Catalog): string {
  const module = catalog.module(entry.module);
  const name = module?.identifier
    ? `${entry.module} (${code(module.identifier)})`
    : entry.module;
  const others = catalog
    .definitions(entry.name)
    .filter(
      (other) =>
        other.section === entry.section && other.module !== entry.module,
    )
    .map((other) => other.module);
  return others.length > 0 ? `${name}, also ${others.join(", ")}` : name;
}

/**
 * A name of an earlier release that this one no longer has. The catalog
 * keeps it to say what to use now. It has no table entry, and the module it
 * names is a stand-in, so no module, no syntax and no contexts are shown:
 * only when the name went, what to do about the line, and the note of the
 * manual.
 */
function describeRemoved(entry: CatalogDirective, release: string): string {
  const went = `**${displayName(entry)}** was removed in httpd ${release}.`;
  return [
    entry.advice ? `${went} ${entry.advice}` : went,
    entry.removed,
    `[Apache manual](${entry.docUrl})`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Everything the catalog says about one directive or section: what it does,
 * how it is written, where it may stand, and a link to the manual.
 */
export function describeDirective(
  entry: CatalogDirective,
  catalog: Catalog,
): string {
  if (entry.removedIn !== undefined) {
    return describeRemoved(entry, entry.removedIn);
  }
  const facts: string[] = [];
  const fact = (label: string, value: string | null | undefined): void => {
    if (value) facts.push(`- ${label}: ${value}`);
  };
  fact("Syntax", entry.syntax ? code(entry.syntax) : null);
  fact("Default", entry.default ? code(entry.default) : null);
  fact("Context", entry.contexts.join(", "));
  fact("Override", entry.override.join(", "));
  fact("Module", moduleLine(entry, catalog));
  fact("Status", entry.status);
  fact("Compatibility", entry.compatibility);

  const parts = [`**${displayName(entry)}**`];
  // For a removed name the description is often the reason itself: said once.
  if (entry.description && entry.description !== entry.removed) {
    parts.push(entry.description);
  }
  if (entry.removed) {
    parts.push(`The server refuses this name: ${entry.removed}`);
  }
  if (entry.deprecated) parts.push(`Deprecated: ${entry.deprecated}`);
  // What to do about the line, in a sentence of its own: the two texts
  // above are the server's and the manual's, and do not always say.
  if (entry.advice && (entry.removed || entry.deprecated)) {
    parts.push(entry.advice);
  }
  if (facts.length > 0) parts.push(facts.join("\n"));
  if (entry.summary) parts.push(entry.summary);
  parts.push(`[Apache manual: ${displayName(entry)}](${entry.docUrl})`);
  return parts.join("\n\n");
}

/** What the catalog says about a module, with both names `<IfModule>` accepts. */
export function describeModule(module: CatalogModule): string {
  const facts: string[] = [];
  if (module.identifier) {
    facts.push(`- Name for LoadModule: ${code(module.identifier)}`);
  }
  if (module.sourceFile) {
    facts.push(`- Source file: ${code(module.sourceFile)}`);
  }
  if (module.status) facts.push(`- Status: ${module.status}`);
  if (module.builtIn) {
    facts.push("- Part of every server. It needs no LoadModule line.");
  }
  const parts = [`**${module.name}**`];
  if (module.description) parts.push(module.description);
  if (facts.length > 0) parts.push(facts.join("\n"));
  parts.push(`[Apache manual: ${module.name}](${module.docUrl})`);
  return parts.join("\n\n");
}
