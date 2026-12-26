/** Turns the manual's inline markup into plain text and into Markdown. */
import { rawText, type XmlElement, type XmlNode } from "./xml.ts";

/** What the Markdown writer needs to know about the page a text is on. */
export interface LinkContext {
  /** The address of the page, used to resolve relative links. */
  pageUrl: string;
  /** The address of a directive's entry, or undefined when the manual has none. */
  directiveUrl(
    name: string,
    section: boolean,
    module: string | undefined,
  ): string | undefined;
  /** The address of a module's page, or undefined when the manual has none. */
  moduleUrl(name: string): string | undefined;
}

const collapse = (text: string): string => text.replace(/\s+/g, " ");

/**
 * Plain text of an element: markup dropped, whitespace collapsed.
 * `<br/>` becomes `lineBreak`, so a two-line syntax keeps its two lines.
 */
export function plainText(
  node: XmlElement | undefined,
  lineBreak: string = " ",
): string | null {
  if (node === undefined) return null;
  const marker = "\u0000";
  const walk = (child: XmlNode): string => {
    if (typeof child === "string") return collapse(child);
    if (child.name === "br") return marker;
    return child.children.map(walk).join("");
  };
  const lines = walk(node)
    .split(marker)
    .map((line) => collapse(line).trim())
    .filter((line) => line !== "");
  return lines.length === 0 ? null : lines.join(lineBreak);
}

