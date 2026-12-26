/**
 * Access control: `<Limit>`, the old `Order`/`Allow`/`Deny` lines next to
 * `Require`, and `Require` lines that cannot do what they were written for.
 */
import type { ConfigModel, NodeContext } from "../analysis/index.ts";
import type {
  Argument,
  Directive,
  Document,
  Node,
  Position,
  Range,
  Section,
} from "../ast.ts";
import { nameIs } from "../ast.ts";
import type { Fix, Severity, TextEdit } from "../diagnostic.ts";
import type { Rule } from "./types.ts";

const LIMIT_URL = "https://httpd.apache.org/docs/2.4/mod/core.html#limit";

/** The directives of mod_access_compat. */
const OLD_ACCESS = ["Order", "Allow", "Deny", "Satisfy"];
/** The same without `Satisfy`, which sets no rule of its own. */
const OLD_RULES = ["Order", "Allow", "Deny"];
/** The directives that honour the method list of `<Limit>`. `AuthType` and `AuthName` do not. */
const METHOD_LIMITED = ["Require", ...OLD_ACCESS];

/** True when the final value of an argument is known. */
const isKnown = (arg: Argument | null | undefined): arg is Argument =>
  arg != null && !arg.templated && arg.variables === undefined;

/** The value of an argument in lower case; null when it is missing or not final. */
const lowerValue = (arg: Argument | undefined): string | null =>
  isKnown(arg) ? arg.value.toLowerCase() : null;

/** A section's opening tag as the user wrote it, on one line. */
const tagOf = (section: Section): string => {
  const args = section.rawArgs.trim().replace(/\s+/g, " ");
  return args === "" ? `<${section.name}>` : `<${section.name} ${args}>`;
};

/** A directive as the user wrote it, on one line. */
const lineOf = (directive: Directive): string =>
  `${directive.name} ${directive.rawArgs.trim().replace(/\s+/g, " ")}`.trim();

const lineNumber = (node: Directive | Section): number =>
  node.range.start.line + 1;

/** "Order", "Order and Allow", "Order, Allow and Deny". */
function listWords(words: readonly string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/**
 * True when the server reads `node` every time it reads `other`: no
 * conditional section that may be skipped stands around `node` alone.
 */
export function readWith(model: ConfigModel, node: Node, other: Node): boolean {
  const where = model.context(node);
  if (where.live === "yes") return true;
  const shared = model.context(other).conditionals;
  return where.conditionals.every(
    (conditional) =>
      conditional.state === "yes" ||
      shared.some((around) => around.section === conditional.section),
  );
}

/** Runs `make` the first time the value is asked for, then keeps it. */
export function once<T>(make: () => T): () => T {
  let value: { made: T } | undefined;
  return () => (value ??= { made: make() }).made;
}

/**
 * Every fix of this file is one a person has to choose, because each one
 * changes who gets in. A method name put right in `<Limit>` makes the rules
 * of the section apply to requests they did not apply to before: a folder
 * that was served is then refused, or one that was closed is opened. In
 * `<LimitExcept>` it takes the method out of the section's rules. The other
 * fixes remove or replace access rules.
 */
const MANUAL = "manual" as const;

const push = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

// limit-leaves-methods-open

const limitLeavesMethodsOpen: Rule = {
  meta: {
    id: "limit-leaves-methods-open",
    severity: "warning",
    description:
      "An access rule is inside <Limit>, so it only applies to the listed methods.",
    url: LIMIT_URL,
  },
  check({ model, report }) {
    // A rule of the same section that is not tied to a method list also
    // covers the methods the <Limit> leaves out. Satisfy is no rule: it only
    // says how the rules are combined.
    const coveredScopes = new Set<Section | null>();
    const limits = new Map<Section, Section | null>();
    for (const directive of model.directives(...METHOD_LIMITED)) {
      const where = model.context(directive);
      if (where.limit === null || where.limit.except) {
        if (!nameIs(directive, "Satisfy")) coveredScopes.add(where.scope);
      } else if (!limits.has(where.limit.section)) {
        limits.set(where.limit.section, where.scope);
      }
    }
    for (const [section, scope] of limits) {
      if (coveredScopes.has(scope)) continue;
      report({
        at: section,
        message:
          `Inside ${tagOf(section)} the access rules apply only to the listed methods, and every other method is left open. ` +
          "Use <LimitExcept>, or remove the <Limit>.",
      });
    }
  },
};

// limit-method-spelling

const STANDARD_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "DELETE",
  "CONNECT",
  "OPTIONS",
  "PATCH",
  "PROPFIND",
  "PROPPATCH",
  "MKCOL",
  "COPY",
  "MOVE",
  "LOCK",
  "UNLOCK",
  "HEAD",
  "TRACE",
]);

