/**
 * What the conformance cases in `parser-cases.json` hold, and how a parsed
 * document is compared with them.
 *
 * Each case is an input that was given to a real httpd 2.4 with
 * `httpd -t -D DUMP_CONFIG -D DUMP_RUN_CFG`, next to what the server said.
 * A case is checked twice: against `expect`, which pins the whole result of
 * `parse()`, and against `httpd`, the record of the server's own answer.
 */
import type { Directive, Document, Node, Section } from "../ast.ts";
import { isConditional } from "../ast.ts";

/** What the server answered for one input. */
export interface HttpdRecord {
  /** "ok" when httpd said `Syntax OK`. */
  status: "ok" | "error";
  /**
   * "A" for an error httpd finds while it reads the file: how sections nest,
   * and directives that run at once, such as `Define`. "B" for an error it
   * finds afterwards, when it runs the directives of the tree it built. The
   * first class A error hides every class B error.
   */
  class?: "A" | "B";
  /** The line httpd named, counted from 1. Left out when it named another file. */
  line?: number;
  /** The error text, with the name of the file written as `<file>`. */
  message?: string;
  /** What a macro that prints its arguments printed for the last `Use` line. */
  macroEcho?: string;
  /** Names and values after the run. Null is a name without a value. */
  defines?: Record<string, string | null>;
  /** The tree httpd built: depth, line and text of each node, in order. */
  tree?: [depth: number, line: number, text: string][];
  /**
   * For each conditional section of the input, in the order they open,
   * whether httpd kept its body. Needed to read `tree` and `defines`.
   */
  kept?: boolean[];
}

/** How the server was run, when it was not with the input alone. */
export interface RunSetup {
  /** Arguments on the command line of httpd. */
  args?: string[];
  /** Variables in the environment of httpd. */
  env?: Record<string, string>;
  /** Text that stood in the file before the input. */
  prelude?: string;
  /** Files the input includes: the name used in the input, and the content. */
  files?: Record<string, string>;
  /** True when the input was the very start of the server's configuration. */
  standalone?: true;
}

/** One node of a parsed document, cut down to what the cases compare. */
export type OutlineNode =
  | { comment: string; line: number; continued?: number }
  | { code: string; line: number }
  | OutlineDirective
  | OutlineSection;

interface OutlineStatement {
  args: string[];
  /** The arguments as written. */
  raw: string;
  /** The line httpd gives the statement: its last one, counted from 1. */
  line: number;
  /** Names of the `${...}` references in the name and the arguments. */
  variables?: string[];
  /** How many lines were joined to the first one with a backslash. */
  continued?: number;
  brokenContinuation?: true;
  /** Index of the first argument that starts with `#`. */
  hashArg?: number;
  /** True when the first word lost a `>` at its end. */
  nameBracket?: true;
}

export interface OutlineDirective extends OutlineStatement {
  directive: string;
}

export interface OutlineSection extends OutlineStatement {
  section: string;
  children: OutlineNode[];
  /** False when the section has no closing tag. */
  closed: boolean;
  openTrailing?: string;
  closeTrailing?: string;
  closeAcceptedWhen?: "kept" | "skipped";
}

/** The whole result of `parse()` for one case. */
export interface Outline {
  tree: OutlineNode[];
  problems: { code: string; line: number }[];
  /** Lines httpd ignores because their first word is empty, counted from 1. */
  ignoredLines?: number[];
  bom?: true;
}

export interface ConformanceCase {
  id: string;
  /** The rule of the language the case is about, when it has a number. */
  rule?: string;
  /** What the case shows, in words. */
  title: string;
  /** Null for an input that is too large to keep in the repository. */
  input: string | null;
  run?: RunSetup;
  httpd: HttpdRecord;
  /**
   * Why the server's answer is not compared: it rests on something one file
   * does not show, such as an included file, the environment, the value of a
   * variable or whether a condition holds. `expect` is still checked.
   */
  skip?: string;
  /**
   * Why the parser gives another result than the server on purpose.
   * `expect` is still checked.
   */
  differs?: string;
  expect?: Outline;
}

