import { describe, expect, it } from "vitest";
import {
  autoVariable,
  ENV_PHASES,
  isCgiVariable,
  isSpecialVariable,
  namedGroups,
  phaseRank,
} from "./env-data.ts";

describe("phases", () => {
  it("follow the order of a request", () => {
    expect([...ENV_PHASES]).toEqual([
      "early-headers",
      "post-read-request",
      "translate-name",
      "if-conditions",
      "header-parser",
      "access",
      "fixups-rewrite",
      "fixups-env",
      "fixups-request-header",
      "handler",
      "includes-filter",
      "response-headers",
      "logging",
    ]);
  });

  it("rank earlier phases lower", () => {
    expect(phaseRank("early-headers")).toBe(0);
    expect(phaseRank("post-read-request")).toBeLessThan(
      phaseRank("translate-name"),
    );
    expect(phaseRank("header-parser")).toBeLessThan(phaseRank("access"));
    // Within the fixups step: per-directory rewrite, then mod_env, then RequestHeader.
    expect(phaseRank("fixups-rewrite")).toBeLessThan(phaseRank("fixups-env"));
    expect(phaseRank("fixups-env")).toBeLessThan(
      phaseRank("fixups-request-header"),
    );
    expect(phaseRank("response-headers")).toBeLessThan(phaseRank("logging"));
  });
});

describe("autoVariable", () => {
  it("knows UNIQUE_ID and its module", () => {
    expect(autoVariable("UNIQUE_ID")).toMatchObject({
      source: "unique-id",
      module: "unique_id_module",
      phase: "post-read-request",
    });
    expect(autoVariable("unique_id")?.source).toBe("unique-id");
  });

  it("tells the two mod_ssl kinds apart", () => {
    expect(autoVariable("HTTPS")).toMatchObject({
      source: "ssl",
      phase: "fixups-env",
    });
    expect(autoVariable("SSL_TLS_SNI")?.source).toBe("ssl");
    expect(autoVariable("SSL_PROTOCOL")).toMatchObject({
      source: "ssl-std-env-vars",
      module: "ssl_module",
    });
    expect(autoVariable("SSL_CLIENT_S_DN")?.source).toBe("ssl-std-env-vars");
  });

  it("knows the mod_rewrite pair", () => {
    expect(autoVariable("SCRIPT_URL")?.source).toBe("rewrite");
    expect(autoVariable("SCRIPT_URI")?.source).toBe("rewrite");
  });

  it("knows the redirect names", () => {
    expect(autoVariable("REDIRECT_STATUS")).toMatchObject({
      source: "redirect",
      redirectOf: null,
    });
    expect(autoVariable("REDIRECT_MYVAR")).toMatchObject({
      source: "redirect",
      redirectOf: "MYVAR",
    });
    for (const name of [
      "REDIRECT_URL",
      "REDIRECT_QUERY_STRING",
      "REDIRECT_REQUEST_METHOD",
      "REDIRECT_ERROR_NOTES",
    ]) {
      expect(autoVariable(name)).toMatchObject({
        source: "error-document",
        redirectOf: null,
      });
    }
  });

  it("knows every CGI variable of the list, and HTTP_*", () => {
    const names =
      "REMOTE_ADDR REMOTE_PORT REMOTE_HOST REMOTE_USER REQUEST_URI REQUEST_METHOD REQUEST_SCHEME QUERY_STRING SERVER_NAME SERVER_PORT SERVER_ADDR SERVER_ADMIN SERVER_SOFTWARE SERVER_PROTOCOL SERVER_SIGNATURE DOCUMENT_ROOT CONTEXT_PREFIX CONTEXT_DOCUMENT_ROOT SCRIPT_NAME SCRIPT_FILENAME GATEWAY_INTERFACE PATH_INFO PATH_TRANSLATED AUTH_TYPE CONTENT_TYPE CONTENT_LENGTH";
    for (const name of names.split(" ")) {
      expect(autoVariable(name)).toMatchObject({
        source: "cgi",
        phase: "handler",
      });
      expect(isCgiVariable(name)).toBe(true);
    }
    expect(autoVariable("HTTP_HOST")?.source).toBe("cgi");
    expect(isCgiVariable("http_user_agent")).toBe(true);
    expect(isCgiVariable("UNIQUE_ID")).toBe(false);
  });

  it("knows the mod_include variables", () => {
    const names =
      "DATE_GMT DATE_LOCAL DOCUMENT_NAME DOCUMENT_URI DOCUMENT_ARGS DOCUMENT_PATH_INFO LAST_MODIFIED QUERY_STRING_UNESCAPED USER_NAME";
    for (const name of names.split(" ")) {
      expect(autoVariable(name)).toMatchObject({
        source: "ssi",
        phase: "includes-filter",
      });
    }
  });

  it("knows the balancer, HTTP/2, cache, authentication and session names", () => {
    for (const name of [
      "BALANCER_SESSION_STICKY",
      "BALANCER_SESSION_ROUTE",
      "BALANCER_NAME",
      "BALANCER_WORKER_NAME",
      "BALANCER_WORKER_ROUTE",
      "BALANCER_ROUTE_CHANGED",
    ]) {
      expect(autoVariable(name)?.source).toBe("proxy-balancer");
    }
    for (const name of [
      "HTTP2",
      "H2PUSH",
      "H2_PUSH",
      "H2_PUSHED",
      "H2_PUSHED_ON",
      "H2_STREAM_ID",
      "H2_STREAM_TAG",
    ]) {
      expect(autoVariable(name)?.source).toBe("http2");
    }
    for (const name of [
      "cache-hit",
      "cache-revalidate",
      "cache-miss",
      "cache-invalidate",
      "cache-status",
    ]) {
      expect(autoVariable(name)?.source).toBe("cache");
    }
    expect(autoVariable("AUTHENTICATE_UID")?.source).toBe("authn");
    expect(autoVariable("AUTHORIZE_GROUP")?.source).toBe("authn");
    expect(autoVariable("HTTP_SESSION")?.source).toBe("session");
  });

  it("knows the third-party prefixes", () => {
    for (const name of [
      "GEOIP_COUNTRY_CODE",
      "MM_COUNTRY_CODE",
      "OIDC_CLAIM_sub",
      "MELLON_NAME_ID",
      "Shib-Session-ID",
      "JK_WORKER_NAME",
      "MODSEC_BUILD",
      "PHP_VALUE",
      "PERL_USE_UNSAFE_INC",
      "WSGI_ENV",
      "AJP_REMOTE_PORT",
    ]) {
      expect(autoVariable(name)?.source).toBe("third-party");
    }
  });

  it("takes another list of prefixes", () => {
    expect(autoVariable("MYAPP_USER", ["MYAPP_"])?.source).toBe("third-party");
    expect(autoVariable("GEOIP_COUNTRY_CODE", ["MYAPP_"])).toBeNull();
  });

  it("is null for a name the server does not set", () => {
    expect(autoVariable("REQUEST_ID")).toBeNull();
    expect(autoVariable("CORS_ORIGIN")).toBeNull();
    expect(autoVariable("REDIRECT_")).toBeNull();
  });
});

