/**
 * Works out which placement checks a directive's handler makes on every way
 * through its code. It reads just enough of C for that: statements, blocks,
 * `if` and `else`, and calls that pass the handler's `cmd` on to a helper.
 *
 * What it does not follow: a `return` that leaves the function before a
 * later check. A check written as a plain statement of a function counts as
 * always made, as it did before this file existed.
 */
import { literalEnd, matchingBracket, readCallArguments } from "./c-text.ts";
import { evalFlags, FORBIDDEN_BITS } from "./flags.ts";

/** A function of the source: the text of its parameter list and its body from `{` to `}`. */
export interface FunctionText {
  params: string;
  body: string;
}

export interface FlowContext {
  /** Finds a function by name; undefined when the source does not define it. */
  helper(name: string): FunctionText | undefined;
  /** Preprocessor conditions that hold in every build, as `conditionsByLine` writes them: `defined(HAVE_X)`. */
  alwaysTrue: ReadonlySet<string>;
}

/** How deep calls are followed from a handler into its helpers. */
const MAX_DEPTH = 3;

const CHECK = "ap_check_cmd_context";

/**
 * Takes the preprocessor lines out of a function body. The lines of an
 * `#if` block stay when its condition holds in every build; the lines of
 * every other block go, both branches, because only some builds have them.
 * Line breaks stay, so the text keeps its shape.
 */
export function resolveConditions(
  body: string,
  alwaysTrue: ReadonlySet<string>,
): string {
  /** One entry per open `#if`: whether its current branch is kept, and whether a branch of it has been kept. */
  const stack: { keep: boolean; known: boolean; taken: boolean }[] = [];
  const kept = (): boolean => stack.every((level) => level.keep);
  const out: string[] = [];
  const lines = body.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const match = /^\s*#\s*(if|ifdef|ifndef|elif|else|endif)\b(.*)$/.exec(line);
    if (!match) {
      // Any other preprocessor line (#define, #pragma) is no statement.
      out.push(kept() && !/^\s*#/.test(line) ? line : "");
      continue;
    }
    let rest = match[2] ?? "";
    out.push("");
    while (rest.endsWith("\\") && index + 1 < lines.length) {
      rest = rest.slice(0, -1) + (lines[++index] ?? "");
      out.push("");
    }
    rest = rest.replace(/\s+/g, " ").trim();
    const kind = match[1];
    const top = stack.at(-1);
    if (kind === "ifdef" || kind === "ifndef" || kind === "if") {
      const condition =
        kind === "ifdef"
          ? `defined(${rest})`
          : kind === "ifndef"
            ? `!defined(${rest})`
            : rest;
      const holds = alwaysTrue.has(condition);
      const fails =
        condition.startsWith("!") && alwaysTrue.has(condition.slice(1));
      stack.push({ keep: holds, known: holds || fails, taken: holds });
    } else if (kind === "endif") {
      stack.pop();
    } else if (top) {
      // #else of a condition that never holds is the code every build has.
      top.keep = kind === "else" && top.known && !top.taken;
      if (top.keep) top.taken = true;
    }
  }
  return out.join("\n");
}

type Statement =
  | { kind: "simple"; text: string }
  | { kind: "block"; statements: Statement[] }
  | {
      kind: "if";
      condition: string;
      taken: Statement;
      otherwise: Statement | null;
    }
  /** A loop or a switch: what is inside may never run. */
  | { kind: "other" };

const isSpace = (char: string | undefined): boolean =>
  char !== undefined && /\s/.test(char);

function skipSpace(text: string, index: number): number {
  while (index < text.length && isSpace(text[index])) index++;
  return index;
}

/** The index just after the `;` that ends the plain statement starting at `start`. */
function simpleEnd(text: string, start: number): number {
  let depth = 0;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (char === '"' || char === "'") index = literalEnd(text, index);
    else if (char === "(" || char === "{" || char === "[") depth++;
    else if (char === ")" || char === "}" || char === "]") {
      // A closing bracket that was never opened ends the block around us.
      if (depth === 0) return index;
      depth--;
    } else if (char === ";" && depth === 0) return index + 1;
  }
  return text.length;
}

const keywordAt = (text: string, index: number): string | undefined =>
  /^(?:if|else|for|while|switch|do)\b/.exec(text.slice(index, index + 8))?.[0];

/** Reads one statement. Returns it with the index just after it. */
function readStatement(
  text: string,
  start: number,
): { statement: Statement; end: number } {
  const index = skipSpace(text, start);
  if (text[index] === "{") {
    const close = matchingBracket(text, index);
    const end = close < 0 ? text.length : close;
    return {
      statement: {
        kind: "block",
        statements: readStatements(text.slice(index + 1, end)),
      },
      end: Math.min(end + 1, text.length),
    };
  }
  const keyword = keywordAt(text, index);
  if (keyword === "if" || keyword === "for" || keyword === "while") {
    const open = skipSpace(text, index + keyword.length);
    const close = text[open] === "(" ? matchingBracket(text, open) : -1;
    if (close < 0) return { statement: { kind: "other" }, end: text.length };
    const body = readStatement(text, close + 1);
    if (keyword !== "if")
      return { statement: { kind: "other" }, end: body.end };
    const after = skipSpace(text, body.end);
    let otherwise: Statement | null = null;
    let end = body.end;
    if (keywordAt(text, after) === "else") {
      const branch = readStatement(text, after + 4);
      otherwise = branch.statement;
      end = branch.end;
    }
    return {
      statement: {
        kind: "if",
        condition: text.slice(open + 1, close),
        taken: body.statement,
        otherwise,
      },
      end,
    };
  }
  if (keyword === "switch") {
    const open = skipSpace(text, index + keyword.length);
    const close = text[open] === "(" ? matchingBracket(text, open) : -1;
    if (close < 0) return { statement: { kind: "other" }, end: text.length };
    return {
      statement: { kind: "other" },
      end: readStatement(text, close + 1).end,
    };
  }
  if (keyword === "do") {
    const body = readStatement(text, index + 2);
    return { statement: { kind: "other" }, end: simpleEnd(text, body.end) };
  }
  const end = simpleEnd(text, index);
  return {
    statement: { kind: "simple", text: text.slice(index, end) },
    // A stray closing bracket would stop the reader for good: step over it.
    end: end === index ? index + 1 : end,
  };
}

