/**
 * Reads the command tables of the httpd source: every `AP_INIT_*` entry,
 * the module that owns it, and the placement checks its handler makes.
 */
import type { ArgsKind } from "../../src/core/catalog.ts";
import {
  checksOnEveryPath,
  pathCheckOf,
  type FunctionText,
  type PathCheck,
} from "./c-flow.ts";
import {
  conditionsByLine,
  evalStringExpression,
  expandMacro,
  lineCounter,
  literalEnd,
  matchingBracket,
  readCallArguments,
  readDefines,
  stripComments,
  type MacroFunction,
} from "./c-text.ts";
import { evalFlags, forbiddenNames, OVERRIDE_BITS } from "./flags.ts";
import type { Problem } from "./problems.ts";

const ARGS_KINDS: ReadonlySet<string> = new Set<ArgsKind>([
  "RAW_ARGS",
  "TAKE1",
  "TAKE2",
  "TAKE12",
  "TAKE3",
  "TAKE23",
  "TAKE123",
  "TAKE13",
  "ITERATE",
  "ITERATE2",
  "FLAG",
  "NO_ARGS",
  "TAKE_ARGV",
]);

const isArgsKind = (word: string): word is ArgsKind => ARGS_KINDS.has(word);

/** A module declaration: `AP_DECLARE_MODULE(x) = { ... }` or `module x_module = { ... }`. */
export interface CModule {
  /** The name `LoadModule` takes, such as `headers_module`. */
  identifier: string;
  /** The file that declares it, relative to the checkout, with forward slashes. */
  file: string;
}

/** One command table entry. */
export interface CEntry {
  /** The table's spelling, without the `<` of a section. */
  name: string;
  section: boolean;
  kind: ArgsKind;
  /** The `req_override` bits. */
  mask: number;
  handler: string;
  /** Null when the help text is built from macros the scan cannot read. */
  help: string | null;
  file: string;
  line: number;
  /** The preprocessor conditions around the entry. */
  conditions: string[];
  /** The modules whose table holds the entry. */
  modules: CModule[];
  /** The `NOT_IN_*` checks the handler always makes; null when the handler was not found. */
  forbidden: string[] | null;
  /** A message in the handler that names the directive and calls it obsolete or deprecated; null when there is none. */
  notice: string | null;
  /** The test the handler makes of the place's path; null when it makes none. */
  pathCheck: PathCheck | null;
}

interface RawEntry extends Omit<
  CEntry,
  "modules" | "forbidden" | "notice" | "pathCheck"
> {
  offset: number;
  /** The plain macro the entry is written in, such as `LISTEN_COMMANDS`. */
  macro: string | null;
}

interface Table {
  file: string;
  name: string;
  start: number;
  end: number;
  /** The text between the table's braces. */
  body: string;
}

interface ModuleDeclaration extends CModule {
  /** Every word of the declaration; the table's variable name is one of them. */
  words: string[];
}

/** What one source file holds. */
export interface SourceScan {
  file: string;
  entries: RawEntry[];
  tables: Table[];
  modules: ModuleDeclaration[];
  /** Plain macros that stand for one or more entries. */
  entryMacros: string[];
  /** Function-like macros that make an entry, such as mod_ssl's `SSL_CMD_SRV`. */
  wrappers: string[];
  /** Plain macros defined as `{ NULL }`. */
  terminators: string[];
  /** Names of entries that no build has: their `#ifdef` tests a macro the file itself switches off. */
  dead: string[];
  problems: Problem[];
}

