/**
 * The server version the file is checked for, and the test `<IfVersion>`
 * makes against it.
 *
 * mod_version compares three numbers. A part that is left out counts as 0:
 * on 2.4.67, `<IfVersion > 2.4>` is true and `<IfVersion = 2.4>` is false
 * (checked with `httpd -t`).
 */
import type { Tri } from "./tri.ts";

export interface VersionNumbers {
  major: number;
  minor: number;
  /** Null when the text gives no patch level. */
  patch: number | null;
}

/**
 * Reads `major[.minor[.patch]]`. Null for anything else.
 *
 *     parseVersion("2.4.41")   // { major: 2, minor: 4, patch: 41 }
 *     parseVersion("2.4")      // { major: 2, minor: 4, patch: null }
 */
export function parseVersion(text: string): VersionNumbers | null {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(text.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: match[2] === undefined ? 0 : Number(match[2]),
    patch: match[3] === undefined ? null : Number(match[3]),
  };
}

/** The comparison operators of `<IfVersion>`, without the `!` that turns one around. */
export type VersionOperator = "=" | ">" | ">=" | "<" | "<=" | "~";

/** What an `<IfVersion>` tag says, read the way mod_version reads it. */
export interface IfVersionTest {
  /** The operator; `==` is given as `=`, and a tag with only a version has `=`. Null when the server refuses the tag. */
  operator: VersionOperator | null;
  /** True when the operator starts with `!`. */
  negated: boolean;
  /** True when the version is matched as a regular expression: `~ regex` or `= /regex/`. */
  regex: boolean;
  /** The version or the regular expression (without the slashes). Null when it is not known. */
  operand: string | null;
  /**
   * False when the server stops with an error at the tag: an operator it
   * does not know, or a version that is not `major[.minor[.patch]]`.
   * True also when the tag cannot be read (a template tag, an unset
   * `${NAME}`), since then nothing is known to be wrong.
   */
  valid: boolean;
  /** Whether the body is read on the target server. */
  result: Tri;
}

export interface ServerVersion {
  /** The version as text: `2.4.41`, or `2.4` when the patch level is not known. */
  readonly text: string;
  readonly major: number;
  readonly minor: number;
  /** Null when only the release line is known. */
  readonly patch: number | null;
  /**
   * Where the version comes from: "option" for `LintOptions.serverVersion`,
   * "catalog" for the release line of the directive catalog. From the
   * catalog only major and minor are taken: the catalog describes the
   * newest release, and the server checked may be an older one of the
   * same line.
   */
  readonly source: "option" | "catalog";
  /**
   * Whether the server is at least a version. "unknown" when the answer
   * turns on a patch level that is not known, or the text is no version.
   *
   *     model.serverVersion.atLeast("2.4.47")
   *     // "yes" for 2.4.58, "no" for 2.4.41, "unknown" for "2.4"
   */
  atLeast(version: string): Tri;
  /** Whether the server is older than a version: the opposite of `atLeast`. */
  before(version: string): Tri;
  /**
   * The result of one comparison of `<IfVersion>`. A part the version
   * leaves out counts as 0. For `~` the operand is a regular expression
   * that is searched for in `major.minor.patch`.
   */
  compare(operator: VersionOperator, operand: string): Tri;
  /** Reads the argument words of an `<IfVersion>` tag and decides it. */
  test(words: readonly string[]): IfVersionTest;
}

const sign = (value: number): -1 | 0 | 1 =>
  value > 0 ? 1 : value < 0 ? -1 : 0;

/** A part of a version as a number; a missing or empty part counts as 0. */
const partValue = (part: string | undefined): number =>
  part === undefined || part === "" ? 0 : Number(part);

/** "yes" or "no" when one of them is certain, else "unknown". */
const decide = (yes: boolean, no: boolean): Tri =>
  yes ? "yes" : no ? "no" : "unknown";

