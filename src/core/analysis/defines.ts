/**
 * `${NAME}` references and the `Define` lines that give them a value.
 *
 * The server replaces `${NAME}` while it reads each line, from the `Define`
 * lines above that line and then from its own start-up environment. A name
 * that neither has is left in the text as it is.
 */
import type { Argument, Directive, Range, Section } from "../ast.ts";
import { rangeWithin } from "./ranges.ts";
import type { Tri } from "./tri.ts";

export interface ConfigVariableReference {
  /** The text between `${` and the first `}`. It may be empty or hold spaces. */
  name: string;
  /** Where `${...}` starts and ends in the text. */
  start: number;
  end: number;
  /** True when the name has a `:`. The server prints no warning for those when they are undefined. */
  hasColon: boolean;
}

/**
 * The `${...}` references of a piece of text. A reference runs from `${` to
 * the first `}`; there is no nesting and no escape.
 *
 *     findConfigVariables("${ROOT}/logs/${NAME}.log")
 *     // names "ROOT" and "NAME"
 *     findConfigVariables("${${A}}")
 *     // one reference, named "${A"
 */
export function findConfigVariables(text: string): ConfigVariableReference[] {
  const found: ConfigVariableReference[] = [];
  let i = 0;
  for (;;) {
    const start = text.indexOf("${", i);
    if (start === -1) break;
    const close = text.indexOf("}", start + 2);
    if (close === -1) break;
    const name = text.slice(start + 2, close);
    found.push({ name, start, end: close + 1, hasColon: name.includes(":") });
    i = close + 1;
  }
  return found;
}

export interface DefineLine {
  directive: Directive;
  kind: "define" | "undefine";
  /** The name; null when it holds a template tag. */
  name: string | null;
  /** The value of `Define NAME value`; null for `Define NAME` and for `UnDefine`. */
  value: string | null;
  /** Whether the line runs: "no" inside a section the server skips, "unknown" when that cannot be told. */
  active: Tri;
}

export interface DefineState {
  /**
   * Whether `${NAME}` has a value at that point. "unknown" when a `Define`
   * sits in a section that may or may not be read, when the name is one the
   * server's start-up environment usually has (`APACHE_LOG_DIR`, `HOME` ...),
   * or after a `Define` whose name is a template tag.
   */
  state: Tri;
  /** The value, when the state is "yes" and the value does not come from outside the file. */
  value: string | null;
  /** The `Define` line that gives the value. */
  line: DefineLine | null;
}

export interface ResolvedReference extends ConfigVariableReference {
  argument: Argument;
  /** The place of `${...}` in the file. */
  range: Range;
  state: Tri;
  value: string | null;
}

export interface Expansion {
  /** The text with every reference that has a known value replaced. */
  text: string;
  /** The names that could not be replaced. */
  unresolved: string[];
}

/**
 * Names the server's start-up environment usually holds. A `${...}` of one
 * of these is "unknown", not undefined.
 */
export const STARTUP_VARIABLES: readonly string[] = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TZ",
  "USER",
  "HOSTNAME",
  "TMPDIR",
];

/** Debian-style layouts pass `APACHE_LOG_DIR`, `APACHE_RUN_DIR` and others through the environment. */
export const STARTUP_PREFIX = "APACHE_";

/** True for a name the start-up environment usually holds. The environment is case-sensitive. */
export function isStartupVariable(name: string): boolean {
  return name.startsWith(STARTUP_PREFIX) || STARTUP_VARIABLES.includes(name);
}

export interface DefineModel {
  /** Every `Define` and `UnDefine` line, in the order the server reads them. */
  readonly lines: readonly DefineLine[];
  /**
   * What `${name}` is when the server reads `at`. Only lines above `at`
   * count; a `Define` inside any section is global from its line on.
   *
   *     Define ROOT /srv/www
   *     DocumentRoot ${ROOT}        # valueAt("ROOT", thisLine) is "yes", "/srv/www"
   */
  valueAt(name: string, at: Directive | Section): DefineState;
  /**
   * Whether `<IfDefine name>` holds when the server reads `at`. Unlike
   * `${name}` this compares the name with case, and `Define name` without a
   * value counts. "unknown" when no line in the file settles it, because
   * the name may be given with `-D` on the command line.
   *
   * A name that starts with `!` is "no" when no line defines it. That is
   * the name `<IfDefine "!NAME">` tests: inside quotes the `!` is no
   * "not", and nobody starts a server with such a name.
   */
  isDefinedAt(name: string, at: Directive | Section): Tri;
  /** The `${...}` references in the arguments of a node, each with its state at that node. */
  referencesIn(node: Directive | Section): ResolvedReference[];
  /** Replaces the references in a text as the server would at `at`. */
  expand(text: string, at: Directive | Section): Expansion;
}

/**
 * The value the server ends up with for one argument of `at`. Null when
 * that cannot be known from the text:
 *
 * - the argument holds a template tag, or holds `{{` in a file that was
 *   read with template tags switched off (`templates` false): the text may
 *   still be a template;
 * - its quote is never closed, so the server reads on to the end of the
 *   line;
 * - it holds a `${NAME}` that no `Define` above `at` settles;
 * - a `${NAME}` brings a space or a quote. The server fills the value in
 *   before it splits the line into words, so the word may then split in
 *   two, or the quote may open a string of its own.
 *
 *     Define PORT 8443
 *     Listen ${PORT}        # "8443"
 *     Define NAME "a b"
 *     ServerName ${NAME}    # null
 */
