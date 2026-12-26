/**
 * What the macros of mod_macro bring into the configuration.
 *
 * The server reads a `<Macro>` body only where a `Use` line stands, with
 * the parameters replaced as plain text. So the lines of a body are not
 * part of the model's lists of directives, setters and readers. This file
 * gives the facts a rule needs instead: for every `Use` line, which
 * variables the body would set there and which directives it holds.
 */
import type { Argument, Directive, Node, Section } from "../ast.ts";
import { OPAQUE_SETTERS } from "./env-data.ts";
import type { EnvSetterKind } from "./env.ts";
import { parseRewriteRule } from "./parsers/rewrite.ts";
import { parseSetEnvIf } from "./parsers/setenvif.ts";
import type { ScopeModel } from "./scope.ts";
import type { MacroSection, NodeContext } from "./sections.ts";
import type { Tri } from "./tri.ts";

/** A line of a macro body that sets or removes a request environment variable with a fixed name. */
export interface MacroSetter {
  /** The line in the `<Macro>` body. */
  directive: Directive;
  kind: EnvSetterKind;
  /** The variable name as written. */
  name: string;
  /** The name in lower case. */
  key: string;
  /** True when the line removes the variable. */
  unset: boolean;
}

export interface MacroUse {
  /** The `Use` line. */
  directive: Directive;
  /** The macro name as written; null when it is missing, a template tag or a `${NAME}`. */
  name: string | null;
  /**
   * The `<Macro>` the name stands for: the last one of that name above the
   * line (names ignore case). Null when this file has none; it may be
   * defined in another file.
   */
  macro: MacroSection | null;
  /**
   * The setters the body brings to the place of the `Use` line, those
   * whose variable name is written out. The bodies of macros that the
   * body uses itself are included.
   */
  setters: readonly MacroSetter[];
  /**
   * True when the body may set a variable whose name is not known here:
   * the body is not in this file, a setter line has a parameter, a
   * template tag or a `${NAME}` where the filled-in text can name a
   * variable, or the body holds an `Include`, a Lua or Perl block or a
   * line whose own name is a parameter.
   */
  opaque: boolean;
  /**
   * True when the body may bring a directive of any name: it is not in
   * this file, or it holds an `Include`, or a line whose name is built
   * from a parameter.
   */
  open: boolean;
  /** The lines of the body (and of the macros it uses) with one of the names, in body order. */
  lines(...names: string[]): readonly Directive[];
}

export interface MacroModel {
  /** Every `<Macro>` section of the file, in file order. */
  readonly definitions: readonly MacroSection[];
  /** Every `Use` line the server reads, in file order. */
  readonly uses: readonly MacroUse[];
  /** The facts of one `Use` line; undefined for other directives. */
  use(directive: Directive): MacroUse | undefined;
  /**
   * The `Use` lines whose body can apply to the requests `node` sees: the
   * line stands in the node's own section, in one around it, in one below
   * it, or in a section whose reach cannot be told. A line in another
   * virtual host or in a sibling `<Directory>` is left out. For a section
   * the place asked about is its body, unless `where` names another.
   */
  usesReaching(node: Node, where?: NodeContext): readonly MacroUse[];
  /**
   * Whether a macro used in the scope of `node` may set a request
   * environment variable:
   *
   * - "yes": a body that reaches the node has a setter that names it;
   * - "unknown": no body names it, but one is opaque (see `MacroUse.opaque`);
   * - "no": no `Use` line reaches the node, or none of the bodies can.
   *
   *     <Macro Site $name>
   *       SetEnvIf Host "^www\." is_www
   *     </Macro>
   *     Use Site example
   *     Header set X-Www 1 env=is_www    # maySetVariable(thisLine, "is_www") is "yes"
   *
   * For a section the place asked about is its body. Pass `where` to ask
   * about another place, such as the one an `<If>` itself stands in.
   */
  maySetVariable(node: Node, name: string, where?: NodeContext): Tri;
  /**
   * Whether a macro used in the scope of `node` may bring a directive with
   * one of the names: "yes" when a body has such a line, "unknown" when a
   * body is open (see `MacroUse.open`), else "no".
   */
  mayBring(node: Node, ...names: string[]): Tri;
  /** The body lines with one of the names that the `Use` lines reaching `node` bring. */
  linesBrought(node: Node, ...names: string[]): Directive[];
}

