/**
 * Completion. What is offered depends on where the cursor stands:
 *
 * - at the start of a line: the directives and sections that may stand
 *   there, a section as its opening and closing tag;
 * - after `</`: the closing tag of the sections that are open;
 * - after a directive that takes On or Off: those two words;
 * - after `LoadModule` and inside `<IfModule>`: module names;
 * - after `${`: the names of the `Define` lines;
 * - in a comment: the comments that switch rules off, and rule ids.
 *
 * In a text the checker does not take for Apache configuration, only the
 * last of these is offered.
 */
import {
  CompletionItemKind,
  CompletionItemTag,
  InsertTextFormat,
  MarkupKind,
  type CompletionItem,
} from "vscode-languageserver";
import type { NodeContext } from "../core/analysis/index.ts";
import { nameIs, type Directive, type Section } from "../core/ast.ts";
import type { Catalog, CatalogDirective } from "../core/catalog.ts";
import { defaultRules } from "../core/lint.ts";
import {
  mayStandAt,
  placeAnswer,
  type PlaceQuestion,
} from "../core/rules/structure.ts";
import { isVersion, serverAtLeast } from "../core/rules/types.ts";
import type { Analysis, Point, Span } from "./analysis.ts";
import { describeDirective, describeModule } from "./describe.ts";

export interface RuleName {
  id: string;
  description: string;
}

export interface CompletionOptions {
  /** False for an editor that cannot insert snippets. Default true. */
  snippets?: boolean;
  /** The rules offered in comments. Default: every rule of the checker. */
  rules?: readonly RuleName[];
  /**
   * True when the checker says the text is not Apache configuration. Names
   * of directives would only be in the way then. The comments that switch
   * rules off are still completed: one of them is the way to say that the
   * checker is wrong.
   */
  foreign?: boolean;
}

/** What an item carries so its documentation can be added when it is selected. */
export type CompletionData =
  | { kind: "directive"; name: string; section: boolean }
  | { kind: "module"; name: string };

const SUPPRESSIONS: readonly { text: string; detail: string }[] = [
  {
    text: "httpd-lint: disable-next-line",
    detail: "Switch rules off for the next line",
  },
  {
    text: "httpd-lint: disable",
    detail: "Switch rules off from here to the end of the file",
  },
  {
    text: "httpd-lint: enable",
    detail: "Switch rules on again after a disable comment",
  },
];

const span = (line: number, start: number, end: number): Span => ({
  start: { line, character: start },
  end: { line, character: end },
});

/** Text that a snippet inserts as it is. */
const escapeSnippet = (text: string): string =>
  text.replace(/[\\$}]/g, (ch) => `\\${ch}`);

/**
 * The word a section's opening tag asks for, taken from the manual's syntax
 * line; null for a tag without arguments.
 *
 *     "<Directory directory-path> ... </Directory>"   // "directory-path"
 *     "<IfModule [!]module-file|module-identifier> …" // "module-file|module-identifier"
 *     "<RequireAll> ... </RequireAll>"                // null
 */
export function sectionArgumentHint(syntax: string): string | null {
  const inside = /^<\S+?(?:\s+([^>]*?))?\s*>/.exec(syntax)?.[1];
  if (!inside) return null;
  const word = inside
    .split(/\s+/)
    .map((token) => token.replace(/^\[!\]/, ""))
    .find(
      (token) => token !== "" && !token.startsWith("[") && !/^\.+$/.test(token),
    );
  return word ?? null;
}

/** Whether a name is offered at a place, and how sure it is that it works there. */
export type Standing =
  /** The server takes it here. */
  | "yes"
  /** The server takes it only when the file is included inside a section. */
  | "elsewhere"
  /** The server refuses it here. */
  | "no";

/**
 * Whether a directive or section is offered at a place. The answer is the
 * checker's own: `placeAnswer` of the rule about places, so completion never
 * offers what that rule calls an error.
 *
 * Two things are added for the list. A file that may be included somewhere
 * can start inside any section, so the checker rules nothing out at its top.
 * There the question is asked again as if the top were the top of the server
 * config, and what would be refused then is "elsewhere": offered, after the
 * names that work in both cases. And in a `.htaccess` file a directive of
 * the server config works only when `AllowOverrideList` names it. The
 * checker warns about it, so it is not offered.
 */