const TRACE_HINT =
  'TRACE cannot be limited with <Limit>, so leave it out and use "TraceEnable off".';

/** A standard method in the upper case httpd knows it by; any other name as written. */
function inStandardCase(name: string): string {
  const upper = name.toUpperCase();
  return STANDARD_METHODS.has(upper) ? upper : name;
}

/** The same argument with another value, keeping the quotes the user wrote. */
function requote(arg: Argument, value: string): string {
  if (arg.quote === null) return value;
  return arg.quote + value + (arg.closed ? arg.quote : "");
}

const limitMethodSpelling: Rule = {
  meta: {
    id: "limit-method-spelling",
    severity: "error",
    description:
      "A method in <Limit> or <LimitExcept> is not in upper case, or the list uses commas, so it does not match the real method.",
    url: LIMIT_URL,
  },
  check({ model, report }) {
    for (const section of model.sectionsNamed("Limit", "LimitExcept")) {
      const info = model.section(section);
      if (info.kind !== "limit") continue;
      const tag = `<${section.name}>`;
      for (const arg of info.methods) {
        if (!isKnown(arg)) continue;
        if (arg.value.includes(",")) {
          const names = arg.value
            .split(/[,\s]+/)
            .filter((part) => part !== "")
            .map(inStandardCase);
          const read = `Methods are separated by spaces, so the server reads "${arg.value}" as one method of that name`;
          if (names.length === 0) {
            // Nothing is left to write in its place.
            report({ at: arg.range, message: `${read}. Remove it.` });
            continue;
          }
          // <Limit GET TRACE> does not load, so the split must not create it.
          const makesTrace = !info.except && names.includes("TRACE");
          const listed = listWords(names);
          const effect = info.except
            ? `and this ${tag} does not exempt ${listed}.`
            : `and this ${tag} does not restrict ${listed}.`;
          report({
            at: arg.range,
            message:
              `${read} ${effect} ` +
              (makesTrace
                ? TRACE_HINT
                : names.length === 1
                  ? "Remove the comma."
                  : "Write them with spaces between."),
            fixes: makesTrace
              ? []
              : [
                  {
                    title: "Separate the methods with spaces",
                    edits: [{ range: arg.range, newText: names.join(" ") }],
                    // The rules of the section start to apply to these methods.
                    applicability: MANUAL,
                  },
                ],
          });
          continue;
        }
        const upper = arg.value.toUpperCase();
        if (arg.value === upper || !STANDARD_METHODS.has(upper)) continue;
        if (upper === "TRACE" && !info.except) {
          report({
            at: arg.range,
            message: `Method names are case-sensitive: "${arg.value}" does not match TRACE requests. ${TRACE_HINT}`,
          });
          continue;
        }
        const effect = info.except
          ? `so they are restricted like every method this ${tag} does not list.`
          : `so this ${tag} does not restrict them.`;
        report({
          at: arg.range,
          message: `Method names are case-sensitive: "${arg.value}" does not match ${upper} requests, ${effect} Write ${upper}.`,
          fixes: [
            {
              title: `Replace with ${upper}`,
              edits: [{ range: arg.range, newText: requote(arg, upper) }],
              applicability: MANUAL,
            },
          ],
        });
      }
    }
  },
};

