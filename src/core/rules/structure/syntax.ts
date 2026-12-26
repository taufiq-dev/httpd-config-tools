/**
 * What is wrong with the text itself: the problems the parser records and
 * the places where the server reads a line differently from how it looks.
 */
import {
  sectionShape,
  type ConfigModel,
  type Tri,
} from "../../analysis/index.ts";
import {
  walk,
  type Document,
  type Position,
  type Problem,
  type ProblemCode,
  type Range,
  type Section,
} from "../../ast.ts";
import type { Fix, FixApplicability, Severity } from "../../diagnostic.ts";
import type { Report, Rule, RuleContext } from "../types.ts";
import { tagIsComplete } from "./arguments.ts";
import {
  andRefuses,
  argsAreFixed,
  conflictMarkerAt,
  downTheSections,
  emptyRangeAt,
  entriesFor,
  lineEnding,
  MANUAL,
  moveToOwnLine,
  nameIsFixed,
  ODD_SPACE,
  oddSpaceName,
  refuses,
  shown,
  startsWithOddSpace,
  SYNTAX_URL,
  textOf,
  unlessSkipped,
} from "./shared.ts";

const SECTIONS_URL = `${MANUAL}sections.html`;

// The problems the parser records

/**
 * Finds a section by the place of its opening or closing tag. The index is
 * built on first use.
 */
type TagAt = (offset: number) => Section | undefined;

function tagAt(document: Document): TagAt {
  let index: Map<number, Section> | undefined;
  return (offset) => {
    if (!index) {
      index = new Map();
      for (const node of walk(document.nodes)) {
        if (node.type !== "section") continue;
        index.set(node.openRange.start.offset, node);
        if (node.closeRange) index.set(node.closeRange.start.offset, node);
      }
    }
    return index.get(offset);
  };
}

type FileKind = "server" | "htaccess";

const startsAt = (section: Section): number => section.openRange.start.offset;

/** What the rules about tags need to know about the problems of the whole file. */
interface TagProblems {
  /** The section that is open at each closing tag for another section, by the place of that tag. */
  openAt: ReadonlyMap<number, Section | null>;
  /** The sections in `openAt`. */
  open: ReadonlySet<Section>;
  /** Where the tags with no section name stand. */
  nameless: ReadonlySet<number>;
}

const tagProblems = new WeakMap<Document, TagProblems>();

/**
 * Finds the open section for every mismatched closing tag in one pass over
 * the file, since a broken file can have thousands of them. A merge
 * conflict marker, which reads like an opening tag, is not counted as one.
 */
function tagProblemsOf(document: Document): TagProblems {
  const known = tagProblems.get(document);
  if (known) return known;
  const offsets = document.problems
    .filter((problem) => problem.code === "mismatched-closing-tag")
    .map((problem) => problem.range.start.offset)
    .toSorted((a, b) => a - b);
  const openAt = new Map<number, Section | null>();
  const around: Section[] = [];
  let next = 0;
  const leave = (offset: number): void => {
    while (around.length > 0 && around.at(-1)!.range.end.offset <= offset) {
      around.pop();
    }
  };
  const settle = (before: number): void => {
    for (; next < offsets.length && offsets[next]! < before; next++) {
      leave(offsets[next]!);
      openAt.set(offsets[next]!, around.at(-1) ?? null);
    }
  };
  if (offsets.length > 0) {
    for (const node of walk(document.nodes)) {
      if (node.type !== "section") continue;
      settle(node.range.start.offset);
      if (conflictMarkerAt(document, node.range.start.offset)) continue;
      leave(node.range.start.offset);
      around.push(node);
    }
    settle(Infinity);
  }
  const result: TagProblems = {
    openAt,
    open: new Set([...openAt.values()].filter((section) => section !== null)),
    nameless: new Set(
      document.problems
        .filter((problem) => problem.code === "empty-section-name")
        .map((problem) => problem.range.start.offset),
    ),
  };
  tagProblems.set(document, result);
  return result;
}

interface ProblemReport {
  message: string;
  fixes?: Fix[];
}

/** The finding for a problem, or null when another rule reports the same mistake. */
type Describe = (
  problem: Problem,
  document: Document,
  tag: TagAt,
  fileKind: FileKind,
  context: RuleContext,
) => ProblemReport | null;

const addBracket = (
  at: Position,
  applicability: FixApplicability = "safe",
): Fix => ({
  title: 'Add the missing ">"',
  applicability,
  edits: [{ range: emptyRangeAt(at), newText: ">" }],
});

/**
 * The fix for an opening tag without its ">". It is safe only when the tag
 * holds nothing but what its section takes. With a comment behind it the
 * ">" goes before the "#", and a person has to say that it is a comment:
 * inside the tag the server would take its words as arguments. A tag with
 * other words that do not belong gets no fix, since a ">" after them leaves
 * a tag that the server refuses or reads in another way.
 */
