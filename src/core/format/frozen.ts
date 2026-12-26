/**
 * Finds the lines the formatter must leave exactly as they are, because they
 * are not read as configuration:
 *
 * - the code inside a mod_lua block (`<LuaHookFixups>`, its siblings and
 *   `<LuaQuickHandler>`), which mod_lua reads as raw lines up to a line that
 *   starts with `</`;
 * - the code inside `<Perl>`, which mod_perl reads up to a line that is
 *   exactly `</Perl>`;
 * - mod_perl's `=pod` (or `=back`) up to a line that is exactly `=cut`, and
 *   everything after `__END__`;
 * - the lines between the comments `# httpd-format: off` and
 *   `# httpd-format: on`;
 * - the lines inside a template comment that runs over several lines
 *   (`{{!-- ... --}}`), which are a note for people. Their indentation is
 *   part of the note: a list, a drawing, a piece of configuration kept for
 *   later. The line the comment starts on is not one of them, and neither
 *   is a last line that holds nothing before the mark that ends the
 *   comment. Both are indented like any other line.
 *
 * The body of `<Macro>` is not in this list. mod_macro stores it as joined
 * and trimmed lines and reads them as configuration at each `Use`, so the
 * whitespace around its lines means as little as anywhere else.
 */
import { walk, type Document, type Section } from "../ast.ts";
import { isSpaceCode, type LogicalLine, type PhysicalLine } from "./lines.ts";

/** The same names the parser takes for mod_lua blocks: `<LuaHook...>` and `<LuaQuickHandler>`. */
const LUA_BLOCK = /^lua(?:hook[a-z]+|quickhandler)$/;
const PERL = "perl";

const SWITCH = /^#[ \t]*httpd-format:[ \t]*(off|on)[ \t]*$/;

export interface FrozenLines {
  /** One entry per physical line: true when the line must not be touched. */
  frozen: boolean[];
  /** Set when a code body could not be told apart from configuration for certain. */
  refused?: string;
}

interface CodeBody {
  /** Logical line of the opening tag. */
  open: number;
  /** Logical line of the closing tag, or -1 when the body runs to the end of the file. */
  close: number;
}

/** True for a section whose body is program code, whatever case the name is written in. */
export function isCodeSection(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === PERL || LUA_BLOCK.test(lower);
}

/** True for text of spaces and tabs only, which is all the formatter takes off the start of a line. */
function isIndent(text: string): boolean {
  return /^[ \t]*$/.test(text);
}

function firstWord(text: string): string {
  let end = 0;
  while (end < text.length && !isSpaceCode(text.charCodeAt(end))) end++;
  return text.slice(0, end);
}

/** The section name in the first word of an opening tag line, lower case: `<Perl>` and `<Perl x>` give `perl`. */
function openedSection(text: string): string | null {
  if (!text.startsWith("<") || text.startsWith("</")) return null;
  const word = firstWord(text);
  const name = word.endsWith(">") ? word.slice(1, -1) : word.slice(1);
  return name.toLowerCase();
}

/** mod_lua ends a block at the first line whose first characters, after whitespace, are `</`. */
function startsWithClosingTag(content: string): boolean {
  let at = 0;
  while (at < content.length && isSpaceCode(content.charCodeAt(at))) at++;
  return content.startsWith("</", at);
}

function findLogical(
  logical: readonly LogicalLine[],
  from: number,
  matches: (text: string) => boolean,
): number {
  for (let index = from; index < logical.length; index++) {
    if (matches(logical[index]!.text)) return index;
  }
  return -1;
}

