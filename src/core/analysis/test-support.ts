/** Helpers for the tests of this folder: a small hand-made catalog and node finders. */
import { walk, type Directive, type Document, type Section } from "../ast.ts";
import {
  createCatalog,
  type Catalog,
  type CatalogDirective,
  type CatalogModule,
} from "../catalog.ts";
import type { LintOptions } from "../lint.ts";
import { parse } from "../parser.ts";
import { analyze, type ConfigModel } from "./index.ts";

function module(
  name: string,
  identifier: string,
  sourceFile: string,
  builtIn = false,
): CatalogModule {
  return {
    name,
    identifier,
    sourceFile,
    status: null,
    description: "",
    docUrl: "",
    builtIn,
  };
}

function entry(
  name: string,
  moduleName: string,
  extra: Partial<CatalogDirective> = {},
): CatalogDirective {
  return {
    name,
    section: false,
    module: moduleName,
    description: "",
    syntax: name,
    default: null,
    contexts: ["server config"],
    override: [],
    status: null,
    compatibility: null,
    docUrl: "",
    args: null,
    allowed: null,
    forbidden: [],
    deprecated: null,
    conditional: false,
    ...extra,
  };
}

/** A catalog with a handful of modules and directives, enough for the tests. */
export function testCatalog(): Catalog {
  return createCatalog({
    httpdVersion: "2.4.0",
    modules: [
      module("core", "core_module", "core.c", true),
      module("mod_so", "so_module", "mod_so.c", true),
      module("mod_headers", "headers_module", "mod_headers.c"),
      module("mod_setenvif", "setenvif_module", "mod_setenvif.c"),
      module("mod_unique_id", "unique_id_module", "mod_unique_id.c"),
      module("mod_rewrite", "rewrite_module", "mod_rewrite.c"),
      module("mod_ssl", "ssl_module", "mod_ssl.c"),
      module("mod_cgi", "cgi_module", "mod_cgi.c"),
      module("mod_cgid", "cgid_module", "mod_cgid.c"),
      module("mod_ldap", "ldap_module", "util_ldap.c"),
      module("mod_lua", "lua_module", "mod_lua.c"),
      module("mod_md", "md_module", "mod_md.c"),
      module("event", "mpm_event_module", "event.c"),
      module("worker", "mpm_worker_module", "worker.c"),
      module("prefork", "mpm_prefork_module", "prefork.c"),
    ],
    directives: [
      entry("Options", "core"),
      entry("VirtualHost", "core", { section: true }),
      entry("Header", "mod_headers"),
      entry("SetEnvIf", "mod_setenvif"),
      entry("RewriteEngine", "mod_rewrite"),
      entry("ScriptLog", "mod_cgi"),
      entry("ScriptLog", "mod_cgid"),
      entry("ThreadsPerChild", "mpm_common"),
      entry("MaxSpareServers", "mpm_common"),
      entry("PidFile", "mpm_common"),
      entry("KeepAlive", "core", { providers: ["http_module"] }),
      entry("Listen", "mpm_common", {
        providers: [
          "mpm_event_module",
          "mpm_worker_module",
          "mpm_prefork_module",
        ],
      }),
      entry("MDomainSet", "mod_md", { section: true }),
      entry("LuaHookFixups", "mod_lua", { section: true, rawBody: true }),
    ],
  });
}

export interface Built {
  document: Document;
  model: ConfigModel;
  /** The nth (from 0) directive of that name in the file, ignoring case. */
  d(name: string, nth?: number): Directive;
  /** The nth section of that name. */
  s(name: string, nth?: number): Section;
}

/** Parses a config text and builds its model with the test catalog. */
export function build(text: string, options: LintOptions = {}): Built {
  const document = parse(text);
  const model = analyze(document, options.catalog ?? testCatalog(), options);
  const find = <T extends Directive | Section>(
    type: T["type"],
    name: string,
    nth: number,
  ): T => {
    let seen = 0;
    for (const node of walk(document.nodes)) {
      if (node.type !== type) continue;
      if (node.name.toLowerCase() !== name.toLowerCase()) continue;
      if (seen++ === nth) return node as T;
    }
    throw new Error(`no ${type} ${name} #${nth} in the test config`);
  };
  return {
    document,
    model,
    d: (name, nth = 0) => find<Directive>("directive", name, nth),
    s: (name, nth = 0) => find<Section>("section", name, nth),
  };
}

/** The lines of a config joined with newlines, so tests can list them one per array item. */
export const conf = (...lines: string[]): string => lines.join("\n") + "\n";
