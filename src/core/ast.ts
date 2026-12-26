/**
 * The syntax tree of an Apache httpd configuration file.
 *
 * Positions are zero-based and count UTF-16 code units, as the Language Server
 * Protocol does, so a `Range` can be sent to an editor as it is.
 */

export interface Position {
  line: number;
  character: number;
  /** Offset from the start of the text, in UTF-16 code units. */
  offset: number;
}

export interface Range {
  start: Position;
  end: Position;
}

export interface Argument {
  /** The argument as httpd reads it: quotes removed, `\"` and `\\` resolved. */
  value: string;
  /** The text as written, quotes included. */
  raw: string;
  quote: '"' | "'" | null;
  /** False for a quoted argument whose closing quote is missing. */
  closed: boolean;
  range: Range;
  /** True when the text holds a template tag (`{{...}}`), so the final value is not known. */
  templated: boolean;
  /**
   * The names of the `${...}` references that lie in this argument, in the
   * order written. Absent when there are none.
   *
   * httpd replaces a reference by the value of a `Define` or of an environment
   * variable before it splits the line into words, and the parser does not. So
   * with this field set, `value` is not final: the real value can be longer,
   * can hold spaces and so turn into several arguments, or can bring a quote
   * or a `>` with it. A name runs to the first `}` and may hold spaces, in
   * which case every argument the reference touches lists it.
   */
  variables?: string[];
}

/** A piece of a line that httpd reads and then ignores. */
export interface TrailingText {
  /** The text, without the whitespace around it. */
  text: string;
  range: Range;
}

/**
 * Block tags of a template (`{{#each x}}`, `{{/if}}` ...) written before a
 * directive, section tag or comment on the same line. The end of a template
 * comment that started on an earlier line is part of it too.
 */
export interface TemplatePrefix {
  text: string;
  range: Range;
}

interface NodeBase {
  /** The whole node: for a section, from `<` of the opening tag to `>` of the closing tag. */
  range: Range;
  parent: Section | null;
  templatePrefix: TemplatePrefix | null;
  /**
   * Set when the statement is written on more than one line: the range of each
   * backslash that joined the next line to it, in order. Absent for a
   * statement on one line.
   *
   * httpd joins lines before it looks at anything else, so a comment that ends
   * in a backslash swallows the next line, whatever that line holds. A
   * backslash on the last line of the text is listed too: it is removed, with
   * nothing to join.
   */
  continuations?: Range[];
  /**
   * Set when the statement's last line ends in a backslash followed by
   * whitespace: the range of that backslash. httpd joins lines only when the
   * backslash is the very last character before the line end, so here it is
   * plain text (the end of the last argument, or of the comment) and the next
   * line is a statement of its own. The writer almost always meant to continue
   * the line.
   */
  brokenContinuation?: Range;
}

/** Fields that directives and sections share on top of `NodeBase`. */
interface Named {
  /**
   * The names of the `${...}` references in the name, as in
   * `Argument.variables`. Absent when there are none. With this field set the
   * real name is not known, and the line may not even be a directive of this
   * kind once httpd has filled the value in.
   */
  nameVariables?: string[];
  /**
   * Set when the first word of the line ended in a `>` that httpd removed: the
   * range of that `>`. `Header> set X y` is read as `Header set X y`, and
   * `<Directory> /srv>` as `<Directory /srv>`. For a section it is only set
   * when arguments follow the first word; the `>` of `<RequireAll>` is the
   * tag's ordinary end (see `Section.closingBracket`).
   */
  nameBracket?: Range;
  /**
   * The index in `args` of the first argument that is not quoted and starts
   * with `#`. Absent when there is none. httpd has no comments at the end of a
   * line: that word and every word after it are arguments like any other.
   */
  hashArgIndex?: number;
}

export interface Directive extends NodeBase, Named {
  type: "directive";
  /**
   * The name as httpd reads it: quotes removed and one `>` at the end dropped
   * (see `nameBracket`). Compare with `nameIs`, since httpd ignores case. It
   * is empty for a line that holds only `>`.
   */
  name: string;
  nameRange: Range;
  args: Argument[];
  /** Everything after the name, as written, with continuation lines joined. */
  rawArgs: string;
  /** The range of `rawArgs`; an empty range after the name when there are none. */
  argsRange: Range;
}

