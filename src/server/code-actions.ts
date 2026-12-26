/**
 * Quick fixes for the problems the checker reports: the fixes a rule offers,
 * a comment that switches the rule off for the line, and a link to the
 * rule's documentation. And one action for the whole file, "Fix all safe
 * problems", which an editor can run on save.
 */
import {
  CodeActionKind,
  type CodeAction,
  type Diagnostic as LspDiagnostic,
  type TextEdit as LspTextEdit,
} from "vscode-languageserver";
import { NOT_APACHE_CONFIG } from "../core/rules/not-apache-config.ts";
import { UNUSED_DISABLE_COMMENT } from "../core/rules/unused-disable-comment.ts";
import type { Analysis, Point } from "./analysis.ts";
import { BOM_RULE } from "./bom.ts";
import { fixesOf, sameFinding, SOURCE } from "./diagnostics.ts";

/**
 * The kind of "Fix all safe problems". It lies under `source.fixAll`, so
 * `"editor.codeActionsOnSave": { "source.fixAll": "explicit" }` runs it, and
 * `source.fixAll.httpdConfig` names it alone.
 */
export const FIX_ALL_KIND = `${CodeActionKind.SourceFixAll}.httpdConfig`;

export const FIX_ALL_TITLE = "Fix all safe problems";

/** The command behind "Show documentation". The server runs it and asks the editor to open the page. */
export const SHOW_RULE_DOCS_COMMAND = "httpdConfigTools.showRuleDocumentation";

const NEXT_LINE = /^[ \t]*#\s*httpd-lint:\s*disable-next-line\b(.*)$/;

const insertAt = (
  line: number,
  character: number,
  newText: string,
): LspTextEdit => ({
  range: { start: { line, character }, end: { line, character } },
  newText,
});

/**
 * The edits that switch `rule` off for the statement on `line`, or null
 * when it is off there already.
 *
 * The comment goes above the line, with the line's indentation. When such a
 * comment is there already, the rule id is added to it, so one comment says
 * it all. When the finding is on
 * a later line of a statement that a backslash continues, a comment between
 * the lines would become part of the statement, so the rule is switched off
 * before the statement and on again after it.
 */
export function disableEdits(
  analysis: Analysis,
  rule: string,
  line: number,
): LspTextEdit[] | null {
  if (line < 0 || line >= analysis.lineCount) return null;
  const kinds = analysis.document.lines;
  const first = analysis.firstLineOf(line);
  const indent = /^[ \t]*/.exec(analysis.lineText(first))![0];
  const eol = analysis.text.includes("\r\n") ? "\r\n" : "\n";

  if (first !== line) {
    let last = line;
    while (kinds[last + 1]?.kind === "continuation") last++;
    const before = insertAt(
      first,
      0,
      `${indent}# httpd-lint: disable ${rule}${eol}`,
    );
    const enable = `${indent}# httpd-lint: enable ${rule}`;
    const after =
      last + 1 < analysis.lineCount
        ? insertAt(last + 1, 0, `${enable}${eol}`)
        : insertAt(last, analysis.lineText(last).length, `${eol}${enable}`);
    return [before, after];
  }

  const above = first > 0 ? analysis.startingOn(first - 1) : undefined;
  const written = analysis.lineText(first - 1);
  const existing =
    above?.type === "comment" && above.range.end.line === first - 1
      ? NEXT_LINE.exec(written)
      : null;
  if (existing) {
    const ids = existing[1]!.split(/[\s,]+/).filter(Boolean);
    if (ids.length === 0 || ids.includes(rule)) return null;
    const end = written.replace(/[ \t]+$/, "").length;
    return [insertAt(first - 1, end, ` ${rule}`)];
  }
  return [
    insertAt(
      first,
      0,
      `${indent}# httpd-lint: disable-next-line ${rule}${eol}`,
    ),
  ];
}

/** The edit that switches `rule` off for the whole file: a comment on a new first line. */
function disableForFile(analysis: Analysis, rule: string): LspTextEdit {
  const eol = analysis.text.includes("\r\n") ? "\r\n" : "\n";
  return insertAt(0, 0, `# httpd-lint: disable ${rule}${eol}`);
}

/** An action that changes the text, the line it is for, and its title with that line in it. */
interface Placed {
  action: CodeAction;
  line: number;
  named: string;
}

/**
 * The quick fixes for the given problems of one file.
 *
 * `published` is what the server last sent for the text as it is now. A
 * problem that is not among them was found in an older text: its place and
 * the edits of its fixes may no longer fit, so it gets nothing. The fixes
 * are taken from the published problem, so a client need not send a
 * problem's data back, and cannot send other edits either.
 */
