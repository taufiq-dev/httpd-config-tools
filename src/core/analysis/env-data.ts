/**
 * Request environment variables the server sets or reads by itself, with no
 * directive naming them.
 */

/**
 * The moments of one request at which variables are set and read, in the
 * order they happen. A value set at one moment is visible only to readers at
 * a later one.
 */
export const ENV_PHASES = [
  /** `Header` and `RequestHeader` lines with `early`. Nothing is set yet. */
  "early-headers",
  /** mod_unique_id and server-level `SetEnvIf` lines, in `LoadModule` order. */
  "post-read-request",
  /** Server-level `RewriteRule` and `RewriteCond`. */
  "translate-name",
  /** The conditions of `<If>` and `<ElseIf>`. */
  "if-conditions",
  /** `SetEnvIf` lines inside a directory-like section or a `.htaccess`. */
  "header-parser",
  /** `Require`, `Allow` and `Deny`. */
  "access",
  /** `RewriteRule` and `RewriteCond` inside a directory-like section or a `.htaccess`. */
  "fixups-rewrite",
  /** `SetEnv`, `PassEnv`, `UnsetEnv`, and mod_ssl's `HTTPS` and `SSL_*`. */
  "fixups-env",
  /** `RequestHeader` without `early`. */
  "fixups-request-header",
  /** CGI, FastCGI and similar handlers add the CGI variables here. */
  "handler",
  /** The INCLUDES filter adds the CGI and SSI variables. */
  "includes-filter",
  /** `Header` without `early`. */
  "response-headers",
  /** `CustomLog` and `LogFormat`. */
  "logging",
] as const;

export type EnvPhase = (typeof ENV_PHASES)[number];

/** The place of a phase in the order of a request, counting from 0. */
export function phaseRank(phase: EnvPhase): number {
  return ENV_PHASES.indexOf(phase);
}

/** Where an automatically set variable comes from. */
export type AutoSource =
  /** `UNIQUE_ID`, from mod_unique_id. */
  | "unique-id"
  /** `HTTPS` and `SSL_TLS_SNI`: mod_ssl sets them on every TLS request. */
  | "ssl"
  /** The other `SSL_*` names: only with `SSLOptions +StdEnvVars`. */
  | "ssl-std-env-vars"
  /** `SCRIPT_URL` and `SCRIPT_URI`: only where `RewriteEngine On` is in effect. */
  | "rewrite"
  /** `REDIRECT_<name>` and `REDIRECT_STATUS`: after an internal redirect. */
  | "redirect"
  /** `REDIRECT_URL` and the other names an `ErrorDocument` page gets. */
  | "error-document"
  /** The CGI variables: only for requests a CGI, SSI or FastCGI-style handler serves. */
  | "cgi"
  /** The mod_include variables: only when the INCLUDES filter ran. */
  | "ssi"
  | "proxy-balancer"
  | "http2"
  | "cache"
  /** `AUTHENTICATE_*` and `AUTHORIZE_*`. */
  | "authn"
  /** `HTTP_SESSION`, with `SessionEnv On`. */
  | "session"
  /** `MATCH_<NAME>`: a named group of the regex of a `<DirectoryMatch>`-style section. */
  | "named-group"
  /** A name with a prefix of a module that is not part of the server (`GEOIP_`, `OIDC_` ...). */
  | "third-party";

export interface AutoVariable {
  /** The name asked about, as given. */
  name: string;
  source: AutoSource;
  /** The `LoadModule` identifier of the module that sets it; null for the core and for third-party modules. */
  module: string | null;
  /** When it is set; null when that is not known or not one moment. */
  phase: EnvPhase | null;
  /** For `REDIRECT_X`: the name `X` it is a copy of. Null for the fixed `REDIRECT_` names. */
  redirectOf: string | null;
}

