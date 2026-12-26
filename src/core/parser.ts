/**
 * Parser for Apache httpd configuration files.
 *
 * It follows httpd's own reader (`ap_cfg_getline`, `ap_getword_conf` and
 * `ap_build_config` in the httpd source), as checked against httpd 2.4.67:
 *
 * - A line ends at a line feed. Lines are joined first, before anything else
 *   is looked at: a backslash right before the line end (one carriage return
 *   may sit between them) is removed with the line end. The test is made on
 *   the text joined so far, so after `a\\` an empty line is joined too.
 * - A NUL character hides the rest of its line.
 * - Whitespace is the space and the characters 9 to 13, nothing else.
 * - A `#` starts a comment only as the first character of a line.
 * - The first word decides what the line is, after its quotes are removed: a
 *   closing tag (`</...`), an opening tag (`<...`) or a directive. A line
 *   whose first word is empty is dropped.
 * - A word is a quoted string or a run of characters up to whitespace. Inside
 *   quotes `\\` and a backslash before the same quote are escapes; outside
 *   quotes only `\\` is.
 * - An opening tag ends at the last `>` on its line. A closing tag must be
 *   one word. Text after either is ignored.
 *
 * The parser never throws. Text that httpd would refuse is reported in
 * `Document.problems` and the rest of the file is still parsed, because an
 * editor shows files that are half written. What httpd accepts but a writer
 * probably did not mean is not a problem: it is left on the nodes (see the
 * optional fields in `ast.ts`) for a rule to report.
 *
 * `${NAME}` references are not replaced, only noted on the words they are in.
 *
 * Template tags (`{{...}}`, as in Handlebars or Mustache) are read as opaque
 * text, so a config template can be parsed too. See `ParseOptions.templates`.
 * Three things follow from what a template engine does with the tags:
 *
 * - Block tags leave no text behind. Before a statement they are set aside
 *   (`templatePrefix`). Right after a closing tag, as in
 *   `</VirtualHost>{{/each}}`, they are not part of the tag.
 * - The `>` inside a tag, as in `{{> partial}}`, does not end a section tag.
 * - A comment, `{{!-- ... --}}` or `{{! ... }}`, may run over several lines.
 *   Its lines are comment text, whatever they look like, and each becomes a
 *   `TemplateLine` with `comment` set. Where each such comment starts and
 *   ends is kept in `Document.templateComments`.
 */
import { isConditionalName } from "./ast.ts";
import type {
  Argument,
  Comment,
  Directive,
  Document,
  LineInfo,
  LineKind,
  Node,
  Position,
  Problem,
  ProblemCode,
  Range,
  Section,
  TemplateComment,
  TemplateLine,
  TemplatePrefix,
  TrailingText,
} from "./ast.ts";

export interface ParseOptions {
  /**
   * Read `{{...}}` as template tags (default true): a tag with spaces in it
   * stays one argument, block tags before a directive are set aside, a line
   * of only tags becomes a `TemplateLine`, and so does every line of a
   * template comment that runs over several lines.
   */
  templates?: boolean;
}

/**
 * Block tags of a template: `{{#x}}`, `{{/x}}`, `{{^x}}`, `{{else}}`,
 * `{{! note}}`, `{{> partial}}` and raw blocks (`{{{{x}}}}`). They produce no
 * text of their own, unlike a value tag such as `{{name}}`.
 *
 * A tag never runs past its line. The pattern is tried on the whole text, so
 * it has to say so itself.
 */