// access-compat-mixed-with-require

/**
 * The edit that removes a directive together with its line. Null when
 * something else stands on the line, so that nothing but the directive goes.
 */
function removeLine(document: Document, directive: Directive): TextEdit | null {
  const { text } = document;
  const { start, end } = directive.range;
  const lineStart = start.offset - start.character;
  if (text.slice(lineStart, start.offset).trim() !== "") return null;
  const newline = text.indexOf("\n", end.offset);
  const lineEnd = newline === -1 ? text.length : newline;
  if (text.slice(end.offset, lineEnd).trim() !== "") return null;
  const from: Position = {
    line: start.line,
    character: 0,
    offset: lineStart,
  };
  const to: Position =
    newline === -1
      ? {
          line: end.line,
          character: end.character + (lineEnd - end.offset),
          offset: lineEnd,
        }
      : { line: end.line + 1, character: 0, offset: newline + 1 };
  return { range: { start: from, end: to }, newText: "" };
}

/** True for `Order <value>`, ignoring case. */
const isOrder = (directive: Directive, value: string): boolean =>
  nameIs(directive, "Order") &&
  directive.args.length === 1 &&
  lowerValue(directive.args[0]) === value;

/** True for `Allow from all` or `Deny from all`. */
const isFromAll = (directive: Directive, name: string): boolean =>
  nameIs(directive, name) &&
  directive.args.length === 2 &&
  lowerValue(directive.args[0]) === "from" &&
  lowerValue(directive.args[1]) === "all";

/**
 * True for `Allow from none`, an old way to write "let nobody in": no
 * client has the host name "none".
 */
const isFromNone = (directive: Directive): boolean =>
  directive.args.length === 2 &&
  lowerValue(directive.args[0]) === "from" &&
  lowerValue(directive.args[1]) === "none";

/** The two lines when the section's old rules are exactly `Order <order>` and `<verb> from all`. */
function exactPair(
  old: readonly Directive[],
  order: string,
  verb: string,
): [Directive, Directive] | null {
  if (old.length !== 2) return null;
  const [first, second] = old as [Directive, Directive];
  const matches =
    (isOrder(first, order) && isFromAll(second, verb)) ||
    (isFromAll(first, verb) && isOrder(second, order));
  return matches ? [first, second] : null;
}

/** What a fix needs to know about the place of the old rules. */
interface MixFacts {
  model: ConfigModel;
  document: Document;
  /** The old rules of the section, in file order. */
  old: readonly Directive[];
  /** True when the section has `Require` lines of its own. */
  ownRequire: boolean;
  /** True when a `Satisfy` line may apply to the section. */
  satisfy: boolean;
  /** The lines with any of the names that the server reads or may read, by section. */
  linesBySection(names: readonly string[]): Map<Section | null, Directive[]>;
}

/** True when the lines stand directly in their section, where a fix can rewrite them safely. */
const standPlain = (model: ConfigModel, old: readonly Directive[]): boolean =>
  old.every((directive) => {
    const where = model.context(directive);
    return where.limit === null && where.conditionals.length === 0;
  });

/** True when the file is the whole configuration and nothing is pulled in from elsewhere. */
const fullyVisible = (model: ConfigModel): boolean =>
  model.fileKind === "server" &&
  model.wholeConfig &&
  model.directives("Use", "AuthMerging").length === 0;

/**
 * `Order allow,deny` with `Allow from all` lets every request pass, so next
 * to the section's own `Require` lines the two can go, when no other old
 * rule would take their place. They stay when the `Require` is inherited:
 * the section then most likely needs a `Require` of its own, which is the
 * user's call.
 */
