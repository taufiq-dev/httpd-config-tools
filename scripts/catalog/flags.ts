/**
 * The two sets of flags the httpd source uses to say where a directive may
 * stand: `req_override` in the command tables and the `NOT_IN_*` checks a
 * handler makes itself. The values are those of `include/http_config.h`.
 */
import type { AllowedPlaces } from "../../src/core/catalog.ts";

/** `req_override` bits. `OR_ALL` is the five `OR_*` classes together. */
export const OVERRIDE_BITS: Readonly<Record<string, number>> = {
  OR_NONE: 0,
  OR_LIMIT: 1,
  OR_OPTIONS: 2,
  OR_FILEINFO: 4,
  OR_AUTHCFG: 8,
  OR_INDEXES: 16,
  OR_UNSET: 32,
  ACCESS_CONF: 64,
  RSRC_CONF: 128,
  EXEC_ON_READ: 256,
  NONFATAL_OVERRIDE: 512,
  NONFATAL_UNKNOWN: 1024,
  PROXY_CONF: 2048,
  OR_ALL: 31,
};

/** The `AllowOverride` class that each `OR_*` bit stands for. */
const OVERRIDE_CLASSES: readonly (readonly [number, string])[] = [
  [8, "AuthConfig"],
  [4, "FileInfo"],
  [16, "Indexes"],
  [1, "Limit"],
  [2, "Options"],
];

/** The single `NOT_IN_*` bits, in the order the catalog lists them. */
const FORBIDDEN_ATOMS: readonly (readonly [string, number])[] = [
  ["NOT_IN_VIRTUALHOST", 0x01],
  ["NOT_IN_LIMIT", 0x02],
  ["NOT_IN_DIRECTORY", 0x04],
  ["NOT_IN_LOCATION", 0x08],
  ["NOT_IN_FILES", 0x10],
  ["NOT_IN_HTACCESS", 0x20],
  ["NOT_IN_PROXY", 0x40],
];

/** Every name `ap_check_cmd_context` is called with, combined names included. */
export const FORBIDDEN_BITS: Readonly<Record<string, number>> = {
  ...Object.fromEntries(FORBIDDEN_ATOMS),
  NOT_IN_DIR_LOC_FILE: 0x04 | 0x08 | 0x10,
  NOT_IN_DIR_CONTEXT: 0x02 | 0x04 | 0x08 | 0x10 | 0x40,
  GLOBAL_ONLY: 0x01 | 0x02 | 0x04 | 0x08 | 0x10 | 0x40,
};

export interface FlagValue {
  mask: number;
  /** Words in the expression that are no known flag. */
  unknown: string[];
}

/**
 * Works out a flag expression such as `RSRC_CONF|ACCESS_CONF`.
 * `aliases` holds the file's own names for flag expressions
 * (`#define DIR_CMD_PERMS OR_INDEXES`).
 */
export function evalFlags(
  expression: string,
  bits: Readonly<Record<string, number>>,
  aliases: ReadonlyMap<string, string> = new Map(),
  seen: ReadonlySet<string> = new Set(),
): FlagValue {
  const value: FlagValue = { mask: 0, unknown: [] };
  for (const token of expression.match(/[A-Za-z_]\w*|\d+|\S/g) ?? []) {
    if (token === "|" || token === "(" || token === ")") continue;
    const alias = aliases.get(token);
    if (Object.hasOwn(bits, token)) value.mask |= bits[token] ?? 0;
    else if (/^\d+$/.test(token)) value.mask |= Number(token);
    else if (alias !== undefined && !seen.has(token)) {
      const inner = evalFlags(alias, bits, aliases, new Set([...seen, token]));
      value.mask |= inner.mask;
      value.unknown.push(...inner.unknown);
    } else value.unknown.push(token);
  }
  return value;
}

/** Where a `req_override` mask lets a directive stand; the same rules as `show_overrides` in `server/config.c`. */
export function allowedPlaces(mask: number): AllowedPlaces {
  const has = (flag: string): boolean =>
    (mask & (OVERRIDE_BITS[flag] ?? 0)) !== 0;
  const classes = OVERRIDE_CLASSES.filter(([bit]) => (mask & bit) !== 0).map(
    ([, name]) => name,
  );
  const anyClass = classes.length > 0;
  return {
    // The top-level mask holds RSRC_CONF and these three classes only.
    serverLevel:
      has("RSRC_CONF") ||
      has("OR_OPTIONS") ||
      has("OR_FILEINFO") ||
      has("OR_INDEXES"),
    // The mask inside a directory section holds ACCESS_CONF and all five classes.
    directoryLevel: has("ACCESS_CONF") || anyClass,
    accessConf: has("ACCESS_CONF"),
    htaccess: anyClass,
    allowOverride:
      classes.length === OVERRIDE_CLASSES.length ? ["All"] : classes,
    proxyOnly: has("PROXY_CONF") && !has("ACCESS_CONF") && !anyClass,
    execOnRead: has("EXEC_ON_READ"),
  };
}

/** The single `NOT_IN_*` names a mask of handler checks holds. */
export function forbiddenNames(mask: number): string[] {
  return FORBIDDEN_ATOMS.filter(([, bit]) => (mask & bit) !== 0).map(
    ([name]) => name,
  );
}