const STRING_BODY = /^(?:"(?:[^"\\]|\\[\s\S])*"\s*)+$/;
const FLAG_BODY = /^[\w\s|()]+$/;
const TABLE_START = /\bcommand_rec\s+(\w+)\s*\[\s*\]\s*=\s*\{/g;
const MODULE_DECLARATION =
  /(?:\bAP_DECLARE_MODULE\s*\(\s*(\w+)\s*\)|\bmodule\s+(?:[A-Z][A-Z0-9_]*\s+)?(\w+_module))\s*=\s*\{([^;]*)\}\s*;/g;
const ENTRY_CALL = /\bAP_INIT_([A-Z0-9_]+)\s*\(/g;

/**
 * The conditions that can never hold in a file, each with the offset from
 * which that is so: `defined(X)` for every macro the file switches off with
 * `#undef` and never defines itself. mod_authz_core does this to keep
 * `<RequireNotAll>` out of every build.
 */
function undefinedMacros(source: string): Map<string, number> {
  const conditions = new Map<string, number>();
  for (const match of source.matchAll(/^[ \t]*#[ \t]*undef[ \t]+(\w+)/gm)) {
    const name = match[1] ?? "";
    const defined = new RegExp(`^[ \\t]*#[ \\t]*define[ \\t]+${name}\\b`, "m");
    const condition = `defined(${name})`;
    if (!defined.test(source) && !conditions.has(condition)) {
      conditions.set(condition, match.index);
    }
  }
  return conditions;
}

/**
 * Scans one C file. `source` must be free of comments (see `stripComments`).
 * Entries come back without an owner; `readCTables` adds that.
 */
export function scanSource(
  file: string,
  source: string,
  alwaysTrue: ReadonlySet<string> = new Set(),
): SourceScan {
  const scan: SourceScan = {
    file,
    entries: [],
    tables: [],
    modules: [],
    entryMacros: [],
    wrappers: [],
    terminators: [],
    dead: [],
    problems: [],
  };
  const strings = new Map<string, string>();
  const flagAliases = new Map<string, string>();
  const wrappers = new Map<string, MacroFunction>();
  const skipped: (readonly [number, number])[] = [];
  const entryMacroSpans: { name: string; start: number; end: number }[] = [];
  for (const define of readDefines(source)) {
    const makesEntry = define.body.includes("AP_INIT_");
    if (define.params !== null) {
      // A use of the macro is read; its definition is not an entry.
      if (makesEntry || define.name.startsWith("AP_INIT_")) {
        skipped.push([define.start, define.end]);
      }
      if (makesEntry) {
        wrappers.set(define.name, { params: define.params, body: define.body });
      }
    } else if (makesEntry) {
      entryMacroSpans.push(define);
      scan.entryMacros.push(define.name);
    } else if (STRING_BODY.test(define.body)) {
      const value = evalStringExpression(define.body, new Map());
      if (value !== null) strings.set(define.name, value);
    } else if (/^\{\s*NULL\s*\}$/.test(define.body)) {
      scan.terminators.push(define.name);
    } else if (
      FLAG_BODY.test(define.body) &&
      /_CONF|OR_[A-Z]/.test(define.body)
    ) {
      flagAliases.set(define.name, define.body);
    }
  }
  scan.wrappers = [...wrappers.keys()];
  const lineOf = lineCounter(source);
  const conditions = conditionsByLine(source);
  const switchedOff = undefinedMacros(source);
  const isSkipped = (offset: number): boolean =>
    skipped.some(([start, end]) => offset >= start && offset < end);

  for (const match of source.matchAll(TABLE_START)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(source, open);
    if (close < 0 || match[1] === undefined) continue;
    scan.tables.push({
      file,
      name: match[1],
      start: match.index,
      end: close,
      body: source.slice(open + 1, close),
    });
  }

  for (const match of source.matchAll(MODULE_DECLARATION)) {
    const identifier = match[1] === undefined ? match[2] : `${match[1]}_module`;
    if (identifier === undefined) continue;
    scan.modules.push({
      identifier,
      file,
      words: (match[3] ?? "").match(/[A-Za-z_]\w*/g) ?? [],
    });
  }

  const addEntry = (
    kind: string,
    args: string[] | null,
    offset: number,
  ): void => {
    const where = `${file}:${lineOf(offset)}`;
    const [nameText, handler, , flagText, ...helpParts] = args ?? [];
    if (
      nameText === undefined ||
      handler === undefined ||
      flagText === undefined ||
      helpParts.length === 0
    ) {
      scan.problems.push({
        kind: "malformed-entry",
        message: `${where}: AP_INIT_${kind} with ${args?.length ?? "unreadable"} arguments`,
      });
      return;
    }
    // A table may end with an entry whose name is NULL.
    if (nameText === "NULL") return;
    const rawName = evalStringExpression(nameText, strings);
    if (rawName === null) {
      scan.problems.push({
        kind: "unresolved-name",
        message: `${where}: cannot work out the directive name from ${nameText}`,
      });
      return;
    }
    if (!isArgsKind(kind)) {
      scan.problems.push({
        kind: "unknown-args-kind",
        message: `${where}: ${rawName} uses AP_INIT_${kind}, which is no known kind`,
      });
      return;
    }
    const flags = evalFlags(flagText, OVERRIDE_BITS, flagAliases);
    if (flags.unknown.length > 0) {
      scan.problems.push({
        kind: "unknown-flag",
        message: `${where}: ${rawName}: unknown word in "${flagText}": ${flags.unknown.join(" ")}`,
      });
    }
    const line = lineOf(offset);
    const around = conditions[line - 1] ?? [];
    const never = around.some(
      (condition) => (switchedOff.get(condition) ?? Infinity) < offset,
    );
    if (never) {
      scan.dead.push(rawName);
      return;
    }
    const macro = entryMacroSpans.find(
      (span) => offset >= span.start && offset < span.end,
    );
    scan.entries.push({
      name: rawName.replace(/^</, ""),
      section: rawName.startsWith("<"),
      kind,
      mask: flags.mask,
      handler,
      help: evalStringExpression(helpParts.join(","), strings),
      file,
      line,
      // A condition every build meets says nothing about a build.
      conditions: around.filter((condition) => !alwaysTrue.has(condition)),
      offset,
      macro: macro?.name ?? null,
    });
  };

  for (const match of source.matchAll(ENTRY_CALL)) {
    if (isSkipped(match.index) || match[1] === undefined) continue;
    const call = readCallArguments(source, match.index + match[0].length);
    addEntry(match[1], call.args, match.index);
  }
  for (const [name, wrapper] of wrappers) {
    for (const match of source.matchAll(new RegExp(`\\b${name}\\s*\\(`, "g"))) {
      if (isSkipped(match.index)) continue;
      const call = readCallArguments(source, match.index + match[0].length);
      if (call.args?.length !== wrapper.params.length) {
        scan.problems.push({
          kind: "malformed-entry",
          message: `${file}:${lineOf(match.index)}: ${name} used with an unexpected number of arguments`,
        });
        continue;
      }
      const expanded = expandMacro(wrapper, call.args);
      const inner = /\bAP_INIT_([A-Z0-9_]+)\s*\(/.exec(expanded);
      if (inner?.[1] === undefined) continue;
      const innerCall = readCallArguments(
        expanded,
        inner.index + inner[0].length,
      );
      addEntry(inner[1], innerCall.args, match.index);
    }
  }
  scan.entries.sort((a, b) => a.offset - b.offset);
  return scan;
}

/** One thing written between the braces of a command table. */
export interface TableItem {
  kind: "call" | "word" | "braces" | "other";
  /** The macro name of a call or word; the text otherwise. */
  text: string;
}

/** Splits the text between a table's braces into its items. Preprocessor lines are passed over. */
export function tableItems(body: string): TableItem[] {
  const items: TableItem[] = [];
  let index = 0;
  let lineStart = true;
  while (index < body.length) {
    const char = body[index] ?? "";
    if (char === "\n") {
      lineStart = true;
      index++;
    } else if (/\s/.test(char) || char === ",") {
      index++;
    } else if (char === "#" && lineStart) {
      // A directive ends at the first line break that no backslash precedes.
      while (index < body.length && body[index] !== "\n") {
        index += body[index] === "\\" ? 2 : 1;
      }
    } else if (char === "{") {
      const close = matchingBracket(body, index);
      const end = close < 0 ? body.length : close + 1;
      items.push({ kind: "braces", text: body.slice(index, end) });
      index = end;
      lineStart = false;
    } else if (/[A-Za-z_]/.test(char)) {
      const word = /^\w+/.exec(body.slice(index))?.[0] ?? char;
      let next = index + word.length;
      while (/[ \t]/.test(body[next] ?? "")) next++;
      if (body[next] === "(") {
        const close = matchingBracket(body, next);
        items.push({ kind: "call", text: word });
        index = close < 0 ? body.length : close + 1;
      } else {
        items.push({ kind: "word", text: word });
        index += word.length;
      }
      lineStart = false;
    } else {
      const stop = body.slice(index).search(/[,\n]/);
      const end = stop < 0 ? body.length : index + stop;
      items.push({ kind: "other", text: body.slice(index, end).trim() });
      index = Math.max(end, index + 1);
      lineStart = false;
    }
  }
  return items;
}

/** A call to `ap_check_cmd_context` inside a handler. */
export interface HandlerCheck {
  /** The second argument, without spaces: `GLOBAL_ONLY`, `NOT_IN_DIRECTORY|NOT_IN_LOCATION`. */
  expression: string;
  /**
   * True when the handler always makes the check and refuses the directive
   * on its result: the call is a top-level statement, its result is kept or
   * returned, and no `#if` inside the handler surrounds it.
   */
  decisive: boolean;
}

/** The placement checks in a handler's body. `body` starts at the function's opening brace. */
export function handlerChecks(body: string): HandlerCheck[] {
  const checks: HandlerCheck[] = [];
  for (const match of body.matchAll(/\bap_check_cmd_context\s*\(/g)) {
    const call = readCallArguments(body, match.index + match[0].length);
    const expression = call.args?.[1];
    if (call.args?.length !== 2 || expression === undefined) continue;
    const before = body.slice(0, match.index);
    let depth = 0;
    for (let index = 0; index < before.length; index++) {
      const char = before[index];
      if (char === '"' || char === "'") index = literalEnd(before, index);
      else if (char === "{") depth++;
      else if (char === "}") depth--;
    }
    const opened = before.match(/^[ \t]*#[ \t]*if(?:n?def)?\b/gm)?.length ?? 0;
    const closed = before.match(/^[ \t]*#[ \t]*endif\b/gm)?.length ?? 0;
    const kept = /(?:=|\breturn)\s*\(?\s*$/.test(before.slice(-40));
    checks.push({
      expression: expression.replace(/\s+/g, ""),
      decisive: depth === 1 && kept && opened === closed,
    });
  }
  return checks;
}

const STRING_RUN = /"(?:[^"\\]|\\[\s\S])*"(?:\s*"(?:[^"\\]|\\[\s\S])*")*/g;

/**
 * The message a handler logs to say that its directive is obsolete: a
 * string in its body that names the directive and holds no placeholder,
 * such as "H2SessionExtraFiles is obsolete and will be ignored".
 */
export function obsoleteNotice(
  handler: FunctionText,
  name: string,
): string | null {
  for (const match of handler.body.matchAll(STRING_RUN)) {
    const text = evalStringExpression(match[0], new Map());
    if (text === null || text.includes("%") || !text.includes(name)) continue;
    if (/\b(?:obsolete|deprecated|no longer)\b/i.test(text)) return text;
  }
  return null;
}

/** Reads the source files the scan needs, by path relative to the checkout. */
export interface SourceFiles {
  /** Every `.c` and `.h` file to look at. */
  paths: string[];
  read(path: string): string;
}

export interface CTables {
  entries: CEntry[];
  modules: CModule[];
  problems: Problem[];
  counts: {
    files: number;
    tables: number;
    handlersFound: number;
    /** Entries left out because no build has them. */
    deadEntries: string[];
  };
}

export interface CTableOptions {
  /** Preprocessor conditions that hold in every build, such as `defined(HAVE_TLSEXT)`. */
  alwaysTrue?: readonly string[];
}

const directoryOf = (file: string): string =>
  file.slice(0, Math.max(0, file.lastIndexOf("/")));

/** Finds a function in a comment-free source; undefined when the file does not define it. */
function functionText(source: string, name: string): FunctionText | undefined {
  const match = new RegExp(`\\b${name}\\s*\\(([^;{}]*?)\\)\\s*\\{`).exec(
    source,
  );
  if (!match) return undefined;
  const open = match.index + match[0].length - 1;
  const close = matchingBracket(source, open);
  return {
    params: match[1] ?? "",
    body: source.slice(open, close < 0 ? source.length : close + 1),
  };
}

/** Scans every file and joins the results into one list of entries with owners and handler checks. */
export function readCTables(
  files: SourceFiles,
  options: CTableOptions = {},
): CTables {
  const alwaysTrue = new Set(options.alwaysTrue ?? []);
  const problems: Problem[] = [];
  const stripped = new Map<string, string>();
  const scans: SourceScan[] = [];
  for (const file of files.paths) {
    const raw = files.read(file);
    if (!/AP_INIT_|command_rec|AP_DECLARE_MODULE|_module\s*=/.test(raw)) {
      continue;
    }
    const source = stripComments(raw);
    stripped.set(file, source);
    const scan = scanSource(file, source, alwaysTrue);
    scans.push(scan);
    problems.push(...scan.problems);
  }
  const tables = scans.flatMap((scan) => scan.tables);
  const declarations = scans.flatMap((scan) => scan.modules);
  const entryMacros = new Set(scans.flatMap((scan) => scan.entryMacros));

  // The server can only read entries written in one of the known ways.
  for (const scan of scans) {
    const calls = new Set(scan.wrappers);
    const words = new Set([...entryMacros, ...scan.terminators]);
    for (const table of scan.tables) {
      for (const item of tableItems(table.body)) {
        const known =
          (item.kind === "call" &&
            (item.text.startsWith("AP_INIT_") || calls.has(item.text))) ||
          (item.kind === "word" && words.has(item.text)) ||
          (item.kind === "braces" && /^\{\s*NULL\s*\}$/.test(item.text));
        if (known) continue;
        problems.push({
          kind: "unknown-table-item",
          message: `${table.file}: table ${table.name} holds an item the scan cannot read: ${item.text.slice(0, 60)}`,
        });
      }
    }
  }

  // A table and its module may be in different files of one folder
  // (h2_config.c and mod_http2.c).
  const ownerOf = (table: Table): CModule | undefined => {
    const candidates = declarations.filter((declaration) =>
      declaration.words.includes(table.name),
    );
    return (
      candidates.find((candidate) => candidate.file === table.file) ??
      candidates.find(
        (candidate) => directoryOf(candidate.file) === directoryOf(table.file),
      ) ??
      (candidates.length === 1 ? candidates[0] : undefined)
    );
  };
  const owners = new Map<Table, CModule>();
  for (const table of tables) {
    const owner = ownerOf(table);
    if (owner) owners.set(table, owner);
  }

  // A function is looked for in the file that uses it first, then
  // everywhere (ap_set_listener is in server/listen.c).
  const found = new Map<string, FunctionText | null>();
  const sourceOf = (file: string): string => {
    let source = stripped.get(file);
    if (source === undefined) {
      const raw = files.read(file);
      source = raw.includes("cmd_parms") ? stripComments(raw) : "";
      stripped.set(file, source);
    }
    return source;
  };
  const findFunction = (file: string, name: string): FunctionText | null => {
    const key = `${file}#${name}`;
    const cached = found.get(key);
    if (cached !== undefined) return cached;
    let text = functionText(sourceOf(file), name);
    for (const other of files.paths) {
      if (text !== undefined) break;
      // The word must be in the file at all before the slower search.
      if (!files.read(other).includes(name)) continue;
      text = functionText(sourceOf(other), name);
    }
    found.set(key, text ?? null);
    return text ?? null;
  };
  const handlerOf = (entry: RawEntry): FunctionText | null => {
    // The generic setters of the server make no placement check.
    if (
      !/^[A-Za-z_]\w*$/.test(entry.handler) ||
      /^ap_set_\w+_slot/.test(entry.handler)
    ) {
      return null;
    }
    return findFunction(entry.file, entry.handler);
  };
  const forbiddenOf = (entry: RawEntry): string[] | null => {
    const handler = handlerOf(entry);
    if (handler === null) return null;
    const mask = checksOnEveryPath(handler, {
      alwaysTrue,
      helper: (name) =>
        // The server's own API makes no placement check on a caller's behalf.
        /^apr?_/.test(name)
          ? undefined
          : (findFunction(entry.file, name) ?? undefined),
    });
    return forbiddenNames(mask);
  };

  const entries: CEntry[] = [];
  let handlersFound = 0;
  for (const scan of scans) {
    for (const raw of scan.entries) {
      const { offset, macro, ...entry } = raw;
      const using =
        macro === null
          ? scan.tables.filter(
              (table) => offset > table.start && offset < table.end,
            )
          : tables.filter((table) =>
              new RegExp(`\\b${macro}\\b`).test(table.body),
            );
      const modules = using.flatMap((table) => owners.get(table) ?? []);
      if (modules.length === 0) {
        problems.push({
          kind: "entry-without-module",
          message: `${entry.file}:${entry.line}: no module declaration found for ${entry.name}`,
        });
      }
      const forbidden = forbiddenOf(raw);
      if (forbidden !== null) handlersFound++;
      const handler = handlerOf(raw);
      entries.push({
        ...entry,
        modules: modules.map(({ identifier, file }) => ({ identifier, file })),
        forbidden,
        notice: handler === null ? null : obsoleteNotice(handler, entry.name),
        pathCheck: handler === null ? null : pathCheckOf(handler, alwaysTrue),
      });
    }
  }
  // One record per identifier: the first declaration found.
  const firstByIdentifier = new Map<string, CModule>();
  for (const { identifier, file } of declarations) {
    if (!firstByIdentifier.has(identifier)) {
      firstByIdentifier.set(identifier, { identifier, file });
    }
  }
  const modules = [...firstByIdentifier.values()];
  return {
    entries,
    modules,
    problems,
    counts: {
      files: files.paths.length,
      tables: tables.length,
      handlersFound,
      deadEntries: scans.flatMap((scan) => scan.dead).toSorted(),
    },
  };
}