function removeAllowAllFix(facts: MixFacts): Fix | null {
  const { model, document, old } = facts;
  const pair = exactPair(old, "allow,deny", "Allow");
  if (!pair || !facts.ownRequire || facts.satisfy) return null;
  if (!standPlain(model, old)) return null;
  if (!fullyVisible(model)) return null;
  // Without these lines the section inherits the old rules of a section
  // around it. There must be none, and no third line in the section itself.
  const here = model.context(pair[0]).scope;
  for (const [scope, lines] of facts.linesBySection(OLD_RULES)) {
    if (scope === here) {
      if (lines.length !== 2) return null;
      continue;
    }
    const relation = model.scopeRelation(lines[0]!, pair[0]);
    if (relation === "enclosing" || relation === "same") return null;
    if (relation === "unknown") return null;
  }
  const edits = pair.map((directive) => removeLine(document, directive));
  if (edits.some((edit) => edit === null)) return null;
  return {
    title: `Remove the ${listWords(pair.map((d) => d.name))} lines`,
    edits: edits as TextEdit[],
    // Access rules are never rewritten without asking.
    applicability: MANUAL,
  };
}

/**
 * `Order deny,allow` with `Deny from all` refuses every request, and so
 * does `Require all denied`, as long as no section inside this one has
 * access rules of its own that would then be read differently.
 */
function requireAllDeniedFix(facts: MixFacts): Fix | null {
  const { model, document, old } = facts;
  const pair = exactPair(old, "deny,allow", "Deny");
  if (!pair || facts.ownRequire || facts.satisfy) return null;
  if (!standPlain(model, old) || !fullyVisible(model)) return null;
  const [first, second] = pair;
  const here = model.context(first).scope;
  for (const [scope, lines] of facts.linesBySection(METHOD_LIMITED)) {
    if (scope === here) {
      // A third line, such as an Allow in a section that may be skipped,
      // would be read next to the new Require.
      if (lines.length !== 2) return null;
      continue;
    }
    const other = lines[0]!;
    const relation = model.scopeRelation(first, other);
    const apart =
      relation === "enclosed" ||
      relation === "sibling" ||
      // A main-server section also applies inside a virtual host.
      (relation === "other-virtual-host" &&
        model.context(other).virtualHost !== null);
    if (!apart) return null;
  }
  const removal = removeLine(document, second);
  if (removal === null || removeLine(document, first) === null) return null;
  return {
    title: 'Replace the two lines with "Require all denied"',
    edits: [{ range: first.range, newText: "Require all denied" }, removal],
    applicability: MANUAL,
  };
}

/** True for a `Require` line that lets every request in anyway, so nothing is lost when it is not checked. */
function grantsAll(model: ConfigModel, directive: Directive): boolean {
  const line = model.require(directive);
  return (
    line !== null &&
    !line.negated &&
    line.provider === "all" &&
    lowerValue(line.args[0]) === "granted"
  );
}