export function findFrozenLines(
  document: Document,
  lines: readonly PhysicalLine[],
  logical: readonly LogicalLine[],
  logicalOfLine: readonly number[],
): FrozenLines {
  const frozen = Array.from<boolean>({ length: lines.length }).fill(false);
  const bodies: CodeBody[] = [];

  /** Freezes the physical lines after logical line `open` and before logical line `close` (-1: to the end). */
  const freezeBetween = (open: number, close: number) => {
    const to = close === -1 ? lines.length : logical[close]!.first;
    for (let at = logical[open]!.last + 1; at < to; at++) frozen[at] = true;
  };

  let index = 0;
  while (index < logical.length) {
    const here = index;
    const text = logical[here]!.text;
    index++;

    const turnedOff = SWITCH.exec(text)?.[1] === "off";
    if (turnedOff) {
      const on = findLogical(
        logical,
        here + 1,
        (other) => SWITCH.exec(other)?.[1] === "on",
      );
      freezeBetween(here, on);
      index = on === -1 ? logical.length : on + 1;
      continue;
    }

    const word = firstWord(text).toLowerCase();
    if (word === "=pod" || word === "=back") {
      const cut = findLogical(logical, here + 1, (other) => other === "=cut");
      freezeBetween(here, cut);
      index = cut === -1 ? logical.length : cut + 1;
      continue;
    }
    if (word === "__end__") {
      freezeBetween(here, -1);
      break;
    }

    const section = openedSection(text);
    if (section === PERL) {
      const close = findLogical(
        logical,
        here + 1,
        (other) => other === "</Perl>",
      );
      bodies.push({ open: here, close });
      freezeBetween(here, close);
      index = close === -1 ? logical.length : close + 1;
      continue;
    }
    if (section !== null && LUA_BLOCK.test(section)) {
      // mod_lua reads physical lines here: a backslash joins nothing.
      let end = logical[here]!.last + 1;
      while (end < lines.length && !startsWithClosingTag(lines[end]!.content)) {
        end++;
      }
      const close = end < lines.length ? logicalOfLine[end]! : -1;
      if (close !== -1 && logical[close]!.first !== end) {
        return { frozen, refused: unclearBody(logical[here]!) };
      }
      bodies.push({ open: here, close });
      freezeBetween(here, close);
      index = close === -1 ? logical.length : close + 1;
    }
  }

  const scanned = [...frozen];
  // The parser marks the lines it takes for code as well. Freezing those
  // too costs nothing and covers a start the scan above does not see, such
  // as a `=pod` written in quotes.
  for (const node of walk(document.nodes)) {
    if (node.type !== "template" || !node.code) continue;
    const statement = logical[logicalOfLine[node.range.start.line]!]!;
    for (let at = statement.first; at <= statement.last; at++) {
      frozen[at] = true;
    }
  }

  // What the parser read as the inside of a template comment.
  for (const comment of document.templateComments ?? []) {
    const end = comment.endRange.start;
    for (let at = comment.range.start.line + 1; at < end.line; at++) {
      frozen[at] = true;
    }
    // On the line of the mark, what stands before the mark is comment text
    // too. Whitespace alone is not worth keeping.
    if (
      end.line > comment.range.start.line &&
      !isIndent(lines[end.line]!.content.slice(0, end.character))
    ) {
      frozen[end.line] = true;
    }
  }

  const disagreement = checkAgainstTree(
    document,
    bodies,
    scanned,
    logicalOfLine,
  );
  if (disagreement !== null) {
    return { frozen, refused: unclearBody(logical[disagreement]!) };
  }
  return { frozen };
}

/**
 * The parser finds code bodies too, by its own rules: it joins lines at
 * backslashes inside them, which mod_lua does not, and it ends a mod_lua
 * block only at a tag with the block's name. Its nesting depth is what the
 * formatter indents by, so that depth can only be trusted when the parser
 * opened and closed every code section on the same lines as found here.
 * Returns the logical line of a section where it did not, or null.
 */
function checkAgainstTree(
  document: Document,
  bodies: readonly CodeBody[],
  frozen: readonly boolean[],
  logicalOfLine: readonly number[],
): number | null {
  const sections = new Map<number, Section>();
  for (const node of walk(document.nodes)) {
    if (node.type !== "section") continue;
    const line = node.openRange.start.line;
    if (!frozen[line]) sections.set(logicalOfLine[line]!, node);
  }

  const found = new Set<number>();
  for (const body of bodies) {
    found.add(body.open);
    const closeRange = sections.get(body.open)?.closeRange;
    if (!closeRange) return body.open;
    if (logicalOfLine[closeRange.start.line] !== body.close) return body.open;
  }
  for (const [open, section] of sections) {
    if (isCodeSection(section.name) && !found.has(open)) return open;
  }
  return null;
}

function unclearBody(opener: LogicalLine): string {
  return `Line ${opener.first + 1}: this section holds program code, and where the code ends is not certain. Nothing was changed.`;
}
