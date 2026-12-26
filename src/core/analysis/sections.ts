/**
 * What each section is, and where each node stands the way the server sees
 * it.
 */
import type { Argument, Section } from "../ast.ts";
import type { IfModuleTest } from "./modules.ts";
import type { Tri } from "./tri.ts";
import type { IfVersionTest } from "./version.ts";

/** The sections that hold per-directory configuration, by their usual spelling. */
export type DirectoryLikeName =
  | "Directory"
  | "DirectoryMatch"
  | "Location"
  | "LocationMatch"
  | "Files"
  | "FilesMatch"
  | "If"
  | "ElseIf"
  | "Else"
  | "Proxy"
  | "ProxyMatch";

/** The sections the server decides on while it reads the file. */
export type ConditionalName =
  | "IfModule"
  | "IfDefine"
  | "IfVersion"
  | "IfFile"
  | "IfDirective"
  | "IfSection";

interface SectionBase {
  section: Section;
  /** The usual spelling of the name (`VirtualHost` for `<virtualhost>`); the name as written for an unknown section. */
  name: string;
}

export interface VirtualHostSection extends SectionBase {
  kind: "virtual-host";
}

/**
 * `<Directory>`, `<Location>`, `<Files>`, `<If>`, `<Proxy>` and their
 * variants. Directives inside are per-directory configuration.
 */
export interface DirectoryLikeSection extends SectionBase {
  kind: "directory-like";
  which: DirectoryLikeName;
  /**
   * What the argument is matched against: a directory of the file system,
   * the URL path, a file name, the proxied URL, or nothing (an expression
   * for `<If>` and `<ElseIf>`, no argument for `<Else>`).
   */
  target: "filesystem" | "url" | "file-name" | "proxy-url" | "expression";
  /** True for the `Match` variants and for the `~` form (`<Directory ~ "regex">`). */
  regex: boolean;
  /** The path or pattern argument (after `~`); the expression for `<If>`. Null when missing. */
  pathArg: Argument | null;
  /** The argument as written, without quotes. */
  rawPath: string | null;
  /**
   * The path the server sees: `${...}` replaced, and for a directory the
   * trailing slashes removed. Null when the final value is not known (a
   * template tag, an undefined `${...}`) and for expressions.
   */
  path: string | null;
  /** True when a plain (not regex) path has a shell wildcard: `*`, `?` or `[`. */
  wildcard: boolean;
  /** True for `<Directory>` without `~`: the only kind whose paths can be compared by prefix. */
  plainDirectory: boolean;
}

/** `<IfModule>`, `<IfDefine>` and the other read-time tests. Their body belongs to the enclosing section. */
export interface ConditionalSection extends SectionBase {
  kind: "conditional";
  which: ConditionalName;
  /**
   * True when the test starts with `!`, in front of any quote. In
   * `<IfModule "!name">` the `!` is part of the name: the section is not
   * negated, its `test` is `!name`, and its `state` is "no", since nothing
   * has such a name.
   */
  negated: boolean;
  /** The thing tested (module, define, directive or section name), without `!`. Null when missing or a template tag. */
  test: string | null;
  /**
   * Whether the server reads the body. `<IfFile>` is "unknown", except
   * for a path that starts with `!` inside quotes.
   * `<IfVersion>` is decided against the target version
   * (`ConfigModel.serverVersion`), and is "unknown" when the answer turns
   * on a patch level that is not known.
   *
   * With `assumeModulesLoaded`, a negated `<IfModule>`, `<IfDirective>` or
   * `<IfSection>` is "no" only for a module that is certainly there, and
   * "unknown" for one that is only assumed.
   */
  state: Tri;
  /** The details of an `<IfModule>` test. */
  ifModule: IfModuleTest | null;
  /** The details of an `<IfVersion>` test; null for other sections and for a tag that cannot be read. */
  version: IfVersionTest | null;
}

export interface LimitSection extends SectionBase {
  kind: "limit";
  /** True for `<LimitExcept>`. */
  except: boolean;
  /** The method names as written. */
  methods: Argument[];
}

export interface RequireSection extends SectionBase {
  kind: "require";
  which: "RequireAll" | "RequireAny" | "RequireNone" | "RequireNotAll";
}

/** `<Macro>`: its body is a template that is only parsed where `Use` stands, so nothing inside is checked. */
export interface MacroSection extends SectionBase {
  kind: "macro";
  macroName: string | null;
  parameters: string[];
}

export interface ProviderAliasSection extends SectionBase {
  kind: "provider-alias";
  which: "AuthnProviderAlias" | "AuthzProviderAlias";
}

/** A section whose body is not configuration: the Lua hook blocks and `<Perl>`. */
export interface RawSection extends SectionBase {
  kind: "raw";
}

/** A section the catalog knows that needs no special handling here, such as `<MDomainSet>`. */
export interface OtherSection extends SectionBase {
  kind: "other";
}

/** A section no module is known to provide. */
export interface UnknownSection extends SectionBase {
  kind: "unknown";
}

export type SectionInfo =
  | VirtualHostSection
  | DirectoryLikeSection
  | ConditionalSection
  | LimitSection
  | RequireSection
  | MacroSection
  | ProviderAliasSection
  | RawSection
  | OtherSection
  | UnknownSection;

export type SectionKind = SectionInfo["kind"];

