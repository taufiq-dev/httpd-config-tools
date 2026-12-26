/** Reads an XML text into a small tree of elements and text. */
import { SaxesParser } from "saxes";
import { unknownEntities } from "./entities.ts";

export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

export type XmlNode = XmlElement | string;

/**
 * Parses one XML document and returns its root element.
 * Throws on anything the parser objects to, naming the file; an entity that
 * is not in `entities` is such an error, so a new one cannot pass unseen.
 */
export function parseXml(
  text: string,
  fileName: string,
  entities: Readonly<Record<string, string>>,
): XmlElement {
  // Namespaces are off, so attribute values arrive as plain strings.
  const parser = new SaxesParser<{ fileName: string; xmlns: false }>({
    fileName,
    xmlns: false,
  });
  Object.assign(parser.ENTITIES, entities);
  const root: XmlElement = { name: "#root", attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  const top = (): XmlElement => stack.at(-1) ?? root;
  const addText = (value: string): void => {
    const siblings = top().children;
    const last = siblings.at(-1);
    if (typeof last === "string") siblings[siblings.length - 1] = last + value;
    else siblings.push(value);
  };
  parser.on("error", (error) => {
    const missing = unknownEntities(text, entities);
    const hint =
      /undefined entity/.test(error.message) && missing.length > 0
        ? ` (unknown entity: ${missing.map((name) => `&${name};`).join(", ")})`
        : "";
    throw new Error(`XML error in ${error.message}${hint}`);
  });
  parser.on("opentag", (tag) => {
    const element: XmlElement = {
      name: tag.name,
      attrs: { ...tag.attributes },
      children: [],
    };
    top().children.push(element);
    stack.push(element);
  });
  parser.on("closetag", () => {
    stack.pop();
  });
  parser.on("text", addText);
  parser.on("cdata", addText);
  parser.write(text).close();
  const first = root.children.find((node) => typeof node !== "string");
  if (first === undefined) throw new Error(`${fileName}: no root element`);
  return first;
}

/** The child elements of that name, in order. */
export function childrenNamed(parent: XmlElement, name: string): XmlElement[] {
  return parent.children.filter(
    (node): node is XmlElement =>
      typeof node !== "string" && node.name === name,
  );
}

/** The first child element of that name. */
export function childNamed(
  parent: XmlElement,
  name: string,
): XmlElement | undefined {
  return childrenNamed(parent, name)[0];
}

/** All the text below a node, markup dropped, whitespace as written. */
export function rawText(node: XmlNode): string {
  if (typeof node === "string") return node;
  return node.children.map(rawText).join("");
}

/** The text of a child element, trimmed; undefined when the child is missing. */
export function childText(
  parent: XmlElement,
  name: string,
): string | undefined {
  const child = childNamed(parent, name);
  return child === undefined ? undefined : rawText(child).trim();
}
