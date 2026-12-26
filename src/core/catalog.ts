/**
 * The directive catalog: what httpd 2.4 knows about every directive and
 * module, built from the Apache manual and the server's own command tables by
 * `scripts/build-catalog.ts` into `data/catalog.json`.
 *
 * This file holds the shapes and the lookup interface. Fields may be added;
 * existing ones keep their meaning.
 */

/** How the server counts a directive's arguments (`AP_INIT_*` in the httpd source). */
export type ArgsKind =
  | "RAW_ARGS"
  | "TAKE1"
  | "TAKE2"
  | "TAKE12"
  | "TAKE3"
  | "TAKE23"
  | "TAKE123"
  | "TAKE13"
  | "ITERATE"
  | "ITERATE2"
  | "FLAG"
  | "NO_ARGS"
  | "TAKE_ARGV";

/** The contexts the manual lists for a directive. */
export type ManualContext =
  | "server config"
  | "virtual host"
  | "directory"
  | ".htaccess"
  | "proxy section";

export interface CatalogModule {
  /** The manual's name: `mod_headers`, `core`, `event`. */
  name: string;
  /** The name `LoadModule` takes, such as `headers_module`; null when the manual gives none. */
  identifier: string | null;
  /** The C file `<IfModule>` matches, such as `mod_headers.c`. */
  sourceFile: string | null;
  status: string | null;
  description: string;
  docUrl: string;
  /** True for the modules that are part of every build and never need `LoadModule`. */
  builtIn: boolean;
}

/** Where the server's command table allows a directive. Null fields in `CatalogDirective` mean the table had no entry. */
export interface AllowedPlaces {
  /** Outside every `<Directory>`-like section (server config and `<VirtualHost>`). */
  serverLevel: boolean;
  /** Inside `<Directory>`, `<Location>`, `<Files>`, `<If>` and their variants. */
  directoryLevel: boolean;
  /**
   * True when the table itself names the directory sections of the server
   * config (`ACCESS_CONF`). False when `directoryLevel` is true only because
   * an `AllowOverride` class lets the directive in. The bodies of
   * `<AuthnProviderAlias>` and `<AuthzProviderAlias>` take a directive with
   * this flag or with the `AuthConfig` class, and no other.
   */
  accessConf: boolean;
  htaccess: boolean;
  /** The `AllowOverride` classes that permit it in `.htaccess`. */
  allowOverride: string[];
  /** Allowed only inside `<Proxy>` sections. */
  proxyOnly: boolean;
  /** Runs while the file is read (`Define`, `Include`, `LoadModule`, `<IfModule>` ...); the server does not check where it is placed. */
  execOnRead: boolean;
}