export interface ConformanceFile {
  about: string;
  httpd: string;
  cases: ConformanceCase[];
}

/** The line httpd gives a node: the last line it was read from, counted from 1. */
export function httpdLine(document: Document, node: Node): number {
  let line = node.range.start.line;
  while (document.lines[line + 1]?.kind === "continuation") line++;
  return line + 1;
}

function statement(
  document: Document,
  node: Directive | Section,
): OutlineStatement {
  const result: OutlineStatement = {
    args: node.args.map((arg) => arg.value),
    raw: node.rawArgs,
    line: httpdLine(document, node),
  };
  const variables = [
    ...(node.nameVariables ?? []),
    ...node.args.flatMap((arg) => arg.variables ?? []),
  ];
  if (variables.length > 0) result.variables = variables;
  if (node.continuations) result.continued = node.continuations.length;
  if (node.brokenContinuation) result.brokenContinuation = true;
  if (node.hashArgIndex !== undefined) result.hashArg = node.hashArgIndex;
  if (node.nameBracket) result.nameBracket = true;
  return result;
}

function outlineSection(document: Document, node: Section): OutlineSection {
  const result: OutlineSection = {
    section: node.name,
    ...statement(document, node),
    children: outlineNodes(document, node.children),
    closed: node.closeRange !== null,
  };
  if (node.openTrailing) result.openTrailing = node.openTrailing.text;
  if (node.closeTrailing) result.closeTrailing = node.closeTrailing.text;
  if (node.closeAcceptedWhen) {
    result.closeAcceptedWhen = node.closeAcceptedWhen;
  }
  return result;
}

function outlineNode(document: Document, node: Node): OutlineNode {
  const line = httpdLine(document, node);
  if (node.type === "comment") {
    return node.continuations
      ? { comment: node.text, line, continued: node.continuations.length }
      : { comment: node.text, line };
  }
  if (node.type === "template") return { code: node.text, line };
  if (node.type === "section") return outlineSection(document, node);
  return { directive: node.name, ...statement(document, node) };
}

function outlineNodes(document: Document, nodes: readonly Node[]) {
  return nodes.map((node) => outlineNode(document, node));
}

/** Cuts a parsed document down to what a case's `expect` holds. */
export function outline(document: Document): Outline {
  const result: Outline = {
    tree: outlineNodes(document, document.nodes),
    problems: document.problems.map((problem) => ({
      code: problem.code,
      line: problem.range.start.line + 1,
    })),
  };
  if (document.ignoredLines) {
    result.ignoredLines = document.ignoredLines.map(
      (range) => range.start.line + 1,
    );
  }
  if (document.bom) result.bom = true;
  return result;
}

/** The problems that say httpd would refuse the file. */
const STRUCTURE = new Set([
  "unclosed-section",
  "stray-closing-tag",
  "mismatched-closing-tag",
  "missing-closing-bracket",
  "empty-section-name",
]);

/** True when an error text of httpd is about a tag or about how sections nest. */
export function isStructureError(message: string): boolean {
  return (
    / without matching <.* section$/.test(message) ||
    message.endsWith(" directive missing closing '>'") ||
    /^Expected <\/.*> but saw <\//.test(message) ||
    message.endsWith(" was not closed.") ||
    /^Expected <\/.*> before end of configuration$/.test(message) ||
    message.startsWith("Invalid command '<',")
  );
}

/**
 * Directives httpd runs while it reads the file and leaves out of the tree
 * that `-D DUMP_CONFIG` prints. The last four are mod_perl's.
 */
const READ_TIME = new Set([
  "define",
  "undefine",
  "include",
  "includeoptional",
  "loadmodule",
  "loadfile",
  "use",
  "undefmacro",
  "=pod",
  "=back",
  "=cut",
  "__end__",
]);