function bracketFixes(document: Document, section: Section): Fix[] {
  if (!bracketHeals(document, section.openRange)) return [];
  const { args } = section;
  const hash = args.findIndex(
    (arg) => arg.quote === null && arg.value.startsWith("#"),
  );
  if (hash === -1) {
    return tagIsComplete(section, args)
      ? [addBracket(section.openRange.end)]
      : [];
  }
  const last = hash === 0 ? section.nameRange : args[hash - 1]!.range;
  // On another line the ">" would not end the line that the server joins.
  if (last.end.line !== section.openRange.start.line) return [];
  return tagIsComplete(section, args.slice(0, hash))
    ? [addBracket(last.end, "manual")]
    : [];
}

/** The text from an offset to the end of its line. */
function lineRest(document: Document, from: number): string {
  const end = document.text.indexOf("\n", from);
  return document.text.slice(from, end === -1 ? document.text.length : end);
}

/**
 * True when a ">" at the end of the tag makes it a whole tag. It does not
 * when the line ends in a backslash, which would then stand before the
 * ">", or when the ">" has slipped to the start of the next line, where one
 * more would leave that line broken.
 */
function bracketHeals(document: Document, tag: Range): boolean {
  const { text } = document;
  const rest = lineRest(document, tag.end.offset);
  if (rest.trim() !== "") return false;
  if (textOf(document, tag).trimEnd().endsWith("\\")) return false;
  const next = tag.end.offset + rest.length + 1;
  return next > text.length || !lineRest(document, next).trim().startsWith(">");
}

/** True when section-directive-mixup reports the tag: a directive written as a section has nothing to close. */
function isDirectiveAsSection(section: Section, context: RuleContext): boolean {
  if (!nameIsFixed(section)) return false;
  const definitions = context.catalog.definitions(section.name);
  return (
    definitions.length > 0 &&
    !definitions.some((entry) => entry.section) &&
    context.model.context(section).checked
  );
}

/** True when name-trailing-bracket reports that the name ends in more than one ">". */
const reportsTrailingBrackets = (
  section: Section,
  { model }: RuleContext,
): boolean =>
  section.nameBracket !== undefined &&
  section.closingBracket !== undefined &&
  section.name.endsWith(">") &&
  nameIsFixed(section) &&
  !startsWithOddSpace(section.name) &&
  model.context(section).checked;

const describeUnclosed: Describe = (
  problem,
  document,
  tag,
  fileKind,
  context,
) => {
  const section = tag(problem.range.start.offset);
  const name = section?.name ?? "";
  // One finding per mistake: a tag with no name, a closing tag with another
  // name and a directive in angle brackets are each reported as that.
  const others = tagProblemsOf(document);
  if (others.nameless.has(problem.range.start.offset)) return null;
  if (section && others.open.has(section)) return null;
  if (section && isDirectiveAsSection(section, context)) return null;
  return {
    message: neverClosed(name, fileKind),
  };
};

const neverClosed = (name: string, fileKind: FileKind): string =>
  `<${name}> is never closed. ${refuses(fileKind)} Add </${name}> where the section ends.`;

/**
 * The `<Macro>` sections inside a conditional section that are never
 * closed. The parser records no problem for them, but the server refuses
 * them whatever the condition is: it reads the body of a macro up to
 * `</Macro>`, and finds the wrong closing tag when it skips the section.
 */
function openMacros({ document, model }: RuleContext): Section[] {
  return model.macros.definitions
    .map(({ section }) => section)
    .filter(
      (section) =>
        section.closeRange === null &&
        section.closeAcceptedWhen === "kept" &&
        !conflictMarkerAt(document, startsAt(section)),
    );
}

function reportOpenMacros(context: RuleContext): void {
  const { model, report } = context;
  for (const section of openMacros(context)) {
    report({
      at: section.openRange,
      message: neverClosed(section.name, model.fileKind),
    });
  }
}

const describeStray: Describe = (problem, document, _tag, fileKind) => ({
  message: `${textOf(document, problem.range)} closes a section that is not open here. ${refuses(fileKind)} Remove it, or add the opening tag it belongs to.`,
});

const describeMismatched: Describe = (
  problem,
  document,
  tag,
  fileKind,
  context,
) => {
  const closing = textOf(document, problem.range);
  const others = tagProblemsOf(document);
  const open = others.openAt.get(problem.range.start.offset);
  if (!open) return describeStray(problem, document, tag, fileKind, context);
  if (others.nameless.has(startsAt(open))) return null;
  // <Directory>> : the closing tag is right, and name-trailing-bracket
  // reports the ">" too many in the opening tag.
  if (
    closing.toLowerCase() ===
      `</${open.name.replace(/>+$/, "")}>`.toLowerCase() &&
    reportsTrailingBrackets(open, context)
  ) {
    return null;
  }
  return {
    message: `${closing} does not close <${open.name}>, the section that is open here. The server expects </${open.name}> and ${andRefuses(fileKind)}. Correct the name, or close <${open.name}> first.`,
  };
};

