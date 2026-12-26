/**
 * Expressions the server refuses: the condition of `<If>` and
 * `SetEnvIfExpr`, `Require expr`, `RewriteCond expr` and the `expr=` parts
 * of `Header`, `RequestHeader` and `CustomLog`.
 */
import {
  expressionFault,
  EXPR_FUNCTIONS,
  EXPR_VARIABLES,
  rawArgsRange,
  type ConfigModel,
  type ExprFault,
  type ExprMode,
} from "../analysis/index.ts";
import type { Argument, Directive, Range, Section } from "../ast.ts";
import { locate, uncertain } from "./rewrite.ts";
import { editDistance, loadsOutsideModule } from "./structure/names.ts";
import { refuses, unlessSkipped } from "./structure/shared.ts";
import type { Rule } from "./types.ts";

/** One expression of a line, and how to find a part of it in the file. */
interface Written {
  text: string;
  mode: ExprMode;
  place(start: number, end: number): Range;
  /** True when the expression has no quotes and other words follow it. */
  splits?: boolean;
}

const isFixed = (arg: Argument | null | undefined): arg is Argument =>
  arg != null && !arg.templated && arg.variables === undefined && arg.closed;

/** The words that join two parts of an expression, as the second argument of a line. */
const JOINS = /^(?:[=!]?[=~]|[<>]=?|!=|&&|\|\||-[a-z]{2,}|and|or|in)$/;

/** The expression at the end of an argument, after `skip` characters such as `expr=`. */
function inArgument(
  model: ConfigModel,
  arg: Argument | null | undefined,
  skip: number,
  mode: ExprMode,
): Written[] {
  if (!isFixed(arg)) return [];
  return [
    {
      text: arg.value.slice(skip),
      mode,
      place: (start, end) => model.rangeIn(arg, skip + start, skip + end),
    },
  ];
}

/** The expressions of one directive. */
function expressionsOf(model: ConfigModel, line: Directive): Written[] {
  switch (line.name.toLowerCase()) {
    case "setenvifexpr": {
      const [first, second] = line.args;
      return inArgument(model, first, 0, "condition").map((written) => ({
        ...written,
        splits: first!.quote === null && JOINS.test(second?.value ?? ""),
      }));
    }
    case "require": {
      const expression = model.require(line)?.expression ?? null;
      if (expression === null || !line.args.every(isFixed)) return [];
      const from = line.rawArgs.lastIndexOf(expression);
      return [
        {
          text: expression,
          mode: "condition",
          place: (start, end) =>
            rawArgsRange(line, from + start, from + end, model.document.text) ??
            line.argsRange,
        },
      ];
    }
    case "rewritecond": {
      const cond = model.rewriteCond(line);
      const arg = cond?.args[1];
      if (!cond?.isExpr || !arg || uncertain(cond, 1)) return [];
      return [
        {
          text: arg.value,
          mode: "condition",
          place: (start, end) => locate(model, line, arg, start, end).range,
        },
      ];
    }
    case "customlog":
    case "globallog": {
      const log = model.customLog(line);
      if (!log || log.exprCondition === null) return [];
      return inArgument(model, log.clause, 5, "condition");
    }
    default: {
      const header = model.headerLine(line);
      // An expression that is not in quotes falls into several words, and
      // the server then complains about their number.
      if (!header || header.action === null || line.args.length > 6) return [];
      return [
        ...(header.valueExpr === null
          ? []
          : inArgument(model, header.formatArg, 5, "string")),
        ...(header.exprCondition === null || header.clause !== line.args.at(-1)
          ? []
          : inArgument(model, header.clause, 5, "condition")),
      ];
    }
  }
}

/** The names of the list that are one or two letters away from `name`. */
function closest(name: string, names: Iterable<string>): string | null {
  const limit = name.length < 6 ? 1 : 2;
  let best: string | null = null;
  let distance = limit + 1;
  for (const candidate of names) {
    if (Math.abs(candidate.length - name.length) >= distance) continue;
    const found = editDistance(
      name.toLowerCase(),
      candidate.toLowerCase(),
      limit,
    );
    if (found < distance) {
      best = candidate;
      distance = found;
    }
  }
  return best;
}

/** What to write in place of a name the server does not have. */
function adviceForName({ kind, name }: NonNullable<ExprFault["unknown"]>): {
  advice: string;
  sure: boolean;
} {
  if (kind === "variable") {
    const slip = closest(name, EXPR_VARIABLES);
    if (slip) return { advice: `Did you mean %{${slip}}?`, sure: true };
    const header = /^HTTP_(.+)$/i.exec(name)?.[1];
    if (header) {
      const written = header
        .toLowerCase()
        .split("_")
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join("-");
      return {
        advice: `For the request header write %{HTTP:${written}}.`,
        sure: true,
      };
    }
    return {
      advice: `For an environment variable write %{reqenv:${name}}.`,
      sure: false,
    };
  }
  if (kind === "function") {
    const slip = closest(name, EXPR_FUNCTIONS);
    if (slip) return { advice: `Did you mean ${slip}?`, sure: true };
    return { advice: "Check the name in the manual.", sure: false };
  }
  if (kind === "list function") {
    return {
      advice: "The only one is PeerExtList. A list is {'a', 'b'}.",
      sure: false,
    };
  }
  return {
    advice: "Check the name in the manual. Capital letters matter.",
    sure: false,
  };
}

const invalidExpression: Rule = {
  meta: {
    id: "invalid-expression",
    severity: "error",
    description:
      "An expression, as in <If> or Require expr, has a mistake that makes the server refuse the line.",
    url: "https://httpd.apache.org/docs/2.4/expr.html",
  },
  check({ model, report }) {
    const outside = loadsOutsideModule(model);
    const examine = (node: Directive | Section, written: Written): void => {
      if (written.text.trim() === "") return;
      const fault = expressionFault(written.text, written.mode);
      if (!fault) return;
      const where = model.context(node);
      let { advice } = fault;
      let certain = true;
      if (fault.unknown) {
        // A module from elsewhere can add names of its own.
        if (outside) return;
        const found = adviceForName(fault.unknown);
        advice = found.advice;
        certain = found.sure || model.wholeConfig;
      } else if (written.splits) {
        advice = "Put the whole expression in quotes.";
      }
      report({
        at: written.place(fault.start, fault.end),
        severity: certain ? unlessSkipped("error", where.live) : "warning",
        message: `${fault.problem} ${refuses(where.fileKind, where.live)} ${advice}`,
      });
    };
    for (const section of model.sectionsNamed("If", "ElseIf")) {
      if (!model.context(section).checked || section.args.length !== 1) {
        continue;
      }
      for (const written of inArgument(
        model,
        section.args[0],
        0,
        "condition",
      )) {
        examine(section, written);
      }
    }
    for (const line of model.directives(
      "SetEnvIfExpr",
      "Require",
      "RewriteCond",
      "Header",
      "RequestHeader",
      "CustomLog",
      "GlobalLog",
    )) {
      if (!model.context(line).checked) continue;
      // Another rule reports a directive whose module is missing.
      if (model.modules.isAvailable(line.name) === "no") continue;
      for (const written of expressionsOf(model, line)) examine(line, written);
    }
  },
};

export const rules: Rule[] = [invalidExpression];