export function finalArgument(
  defines: DefineModel,
  argument: Argument,
  at: Directive | Section,
  templates: boolean,
): string | null {
  if (argument.templated || !argument.closed) return null;
  if (!templates && argument.value.includes("{{")) return null;
  if (!argument.variables) return argument.value;
  let text = "";
  let last = 0;
  for (const reference of findConfigVariables(argument.value)) {
    const { state, value } = defines.valueAt(reference.name, at);
    if (state !== "yes" || value === null) return null;
    if (/["']/.test(value)) return null;
    text += argument.value.slice(last, reference.start) + value;
    last = reference.end;
  }
  text += argument.value.slice(last);
  return /\s/.test(text) ? null : text;
}

/** True when one of the sorted offsets lies after `after` and before `before`. */
function anyBetween(
  sorted: readonly number[],
  after: number,
  before: number,
): boolean {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle]! <= after) low = middle + 1;
    else high = middle;
  }
  return low < sorted.length && sorted[low]! < before;
}

/**
 * Builds the queries over the `Define` lines found while reading the file.
 * `known` are the names the user says are defined outside the file.
 */
export function createDefineModel(
  lines: readonly DefineLine[],
  known: readonly string[],
): DefineModel {
  const knownExact = new Set(known);
  const knownLower = new Set(known.map((name) => name.toLowerCase()));

  // `lines` grows while the file is read, always at its end. These hold
  // the lines read so far by name, so a question about one name does not
  // walk every line of the file.
  const byLower = new Map<string, DefineLine[]>();
  /** The offsets of the lines whose name is not known, and of the `Define` lines among them. */
  const nameless: number[] = [];
  const namelessDefines: number[] = [];
  let indexed = 0;
  const offsetOf = (line: DefineLine): number =>
    line.directive.range.start.offset;
  const sync = (): void => {
    for (; indexed < lines.length; indexed++) {
      const line = lines[indexed]!;
      if (line.active === "no") continue;
      if (line.name === null) {
        nameless.push(offsetOf(line));
        if (line.kind === "define") namelessDefines.push(offsetOf(line));
        continue;
      }
      const lower = line.name.toLowerCase();
      const list = byLower.get(lower);
      if (list) list.push(line);
      else byLower.set(lower, [line]);
    }
  };

  const valueBefore = (name: string, offset: number): DefineState => {
    sync();
    const lower = name.toLowerCase();
    let result: DefineState = { state: "no", value: null, line: null };
    for (const line of byLower.get(lower) ?? []) {
      if (offsetOf(line) >= offset) break;
      if (line.kind === "define") {
        // "Define NAME" without a value gives ${NAME} nothing.
        if (line.value === null) continue;
        result =
          line.active === "yes"
            ? { state: "yes", value: line.value, line }
            : { state: "unknown", value: null, line };
      } else if (line.active === "yes") {
        result = { state: "no", value: null, line: null };
      } else if (result.state === "yes") {
        result = { state: "unknown", value: null, line: result.line };
      }
    }
    if (result.state !== "no") return result;
    if (knownLower.has(lower)) return { state: "yes", value: null, line: null };
    const wild = anyBetween(namelessDefines, -1, offset);
    if (wild || isStartupVariable(name)) {
      return { state: "unknown", value: null, line: null };
    }
    return result;
  };

  const definedBefore = (name: string, offset: number): Tri => {
    sync();
    // The last line for the name decides. The test compares with case.
    let last: DefineLine | undefined;
    for (const line of byLower.get(name.toLowerCase()) ?? []) {
      if (offsetOf(line) >= offset) break;
      if (line.name === name) last = line;
    }
    if (!last) {
      if (knownExact.has(name)) return "yes";
      // A Define whose name is not known may still give this name.
      const settled = name.startsWith("!") && !anyBetween(nameless, -1, offset);
      return settled ? "no" : "unknown";
    }
    if (last.active === "unknown") return "unknown";
    if (last.kind === "define") return "yes";
    // A later Define with a name that is not known may define it again.
    return anyBetween(nameless, offsetOf(last), offset) ? "unknown" : "no";
  };

  const expandAt = (text: string, offset: number): Expansion => {
    const unresolved: string[] = [];
    let out = "";
    let last = 0;
    for (const reference of findConfigVariables(text)) {
      const { state, value } = valueBefore(reference.name, offset);
      if (state === "yes" && value !== null) {
        out += text.slice(last, reference.start) + value;
        last = reference.end;
      } else {
        unresolved.push(reference.name);
      }
    }
    return { text: out + text.slice(last), unresolved };
  };

  return {
    lines,
    valueAt: (name, at) => valueBefore(name, at.range.start.offset),
    isDefinedAt: (name, at) => definedBefore(name, at.range.start.offset),
    referencesIn(node) {
      const offset = node.range.start.offset;
      const found: ResolvedReference[] = [];
      for (const argument of node.args) {
        for (const reference of findConfigVariables(argument.value)) {
          const { state, value } = valueBefore(reference.name, offset);
          found.push({
            ...reference,
            argument,
            range: rangeWithin(argument, reference.start, reference.end),
            state,
            value,
          });
        }
      }
      return found;
    },
    expand: (text, at) => expandAt(text, at.range.start.offset),
  };
}