export function standingAt(
  entry: CatalogDirective,
  context: NodeContext,
  question: PlaceQuestion = {},
): Standing {
  const { stands: answer, needsOverrideList } = placeAnswer(
    entry,
    context,
    question,
  );
  if (answer === "no" || needsOverrideList) return "no";
  if (context.fileKind === "htaccess") return "yes";
  if (answer === "yes" || question.topKnown || context.inMacro) return "yes";
  const atTop = mayStandAt(entry, context, { ...question, topKnown: true });
  return atTop === "no" ? "elsewhere" : "yes";
}

/**
 * What a section's item inserts. On a line that already has text after the
 * name, such as the arguments of a tag whose name is being changed, only
 * the name is written: a whole section there would stand in front of the
 * old arguments.
 */
function sectionText(
  entry: CatalogDirective,
  snippets: boolean,
  nameOnly: boolean,
): string {
  if (nameOnly) return `<${entry.name}`;
  const hint = sectionArgumentHint(entry.syntax);
  if (!snippets) return hint === null ? `<${entry.name}>` : `<${entry.name} `;
  const open =
    hint === null
      ? `<${entry.name}>`
      : `<${entry.name} \${1:${escapeSnippet(hint)}}>`;
  return `${open}\n\t$0\n</${entry.name}>`;
}