/** The statements of a block, given the text between its braces. */
function readStatements(text: string): Statement[] {
  const statements: Statement[] = [];
  let index = skipSpace(text, 0);
  while (index < text.length) {
    const { statement, end } = readStatement(text, index);
    statements.push(statement);
    index = skipSpace(text, end);
  }
  return statements;
}

/** True when the result of the call at `at` is kept or returned, not just tested. */
const resultIsKept = (text: string, at: number): boolean =>
  /(?:[^=!<>]=|\breturn)\s*\(*\s*$/.test(text.slice(Math.max(0, at - 40), at));

/** The name of the handler's `cmd_parms` parameter. */
function cmdName(params: string): string | undefined {
  return /\bcmd_parms\s*\*\s*(\w+)/.exec(params)?.[1];
}

/**
 * The `NOT_IN_*` bits of the placement checks that the function makes on
 * every way through it, its own and those of the helpers it hands `cmd` to.
 */
export function checksOnEveryPath(
  fn: FunctionText,
  context: FlowContext,
  seen: ReadonlySet<string> = new Set(),
): number {
  const cmd = cmdName(fn.params);
  const body = resolveConditions(fn.body, context.alwaysTrue);
  const open = body.indexOf("{");
  const close = open < 0 ? -1 : matchingBracket(body, open);
  // Braces that do not pair up mean an #if block split a statement in two.
  if (close < 0 || body.slice(close + 1).trim() !== "") return 0;

  const inText = (text: string): number => {
    let mask = 0;
    for (const match of text.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
      const name = match[1] ?? "";
      if (!resultIsKept(text, match.index)) continue;
      const call = readCallArguments(text, match.index + match[0].length);
      if (call.args === null) continue;
      if (name === CHECK) {
        const expression = call.args[1];
        if (call.args.length !== 2 || expression === undefined) continue;
        const value = evalFlags(expression, FORBIDDEN_BITS);
        // A check on a computed value says nothing certain.
        if (value.unknown.length === 0) mask |= value.mask;
        continue;
      }
      if (cmd === undefined || call.args[0] !== cmd) continue;
      if (seen.has(name) || seen.size >= MAX_DEPTH) continue;
      const helper = context.helper(name);
      if (helper === undefined) continue;
      mask |= checksOnEveryPath(helper, context, new Set([...seen, name]));
    }
    return mask;
  };
  const of = (statement: Statement): number => {
    switch (statement.kind) {
      case "simple":
        return inText(statement.text);
      case "block":
        return statement.statements.reduce(
          (mask, inner) => mask | of(inner),
          0,
        );
      case "if": {
        // Both branches must make a check for it to be made every time.
        const branches =
          statement.otherwise === null
            ? 0
            : of(statement.taken) & of(statement.otherwise);
        return inText(statement.condition) | branches;
      }
      default:
        return 0;
    }
  };
  return readStatements(body.slice(open + 1, close)).reduce(
    (mask, statement) => mask | of(statement),
    0,
  );
}

/** What a handler asks of the place's path: see `pathCheckOf`. */
export type PathCheck = "required" | "refused";

/** True when the statement leaves the function with an error message. */
function returnsError(statement: Statement): boolean {
  if (statement.kind === "block") {
    const first = statement.statements[0];
    return first !== undefined && returnsError(first);
  }
  if (statement.kind !== "simple") return false;
  const value = /^return\b\s*([\s\S]*?);?$/.exec(statement.text.trim())?.[1];
  return (
    value !== undefined && value !== "" && !/^\(?\s*NULL\s*\)?$/.test(value)
  );
}

/**
 * The test a handler makes of `cmd->path`, the path of the section or
 * `.htaccess` file the directive stands in, when it is a plain statement of
 * the function that ends with an error:
 *
 * - "required": `if (cmd->path == NULL) return "...";`, so the directive
 *   only works where there is a path
 * - "refused": `if (cmd->path) return "...";`, so it only works where
 *   there is none
 *
 * A test that depends on the arguments as well is left out.
 */
export function pathCheckOf(
  fn: FunctionText,
  alwaysTrue: ReadonlySet<string>,
): PathCheck | null {
  const cmd = cmdName(fn.params);
  if (cmd === undefined) return null;
  const body = resolveConditions(fn.body, alwaysTrue);
  const open = body.indexOf("{");
  const close = open < 0 ? -1 : matchingBracket(body, open);
  if (close < 0) return null;
  const path = `${cmd}->path`;
  for (const statement of readStatements(body.slice(open + 1, close))) {
    if (statement.kind !== "if" || !returnsError(statement.taken)) continue;
    const condition = statement.condition.replace(/\s+/g, "");
    // With "or", the error comes whenever the path is missing.
    const missing = condition
      .split("||")
      .some((part) => part === `${path}==NULL` || part === `!${path}`);
    if (missing) return "required";
    if (condition === path || condition === `${path}!=NULL`) return "refused";
  }
  return null;
}