const CGI_VARIABLES = new Set(
  [
    "REMOTE_ADDR REMOTE_PORT REMOTE_HOST REMOTE_USER REQUEST_URI",
    "REQUEST_METHOD REQUEST_SCHEME QUERY_STRING SERVER_NAME SERVER_PORT",
    "SERVER_ADDR SERVER_ADMIN SERVER_SOFTWARE SERVER_PROTOCOL",
    "SERVER_SIGNATURE DOCUMENT_ROOT CONTEXT_PREFIX CONTEXT_DOCUMENT_ROOT",
    "SCRIPT_NAME SCRIPT_FILENAME GATEWAY_INTERFACE PATH_INFO",
    "PATH_TRANSLATED AUTH_TYPE CONTENT_TYPE CONTENT_LENGTH",
  ]
    .join(" ")
    .split(" "),
);

const SSI_VARIABLES = new Set(
  [
    "DATE_GMT DATE_LOCAL DOCUMENT_NAME DOCUMENT_URI DOCUMENT_ARGS",
    "DOCUMENT_PATH_INFO LAST_MODIFIED QUERY_STRING_UNESCAPED USER_NAME",
  ]
    .join(" ")
    .split(" "),
);

const BALANCER_VARIABLES = new Set(
  [
    "BALANCER_SESSION_STICKY BALANCER_SESSION_ROUTE BALANCER_NAME",
    "BALANCER_WORKER_NAME BALANCER_WORKER_ROUTE BALANCER_ROUTE_CHANGED",
  ]
    .join(" ")
    .split(" "),
);

const HTTP2_VARIABLES = new Set(
  "HTTP2 H2PUSH H2_PUSH H2_PUSHED H2_PUSHED_ON H2_STREAM_ID H2_STREAM_TAG".split(
    " ",
  ),
);

const CACHE_VARIABLES = new Set(
  "CACHE-HIT CACHE-REVALIDATE CACHE-MISS CACHE-INVALIDATE CACHE-STATUS".split(
    " ",
  ),
);

const ERROR_DOCUMENT_VARIABLES = new Set(
  "REDIRECT_URL REDIRECT_QUERY_STRING REDIRECT_REQUEST_METHOD REDIRECT_ERROR_NOTES".split(
    " ",
  ),
);

/** The prefixes of variables that modules outside the server distribution set. */
export const THIRD_PARTY_PREFIXES: readonly string[] = [
  "GEOIP_",
  "MM_",
  "OIDC_",
  "MELLON_",
  "Shib-",
  "JK_",
  "MODSEC_",
  "PHP_",
  "PERL_",
  "WSGI_",
  "AJP_",
];

/** True for one of the CGI variables, `HTTP_*` included. Names ignore case. */
export function isCgiVariable(name: string): boolean {
  const upper = name.toUpperCase();
  return CGI_VARIABLES.has(upper) || upper.startsWith("HTTP_");
}

/**
 * Says whether the server sets a variable by itself, and under which
 * condition. Names ignore case. Null when it does not.
 *
 *     autoVariable("UNIQUE_ID")     // source "unique-id", module "unique_id_module"
 *     autoVariable("SSL_PROTOCOL")  // source "ssl-std-env-vars"
 *     autoVariable("REDIRECT_FOO")  // source "redirect", redirectOf "FOO"
 *     autoVariable("HTTP_HOST")     // source "cgi"
 *     autoVariable("MATCH_SITE")    // source "named-group"
 *
 * `prefixes` replaces the list of third-party prefixes.
 */
