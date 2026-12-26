/**
 * The basic rules: what is wrong with a file before any deeper analysis.
 * They cover what `httpd -t` checks itself, done here without a server,
 * and the places where the server reads a line differently from how it
 * looks. The rules live in `structure/`, grouped by what they look at.
 */
import { argumentRules } from "./structure/arguments.ts";
import { nameRules } from "./structure/names.ts";
import { placementRules } from "./structure/placement.ts";
import { syntaxRules } from "./structure/syntax.ts";
import type { Rule } from "./types.ts";

export {
  mayStandAt,
  placeAnswer,
  type PlaceAnswer,
  type PlaceQuestion,
} from "./structure/placement.ts";

export const rules: Rule[] = [
  ...syntaxRules,
  ...nameRules,
  ...placementRules,
  ...argumentRules,
];