interface Projected {
  depth: number;
  node: Directive | Section;
}

/**
 * The nodes httpd keeps in its tree, in order: no comments, no read-time
 * directives, the body of a kept conditional section in place of the section,
 * and nothing for a skipped one. `kept` says which is which.
 */
export function project(document: Document, kept: readonly boolean[]) {
  const result: Projected[] = [];
  const readTime: Directive[] = [];
  let conditional = 0;
  const visit = (nodes: readonly Node[], depth: number, live: boolean) => {
    for (const node of nodes) {
      if (node.type === "directive") {
        if (!live) continue;
        if (READ_TIME.has(node.name.toLowerCase())) readTime.push(node);
        else result.push({ depth, node });
      } else if (node.type === "section") {
        if (isConditional(node)) {
          const holds = kept[conditional++] === true;
          visit(node.children, depth, live && holds);
        } else {
          if (live) result.push({ depth, node });
          visit(node.children, depth + 1, live);
        }
      }
    }
  };
  visit(document.nodes, 0, true);
  return { tree: result, readTime };
}

/** Null when a line of httpd's tree dump is this node, else what differs. */
function compareDumpLine(
  document: Document,
  dump: readonly [number, number, string],
  ours: Projected,
): string | null {
  const [depth, line, text] = dump;
  const { node } = ours;
  const name = node.type === "section" ? `<${node.name}` : node.name;
  if (depth !== ours.depth) return `depth ${ours.depth}, httpd ${depth}`;
  const ourLine = httpdLine(document, node);
  if (line !== ourLine) return `line ${ourLine}, httpd ${line}`;
  // httpd prints the name as the module spells it, then one space.
  if (text.slice(0, name.length).toLowerCase() !== name.toLowerCase()) {
    return `name ${name}, httpd prints ${text}`;
  }
  const rest = text.slice(name.length + 1);
  if (node.type === "directive") {
    return rest === node.rawArgs
      ? null
      : `arguments ${node.rawArgs}, httpd ${rest}`;
  }
  // A section is printed with its ">" and with what follows it.
  const tail = rest.slice(node.rawArgs.length).trimStart();
  const trailing = node.openTrailing?.text ?? "";
  return rest.startsWith(node.rawArgs) && tail.slice(1).trimStart() === trailing
    ? null
    : `section arguments ${node.rawArgs}, httpd ${rest}`;
}

function compareTree(
  document: Document,
  dump: NonNullable<HttpdRecord["tree"]>,
  ours: readonly Projected[],
): string[] {
  if (dump.length !== ours.length) {
    return [`tree has ${ours.length} nodes, httpd's has ${dump.length}`];
  }
  const found: string[] = [];
  dump.forEach((line, index) => {
    const difference = compareDumpLine(document, line, ours[index]!);
    if (difference) found.push(`tree node ${index}: ${difference}`);
  });
  return found;
}

/** The names `Define` lines set, read the way httpd reads them. */
function definesOf(readTime: readonly Directive[]) {
  const defines: Record<string, string | null> = {};
  for (const node of readTime) {
    const name = node.args[0]?.value;
    if (node.name.toLowerCase() !== "define" || name === undefined) continue;
    // An empty second word is the same as none.
    const value = node.args[1]?.value;
    if (value !== undefined && value !== "") defines[name] = value;
    else if (!(name in defines)) defines[name] = null;
  }
  return defines;
}

function compareDefines(
  expected: Record<string, string | null>,
  actual: Record<string, string | null>,
): string[] {
  const names = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  const found: string[] = [];
  for (const name of names) {
    const ours = name in actual ? JSON.stringify(actual[name]) : "nothing";
    const theirs =
      name in expected ? JSON.stringify(expected[name]) : "nothing";
    if (ours !== theirs) found.push(`Define ${name}: ${ours}, httpd ${theirs}`);
  }
  return found;
}

