/**
 * Facts the catalog needs that the source tree of the pinned release does
 * not hold: what earlier 2.4 releases did differently, what is true of
 * every build although the code makes it a compile-time choice, and what
 * to do about a name that is gone or deprecated, said in one sentence.
 *
 * The catalog is built from one release, and people run older ones. Where
 * an older release accepts a line that the pinned one refuses, the catalog
 * must say so, or the checker would call a working configuration broken.
 *
 * Every entry names its evidence. `buildCatalog` stops with a
 * `stale-override` problem when an entry no longer applies, so this file
 * cannot quietly go out of date: check each entry again when the pinned
 * release changes, and delete the ones the build complains about.
 */

/**
 * Preprocessor conditions that hold in every build, as
 * `conditionsByLine` writes them.
 *
 * - `HAVE_TLSEXT` (modules/ssl/ssl_private.h): set when OpenSSL has TLS
 *   extensions. OpenSSL has had them by default since 0.9.8f and has had no
 *   switch to leave them out since 1.1.0, so the placement check of
 *   `SSLVHostSNIPolicy`, which sits behind this condition, is always made.
 *   Tried with httpd 2.4.67: "SSLVHostSNIPolicy cannot occur within
 *   <VirtualHost> section".
 */
export const ALWAYS_TRUE_CONDITIONS: readonly string[] = [
  "defined(HAVE_TLSEXT)",
];

/** A module that defined a directive in earlier 2.4 releases and no longer does. */
export interface EarlierProvider {
  directive: string;
  /** The `LoadModule` identifier. */
  provider: string;
  /** The first release in which the module no longer defines the name. */
  before: string;
}

/**
 * - `AuthName` of mod_auth_digest: the module had its own `AuthName` entry
 *   (`set_realm`) up to 2.4.68. The rewrite of the module in 2.4.69 (CHANGES:
 *   "Drop RFC 2069 support; rewrite shared memory handling and client nonce
 *   handling") removed it. With only mod_auth_digest loaded, httpd 2.4.67
 *   accepts `AuthName`.
 */
export const EARLIER_PROVIDERS: readonly EarlierProvider[] = [
  { directive: "AuthName", provider: "auth_digest_module", before: "2.4.69" },
];

/** A directive that earlier 2.4 releases ran while the file is read, without testing its place. */
export interface EarlierReadTime {
  directive: string;
  /** The first release that tests the place, as it does for other directives. */
  before: string;
}

/**
 * - `RemoteIPTrustedProxyList`, `RemoteIPInternalProxyList`: their table
 *   entries had `EXEC_ON_READ` from 2.4.34 (CHANGES: "Fix
 *   RemoteIP{Trusted,Internal}ProxyList loading broken by 2.4.30") to 2.4.70;
 *   2.4.71 took the flag away (CHANGES: "Apply
 *   RemoteIP{Trusted,Internal}ProxyList to the virtual host they are
 *   configured in"). httpd 2.4.67 reads the list inside `<Directory>` without
 *   a word about the place.
 */
export const EARLIER_READ_TIME: readonly EarlierReadTime[] = [
  { directive: "RemoteIPTrustedProxyList", before: "2.4.71" },
  { directive: "RemoteIPInternalProxyList", before: "2.4.71" },
];

/** A directive name of an earlier 2.4 release that the pinned release no longer has, and that the manual's upgrading page does not list. */
export interface FormerName {
  name: string;
  /** The first release without the name. */
  removedIn: string;
  /** The manual's name of the module that had it, for the link to its page. */
  page: string;
  /** What to tell someone who still has the line. */
  advice: string;
}

/**
 * What to do about a line whose name the server refuses or has deprecated.
 * The manual says it in a paragraph, often one paragraph for six names;
 * a message and a hover need it in a sentence.
 */