/** The position `by` characters further along the same line. */
const along = (position: Position, by: number): Position => ({
  line: position.line,
  character: position.character + by,
  offset: position.offset + by,
});

/** A closing tag that is complete but for the no-break spaces after its ">". */
const ODD_SPACES_AFTER_TAG = new RegExp(`^(</[^>]*>)(${ODD_SPACE.source}+)$`);

/** What is wrong with a closing tag that does not end in ">". */
function describeClosingTag(
  problem: Problem,
  document: Document,
  section: Section | undefined,
  fileKind: FileKind,
): ProblemReport {
  const tag = textOf(document, problem.range);
  const odd = ODD_SPACES_AFTER_TAG.exec(tag);
  if (odd) {
    const from = along(problem.range.start, odd[1]!.length);
    return {
      message: `After ${odd[1]} stands ${oddSpaceName(odd[2]![0]!)}, which the server does not take as a space. It reads the character as the end of the tag, finds no ">" there and ${andRefuses(fileKind)}. Remove it.`,
      fixes: [
        {
          title: "Remove the character after the tag",
          applicability: "safe",
          edits: [
            { range: { start: from, end: problem.range.end }, newText: "" },
          ],
        },
      ],
    };
  }
  // </Name > : the ">" is there, but a space keeps it from the name.
  const apart = section?.closeTrailing;
  if (apart?.text === ">" && !tag.includes(">")) {
    return {
      message: `A space stands between ${tag} and its ">". The server does not take that as a closing tag and ${andRefuses(fileKind)}. Remove the space.`,
      fixes: [
        {
          title: 'Remove the space before the ">"',
          applicability: "safe",
          edits: [
            {
              range: { start: problem.range.end, end: apart.range.end },
              newText: ">",
            },
          ],
        },
      ],
    };
  }
  return {
    message: `${tag} has no ">" at its end. The server does not take it as a closing tag and ${andRefuses(fileKind)}. End the tag with ">".`,
    // The server compares the closing tag as a whole: with other words in it, one more ">" does not help.
    ...(/[\s>]/.test(tag) || apart || !bracketHeals(document, problem.range)
      ? {}
      : { fixes: [addBracket(problem.range.end)] }),
  };
}

const describeMissingBracket: Describe = (problem, document, tag, fileKind) => {
  const text = textOf(document, problem.range);
  const section = tag(problem.range.start.offset);
  if (text.startsWith("</")) {
    return describeClosingTag(problem, document, section, fileKind);
  }
  const name = section?.name ?? "";
  if (name.toLowerCase() === "ifversion") {
    return {
      message: `The server cannot find the end of this <IfVersion> tag and ${andRefuses(fileKind)}. The tag takes at most three words and ends in ">".`,
    };
  }
  if (text.includes(">")) {
    return {
      message: `The line of <${name}> goes on after its ">". The server takes the whole line as the tag, finds no ">" at its end and ${andRefuses(fileKind)}. Put the rest on a line of its own.`,
    };
  }
  return {
    message: `<${name} has no ">" at the end of its line. ${refuses(fileKind)} End the tag with ">".`,
    // Without a name there is no tag to complete: the "<" was in quotes.
    fixes: section && name !== "" ? bracketFixes(document, section) : [],
  };
};

const describeEmptyName: Describe = (_problem, _document, _tag, fileKind) => ({
  message: `No name follows the "<" that starts this line. ${refuses(fileKind)} Write the section name right after "<".`,
});

/**
 * A quoted argument that ends in a backslash and its own quote, with no
 * other quote in it: `"D:\\www\\"`. The reader sees a closing quote there.
 */
