/** The outline of a file: its sections as a tree, virtual hosts with their server name. */
import { SymbolKind, type DocumentSymbol } from "vscode-languageserver";
import { nameIs, type Node, type Section } from "../core/ast.ts";
import { toSpan, type Analysis } from "./analysis.ts";

/** One line of the opening tag's arguments, with runs of whitespace made one space. */
const argumentsOf = (section: Section): string =>
  section.rawArgs
    .replace(/\\\r?\n/g, "")
    .replace(/\s+/g, " ")
    .trim();

function kindOf(section: Section): SymbolKind {
  if (nameIs(section, "VirtualHost")) return SymbolKind.Class;
  if (nameIs(section, "Macro")) return SymbolKind.Function;
  return SymbolKind.Namespace;
}

/**
 * The sections of the file, nested as written. A virtual host shows its
 * `ServerName` next to the address:
 *
 *     VirtualHost *:443   www.example.com
 *       Directory /srv/www
 */
export function documentSymbols(analysis: Analysis): DocumentSymbol[] {
  const convert = (nodes: readonly Node[]): DocumentSymbol[] => {
    const symbols: DocumentSymbol[] = [];
    for (const node of nodes) {
      if (node.type !== "section") continue;
      const args = argumentsOf(node);
      // The editor refuses a symbol without a name.
      const name = `${node.name || "<>"}${args ? ` ${args}` : ""}`;
      const serverName = nameIs(node, "VirtualHost")
        ? analysis.model.virtualHost(node)?.serverNameDirective?.args[0]?.raw
        : undefined;
      symbols.push({
        name,
        ...(serverName ? { detail: serverName } : {}),
        kind: kindOf(node),
        range: toSpan(node.range),
        // The editor also refuses a selection that is not inside the range.
        selectionRange: toSpan(
          node.name === "" ? node.openRange : node.nameRange,
        ),
        children: convert(node.children),
      });
    }
    return symbols;
  };
  return convert(analysis.document.nodes);
}