export interface Remedy {
  /** The directive name, in any letter case. */
  name: string;
  /**
   * The directives or sections to use in its place, as the catalog spells
   * them. Empty when nothing takes its place and the line can only go.
   */
  replacedBy: readonly string[];
  /**
   * What to do with the line, in this project's own words: one or two
   * short sentences that end in a full stop. The last one is an
   * instruction. A first one may say what the server does with the line.
   */
  advice: string;
}

/** Everything in this file, in the shape `buildCatalog` takes. */
export interface Overrides {
  earlierProviders: readonly EarlierProvider[];
  earlierReadTime: readonly EarlierReadTime[];
  formerNames: readonly FormerName[];
  /**
   * One entry for every name with `removed` or `deprecated`. Left out, as
   * in a build of a made-up source tree, no advice is written and none is
   * asked for.
   */
  remedies?: readonly Remedy[];
}

/**
 * - `AuthDigestNonceFormat`: mod_auth_digest kept the name up to 2.4.68 only
 *   to refuse it ("AuthDigestNonceFormat is not implemented", `httpd -t`
 *   2.4.67), and the rewrite of the module in 2.4.69 dropped the entry. No
 *   release ever accepted the line.
 */
export const FORMER_NAMES: readonly FormerName[] = [
  {
    name: "AuthDigestNonceFormat",
    removedIn: "2.4.69",
    page: "mod_auth_digest",
    advice:
      "AuthDigestNonceFormat was never implemented. Releases up to 2.4.68 refuse it by name and later ones do not know it. Remove the line.",
  },
];

const useMutex: Pick<Remedy, "replacedBy" | "advice"> = {
  replacedBy: ["Mutex"],
  advice: "Set the lock with Mutex instead, or remove the line.",
};

const useRequireSections: Pick<Remedy, "replacedBy" | "advice"> = {
  replacedBy: ["RequireAny", "RequireAll", "RequireNone"],
  advice:
    "Remove the line. To combine checks, use <RequireAny>, <RequireAll> or <RequireNone>.",
};

/**
 * The evidence for each entry is the text the catalog already holds for
 * the name: `removed` or `deprecated`, which come from the manual's page
 * on upgrading, its module pages and the server's own messages.
 *
 * - The six lock directives of 2.2: "have been replaced with a single
 *   Mutex directive" (upgrading page).
 * - The six `Authz...Authoritative` directives: "replaced by the more
 *   expressive RequireAny, RequireNone, and RequireAll" (upgrading page).
 * - `DumpIOLogLevel`: "Data is always logged at LogLevel trace7"
 *   (upgrading page); mod_dumpio's page gives `LogLevel dumpio:trace7`.
 * - `RewriteLog`, `RewriteLogLevel`: "now provided by configuring the
 *   appropriate level of logging for the mod_rewrite module using the
 *   LogLevel directive" (upgrading page); mod_rewrite's page gives
 *   `LogLevel rewrite:trace3` as its example.
 * - `AuthDigestNonceFormat`: see `FORMER_NAMES` above.
 * - `FancyIndexing`, `Port`, `SSLLog`, `SSLLogLevel`: the server's own
 *   error text names the replacement ("Use IndexOptions FancyIndexing",
 *   "replaced with Listen", "use ErrorLog", "use LogLevel").
 * - `DefaultType`: no effect other than a warning for a value other than
 *   `none` (upgrading page); core's page names `AddType` and `ForceType`.
 * - `H2SerializeHeaders`, `H2SessionExtraFiles`: "has no longer an
 *   effect", "is obsolete and will be ignored" (mod_http2).
 * - `MaxClients`, `MaxRequestsPerChild`, `MDDriveMode`: old names that the
 *   server still takes for `MaxRequestWorkers`, `MaxConnectionsPerChild`
 *   and `MDRenewMode` (mpm_common, mod_md).
 * - `NameVirtualHost`: "no longer has any effect, other than to emit a
 *   warning" (upgrading page).
 * - `SSLCertificateChainFile`: obsolete since 2.4.8, "when
 *   SSLCertificateFile was extended to also load intermediate CA
 *   certificates from the server certificate file" (mod_ssl).
 * - `SSLRequire`: "deprecated and should in general be replaced by
 *   Require expr" (mod_ssl).
 */