export interface Section extends NodeBase, Named {
  type: "section";
  /**
   * The name as written in the opening tag, without `<`. It is whatever is
   * glued to the `<`: empty for `< Directory /srv>`, and `Directory/srv` for
   * `<Directory/srv>`.
   */
  name: string;
  nameRange: Range;
  args: Argument[];
  /** The text between the name and the closing `>` of the opening tag. */
  rawArgs: string;
  argsRange: Range;
  /** The opening tag, `<Name args>`. */
  openRange: Range;
  /**
   * The closing tag, `</Name>`; null when the section is never closed. It has
   * another name when a wrong tag stands where the section was meant to end:
   * no other tag ends the section, and `mismatched-closing-tag` is reported.
   */
  closeRange: Range | null;
  children: Node[];
  /**
   * The `>` that ends the opening tag: the last `>` on the line, as in httpd.
   * Absent when the line has none. That is a problem
   * (`missing-closing-bracket`) when the tag has arguments, but a tag with no
   * arguments and no `>`, such as `<RequireAll` alone on its line, is read by
   * httpd as if the `>` were there.
   */
  closingBracket?: Range;
  /**
   * Text after the `>` of the opening tag, which httpd ignores without a
   * word: `<Directory /srv> # note`, or a directive written on the tag's
   * line. When that text holds a `>` of its own, that one is the tag's end
   * and the text is in `args` instead.
   */
  openTrailing?: TrailingText;
  /** Text after the closing tag on its line, which httpd ignores too. */
  closeTrailing?: TrailingText;
  /**
   * Set when httpd accepts the way this section ends in only one of the two
   * ways it reads the body of a conditional section (see `isConditional`).
   * Which way is used depends on the condition, which the parser cannot
   * know, so no problem is reported.
   *
   * - "kept": accepted only when the body is read (every condition around it
   *   holds). The cases: the section is never closed and is, or lies in, a
   *   conditional section that is never closed either; or the section was
   *   opened as `<Name> args>` inside a conditional section and closed with
   *   `</Name>`.
   * - "skipped": accepted only when the body is skipped (a condition around
   *   the closing tag is false). The cases: text after the closing tag of a
   *   conditional section (`</IfModule> # note`), that tag in quotes, or a
   *   closing tag whose last character is not `>`.
   */
  closeAcceptedWhen?: "kept" | "skipped";
}

export interface Comment extends NodeBase {
  type: "comment";
  /** The text after `#`. */
  text: string;
}

/**
 * A line that holds only template tags, such as `{{#each hosts}}` or a lone
 * `{{this}}`. What it turns into is decided when the template is rendered.
 */
export interface TemplateLine extends NodeBase {
  type: "template";
  text: string;
  /**
   * True when the line is not a template tag but text that httpd never reads
   * as configuration: a line of the body of `<Perl>` (mod_perl) or of a
   * mod_lua block such as `<LuaHookFixups>`, a line between `=pod` and `=cut`,
   * or a line after `__END__` (both mod_perl). httpd hands those lines to the
   * module unread, so the parser keeps each one as opaque text in the same
   * way, with or without `ParseOptions.templates`.
   */
  code?: true;
  /**
   * True when the line belongs to a template comment that runs over several
   * lines (`{{!-- ... --}}` or `{{! ... }}`): the line the comment starts on,
   * a line inside it, or the line it ends on when only block tags follow the
   * end. The text is a note for people and is gone once the template is
   * filled in, so nothing in it is configuration.
   *
   * A statement before the start of such a comment, or after its end, on the
   * same line is a node of its own. The end of the comment is then in that
   * node's `templatePrefix`.
   */
  comment?: true;
}

export type Node = Directive | Section | Comment | TemplateLine;

/**
 * A template comment that runs over more than one line: `{{!-- ... --}}` or
 * `{{! ... }}`. Everything in it is a note for people. The lines that start
 * inside it are comment text up to the mark that ends it, their leading
 * whitespace included.
 */
export interface TemplateComment {
  /** From the `{{` that starts the comment to the end of the mark that ends it. */
  range: Range;
  /**
   * The mark that ends it: `--}}` or `--~}}` for a comment that starts with
   * `{{!--`, otherwise `}}`. It is empty, at the end of the comment, in the
   * rare case that the text ends before the mark is read.
   */
  endRange: Range;
}

export type LineKind =
  | "blank"
  | "comment"
  | "directive"
  | "section-open"
  | "section-close"
  | "template"
  /** The second and later lines of a statement continued with a trailing backslash. */
  | "continuation";