const ENDS_IN_ESCAPED_QUOTE = /^(["'])((?:(?!\1)[^])*)\\\1$/;

/** A Windows path: `D:\\www`, or `\\\\server\\share`. */
const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/**
 * The place of the backslash in a quoted argument such as
 * `"D:\\logs\\" combined`, where the only other quote has a backslash before
 * it and a space after it. Null for any other text. With a space before the
 * backslash too, the quote may as well open something: `"say \\" x`.
 */
function quoteBeforeWords(raw: string): number | null {
  const at = raw.indexOf(raw[0]!, 1);
  if (at === -1 || raw.includes("\n") || raw.includes(raw[0]!, at + 1)) {
    return null;
  }
  return /[^\s\\]\\$/.test(raw.slice(1, at)) && /[ \t]/.test(raw[at + 1] ?? "")
    ? at - 1
    : null;
}

const removeBackslash = (start: Position, end: Position): Fix[] => [
  {
    title: "Remove the backslash before the last quote",
    // It changes the value the server reads.
    applicability: "manual",
    edits: [{ range: { start, end }, newText: "" }],
  },
];

const describeUnclosedQuote: Describe = (problem, document) => {
  const raw = textOf(document, problem.range);
  const before = ENDS_IN_ESCAPED_QUOTE.exec(raw)?.[2];
  const earlier = before === undefined ? quoteBeforeWords(raw) : null;
  if (earlier !== null) {
    const path = WINDOWS_PATH.test(raw.slice(1));
    const at = raw.length - earlier;
    return {
      message: `The backslash before the last quote makes that quote part of the ${path ? "path" : "value"}, so the server takes the rest of the line as one argument. Remove that backslash${path ? ', or write the path with "/"' : ""}.`,
      fixes: removeBackslash(
        along(problem.range.end, -at),
        along(problem.range.end, 1 - at),
      ),
    };
  }
  if (before === undefined) {
    return {
      message:
        "This quote is never closed. The server takes the rest of the line as one argument. Add the closing quote.",
    };
  }
  const end = problem.range.end;
  const path = WINDOWS_PATH.test(before);
  return {
    message: `The backslash before the last quote makes that quote part of the ${path ? "path" : "value"}, so the server takes a ${path ? "path" : "value"} that ends in ${raw[0]}. Remove that backslash${path ? ', or write the path with "/"' : ""}.`,
    fixes: removeBackslash(along(end, -2), along(end, -1)),
  };
};

const TEMPLATE_TAGS = /\{\{[\s\S]*?\}\}+/g;

/**
 * True for a tag such as `</VirtualHost>{{/each}}`: in a template, the
 * tags after the ">" leave no text, so the line the server gets ends in ">".
 */
const endsInBracketOnceRendered = (tag: string): boolean =>
  tag.includes("{{") && tag.replace(TEMPLATE_TAGS, "").trimEnd().endsWith(">");

function problemRule(
  code: ProblemCode,
  severity: Severity,
  description: string,
  url: string,
  describe: Describe,
  also?: (context: RuleContext) => void,
): Rule {
  return {
    meta: { id: code, severity, description, url },
    check(context) {
      const { document, model, report } = context;
      const tag = tagAt(document);
      for (const problem of document.problems) {
        if (problem.code !== code) continue;
        if (
          code === "missing-closing-bracket" &&
          context.options.templates !== false &&
          endsInBracketOnceRendered(textOf(document, problem.range))
        ) {
          continue;
        }
        // unknown-directive reports a merge conflict marker.
        if (conflictMarkerAt(document, problem.range.start.offset)) continue;
        const found = describe(problem, document, tag, model.fileKind, context);
        if (found) report({ at: problem.range, ...found });
      }
      also?.(context);
    },
  };
}

/** True when a conditional section such as `<IfModule>` is somewhere around the place inside a section. */
const inConditional = downTheSections(
  false,
  (outer, section) =>
    outer || sectionShape(section.name)?.kind === "conditional",
);

/**
 * An opening tag without its ">" inside a conditional section. The parser
 * records no problem there, because the server only stumbles over the tag
 * when it reads the body of the conditional section.
 */
function bracketMissingInConditional(context: RuleContext): void {
  const { document, catalog, model, report } = context;
  if (!document.text.includes("<")) return;
  const reported = new Set(
    document.problems.map((problem) => problem.range.start.offset),
  );
  for (const section of walk(document.nodes)) {
    if (section.type !== "section" || section.closingBracket) continue;
    if (reported.has(section.openRange.start.offset)) continue;
    if (conflictMarkerAt(document, section.openRange.start.offset)) continue;
    if (!nameIsFixed(section) || !argsAreFixed(section)) continue;
    if (entriesFor(catalog, section).length === 0) continue;
    const where = model.context(section);
    if (!where.checked || !inConditional(section.parent)) continue;
    // <Name> words : the server stumbles over the tag when it reads the body
    // and over the closing tag when it skips the body.
    const live = section.nameBracket ? "yes" : where.live;
    if (live === "no") continue;
    report({
      at: section.openRange,
      severity: live === "yes" ? "error" : "warning",
      message: section.nameBracket
        ? `The tag of <${section.name}> does not end in ">". ${refuses(model.fileKind)} End the tag with ">" and put nothing between the name and its arguments but a space.`
        : `<${section.name} has no ">" at the end of its line. ${
            live === "yes"
              ? refuses(model.fileKind)
              : `When the condition around it holds, the server ${andRefuses(model.fileKind)}.`
          } End the tag with ">".`,
      fixes:
        section.nameBracket || section.args.length === 0
          ? []
          : bracketFixes(document, section),
    });
  }
}

const unclosedSection = problemRule(
  "unclosed-section",
  "error",
  "A section is opened and never closed.",
  SECTIONS_URL,
  describeUnclosed,
  reportOpenMacros,
);

const strayClosingTag = problemRule(
  "stray-closing-tag",
  "error",
  "A closing tag has no section to close.",
  SECTIONS_URL,
  describeStray,
);

const mismatchedClosingTag = problemRule(
  "mismatched-closing-tag",
  "error",
  "A closing tag names another section than the one that is open.",
  SECTIONS_URL,
  describeMismatched,
);

const missingClosingBracket = problemRule(
  "missing-closing-bracket",
  "error",
  'A section tag does not end in ">".',
  SECTIONS_URL,
  describeMissingBracket,
  bracketMissingInConditional,
);

const emptySectionName = problemRule(
  "empty-section-name",
  "error",
  'A line starts with "<" and no section name follows it.',
  SECTIONS_URL,
  describeEmptyName,
);

const unclosedQuote = problemRule(
  "unclosed-quote",
  "warning",
  "A quoted argument has no closing quote.",
  SYNTAX_URL,
  describeUnclosedQuote,
);

// byte-order-mark

const BOM = "\uFEFF";

const byteOrderMark: Rule = {
  meta: {
    id: "byte-order-mark",
    severity: "error",
    description: "The file starts with a byte-order mark.",
    url: SYNTAX_URL,
  },
  check({ document, model, report }) {
    if (document.bom) {
      report({
        at: document.bom,
        message: `The file starts with a byte-order mark. The server reads it as part of the first word of line 1, does not know that word and ${andRefuses(model.fileKind)}. Save the file as UTF-8 without a byte-order mark.`,
        fixes: [
          {
            title: "Remove the byte-order mark",
            applicability: "safe",
            edits: [{ range: document.bom, newText: "" }],
          },
        ],
      });
    }
    // A mark further down, as left behind when files are joined into one.
    if (!document.text.includes(BOM, 1)) return;
    for (const node of walk(document.nodes)) {
      if (node.type !== "directive" && node.type !== "section") continue;
      if (!node.name.startsWith(BOM)) continue;
      const start = node.nameRange.start;
      if (start.offset === document.bom?.start.offset) continue;
      if (!model.context(node).checked) continue;
      const mark = { start, end: along(start, 1) };
      report({
        at: mark,
        message: `This line starts with a byte-order mark, as happens when files are joined into one. The server reads it as part of the first word, does not know that word and ${andRefuses(model.fileKind)}. Remove the mark.`,
        fixes: [
          {
            title: "Remove the byte-order mark",
            applicability: "safe",
            edits: [{ range: mark, newText: "" }],
          },
        ],
      });
    }
  },
};

// The last line of a file, when the server drops it (reported by ignored-line)

/** The length of the text in UTF-8 bytes, which is what the server counts. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * The line buffer of the server starts at 206 bytes and grows to 414 when a
 * line does not fit. A last line with no line break that fills the buffer
 * exactly is taken for a line that goes on, and then dropped.
 */
const BUFFER_SIZES = [206, 414];

/** Where the last line of the text starts, with the lines a backslash joined to it. */
function lastLineStart(text: string): number {
  let start = text.lastIndexOf("\n") + 1;
  while (start >= 2 && text[start - 2] === "\\") {
    start = text.lastIndexOf("\n", start - 2) + 1;
  }
  return start;
}

/**
 * The longest line before `end`, in bytes. Lines joined by a backslash are
 * counted with the backslash and the line break, so the result is never
 * too small.
 */
function longestLineBefore(text: string, end: number): number {
  let longest = 0;
  let current = 0;
  let from = 0;
  while (from < end) {
    const to = text.indexOf("\n", from);
    const line = text.slice(from, to);
    current += utf8Length(line) + 1;
    if (!line.endsWith("\\")) {
      longest = Math.max(longest, current - 1);
      current = 0;
    }
    from = to + 1;
  }
  return longest;
}

/** The directive or closing tag on the last line, when the line is at the top level of the file. */
function lastStatement(document: Document, from: number): Range | null {
  const last = document.nodes.at(-1);
  if (!last || last.range.end.offset <= from) return null;
  if (last.type === "directive") return last.range;
  if (last.type !== "section" || !last.closeRange) return null;
  return last.closeRange.start.offset >= from ? last.closeRange : null;
}

const endOfText = (document: Document, near: Position): Position => {
  const rest = document.text.length - near.offset;
  return {
    line: near.line,
    character: near.character + rest,
    offset: document.text.length,
  };
};

/** The finding for a last line the server drops, or null. */
function droppedLastLine(
  document: Document,
  fileKind: "server" | "htaccess",
): Report | null {
  const { text } = document;
  if (text === "" || text.endsWith("\n")) return null;
  // In a template the lengths are not final.
  if (text.includes("{{")) return null;
  const start = lastLineStart(text);
  const line = text.slice(start);
  // With CR LF line endings a joined line is not measured here.
  if (line.includes("\r") || text.startsWith("\\\r\n", start - 3)) {
    return null;
  }
  const length = utf8Length(line.replaceAll("\\\n", ""));
  if (!BUFFER_SIZES.includes(length)) return null;
  const at = lastStatement(document, start);
  if (!at) return null;
  // An earlier line of that length or more has grown the buffer already.
  if (longestLineBefore(text, start) >= length) return null;
  return {
    at,
    // What a .htaccess file does here is read from the source, not tried.
    severity: fileKind === "htaccess" ? "warning" : "error",
    message: `The last line is exactly ${length} bytes long and the file does not end in a line break. The server drops a line like that without a message. End the file with a line break.`,
    fixes: text.endsWith("\\")
      ? []
      : [
          {
            title: "End the file with a line break",
            applicability: "safe",
            edits: [
              {
                range: emptyRangeAt(endOfText(document, at.end)),
                newText: lineEnding(document),
              },
            ],
          },
        ],
  };
}

// ignored-line

const ignoredLine: Rule = {
  meta: {
    id: "ignored-line",
    severity: "warning",
    description: "A line that the server drops without a message.",
    url: SYNTAX_URL,
  },
  check({ document, model, report }) {
    for (const range of document.ignoredLines ?? []) {
      report({
        at: range,
        message:
          "The first word of this line is an empty quoted string. The server drops the whole line without a message. Remove the quotes, or the line.",
      });
    }
    const last = droppedLastLine(document, model.fileKind);
    if (last) report(last);
  },
};

// comment-continuation

/** The line that starts after the first line break at or after `from`, without the spaces around it. */
function lineAfter(document: Document, from: number): string {
  const { text } = document;
  const end = text.indexOf("\n", from);
  if (end === -1) return "";
  const to = text.indexOf("\n", end + 1);
  return text.slice(end + 1, to === -1 ? text.length : to).trim();
}

/** True for a line that would be a directive or a section tag if the server read it. */
function looksLikeStatement(context: RuleContext, line: string): string | null {
  const word = /^<\/?[A-Za-z][\w:]*|^[A-Za-z][\w:]*/.exec(line)?.[0];
  if (!word) return null;
  const name = word.replace(/^<\/?/, "");
  const known = context.catalog
    .definitions(name)
    .some((entry) => entry.section === word.startsWith("<"));
  return known ? word : null;
}

const commentContinuation: Rule = {
  meta: {
    id: "comment-continuation",
    severity: "warning",
    description:
      "A comment ends in a backslash and takes the next line, a directive, with it.",
    url: SYNTAX_URL,
  },
  check(context) {
    const { document, report } = context;
    for (const node of walk(document.nodes)) {
      if (node.type !== "comment" || !node.continuations) continue;
      // Each backslash joins one more line, in the order of the lines. That
      // is not always the line right below the backslash: after an empty
      // line the server uses the backslash before it once more.
      let lineEnd = node.range.start.offset;
      for (const backslash of node.continuations) {
        const joined = lineAfter(document, lineEnd);
        lineEnd = document.text.indexOf("\n", lineEnd) + 1;
        const word = looksLikeStatement(context, joined);
        if (!word) continue;
        report({
          at: backslash,
          message: `This comment ends in a backslash, which joins the next line to it. The server never reads the ${word} line below. Remove the backslash, or comment that line out as well.`,
        });
      }
    }
  },
};

// backslash-before-whitespace

/** The whitespace between a position and the end of its line. */
function restOfLine(document: Document, from: Position): Range | null {
  const { text } = document;
  let end = from.offset;
  while (end < text.length && (text[end] === " " || text[end] === "\t")) end++;
  const atLineEnd =
    end === text.length || text[end] === "\n" || text[end] === "\r";
  if (!atLineEnd || end === from.offset) return null;
  const length = end - from.offset;
  return {
    start: from,
    end: {
      line: from.line,
      character: from.character + length,
      offset: end,
    },
  };
}

const backslashBeforeWhitespace: Rule = {
  meta: {
    id: "backslash-before-whitespace",
    severity: "warning",
    description:
      "A line ends in a backslash followed by spaces, so the next line is not joined to it.",
    url: SYNTAX_URL,
  },
  check(context) {
    const { document, model, report } = context;
    for (const node of walk(document.nodes)) {
      if (node.type !== "directive" && node.type !== "section") continue;
      const backslash = node.brokenContinuation;
      if (!backslash) continue;
      const where = model.context(node);
      if (where.inMacro || where.inRawBody) continue;
      const spaces = restOfLine(document, backslash.end);
      const next = lineAfter(document, backslash.end.offset);
      // A next line that is a statement of its own, as after a Windows path
      // that ends in a backslash, must not be joined on.
      const continues =
        next !== "" &&
        !next.startsWith("#") &&
        looksLikeStatement(context, next) === null;
      report({
        at: backslash,
        message: `Spaces follow this backslash, so it does not join the next line to ${shown(node)}. The server reads the backslash as text and the next line as a statement of its own. Remove the spaces after the backslash.`,
        ...(spaces && continues
          ? {
              fixes: [
                {
                  title: "Remove the spaces after the backslash",
                  // It joins the next line on, which only a guess says is meant.
                  applicability: "manual",
                  edits: [{ range: spaces, newText: "" }],
                },
              ],
            }
          : {}),
      });
    }
  },
};

// name-trailing-bracket

/** True when conditional-section-end reports the ">" of the name: the server would expect </Name>> at the end. */
const breaksWhenSkipped = (section: Section, read: Tri): boolean =>
  section.closeAcceptedWhen === "kept" &&
  read !== "yes" &&
  section.closeRange !== null &&
  section.closingBracket !== undefined;

const nameTrailingBracket: Rule = {
  meta: {
    id: "name-trailing-bracket",
    severity: "warning",
    description:
      'A directive or section name ends in a ">" that the server removes.',
    url: SYNTAX_URL,
  },
  check({ document, model, report }) {
    for (const node of walk(document.nodes)) {
      if (node.type !== "directive" && node.type !== "section") continue;
      if (!node.nameBracket || !nameIsFixed(node)) continue;
      // A tag that does not end in ">" is reported as that; without this
      // ">" it would still be wrong.
      if (node.type === "section" && !node.closingBracket) continue;
      // no-break-space reports a line that starts with a no-break space.
      if (startsWithOddSpace(node.name)) continue;
      // unknown-directive reports a line that starts with ">", and a merge
      // conflict marker.
      const more = />*$/.exec(node.name)![0].length;
      if (more === node.name.length) continue;
      const where = model.context(node);
      // The server does not even look at the name on a line it skips.
      if (!where.checked) continue;
      if (
        node.type === "section" &&
        breaksWhenSkipped(node, readOf(model, node))
      ) {
        continue;
      }
      const open = node.type === "section" ? "<" : "";
      if (more > 0) {
        // The server removes one ">", so the name keeps the others.
        const end = node.nameBracket.end;
        const all = { start: along(end, -1 - more), end };
        report({
          at: all,
          severity: unlessSkipped("error", where.live),
          message: `The server removes one ">" only, reads the name as ${open}${node.name}, does not know it and ${andRefuses(where.fileKind, where.live)}. Remove every ">" after the name.`,
          fixes: [
            {
              title: 'Remove every ">" after the name',
              applicability: "safe",
              edits: [{ range: all, newText: "" }],
            },
          ],
        });
        continue;
      }
      report({
        at: node.nameBracket,
        message: `The server removes this ">" and reads the line as if it started with ${open}${node.name} and a space. Remove the ">".`,
        fixes: [
          {
            title: 'Remove the ">"',
            applicability: "safe",
            edits: [{ range: node.nameBracket, newText: "" }],
          },
        ],
      });
    }
  },
};

// text-after-tag

const wordCount = (text: string): number =>
  text.split(/\s+/).filter(Boolean).length;

/** True when nothing is left of the text once its template tags are taken out. */
const onlyTemplateTags = (text: string): boolean =>
  text.includes("{{") && text.replace(TEMPLATE_TAGS, "").trim() === "";

/** True when the words after the tag make `<IfVersion>` fail; another rule reports that. */
const breaksIfVersion = (section: Section): boolean =>
  section.name.toLowerCase() === "ifversion" &&
  section.openTrailing !== undefined &&
  section.args.length + wordCount(section.openTrailing.text) > 3;

const textAfterTag: Rule = {
  meta: {
    id: "text-after-tag",
    severity: "warning",
    description:
      "Text follows a section tag on the same line, where the server ignores it or refuses to start because of it.",
    url: SECTIONS_URL,
  },
  check(context) {
    const { document, model, options, report } = context;
    // In a template, tags after a section tag leave no text behind.
    const leavesNothing = (text: string): boolean =>
      options.templates !== false && onlyTemplateTags(text);
    const brokenTags = new Set(
      document.problems
        .filter((problem) => problem.code === "missing-closing-bracket")
        .map((problem) => problem.range.start.offset),
    );
    for (const section of walk(document.nodes)) {
      if (section.type !== "section") continue;
      const where = model.context(section);
      if (!where.checked) continue;
      const info = model.section(section);
      const opening = section.openTrailing;
      if (
        opening &&
        section.closingBracket &&
        !breaksIfVersion(section) &&
        !leavesNothing(opening.text)
      ) {
        const comment = opening.text.startsWith("#");
        const fix = comment
          ? moveToOwnLine(
              document,
              section.openRange.start,
              section.closingBracket.end,
              opening,
              "safe",
            )
          : null;
        if (info.kind === "macro") {
          report({
            at: opening.range,
            message: `The server ignores the text after the ">" of <${section.name}> and logs a warning about it at every start. Put it on a line of its own.`,
            ...(fix ? { fixes: [fix] } : {}),
          });
        } else if (comment) {
          report({
            at: opening.range,
            severity: "information",
            message: `Apache has no comments at the end of a line. This one is harmless only because the server ignores everything after the ">" of <${section.name}>. Put it on a line of its own.`,
            ...(fix ? { fixes: [fix] } : {}),
          });
        } else {
          report({
            at: opening.range,
            message: `The server ignores everything after the ">" of <${section.name}>, without a message. Put this text on a line of its own.`,
          });
        }
      }
      const closing = section.closeTrailing;
      if (!closing || !section.closeRange) continue;
      if (leavesNothing(closing.text)) continue;
      // A closing tag without its ">" is no tag to the server, so nothing
      // is ignored after it; missing-closing-bracket reports the line.
      if (brokenTags.has(section.closeRange.start.offset)) continue;
      const comment = closing.text.startsWith("#");
      const fix = comment
        ? moveToOwnLine(
            document,
            section.closeRange.start,
            section.closeRange.end,
            closing,
            // Where the server refuses the line, the move is the repair;
            // elsewhere it ignores the text, so nothing changes.
            "safe",
          )
        : null;
      const fixes = fix ? { fixes: [fix] } : {};
      if (info.kind === "conditional") {
        if (section.closeAcceptedWhen !== "skipped") continue;
        const live = model.inside(section).live;
        const tag = `</${section.name}>`;
        if (live === "no") {
          report({
            at: closing.range,
            severity: "information",
            message: `Text after ${tag} is accepted only while the server skips this section, as it does here. Once the condition holds, the server ${andRefuses(model.fileKind)}. Put the text on a line of its own.`,
            ...fixes,
          });
        } else {
          report({
            at: closing.range,
            severity: live === "yes" ? "error" : "warning",
            message: `When the server reads the body of <${section.name}>, the closing tag must be alone on its line. With text after it the server does not see ${tag} as the end and ${andRefuses(model.fileKind)}. Put the text on a line of its own.`,
            ...fixes,
          });
        }
      } else if (info.kind === "macro") {
        report({
          at: closing.range,
          message: `The server ignores the text after </${section.name}> and logs a warning about it at every start. Put it on a line of its own.`,
          ...fixes,
        });
      } else if (comment) {
        report({
          at: closing.range,
          severity: "information",
          message: `Apache has no comments at the end of a line. This one is harmless only because the server ignores everything after </${section.name}>. Put it on a line of its own.`,
          ...fixes,
        });
      } else {
        report({
          at: closing.range,
          message: `The server ignores everything after </${section.name}>, without a message. Put this text on a line of its own.`,
        });
      }
    }
  },
};

// conditional-section-end

/**
 * Whether the server reads a section's own lines: it does when every
 * condition around them holds, and for a conditional section that includes
 * its own.
 */
const readOf = (model: ConfigModel, section: Section): Tri =>
  model.section(section).kind === "conditional"
    ? model.inside(section).live
    : model.context(section).live;

const conditionalSectionEnd: Rule = {
  meta: {
    id: "conditional-section-end",
    severity: "error",
    description:
      "The closing tag of a section is one the server accepts only while the condition around it holds, or only while it does not.",
    url: SECTIONS_URL,
  },
  check(context) {
    const { document, model, report } = context;
    // A <Macro> that is never closed takes the closing tags of the sections
    // around it with it: unclosed-section reports the one mistake.
    const openWithMacro = new Set<Section>();
    for (const macro of openMacros(context)) {
      for (let at: Section | null = macro; at; at = at.parent) {
        openWithMacro.add(at);
      }
    }
    for (const section of walk(document.nodes)) {
      if (section.type !== "section" || !section.closeAcceptedWhen) continue;
      if (!section.closeRange && openWithMacro.has(section)) continue;
      const where = model.context(section);
      if (where.inMacro || where.inRawBody) continue;
      const read = readOf(model, section);
      if (section.closeAcceptedWhen === "kept") {
        if (read === "yes") continue;
        const severity: Severity = read === "no" ? "error" : "warning";
        if (!section.closeRange) {
          report({
            at: section,
            severity,
            message: `<${section.name}> is never closed. The server lets that pass only while it reads the section; when the condition is false it ${andRefuses(model.fileKind)}. Add </${section.name}>.`,
          });
        } else if (section.nameBracket && section.closingBracket) {
          // Without the ">" at its end the tag fails either way, and
          // missing-closing-bracket says so.
          report({
            at: section.nameBracket,
            severity,
            message: `With this ">" the server expects </${section.name}>> as the closing tag while it skips the conditional section around it, and ${andRefuses(model.fileKind)}. Remove the ">".`,
            fixes: [
              {
                title: 'Remove the ">"',
                applicability: "safe",
                edits: [{ range: section.nameBracket, newText: "" }],
              },
            ],
          });
        }
        continue;
      }
      // Text after the closing tag is reported by text-after-tag.
      if (section.closeTrailing || !section.closeRange) continue;
      if (read === "no") continue;
      report({
        at: section.closeRange,
        severity: read === "yes" ? "error" : "warning",
        message: `When the server reads the body of <${section.name}>, it takes only a line that is exactly </${section.name}> as the end. It does not see this one as the closing tag and ${andRefuses(model.fileKind)}. Write </${section.name}> and nothing else on the line.`,
      });
    }
  },
};

export const syntaxRules: Rule[] = [
  unclosedSection,
  strayClosingTag,
  mismatchedClosingTag,
  missingClosingBracket,
  emptySectionName,
  unclosedQuote,
  byteOrderMark,
  ignoredLine,
  commentContinuation,
  backslashBeforeWhitespace,
  nameTrailingBracket,
  textAfterTag,
  conditionalSectionEnd,
];