describe("named groups", () => {
  it("takes MATCH_<NAME> for a variable a regex section sets", () => {
    expect(autoVariable("MATCH_SITENAME")).toMatchObject({
      source: "named-group",
      phase: null,
    });
    expect(autoVariable("MATCH_")).toBeNull();
  });

  it("lists the named groups of a pattern in upper case", () => {
    expect(namedGroups("^/srv/www/(?<sitename>[^/]+)/public")).toEqual([
      "SITENAME",
    ]);
    expect(namedGroups("(?P<a>x)(?'b_2'y)(z)(?:w)(?<=look)")).toEqual([
      "A",
      "B_2",
    ]);
    expect(namedGroups("^/plain/(.*)$")).toEqual([]);
  });
});

describe("isSpecialVariable", () => {
  it("knows the variables the server only reads", () => {
    const names =
      "nokeepalive downgrade-1.0 force-response-1.0 force-no-vary force-gzip no-gzip gzip-only-text/html no-brotli dont-vary redirect-carefully ssl-unclean-shutdown ssl-accurate-shutdown suppress-error-charset force-proxy-request-1.0 proxy-nokeepalive proxy-sendchunked proxy-sendcl proxy-sendchunks proxy-chain-auth proxy-interim-response proxy-initial-not-pooled proxy-sendextracrlf proxy-scgi-pathinfo proxy-fcgi-pathinfo no-proxy prefer-language no-cache no-etag";
    for (const name of names.split(" "))
      expect(isSpecialVariable(name)).toBe(true);
    expect(isSpecialVariable("NoKeepAlive")).toBe(true);
    expect(isSpecialVariable("dontlog")).toBe(false);
  });
});