/**
 * mod_version's own reading of a version: up to three parts split at the
 * dots, the first starting with a digit, an empty part counting as 0.
 */
function readOperand(text: string): [number, number, number] | null {
  if (!/^\d/.test(text)) return null;
  const parts = text.split(".");
  if (parts.length > 3 || parts.some((part) => !/^\d*$/.test(part))) {
    return null;
  }
  return [partValue(parts[0]), partValue(parts[1]), partValue(parts[2])];
}

/**
 * Builds the target version. `option` is `LintOptions.serverVersion`; when
 * it is missing or cannot be read, the release line of `catalogVersion`
 * (the catalog's `httpdVersion`) is used, without a patch level.
 */
export function createServerVersion(
  option: string | undefined,
  catalogVersion: string,
): ServerVersion {
  const given = option === undefined ? null : parseVersion(option);
  const fallback = parseVersion(catalogVersion) ?? {
    major: 2,
    minor: 4,
    patch: null,
  };
  const { major, minor } = given ?? fallback;
  const patch = given ? given.patch : null;
  // The server is somewhere from `lowest` to `highest`.
  const lowest = patch ?? 0;
  const highest = patch ?? Number.POSITIVE_INFINITY;

  const against = (
    other: readonly [number, number, number],
    ownPatch: number,
  ): -1 | 0 | 1 =>
    sign(major - other[0]) ||
    sign(minor - other[1]) ||
    sign(ownPatch - other[2]);

  const compare = (operator: VersionOperator, operand: string): Tri => {
    if (operator === "~") {
      if (patch === null || operand.includes("[:")) return "unknown";
      try {
        return new RegExp(operand).test(`${major}.${minor}.${patch}`)
          ? "yes"
          : "no";
      } catch {
        return "unknown";
      }
    }
    const other = readOperand(operand);
    if (!other) return "unknown";
    const low = against(other, lowest);
    const high = against(other, highest);
    switch (operator) {
      case ">":
        return decide(low > 0, high <= 0);
      case ">=":
        return decide(low >= 0, high < 0);
      case "<":
        return decide(high < 0, low >= 0);
      case "<=":
        return decide(high <= 0, low > 0);
      default:
        return decide(low === 0 && high === 0, low > 0 || high < 0);
    }
  };

  const unread: IfVersionTest = {
    operator: null,
    negated: false,
    regex: false,
    operand: null,
    valid: true,
    result: "unknown",
  };

  const test = (words: readonly string[]): IfVersionTest => {
    const refused: IfVersionTest = { ...unread, valid: false };
    if (words.length === 0 || words.length > 2) return refused;
    const written = words.length === 1 ? "=" : words[0]!;
    let operand = words[words.length - 1]!;
    const negated = written.startsWith("!") && written.length > 1;
    const bare = negated ? written.slice(1) : written;
    const operator = bare === "==" ? "=" : bare;
    if (!/^(?:=|>|>=|<|<=|~)$/.test(operator)) return refused;
    let regex = operator === "~";
    if (operator === "=" && operand.startsWith("/")) {
      if (operand.length < 2 || !operand.endsWith("/")) return refused;
      operand = operand.slice(1, -1);
      regex = true;
    }
    const base = {
      operator: operator as VersionOperator,
      negated,
      regex,
      operand,
    };
    if (!regex && !readOperand(operand)) {
      return { ...base, valid: false, result: "unknown" };
    }
    const plain = compare(regex ? "~" : base.operator, operand);
    const result: Tri =
      plain === "unknown" || !negated ? plain : plain === "yes" ? "no" : "yes";
    return { ...base, valid: true, result };
  };

  const atLeast = (version: string): Tri => compare(">=", version.trim());

  return {
    text: patch === null ? `${major}.${minor}` : `${major}.${minor}.${patch}`,
    major,
    minor,
    patch,
    source: given ? "option" : "catalog",
    atLeast,
    before: (version) => compare("<", version.trim()),
    compare,
    test,
  };
}
