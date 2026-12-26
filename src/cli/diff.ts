/**
 * A unified diff of two texts, as `diff -u` and `git diff` write it, so that
 * `patch -p1` and `git apply` can read it.
 *
 * The lines are compared with the method of Eugene Myers ("An O(ND)
 * Difference Algorithm and Its Variations", 1986), written out here: its cost
 * grows with the number of lines that differ, not with the size of the file,
 * and a fix changes few lines of a long file.
 */

/** A run of lines that differ: lines `aStart` up to `aEnd` of the old text become lines `bStart` up to `bEnd` of the new one. The ends are not included. */
export interface Block {
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

/** How many lines around a change are shown. */
const CONTEXT = 3;

/**
 * When two texts differ in more lines than this, the search for the
 * shortest diff is given up and everything between the first and the last
 * difference is shown as replaced. The diff is still right, only longer.
 * The search would otherwise take time and memory that grow with the square
 * of this number.
 */
export const SEARCH_LIMIT = 4000;

/** The lines of a text, each with its line end. The last one may have none. */
export function linesOf(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  while (start < text.length) {
    const feed = text.indexOf("\n", start);
    const end = feed === -1 ? text.length : feed + 1;
    lines.push(text.slice(start, end));
    start = end;
  }
  return lines;
}

/**
 * The shortest list of changes that turns `a` into `b`, for the lines from
 * `from` on, up to `aEnd` and `bEnd`. Null when it needs more than `limit`
 * single-line changes.
 */
function shortestEdit(
  a: readonly string[],
  b: readonly string[],
  from: number,
  aEnd: number,
  bEnd: number,
  limit: number,
): Block[] | null {
  const n = aEnd - from;
  const m = bEnd - from;
  const most = Math.min(n + m, limit);
  // furthest[k + most + 1]: how far into `a` a path with d changes gets on
  // the diagonal k, where k is "lines of a used minus lines of b used".
  const furthest = new Int32Array(2 * most + 3);
  const base = most + 1;
  // After each round, the part of `furthest` that the round filled in.
  const rounds: Int32Array[] = [];
  let reached = -1;

  for (let d = 0; d <= most && reached === -1; d++) {
    for (let k = -d; k <= d; k += 2) {
      const down =
        k === -d ||
        (k !== d && furthest[base + k - 1]! < furthest[base + k + 1]!);
      let x = down ? furthest[base + k + 1]! : furthest[base + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[from + x] === b[from + y]) {
        x++;
        y++;
      }
      furthest[base + k] = x;
      if (x >= n && y >= m) {
        reached = d;
        break;
      }
    }
    rounds.push(furthest.slice(base - d, base + d + 1));
  }
  if (reached === -1) return null;

  // Walk back from the end. Round d - 1 says where the path stood before
  // its last change.
  const blocks: Block[] = [];
  let x = n;
  let y = m;
  for (let d = reached; d > 0; d--) {
    const before = rounds[d - 1]!;
    const at = (k: number): number => before[k + d - 1]!;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const previousX = down ? at(k + 1) : at(k - 1);
    // Step back over the lines that are the same.
    const stepX = down ? previousX : previousX + 1;
    y -= x - stepX;
    x = stepX;
    if (down) {
      blocks.push({ aStart: x, aEnd: x, bStart: y - 1, bEnd: y });
      y--;
    } else {
      blocks.push({ aStart: x - 1, aEnd: x, bStart: y, bEnd: y });
      x--;
    }
  }
  return blocks.toReversed().map((block) => ({
    aStart: block.aStart + from,
    aEnd: block.aEnd + from,
    bStart: block.bStart + from,
    bEnd: block.bEnd + from,
  }));
}

/** Joins changes that touch into one block each. */
function joinBlocks(blocks: readonly Block[]): Block[] {
  const joined: Block[] = [];
  for (const block of blocks) {
    const last = joined.at(-1);
    if (last && last.aEnd === block.aStart && last.bEnd === block.bStart) {
      last.aEnd = block.aEnd;
      last.bEnd = block.bEnd;
    } else {
      joined.push({ ...block });
    }
  }
  return joined;
}

/** Where two lists of lines differ, in the order of the text. Empty when they are the same. */
export function changedBlocks(
  a: readonly string[],
  b: readonly string[],
  limit: number = SEARCH_LIMIT,
): Block[] {
  let from = 0;
  while (from < a.length && from < b.length && a[from] === b[from]) from++;
  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > from && bEnd > from && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }
  if (from === aEnd && from === bEnd) return [];
  const blocks = shortestEdit(a, b, from, aEnd, bEnd, limit);
  return blocks === null
    ? [{ aStart: from, aEnd, bStart: from, bEnd }]
    : joinBlocks(blocks);
}