const accessCompatMixedWithRequire: Rule = {
  meta: {
    id: "access-compat-mixed-with-require",
    severity: "warning",
    description:
      "Order, Allow, Deny or Satisfy are used together with Require, and the two sets of rules are combined in a way that is easy to get wrong.",
    url: "https://httpd.apache.org/docs/2.4/upgrading.html#access",
  },
  check({ model, document, report }) {
    // Without the module the old lines do not load at all.
    if (model.modules.isLoaded("access_compat_module") === "no") return;
    // A line in a section that may be skipped is often one half of a
    // "2.2 or 2.4" pair, so only lines that are certainly read count.
    const certain = (directive: Directive): boolean =>
      model.context(directive).live === "yes";

    const { templates } = model;
    const partial = model.fileKind === "htaccess" || !model.wholeConfig;
    // Grouped once per list of names, however many sections ask.
    const grouped = new Map<
      readonly string[],
      Map<Section | null, Directive[]>
    >();
    const linesBySection: MixFacts["linesBySection"] = (names) => {
      let groups = grouped.get(names);
      if (!groups) {
        groups = new Map();
        for (const directive of model.directives(...names)) {
          push(groups, model.context(directive).scope, directive);
        }
        grouped.set(names, groups);
      }
      return groups;
    };
    const byScope = new Map<Section | null, Directive[]>();
    for (const directive of model.directives(...OLD_ACCESS)) {
      if (certain(directive)) {
        push(byScope, model.context(directive).scope, directive);
      }
    }

    /**
     * True when no `Order`, `Allow` or `Deny` line can apply at the node.
     * The old host check then passes every request.
     */
    const noOldRules = (node: Directive): boolean =>
      model.nearestInScope(node, ...OLD_RULES) === undefined &&
      model.directivesMaybeInScope(node, ...OLD_RULES).length === 0;

    for (const [scope, old] of byScope) {
      const first = old[0]!;
      // In a template the two kinds of rule count as mixed only when they
      // are rendered together.
      const mixesWith = (directive: Directive): boolean =>
        certain(directive) && !templates.separated(first, directive);
      const ownRequires = model
        .directivesOf(scope, "Require")
        .filter(mixesWith);
      const ownRequire = ownRequires.length > 0;
      const inScope = model.directivesInScope(first, "Require", "Satisfy");
      const inherited = ownRequire
        ? undefined
        : inScope.find(
            (entry) =>
              nameIs(entry.directive, "Require") && mixesWith(entry.directive),
          )?.directive;
      if (!ownRequire && !inherited) continue;

      const scoped = inScope.filter((entry) =>
        nameIs(entry.directive, "Satisfy"),
      );
      // The section's own line replaces one from a section around it, when
      // it is surely read and holds for every method.
      const own = scoped[0];
      const ownDecides =
        own !== undefined &&
        own.scope === scope &&
        certain(own.directive) &&
        lowerValue(own.directive.args[0]) !== null &&
        model.context(own.directive).limit === null;
      const satisfyLines = [
        ...(ownDecides ? [own] : scoped).map((entry) => entry.directive),
        ...model.directivesMaybeInScope(first, "Satisfy"),
      ];
      const satisfy = satisfyLines.length > 0;
      // "Satisfy All" is what httpd does without the line.
      const changesOutcome = satisfyLines.some(
        (directive) => lowerValue(directive.args[0]) !== "all",
      );
      const names = [
        ...new Set(old.filter((d) => !nameIs(d, "Satisfy")).map((d) => d.name)),
      ];
      // A lone "Satisfy All" next to Require changes nothing.
      if (names.length === 0 && !changesOutcome) continue;
      const oldLines = `the ${listWords(names)} lines`;
      // With "Satisfy Any" the old host check runs first, and a request
      // that passes it is let in with no look at the Require lines. Only a
      // line that is surely read with the rules, for every method, counts.
      const any =
        satisfy &&
        satisfyLines.every(
          (directive) =>
            lowerValue(directive.args[0]) === "any" &&
            mixesWith(directive) &&
            model.context(directive).limit === null,
        );
      // Nothing is lost when the lines that are skipped let everyone in anyway.
      const skipsARule = ownRequire
        ? ownRequires.some((directive) => !grantsAll(model, directive))
        : !grantsAll(model, inherited!);

      let message: string;
      let severity: Severity | undefined;
      if (any && names.length === 0 && skipsARule && noOldRules(first)) {
        // The old check has no line that refuses anyone, so it passes everyone.
        if (partial) {
          message =
            '"Satisfy Any" lets a request in as soon as the Order, Allow and Deny lines pass it, and this file has none that refuses anyone. The Require lines are then never checked, so remove the Satisfy line.';
        } else {
          message =
            '"Satisfy Any" lets every request in here, because no Order, Allow or Deny line refuses anyone. The Require lines are never checked, so remove the Satisfy line.';
          severity = "error";
        }
      } else if (any && names.length > 0) {
        message = `With "Satisfy Any", a request that passes ${oldLines} is let in and the Require lines are not checked. Use Require lines only, so the result is clear.`;
      } else if (changesOutcome && names.length === 0) {
        message =
          "Satisfy belongs to the old Order, Allow and Deny rules, and it changes how the server combines them with the Require lines here. Use Require lines only, so the result is clear.";
      } else if (changesOutcome) {
        // Which Satisfy line holds is not certain, so no outcome is promised.
        message = `Require is in use here together with ${oldLines}, and Satisfy changes how the server combines the two. Use Require lines only, so the result is clear.`;
      } else {
        message = inherited
          ? `"${lineOf(inherited)}" on line ${lineNumber(inherited)} still applies here, and the server checks it and ${oldLines} separately, so a request must pass both. Use Require lines only.`
          : `The server checks ${oldLines} and the Require lines separately here, and a request must pass both. Use Require lines only.`;
        // "Must pass both" surprises nobody in three cases, and the finding
        // is then a note. The Require lines let everyone in, so the old
        // lines decide alone. The old lines have no Allow, so both sets only
        // refuse. Or "Satisfy All" is written out, which asks for both.
        // What is left is an Allow line next to a Require that may refuse
        // the same request: the Allow does not open what it seems to.
        const opens = old.some(
          (directive) => nameIs(directive, "Allow") && !isFromNone(directive),
        );
        if (!skipsARule || !opens || satisfy) severity = "information";
      }

      const facts: MixFacts = {
        model,
        document,
        old,
        ownRequire,
        satisfy,
        linesBySection,
      };
      // What a template renders around the lines is not known.
      const fix =
        templates.marks.length > 0
          ? null
          : (removeAllowAllFix(facts) ?? requireAllDeniedFix(facts));
      report({
        at: first,
        message,
        ...(severity ? { severity } : {}),
        fixes: fix ? [fix] : [],
      });
    }

    // "Satisfy Any" also reaches the sections below the one it stands in. A
    // section there with nothing but Require lines is open to everyone when
    // no Order, Allow or Deny line refuses anyone.
    if (partial || model.directives("Satisfy").length === 0) return;
    const seen = new Set<Section | null>();
    for (const require of model.directives("Require")) {
      const where = model.context(require);
      // A section with old lines of its own is judged above.
      if (seen.has(where.scope) || byScope.has(where.scope)) continue;
      if (where.providerAlias || !certain(require)) continue;
      if (grantsAll(model, require)) continue;
      seen.add(where.scope);
      const nearest = model.nearestInScope(require, "Satisfy")?.directive;
      if (!nearest || lowerValue(nearest.args[0]) !== "any") continue;
      if (!certain(nearest) || model.context(nearest).limit !== null) continue;
      if (templates.separated(nearest, require)) continue;
      // A Satisfy line in a section that may also apply could set "All" again.
      if (model.directivesMaybeInScope(require, "Satisfy").length > 0) continue;
      if (!noOldRules(require)) continue;
      report({
        at: require,
        severity: "error",
        message: `"Satisfy Any" on line ${lineNumber(nearest)} also applies here, and no Order, Allow or Deny line refuses anyone, so the Require lines of this section are never checked. Remove that line, or add "Satisfy All" here.`,
      });
    }
  },
};

