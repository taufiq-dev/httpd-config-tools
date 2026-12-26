import type { ConfigModel } from "../analysis/index.ts";
import type { Directive, Document, Range, Section } from "../ast.ts";
import type { Catalog } from "../catalog.ts";
import type { Fix, Severity } from "../diagnostic.ts";
import type { LintOptions } from "../lint.ts";

export interface RuleMeta {
  /** Stable id in kebab-case. It is what users write to turn a rule off. */
  id: string;
  /** Severity when the user sets none. */
  severity: Severity;
  /** One sentence saying what the rule finds. */
  description: string;
  /** A page of the Apache manual that explains the behaviour. */
  url?: string;
}

export interface Report {
  /** A node (its name is underlined) or an exact range. */
  at: Directive | Section | Range;
  message: string;
  /** Overrides the rule's severity for this report, for example lower in a config fragment. */
  severity?: Severity;
  fixes?: Fix[];
}

export interface RuleContext {
  document: Document;
  catalog: Catalog;
  /** What the analysis layer worked out about the whole file. */
  model: ConfigModel;
  /**
   * The options as `lint()` was called with them, defaults not filled in.
   * Whether the file was read as a template is in `document.templates`, and
   * `serverAtLeast` answers questions about the server release.
   */
  options: LintOptions;
  report(report: Report): void;
}

export interface Rule {
  meta: RuleMeta;
  check(context: RuleContext): void;
}

const VERSION = /^\d+(?:\.\d+){0,3}$/;

const versionParts = (version: string): number[] =>
  version.split(".").map(Number);

/** True for a release number such as "2.4" or "2.4.41". */
export function isVersion(text: string): boolean {
  return VERSION.test(text);
}

/**
 * Compares two httpd release numbers such as "2.4.9" and "2.4.41": negative
 * when `a` is the older one, positive when it is the newer one, 0 when they
 * are the same. A part that is left out counts as 0.
 */
export function compareVersions(a: string, b: string): number {
  const left = versionParts(a);
  const right = versionParts(b);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] || 0) - (right[index] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The httpd release the file is written for, such as "2.4.41":
 * `LintOptions.serverVersion` when it is a release number, otherwise the
 * release the catalog was built from.
 */
export function serverVersionOf(
  context: Pick<RuleContext, "options" | "catalog">,
): string {
  const wanted = context.options.serverVersion;
  return wanted !== undefined && isVersion(wanted)
    ? wanted
    : context.catalog.httpdVersion;
}

/**
 * True when the release the file is written for is `version` or a later
 * one, as in `serverAtLeast(context, "2.4.26")`. A part the user left out
 * counts as new enough: with "2.4", every 2.4 release is taken as reached.
 * That way a rule about a newer feature stays silent when it cannot know.
 */
export function serverAtLeast(
  context: Pick<RuleContext, "options" | "catalog">,
  version: string,
): boolean {
  const have = versionParts(serverVersionOf(context));
  const need = versionParts(version);
  for (let index = 0; index < need.length; index++) {
    if (index >= have.length) return true;
    const difference = have[index]! - (need[index] || 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}
