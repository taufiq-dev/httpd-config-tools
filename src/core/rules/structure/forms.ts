/**
 * Values that must have a certain form, which no plain list of words can
 * say: the size of a cache in brackets, `header=20-40,MinRate=500`, an
 * internal rewrite map. Each check follows the directive's own code and was
 * tried with httpd 2.4.67. invalid-keyword reports what they find.
 */
import type { Argument } from "../../ast.ts";
import type { Severity } from "../../diagnostic.ts";
import { editDistance } from "./names.ts";
import { orList } from "./shared.ts";

/** A value the server refuses because of its form. */
export interface WrongForm {
  /** The index of the argument, and the part of its value that is wrong. */
  index: number;
  start: number;
  end: number;
  /** What is wrong, as one sentence. */
  what: string;
  /** What to do about it, as one sentence. */
  advice: string;
  /** The text to put in place of that part, when there is one reading only. */
  replacement?: string;
  /** True when a person has to agree to the replacement. */
  manual?: true;
  /** Default: "error". */
  severity?: Severity;
}

type FormCheck = (name: string, args: readonly Argument[]) => WrongForm | null;

/** Text that a build or deploy step fills in, such as `@SIZE@`. */
const PLACEHOLDER = /[@$%{}<>]/;

/** The word of the list that was meant: the same in another letter case, or one slip away. */
function near(word: string, words: readonly string[]): string | null {
  const lower = word.toLowerCase();
  const same = words.find((known) => known.toLowerCase() === lower);
  if (same) return same;
  if (lower.length < 3) return null;
  const close = words.filter(
    (known) => editDistance(lower, known.toLowerCase(), 1) <= 1,
  );
  return close.length === 1 ? close[0]! : null;
}

const wholeOf = (args: readonly Argument[], index: number) => ({
  index,
  start: 0,
  end: args[index]!.value.length,
});

/** A replacement and the advice to use it, or the other advice. */
const writeOr = (
  meant: string | null,
  otherwise: string,
): Pick<WrongForm, "advice" | "replacement"> =>
  meant === null
    ? { advice: otherwise }
    : { advice: `Write "${meant}".`, replacement: meant };

// RequestReadTimeout

const STAGES = ["header", "body", "handshake"];

/** A whole number as the server's C library reads it. */
const NUMBER = /^\s*\+?\d+$/;

/** What is wrong with `20-40,MinRate=500`, as the middle of a sentence, or null. */
function timeoutFault(value: string): string | null {
  const rateAt = value.toLowerCase().indexOf(",minrate=");
  if (rateAt === -1) {
    if (NUMBER.test(value)) return null;
    return /^\s*\+?\d+-\d+$/.test(value)
      ? `gives a range of seconds, which needs a rate after it, as in "${value},MinRate=500"`
      : 'is not a number of seconds, as in "20", or a range with a rate, as in "20-40,MinRate=500"';
  }
  const rate = value.slice(rateAt + ",minrate=".length);
  if (!NUMBER.test(rate) || Number(rate) === 0) {
    return "needs a whole number above 0 after MinRate=";
  }
  const times = value.slice(0, rateAt);
  const dash = times.indexOf("-");
  const first = dash === -1 ? times : times.slice(0, dash);
  const last = dash === -1 ? null : times.slice(dash + 1);
  if (!NUMBER.test(first) || (last !== null && !NUMBER.test(last))) {
    return 'needs a number of seconds, as in "20", or a range, as in "20-40", before the rate';
  }
  // A 0 as the second number means "no limit".
  if (last !== null && Number(last) !== 0 && Number(first) >= Number(last)) {
    return "gives a range whose second number is not larger than its first";
  }
  return null;
}

const requestReadTimeout: FormCheck = (name, args) => {
  for (const [index, { value }] of args.entries()) {
    if (PLACEHOLDER.test(value)) continue;
    const equals = value.indexOf("=");
    if (equals === -1) {
      return {
        ...wholeOf(args, index),
        what: `${name} takes settings such as header=20 or body=20,MinRate=500, and "${value}" has no "=".`,
        advice: "Write it in that form, with no spaces in it, or remove it.",
      };
    }
    const key = value.slice(0, equals);
    if (!STAGES.includes(key.toLowerCase())) {
      return {
        index,
        start: 0,
        end: equals,
        what: `${name} takes ${orList(STAGES)} before the "=", not "${key}".`,
        ...writeOr(near(key, STAGES), "Write one of these words."),
      };
    }
    const fault = timeoutFault(value.slice(equals + 1));
    if (fault !== null) {
      return {
        ...wholeOf(args, index),
        what: `"${value}" ${fault}.`,
        advice: "Correct the value.",
      };
    }
  }
  return null;
};

