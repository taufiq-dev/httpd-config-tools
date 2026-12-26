import data from "../../data/catalog.json" with { type: "json" };
import { createCatalog, type Catalog, type CatalogData } from "./catalog.ts";

let cached: Catalog | undefined;

/**
 * The catalog shipped with the tool, built once and then reused.
 *
 * `data/catalog.json` is written by `scripts/build-catalog.ts` in the
 * `CatalogData` shape. The compiler reads its fixed words (`args`,
 * `contexts`) as plain strings, hence the cast; `catalog.test.ts` checks
 * that every value is one the types allow.
 */
export function defaultCatalog(): Catalog {
  cached ??= createCatalog(data as CatalogData);
  return cached;
}