const BLOCK_TAG =
  /\{\{\{\{[^}\n]*\}\}\}\}|\{\{~?\s*(?:[#/^!>]|else\b)[^}\n]*\}\}/y;

/**
 * A template comment may run over several lines, unlike every other tag.
 * `{{!-- note --}}` ends at the first `--}}`, so it can hold `}}`; the short
 * form `{{! note }}` ends at the first `}}`.
 */
const COMMENT_TAG = /\{\{~?!/g;
const LONG_COMMENT_END = /--~?\}\}/g;
const SHORT_COMMENT_END = /\}\}/g;

/** The blocks of mod_lua whose body is Lua code. `name` is in lower case. */
const isLuaBlock = (name: string): boolean =>
  name.startsWith("lua") && /^lua(?:hook[a-z]+|quickhandler)$/.test(name);

const TAB = 9;
const CR = 13;
const SPACE = 32;
const DOUBLE_QUOTE = 34;
const HASH = 35;
const DOLLAR = 36;
const SINGLE_QUOTE = 39;
const SLASH = 47;
const LESS = 60;
const EQUALS = 61;
const GREATER = 62;
const BACKSLASH = 92;
const UNDERSCORE = 95;
const OPEN_BRACE = 123;
const CLOSE_BRACE = 125;
const TILDE = 126;
const BANG = 33;
const MINUS = 45;
const BOM = 0xfeff;

/** `apr_isspace` in the C locale: space, tab, line feed, VT, FF and CR. */
const isSpace = (code: number): boolean =>
  code === SPACE || (code >= TAB && code <= CR);

/** What a section on the stack is, for the rules about how it may end. */
const ORDINARY = 0;
/** `<IfModule>` and the like: httpd keeps or skips the body by a condition. */
const CONDITIONAL = 1;
/** `<Macro>`: the body is stored unread until a `Use` line. */
const MACRO = 2;
/** `<Perl>` and the mod_lua blocks: the body is program code. */
const CODE = 3;

const NOT_HIDDEN = 0;
/** After `=pod` or `=back`: mod_perl drops the lines up to a line `=cut`. */
const HIDDEN_POD = 1;
/** After `__END__`: mod_perl drops the rest of the file. */
const HIDDEN_REST = 2;

export function parse(text: string, options: ParseOptions = {}): Document {
  const templates = options.templates ?? true;
  const size = text.length;

  const lineStarts = [0];
  for (
    let feed = text.indexOf("\n");
    feed !== -1;
    feed = text.indexOf("\n", feed + 1)
  ) {
    lineStarts.push(feed + 1);
  }
  const lineCount = lineStarts.length;

  const nodes: Node[] = [];
  const lines: LineInfo[] = [];
  const problems: Problem[] = [];
  let ignoredLines: Range[] | undefined;
  let nulCharacters: Range[] | undefined;
  let templateComments: TemplateComment[] | undefined;

  // The open sections, innermost last, with what the parser needs to know
  // about each of them next to it.
  const stack: Section[] = [];
  const kinds: number[] = [];
  const lowerNames: string[] = [];
  /** The name each section has while httpd skips the body around it. */
  const skipNames: string[] = [];
  let conditionalCount = 0;
  /** Index in `stack` of the outermost open `<Macro>`, or -1. */
  let macroIndex = -1;
  let macroBalanced = true;
  /** Index in `stack` of the open section that holds program code, or -1. */
  let codeIndex = -1;
  /** Macros of this file whose body opens or closes sections for its user. */
  let lopsidedMacros: Set<string> | undefined;
  /** True once such a macro was used: the open sections are no longer known. */
  let stackUnknown = false;
  /** Lines that mod_perl takes away from httpd: up to "=cut", or all the rest. */
  let hidden: typeof NOT_HIDDEN | typeof HIDDEN_POD | typeof HIDDEN_REST =
    NOT_HIDDEN;

  // The statement being read. A statement on one line is read in place:
  // `s` is the whole text and an index is an offset. A statement of several
  // lines is joined into a string of its own, and `segmentAt`, `segmentOffset`
  // and `segmentLine` say where in the text each piece of it came from.
  let s = text;
  let joined = false;
  let ownLine = 0;
  const segmentAt: number[] = [];
  const segmentOffset: number[] = [];
  const segmentLine: number[] = [];

  // The text of a statement of several lines while its lines are joined.
  // No piece is empty.
  const parts: string[] = [];
  let joinedLength = 0;
  const addPart = (piece: string) => {
    if (piece.length === 0) return;
    parts.push(piece);
    joinedLength += piece.length;
  };
  /** The character `back` places from the end of the joined text; 1 is the last. */
  const codeFromEnd = (back: number): number => {
    for (let index = parts.length - 1; index >= 0; index--) {
      const piece = parts[index]!;
      if (back <= piece.length) return piece.charCodeAt(piece.length - back);
      back -= piece.length;
    }
    return -1;
  };
  /** Cuts the joined text down to its first `length` characters. */
  const cutTo = (length: number) => {
    while (joinedLength > length) {
      const piece = parts[parts.length - 1]!;
      if (joinedLength - piece.length >= length) {
        parts.pop();
        joinedLength -= piece.length;
      } else {
        parts[parts.length - 1] = piece.slice(
          0,
          piece.length - (joinedLength - length),
        );
        joinedLength = length;
      }
    }
  };

  /** The piece of a joined statement that holds the character at `index`. */
  const segmentOf = (index: number): number => {
    let low = 0;
    let high = segmentAt.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (segmentAt[middle]! <= index) low = middle;
      else high = middle - 1;
    }
    return low;
  };

  /** The position of the character at `index` of the statement. */
  const startAt = (index: number): Position => {
    if (!joined) {
      return {
        line: ownLine,
        character: index - lineStarts[ownLine]!,
        offset: index,
      };
    }
    const segment = segmentOf(index);
    const offset = segmentOffset[segment]! + index - segmentAt[segment]!;
    const line = segmentLine[segment]!;
    return { line, character: offset - lineStarts[line]!, offset };
  };

  /** The position right after the character before `index`. */
  const endAt = (index: number): Position => {
    if (!joined || index === 0) return startAt(index);
    const position = startAt(index - 1);
    position.character++;
    position.offset++;
    return position;
  };

  const range = (from: number, to: number): Range => ({
    start: from === to ? endAt(from) : startAt(from),
    end: endAt(to),
  });

  const problem = (code: ProblemCode, message: string, at: Range) => {
    problems.push({ code, message, range: at });
  };

  /**
   * Reports a problem with a tag or with how sections nest, unless httpd may
   * accept the text: inside a macro, and after a macro changed the nesting.
   */
  const structureProblem = (code: ProblemCode, message: string, at: Range) => {
    if (macroIndex === -1 && !stackUnknown) problem(code, message, at);
  };

  const add = (node: Node) => {
    const parent = stack[stack.length - 1] ?? null;
    node.parent = parent;
    if (parent) parent.children.push(node);
    else nodes.push(node);
  };

  /** Takes the innermost section off the stack. */
  const pop = (): Section => {
    const index = stack.length - 1;
    const kind = kinds.pop();
    lowerNames.pop();
    skipNames.pop();
    if (kind === CONDITIONAL) conditionalCount--;
    if (index === macroIndex) macroIndex = -1;
    if (index === codeIndex) codeIndex = -1;
    return stack.pop()!;
  };

  /** Ends the innermost section with its closing tag. */
  const close = (tag: Range, trailing: TrailingText | undefined): Section => {
    const section = pop();
    section.closeRange = tag;
    section.range = { start: section.range.start, end: tag.end };
    if (trailing) section.closeTrailing = trailing;
    return section;
  };

  /** Ends the innermost section where it has no closing tag. */
  const abandon = (end: Position, report: boolean) => {
    const section = stack[stack.length - 1]!;
    if (report) {
      structureProblem(
        "unclosed-section",
        `<${section.name}> was not closed.`,
        section.openRange,
      );
    }
    pop();
    section.range = { start: section.range.start, end };
  };

  /** The innermost open section with this name that is above `floor`, or -1. */
  const findOpen = (lowerName: string, floor: number): number => {
    let index = stack.length - 1;
    while (index > floor && lowerNames[index] !== lowerName) index--;
    return index > floor ? index : -1;
  };

  /** The lines of the opening tags that `endsByName` found an end for; made on first use. */
  let endedByName: Set<number> | undefined;

  /**
   * True when a closing tag further down carries the name of this section
   * and is not needed for another section of that name. It decides what a
   * closing tag with a wrong name is: a slip for the end of the open
   * section, or a line too many inside it. The tags are paired by name
   * alone, over the whole text and once.
   */
  const endsByName = (section: Section): boolean => {
    if (!endedByName) {
      endedByName = new Set();
      const open = new Map<string, number[]>();
      let at = 0;
      for (const match of text.matchAll(/^[ \t]*<(\/?)([^\s<>/]+)(>>)?/gm)) {
        while (at + 1 < lineCount && lineStarts[at + 1]! <= match.index) at++;
        // "</Name>>" is one of the wrong tags: the server takes "Name>" as
        // its name.
        if (match[1] !== "" && match[3] !== undefined) continue;
        const name = match[2]!.toLowerCase();
        const tags = open.get(name);
        if (match[1] === "") {
          if (tags) tags.push(at);
          else open.set(name, [at]);
        } else {
          const opened = tags?.pop();
          if (opened !== undefined) endedByName.add(opened);
        }
      }
    }
    return endedByName.has(section.openRange.start.line);
  };

  // `${...}` references of the statement being read: where each starts and
  // ends, and its name.
  const referenceStart: number[] = [];
  const referenceEnd: number[] = [];
  const referenceName: string[] = [];
  let nextReference = text.indexOf("${");

  /**
   * Finds the references between `from` and `to`, as httpd's `ap_resolve_env`
   * does: one pass from the left, a name runs to the first `}`, and `${` with
   * no `}` after it on the line is plain text.
   */
  const findReferences = (from: number, to: number) => {
    referenceStart.length = 0;
    referenceEnd.length = 0;
    referenceName.length = 0;
    if (nextReference === -1) return;
    let index: number;
    if (joined) {
      index = s.indexOf("${", from);
    } else {
      if (nextReference < from) nextReference = text.indexOf("${", from);
      index = nextReference;
    }
    if (index === -1 || index >= to) return;
    while (index + 1 < to) {
      if (
        s.charCodeAt(index) !== DOLLAR ||
        s.charCodeAt(index + 1) !== OPEN_BRACE
      ) {
        index++;
        continue;
      }
      let end = index + 2;
      while (end < to && s.charCodeAt(end) !== CLOSE_BRACE) end++;
      if (end >= to) return;
      referenceStart.push(index);
      referenceEnd.push(end + 1);
      referenceName.push(s.slice(index + 2, end));
      index = end + 1;
    }
  };

  /** The names of the references that lie, at least partly, in a stretch. */
  const variablesIn = (from: number, to: number): string[] | undefined => {
    // The references are in the order of the text and do not overlap, so the
    // first one that ends after `from` is found by halving. A line of very
    // many words would otherwise cost words times references.
    let low = 0;
    let high = referenceEnd.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (referenceEnd[middle]! > from) high = middle;
      else low = middle + 1;
    }
    let names: string[] | undefined;
    for (
      let index = low;
      index < referenceStart.length && referenceStart[index]! < to;
      index++
    ) {
      (names ??= []).push(referenceName[index]!);
    }
    return names;
  };

  /**
   * The pattern that ends the template comment whose `{{` is at `index`, or
   * null when the tag there is not a comment.
   */
  const commentEndFor = (index: number): RegExp | null => {
    let at = index + 2;
    if (s.charCodeAt(at) === TILDE) at++;
    if (s.charCodeAt(at) !== BANG) return null;
    return s.charCodeAt(at + 1) === MINUS && s.charCodeAt(at + 2) === MINUS
      ? LONG_COMMENT_END
      : SHORT_COMMENT_END;
  };

  /** Where the match that `endOfMatch` found last starts. */
  let matchStart = 0;

  /**
   * Where the first match of `pattern` between `from` and `limit` ends, or -1
   * when there is none. It looks at that stretch only: a search that ran on
   * to the end of the text for every line would make a long file slow.
   */
  const endOfMatch = (pattern: RegExp, from: number, limit: number): number => {
    if (from >= limit) return -1;
    pattern.lastIndex = 0;
    const match = pattern.exec(s.slice(from, limit));
    if (!match) return -1;
    matchStart = from + match.index;
    return matchStart + match[0].length;
  };

  // What `skipTag` looked for in the statement being read and did not find.
  // For a run of two, three or four closing braces, and for the end of a
  // long comment (kept at 0): from which index on there is none before
  // `missingLimit`. A search that starts later and stops no later has the
  // same answer, so a line of very many opening braces is read once and not
  // once for each of them. Forgotten at every new statement.
  const missingFrom = [-1, -1, -1, -1, -1];
  const missingLimit = [0, 0, 0, 0, 0];
  const forgetMissing = () => {
    missingFrom.fill(-1);
  };
  const knownMissing = (kind: number, from: number, limit: number): boolean =>
    missingFrom[kind] !== -1 &&
    from >= missingFrom[kind]! &&
    limit <= missingLimit[kind]!;
  const noteMissing = (kind: number, from: number, limit: number) => {
    missingFrom[kind] = from;
    missingLimit[kind] = limit;
  };

  /** The end of a template tag that starts at `index`, or `index` when none does. */
  const skipTag = (index: number, limit: number): number => {
    if (index + 1 >= limit || s.charCodeAt(index + 1) !== OPEN_BRACE) {
      return index;
    }
    if (commentEndFor(index) === LONG_COMMENT_END) {
      // The only tag that may hold "}}".
      if (knownMissing(0, index + 5, limit)) return index;
      const end = endOfMatch(LONG_COMMENT_END, index + 5, limit);
      if (end === -1) noteMissing(0, index + 5, limit);
      return end === -1 ? index : end;
    }
    let braces = 2;
    while (
      braces < 4 &&
      index + braces < limit &&
      s.charCodeAt(index + braces) === OPEN_BRACE
    ) {
      braces++;
    }
    if (knownMissing(braces, index + braces, limit)) return index;
    let run = 0;
    for (let at = index + braces; at < limit; at++) {
      if (s.charCodeAt(at) !== CLOSE_BRACE) run = 0;
      else if (++run === braces) return at + 1;
    }
    // Without a run of this length there is no longer one either.
    for (let kind = braces; kind <= 4; kind++) {
      noteMissing(kind, index + braces, limit);
    }
    return index;
  };

  const skipSpaces = (index: number, limit: number): number => {
    while (index < limit && isSpace(s.charCodeAt(index))) index++;
    return index;
  };

  // The word `readWord` found last.
  let wordStart = 0;
  let wordEnd = 0;
  let wordValue = "";
  let wordQuote: '"' | "'" | null = null;
  let wordClosed = true;
  let wordTemplated = false;

  /**
   * httpd's `ap_getword_conf`: reads the next word at or after `from`. False
   * when only whitespace is left.
   */
  const readWord = (from: number, limit: number): boolean => {
    let index = skipSpaces(from, limit);
    if (index >= limit) return false;
    wordStart = index;
    wordTemplated = false;
    let value = "";
    const quote = s.charCodeAt(index);
    if (quote === DOUBLE_QUOTE || quote === SINGLE_QUOTE) {
      wordQuote = quote === DOUBLE_QUOTE ? '"' : "'";
      wordClosed = false;
      let chunk = ++index;
      while (index < limit) {
        const code = s.charCodeAt(index);
        if (code === quote) {
          wordClosed = true;
          break;
        }
        if (code === BACKSLASH) {
          const next = index + 1 < limit ? s.charCodeAt(index + 1) : 0;
          if (next === quote || next === BACKSLASH) {
            value += s.slice(chunk, index);
            chunk = index + 1;
            index += 2;
            continue;
          }
        } else if (code === OPEN_BRACE && templates) {
          const afterTag = skipTag(index, limit);
          if (afterTag > index) {
            wordTemplated = true;
            index = afterTag;
            continue;
          }
        }
        index++;
      }
      wordValue = value + s.slice(chunk, index);
      wordEnd = wordClosed ? index + 1 : index;
      return true;
    }
    wordQuote = null;
    wordClosed = true;
    let chunk = index;
    while (index < limit) {
      const code = s.charCodeAt(index);
      if (code === SPACE || (code >= TAB && code <= CR)) break;
      if (code === BACKSLASH) {
        if (index + 1 < limit && s.charCodeAt(index + 1) === BACKSLASH) {
          value += s.slice(chunk, index);
          chunk = index + 1;
          index += 2;
          continue;
        }
      } else if (code === OPEN_BRACE && templates) {
        const afterTag = skipTag(index, limit);
        if (afterTag > index) {
          wordTemplated = true;
          index = afterTag;
          continue;
        }
      }
      index++;
    }
    wordValue = value + s.slice(chunk, index);
    wordEnd = index;
    return true;
  };

  /** Set by `readArgs`: the index of the first unquoted word that starts with `#`, or -1. */
  let hashArgIndex = -1;

  const readArgs = (from: number, limit: number): Argument[] => {
    const args: Argument[] = [];
    hashArgIndex = -1;
    let index = from;
    while (readWord(index, limit)) {
      const wordRange = range(wordStart, wordEnd);
      if (!wordClosed) {
        problem(
          "unclosed-quote",
          `Missing closing ${wordQuote} quote.`,
          wordRange,
        );
      }
      const plain =
        wordQuote === null && wordValue.length === wordEnd - wordStart;
      const arg: Argument = {
        value: wordValue,
        raw: plain ? wordValue : s.slice(wordStart, wordEnd),
        quote: wordQuote,
        closed: wordClosed,
        range: wordRange,
        templated: wordTemplated,
      };
      if (referenceStart.length > 0) {
        const variables = variablesIn(wordStart, wordEnd);
        if (variables) arg.variables = variables;
      }
      if (
        hashArgIndex === -1 &&
        wordQuote === null &&
        s.charCodeAt(wordStart) === HASH
      ) {
        hashArgIndex = args.length;
      }
      args.push(arg);
      index = wordEnd;
    }
    return args;
  };

  /** Set by `versionBracket`: the end of the version when it is in quotes, or -1. */
  let versionQuoteEnd = -1;

  /**
   * Where the ">" of an `<IfVersion>` tag is, or -1 when it has none.
   * mod_version takes words and not the rest of the line, so the last ">" of
   * the line is not the rule here: the ">" must end the version, which is the
   * second word or the only one, or be the word after it.
   */
  const versionBracket = (from: number, limit: number): number => {
    versionQuoteEnd = -1;
    if (!readWord(from, limit)) return -1;
    for (let words = 1; ; words++) {
      const value = wordValue;
      const end = wordEnd;
      const quoted = wordQuote !== null;
      const closed = wordClosed;
      const more = words < 3 && readWord(end, limit);
      if (more && wordValue === ">") return wordStart + (wordQuote ? 1 : 0);
      if (words === 2 || !more) {
        if (value.charCodeAt(value.length - 1) !== GREATER) return -1;
        if (!quoted) return end - 1;
        versionQuoteEnd = end;
        return closed ? end - 2 : end - 1;
      }
    }
  };

  /** The text between `from` and `to` when there is any after the whitespace. */
  const trailingText = (from: number, to: number): TrailingText | undefined => {
    const start = skipSpaces(from, to);
    return start < to
      ? { text: s.slice(start, to), range: range(start, to) }
      : undefined;
  };

  let line = 0;
  let nextNul = text.indexOf("\0");
  // The piece of the text `readPiece` read last: where its content starts and
  // stops, and whether a line feed follows the content.
  let pieceStart = 0;
  let pieceStop = 0;
  let pieceFed = false;

  /** Reads one line of the text, up to its line feed or to a NUL. */
  const readPiece = (index: number) => {
    pieceStart = lineStarts[index]!;
    pieceFed = index + 1 < lineCount;
    pieceStop = pieceFed ? lineStarts[index + 1]! - 1 : size;
    if (nextNul !== -1) {
      if (nextNul < pieceStart) nextNul = text.indexOf("\0", pieceStart);
      if (nextNul !== -1 && nextNul < pieceStop) {
        // What follows a NUL is lost, the line feed and a backslash before it
        // included.
        (nulCharacters ??= []).push({
          start: {
            line: index,
            character: nextNul - pieceStart,
            offset: nextNul,
          },
          end: {
            line: index,
            character: nextNul - pieceStart + 1,
            offset: nextNul + 1,
          },
        });
        pieceStop = nextNul;
        pieceFed = false;
      }
    }
  };

  /** End of the last statement read, used to end a section that is never closed. */
  let lastEnd: Position = { line: 0, character: 0, offset: 0 };

  // Template comments that run over several lines.
  /** What ends the comment the reader is inside of, or null outside one. */
  let openComment: RegExp | null = null;
  /** Where that comment starts. */
  let openCommentStart: Position = { line: 0, character: 0, offset: 0 };
  COMMENT_TAG.lastIndex = 0;
  /** Where the next `{{!` of the text is, or -1 when there is none left. */
  let nextCommentTag = templates ? (COMMENT_TAG.exec(text)?.index ?? -1) : -1;
  // For each kind of comment end: where the last search of the text began
  // and what it found. A later search that starts in between has the same
  // answer.
  let longEndFrom = -1;
  let longEndAt = -1;
  let shortEndFrom = -1;
  let shortEndAt = -1;

  /** True when a comment end of this kind comes at or after `from` in the text. */
  const endsLater = (pattern: RegExp, from: number): boolean => {
    const long = pattern === LONG_COMMENT_END;
    const searchedFrom = long ? longEndFrom : shortEndFrom;
    let foundAt = long ? longEndAt : shortEndAt;
    if (searchedFrom === -1 || (foundAt !== -1 && foundAt < from)) {
      pattern.lastIndex = from;
      foundAt = pattern.exec(text)?.index ?? -1;
      if (long) {
        longEndFrom = from;
        longEndAt = foundAt;
      } else {
        shortEndFrom = from;
        shortEndAt = foundAt;
      }
    }
    return foundAt !== -1;
  };

  /** The first `{{!` of the statement between `from` and `to`, or -1. */
  const findCommentTag = (from: number, to: number): number => {
    if (nextCommentTag === -1) return -1;
    if (joined) {
      COMMENT_TAG.lastIndex = 0;
      const match = COMMENT_TAG.exec(s.slice(from, to));
      return match ? from + match.index : -1;
    }
    if (nextCommentTag < from) {
      COMMENT_TAG.lastIndex = from;
      nextCommentTag = COMMENT_TAG.exec(text)?.index ?? -1;
    }
    return nextCommentTag !== -1 && nextCommentTag < to ? nextCommentTag : -1;
  };

  /**
   * The last ">" between `from` and `to` that is not inside a template tag.
   * `fallback` is the last ">" of all. The ">" of a partial, `{{> name}}`,
   * does not end a section tag.
   */
  const lastBracketOutsideTags = (
    from: number,
    to: number,
    fallback: number,
  ): number => {
    let last = -1;
    let index = from;
    while (index < to) {
      const code = s.charCodeAt(index);
      if (code === OPEN_BRACE) {
        const afterTag = skipTag(index, to);
        if (afterTag > index) {
          index = afterTag;
          continue;
        }
      } else if (code === GREATER) {
        last = index;
      }
      index++;
    }
    return last === -1 ? fallback : last;
  };

  /** True when the rest of the line, from `from`, holds block tags and nothing else. */
  const onlyBlockTags = (from: number, to: number): boolean => {
    let index = skipSpaces(from, to);
    while (index < to) {
      let end = -1;
      if (
        s.charCodeAt(index) === OPEN_BRACE &&
        s.charCodeAt(index + 1) === OPEN_BRACE
      ) {
        const ender = commentEndFor(index);
        if (ender) {
          end = endOfMatch(ender, index + 3, to);
        } else {
          BLOCK_TAG.lastIndex = index;
          const match = BLOCK_TAG.exec(s);
          if (match && index + match[0].length <= to) {
            end = index + match[0].length;
          }
        }
      }
      if (end === -1) return false;
      index = skipSpaces(end, to);
    }
    return true;
  };

  while (line < lineCount) {
    // 1. Read one statement: a line, and the lines joined to it.
    const first = line;
    readPiece(line++);
    s = text;
    joined = false;
    ownLine = first;
    forgetMissing();
    let a = pieceStart;
    let b = pieceStop;
    let continuations: Range[] | undefined;
    if (pieceFed) {
      let end = pieceStop;
      if (end > pieceStart && text.charCodeAt(end - 1) === CR) end--;
      if (end > pieceStart && text.charCodeAt(end - 1) === BACKSLASH) {
        continuations = [range(end - 1, end)];
        joined = true;
        // The joined text is kept in pieces and put together once, after the
        // last line. Adding to one string line by line, and cutting its end
        // off again, costs the square of the number of lines.
        parts.length = 0;
        joinedLength = 0;
        addPart(text.slice(pieceStart, end - 1));
        segmentAt.length = 0;
        segmentOffset.length = 0;
        segmentLine.length = 0;
        segmentAt.push(0);
        segmentOffset.push(pieceStart);
        segmentLine.push(first);
        while (line < lineCount) {
          readPiece(line++);
          segmentAt.push(joinedLength);
          segmentOffset.push(pieceStart);
          segmentLine.push(line - 1);
          addPart(text.slice(pieceStart, pieceStop));
          if (!pieceFed) break;
          // httpd looks at the end of everything joined so far, so a backslash
          // that an earlier line left behind counts when this line is empty.
          end = joinedLength;
          if (end > 0 && codeFromEnd(1) === CR) end--;
          if (end === 0 || codeFromEnd(joinedLength - end + 1) !== BACKSLASH) {
            break;
          }
          continuations.push(range(end - 1, end));
          cutTo(end - 1);
          while (
            segmentAt.length > 1 &&
            segmentAt[segmentAt.length - 1]! >= joinedLength
          ) {
            segmentAt.pop();
            segmentOffset.pop();
            segmentLine.pop();
          }
        }
        s = parts.length === 1 ? parts[0]! : parts.join("");
        a = 0;
        b = s.length;
      }
    }

    const setLines = (kind: LineKind, depth: number) => {
      lines[first] = { kind, depth };
      for (let other = first + 1; other < line; other++) {
        lines[other] = { kind: "continuation", depth };
      }
    };

    // 2. Trim, as httpd does, then decide what the line is.
    a = skipSpaces(a, b);
    const untrimmed = b;
    while (b > a && isSpace(s.charCodeAt(b - 1))) b--;

    if (a >= b) {
      setLines("blank", stack.length);
      continue;
    }

    const brokenContinuation =
      b < untrimmed && s.charCodeAt(b - 1) === BACKSLASH
        ? range(b - 1, b)
        : undefined;

    /** Sets what every kind of node can carry about the lines it was read from. */
    const finish = (node: Node) => {
      if (continuations) node.continuations = continuations;
      if (brokenContinuation) node.brokenContinuation = brokenContinuation;
      add(node);
    };

    // The body of <Perl> and of the mod_lua blocks is program code. Only the
    // line that ends it means something.
    if (codeIndex !== -1) {
      const name = lowerNames[codeIndex]!;
      const ends =
        name === "perl"
          ? b - a === 7 && s.startsWith("</Perl>", a)
          : b - a >= name.length + 2 &&
            s.startsWith("</", a) &&
            s.slice(a + 2, a + 2 + name.length).toLowerCase() === name;
      if (ends) {
        const tag = range(a, b);
        lastEnd = tag.end;
        close(tag, undefined);
        setLines("section-close", stack.length);
        continue;
      }
      const node: TemplateLine = {
        type: "template",
        text: s.slice(a, b),
        range: range(a, b),
        parent: null,
        templatePrefix: null,
        code: true,
      };
      finish(node);
      setLines("template", stack.length);
      lastEnd = node.range.end;
      continue;
    }

    // What mod_perl hides from httpd. With mod_perl missing httpd refuses
    // the line that started it, so there is no other way to read these lines.
    if (hidden !== NOT_HIDDEN) {
      if (hidden === HIDDEN_POD && b - a === 4 && s.startsWith("=cut", a)) {
        hidden = NOT_HIDDEN;
      } else {
        // Inside a conditional section that httpd skips, the line is read
        // after all, and a tag on it counts.
        if (conditionalCount > 0 && s.charCodeAt(a) === LESS) {
          stackUnknown = true;
        }
        const node: TemplateLine = {
          type: "template",
          text: s.slice(a, b),
          range: range(a, b),
          parent: null,
          templatePrefix: null,
          code: true,
        };
        finish(node);
        setLines("template", stack.length);
        lastEnd = node.range.end;
        continue;
      }
    }

    // Block tags of a template before the statement itself.
    let r = a;
    let prefix: TemplatePrefix | null = null;
    if (templates) {
      let prefixEnd = a;
      // True when all of the line belongs to a comment of several lines.
      let commentLine = false;
      if (openComment !== null) {
        const end = endOfMatch(openComment, a, b);
        if (end === -1) {
          commentLine = true;
          r = b;
        } else {
          (templateComments ??= []).push({
            range: { start: openCommentStart, end: endAt(end) },
            endRange: range(matchStart, end),
          });
          openComment = null;
          prefixEnd = end;
          r = skipSpaces(end, b);
          commentLine = r >= b;
        }
      }
      while (
        r < b &&
        s.charCodeAt(r) === OPEN_BRACE &&
        s.charCodeAt(r + 1) === OPEN_BRACE
      ) {
        const ender = commentEndFor(r);
        let end: number;
        if (ender) {
          end = endOfMatch(ender, r + 3, b);
          if (end === -1) {
            // A comment that some later line ends. With no end anywhere it
            // is not a comment, and the line is read as it stands.
            if (line < lineCount && endsLater(ender, lineStarts[line]!)) {
              openComment = ender;
              openCommentStart = startAt(r);
              commentLine = true;
              r = b;
            }
            break;
          }
        } else {
          BLOCK_TAG.lastIndex = r;
          const match = BLOCK_TAG.exec(s);
          if (!match || r + match[0].length > b) break;
          end = r + match[0].length;
        }
        prefixEnd = end;
        r = skipSpaces(prefixEnd, b);
      }
      // A comment that starts after other text on the line and ends on a
      // later line: the statement stops where the comment starts.
      for (
        let tag = commentLine ? -1 : findCommentTag(r, b);
        tag !== -1;
        tag = findCommentTag(tag, b)
      ) {
        const ender = commentEndFor(tag)!;
        const end = endOfMatch(ender, tag + 3, b);
        if (end !== -1) {
          tag = end;
          continue;
        }
        if (
          tag > r &&
          line < lineCount &&
          endsLater(ender, lineStarts[line]!)
        ) {
          openComment = ender;
          openCommentStart = startAt(tag);
          b = tag;
          while (b > r && isSpace(s.charCodeAt(b - 1))) b--;
        }
        break;
      }
      if (r >= b || s.startsWith("{{", r)) {
        const node: TemplateLine = {
          type: "template",
          text: s.slice(a, b),
          range: range(a, b),
          parent: null,
          templatePrefix: null,
        };
        if (commentLine) node.comment = true;
        finish(node);
        setLines("template", stack.length);
        lastEnd = node.range.end;
        continue;
      }
      if (prefixEnd > a) {
        prefix = { text: s.slice(a, prefixEnd), range: range(a, prefixEnd) };
      }
    }

    const whole = range(r, b);
    lastEnd = whole.end;

    if (s.charCodeAt(r) === HASH) {
      const node: Comment = {
        type: "comment",
        text: s.slice(r + 1, b),
        range: whole,
        parent: null,
        templatePrefix: prefix,
      };
      finish(node);
      setLines("comment", stack.length);
      continue;
    }

    findReferences(r, b);

    // The first word says what the line is. httpd reads it like any other
    // word, so it may be quoted.
    readWord(r, b);
    const first0 = wordValue.charCodeAt(0);

    if (wordValue === "") {
      (ignoredLines ??= []).push(whole);
      setLines("directive", stack.length);
      continue;
    }

    // 3. A closing tag.
    if (first0 === LESS && wordValue.charCodeAt(1) === SLASH) {
      if (wordTemplated && wordQuote === null) {
        // "</VirtualHost>{{/each}}": block tags written right after the tag
        // are not part of it. They leave no text behind when the template
        // is filled in.
        let bracket = wordStart + 2;
        while (bracket < wordEnd && s.charCodeAt(bracket) !== GREATER) {
          bracket++;
        }
        if (bracket + 1 < wordEnd && onlyBlockTags(bracket + 1, wordEnd)) {
          readWord(wordStart, bracket + 1);
        }
      }
      const word = wordValue;
      const lower = word.toLowerCase();
      const tag = range(wordStart, wordEnd);
      const trailing = trailingText(wordEnd, b);
      const hasBracket = word.charCodeAt(word.length - 1) === GREATER;
      const top = stack.length - 1;
      // In a template, block tags after the tag are not text on its line.
      const alone =
        wordEnd === b ||
        (templates && trailing !== undefined && onlyBlockTags(wordEnd, b));

      if (top === -1) {
        structureProblem(
          "stray-closing-tag",
          `${word} without a matching <${word.slice(2)} section.`,
          tag,
        );
        setLines("section-close", 0);
        continue;
      }

      // A macro's body is stored unread: only </Macro> ends it, and a tag
      // that does not fit is not an error until the macro is used.
      if (macroIndex !== -1) {
        const match = hasBracket
          ? findOpen(lower.slice(2, -1), macroIndex - 1)
          : -1;
        if (
          match > macroIndex ||
          (match === macroIndex && lower === "</macro>")
        ) {
          while (stack.length - 1 > match) {
            macroBalanced = false;
            abandon(tag.start, false);
          }
          if (match === macroIndex && !macroBalanced) {
            const name = stack[match]!.args[0]?.value.toLowerCase();
            if (name !== undefined) (lopsidedMacros ??= new Set()).add(name);
          }
          close(tag, trailing);
        } else {
          macroBalanced = false;
        }
        setLines("section-close", stack.length);
        continue;
      }

      const open = stack[top]!;
      const exact = "</" + lowerNames[top]! + ">";
      // `strict` is what httpd asks for where it builds the tree, `lax` what
      // it asks for while it skips the body of a conditional section.
      let strict = lower === exact;
      let lax = strict;
      if (conditionalCount > 0) {
        const laxName = lower.slice(2, -1);
        lax =
          laxName === skipNames[top] ||
          (kinds[top] === CONDITIONAL && laxName === lowerNames[top]);
        if (strict && kinds[top] === CONDITIONAL) {
          // A kept conditional section ends only at a line that is its
          // closing tag and nothing else, compared before quotes are removed.
          strict =
            wordQuote === null &&
            wordStart === r &&
            alone &&
            wordEnd - wordStart === word.length;
        }
      }
      if (
        !strict &&
        !lax &&
        kinds[top] !== CONDITIONAL &&
        (open.nameVariables !== undefined ||
          variablesIn(wordStart, wordEnd) !== undefined)
      ) {
        // A name that comes from a variable cannot be compared. The closing
        // tag of a conditional section can: httpd looks for it before it
        // fills variables in.
        strict = true;
        lax = true;
      }
      if (strict || lax) {
        const section = close(tag, trailing);
        if (strict !== lax) {
          section.closeAcceptedWhen = strict ? "kept" : "skipped";
        }
        setLines("section-close", stack.length);
        continue;
      }

      if (!hasBracket) {
        structureProblem(
          "missing-closing-bracket",
          `${word} is missing its closing ">".`,
          tag,
        );
      }
      // The tag does not end the innermost section. It most likely belongs
      // to a section further out, whose inner sections were never closed.
      // Without its ">" the word may hold more than the name: "</A>b".
      const cut = lower.indexOf(">");
      const wanted = hasBracket
        ? lower.slice(2, -1)
        : lower.slice(2, cut === -1 ? lower.length : cut);
      const match = findOpen(wanted, -1);
      if (match !== -1) {
        while (stack.length - 1 > match) abandon(tag.start, true);
        close(tag, trailing);
      } else if (hasBracket) {
        structureProblem(
          "mismatched-closing-tag",
          `Expected </${open.name}> but saw ${word}.`,
          tag,
        );
        // Nothing else ends the open section, so this tag was meant to. Left
        // open, it would swallow the lines below, and they would be judged
        // by a section they are not in.
        if (!stackUnknown && !endsByName(open)) close(tag, trailing);
      }
      setLines("section-close", stack.length);
      continue;
    }

    // httpd drops one ">" from the end of the first word, as in "<Limit>",
    // unless the second character of the word is "/".
    const stripped =
      wordValue.charCodeAt(wordValue.length - 1) === GREATER &&
      wordValue.charCodeAt(1) !== SLASH;
    const nameValue = stripped ? wordValue.slice(0, -1) : wordValue;
    const nameVariables =
      referenceStart.length > 0 ? variablesIn(wordStart, wordEnd) : undefined;
    // Where the name is in the text, without quotes and without that ">".
    const inner = wordQuote === null ? 0 : 1;
    const nameStart = wordStart + inner;
    const nameEnd = Math.max(
      nameStart,
      wordEnd - (wordClosed ? inner : 0) - (stripped ? 1 : 0),
    );
    const nameWordEnd = wordEnd;

    // 4. An opening tag.
    if (first0 === LESS) {
      const name = nameValue.slice(1);
      const lowerName = name.toLowerCase();
      let argsStart = skipSpaces(nameWordEnd, b);
      let argsEnd: number;
      let openEnd: number;
      let bracketAt = -1;
      let missing = false;
      const bare = argsStart >= b;
      if (bare) {
        // No arguments: httpd reads the tag as if a ">" followed.
        argsStart = argsEnd = nameEnd;
        openEnd = nameWordEnd;
        if (stripped) bracketAt = nameEnd;
      } else {
        // The tag ends at the last ">" of the line, wherever that is.
        let last = b - 1;
        if (lowerName === "ifversion") {
          last = versionBracket(argsStart, b);
        } else {
          while (last >= argsStart && s.charCodeAt(last) !== GREATER) last--;
          if (templates && last >= argsStart) {
            last = lastBracketOutsideTags(argsStart, b, last);
          }
        }
        if (last >= argsStart) {
          bracketAt = last;
          // A version in quotes keeps its ">": it cannot be cut out of them.
          const quoteEnd = lowerName === "ifversion" ? versionQuoteEnd : -1;
          argsEnd = quoteEnd === -1 ? last : quoteEnd;
          openEnd = quoteEnd === -1 ? last + 1 : quoteEnd;
        } else {
          argsEnd = b;
          openEnd = b;
          missing = true;
        }
      }
      while (argsEnd > argsStart && isSpace(s.charCodeAt(argsEnd - 1))) {
        argsEnd--;
      }

      const openRange = range(r, openEnd);
      // While httpd skips the body of a conditional section it asks nothing
      // of the opening tags in it.
      if (conditionalCount === 0) {
        // A variable on the line may bring the ">" with it.
        if (missing && referenceStart.length === 0) {
          structureProblem(
            "missing-closing-bracket",
            `<${name}> directive is missing its closing ">".`,
            openRange,
          );
        }
        if (name === "") {
          structureProblem(
            "empty-section-name",
            "A section needs a name after <.",
            openRange,
          );
        }
      }
      const section: Section = {
        type: "section",
        name,
        nameRange: range(Math.min(nameStart + 1, nameEnd), nameEnd),
        args: readArgs(argsStart, argsEnd),
        rawArgs: s.slice(argsStart, argsEnd),
        argsRange: range(argsStart, argsEnd),
        openRange,
        closeRange: null,
        children: [],
        range: openRange,
        parent: null,
        templatePrefix: prefix,
      };
      if (nameVariables) section.nameVariables = nameVariables;
      if (hashArgIndex !== -1) section.hashArgIndex = hashArgIndex;
      if (bracketAt !== -1) {
        section.closingBracket = range(bracketAt, bracketAt + 1);
        if (!bare) {
          const trailing = trailingText(openEnd, b);
          if (trailing) section.openTrailing = trailing;
        }
      }
      if (stripped && !bare) section.nameBracket = range(nameEnd, nameEnd + 1);
      finish(section);
      setLines("section-open", stack.length);

      const kind =
        lowerName === "macro"
          ? MACRO
          : lowerName === "perl" || isLuaBlock(lowerName)
            ? CODE
            : isConditionalName(lowerName)
              ? CONDITIONAL
              : ORDINARY;
      stack.push(section);
      kinds.push(kind);
      lowerNames.push(lowerName);
      // While it skips, httpd keeps the ">" of "<Name> args" in the name.
      skipNames.push(stripped && !bare ? lowerName + ">" : lowerName);
      if (kind === CONDITIONAL) {
        conditionalCount++;
      } else if (kind === CODE) {
        codeIndex = stack.length - 1;
      } else if (kind === MACRO && macroIndex === -1) {
        macroIndex = stack.length - 1;
        macroBalanced = true;
      }
      continue;
    }

    // 5. A directive.
    const argsStart = skipSpaces(nameWordEnd, b);
    const node: Directive = {
      type: "directive",
      name: nameValue,
      nameRange: range(
        wordStart,
        wordQuote === null && stripped ? nameWordEnd - 1 : nameWordEnd,
      ),
      args: readArgs(nameWordEnd, b),
      rawArgs: s.slice(argsStart, b),
      argsRange: range(argsStart, b),
      range: whole,
      parent: null,
      templatePrefix: prefix,
    };
    if (nameVariables) node.nameVariables = nameVariables;
    if (stripped) node.nameBracket = range(nameEnd, nameEnd + 1);
    if (hashArgIndex !== -1) node.hashArgIndex = hashArgIndex;
    finish(node);
    setLines("directive", stack.length);
    if (first0 === EQUALS || first0 === UNDERSCORE) {
      const lowerName = nameValue.toLowerCase();
      if (macroIndex !== -1) {
        // A macro's body is stored unread.
      } else if (lowerName === "=pod" || lowerName === "=back") {
        hidden = HIDDEN_POD;
      } else if (lowerName === "__end__") {
        hidden = HIDDEN_REST;
      }
    }
    if (
      lopsidedMacros !== undefined &&
      nameValue.length === 3 &&
      nameValue.toLowerCase() === "use" &&
      lopsidedMacros.has(node.args[0]?.value.toLowerCase() ?? "")
    ) {
      stackUnknown = true;
    }
  }

  // Sections still open at the end of the text. httpd accepts that in the
  // body of a conditional section it keeps, so from the outermost open
  // conditional section inwards it is not a problem. Neither is a <Perl>
  // section left open, nor what a macro's body left open.
  const firstConditional = kinds.indexOf(CONDITIONAL);
  const openMacro = macroIndex;
  while (stack.length > 0) {
    const index = stack.length - 1;
    const conditional = firstConditional !== -1 && index >= firstConditional;
    if (conditional) stack[index]!.closeAcceptedWhen = "kept";
    const tolerated =
      conditional ||
      (openMacro !== -1 && index > openMacro) ||
      lowerNames[index] === "perl";
    if (index === openMacro) macroIndex = -1;
    abandon(lastEnd, !tolerated);
  }

  const document: Document = { text, templates, nodes, lines, problems };
  if (text.charCodeAt(0) === BOM) {
    document.bom = {
      start: { line: 0, character: 0, offset: 0 },
      end: { line: 0, character: 1, offset: 1 },
    };
  }
  if (openComment !== null) {
    // The mark that was seen ahead was never read: a NUL character hides
    // it, or it stands in program code.
    (templateComments ??= []).push({
      range: { start: openCommentStart, end: lastEnd },
      endRange: { start: lastEnd, end: lastEnd },
    });
  }
  if (templateComments) document.templateComments = templateComments;
  if (ignoredLines) document.ignoredLines = ignoredLines;
  if (nulCharacters) document.nulCharacters = nulCharacters;
  return document;
}
