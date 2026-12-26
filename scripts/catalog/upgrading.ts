/**
 * Reads the manual's page on upgrading from httpd 2.2
 * (`docs/manual/upgrading.xml`): the directive names 2.4 no longer has,
 * with what the page says to use instead, and what it says about names
 * that are still there but have lost their effect or got a new name.
 */
import { plainText, shortenText } from "./markdown.ts";
import { rawText, type XmlElement } from "./xml.ts";

/** A directive of httpd 2.2 that 2.4 does not have. */
export interface GoneName {
  name: string;
  /** The item of the page that says so, as plain text. */
  advice: string;
  /** The id of the page section the item is in, for a link. */
  section: string;
}

export interface Upgrading {
  gone: GoneName[];
  /** The item about a directive, by the directive's name in lower case. Only items that start with the directive they are about. */
  notes: Map<string, string>;
}

/** The sections that are about configuration files; the others are about building the server. */
const CONFIG_SECTIONS: ReadonlySet<string> = new Set(["run-time", "misc"]);

/** The longest advice kept, unless its first sentence alone is longer. */
const ADVICE_LIMIT = 400;

/**
 * An item of the page as advice that can stand alone: whole sentences,
 * without the module name some items start with and without a closing
 * pointer to another part of the manual, whose link is lost here.
 */
function adviceOf(item: XmlElement): string | null {
  const text = plainText(item);
  if (text === null) return null;
  const own = text
    .replace(/^mod_\w+:\s*/, "")
    .replace(/\s+See also [^.]*\.$/, "");
  return shortenText(own, ADVICE_LIMIT) || null;
}

/** How the page says that a name is gone. */
const SAYS_GONE =
  /\b(?:has|have) been (?:removed|replaced)\b|\bno longer supported\b/;

/**
 * What a directive name looks like when the page writes it as plain text:
 * one word of letters and digits with a capital at the start, another one
 * further on, and enough small letters to be no abbreviation.
 */
function looksLikeDirective(word: string): boolean {
  if (!/^[A-Z][A-Za-z0-9]{7,}$/.test(word)) return false;
  const capitals = word.match(/[A-Z]/g)?.length ?? 0;
  const small = word.match(/[a-z]/g)?.length ?? 0;
  return capitals >= 2 && small >= 3;
}

const isItem = (element: XmlElement): boolean =>
  element.name === "li" || element.name === "p";

/** The `<li>` and `<p>` elements below a node that hold no other such element, each with the id of its section. */
function items(
  node: XmlElement,
  section: string,
  out: { item: XmlElement; section: string }[],
): void {
  const inside =
    node.name === "section" ? (node.attrs["id"] ?? section) : section;
  const elements = node.children.filter(
    (child): child is XmlElement => typeof child !== "string",
  );
  const nested = (element: XmlElement): boolean =>
    element.children.some(
      (child) => typeof child !== "string" && (isItem(child) || nested(child)),
    );
  if (isItem(node) && !nested(node)) {
    out.push({ item: node, section: inside });
    return;
  }
  for (const element of elements) items(element, inside, out);
}

/**
 * Reads the page. `isKnown` says whether this release still has a
 * directive of that name; a name the page calls removed or replaced is
 * only taken as gone when it does not.
 */
export function readUpgrading(
  root: XmlElement,
  isKnown: (name: string) => boolean,
): Upgrading {
  const found: { item: XmlElement; section: string }[] = [];
  const sections = (node: XmlElement): void => {
    for (const child of node.children) {
      if (typeof child === "string") continue;
      if (child.name !== "section") sections(child);
      else if (CONFIG_SECTIONS.has(child.attrs["id"] ?? "")) {
        items(child, child.attrs["id"] ?? "", found);
      }
    }
  };
  sections(root);

  const gone = new Map<string, GoneName>();
  const notes = new Map<string, string>();
  for (const { item, section } of found) {
    const advice = adviceOf(item);
    if (advice === null) continue;
    const directives = item.children.filter(
      (child): child is XmlElement =>
        typeof child !== "string" && child.name === "directive",
    );
    const first = item.children.find(
      (child) => typeof child !== "string" || !/^\s*(?:The\s*)?$/.test(child),
    );
    if (typeof first === "object" && first.name === "directive") {
      const name = rawText(first).trim();
      if (isKnown(name) && !notes.has(name.toLowerCase())) {
        notes.set(name.toLowerCase(), advice);
      }
    }
    if (!SAYS_GONE.test(advice)) continue;
    // Names are written as plain words or as a reference without a module.
    const words = item.children
      .filter((child): child is string => typeof child === "string")
      .flatMap((text) => text.match(/[A-Za-z0-9]+/g) ?? [])
      .filter(looksLikeDirective);
    const references = directives
      .filter((element) => element.attrs["module"] === undefined)
      .map((element) => rawText(element).trim());
    for (const name of [...words, ...references]) {
      if (isKnown(name) || gone.has(name.toLowerCase())) continue;
      gone.set(name.toLowerCase(), { name, advice, section });
    }
  }
  return {
    gone: [...gone.values()].toSorted((a, b) => a.name.localeCompare(b.name)),
    notes,
  };
}