/** Where a node stands, the way the server sees it: conditional sections are looked through. */
export interface NodeContext {
  /** The file kind the model was built for. */
  fileKind: "server" | "htaccess";
  /** The `<VirtualHost>` around the node; null in the main server. */
  virtualHost: Section | null;
  /**
   * The directory-like sections around the node, outermost first. Empty at
   * server level, which includes directly inside `<VirtualHost>`.
   */
  directories: readonly DirectoryLikeSection[];
  /**
   * True for per-directory configuration: inside a directory-like section,
   * or anywhere in a `.htaccess` file.
   */
  perDirectory: boolean;
  /**
   * The section whose configuration the node belongs to: the innermost
   * directory-like section, else the `<VirtualHost>`, else null for the top
   * level of the file. Two directives with the same scope are merged into
   * one configuration by the server.
   */
  scope: Section | null;
  /**
   * The nearest enclosing section that is not a conditional: the one the
   * server names in "not allowed in <X> context". Null at the top level.
   */
  container: SectionInfo | null;
  /** The `<Limit>` or `<LimitExcept>` around the node, if any. */
  limit: LimitSection | null;
  /** The `<RequireAll>`-style containers around the node, innermost first. */
  requireContainers: readonly RequireSection[];
  /** The provider alias section around the node, if any. */
  providerAlias: ProviderAliasSection | null;
  /** True inside `<Proxy>` or `<ProxyMatch>`. */
  inProxy: boolean;
  /** The conditional sections around the node, innermost first. */
  conditionals: readonly ConditionalSection[];
  /** True inside a `<Macro>` body. */
  inMacro: boolean;
  /** True inside a section whose body is not configuration (Lua, Perl). */
  inRawBody: boolean;
  /**
   * Whether the server reads the node at all: "no" inside a conditional
   * that is known to be false, "unknown" inside one that cannot be decided.
   */
  live: Tri;
  /**
   * False when rules should leave the node alone: inside a `<Macro>` body, a
   * raw body, or a conditional that is known to be false.
   */
  checked: boolean;
}

// These tables are looked up with a word of the file, so they are maps: a
// plain object would also answer for "constructor" and "__proto__".
const DIRECTORY_LIKE: ReadonlyMap<
  string,
  readonly [DirectoryLikeName, DirectoryLikeSection["target"], boolean]
> = new Map([
  ["directory", ["Directory", "filesystem", false]],
  ["directorymatch", ["DirectoryMatch", "filesystem", true]],
  ["location", ["Location", "url", false]],
  ["locationmatch", ["LocationMatch", "url", true]],
  ["files", ["Files", "file-name", false]],
  ["filesmatch", ["FilesMatch", "file-name", true]],
  ["if", ["If", "expression", false]],
  ["elseif", ["ElseIf", "expression", false]],
  ["else", ["Else", "expression", false]],
  ["proxy", ["Proxy", "proxy-url", false]],
  ["proxymatch", ["ProxyMatch", "proxy-url", true]],
]);

const CONDITIONAL: ReadonlyMap<string, ConditionalName> = new Map([
  ["ifmodule", "IfModule"],
  ["ifdefine", "IfDefine"],
  ["ifversion", "IfVersion"],
  ["iffile", "IfFile"],
  ["ifdirective", "IfDirective"],
  ["ifsection", "IfSection"],
]);

const REQUIRE: ReadonlyMap<string, RequireSection["which"]> = new Map([
  ["requireall", "RequireAll"],
  ["requireany", "RequireAny"],
  ["requirenone", "RequireNone"],
  ["requirenotall", "RequireNotAll"],
]);

/** The sections whose body is program text, in lower case. */
const RAW = new Set([
  "perl",
  "luahookpretranslatename",
  "luahooktranslatename",
  "luahookfixups",
  "luahookmaptostorage",
  "luahookcheckuserid",
  "luahooktypechecker",
  "luahookaccesschecker",
  "luahookauthchecker",
  "luaquickhandler",
]);

/** What the name alone says about a section. The model adds paths and test results. */
export type SectionShape =
  | { kind: "virtual-host" }
  | {
      kind: "directory-like";
      which: DirectoryLikeName;
      target: DirectoryLikeSection["target"];
      regex: boolean;
    }
  | { kind: "conditional"; which: ConditionalName }
  | { kind: "limit"; except: boolean }
  | { kind: "require"; which: RequireSection["which"] }
  | { kind: "macro" }
  | { kind: "provider-alias"; which: ProviderAliasSection["which"] }
  | { kind: "raw" }
  | null;

/**
 * Says what kind of section a name opens, ignoring case. Null for a name
 * this layer has no special handling for.
 *
 *     sectionShape("directorymatch")
 *     // { kind: "directory-like", which: "DirectoryMatch", target: "filesystem", regex: true }
 */
export function sectionShape(name: string): SectionShape {
  const lower = name.toLowerCase();
  if (lower === "virtualhost") return { kind: "virtual-host" };
  const directory = DIRECTORY_LIKE.get(lower);
  if (directory) {
    const [which, target, regex] = directory;
    return { kind: "directory-like", which, target, regex };
  }
  const conditional = CONDITIONAL.get(lower);
  if (conditional) return { kind: "conditional", which: conditional };
  if (lower === "limit") return { kind: "limit", except: false };
  if (lower === "limitexcept") return { kind: "limit", except: true };
  const require = REQUIRE.get(lower);
  if (require) return { kind: "require", which: require };
  if (lower === "macro") return { kind: "macro" };
  if (lower === "authnprovideralias") {
    return { kind: "provider-alias", which: "AuthnProviderAlias" };
  }
  if (lower === "authzprovideralias") {
    return { kind: "provider-alias", which: "AuthzProviderAlias" };
  }
  if (RAW.has(lower)) return { kind: "raw" };
  return null;
}