/** One entry per line of the text, for tools that work line by line (the formatter). */
export interface LineInfo {
  kind: LineKind;
  /** How many sections enclose this line. A section's own tags are at the depth of the section. */
  depth: number;
}

export type ProblemCode =
  | "unclosed-section"
  | "stray-closing-tag"
  | "mismatched-closing-tag"
  | "missing-closing-bracket"
  | "empty-section-name"
  | "unclosed-quote";

/**
 * Something the parser could not read as valid syntax. The tree is still built.
 *
 * Every problem but one is a line that httpd refuses whatever modules are
 * loaded and whatever is defined. Where httpd's answer depends on a condition
 * (inside `<IfModule>` and the like, see `Section.closeAcceptedWhen`) or on a
 * macro, nothing is reported and the facts are left on the nodes for a rule to
 * judge. The exception is `unclosed-quote`: httpd reads to the end of the line
 * and says nothing.
 */
export interface Problem {
  code: ProblemCode;
  message: string;
  range: Range;
}

export interface Document {
  text: string;
  /**
   * True when the text was read with template tags on
   * (`ParseOptions.templates`): `{{...}}` is then opaque text, and arguments
   * and lines may be templated.
   */
  templates: boolean;
  /** Top-level nodes, in order. */
  nodes: Node[];
  lines: LineInfo[];
  problems: Problem[];
  /**
   * Set when the text starts with a byte-order mark: its range. httpd on Unix
   * does not skip it, so it is part of the first word of line 1: the name of
   * the first directive starts with it, and a comment on line 1 is not a
   * comment but a directive named `#` with the mark in front.
   */
  bom?: Range;
  /**
   * The template comments that run over more than one line, in the order
   * written. Absent when there are none, and when the text was read with
   * template tags off.
   */
  templateComments?: TemplateComment[];
  /**
   * Lines that httpd drops without a word because their first word is an
   * empty quoted string (`"" anything`, or a lone quote). No node is made for
   * them, and in `lines` they count as "directive". Absent when there are
   * none.
   */
  ignoredLines?: Range[];
  /**
   * Set when the text holds NUL characters: the range of the first one on
   * each line. httpd stops reading a line at a NUL, so the rest of that line,
   * up to the line feed, is not in any node. A backslash at the end of such a
   * line joins nothing. Absent when there are none.
   */
  nulCharacters?: Range[];
}

const CONDITIONAL = new Set([
  "ifmodule",
  "ifdefine",
  "iffile",
  "ifdirective",
  "ifsection",
  "ifversion",
]);

/**
 * True for the name of a section whose body httpd keeps or skips by a
 * condition while it reads the file: `IfModule`, `IfDefine`, `IfFile`,
 * `IfDirective`, `IfSection` and `IfVersion`. `lowerName` is the name in
 * lower case.
 */
export function isConditionalName(lowerName: string): boolean {
  return CONDITIONAL.has(lowerName);
}

/** True for a conditional section, see `isConditionalName`. */
export function isConditional(section: Section): boolean {
  return CONDITIONAL.has(section.name.toLowerCase());
}

/** True when the node's name equals any of `names`, ignoring case. */
export function nameIs(node: Directive | Section, ...names: string[]): boolean {
  const lower = node.name.toLowerCase();
  return names.some((name) => name.toLowerCase() === lower);
}

/**
 * Every node of the document, parents before children, in the order written.
 *
 * It keeps its own list of the sections it is inside of and does not call
 * itself. So a step costs the same at every depth, and a file nested tens of
 * thousands of sections deep is walked without running out of stack.
 */
export function* walk(nodes: readonly Node[]): Generator<Node> {
  // One entry per list that is being read: the list, and the index of the
  // node to give next.
  const lists: (readonly Node[])[] = [nodes];
  const positions: number[] = [0];
  while (lists.length > 0) {
    const top = lists.length - 1;
    const list = lists[top]!;
    const index = positions[top]!;
    if (index >= list.length) {
      lists.pop();
      positions.pop();
      continue;
    }
    positions[top] = index + 1;
    const node = list[index]!;
    yield node;
    if (node.type === "section" && node.children.length > 0) {
      lists.push(node.children);
      positions.push(0);
    }
  }
}

/** The enclosing sections of a node, innermost first. */
export function ancestors(node: Node): Section[] {
  const result: Section[] = [];
  for (let parent = node.parent; parent; parent = parent.parent) {
    result.push(parent);
  }
  return result;
}