export const REMEDIES: readonly Remedy[] = [
  { name: "AcceptMutex", ...useMutex },
  { name: "LockFile", ...useMutex },
  { name: "RewriteLock", ...useMutex },
  { name: "SSLMutex", ...useMutex },
  { name: "SSLStaplingMutex", ...useMutex },
  { name: "WatchdogMutexPath", ...useMutex },
  { name: "AuthzDBDAuthoritative", ...useRequireSections },
  { name: "AuthzDBMAuthoritative", ...useRequireSections },
  { name: "AuthzGroupFileAuthoritative", ...useRequireSections },
  { name: "AuthzLDAPAuthoritative", ...useRequireSections },
  { name: "AuthzOwnerAuthoritative", ...useRequireSections },
  { name: "AuthzUserAuthoritative", ...useRequireSections },
  {
    name: "DumpIOLogLevel",
    replacedBy: ["LogLevel"],
    advice: "Remove the line. To see the data, set LogLevel dumpio:trace7.",
  },
  {
    name: "RewriteLog",
    replacedBy: ["LogLevel"],
    advice: "Use LogLevel instead, such as LogLevel rewrite:trace3.",
  },
  {
    name: "RewriteLogLevel",
    replacedBy: ["LogLevel"],
    advice: "Use LogLevel instead, such as LogLevel rewrite:trace3.",
  },
  {
    name: "AuthDigestNonceFormat",
    replacedBy: [],
    advice: "No release ever accepted it. Remove the line.",
  },
  {
    name: "FancyIndexing",
    replacedBy: ["IndexOptions"],
    advice: "Use IndexOptions FancyIndexing instead.",
  },
  { name: "Port", replacedBy: ["Listen"], advice: "Use Listen instead." },
  { name: "SSLLog", replacedBy: ["ErrorLog"], advice: "Use ErrorLog instead." },
  {
    name: "SSLLogLevel",
    replacedBy: ["LogLevel"],
    advice: "Use LogLevel instead, such as LogLevel ssl:info.",
  },
  {
    name: "DefaultType",
    replacedBy: ["AddType", "ForceType"],
    advice:
      "It has no effect any more. Remove the line, and set media types with AddType or ForceType.",
  },
  {
    name: "H2SerializeHeaders",
    replacedBy: [],
    advice: "It has no effect any more. Remove the line.",
  },
  {
    name: "H2SessionExtraFiles",
    replacedBy: [],
    advice: "It has no effect any more. Remove the line.",
  },
  {
    name: "MaxClients",
    replacedBy: ["MaxRequestWorkers"],
    advice: "Use MaxRequestWorkers instead.",
  },
  {
    name: "MaxRequestsPerChild",
    replacedBy: ["MaxConnectionsPerChild"],
    advice: "Use MaxConnectionsPerChild instead.",
  },
  {
    name: "MDDriveMode",
    replacedBy: ["MDRenewMode"],
    advice: "Use MDRenewMode instead.",
  },
  {
    name: "NameVirtualHost",
    replacedBy: [],
    advice: "It has no effect any more. Remove the line.",
  },
  {
    name: "SSLCertificateChainFile",
    replacedBy: ["SSLCertificateFile"],
    advice:
      "Add the intermediate certificates to the file that SSLCertificateFile names, then remove the line.",
  },
  {
    name: "SSLRequire",
    replacedBy: ["Require"],
    advice: "Use Require expr instead.",
  },
];

export const OVERRIDES: Overrides = {
  earlierProviders: EARLIER_PROVIDERS,
  earlierReadTime: EARLIER_READ_TIME,
  formerNames: FORMER_NAMES,
  remedies: REMEDIES,
};
