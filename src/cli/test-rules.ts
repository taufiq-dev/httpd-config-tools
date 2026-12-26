/**
 * A tiny rule list for the tests of the command-line tool, so they do not
 * depend on the real rules. Each rule looks for one made-up directive name.
 * The tests hand the list to the program, which hands it to `lint()` as
 * `LintOptions.ruleList`.
 *
 * A fix is marked "safe" where a test wants `--fix` to apply it. The fixes
 * of `fix-by-hand` and one fix of `safe-or-by-hand` are not.
 */
import { walk, type Directive, type Range } from "../core/ast.ts";
import type { Rule, RuleContext } from "../core/rules/types.ts";

function named(context: RuleContext, name: string): Directive[] {
  return [...walk(context.document.nodes)].filter(
    (node): node is Directive =>
      node.type === "directive" && node.name.toLowerCase() === name,
  );
}

/** The whole line of a directive with its line feed, for a fix that removes the line. */
const lineOf = (node: Directive): Range => ({
  start: node.range.start,
  end: {
    line: node.range.end.line + 1,
    character: 0,
    offset: node.range.end.offset + 1,
  },
});

export const testRules: Rule[] = [
  {
    meta: {
      id: "no-foo",
      severity: "error",
      description: "Foo is used.",
    },
    check(context) {
      for (const node of named(context, "foo")) {
        context.report({
          at: node,
          message: "Foo is not allowed here. Use Bar.",
          fixes: [
            {
              title: "Write Bar",
              edits: [{ range: node.nameRange, newText: "Bar" }],
              applicability: "safe",
            },
          ],
        });
      }
    },
  },
  {
    meta: {
      id: "odd-baz",
      severity: "warning",
      description: "Baz is used.",
      url: "https://example.com/odd-baz",
    },
    check(context) {
      for (const node of named(context, "baz")) {
        context.report({ at: node, message: "Baz is odd." });
      }
    },
  },
  {
    meta: { id: "note-qux", severity: "information", description: "Qux." },
    check(context) {
      for (const node of named(context, "qux")) {
        context.report({ at: node, message: "Qux is worth a look." });
      }
    },
  },
  {
    meta: { id: "tip-quux", severity: "hint", description: "Quux." },
    check(context) {
      for (const node of named(context, "quux")) {
        context.report({ at: node, message: "Quux could be shorter." });
      }
    },
  },
  {
    meta: {
      id: "pick-one",
      severity: "warning",
      description: "Choice has two ways out.",
    },
    check(context) {
      for (const node of named(context, "choice")) {
        context.report({
          at: node,
          message: "Choice must become Left or Right.",
          fixes: ["Left", "Right"].map((word) => ({
            title: `Write ${word}`,
            edits: [{ range: node.nameRange, newText: word }],
            applicability: "safe",
          })),
        });
      }
    },
  },
  {
    meta: {
      id: "wide-section",
      severity: "warning",
      description: "A <Wide> section.",
    },
    check(context) {
      for (const node of walk(context.document.nodes)) {
        if (node.type === "section" && node.name === "Wide") {
          context.report({ at: node.range, message: "Wide: 50%, done\nnow." });
        }
      }
    },
  },
  {
    meta: {
      id: "crash-on-boom",
      severity: "error",
      description: "Throws when it sees Boom.",
    },
    check(context) {
      if (named(context, "boom").length > 0) throw new Error("boom");
    },
  },
  {
    meta: {
      id: "echo-options",
      severity: "information",
      description: "Reports the options it was run with.",
    },
    check(context) {
      const { options, catalog } = context;
      for (const node of named(context, "echo")) {
        context.report({
          at: node,
          // On several lines: a message is cut where it has one very
          // long word, and JSON on one line is such a word.
          message: JSON.stringify(
            {
              fileKind: options.fileKind,
              templates: options.templates,
              wholeConfig: options.wholeConfig,
              assumeModulesLoaded: options.assumeModulesLoaded,
              knownVariables: options.knownVariables,
              knownDefines: options.knownDefines,
              staticModules: options.staticModules,
              serverVersion: options.serverVersion,
              inlineConfig: options.inlineConfig,
              reportUnusedDisable: options.reportUnusedDisable,
              catalog: catalog.httpdVersion,
            },
            null,
            1,
          ),
        });
      }
    },
  },
  {
    meta: {
      id: "stubborn-fix",
      severity: "error",
      description: "Its fix does not remove the finding.",
    },
    check(context) {
      for (const node of named(context, "stubborn")) {
        context.report({
          at: node,
          message: "Stubborn stays.",
          fixes: [
            {
              title: "Add a comment",
              edits: [
                {
                  range: { start: node.range.start, end: node.range.start },
                  newText: "# tried\n",
                },
              ],
              applicability: "safe",
            },
          ],
        });
      }
    },
  },
  {
    meta: {
      id: "no-mark",
      severity: "error",
      description: "The text starts with a byte-order mark.",
    },
    check(context) {
      const { bom } = context.document;
      if (!bom) return;
      context.report({
        at: bom,
        message: "The file starts with a byte-order mark.",
        fixes: [
          {
            title: "Remove the mark",
            edits: [{ range: bom, newText: "" }],
            applicability: "safe",
          },
        ],
      });
    },
  },
  {
    meta: {
      id: "breaking-fix",
      severity: "warning",
      description: "Its fix opens a section and never closes it.",
    },
    check(context) {
      for (const node of named(context, "breaker")) {
        context.report({
          at: node,
          message: "Breaker should go.",
          fixes: [
            {
              title: "Open a section",
              edits: [{ range: node.range, newText: "<Open>" }],
              applicability: "safe",
            },
          ],
        });
      }
    },
  },
  {
    meta: {
      id: "no-twins",
      severity: "warning",
      description: "Twin is written more than once.",
    },
    check(context) {
      const twins = named(context, "twin");
      if (twins.length < 2) return;
      for (const node of twins) {
        context.report({
          at: node,
          message: "Twin is written more than once.",
          fixes: [
            {
              title: "Remove this line",
              edits: [{ range: lineOf(node), newText: "" }],
              applicability: "safe",
            },
          ],
        });
      }
    },
  },
  {
    meta: {
      id: "fix-by-hand",
      severity: "warning",
      description: "Careful has a fix that a person must choose.",
    },
    check(context) {
      for (const node of named(context, "careful")) {
        context.report({
          at: node,
          message: "Careful may be meant as Bold.",
          fixes: [
            // No applicability: a fix is for a person unless its rule says
            // that it is safe.
            {
              title: "Write Bold",
              edits: [{ range: node.nameRange, newText: "Bold" }],
            },
          ],
        });
      }
    },
  },
  {
    meta: {
      id: "safe-or-by-hand",
      severity: "warning",
      description: "Mixed has one safe fix and one for a person.",
    },
    check(context) {
      for (const node of named(context, "mixed")) {
        context.report({
          at: node,
          message: "Mixed should be Plain.",
          fixes: [
            {
              title: "Remove this line",
              edits: [{ range: lineOf(node), newText: "" }],
              applicability: "manual",
            },
            {
              title: "Write Plain",
              edits: [{ range: node.nameRange, newText: "Plain" }],
              applicability: "safe",
            },
          ],
        });
      }
    },
  },
];