export interface CatalogDirective {
  /** The manual's spelling. Lookups ignore case. */
  name: string;
  /** True for a section such as `<Directory>`. */
  section: boolean;
  /** `CatalogModule.name` of the module that provides it. */
  module: string;
  description: string;
  syntax: string;
  default: string | null;
  contexts: ManualContext[];
  /** The manual's "Override" line, split into class names. */
  override: string[];
  status: string | null;
  compatibility: string | null;
  docUrl: string;
  /** Null when the directive was not found in the server's command tables. */
  args: ArgsKind | null;
  allowed: AllowedPlaces | null;
  /**
   * Placement checks the directive's own code makes whatever its arguments
   * are, as the source names them: `NOT_IN_VIRTUALHOST`, `NOT_IN_LIMIT`,
   * `NOT_IN_DIRECTORY`, `NOT_IN_LOCATION`, `NOT_IN_FILES`, `NOT_IN_HTACCESS`,
   * `NOT_IN_PROXY`. Checks made in a helper the handler calls are included
   * (`Alias`, `ProxyPass`); a check that only some builds compile is not.
   */
  forbidden: string[];
  /**
   * Set when the name still works but should not be used. The text is a
   * short note that says what happened to it and what to use instead, in
   * whole sentences: the manual's own note about the directive, else what
   * the manual's upgrading page says, else the server's own words.
   */
  deprecated: string | null;
  /** True when the name exists only in some builds (a compile-time condition or a platform module). */
  conditional: boolean;
  /**
   * The first paragraph of the manual's usage text as Markdown, for editor
   * hovers: whole sentences, as many as fit in about 400 characters and
   * always the first one. It always ends at the end of a sentence. Absent
   * when the manual has no such text.
   */
  summary?: string;
  /**
   * The `LoadModule` identifiers of the modules whose command tables define
   * the name, when that is not just the module named in `module`:
   * `http_module` for `KeepAlive`, each MPM for `Listen`. Absent when the
   * directive's own module is the only one. A module that had the name in
   * earlier releases only is in `earlierProviders`.
   */
  providers?: string[];
  /** The spelling in the server's command table, set when it differs from the manual's (`Timeout` for `TimeOut`). The server's own messages use it. */
  tableName?: string;
  /**
   * A test the directive's own code makes of the place it stands in, beyond
   * `forbidden`. A place has a path inside `<Directory>`, `<Location>`,
   * `<Files>`, `<If>`, `<Proxy>` and their variants, and in a `.htaccess`
   * file; the top level of the server config and `<VirtualHost>` have none.
   * "required": the directive is refused where there is no path
   * (`RewriteBase`). "refused": it is refused where there is one
   * (`SSLCACertificateFile`), although `allowed` lets it in.
   */
  pathCheck?: "required" | "refused";
  /**
   * Set when the server refuses the name. Without `removedIn`, the server's
   * tables still hold the name, only to refuse it, and the text is the error
   * the server gives, such as "Port was replaced with Listen in Apache 2.0".
   * With `removedIn`, the name is gone from the tables, the server answers
   * "Invalid command", and the text says what to do instead.
   */
  removed?: string;
  /**
   * Set together with `removed` for a name of an earlier release that this
   * one no longer has: the first release without it, `2.4` for the
   * directives of httpd 2.2 that the manual's upgrading page lists
   * (`LockFile`, `RewriteLog`), or a full number such as `2.4.69`. Such an
   * entry has no table facts (`args` and `allowed` are null) and names
   * `core` as its module, only because no module has the name.
   */
  removedIn?: string;
  /**
   * Set for every name with `removed` or `deprecated`: what to do about the
   * line, in this project's own words. One or two short sentences that end
   * in a full stop; the last one is an instruction ("Use Listen instead.",
   * "It has no effect any more. Remove the line."). It never repeats the
   * name of the directive it is about, so a message or a hover can put it
   * after its own first sentence: "LockFile was removed in httpd 2.4." and
   * then this. `removed` and `deprecated` keep the longer text of the
   * manual or the server.
   */
  advice?: string;
  /**
   * Set together with `advice` when other names take the place of this
   * one: the directives or sections to use, as the catalog spells them,
   * such as `["Mutex"]` for `LockFile` or `["RequireAny", "RequireAll",
   * "RequireNone"]` for `AuthzUserAuthoritative`. Each is a name the
   * catalog has and that is neither removed nor deprecated. Absent when
   * the line can only be removed.
   */
  replacedBy?: string[];
  /**
   * Set when earlier releases ran the directive while the file is read, as
   * `allowed.execOnRead` says of others, and so did not test where it
   * stands: the first release that does test it. An older server accepts
   * the directive in places `allowed` rules out.
   */
  execOnReadBefore?: string;
  /**
   * Modules that defined the name in earlier 2.4 releases and no longer
   * do, by `LoadModule` identifier, each with the first release in which
   * it does not: `{ auth_digest_module: "2.4.69" }` for `AuthName`. A
   * server older than that takes the directive from the module, so loading
   * it is enough there. These modules are not in `providers`.
   */
  earlierProviders?: Record<string, string>;
  /**
   * True when the manual's module pages have no entry for the name. It then
   * comes from the command tables alone: `description` is the table's help
   * text, and `syntax`, `contexts` and `override` are worked out from the
   * table. With `removedIn` it comes from the manual's upgrading page or
   * from the catalog's own notes, and there is no table entry either.
   */
  undocumented?: boolean;
  /** True for a section whose body is not directives: the mod_lua hook blocks hold Lua source up to their closing tag. */
  rawBody?: boolean;
}

export interface CatalogData {
  /** The httpd release the data was taken from, such as `2.4.72`. */
  httpdVersion: string;
  modules: CatalogModule[];
  directives: CatalogDirective[];
}

export interface Catalog {
  readonly httpdVersion: string;
  readonly modules: readonly CatalogModule[];
  readonly directives: readonly CatalogDirective[];
  /** The directive or section of that name, ignoring case. `section` picks between a directive and a section of the same name. */
  directive(name: string, section?: boolean): CatalogDirective | undefined;
  /** Every definition of the name; a few names are provided by more than one module. */
  definitions(name: string): readonly CatalogDirective[];
  /** A module by its manual name, its `LoadModule` identifier or its C file name. */
  module(key: string): CatalogModule | undefined;
}

/** Builds the lookup interface over catalog data. */
export function createCatalog(data: CatalogData): Catalog {
  const byName = new Map<string, CatalogDirective[]>();
  for (const directive of data.directives) {
    const key = directive.name.toLowerCase();
    const list = byName.get(key);
    if (list) list.push(directive);
    else byName.set(key, [directive]);
  }
  const moduleByKey = new Map<string, CatalogModule>();
  for (const module of data.modules) {
    moduleByKey.set(module.name, module);
    if (module.identifier) moduleByKey.set(module.identifier, module);
    if (module.sourceFile) moduleByKey.set(module.sourceFile, module);
  }
  return {
    httpdVersion: data.httpdVersion,
    modules: data.modules,
    directives: data.directives,
    directive(name, section) {
      const list = byName.get(name.toLowerCase()) ?? [];
      if (section === undefined) return list[0];
      return list.find((entry) => entry.section === section);
    },
    definitions(name) {
      return byName.get(name.toLowerCase()) ?? [];
    },
    module(key) {
      return moduleByKey.get(key);
    },
  };
}
