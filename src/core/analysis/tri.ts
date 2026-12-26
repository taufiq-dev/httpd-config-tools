/**
 * A fact about a configuration that may not be knowable from the text alone.
 * "unknown" is the honest answer when it depends on a template tag, on a file
 * that is not open, or on how the server was started.
 */
export type Tri = "yes" | "no" | "unknown";

export const fromBoolean = (value: boolean): Tri => (value ? "yes" : "no");

/** Both must hold: "no" wins, then "unknown". */
export function both(a: Tri, b: Tri): Tri {
  if (a === "no" || b === "no") return "no";
  if (a === "unknown" || b === "unknown") return "unknown";
  return "yes";
}

/** One is enough: "yes" wins, then "unknown". */
export function either(a: Tri, b: Tri): Tri {
  if (a === "yes" || b === "yes") return "yes";
  if (a === "unknown" || b === "unknown") return "unknown";
  return "no";
}

export function negate(value: Tri): Tri {
  if (value === "unknown") return "unknown";
  return value === "yes" ? "no" : "yes";
}