const C_ESCAPES: Readonly<Record<string, string>> = {
  "\u0007": String.raw`\a`,
  "\b": String.raw`\b`,
  "\t": String.raw`\t`,
  "\n": String.raw`\n`,
  "\v": String.raw`\v`,
  "\f": String.raw`\f`,
  "\r": String.raw`\r`,
  '"': String.raw`\"`,
  "\\": String.raw`\\`,
};

/**
 * A file name as it stands in the header of a diff. A name with a control
 * character, a quote or a backslash is written in quotes with the escapes
 * of C, which is how Git writes it and reads it back. Such a name can then
 * not start a new line either. A name with a space gets a tab after it, so
 * that `patch` knows where the name ends.
 */
export function headerName(prefix: string, file: string): string {
  const name = `${prefix}/${file.replace(/^\/+/, "")}`;
  if (/[\p{Cc}"\\]/u.test(name)) {
    const escaped = name.replace(
      /[\p{Cc}"\\]/gu,
      (char) =>
        C_ESCAPES[char] ??
        // Git writes the bytes of the name in octal. The characters from
        // U+0080 to U+009F are two bytes each in UTF-8.
        [...new TextEncoder().encode(char)]
          .map((byte) => `\\${byte.toString(8).padStart(3, "0")}`)
          .join(""),
    );
    return `"${escaped}"`;
  }
  return name.includes(" ") ? `${name}\t` : name;
}

/**
 * "12,3": a start line and a count, as `diff` writes them. A count of 1 is
 * left out. With no lines, the start is the line before.
 */
const span = (start: number, count: number): string =>
  count === 0
    ? `${start},0`
    : count === 1
      ? `${start + 1}`
      : `${start + 1},${count}`;

const NO_NEWLINE = "\\ No newline at end of file\n";

/** One line of a hunk. A last line without a line end gets the note that `diff` writes. */
const hunkLine = (mark: string, line: string): string =>
  line.endsWith("\n") ? mark + line : `${mark}${line}\n${NO_NEWLINE}`;

/**
 * The unified diff that turns `before` into `after`, with three lines of
 * context, or "" when the two are the same. `file` is the name as shown to
 * the user, with `/`; in the header it stands after `a/` and `b/`, without a
 * leading slash, as in a diff of Git.
 */
export function unifiedDiff(
  file: string,
  before: string,
  after: string,
): string {
  if (before === after) return "";
  const a = linesOf(before);
  const b = linesOf(after);
  const blocks = changedBlocks(a, b);

  // Changes that are close share a hunk: their context would overlap.
  const hunks: Block[][] = [];
  for (const block of blocks) {
    const hunk = hunks.at(-1);
    if (hunk && block.aStart - hunk.at(-1)!.aEnd <= 2 * CONTEXT) {
      hunk.push(block);
    } else {
      hunks.push([block]);
    }
  }

  let text = `--- ${headerName("a", file)}\n+++ ${headerName("b", file)}\n`;
  for (const hunk of hunks) {
    const first = hunk[0]!;
    const last = hunk.at(-1)!;
    const aFrom = Math.max(0, first.aStart - CONTEXT);
    const aTo = Math.min(a.length, last.aEnd + CONTEXT);
    const bFrom = first.bStart - (first.aStart - aFrom);
    const bTo = last.bEnd + (aTo - last.aEnd);
    text += `@@ -${span(aFrom, aTo - aFrom)} +${span(bFrom, bTo - bFrom)} @@\n`;
    let position = aFrom;
    for (const block of hunk) {
      for (; position < block.aStart; position++) {
        text += hunkLine(" ", a[position]!);
      }
      for (; position < block.aEnd; position++) {
        text += hunkLine("-", a[position]!);
      }
      for (let index = block.bStart; index < block.bEnd; index++) {
        text += hunkLine("+", b[index]!);
      }
    }
    for (; position < aTo; position++) text += hunkLine(" ", a[position]!);
  }
  return text;
}
