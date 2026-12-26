/**
 * Facts about the template tags of a file (`{{...}}`, as in Handlebars or
 * Mustache), for rules that compare lines.
 *
 * A template is not one configuration but many: a block tag keeps or drops
 * the lines it covers, and a line that is filled with text can turn into
 * any directive. Two lines with such a tag between them may never be in
 * the same rendered file, so a rule must not say that one contradicts or
 * repeats the other.
 */
import type {
  Comment,
  Directive,
  Document,
  Node,
  Section,
  TemplateLine,
} from "../ast.ts";

/**
 * What one template tag does to the rendered file:
 *
 * - "block": it opens, closes or switches a block (`{{#if x}}`, `{{/each}}`,
 *   `{{^x}}`, `{{else}}`, a raw block `{{{{raw}}}}`). The lines it covers
 *   are kept, dropped or repeated.
 * - "comment": `{{! note }}` or `{{!-- note --}}`. It renders to nothing.
 * - "content": anything else (`{{name}}`, `{{{name}}}`, `{{> partial}}`).
 *   It is replaced by text that the file does not show.
 */
export type TemplateTagKind = "block" | "comment" | "content";

const LONG_COMMENT_END = /--~?\}\}/g;
const TILDE = 126;

/**
 * Finds where the tags of one text end. A tag is `{{!-- ... --}}`, which
 * ends at the first `--}}` and so may hold `}}`, or else `{{ ... }}`, which
 * ends at the first `}}`.
 *
 * What a search did not find is kept: a later search of the same text has
 * the same answer. So a line of very many tags, or of very many `{{` with no
 * end, is read once and not once for each of them.
 */