function nameItems(
  analysis: Analysis,
  line: number,
  replace: Span,
  only: "sections" | "all",
  snippets: boolean,
  nameOnly: boolean,
): CompletionItem[] {
  const around = analysis.enclosing(line);
  const { model, options, catalog } = analysis;
  const context = model.inside(around.at(-1) ?? null);
  // A release the user has named decides what only some releases refuse.
  const named =
    options.serverVersion !== undefined && isVersion(options.serverVersion);
  const question: PlaceQuestion = {
    topKnown: model.wholeConfig || !model.isFragment,
    ...(named
      ? {
          serverAtLeast: (version) =>
            serverAtLeast({ options, catalog }, version),
        }
      : {}),
  };
  const modules = model.modules;
  const seen = new Set<string>();
  const items: CompletionItem[] = [];
  for (const entry of catalog.directives) {
    if (only === "sections" && !entry.section) continue;
    const key = `${entry.section ? "<" : ""}${entry.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    const standing = standingAt(entry, context, question);
    if (standing === "no") continue;
    seen.add(key);
    // What surely works here comes first, then what works only when the
    // file is included in the right section, then the directives of a
    // module the file does not load.
    const missing = modules.isAvailable(entry.name, entry.section) === "no";
    const order = missing ? "3" : standing === "elsewhere" ? "2" : "1";
    const rank = `${order}${entry.section ? "1" : "0"}`;
    const data: CompletionData = {
      kind: "directive",
      name: entry.name,
      section: entry.section,
    };
    items.push({
      label: entry.section ? `<${entry.name}>` : entry.name,
      kind: entry.section
        ? CompletionItemKind.Struct
        : CompletionItemKind.Keyword,
      detail: missing
        ? `${entry.description} (${entry.module} is not loaded)`
        : entry.description,
      sortText: `${rank}${entry.name.toLowerCase()}`,
      // The editor compares this with what is typed, with or without "<".
      filterText:
        entry.section && only === "sections" ? `<${entry.name}` : entry.name,
      textEdit: {
        range: replace,
        newText: entry.section
          ? sectionText(entry, snippets, nameOnly)
          : entry.name,
      },
      ...(entry.section && snippets && !nameOnly
        ? { insertTextFormat: InsertTextFormat.Snippet }
        : {}),
      ...(entry.deprecated ? { tags: [CompletionItemTag.Deprecated] } : {}),
      data,
    });
  }
  return items;
}

function closingItems(
  analysis: Analysis,
  line: number,
  replace: Span,
): CompletionItem[] {
  // The innermost open section is the one to close next.
  return analysis
    .enclosing(line)
    .toReversed()
    .filter((section) => section.name !== "")
    .map((section, index) => ({
      label: `</${section.name}>`,
      kind: CompletionItemKind.Struct,
      detail: `Closes the <${section.name}> of line ${section.openRange.start.line + 1}`,
      sortText: String(index).padStart(3, "0"),
      filterText: `</${section.name}>`,
      preselect: index === 0,
      textEdit: { range: replace, newText: `</${section.name}>` },
    }));
}

function plainItems(
  values: Iterable<string>,
  replace: Span,
  kind: CompletionItemKind,
  detail?: string,
): CompletionItem[] {
  return [...new Set(values)].map((value) => ({
    label: value,
    kind,
    ...(detail ? { detail } : {}),
    textEdit: { range: replace, newText: value },
  }));
}

function moduleItems(
  analysis: Analysis,
  replace: Span,
  withSourceFiles: boolean,
): CompletionItem[] {
  const loaded = new Set(
    analysis.model.modules.loadLines.map((line) => line.identifier),
  );
  const items: CompletionItem[] = [];
  for (const module of analysis.catalog.modules) {
    const names = [module.identifier];
    if (withSourceFiles) names.push(module.sourceFile);
    else if (module.builtIn) continue;
    for (const name of names) {
      if (!name) continue;
      const data: CompletionData = { kind: "module", name };
      items.push({
        label: name,
        kind: CompletionItemKind.Module,
        detail: module.description,
        // In <IfModule>, the modules this file loads come first.
        sortText: `${withSourceFiles && loaded.has(module.identifier) ? "0" : "1"}${name}`,
        textEdit: { range: replace, newText: name },
        data,
      });
    }
  }
  return items;
}

function defineNames(analysis: Analysis): string[] {
  const names = analysis.model.defines.lines
    .filter((line) => line.kind === "define" && line.name)
    .map((line) => line.name!);
  return [...names, ...(analysis.options.knownDefines ?? [])];
}

function macroNames(analysis: Analysis): string[] {
  const names: string[] = [];
  for (const node of analysis.model.nodes) {
    if (node.type !== "section" || !nameIs(node, "Macro")) continue;
    const name = node.args[0];
    if (name && !name.templated) names.push(name.value);
  }
  return names;
}

function logFormatNicknames(analysis: Analysis): string[] {
  return analysis.model
    .everyDirective("LogFormat")
    .filter((line) => line.args.length >= 2 && !line.args[1]!.templated)
    .map((line) => line.args[1]!.value);
}

/**
 * True when the first argument is On or Off: for a directive the server
 * reads as a flag, and for one whose syntax line lists both words, such as
 * `UseCanonicalName On|Off|DNS`.
 */
export function takesOnOrOff(entry: CatalogDirective): boolean {
  if (entry.args === "FLAG") return true;
  const choices = (entry.syntax.split(/\s+/)[1] ?? "").toLowerCase().split("|");
  return choices.includes("on") && choices.includes("off");
}

function commentItems(
  line: number,
  before: string,
  rules: readonly RuleName[],
): CompletionItem[] {
  const hash = before.indexOf("#");
  const comment = before.slice(hash + 1);
  const listing =
    /^\s*httpd-lint:\s*(?:disable-next-line|disable|enable)[ \t,]+(?:[^\s,]+[ \t,]+)*([^\s,]*)$/.exec(
      comment,
    );
  if (listing) {
    const partial = listing[1]!;
    const listed = new Set(comment.split(/[\s,]+/));
    const replace = span(line, before.length - partial.length, before.length);
    return rules
      .filter((rule) => !listed.has(rule.id) || rule.id === partial)
      .map((rule) => ({
        label: rule.id,
        kind: CompletionItemKind.EnumMember,
        detail: rule.description,
        textEdit: { range: replace, newText: rule.id },
      }));
  }
  const typed = comment.trimStart();
  const replace = span(line, before.length - typed.length, before.length);
  return SUPPRESSIONS.filter(({ text }) => text.startsWith(typed)).map(
    ({ text, detail }, index) => ({
      label: text,
      kind: CompletionItemKind.Snippet,
      detail,
      sortText: String(index),
      textEdit: { range: replace, newText: `${text} ` },
    }),
  );
}

function argumentItems(
  analysis: Analysis,
  node: Directive | Section,
  point: Point,
  before: string,
): CompletionItem[] {
  const offset = analysis.offsetAt(point);
  if (node.type === "section") {
    const bracket = node.closingBracket;
    if (bracket && offset > bracket.start.offset) return [];
  }
  const word = /[^ \t]*$/.exec(before)![0];
  const inside = node.args.findIndex(
    (arg) => arg.range.start.offset < offset && offset <= arg.range.end.offset,
  );
  const index =
    inside !== -1
      ? inside
      : node.args.filter((arg) => arg.range.end.offset <= offset - word.length)
          .length;
  // A leading "!" or quote stays; only the name after it is replaced.
  const lead = /^["'!]*/.exec(word)![0].length;
  const replace = span(
    point.line,
    point.character - word.length + lead,
    point.character,
  );

  if (node.type === "section") {
    if (index !== 0) return [];
    if (nameIs(node, "IfModule")) return moduleItems(analysis, replace, true);
    if (nameIs(node, "IfDefine")) {
      return plainItems(
        defineNames(analysis),
        replace,
        CompletionItemKind.Variable,
      );
    }
    return [];
  }

  if (nameIs(node, "LoadModule")) {
    if (index === 0) return moduleItems(analysis, replace, false);
    const module = analysis.catalog.module(node.args[0]?.value ?? "");
    if (index !== 1 || !module?.sourceFile) return [];
    const file = `modules/${module.sourceFile.replace(/\.c$/, ".so")}`;
    return plainItems([file], replace, CompletionItemKind.File);
  }
  if (nameIs(node, "Use") && index === 0) {
    return plainItems(
      macroNames(analysis),
      replace,
      CompletionItemKind.Function,
    );
  }
  if (nameIs(node, "CustomLog", "GlobalLog") && index === 1) {
    return plainItems(
      logFormatNicknames(analysis),
      replace,
      CompletionItemKind.Constant,
      "A LogFormat nickname of this file",
    );
  }
  const entry = analysis.catalog.directive(node.name, false);
  if (entry && index === 0 && takesOnOrOff(entry)) {
    return plainItems(["On", "Off"], replace, CompletionItemKind.Value);
  }
  return [];
}

/** The completion items for a cursor position. */
export function completionsAt(
  analysis: Analysis,
  point: Point,
  options: CompletionOptions = {},
): CompletionItem[] {
  const snippets = options.snippets ?? true;
  const text = analysis.lineText(point.line);
  const before = text.slice(0, point.character);
  const after = text.slice(point.character);
  const firstLine = analysis.firstLineOf(point.line);
  const continued = firstLine !== point.line;
  const statement = analysis.startingOn(firstLine);

  if (!continued && /^[ \t]*#/.test(before)) {
    // With this setting the comments that switch rules off are plain text.
    if (analysis.options.inlineConfig === false) return [];
    const rules =
      options.rules ??
      defaultRules.map(({ meta }) => ({
        id: meta.id,
        description: meta.description,
      }));
    return commentItems(point.line, before, rules);
  }
  if (options.foreign) return [];
  // A comment or a line of program code that a backslash carried on.
  if (statement?.type === "comment" || statement?.type === "template") {
    return [];
  }

  const reference = before.lastIndexOf("${");
  if (reference !== -1 && !before.includes("}", reference)) {
    const rest = /^[\w.:-]*/.exec(after)![0];
    const closed = after[rest.length] === "}";
    const replace = span(
      point.line,
      reference + 2,
      point.character + rest.length,
    );
    return [...new Set(defineNames(analysis))].map((name) => ({
      label: name,
      kind: CompletionItemKind.Variable,
      detail: "Set with Define",
      filterText: name,
      textEdit: { range: replace, newText: closed ? name : `${name}}` },
    }));
  }

  const name = continued ? null : /^[ \t]*(<\/?)?([^\s<>"']*)$/.exec(before);
  if (name) {
    const start = point.character - name[2]!.length - (name[1]?.length ?? 0);
    if (name[1] === "</") {
      const rest = /^[^\s>]*>?/.exec(after)![0];
      const replace = span(point.line, start, point.character + rest.length);
      return closingItems(analysis, point.line, replace);
    }
    const rest = /^[\w:.-]*/.exec(after)![0];
    const replace = span(point.line, start, point.character + rest.length);
    return nameItems(
      analysis,
      point.line,
      replace,
      name[1] === "<" ? "sections" : "all",
      snippets,
      after.slice(rest.length).trim() !== "",
    );
  }

  if (statement?.type !== "directive" && statement?.type !== "section") {
    return [];
  }
  return argumentItems(analysis, statement, point, before);
}

/** Adds the documentation to an item the user has moved to. */
export function resolveCompletion(
  item: CompletionItem,
  catalog: Catalog,
): CompletionItem {
  // The data went to the editor and came back: it is read as something unknown.
  const data = (item as CompletionItem | null)?.data as
    | CompletionData
    | undefined;
  let markdown: string | undefined;
  if (typeof data?.name !== "string") return item;
  if (data.kind === "directive") {
    const entry = catalog.directive(data.name, data.section);
    if (entry) markdown = describeDirective(entry, catalog);
  } else if (data.kind === "module") {
    const module = catalog.module(data.name);
    if (module) markdown = describeModule(module);
  }
  return markdown
    ? { ...item, documentation: { kind: MarkupKind.Markdown, value: markdown } }
    : item;
}
