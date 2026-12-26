/** Mistakes in a regular expression that the server cannot read. */

/**
 * Parts of the regular expression syntax in which a bracket or a `*` does
 * not mean what it means elsewhere: `\Q...\E`, comments, the `(*VERB)`
 * forms and the extended mode, where `#` starts a comment. A pattern with
 * one of them is not judged.
 */
const NOT_FOLLOWED = /\\Q|\(\?#|\(\*|\(\?\^?[a-zA-Z-]*x/;

export interface PatternFault {
  /** Where the character stands in the pattern. */
  index: number;
  problem: string;
  advice: string;
}

/**
 * Where a character class that opens at `open` ends: the index of its `]`,
 * or -1 when it is never closed. A `]` right after `[` or `[^` is a member
 * of the class, and so is one that ends a POSIX name such as `[:digit:]`.
 */
function classEnd(pattern: string, open: number): number {
  let i = open + 1;
  if (pattern[i] === "^") i++;
  if (pattern[i] === "]") i++;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 2;
    } else if (ch === "]") {
      return i;
    } else if (ch === "[" && ":.=".includes(pattern[i + 1] ?? " ")) {
      i = posixNameEnd(pattern, i + 1) ?? i + 1;
    } else {
      i++;
    }
  }
  return -1;
}

/**
 * For `[:name:]` inside a class, with `from` at the `:`: the index after
 * its `]`. Undefined when the text is no such name, and the `[` is then a
 * plain character. This is the test the PCRE library makes.
 */
function posixNameEnd(pattern: string, from: number): number | undefined {
  const mark = pattern[from]!;
  for (let i = from + 1; i + 1 < pattern.length; i++) {
    const ch = pattern[i]!;
    const next = pattern[i + 1]!;
    if (ch === "\\" && (next === "]" || next === "\\")) i++;
    else if ((ch === "[" && next === mark) || ch === "]") return undefined;
    else if (ch === mark && next === "]") return i + 2;
  }
  return undefined;
}

/**
 * The first mistake in a regular expression that both PCRE libraries the
 * server is built with refuse: a group or a character class that is not
 * closed, a `)` too many, and a `*`, `+` or `?` with nothing to repeat.
 * Checked with `httpd -t` 2.4.67 ("cannot compile regular expression").
 * Null for a pattern that has none of these, which does not mean the
 * server takes it.
 *
 *     ^a(        the "(" has no ")"          *.php     a star at the start
 *     ^(a|b))$   one ")" too many            ^js/**    a star after a star
 *     ^[a-z      the "[" has no "]"
 */
export function patternFault(pattern: string): PatternFault | null {
  if (NOT_FOLLOWED.test(pattern)) return null;
  const opened: number[] = [];
  // True when the last thing read is one a "*" can repeat.
  let repeatable = false;
  // True right after a "*", "+", "?" or "{n}" that repeats something.
  let repeated = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    const wasRepeated: boolean = repeated;
    repeated = false;
    if (ch === "\\") {
      i++;
      repeatable = true;
    } else if (ch === "[") {
      const end = classEnd(pattern, i);
      if (end === -1) {
        return {
          index: i,
          problem: 'a "[" has no "]" that closes it',
          advice:
            'Close the list of characters, or write "\\[" for a plain bracket.',
        };
      }
      i = end;
      repeatable = true;
    } else if (ch === "(") {
      opened.push(i);
      repeatable = false;
      // "(?" starts a group of a special kind; the "?" repeats nothing.
      if (pattern[i + 1] === "?") i++;
    } else if (ch === ")") {
      if (opened.pop() === undefined) {
        return {
          index: i,
          problem: 'a ")" has no "(" before it',
          advice: 'Remove it, or write "\\)" for a plain bracket.',
        };
      }
      repeatable = true;
    } else if (ch === "|" || ch === "^") {
      repeatable = false;
    } else if (ch === "*" || ch === "+" || ch === "?") {
      if (!repeatable) {
        return {
          index: i,
          problem: `"${ch}" has nothing before it to repeat`,
          advice:
            ch === "*"
              ? 'In a regular expression "any text" is ".*", and a plain star is "\\*".'
              : `Write "\\${ch}" for a plain character.`,
        };
      }
      if (wasRepeated && ch === "*") {
        return {
          index: i,
          problem: '"*" follows another repeat mark',
          advice:
            'In a regular expression "any text" is ".*", and a plain star is "\\*".',
        };
      }
      // A "?" or "+" after a repeat mark changes how it repeats; a second one is not judged.
      repeated = !wasRepeated;
    } else {
      if (ch === "{" && repeatable) {
        const count = /^\{\d+(?:,\d*)?\}/.exec(pattern.slice(i, i + 24));
        if (count) {
          i += count[0].length - 1;
          repeated = true;
          continue;
        }
      }
      repeatable = true;
    }
  }
  const open = opened.at(-1);
  if (open !== undefined) {
    return {
      index: open,
      problem: 'a "(" has no ")" that closes it',
      advice: 'Close the group, or write "\\(" for a plain bracket.',
    };
  }
  return null;
}