export function autoVariable(
  name: string,
  prefixes: readonly string[] = THIRD_PARTY_PREFIXES,
): AutoVariable | null {
  const upper = name.toUpperCase();
  const make = (
    source: AutoSource,
    module: string | null,
    phase: EnvPhase | null,
    redirectOf: string | null = null,
  ): AutoVariable => ({ name, source, module, phase, redirectOf });

  if (upper === "UNIQUE_ID") {
    return make("unique-id", "unique_id_module", "post-read-request");
  }
  if (upper === "HTTPS" || upper === "SSL_TLS_SNI") {
    return make("ssl", "ssl_module", "fixups-env");
  }
  if (upper.startsWith("SSL_")) {
    return make("ssl-std-env-vars", "ssl_module", "fixups-env");
  }
  if (upper === "SCRIPT_URL" || upper === "SCRIPT_URI") {
    return make("rewrite", "rewrite_module", "translate-name");
  }
  if (ERROR_DOCUMENT_VARIABLES.has(upper))
    return make("error-document", null, null);
  if (upper === "REDIRECT_STATUS") return make("redirect", null, null);
  if (upper.startsWith("REDIRECT_") && upper.length > 9) {
    return make("redirect", null, null, name.slice(9));
  }
  // Before the CGI list: HTTP_SESSION is not a request header copy.
  if (upper === "HTTP_SESSION") return make("session", "session_module", null);
  if (isCgiVariable(upper)) return make("cgi", null, "handler");
  if (SSI_VARIABLES.has(upper)) {
    return make("ssi", "include_module", "includes-filter");
  }
  if (BALANCER_VARIABLES.has(upper)) {
    return make("proxy-balancer", "proxy_balancer_module", null);
  }
  if (HTTP2_VARIABLES.has(upper)) return make("http2", "http2_module", null);
  if (CACHE_VARIABLES.has(upper)) return make("cache", "cache_module", null);
  if (upper.startsWith("AUTHENTICATE_") || upper.startsWith("AUTHORIZE_")) {
    return make("authn", null, null);
  }
  if (upper.startsWith("MATCH_") && upper.length > 6) {
    return make("named-group", null, null);
  }
  if (prefixes.some((prefix) => upper.startsWith(prefix.toUpperCase()))) {
    return make("third-party", null, null);
  }
  return null;
}

const SPECIAL_VARIABLES = new Set(
  [
    "nokeepalive downgrade-1.0 force-response-1.0 force-no-vary force-gzip",
    "no-gzip gzip-only-text/html no-brotli dont-vary redirect-carefully",
    "ssl-unclean-shutdown ssl-accurate-shutdown suppress-error-charset",
    "force-proxy-request-1.0 proxy-nokeepalive proxy-sendchunked",
    "proxy-sendcl proxy-sendchunks proxy-chain-auth proxy-interim-response",
    "proxy-initial-not-pooled proxy-sendextracrlf proxy-scgi-pathinfo",
    "proxy-fcgi-pathinfo no-proxy prefer-language no-cache no-etag",
  ]
    .join(" ")
    .split(" "),
);

/**
 * True for a variable the server itself reads to change its behaviour
 * (`nokeepalive`, `no-gzip`, `dont-vary` ...). Setting one is normal even
 * when no directive reads it. Names ignore case.
 */
export function isSpecialVariable(name: string): boolean {
  return SPECIAL_VARIABLES.has(name.toLowerCase());
}

/**
 * Directives of modules that can set any request variable in ways this
 * layer does not follow. A file that has one may set a variable no setter
 * line shows.
 */
export const OPAQUE_SETTERS: readonly string[] = [
  "PerlSetEnv",
  "PerlPassEnv",
  "JkEnvVar",
  "SecAction",
  "SecRule",
  "LuaHookFixups",
  "LuaHookTranslateName",
  "LuaHookMapToStorage",
  "LuaHookAccessChecker",
  "LuaHookAuthChecker",
  "LuaHookCheckUserID",
  "LuaHookTypeChecker",
  "LuaHookInsertFilter",
  "LuaHookPreTranslate",
  "LuaHookLog",
  "LuaQuickHandler",
  "LuaInputFilter",
  "LuaOutputFilter",
];

/**
 * The names of the named groups of a regular expression, in upper case:
 * `(?<name>...)`, `(?P<name>...)` and `(?'name'...)`. A regex section puts
 * each into the request environment as `MATCH_<NAME>`.
 *
 *     namedGroups("^/srv/www/(?<site>[^/]+)/")   // ["SITE"]
 */
export function namedGroups(pattern: string): string[] {
  const names: string[] = [];
  for (const match of pattern.matchAll(
    /\(\?(?:P?<([A-Za-z_]\w*)>|'([A-Za-z_]\w*)')/g,
  )) {
    names.push((match[1] ?? match[2])!.toUpperCase());
  }
  return names;
}