function tagEnds(text: string): (index: number) => number {
  /** No `--}}` starts at or after this place. */
  let noLongEndFrom = Infinity;
  /** No `}}` starts at or after this place. */
  let noEndFrom = Infinity;
  /** Where the tag that starts with the `{{` at `index` ends, or -1 when it has no end. */
  return (index) => {
    let at = index + 2;
    if (text.charCodeAt(at) === TILDE) at++;
    if (text.startsWith("!--", at) && at + 3 < noLongEndFrom) {
      LONG_COMMENT_END.lastIndex = at + 3;
      const end = LONG_COMMENT_END.exec(text);
      if (end) return end.index + end[0].length;
      noLongEndFrom = at + 3;
    }
    if (index + 2 >= noEndFrom) return -1;
    const end = text.indexOf("}}", index + 2);
    if (end === -1) {
      noEndFrom = index + 2;
      return -1;
    }
    return end + 2;
  };
}
const RAW_BLOCK = /^\{\{\{\{/;
const COMMENT = /^\{\{~?\s*!/;
const BLOCK = /^\{\{\{?~?\s*(?:[#/^]|else\b)/;
const PARTIAL = /\{\{~?\s*>/;

/** The template tags of a text, in the order written. */
export function templateTags(text: string): string[] {
  const tags: string[] = [];
  const endOf = tagEnds(text);
  for (
    let start = text.indexOf("{{");
    start !== -1;
    start = text.indexOf("{{", start)
  ) {
    const end = endOf(start);
    // With no "}}" after this place, no later tag has an end either.
    if (end === -1) break;
    tags.push(text.slice(start, end));
    start = end;
  }
  return tags;
}

/**
 * Says what one tag is. See `TemplateTagKind`.
 *
 *     templateTagKind("{{#each hosts}}")   // "block"
 *     templateTagKind("{{! note }}")       // "comment"
 *     templateTagKind("{{> vhost}}")       // "content"
 */
export function templateTagKind(tag: string): TemplateTagKind {
  if (RAW_BLOCK.test(tag)) return "block";
  if (COMMENT.test(tag)) return "comment";
  return BLOCK.test(tag) ? "block" : "content";
}

/** What a block tag does to the blocks that are open: it opens one (1), closes one (-1) or switches one (0). */
type BlockStep = 1 | -1 | 0;

const RAW_CLOSE = /^\{\{\{\{~?\s*\//;
const SIGN = /^\{\{\{?~?\s*([#/^])\s*(~?\}\})?/;

function blockStep(tag: string): BlockStep {
  if (RAW_BLOCK.test(tag)) return RAW_CLOSE.test(tag) ? -1 : 1;
  const sign = SIGN.exec(tag);
  if (!sign) return 0;
  if (sign[1] === "/") return -1;
  // "{{^}}" alone is another way to write "{{else}}".
  return sign[1] === "^" && sign[2] !== undefined ? 0 : 1;
}

/** The steps of the block tags of a text, in the order written. */
const blockSteps = (tags: readonly string[]): BlockStep[] =>
  tags.filter((tag) => templateTagKind(tag) === "block").map(blockStep);

/**
 * True when the steps change a block that was open before them: they
 * close or switch one, or leave one of their own open.
 * `{{#if x}}a{{else}}b{{/if}}` does not: it opens and closes its own.
 */
function changesOuterBlock(steps: readonly BlockStep[]): boolean {
  let depth = 0;
  for (const step of steps) {
    if (step === 1) depth++;
    else if (depth === 0) return true;
    else if (step === -1) depth--;
  }
  return depth > 0;
}

/** A template tag found in the text, with its place. */
export interface TemplateTag {
  /** The tag as written, braces included. */
  text: string;
  /** Where the tag starts and ends in the text. */
  offset: number;
  end: number;
  kind: TemplateTagKind;
}

/**
 * A tag as a template engine would see it in plain text, on one line. As
 * for the parser, `{{` and `}}` alone are not enough, since both turn up
 * in configuration that is no template: what follows the braces has to be
 * a sign (`#`, `/`, `^`, `>`, `!`, `&`), a name or a path. None of these
 * is a tag: `{{"a":"%h"}}` (JSON), `/a{{2}}/` (a pattern), `${{ x }}`,
 * `%{ENV:{{x}}}`.
 */
const PLAIN_TAG =
  /(?<![{$\\])(?<!%\{[\w-]*:)(?:\{\{\{\{[^{}\n]*\}\}\}\}|\{\{\{?[~-]?[ \t]*(?:[#/^>!&]|[A-Za-z_@.])[^{}\n]*\}?\}\})/g;

/** The tags of a text that was not read as a template. */
function plainTags(text: string): TemplateTag[] {
  const found: TemplateTag[] = [];
  if (!text.includes("{{")) return found;
  for (const match of text.matchAll(PLAIN_TAG)) {
    found.push({
      text: match[0],
      offset: match.index,
      end: match.index + match[0].length,
      kind: templateTagKind(match[0]),
    });
  }
  return found;
}

const COMMENT_START = /\{\{~?!(--)?/y;
const SPACES = /\s*/y;

/**
 * The tags of a template line that are not part of a comment over several
 * lines. The parser marks the lines of such a comment (`TemplateLine.comment`),
 * but two of them can still carry tags that count: the line the comment
 * starts on can have block tags in front of it, and the line it ends on
 * can have block tags behind it.
 */
function liveTags(line: TemplateLine): string[] {
  let text = line.text.trimStart();
  if (line.comment) {
    // Tags count only when an unfinished comment tag follows them: the
    // line then starts the comment. Any other marked line is all comment.
    const leading: string[] = [];
    const endOf = tagEnds(text);
    let at = 0;
    while (text.startsWith("{{", at)) {
      const end = endOf(at);
      if (end === -1) break;
      leading.push(text.slice(at, end));
      SPACES.lastIndex = end;
      SPACES.test(text);
      at = SPACES.lastIndex;
    }
    COMMENT_START.lastIndex = at;
    return COMMENT_START.test(text) ? leading : [];
  }
  // A line that does not start with a tag starts with the end of a comment.
  if (!text.startsWith("{{")) {
    const end = text.indexOf("}}");
    text = end === -1 ? "" : text.slice(end + 2);
  }
  return templateTags(text);
}

/**
 * Says what a line of tags does as a whole: "content" when any tag on it
 * is filled with text, else "block" when it has a block tag, else
 * "comment". "code" for a line of a `<Perl>` or Lua body, which is no
 * template tag at all (`TemplateLine.code`).
 *
 * A line inside a comment that runs over several lines is "comment",
 * whatever its text looks like.
 */
export function templateLineKind(line: TemplateLine): TemplateTagKind | "code" {
  if (line.code) return "code";
  const kinds = liveTags(line).map(templateTagKind);
  if (kinds.includes("content")) return "content";
  if (kinds.includes("block")) return "block";
  // A line with no tag at all is text the template engine passes through.
  return kinds.length === 0 && !line.comment && !/\}\}/.test(line.text)
    ? "content"
    : "comment";
}

/** A place where the tags decide what the server gets to read. */
export interface TemplateMark {
  /** Where the tags start in the text. */
  offset: number;
  /**
   * "block" for block tags: on a line of their own, in front of a
   * statement, or in the arguments of a statement or the text of a comment
   * when they change a block that was open before them (the `{{/if}}` of
   * `{{#if x}}Listen 8080{{/if}}`). "content" for a line that is filled
   * with text.
   */
  kind: "block" | "content";
  /** The template line, or the statement the tags stand in front of or in. */
  node: Node;
}

export interface TemplateFacts {
  /**
   * True when the file was read with template tags on
   * (`Document.templates`). When false, `any`, `marks`, `separated`,
   * `span` and `inside` have nothing to say, whatever the text holds: see
   * `unreadTags`.
   */
  readonly enabled: boolean;
  /**
   * True when the file has a template tag on a line of its own or in front
   * of a statement, comment tags included. Tags inside an argument do not
   * count, unless they are block tags that have a mark (see
   * `TemplateMark.kind`); see `Argument.templated` for the others.
   */
  readonly any: boolean;
  /**
   * The block tags and the filled-in lines, in file order. Comment tags
   * are left out, since they render to nothing.
   */
  readonly marks: readonly TemplateMark[];
  /**
   * True when a line of the file is filled with text, such as
   * `{{> partial}}` or `{{extra_lines}}`. Such a line can turn into any
   * directive, so a rule that looks for a missing line cannot know that it
   * is missing.
   */
  readonly hasContentLine: boolean;
  /** True when the text pulls in another template with `{{> name}}`, on a line of its own or inside an argument. */
  readonly hasPartial: boolean;
  /** What a template line is. The same as `templateLineKind`, kept per line. */
  kindOf(line: TemplateLine): TemplateTagKind | "code";
  /**
   * True when a block tag or a filled-in line stands between the starts of
   * two nodes, in either order. One of them may then be rendered without
   * the other, or other lines may come between them.
   *
   *     Listen 80
   *     {{#if tls}}
   *     Listen 443          // separated from "Listen 80"
   *     {{/if}}
   *
   * Tags in front of the later node count; tags in front of the earlier
   * one do not, since both nodes come after them.
   */
  separated(a: Node, b: Node): boolean;
  /** The same, counting block tags only: lines filled with text are not looked at. */
  separatedByBlock(a: Node, b: Node): boolean;
  /**
   * A number that two nodes share exactly when `separated` is false for
   * them. With it a rule sorts nodes into groups once and need not compare
   * every pair.
   *
   * A node with a block tag in front of it belongs to the block the tag
   * opens. The nodes after it share its number only as long as that block
   * is open:
   *
   *     {{#if a}}Listen 8080          // 1
   *     Listen 8081                   // 1: still inside {{#if a}}
   *     {{/if}}
   *     {{#if b}}Listen 9090{{/if}}   // 3: the block ends on its own line
   *     Listen 9091                   // 4
   */
  span(node: Node): number;
  /** True when a block tag or a filled-in line stands inside a section, or block tags stand in front of it. */
  inside(section: Section): boolean;
  /**
   * True when the node stands inside a template block: a `{{#...}}` or
   * `{{^...}}` above it, or in front of it on its line, is still open
   * where the node starts. Such a node is only in some of the files the
   * template renders to, or is in them several times.
   *
   *     Listen 80             // false
   *     {{#if tls}}
   *     Listen 443            // true
   *     {{else}}
   *     Listen 8443           // true
   *     {{/if}}
   *     Listen 8080           // false
   *
   * A closing tag with no block to close is passed over. In a file read
   * with template tags switched off the answer comes from `unreadTags`.
   */
  inBlock(node: Node): boolean;
  /**
   * The template tags of a file that was read with template tags switched
   * off, in file order: the parser took them for plain text, so no
   * argument is marked `templated` and `marks` is empty, but the text may
   * still be a template. Empty when tags were read. `{{` in text that is
   * no tag is left out, such as a `LogFormat` in JSON.
   *
   *     // templates off
   *     Listen {{port}}       // one unread tag, kind "content"
   */
  readonly unreadTags: readonly TemplateTag[];
  /**
   * The unread tags on the lines of one node; for a section, those of its
   * opening tag. A node that has one is not what the server will read.
   */
  unreadTagsIn(node: Node): readonly TemplateTag[];
}

const NO_TAGS: readonly TemplateTag[] = [];

/**
 * The text of a statement that can hold tags of its own, and where it
 * ends: the arguments of a directive, the text of a comment (a template
 * engine does not know what a comment is), and for a section the
 * arguments of its opening tag with any text after the `>`. Null when
 * that text has no `{{`.
 */
function ownTags(
  node: Directive | Section | Comment,
): { text: string; end: number } | null {
  if (node.type === "comment") {
    return node.text.includes("{{")
      ? { text: node.text, end: node.range.end.offset }
      : null;
  }
  let text = node.rawArgs;
  let end = node.argsRange.end.offset;
  if (node.type === "section" && node.openTrailing) {
    text += ` ${node.openTrailing.text}`;
    end = node.openTrailing.range.end.offset;
  }
  return text.includes("{{") ? { text, end } : null;
}

/** How many of the sorted numbers are at or below `limit`. */
function countUpTo(sorted: readonly number[], limit: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle]! <= limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** True when one of the sorted offsets lies after `low` and at or before `high`. */
const between = (
  sorted: readonly number[],
  low: number,
  high: number,
): boolean => countUpTo(sorted, high) > countUpTo(sorted, low);

/** True when one of the sorted offsets lies between the starts of two nodes. */
function split(sorted: readonly number[], a: Node, b: Node): boolean {
  const first = a.range.start.offset;
  const second = b.range.start.offset;
  return between(sorted, Math.min(first, second), Math.max(first, second));
}

/**
 * Builds the template facts of a file. `nodes` is every node of the
 * document in file order.
 */
export function createTemplateFacts(
  document: Document,
  nodes: readonly Node[],
): TemplateFacts {
  const marks: TemplateMark[] = [];
  const kinds = new Map<TemplateLine, TemplateTagKind | "code">();
  /** Where block tags stand, with what they do to the open blocks. */
  const steps: { offset: number; steps: readonly BlockStep[] }[] = [];
  let any = false;
  let hasContentLine = false;
  const hasBraces = document.text.includes("{{");
  if (hasBraces && document.templates) {
    for (const node of nodes) {
      if (node.type !== "template") {
        if (node.templatePrefix) {
          const offset = node.templatePrefix.range.start.offset;
          any = true;
          marks.push({ offset, kind: "block", node });
          steps.push({
            offset,
            steps: blockSteps(templateTags(node.templatePrefix.text)),
          });
        }
        // Block tags in the arguments act after the statement has started.
        const own = ownTags(node);
        if (!own) continue;
        const inArgs = blockSteps(templateTags(own.text));
        if (inArgs.length === 0) continue;
        steps.push({ offset: own.end, steps: inArgs });
        if (changesOuterBlock(inArgs)) {
          any = true;
          marks.push({ offset: own.end, kind: "block", node });
        }
        continue;
      }
      const kind = templateLineKind(node);
      kinds.set(node, kind);
      if (kind === "code") continue;
      any = true;
      if (kind === "comment") continue;
      if (kind === "content") hasContentLine = true;
      const offset = node.range.start.offset;
      marks.push({ offset, kind, node });
      steps.push({ offset, steps: blockSteps(liveTags(node)) });
    }
  }
  const unreadTags =
    hasBraces && !document.templates ? plainTags(document.text) : NO_TAGS;
  for (const tag of unreadTags) {
    if (tag.kind === "block") {
      steps.push({ offset: tag.offset, steps: [blockStep(tag.text)] });
    }
  }
  // File order is offset order, except that a prefix starts before its node.
  marks.sort((a, b) => a.offset - b.offset);
  steps.sort((a, b) => a.offset - b.offset);
  const offsets = marks.map((mark) => mark.offset);
  const blockOffsets = marks
    .filter((mark) => mark.kind === "block")
    .map((mark) => mark.offset);
  // How many blocks are open after each place of `steps`.
  const stepOffsets = steps.map((step) => step.offset);
  const openAfter: number[] = [];
  let open = 0;
  for (const entry of steps) {
    for (const step of entry.steps) open = Math.max(0, open + step);
    openAfter.push(open);
  }
  const unreadOffsets = unreadTags.map((tag) => tag.offset);

  return {
    enabled: document.templates,
    any,
    marks,
    hasContentLine,
    hasPartial: PARTIAL.test(document.text),
    kindOf: (line) => kinds.get(line) ?? templateLineKind(line),
    separated: (a, b) => split(offsets, a, b),
    separatedByBlock: (a, b) => split(blockOffsets, a, b),
    span: (node) => countUpTo(offsets, node.range.start.offset),
    inside: (section) =>
      section.templatePrefix !== null ||
      between(offsets, section.range.start.offset, section.range.end.offset),
    inBlock(node) {
      // The tags in front of a statement start before it; its own do not.
      const before = countUpTo(stepOffsets, node.range.start.offset - 1);
      return before > 0 && openAfter[before - 1]! > 0;
    },
    unreadTags,
    unreadTagsIn(node) {
      if (unreadTags.length === 0) return NO_TAGS;
      const start = node.range.start.offset;
      const end =
        node.type === "section"
          ? (node.openTrailing?.range.end.offset ?? node.openRange.end.offset)
          : node.range.end.offset;
      const from = countUpTo(unreadOffsets, start - 1);
      const to = countUpTo(unreadOffsets, end - 1);
      return to > from ? unreadTags.slice(from, to) : NO_TAGS;
    },
  };
}