// require-all-granted-with-others

/** True when both nodes are read together: neither can be skipped without the other. */
function readTogether(a: NodeContext, b: NodeContext): boolean {
  if (a.live === "yes" && b.live === "yes") return true;
  return (
    a.conditionals.length === b.conditionals.length &&
    a.conditionals.every(
      (conditional, index) =>
        conditional.section === b.conditionals[index]!.section,
    )
  );
}

/**
 * The list of alternatives a node belongs to: a `<RequireAny>`, else the
 * `<Limit>` around it, else its section. Undefined inside a container where
 * the lines are not alternatives.
 */
function alternativesOf(where: NodeContext): Section | null | undefined {
  const container = where.requireContainers[0];
  if (container) {
    return container.which === "RequireAny" ? container.section : undefined;
  }
  // A provider alias holds the settings of one provider, not rules.
  if (where.providerAlias) return undefined;
  return where.limit ? where.limit.section : where.scope;
}

const requireAllGrantedWithOthers: Rule = {
  meta: {
    id: "require-all-granted-with-others",
    severity: "warning",
    description:
      '"Require all granted" stands next to other Require lines, which makes them pointless.',
    url: "https://httpd.apache.org/docs/2.4/mod/mod_authz_core.html#requireany",
  },
  check({ model, report }) {
    interface Alternatives {
      granted: Directive[];
      others: (Directive | Section)[];
    }
    const groups = new Map<Section | null, Alternatives>();
    const groupOf = (node: Directive | Section): Alternatives | undefined => {
      const key = alternativesOf(model.context(node));
      if (key === undefined) return undefined;
      let group = groups.get(key);
      if (!group) {
        group = { granted: [], others: [] };
        groups.set(key, group);
      }
      return group;
    };

    for (const directive of model.directives("Require")) {
      const line = model.require(directive);
      // A negated line never lets a request in by itself.
      if (!line || line.negated) continue;
      const group = groupOf(directive);
      if (!group) continue;
      const letsAllIn =
        line.provider === "all" && lowerValue(line.args[0]) === "granted";
      (letsAllIn ? group.granted : group.others).push(directive);
    }
    // A container next to the line is one more alternative.
    for (const section of model.sectionsNamed("RequireAll", "RequireAny")) {
      groupOf(section)?.others.push(section);
    }

    for (const [key, group] of groups) {
      const granted = group.granted.find((directive) => {
        const where = model.context(directive);
        return group.others.some(
          (other) =>
            readTogether(where, model.context(other)) &&
            !model.templates.separated(directive, other),
        );
      });
      if (!granted) continue;
      const line = model.require(granted)!;
      const at: Range = {
        start: line.providerArg!.range.start,
        end: line.args[0]!.range.end,
      };
      const why =
        key !== null && model.section(key).kind === "require"
          ? "One match is enough inside <RequireAny>"
          : "Require lines in one section are alternatives";
      report({
        at,
        message: `${why}, so "${lineOf(granted)}" lets every request in and the other conditions have no effect. Put them in <RequireAll>, or remove this line.`,
      });
    }
  },
};