/** What one `<Macro>` body holds, read once. */
interface Body {
  setters: MacroSetter[];
  opaque: boolean;
  open: boolean;
  byName: Map<string, Directive[]>;
}

const UNKNOWN_BODY: Body = {
  setters: [],
  opaque: true,
  open: true,
  byName: new Map(),
};

const SETENVIF_FAMILY = new Set([
  "setenvif",
  "setenvifnocase",
  "setenvifexpr",
  "browsermatch",
  "browsermatchnocase",
]);

const OPAQUE = new Set(OPAQUE_SETTERS.map((name) => name.toLowerCase()));

const push = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

export function createMacroModel(
  scope: ScopeModel,
  definitions: readonly MacroSection[],
): MacroModel {
  const byName = new Map<string, MacroSection[]>();
  for (const definition of definitions) {
    if (definition.macroName === null) continue;
    // A macro in a section the server skips is never defined.
    if (scope.context(definition.section).live === "no") continue;
    push(byName, definition.macroName.toLowerCase(), definition);
  }

  /** The last definition of a name above an offset. */
  const defined = (name: string, before: number): MacroSection | null => {
    let found: MacroSection | null = null;
    for (const definition of byName.get(name.toLowerCase()) ?? []) {
      if (definition.section.range.start.offset >= before) break;
      found = definition;
    }
    return found;
  };

  const bodies = new Map<MacroSection, Body>();

  /**
   * Reads a body. `before` is the place of the outermost `Use` line: a
   * macro used inside the body must be defined above that line. `open`
   * holds the macros being read, so one that uses itself ends.
   */
  const read = (
    macro: MacroSection,
    before: number,
    open: Set<MacroSection>,
  ): Body => {
    const known = bodies.get(macro);
    if (known) return known;
    const body: Body = {
      setters: [],
      opaque: false,
      open: false,
      byName: new Map(),
    };
    const parameters = macro.parameters.filter((name) => name !== "");
    /** True when the server may read something else than the word shows. */
    const unsure = (argument: Argument | undefined): boolean =>
      argument !== undefined &&
      (argument.templated ||
        argument.variables !== undefined ||
        parameters.some((name) => argument.value.includes(name)));
    const nameUnsure = (node: Directive | Section): boolean =>
      node.nameVariables !== undefined ||
      node.name.includes("{{") ||
      parameters.some((name) => node.name.includes(name));

    const setter = (
      directive: Directive,
      kind: EnvSetterKind,
      name: string,
      unset: boolean,
    ): void => {
      if (name === "" || parameters.some((word) => name.includes(word))) return;
      if (name.includes("{{") || name.includes("${")) return;
      body.setters.push({
        directive,
        kind,
        name,
        key: name.toLowerCase(),
        unset,
      });
    };

    const readSetter = (directive: Directive, lower: string): void => {
      const { args } = directive;
      if (lower === "setenv") {
        // A value cannot add words: SetEnv takes two at most.
        if (unsure(args[0])) body.opaque = true;
        else if (args[0]) setter(directive, "SetEnv", args[0].value, false);
      } else if (lower === "passenv" || lower === "unsetenv") {
        if (args.some(unsure)) body.opaque = true;
        for (const argument of args) {
          if (unsure(argument)) continue;
          setter(
            directive,
            lower === "passenv" ? "PassEnv" : "UnsetEnv",
            argument.value,
            lower === "unsetenv",
          );
        }
      } else if (SETENVIF_FAMILY.has(lower)) {
        // Filled-in text with a space moves every word after it.
        if (args.some(unsure)) body.opaque = true;
        for (const variable of parseSetEnvIf(directive)?.variables ?? []) {
          if (unsure(variable.arg)) continue;
          setter(directive, "SetEnvIf", variable.name, variable.unset);
        }
      } else if (lower === "rewriterule") {
        // With three words written, only the flags can name a variable.
        const flagsUnsure =
          args.length >= 3 ? unsure(args[2]) : args.some(unsure);
        if (flagsUnsure) body.opaque = true;
        for (const change of parseRewriteRule(directive)?.env ?? []) {
          setter(directive, "RewriteRule", change.name, change.unset);
        }
      }
    };

    const merge = (other: Body): void => {
      body.setters.push(...other.setters);
      body.opaque ||= other.opaque;
      body.open ||= other.open;
      for (const [name, lines] of other.byName) {
        for (const line of lines) push(body.byName, name, line);
      }
    };

    const pending: Node[] = macro.section.children.toReversed();
    for (let node = pending.pop(); node; node = pending.pop()) {
      if (node.type === "section") {
        if (nameUnsure(node)) {
          body.open = true;
          body.opaque = true;
        }
        if (scope.section(node).kind === "raw") {
          // A Lua or Perl block can set any variable.
          body.opaque = true;
          continue;
        }
        for (let i = node.children.length - 1; i >= 0; i--) {
          pending.push(node.children[i]!);
        }
        continue;
      }
      if (node.type !== "directive") continue;
      const lower = node.name.toLowerCase();
      push(body.byName, lower, node);
      if (nameUnsure(node)) {
        body.open = true;
        body.opaque = true;
        continue;
      }
      if (lower === "include" || lower === "includeoptional") {
        body.open = true;
        body.opaque = true;
      } else if (lower === "use") {
        const word = node.args[0];
        const inner =
          word && !unsure(word) ? defined(word.value, before) : null;
        if (!inner || open.has(inner)) {
          body.open = true;
          body.opaque = true;
        } else {
          merge(read(inner, before, new Set(open).add(inner)));
        }
      } else if (OPAQUE.has(lower)) {
        body.opaque = true;
      } else {
        readSetter(node, lower);
      }
    }
    // What a body holds can depend on the macros defined when it is used,
    // so only a body that uses no other macro is kept.
    if (!body.byName.has("use")) bodies.set(macro, body);
    return body;
  };

  const describe = (directive: Directive): MacroUse => {
    const word = directive.args[0];
    const name =
      word && !word.templated && word.variables === undefined
        ? word.value
        : null;
    const offset = directive.range.start.offset;
    const macro = name === null ? null : defined(name, offset);
    const body = macro ? read(macro, offset, new Set([macro])) : UNKNOWN_BODY;
    return {
      directive,
      name,
      macro,
      setters: body.setters,
      opaque: body.opaque,
      open: body.open,
      lines(...names) {
        const found = names.flatMap(
          (wanted) => body.byName.get(wanted.toLowerCase()) ?? [],
        );
        return names.length > 1
          ? found.toSorted(
              (a, b) => a.range.start.offset - b.range.start.offset,
            )
          : found;
      },
    };
  };

  let all: MacroUse[] | undefined;
  let byDirective: Map<Directive, MacroUse> | undefined;
  const uses = (): MacroUse[] => {
    if (!all) {
      all = scope.directives("Use").map(describe);
      byDirective = new Map(all.map((use) => [use.directive, use]));
    }
    return all;
  };

  const place = (node: Node): NodeContext =>
    node.type === "section" ? scope.inside(node) : scope.context(node);

  const reaching = new Map<NodeContext, MacroUse[]>();
  const usesReaching = (
    node: Node,
    where: NodeContext = place(node),
  ): readonly MacroUse[] => {
    let found = reaching.get(where);
    if (!found) {
      // A line in another virtual host or in a directory beside the place
      // never reaches it, so those are not looked at.
      uses();
      const lines = [
        ...scope.directivesNear(where, null, "Use"),
        ...(where.virtualHost
          ? scope.directivesNear(where, where.virtualHost, "Use")
          : []),
      ];
      found = lines
        .filter((line) => {
          const relation = scope.relateContexts(scope.context(line), where);
          return relation !== "sibling" && relation !== "other-virtual-host";
        })
        .toSorted((a, b) => a.range.start.offset - b.range.start.offset)
        .map((line) => byDirective!.get(line)!);
      reaching.set(where, found);
    }
    return found;
  };

  return {
    definitions,
    get uses() {
      return uses();
    },
    use(directive) {
      uses();
      return byDirective!.get(directive);
    },
    usesReaching,
    maySetVariable(node, name, where) {
      const key = name.toLowerCase();
      let answer: Tri = "no";
      for (const use of usesReaching(node, where)) {
        if (use.setters.some((setter) => setter.key === key && !setter.unset)) {
          return "yes";
        }
        if (use.opaque) answer = "unknown";
      }
      return answer;
    },
    mayBring(node, ...names) {
      let answer: Tri = "no";
      for (const use of usesReaching(node)) {
        if (use.lines(...names).length > 0) return "yes";
        if (use.open) answer = "unknown";
      }
      return answer;
    },
    linesBrought(node, ...names) {
      return usesReaching(node).flatMap((use) => use.lines(...names));
    },
  };
}
