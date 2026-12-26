/**
 * The gate for text that is not Apache configuration at all: a JSON file, an
 * nginx or HAProxy config, a shell script, a README that was opened with this
 * language. Without it such a file gets one "unknown directive" finding per
 * line.
 *
 * `lint()` runs this rule before every other one. When it reports, its
 * finding is the only one: no other rule runs on the file.
 *
 * The test, in the order it is made:
 *
 * 1. A template is never judged. Its tags hide too much.
 * 2. A file with a NUL character is never judged. The parser reads little of
 *    such a file, and the NUL is the thing to report.
 * 3. One section the catalog knows (`<VirtualHost>`, `<IfModule>` ...) is
 *    proof enough of an Apache file.
 * 4. A file with fewer than `MIN_STATEMENTS` statements is too small to
 *    judge.
 * 5. Otherwise the statements that look like Apache's are counted. The file
 *    is reported when they are at most one in `FOREIGN_SHARE`.
 *
 * A statement looks like Apache's when its first word is a name in the
 * catalog, or has the form of a directive of a module from outside the
 * distribution (`SecRule`, `WSGIDaemonProcess`, `php_value`), and the line is
 * not written the way other formats write theirs: ending in `;`, `{` or `,`,
 * with `=` or `:` as its second word, or with the name in quotes. The last
 * part matters because nginx, HAProxy and INI files share words with Apache
 * (`listen 80;`, `user = www`, `timeout connect 5s`).
 *
 * The two numbers were chosen by measuring the share of such statements in
 * texts of eight statements or more. In the files of the corpus, the
 * snippets of the rule fixtures and the sample configuration of the server
 * it was 100 %, and 52 % in the lowest case: a template read with templates
 * switched off. In the texts of `test/not-apache/` it was 19 % or less. The
 * limit of 25 % lies in the gap, on the side of the foreign texts, because a
 * false alarm here hides every other finding. `test/not-apache.test.ts` keeps
 * both sides in check.
 *
 * What it does not catch: a format whose lines look like module directives,
 * such as `sshd_config` (`PermitRootLogin no`). That file still gets the
 * findings it got before.
 */
import { walk, type Directive, type Document, type Section } from "../ast.ts";
import type { Catalog } from "../catalog.ts";
import type { Rule } from "./types.ts";

export const NOT_APACHE_CONFIG = "not-apache-config";

/** A file with fewer statements than this is too small to judge. */
export const MIN_STATEMENTS = 8;

/** The file is reported when at most one statement in this many looks like Apache's. */
export const FOREIGN_SHARE = 4;

export interface ApacheLikeness {
  /** Directives and section tags, at every depth. */
  statements: number;
  /** How many of them look like Apache's. */
  apacheLike: number;
  /** True when one section has a name the catalog knows as a section. */
  knownSection: boolean;
}

const DOUBLE_QUOTE = 34;
const SINGLE_QUOTE = 39;
const COMMA = 44;
const SEMICOLON = 59;
const OPEN_BRACE = 123;

/**
 * The form of a directive name of a module from outside the distribution:
 * letters, digits and underscores, starting with a capital, with a second
 * capital and a small letter somewhere (`SecRule`, `WSGIScriptAlias`,
 * `QS_SrvMaxConn`). `FROM`, `The` and `listen` do not have it.
 */
const CAMEL_CASE = /^[A-Z](?=\w*[a-z])\w*[A-Z]\w*$/;

/** Directives of well-known outside modules that are written in lower case. */
const LOWER_CASE_OUTSIDE = /^(?:php\d*|suphp|lsapi|mod_gzip)_\w+$/i;

/** True when the line is written the way nginx, JSON, INI and the like write theirs. */
function writtenLikeAnotherFormat(
  text: string,
  node: Directive | Section,
): boolean {
  const first = text.charCodeAt(node.nameRange.start.offset);
  if (first === DOUBLE_QUOTE || first === SINGLE_QUOTE) return true;
  const second = node.args[0]?.raw;
  if (second === "=" || second === ":") return true;
  const end = node.type === "section" ? node.openRange.end : node.range.end;
  const last = text.charCodeAt(end.offset - 1);
  return last === SEMICOLON || last === OPEN_BRACE || last === COMMA;
}

/** Counts what the gate judges a file by. */
export function measureApacheLikeness(
  document: Document,
  catalog: Catalog,
): ApacheLikeness {
  const result: ApacheLikeness = {
    statements: 0,
    apacheLike: 0,
    knownSection: false,
  };
  for (const node of walk(document.nodes)) {
    if (node.type !== "directive" && node.type !== "section") continue;
    result.statements++;
    if (
      node.type === "section" &&
      catalog.directive(node.name, true) !== undefined
    ) {
      result.knownSection = true;
    }
    const known =
      catalog.definitions(node.name).length > 0 ||
      CAMEL_CASE.test(node.name) ||
      LOWER_CASE_OUTSIDE.test(node.name);
    if (known && !writtenLikeAnotherFormat(document.text, node)) {
      result.apacheLike++;
    }
  }
  return result;
}

/** True when the counts say the file is not Apache configuration. */
export function isForeign(likeness: ApacheLikeness): boolean {
  return (
    !likeness.knownSection &&
    likeness.statements >= MIN_STATEMENTS &&
    likeness.apacheLike * FOREIGN_SHARE <= likeness.statements
  );
}

export const notApacheConfig: Rule = {
  meta: {
    id: NOT_APACHE_CONFIG,
    severity: "information",
    description:
      "The text does not look like an Apache configuration file, so no other check is run on it.",
  },
  check({ document, catalog, report }) {
    if (document.templates || document.nulCharacters) return;
    const likeness = measureApacheLikeness(document, catalog);
    if (!isForeign(likeness)) return;
    const { statements, apacheLike } = likeness;
    const count =
      apacheLike === 0
        ? `none of its ${statements} lines starts`
        : `only ${apacheLike} of its ${statements} lines ${apacheLike === 1 ? "starts" : "start"}`;
    const feed = document.text.indexOf("\n");
    let end = feed === -1 ? document.text.length : feed;
    if (end > 0 && document.text[end - 1] === "\r") end--;
    report({
      at: {
        start: { line: 0, character: 0, offset: 0 },
        end: { line: 0, character: end, offset: end },
      },
      message: `This does not look like an Apache configuration file: ${count} with a directive name. No other check was run. If the file is for Apache, switch the rule "${NOT_APACHE_CONFIG}" off.`,
    });
  },
};