// TLS

// mod_ssl ignores letter case in the words that stand alone, such as
// builtin, and not in the ones before a ":".

const SEED_CONTEXTS = ["startup", "connect"];
const isContext = (word: string): boolean =>
  SEED_CONTEXTS.includes(word.toLowerCase());

const sslRandomSeed: FormCheck = (name, args) => {
  const [context, source, bytes] = args;
  if (!context || !source || PLACEHOLDER.test(context.value)) return null;
  if (!isContext(context.value)) {
    const swapped = isContext(source.value);
    return {
      ...wholeOf(args, 0),
      what: `${name} takes ${orList(SEED_CONTEXTS)} as its first word, not "${context.value}".`,
      ...writeOr(
        swapped ? null : near(context.value, SEED_CONTEXTS),
        swapped
          ? `Write "${name} ${source.value} ${context.value}".`
          : "Write one of these words before the source.",
      ),
    };
  }
  if (source.value.toLowerCase() !== "builtin" || !bytes) return null;
  return {
    ...wholeOf(args, 2),
    what: `${name} takes no number of bytes after "builtin".`,
    advice: `Remove "${bytes.value}".`,
  };
};

const sslPassPhraseDialog: FormCheck = (name, args) => {
  const value = args[0]?.value ?? "";
  if (value === "" || PLACEHOLDER.test(value)) return null;
  if (/^(?:builtin$|\|.)/is.test(value) || /^exec:./s.test(value)) return null;
  const what = `${name} takes builtin, exec: with the path of a program, or "|" with one, not "${value}".`;
  const colon = value.indexOf(":");
  if (colon !== -1 && colon < value.length - 1) {
    const prefix = value.slice(0, colon);
    const meant = near(prefix, ["exec"]);
    if (meant) {
      return {
        index: 0,
        start: 0,
        end: colon,
        what,
        advice: `Write "${meant}${value.slice(colon)}".`,
        replacement: meant,
      };
    }
  }
  return {
    ...wholeOf(args, 0),
    what,
    ...writeOr(
      near(value, ["builtin"]),
      value.startsWith("/")
        ? `Write "exec:${value}" to run this program.`
        : "Write one of these forms.",
    ),
  };
};

/** The kinds of cache the modules of the server bring. A module from outside may bring others. */
const CACHES = ["shmcb", "dbm", "memcache", "redis", "dc", "default"];
/** Names from before httpd 2.4 for a cache in shared memory. */
const OLD_CACHES = ["shm", "shmht"];
const NO_CACHE = ["none", "nonenotnull"];

/** What the server refuses in the part after `shmcb:`, as the middle of a sentence, or null. */
function shmcbFault(rest: string): string | null {
  const open = rest.lastIndexOf("(");
  if (open === -1) {
    return rest.endsWith(")") ? 'has a ")" with no "(" before it' : null;
  }
  if (!rest.endsWith(")")) return 'has no ")" at its end';
  const size = rest.slice(open + 1, -1);
  if (!/^\s*[+-]?\d+$/.test(size)) {
    return "needs a plain number of bytes in the brackets";
  }
  return Number(size) < 8192
    ? "asks for a cache of less than 8192 bytes, the least the server takes"
    : null;
}