const escapeMarkdown = (text: string): string =>
  text.replace(/([\\`*_[\]<])/g, "\\$1");

/** A Markdown code span, with longer fences when the text holds a backtick. */
export function codeSpan(text: string): string {
  const body = collapse(text).trim();
  if (body === "") return "";
  return body.includes("`") ? `\`\` ${body} \`\`` : `\`${body}\``;
}

function resolveHref(href: string, pageUrl: string): string {
  try {
    return new URL(href, pageUrl).href;
  } catch {
    return href;
  }
}

function wrap(mark: string, text: string): string {
  const body = text.trim();
  return body === "" ? "" : `${mark}${body}${mark}`;
}

function directiveReference(node: XmlElement, links: LinkContext): string {
  const text = collapse(rawText(node)).trim();
  const section = node.attrs["type"] === "section";
  const label = codeSpan(section ? `<${text}>` : text);
  const url = links.directiveUrl(
    node.attrs["name"] ?? text,
    section,
    node.attrs["module"],
  );
  return url === undefined ? label : `[${label}](${url})`;
}

function rfcReference(node: XmlElement): string {
  const number = rawText(node).trim();
  const section = node.attrs["section"];
  const anchor = section === undefined ? "" : `#section-${section}`;
  return `[RFC ${number}](https://www.rfc-editor.org/rfc/rfc${number}${anchor})`;
}

/** Markdown for inline content: code, emphasis, and links to directives, modules and pages. */
export function inlineMarkdown(node: XmlNode, links: LinkContext): string {
  const walk = (child: XmlNode): string => {
    if (typeof child === "string") return escapeMarkdown(collapse(child));
    const inner = (): string => child.children.map(walk).join("");
    switch (child.name) {
      case "code":
      case "program":
        return codeSpan(rawText(child));
      case "var":
      case "em":
      case "dfn":
        return wrap("*", inner());
      case "strong":
        return wrap("**", inner());
      case "br":
        return " ";
      case "directive":
        return directiveReference(child, links);
      case "module": {
        const name = rawText(child).trim();
        const url = links.moduleUrl(name);
        const label = escapeMarkdown(name);
        return url === undefined ? label : `[${label}](${url})`;
      }
      case "a": {
        const label = inner().trim();
        const href = child.attrs["href"];
        if (href === undefined || label === "") return label;
        return `[${label}](${resolveHref(href, links.pageUrl)})`;
      }
      case "rfc":
        return rfcReference(child);
      case "img":
        return "";
      default:
        return inner();
    }
  };
  const text =
    typeof node === "string" ? walk(node) : node.children.map(walk).join("");
  return collapse(text).trim();
}

/** Words that end in a full stop without ending a sentence. */
const ABBREVIATION = /(?:^|[\s(*"'])(?:e\.g|i\.e|etc|vs|cf|resp|incl)$/i;

/** Marks that may close a sentence after its full stop: a quote, a bracket, the end of emphasis. */
const CLOSERS = /["')\]*]/;

/**
 * True when the text before `end` closes a sentence: a full stop, question
 * mark or exclamation mark, with nothing but closing marks after it.
 */
function closesSentence(text: string, end: number): boolean {
  let mark = end - 1;
  while (mark >= 0 && CLOSERS.test(text[mark] ?? "")) mark--;
  const char = text[mark];
  if (char !== "." && char !== "?" && char !== "!") return false;
  return !ABBREVIATION.test(text.slice(0, mark));
}

/**
 * The places where a Markdown text may be cut without breaking a sentence,
 * a code span or a link: the offsets just after each sentence, the end of
 * the text included when a sentence ends there.
 */
function sentenceEnds(text: string, markdown: boolean): number[] {
  const ends: number[] = [];
  let codeFence = 0;
  let labelDepth = 0;
  let inTarget = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (!markdown) {
      if (char === " " && closesSentence(text, i)) ends.push(i);
      continue;
    }
    if (char === "`") {
      let run = 1;
      while (text[i + run] === "`") run++;
      if (codeFence === 0) codeFence = run;
      else if (codeFence === run) codeFence = 0;
      i += run - 1;
      continue;
    }
    if (codeFence > 0) continue;
    if (char === "\\") {
      i++;
      continue;
    }
    if (inTarget) {
      if (char === ")") inTarget = false;
      continue;
    }
    if (char === "[") labelDepth++;
    else if (char === "]" && labelDepth > 0) {
      labelDepth--;
      if (labelDepth === 0 && text[i + 1] === "(") inTarget = true;
    }
    if (labelDepth > 0) continue;
    if (char === " " && closesSentence(text, i)) ends.push(i);
  }
  if (closesSentence(text, text.length)) ends.push(text.length);
  return ends;
}

/** Last words that show a text stops in the middle of its sentence. */
const UNFINISHED =
  /\b(?:a|an|and|are|as|be|by|example|for|in|is|like|of|one|or|such|that|the|to|with)$/i;

/** Words of a sentence that only points at a list or an example below it. */
const POINTS_BELOW = /\b(?:follows?|following|below|examples?)\b/i;

/**
 * Makes a sentence of a text that has no sentence end in it, or gives ""
 * when it is no sentence: a text that stops in mid-air, or one that only
 * announces what follows it in the manual.
 */
function finishFragment(text: string): string {
  const body = text.replace(/[:,]$/, "");
  const announces = body !== text;
  if (!/[\w"')\]*`]$/.test(body)) return "";
  if (UNFINISHED.test(body.replace(/[^\w]+$/, ""))) return "";
  if (announces && POINTS_BELOW.test(body)) return "";
  return `${body}.`;
}

/**
 * Shortens Markdown to whole sentences: as many as fit in `limit`
 * characters, and always the first one, however long. What follows the
 * last sentence end is dropped, so the result always ends a sentence. A
 * text with no sentence end at all is closed with a full stop when it reads
 * as a sentence; otherwise the result is "".
 */
export function shortenMarkdown(text: string, limit: number): string {
  return shorten(text, limit, true);
}

/** The same for plain text, where a backtick or a bracket is just a character. */
export function shortenText(text: string, limit: number): string {
  return shorten(text, limit, false);
}

function shorten(text: string, limit: number, markdown: boolean): string {
  const ends = sentenceEnds(text, markdown);
  const first = ends[0];
  if (first === undefined) return finishFragment(text);
  return text.slice(0, ends.findLast((end) => end <= limit) ?? first);
}