// require-user-without-authtype

/**
 * Providers that fail without a logged-in user: each one was seen to answer
 * 500 (AH00027) on a server with no `AuthType`. `ldap-search` is not among
 * them: it needs no user and answers 403.
 */
const USER_PROVIDERS: ReadonlySet<string> = new Set([
  "valid-user",
  "user",
  "group",
  "dbm-group",
  "dbm-file-group",
  "dbd-group",
  "dbd-login",
  "dbd-logout",
  "file-owner",
  "file-group",
  "ldap-user",
  "ldap-group",
  "ldap-dn",
  "ldap-attribute",
  "ldap-filter",
]);

/**
 * Directives of modules that set the user name themselves, with no
 * `AuthType`: the certificate name of mod_ssl, a Lua or Perl hook, and the
 * ticket cookie of mod_auth_tkt.
 */
const SETS_USER_WITHOUT_AUTHTYPE = [
  "SSLUserName",
  "LuaHookCheckUserID",
  "PerlAuthenHandler",
  "TKTAuthLoginURL",
  "TKTAuthSecret",
];

/** True for `AuthType None`. A value that is not final counts as a real type. */
const isNone = (directive: Directive): boolean =>
  lowerValue(directive.args[0]) === "none";

const requireUserWithoutAuthType: Rule = {
  meta: {
    id: "require-user-without-authtype",
    // Every request for the section is answered 500, as with an https
    // backend that has no SSLProxyEngine. Where another file may bring the
    // AuthType, the finding is a note.
    severity: "error",
    description:
      "A Require asks for a logged-in user but no AuthType applies, so the server answers 500.",
    url: "https://httpd.apache.org/docs/2.4/mod/mod_authn_core.html#authtype",
  },
  check({ model, report }) {
    if (model.directives(...SETS_USER_WITHOUT_AUTHTYPE).length > 0) return;
    const { templates } = model;
    // A template line that is filled with text may bring the AuthType.
    if (templates.hasContentLine) return;

    // One line per section: the first that names such a provider.
    interface Candidate {
      directive: Directive;
      providerArg: Argument;
    }
    const candidates = new Map<Section | null, Candidate>();
    for (const directive of model.directives("Require")) {
      const line = model.require(directive);
      if (!line || line.negated || line.provider === null) continue;
      if (line.providerArg === null) continue;
      if (!USER_PROVIDERS.has(line.provider)) continue;
      const where = model.context(directive);
      if (where.providerAlias || candidates.has(where.scope)) continue;
      candidates.set(where.scope, {
        directive,
        providerArg: line.providerArg,
      });
    }

    for (const { directive, providerArg } of candidates.values()) {
      // AuthType is inherited, and the nearest line decides. A line that may
      // not be read with the Require decides nothing: a real type there may
      // apply, and "None" there may not.
      let mayApply = false;
      let switchedOff: Directive | null = null;
      let pulledIn = false;
      let decided = false;
      for (const entry of model.scope.eachInScope(
        directive,
        "AuthType",
        "Include",
        "IncludeOptional",
        "Use",
      )) {
        const other = entry.directive;
        if (!nameIs(other, "AuthType")) {
          // A file or a macro pulled into the section may bring an AuthType.
          // A macro whose body is in view and has none does not.
          const use = nameIs(other, "Use") ? model.macros.use(other) : null;
          const without =
            use != null && !use.open && use.lines("AuthType").length === 0;
          if (
            !without &&
            (entry.level === "section" || entry.level === "directory")
          ) {
            pulledIn = true;
          }
          continue;
        }
        if (decided) continue;
        if (!isNone(other)) {
          mayApply = true;
          decided = true;
        } else if (
          readWith(model, other, directive) &&
          !templates.separated(other, directive)
        ) {
          switchedOff = other;
          decided = true;
        }
      }
      if (mayApply || pulledIn) continue;
      // A <Location>, <Files> or <If> elsewhere may bring an AuthType for the same requests.
      const maybe = model.directivesMaybeInScope(directive, "AuthType");
      if (maybe.some((other) => !isNone(other))) continue;

      // A macro used elsewhere for these requests may bring an AuthType too.
      const viaMacro = model.macros.mayBring(directive, "AuthType") !== "no";
      const elsewhere =
        model.fileKind === "htaccess" || !model.wholeConfig || viaMacro;
      const byHtaccess =
        model.allowOverrideAt(directive).allows("authconfig") !== "no";
      const severity: Severity | undefined =
        elsewhere || byHtaccess ? "information" : undefined;

      const needs = `"${lineOf(directive)}" needs a logged-in user`;
      const outcome =
        "the server answers 500 (AH00027) and never asks for a password";
      let message: string;
      if (switchedOff) {
        message = `${needs}, but "${lineOf(switchedOff)}" on line ${lineNumber(switchedOff)} switches authentication off here, so ${outcome}. Set another AuthType here, or remove the Require line.`;
      } else if (elsewhere) {
        message = `${needs}, and without an AuthType ${outcome}. This file sets none, so add one unless another file does.`;
      } else if (byHtaccess) {
        message = `${needs}, and without an AuthType ${outcome}. None applies here, so add one unless a .htaccess file does.`;
      } else {
        message = `${needs}, but no AuthType applies here, so ${outcome}. Add AuthType and its settings to this section.`;
      }
      report({
        at: providerArg.range,
        message,
        ...(severity ? { severity } : {}),
      });
    }
  },
};

export const rules: Rule[] = [
  limitLeavesMethodsOpen,
  limitMethodSpelling,
  accessCompatMixedWithRequire,
  requireAllGrantedWithOthers,
  requireUserWithoutAuthType,
];