/** Every directive and section of a document, in order. */
function statements(nodes: readonly Node[]): (Directive | Section)[] {
  return nodes.flatMap((node) =>
    node.type === "directive"
      ? [node]
      : node.type === "section"
        ? [node, ...statements(node.children)]
        : [],
  );
}

/**
 * The `Error` directive prints its argument text, without the first and the
 * last character when both are the same quote.
 */
function errorText(raw: string): string {
  const first = raw[0];
  const quoted =
    raw.length >= 2 && (first === '"' || first === "'") && raw.endsWith(first);
  return quoted ? raw.slice(1, -1) : raw;
}

/** How many words a directive may have, for the errors that say so. */
const WORD_COUNTS: [pattern: RegExp, least: number, most: number][] = [
  [/^Define takes 1-2 arguments/, 1, 2],
  [/^\w+ takes one argument/, 1, 1],
];

/** Checks an error that httpd pinned to one line against the node on it. */
function compareErrorLine(
  document: Document,
  message: string,
  line: number,
): string[] {
  const at = statements(document.nodes).filter(
    (node) => httpdLine(document, node) === line,
  );
  const unknown = /^Invalid command '(.*)', perhaps misspelled/.exec(message);
  if (unknown) {
    const names = at.map((node) =>
      node.type === "section" ? `<${node.name}` : node.name,
    );
    return names.includes(unknown[1]!)
      ? []
      : [`httpd read the name ${unknown[1]} on line ${line}, parser ${names}`];
  }
  const node = at.find((candidate) => candidate.type === "directive");
  if (!node) return [];
  if (node.name.toLowerCase() === "error") {
    const text = errorText(node.rawArgs);
    return text === message
      ? []
      : [`Error text on line ${line}: ${text}, httpd ${message}`];
  }
  // An empty word counts as a missing one.
  const empty = node.args.findIndex((arg) => arg.value === "");
  const count = node.args.length;
  const present = empty === -1 ? count : empty;
  for (const [pattern, least, most] of WORD_COUNTS) {
    if (pattern.test(message) && present >= least && count <= most) {
      return [`httpd refuses the word count on line ${line}, parser ${count}`];
    }
  }
  return [];
}

function compareMacroEcho(document: Document, echo: string): string[] {
  const use = statements(document.nodes).findLast(
    (node) => node.name.toLowerCase() === "use",
  );
  const ours = use
    ? use.args
        .slice(1)
        .map((arg) => `<${arg.value}>`)
        .join("")
    : "no Use line";
  return ours === echo ? [] : [`macro arguments ${ours}, httpd ${echo}`];
}

/**
 * Where a parsed document does not fit what httpd said about the same input.
 * An empty list means the two agree as far as the record goes.
 */
export function disagreements(
  record: HttpdRecord,
  document: Document,
): string[] {
  const found: string[] = [];
  const structure = document.problems.filter((problem) =>
    STRUCTURE.has(problem.code),
  );
  const message = record.message ?? "";
  if (record.status === "ok" && structure.length > 0) {
    found.push(`httpd accepts the input, parser: ${structure[0]!.code}`);
  }
  if (
    record.status === "error" &&
    isStructureError(message) &&
    structure.length === 0
  ) {
    found.push(`httpd: ${message}, parser reports no problem`);
  }
  if (record.status === "error" && record.line !== undefined) {
    found.push(...compareErrorLine(document, message, record.line));
  }
  if (record.macroEcho !== undefined) {
    found.push(...compareMacroEcho(document, record.macroEcho));
  }
  if (record.tree || record.defines) {
    const { tree, readTime } = project(document, record.kept ?? []);
    if (record.tree) found.push(...compareTree(document, record.tree, tree));
    if (record.defines) {
      found.push(...compareDefines(record.defines, definesOf(readTime)));
    }
  }
  return found;
}