/** The lines that name a cache as `kind:path(size)`. */
const sharedCache =
  (also: readonly string[]): FormCheck =>
  (name, args) => {
    const value = args[0]?.value ?? "";
    if (value === "" || PLACEHOLDER.test(value)) return null;
    if (also.includes(value.toLowerCase())) return null;
    const colon = value.indexOf(":");
    const kind = colon === -1 ? value : value.slice(0, colon);
    if (kind === "shmcb" || kind === "default") {
      const fault = colon === -1 ? null : shmcbFault(value.slice(colon + 1));
      if (fault === null) return null;
      return {
        ...wholeOf(args, 0),
        what: `"${value}" ${fault}.`,
        advice: `Write it as in "shmcb:logs/cache(512000)".`,
      };
    }
    if (CACHES.includes(kind)) return null;
    const at = { index: 0, start: 0, end: kind.length };
    if (/[/(]/.test(kind)) {
      return {
        ...at,
        what: `${name} takes the kind of cache first, and "${kind}" is none.`,
        advice: 'Write the kind and a ":" before the path, as in "shmcb:".',
      };
    }
    const meant = OLD_CACHES.includes(kind.toLowerCase())
      ? "shmcb"
      : near(
          kind,
          [...CACHES, ...(colon === -1 ? also : [])].filter(
            (known) =>
              known.length > 3 || known.toLowerCase() === kind.toLowerCase(),
          ),
        );
    // Any other name may come from a module this tool does not know.
    if (meant === null) return null;
    return {
      ...at,
      what: `No module of the server brings a kind of cache called "${kind}".`,
      ...writeOr(meant, ""),
    };
  };

// Icons

const iconInBrackets: FormCheck = (_name, args) => {
  const value = args[0]?.value ?? "";
  if (!value.startsWith("(") || value.includes(")")) return null;
  return {
    ...wholeOf(args, 0),
    what: `"${value}" starts with "(" and has no ")".`,
    advice:
      'Write the text and the icon as one word, as in "(TXT,/icons/text.gif)".',
  };
};

// RewriteMap

const INTERNAL_MAPS = ["tolower", "toupper", "escape", "unescape"];
const MAP_MEANT: Readonly<Record<string, string>> = {
  lower: "tolower",
  lowercase: "tolower",
  upper: "toupper",
  uppercase: "toupper",
};

const rewriteMap: FormCheck = (_name, args) => {
  const value = args[1]?.value ?? "";
  if (!/^int:/i.test(value) || PLACEHOLDER.test(value)) return null;
  const map = value.slice(4);
  if (INTERNAL_MAPS.includes(map)) return null;
  const lower = map.toLowerCase();
  const meant = Object.hasOwn(MAP_MEANT, lower)
    ? MAP_MEANT[lower]!
    : near(map, INTERNAL_MAPS);
  return {
    index: 1,
    start: 4,
    end: value.length,
    what: `The internal maps are ${orList(INTERNAL_MAPS)}, in lower case, and "${map}" is none of them.`,
    ...writeOr(
      meant,
      "Write one of these names, unless a module from outside the Apache distribution adds this one.",
    ),
    // A module can add a map of its own.
    ...(meant === null ? { severity: "warning" as const } : {}),
  };
};

// Dav

const DAV_MEANT: Readonly<Record<string, string>> = {
  yes: "On",
  true: "On",
  enable: "On",
  enabled: "On",
  "1": "On",
  no: "Off",
  none: "Off",
  false: "Off",
  disable: "Off",
  disabled: "Off",
  "0": "Off",
};

/** Any other word may be the name of a provider that a module brings. */
const dav: FormCheck = (name, args) => {
  const value = args[0]?.value ?? "";
  const lower = value.toLowerCase();
  if (!Object.hasOwn(DAV_MEANT, lower)) return null;
  return {
    ...wholeOf(args, 0),
    what: `${name} takes On, Off or the name of a provider, not "${value}".`,
    ...writeOr(DAV_MEANT[lower]!, ""),
    // On lets clients write to the folder.
    manual: true,
  };
};

/** The checks, by the name of the directive in lower case. */
const FORMS: Readonly<Record<string, FormCheck>> = {
  addicon: iconInBrackets,
  addiconbyencoding: iconInBrackets,
  addiconbytype: iconInBrackets,
  authncachesocache: sharedCache([]),
  dav,
  requestreadtimeout: requestReadTimeout,
  rewritemap: rewriteMap,
  sslpassphrasedialog: sslPassPhraseDialog,
  sslrandomseed: sslRandomSeed,
  sslsessioncache: sharedCache(NO_CACHE),
  sslstaplingcache: sharedCache([]),
};

/** The first value of a line that has a form its directive does not take. */
export function wrongForm(
  name: string,
  args: readonly Argument[],
): WrongForm | null {
  const lower = name.toLowerCase();
  return Object.hasOwn(FORMS, lower) ? FORMS[lower]!(name, args) : null;
}