export function codeActionsFor(
  analysis: Analysis,
  uri: string,
  diagnostics: readonly LspDiagnostic[],
  published: readonly LspDiagnostic[],
): CodeAction[] {
  const ours = diagnostics.filter(
    (diagnostic) =>
      diagnostic.source === SOURCE && typeof diagnostic.code === "string",
  );
  const fixes: Placed[] = [];
  const disables: Placed[] = [];
  const documentation: CodeAction[] = [];
  const disabled = new Set<string>();
  const documented = new Set<string>();

  for (const diagnostic of ours) {
    const rule = diagnostic.code as string;
    const known = published.find((other) => sameFinding(other, diagnostic));
    if (!known) continue;
    const offered = fixesOf(known);
    // A fix a person has to decide on is never the one an editor applies
    // without asking. Neither is one of two safe fixes.
    const safe = offered.filter((fix) => fix.safe);
    const line = diagnostic.range.start.line;
    for (const fix of offered) {
      fixes.push({
        line,
        named: `${fix.title} (line ${line + 1})`,
        action: {
          title: fix.title,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          isPreferred: fix.safe && safe.length === 1,
          edit: { changes: { [uri]: fix.edits } },
        },
      });
    }

    const statement = analysis.firstLineOf(line);
    if (analysis.options.inlineConfig === false) {
      // The checker reads no comment, so one would switch nothing off.
    } else if (rule === NOT_APACHE_CONFIG) {
      // The finding is about the whole file and no single line: a comment
      // for the next line does not switch it off, one for the file does.
      if (!disabled.has(rule)) {
        disabled.add(rule);
        const title = `Disable ${rule} for this file`;
        disables.push({
          line: 0,
          named: title,
          action: {
            title,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: { changes: { [uri]: [disableForFile(analysis, rule)] } },
          },
        });
      }
    } else {
      const key = `${rule} ${statement}`;
      // A comment is offered only where it works, and it never does for
      // these two. None can come before the first character of the file,
      // where the byte-order mark is. And a comment that silences nothing is
      // removed, not silenced by one more comment.
      const settingsOnly = rule === BOM_RULE || rule === UNUSED_DISABLE_COMMENT;
      const edits =
        disabled.has(key) || settingsOnly
          ? null
          : disableEdits(analysis, rule, line);
      if (edits) {
        disabled.add(key);
        disables.push({
          line: statement,
          named: `Disable ${rule} for line ${statement + 1}`,
          action: {
            title: `Disable ${rule} for this line`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: { changes: { [uri]: edits } },
          },
        });
      }
    }

    const href = diagnostic.codeDescription?.href;
    if (href && !documented.has(rule)) {
      documented.add(rule);
      const title = `Show documentation for ${rule}`;
      documentation.push({
        title,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        command: { title, command: SHOW_RULE_DOCS_COMMAND, arguments: [href] },
      });
    }
  }
  // Asked about several lines at once, one title can stand in the list
  // more than once. Each of those then says which line it means.
  const changing = [...fixes, ...disables];
  const repeated = new Set(
    changing
      .filter(({ action, line }) =>
        changing.some(
          (other) => other.action.title === action.title && other.line !== line,
        ),
      )
      .map(({ action }) => action.title),
  );
  for (const { action, named } of changing) {
    if (repeated.has(action.title)) action.title = named;
  }
  return [...changing.map(({ action }) => action), ...documentation];
}

const compare = (a: Point, b: Point): number =>
  a.line - b.line || a.character - b.character;

const isEmpty = (edit: LspTextEdit): boolean =>
  compare(edit.range.start, edit.range.end) === 0;

/**
 * True when two edits cannot both be applied: they change the same text, or
 * one inserts at a place the other changes or ends at, where the order of
 * the two would decide the result.
 */
function collide(a: LspTextEdit, b: LspTextEdit): boolean {
  const before = compare(a.range.start, b.range.end);
  const after = compare(b.range.start, a.range.end);
  if (isEmpty(a) || isEmpty(b)) return before <= 0 && after <= 0;
  return before < 0 && after < 0;
}

/**
 * The edits of every safe fix among the problems, as far as they do not get
 * in each other's way. The problems are taken in the order given. A fix is
 * applied whole or not at all: when one of its edits collides with an edit
 * that is in already, the fix is left for the next run. A problem with two
 * safe fixes gets the first.
 *
 * The result is in the order of the text.
 */
export function safeFixEdits(
  published: readonly LspDiagnostic[],
): LspTextEdit[] {
  // In the order of the text, and no two collide.
  const taken: LspTextEdit[] = [];
  /** The index of the first edit in `taken` that starts at or after `point`. */
  const indexOf = (point: Point): number => {
    let low = 0;
    let high = taken.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (compare(taken[middle]!.range.start, point) < 0) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const fits = (edit: LspTextEdit): boolean => {
    const index = indexOf(edit.range.start);
    // The edits in `taken` do not collide, so only the neighbours can.
    return [taken[index - 1], taken[index]].every(
      (near) => near === undefined || !collide(near, edit),
    );
  };

  for (const diagnostic of published) {
    if (diagnostic.source !== SOURCE) continue;
    const fix = fixesOf(diagnostic).find((candidate) => candidate.safe);
    if (!fix || fix.edits.length === 0) continue;
    const added: LspTextEdit[] = [];
    for (const edit of fix.edits) {
      if (!fits(edit)) break;
      taken.splice(indexOf(edit.range.start), 0, edit);
      added.push(edit);
    }
    if (added.length < fix.edits.length) {
      for (const edit of added) taken.splice(taken.indexOf(edit), 1);
    }
  }
  return taken;
}

/**
 * "Fix all safe problems" for one file, or nothing when no problem has a
 * safe fix. `published` are the problems of the text as it is now.
 */
export function fixAllAction(
  uri: string,
  published: readonly LspDiagnostic[],
): CodeAction[] {
  const edits = safeFixEdits(published);
  if (edits.length === 0) return [];
  return [
    {
      title: FIX_ALL_TITLE,
      kind: FIX_ALL_KIND,
      edit: { changes: { [uri]: edits } },
    },
  ];
}
