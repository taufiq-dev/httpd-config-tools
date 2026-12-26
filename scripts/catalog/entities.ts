/**
 * The named entities the manual's XML may use.
 *
 * The module pages point at a DTD that pulls in the three XHTML 1.0 entity
 * sets and `style/version.ent`. The XHTML sets are not in the httpd
 * repository and the XML parser reads no outside file, so the names are
 * listed here and handed to the parser.
 */

/** The XHTML 1.0 Latin-1 set: code points 160 to 255, in order. */
const LATIN1_NAMES =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml".split(
    " ",
  );

/** The XHTML 1.0 "special" set and the part of the "symbol" set that prose uses. */
const OTHER_CODE_POINTS: Readonly<Record<string, number>> = {
  OElig: 0x152,
  oelig: 0x153,
  Scaron: 0x160,
  scaron: 0x161,
  Yuml: 0x178,
  circ: 0x2c6,
  tilde: 0x2dc,
  ensp: 0x2002,
  emsp: 0x2003,
  thinsp: 0x2009,
  zwnj: 0x200c,
  zwj: 0x200d,
  lrm: 0x200e,
  rlm: 0x200f,
  ndash: 0x2013,
  mdash: 0x2014,
  lsquo: 0x2018,
  rsquo: 0x2019,
  sbquo: 0x201a,
  ldquo: 0x201c,
  rdquo: 0x201d,
  bdquo: 0x201e,
  dagger: 0x2020,
  Dagger: 0x2021,
  permil: 0x2030,
  lsaquo: 0x2039,
  rsaquo: 0x203a,
  euro: 0x20ac,
  bull: 0x2022,
  hellip: 0x2026,
  prime: 0x2032,
  Prime: 0x2033,
  trade: 0x2122,
  larr: 0x2190,
  uarr: 0x2191,
  rarr: 0x2192,
  darr: 0x2193,
  harr: 0x2194,
  rArr: 0x21d2,
  hArr: 0x21d4,
  minus: 0x2212,
  le: 0x2264,
  ge: 0x2265,
  ne: 0x2260,
  infin: 0x221e,
  alpha: 0x3b1,
  beta: 0x3b2,
  gamma: 0x3b3,
  delta: 0x3b4,
  mu: 0x3bc,
  pi: 0x3c0,
};

/** The five names every XML parser knows without being told. */
const PREDEFINED = new Set(["lt", "gt", "amp", "quot", "apos"]);

/** Reads `<!ENTITY name "value">` declarations, as in `style/version.ent`. */
export function parseEntityDeclarations(text: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of text.matchAll(/<!ENTITY\s+([\w.-]+)\s+"([^"]*)"\s*>/g)) {
    const [, name, value] = match;
    if (name !== undefined && value !== undefined) found[name] = value;
  }
  return found;
}

/** Every entity the manual may use: the XHTML names plus the ones `version.ent` declares. */
export function buildEntities(versionEnt: string): Record<string, string> {
  const entities: Record<string, string> = {};
  LATIN1_NAMES.forEach((name, index) => {
    entities[name] = String.fromCodePoint(160 + index);
  });
  for (const [name, codePoint] of Object.entries(OTHER_CODE_POINTS)) {
    entities[name] = String.fromCodePoint(codePoint);
  }
  return { ...entities, ...parseEntityDeclarations(versionEnt) };
}

/**
 * The named entities a text refers to that are not in `entities`.
 * Used to say which name is missing when the XML parser stops on one.
 */
export function unknownEntities(
  text: string,
  entities: Readonly<Record<string, string>>,
): string[] {
  const unknown = new Set<string>();
  for (const match of text.matchAll(/&([A-Za-z_][\w.-]*);/g)) {
    const name = match[1];
    if (name === undefined || PREDEFINED.has(name)) continue;
    if (!Object.hasOwn(entities, name)) unknown.add(name);
  }
  return [...unknown];
}
