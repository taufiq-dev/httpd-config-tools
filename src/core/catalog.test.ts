import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultCatalog } from "./catalog-data.ts";
import {
  createCatalog,
  type CatalogData,
  type CatalogDirective,
  type CatalogModule,
} from "./catalog.ts";

const catalog = defaultCatalog();

/** The one definition of a name; fails the test when the catalog has none. */
const find = (name: string, section = false): CatalogDirective => {
  const found = catalog.directive(name, section);
  if (!found) throw new Error(`${name} is not in the catalog`);
  return found;
};
const findModule = (key: string): CatalogModule => {
  const found = catalog.module(key);
  if (!found) throw new Error(`module ${key} is not in the catalog`);
  return found;
};

const refusedInVirtualHost = (name: string): boolean =>
  find(name).forbidden.includes("NOT_IN_VIRTUALHOST");

/** True for a name of httpd 2.2. It has no page of its own: its link goes to the section of the upgrading page that names it. */
const since22 = (entry: { name: string }): boolean =>
  "removedIn" in entry && entry.removedIn === "2.4";

/** How many sentences a summary holds. */
const sentences = (summary: string): number =>
  summary.split(/[.!?][)"'*`]*\s+(?=[A-Z`[<*])/).length;

/** The checks of a directive's own code, in one string. */
const refusals = (name: string): string => find(name).forbidden.join(" ");

/** Whether the table names ACCESS_CONF for the entry, and its AllowOverride classes. */
const flag = (name: string, section = false) => {
  const allowed = find(name, section).allowed!;
  return [allowed.accessConf, allowed.allowOverride.join(",")];
};

/** The text of a file in the folder data/. */
const read = (file: string): string =>
  fs.readFileSync(new URL(`../../data/${file}`, import.meta.url), "utf8");

describe("createCatalog", () => {
  const module: CatalogModule = {
    name: "mod_example",
    identifier: "example_module",
    sourceFile: "mod_example.c",
    status: "Extension",
    description: "An example",
    docUrl: "https://httpd.apache.org/docs/2.4/mod/mod_example.html",
    builtIn: false,
  };
  const entry = (name: string, section: boolean): CatalogDirective => ({
    name,
    section,
    module: "mod_example",
    description: "",
    syntax: name,
    default: null,
    contexts: ["server config"],
    override: [],
    status: null,
    compatibility: null,
    docUrl: module.docUrl,
    args: "TAKE1",
    allowed: null,
    forbidden: [],
    deprecated: null,
    conditional: false,
  });
  const data: CatalogData = {
    httpdVersion: "2.4.0",
    modules: [module],
    directives: [
      entry("Sample", true),
      entry("Sample", false),
      entry("Other", false),
    ],
  };
  const small = createCatalog(data);

  it("finds a name whatever its letter case", () => {
    expect(small.directive("OTHER")).toBe(data.directives[2]);
    expect(small.directive("other")).toBe(data.directives[2]);
    expect(small.directive("Missing")).toBeUndefined();
  });

  it("picks the section or the directive of one name", () => {
    expect(small.directive("sample", true)).toBe(data.directives[0]);
    expect(small.directive("sample", false)).toBe(data.directives[1]);
    expect(small.directive("other", true)).toBeUndefined();
    expect(small.definitions("SAMPLE")).toEqual([
      data.directives[0],
      data.directives[1],
    ]);
    expect(small.definitions("missing")).toEqual([]);
  });

  it("finds a module by name, identifier and C file, with exact case", () => {
    expect(small.module("mod_example")).toBe(module);
    expect(small.module("example_module")).toBe(module);
    expect(small.module("mod_example.c")).toBe(module);
    expect(small.module("Example_Module")).toBeUndefined();
  });
});

describe("lookups in the shipped catalog", () => {
  it("ignores the case of a directive name", () => {
    expect(catalog.directive("serveradmin")).toBe(find("ServerAdmin"));
    expect(catalog.directive("SERVERADMIN")?.name).toBe("ServerAdmin");
    expect(catalog.directive("NoSuchDirective")).toBeUndefined();
  });

  it("tells a section from a directive of the same name", () => {
    const block = find("LuaHookFixups", true);
    const line = find("LuaHookFixups", false);
    expect(block).not.toBe(line);
    expect(block.section).toBe(true);
    expect(block.rawBody).toBe(true);
    expect(line.args).toBe("TAKE2");
    expect(catalog.definitions("luahookfixups")).toHaveLength(2);
    // With no choice made, the plain directive comes first.
    expect(catalog.directive("LuaHookFixups")).toBe(line);
  });

  it("knows a section only as a section", () => {
    expect(find("Directory", true).section).toBe(true);
    expect(catalog.directive("Directory", false)).toBeUndefined();
    expect(catalog.directive("directory")).toBe(find("Directory", true));
    expect(catalog.directive("ServerAdmin", true)).toBeUndefined();
  });

  it("has two definitions of HeartbeatStorage", () => {
    const modules = catalog
      .definitions("HeartbeatStorage")
      .map((entry) => entry.module);
    expect(modules).toEqual(["mod_heartmonitor", "mod_lbmethod_heartbeat"]);
  });

  it("finds a module by manual name, LoadModule identifier and C file", () => {
    const headers = findModule("mod_headers");
    expect(catalog.module("headers_module")).toBe(headers);
    expect(catalog.module("mod_headers.c")).toBe(headers);
    expect(headers.docUrl).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_headers.html",
    );
    const event = findModule("event");
    expect(catalog.module("mpm_event_module")).toBe(event);
    expect(catalog.module("event.c")).toBe(event);
  });

  it("uses the C file that declares the module, not a name made from it", () => {
    expect(findModule("util_ldap.c").name).toBe("mod_ldap");
    expect(catalog.module("mod_ldap.c")).toBeUndefined();
    expect(findModule("mod_http2").sourceFile).toBe("mod_http2.c");
    expect(findModule("mod_heartbeat").sourceFile).toBe("mod_heartbeat.c");
    expect(findModule("mod_sed").sourceFile).toBe("mod_sed.c");
    expect(catalog.module("mod_mpm_prefork.c")).toBeUndefined();
    expect(findModule("prefork.c").identifier).toBe("mpm_prefork_module");
  });

  it("compares module names with exact case, as <IfModule> does", () => {
    expect(catalog.module("Alias_Module")).toBeUndefined();
    expect(catalog.module("MOD_ALIAS.C")).toBeUndefined();
  });
});

describe("the shipped data as a whole", () => {
  const ARGS = new Set([
    "RAW_ARGS",
    "TAKE1",
    "TAKE2",
    "TAKE12",
    "TAKE3",
    "TAKE23",
    "TAKE123",
    "TAKE13",
    "ITERATE",
    "ITERATE2",
    "FLAG",
    "NO_ARGS",
    "TAKE_ARGV",
  ]);
  const CONTEXTS = new Set([
    "server config",
    "virtual host",
    "directory",
    ".htaccess",
    "proxy section",
  ]);
  const FORBIDDEN = new Set([
    "NOT_IN_VIRTUALHOST",
    "NOT_IN_LIMIT",
    "NOT_IN_DIRECTORY",
    "NOT_IN_LOCATION",
    "NOT_IN_FILES",
    "NOT_IN_HTACCESS",
    "NOT_IN_PROXY",
  ]);
  const OVERRIDES = new Set([
    "All",
    "AuthConfig",
    "FileInfo",
    "Indexes",
    "Limit",
    "Options",
  ]);
  const documented = catalog.directives.filter((entry) => !entry.undocumented);

  it("is taken from a 2.4 release", () => {
    expect(catalog.httpdVersion).toMatch(/^2\.4\.\d+$/);
  });

  it("has at least 730 directives and 130 modules", () => {
    expect(catalog.directives.length).toBeGreaterThanOrEqual(730);
    expect(catalog.modules.length).toBeGreaterThanOrEqual(130);
    expect(documented.length).toBeGreaterThanOrEqual(730);
    expect(documented.filter((entry) => entry.section)).toHaveLength(27);
  });

  it("names an existing module for every directive", () => {
    const missing = catalog.directives.filter(
      (entry) => catalog.module(entry.module)?.name !== entry.module,
    );
    expect(missing.map((entry) => entry.name)).toEqual([]);
  });

  it("links every entry to the 2.4 manual", () => {
    const base = "https://httpd.apache.org/docs/2.4/";
    const wrong = [...catalog.directives, ...catalog.modules].filter(
      (entry) => !since22(entry) && !entry.docUrl.startsWith(`${base}mod/`),
    );
    expect(wrong.map((entry) => entry.name)).toEqual([]);
    const upgraded = catalog.directives.filter(since22);
    expect(upgraded).toHaveLength(15);
    for (const entry of upgraded) {
      expect(entry.docUrl).toMatch(
        /^https:\/\/httpd\.apache\.org\/docs\/2\.4\/upgrading\.html#(?:config|misc|authz)$/,
      );
    }
    for (const entry of documented) {
      expect(entry.docUrl).toContain(`#${entry.name.toLowerCase()}`);
    }
  });

  /** What is wrong with one record, as "name (module): fault" lines. */
  const faults = (entry: CatalogDirective): string[] =>
    [
      /^[A-Za-z]\w*$/.test(entry.name) ? "" : "name",
      entry.args === null || ARGS.has(entry.args) ? "" : "args",
      (entry.allowed === null) === (entry.args === null) ? "" : "allowed",
      entry.contexts.every((context) => CONTEXTS.has(context))
        ? ""
        : "contexts",
      entry.forbidden.every((name) => FORBIDDEN.has(name)) ? "" : "forbidden",
      (entry.allowed?.allowOverride ?? []).every((name) => OVERRIDES.has(name))
        ? ""
        : "allowOverride",
      typeof entry.description === "string" ? "" : "description",
      entry.syntax === "" ? "syntax" : "",
      typeof entry.section === "boolean" ? "" : "section",
      typeof entry.conditional === "boolean" ? "" : "conditional",
    ]
      .filter((fault) => fault !== "")
      .map((fault) => `${entry.name} (${entry.module}): ${fault}`);

  it("holds only values the types allow", () => {
    expect(catalog.directives.flatMap(faults)).toEqual([]);
  });

  it("has one record per name, kind and module", () => {
    const keys = catalog.directives.map(
      (entry) => `${entry.name.toLowerCase()}|${entry.section}|${entry.module}`,
    );
    expect(new Set(keys).size).toBe(keys.length);
    const doubled = documented.filter(
      (entry) => catalog.definitions(entry.name).length > 1 && !entry.section,
    );
    expect([...new Set(doubled.map((entry) => entry.name))].toSorted()).toEqual(
      [
        "HeartbeatStorage",
        "LuaHookAccessChecker",
        "LuaHookAuthChecker",
        "LuaHookCheckUserID",
        "LuaHookFixups",
        "LuaHookMapToStorage",
        "LuaHookTranslateName",
        "LuaHookTypeChecker",
        "LuaQuickHandler",
        // The directive is in the manual; the section <MDomain> is not.
        "MDomain",
      ],
    );
  });

  it("lists the directives by name, a directive before a section of the same name", () => {
    const keys = catalog.directives.map(
      (entry) => `${entry.name.toLowerCase()} ${Number(entry.section)}`,
    );
    const sorted = keys.toSorted((a, b) => a.localeCompare(b));
    expect(keys).toEqual(sorted);
  });

  it("keeps summaries short and free of leftover markup", () => {
    const withSummary = documented.filter(
      (entry) => entry.summary !== undefined,
    );
    expect(withSummary.length).toBeGreaterThan(700);
    const namesWhere = (wrong: (summary: string) => boolean): string[] =>
      withSummary
        .filter((entry) => wrong(entry.summary ?? ""))
        .map((entry) => entry.name);
    // The limit is 400 characters. Only a first sentence that is longer by
    // itself goes over it, because a summary is never cut inside a sentence.
    const long = withSummary.filter((entry) => entry.summary!.length > 400);
    expect(long.map((entry) => entry.name).toSorted()).toEqual([
      "DefaultLanguage",
      "ListenCoresBucketsRatio",
      "ProxyPassInterpolateEnv",
      "ProxyWebsocketFallbackToProxyHttp",
      "RemoteIPHeader",
    ]);
    expect(long.filter((entry) => sentences(entry.summary!) > 1)).toEqual([]);
    expect(namesWhere((summary) => summary.length > 700)).toEqual([]);
    expect(namesWhere((summary) => !/[A-Za-z]/.test(summary))).toEqual([]);
    expect(
      namesWhere((summary) => /&(?:nbsp|mdash|lt|gt|amp);/.test(summary)),
    ).toEqual([]);
    // An odd number of backticks would mean a code span cut in two.
    expect(
      namesWhere((summary) => (summary.match(/`/g) ?? []).length % 2 === 1),
    ).toEqual([]);
  });

  it("ends every summary at the end of a sentence", () => {
    const cut = documented.filter(
      (entry) =>
        entry.summary !== undefined &&
        !/[.!?][)"'*`]*$/.test(entry.summary.trim()),
    );
    expect(cut.map((entry) => entry.name)).toEqual([]);
    // These two used to stop at "For example: In" and at a colon.
    expect(find("Else", true).summary).toMatch(/has not been applied\.\s*$/);
    expect(find("TimeOut").summary).toBe(
      "The `TimeOut` directive defines the length of time Apache httpd will wait for I/O in various circumstances. ".trim(),
    );
    // An abbreviation ends no sentence.
    expect(find("AuthDigestDomain").summary).toMatch(/\*i\.e\.\* .+\.$/s);
  });

  it("gives no summary where the manual's text starts with a line that only announces a list", () => {
    const none = documented.filter((entry) => entry.summary === undefined);
    expect(none.map((entry) => entry.name).toSorted()).toEqual([
      "CacheIgnoreURLSessionIdentifiers",
      "LDAPTrustedMode",
      "LuaHookCheckUserID",
      "MDActivationDelay",
      "MDCertificateCheck",
      "ProxyHTMLFixups",
    ]);
  });

  it("stays a file of modest size", () => {
    const file = new URL("../../data/catalog.json", import.meta.url);
    expect(fs.statSync(file).size).toBeLessThan(720 * 1024);
  });
});

describe("modules", () => {
  it("marks only the modules that every build has as built in", () => {
    const builtIn = catalog.modules.filter((module) => module.builtIn);
    expect(builtIn.map((module) => module.name).toSorted()).toEqual([
      "core",
      "http_core",
      "mod_so",
    ]);
    expect(findModule("mod_alias").builtIn).toBe(false);
    expect(findModule("prefork").builtIn).toBe(false);
  });

  it("knows the core modules by the names <IfModule> accepts", () => {
    expect(findModule("core.c").name).toBe("core");
    expect(findModule("core_module").name).toBe("core");
    expect(findModule("http_core.c")).toBe(findModule("http_module"));
    expect(findModule("mod_so.c").identifier).toBe("so_module");
  });

  it("gives the documentation page mpm_common no identifier", () => {
    const common = findModule("mpm_common");
    expect(common.identifier).toBeNull();
    expect(common.sourceFile).toBeNull();
    const withoutIdentifier = catalog.modules.filter(
      (module) => module.identifier === null,
    );
    expect(withoutIdentifier).toEqual([common]);
  });

  it("keeps the manual's status, the deprecated ones included", () => {
    const deprecated = catalog.modules
      .filter((module) => module.status === "Deprecated")
      .map((module) => module.name);
    expect(deprecated.toSorted()).toEqual([
      "mod_access_compat",
      "mod_cern_meta",
      "mod_imagemap",
      "mod_privileges",
      "mod_proxy_wstunnel",
    ]);
    expect(findModule("mod_nw_ssl").identifier).toBe("nwssl_module");
  });
});

describe("argument kinds, as the server's tables give them", () => {
  it.each([
    ["SetEnvIf", "RAW_ARGS"],
    ["Header", "RAW_ARGS"],
    ["Require", "RAW_ARGS"],
    ["KeepAlive", "FLAG"],
    ["SSLProxyEngine", "FLAG"],
    ["ServerAdmin", "TAKE1"],
    ["LoadModule", "TAKE2"],
    ["SetEnv", "TAKE12"],
    ["Redirect", "TAKE123"],
    ["AddType", "ITERATE2"],
    ["IndexIgnore", "ITERATE"],
    ["Listen", "TAKE_ARGV"],
  ])("%s is %s", (name, kind) => {
    expect(find(name).args).toBe(kind);
  });

  it("keeps the table's NO_ARGS for the three directives written with it", () => {
    const names = catalog.directives
      .filter((entry) => entry.args === "NO_ARGS")
      .map((entry) => entry.name);
    expect(names.toSorted()).toEqual([
      "AuthnCacheEnable",
      "Example",
      "SSLRequireSSL",
    ]);
  });

  it("counts the arguments of no section but <IfVersion>", () => {
    const counted = catalog.directives.filter(
      (entry) => entry.section && entry.args !== "RAW_ARGS",
    );
    expect(counted.map((entry) => entry.name)).toEqual(["IfVersion"]);
    expect(find("IfVersion", true).args).toBe("TAKE123");
  });

  it("has no table entry for two names of the manual", () => {
    const missing = catalog.directives.filter(
      (entry) => entry.args === null && entry.removedIn === undefined,
    );
    expect(missing.map((entry) => entry.name).toSorted()).toEqual([
      "LuaHookPreTranslate",
      "MDCertificateMonitor",
    ]);
    expect(find("LuaHookPreTranslateName").args).toBe("TAKE2");
  });
});

describe("places, as the server's tables give them", () => {
  it("does not allow <Directory> inside a directory section", () => {
    const directory = find("Directory", true);
    expect(directory.allowed).toMatchObject({
      serverLevel: true,
      directoryLevel: false,
      htaccess: false,
    });
    expect(directory.forbidden).toEqual([
      "NOT_IN_LIMIT",
      "NOT_IN_DIRECTORY",
      "NOT_IN_LOCATION",
      "NOT_IN_FILES",
      "NOT_IN_PROXY",
    ]);
    expect(directory.forbidden).not.toContain("NOT_IN_VIRTUALHOST");
  });

  it.each(["Files", "FilesMatch", "If", "ElseIf", "Else"])(
    "allows <%s> in directory sections and .htaccess",
    (name) => {
      expect(find(name, true).allowed).toEqual({
        serverLevel: true,
        directoryLevel: true,
        accessConf: false,
        htaccess: true,
        allowOverride: ["All"],
        proxyOnly: false,
        execOnRead: false,
      });
    },
  );

  it("keeps <Files> and <If> out of the sections the server names", () => {
    expect(find("Files", true).forbidden).toEqual([
      "NOT_IN_LIMIT",
      "NOT_IN_LOCATION",
    ]);
    expect(find("If", true).forbidden).toEqual(["NOT_IN_LIMIT"]);
  });

  it.each(["VirtualHost", "AuthnProviderAlias", "AuthzProviderAlias"])(
    "refuses <%s> inside <VirtualHost>",
    (name) => {
      const section = find(name, true);
      expect(section.forbidden).toContain("NOT_IN_VIRTUALHOST");
      expect(section.allowed?.directoryLevel).toBe(false);
    },
  );

  it("allows <Limit> and <RequireAll> only where authorization goes", () => {
    expect(find("Limit", true).allowed).toMatchObject({
      serverLevel: false,
      directoryLevel: true,
      htaccess: true,
      allowOverride: ["AuthConfig", "Limit"],
    });
    expect(find("RequireAll", true).allowed).toMatchObject({
      serverLevel: false,
      directoryLevel: true,
      allowOverride: ["AuthConfig"],
    });
  });

  it.each(["ServerAdmin", "KeepAlive", "ServerTokens", "Listen"])(
    "keeps %s out of directory sections",
    (name) => {
      expect(find(name).allowed).toMatchObject({
        serverLevel: true,
        directoryLevel: false,
        htaccess: false,
        allowOverride: [],
      });
    },
  );

  it("keeps authorization directives out of the server level", () => {
    expect(find("AuthType").allowed).toMatchObject({
      serverLevel: false,
      directoryLevel: true,
      htaccess: true,
      allowOverride: ["AuthConfig"],
    });
    expect(find("Order").allowed?.allowOverride).toEqual(["Limit"]);
    expect(find("AllowOverride").allowed).toMatchObject({
      serverLevel: false,
      directoryLevel: true,
      htaccess: false,
    });
    expect(find("AllowOverride").forbidden).toEqual(["NOT_IN_HTACCESS"]);
  });

  it("names the AllowOverride class that opens .htaccess", () => {
    expect(find("Options").allowed?.allowOverride).toEqual(["Options"]);
    expect(find("ErrorDocument").allowed?.allowOverride).toEqual(["FileInfo"]);
    expect(find("DirectoryIndex").allowed?.allowOverride).toEqual(["Indexes"]);
    expect(find("ServerSignature").allowed?.allowOverride).toEqual(["All"]);
  });

  it("marks the sixteen proxy-section directives", () => {
    const listed = catalog.directives.filter((entry) =>
      entry.contexts.includes("proxy section"),
    );
    const proxyOnly = catalog.directives.filter(
      (entry) => entry.allowed?.proxyOnly,
    );
    expect(listed).toHaveLength(16);
    expect(proxyOnly).toEqual(listed);
    expect(listed.every((entry) => entry.name.startsWith("SSLProxy"))).toBe(
      true,
    );
  });

  it("marks the nineteen documented names that run while the file is read", () => {
    const names = catalog.directives
      .filter((entry) => entry.allowed?.execOnRead && !entry.undocumented)
      .map((entry) => (entry.section ? `<${entry.name}>` : entry.name));
    expect(names.toSorted()).toEqual(
      [
        "<IfDefine>",
        "<IfDirective>",
        "<IfFile>",
        "<IfModule>",
        "<IfSection>",
        "<IfVersion>",
        "<Macro>",
        "DefaultRuntimeDir",
        "Define",
        "Include",
        "IncludeOptional",
        "LoadFile",
        "LoadModule",
        "LuaAuthzProvider",
        "ServerRoot",
        "UNCList",
        "UnDefine",
        "UndefMacro",
        "Use",
      ].toSorted(),
    );
  });

  it("records the handler's own check against <VirtualHost>", () => {
    const names = [
      "ServerTokens",
      "Listen",
      "ThreadsPerChild",
      "User",
      "ServerAdmin",
      "KeepAlive",
      "DocumentRoot",
      "ForceType",
    ];
    expect(names.filter(refusedInVirtualHost)).toEqual([
      "ServerTokens",
      "Listen",
      "ThreadsPerChild",
      "User",
    ]);
  });

  it("leaves out a check that only some builds make", () => {
    // The check of SSLCompression is compiled out with every current OpenSSL.
    expect(find("SSLCompression").forbidden).toEqual([]);
  });

  it("keeps the manual's contexts next to the table's answer", () => {
    expect(find("SSLUserName").contexts).toEqual([
      "server config",
      "directory",
      ".htaccess",
    ]);
    expect(find("ServerAlias").contexts).toEqual(["virtual host"]);
    expect(find("Limit", true).override).toEqual(["AuthConfig", "Limit"]);
    // The manual lists .htaccess for it; the table does not allow it there.
    expect(find("CacheEnable").allowed?.htaccess).toBe(false);
  });
});

describe("other facts from the two sources", () => {
  it("names the modules that provide a directive when that is not its own module", () => {
    expect(find("KeepAlive").module).toBe("core");
    expect(find("KeepAlive").providers).toEqual(["http_module"]);
    expect(find("Listen").providers).toEqual(
      expect.arrayContaining([
        "mpm_event_module",
        "mpm_prefork_module",
        "mpm_worker_module",
      ]),
    );
    expect(find("ScriptLog").providers).toEqual(["cgi_module", "cgid_module"]);
    expect(find("DavLockDiscovery").providers).toEqual(["dav_module"]);
    expect(find("ServerAdmin").providers).toBeUndefined();
    expect(find("Header").providers).toBeUndefined();
  });

  it("gives the table's spelling where it differs from the manual's", () => {
    expect(find("TimeOut").tableName).toBe("Timeout");
    expect(find("Order").tableName).toBe("order");
    expect(find("ListenBackLog").tableName).toBe("ListenBacklog");
    expect(find("ServerName").tableName).toBeUndefined();
    const differing = catalog.directives.filter((entry) => entry.tableName);
    expect(differing).toHaveLength(22);
    for (const entry of differing) {
      expect(entry.tableName?.toLowerCase()).toBe(entry.name.toLowerCase());
    }
  });

  it("knows the old names the server still accepts", () => {
    const maxClients = find("MaxClients");
    expect(maxClients.undocumented).toBe(true);
    // The upgrading page says more than the table's "Deprecated name of".
    expect(maxClients.deprecated).toMatch(
      /^MaxClients has been renamed to MaxRequestWorkers, .*\.$/,
    );
    expect(maxClients.args).toBe("TAKE1");
    expect(maxClients.contexts).toEqual(["server config"]);
    expect(find("MaxRequestsPerChild").deprecated).toContain(
      "MaxConnectionsPerChild",
    );
    expect(find("MaxRequestWorkers").deprecated).toBeNull();
  });

  it("knows the names the server keeps only to refuse them", () => {
    expect(find("Port").removed).toBe(
      "Port was replaced with Listen in Apache 2.0",
    );
    expect(find("Port").deprecated).toBeNull();
    const kept = catalog.directives.filter(
      (entry) => entry.removed && entry.removedIn === undefined,
    );
    expect(kept.map((entry) => entry.name).toSorted()).toEqual([
      "FancyIndexing",
      "Port",
      "SSLLog",
      "SSLLogLevel",
    ]);
    expect(kept.every((entry) => entry.args !== null)).toBe(true);
  });

  it("knows the names of httpd 2.2 that the upgrading page says are gone", () => {
    const gone = catalog.directives.filter(
      (entry) => entry.removedIn === "2.4",
    );
    expect(gone.map((entry) => entry.name).toSorted()).toEqual([
      "AcceptMutex",
      "AuthzDBDAuthoritative",
      "AuthzDBMAuthoritative",
      "AuthzGroupFileAuthoritative",
      "AuthzLDAPAuthoritative",
      "AuthzOwnerAuthoritative",
      "AuthzUserAuthoritative",
      "DumpIOLogLevel",
      "LockFile",
      "RewriteLock",
      "RewriteLog",
      "RewriteLogLevel",
      "SSLMutex",
      "SSLStaplingMutex",
      "WatchdogMutexPath",
    ]);
    for (const entry of gone) {
      // No table knows them, so there is nothing to say about their place.
      expect([entry.args, entry.allowed, entry.forbidden]).toEqual([
        null,
        null,
        [],
      ]);
      expect(entry.undocumented).toBe(true);
      expect(entry.deprecated).toBeNull();
      // The advice is the manual's, in whole sentences.
      expect(entry.removed).toMatch(/^[A-Z].*\.$/s);
      expect(entry.removed).toContain(entry.name);
    }
    expect(find("LockFile").removed).toMatch(
      /have been replaced with a single Mutex directive\./,
    );
    expect(find("RewriteLogLevel").removed).toBe(
      "The RewriteLog and RewriteLogLevel directives have been removed. This functionality is now provided by configuring the appropriate level of logging for the mod_rewrite module using the LogLevel directive.",
    );
    expect(find("DumpIOLogLevel").removed).toBe(
      "DumpIOLogLevel is no longer supported. Data is always logged at LogLevel trace7.",
    );
    expect(find("AuthzUserAuthoritative").removed).toMatch(
      /replaced by the more expressive RequireAny, RequireNone, and RequireAll\.$/,
    );
    // A name the page says is still accepted is not among them.
    expect(find("MaxClients").removed).toBeUndefined();
    expect(find("Mutex").removed).toBeUndefined();
  });

  it("knows the one name that left during 2.4", () => {
    const left = catalog.directives.filter(
      (entry) => entry.removedIn !== undefined && entry.removedIn !== "2.4",
    );
    expect(left.map((entry) => [entry.name, entry.removedIn])).toEqual([
      ["AuthDigestNonceFormat", "2.4.69"],
    ]);
    expect(left[0]!.docUrl).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_auth_digest.html",
    );
    expect(left[0]!.removed).toContain("Remove the line.");
  });

  it("says for every deprecated name what to do instead", () => {
    const notes = Object.fromEntries(
      catalog.directives
        .filter((entry) => entry.deprecated !== null)
        .map((entry) => [entry.name, entry.deprecated]),
    );
    expect(Object.keys(notes).toSorted()).toEqual([
      "DefaultType",
      "H2SerializeHeaders",
      "H2SessionExtraFiles",
      "MDDriveMode",
      "MaxClients",
      "MaxRequestsPerChild",
      "NameVirtualHost",
      "SSLCertificateChainFile",
      "SSLRequire",
    ]);
    // No note is a bare marker, and each is whole sentences.
    for (const note of Object.values(notes)) {
      expect(note).not.toMatch(/^DEPRECATED|^\(?obsolete|^disabled/i);
      expect(note).toMatch(/^[A-Z].{20,}\.$/s);
    }
    expect(notes.NameVirtualHost).toBe(
      "The NameVirtualHost directive no longer has any effect, other than to emit a warning. Any address/port combination appearing in multiple virtual hosts is implicitly treated as a name-based virtual host.",
    );
    expect(notes.DefaultType).toMatch(
      /^The DefaultType directive no longer has any effect, .* You need to use other configuration settings to replace it in 2\.4\.$/,
    );
    // The server's own words, where the manual has none.
    expect(notes.H2SessionExtraFiles).toBe(
      "H2SessionExtraFiles is obsolete and will be ignored.",
    );
    expect(notes.MDDriveMode).toContain("the old name for MDRenewMode");
    expect(notes.MaxRequestsPerChild).toContain("MaxConnectionsPerChild");
    expect(notes.SSLCertificateChainFile).toContain("SSLCertificateFile");
    expect(notes.SSLRequire).toContain("Require expr");
    expect(find("SSLCertificateFile").deprecated).toBeNull();
  });

  it("says in a sentence what to do about every name that is gone or deprecated", () => {
    const wrong = catalog.directives.filter(
      (entry) => entry.removed !== undefined || entry.deprecated !== null,
    );
    expect(wrong).toHaveLength(29);
    for (const entry of wrong) {
      const { advice } = entry;
      // One or two short sentences, the last one an instruction.
      expect(advice, `${entry.name}`).toMatch(/^[A-Z][^\n]*\.$/);
      expect(advice!.length, `${entry.name}`).toBeLessThanOrEqual(110);
      expect(advice!.split(/\.\s+(?=[A-Z])/).length).toBeLessThanOrEqual(2);
      expect(advice, `${entry.name}`).toMatch(/\b(?:use|remove|set|add)\b/i);
      // It follows a sentence that names the directive, so it does not start with the name.
      expect(advice!.startsWith(entry.name)).toBe(false);
      // The names to use instead are ones the catalog has and still recommends.
      for (const name of entry.replacedBy ?? []) {
        const target = catalog
          .definitions(name)
          .find((candidate) => candidate.name === name);
        expect(target, `${entry.name} -> ${name}`).toBeDefined();
        expect(target!.removed).toBeUndefined();
        expect(target!.deprecated).toBeNull();
        expect(advice).toContain(name);
      }
      // With no name to use instead, the line has to go.
      expect(entry.replacedBy).not.toEqual([]);
      const goes = advice!.endsWith("Remove the line.");
      expect(goes || entry.replacedBy !== undefined, `${entry.name}`).toBe(
        true,
      );
    }
    // Every name with a release it left in has both facts a hover needs.
    for (const entry of catalog.directives) {
      if (entry.removedIn === undefined) continue;
      expect(entry.advice, `${entry.name}`).toBeDefined();
      expect(entry.removedIn).toMatch(/^2\.4(?:\.\d+)?$/);
    }
    // No other entry carries the fields.
    const others = catalog.directives.filter(
      (entry) =>
        !wrong.includes(entry) &&
        (entry.advice !== undefined || entry.replacedBy !== undefined),
    );
    expect(others).toEqual([]);
    expect(find("LockFile")).toMatchObject({
      removedIn: "2.4",
      advice: "Set the lock with Mutex instead, or remove the line.",
      replacedBy: ["Mutex"],
    });
    expect(find("AuthzUserAuthoritative").replacedBy).toEqual([
      "RequireAny",
      "RequireAll",
      "RequireNone",
    ]);
    expect(find("RewriteLog").advice).toBe(
      "Use LogLevel instead, such as LogLevel rewrite:trace3.",
    );
    expect(find("Port")).toMatchObject({
      advice: "Use Listen instead.",
      replacedBy: ["Listen"],
    });
    expect(find("NameVirtualHost").advice).toBe(
      "It has no effect any more. Remove the line.",
    );
    expect(find("NameVirtualHost").replacedBy).toBeUndefined();
    expect(find("AuthDigestNonceFormat")).toMatchObject({
      removedIn: "2.4.69",
      advice: "No release ever accepted it. Remove the line.",
    });
    expect(find("MaxClients").replacedBy).toEqual(["MaxRequestWorkers"]);
  });

  it("names every part of the release it was built from, in its notice and its README", () => {
    const notice = read("NOTICE");
    expect(notice).toContain("docs/manual/mod/*.xml");
    expect(notice).toContain("docs/manual/upgrading.xml");
    expect(notice).toContain("command tables");
    const readme = read("README.md");
    expect(readme).toContain("Three parts of that");
    expect(readme).not.toMatch(/Two parts/);
    for (const part of [
      "`docs/manual/mod/*.xml`",
      "`docs/manual/upgrading.xml`",
      "command tables in the C source",
    ]) {
      expect(readme).toContain(part);
    }
    // The data really holds text from the third part.
    expect(
      catalog.directives.filter((entry) =>
        entry.docUrl.includes("/upgrading.html"),
      ).length,
    ).toBeGreaterThan(0);
  });

  it("has the sections that only the tables know", () => {
    const mdomain = find("MDomain", true);
    expect(mdomain.module).toBe("mod_md");
    expect(mdomain.undocumented).toBe(true);
    expect(mdomain.rawBody).toBeUndefined();
    const lua = catalog.directives.filter((entry) => entry.rawBody);
    expect(lua.map((entry) => entry.name).toSorted()).toEqual([
      "LuaHookAccessChecker",
      "LuaHookAuthChecker",
      "LuaHookCheckUserID",
      "LuaHookFixups",
      "LuaHookMapToStorage",
      "LuaHookPreTranslateName",
      "LuaHookTranslateName",
      "LuaHookTypeChecker",
      "LuaQuickHandler",
    ]);
    expect(
      lua.every((entry) => entry.section && entry.module === "mod_lua"),
    ).toBe(true);
  });

  it("leaves out internal names and those of example modules", () => {
    expect(catalog.directive("Lua_____ByteCodeHack")).toBeUndefined();
    expect(catalog.directive("CaseFilter")).toBeUndefined();
  });

  it("marks names that only some builds have", () => {
    const names = [
      "SSLOpenSSLConfCmd",
      "ScriptInterpreterSource",
      "UNCList",
      "ISAPICacheFile",
      // Defined on both sides of an #ifdef, or by an MPM of every platform.
      "RLimitCPU",
      "ThreadsPerChild",
      "ServerName",
      "Listen",
    ];
    expect(names.filter((name) => find(name).conditional)).toEqual([
      "SSLOpenSSLConfCmd",
      "ScriptInterpreterSource",
      "UNCList",
      "ISAPICacheFile",
    ]);
  });

  it("leaves out a table entry that the file itself switches off", () => {
    // mod_authz_core.c has <RequireNotAll> under a macro it undefines a few
    // lines above. No build has it and the manual does not document it.
    expect(catalog.directive("RequireNotAll", true)).toBeUndefined();
    expect(catalog.directive("RequireNotAll")).toBeUndefined();
    expect(find("RequireAll", true).conditional).toBe(false);
    expect(find("RequireNone", true).conditional).toBe(false);
  });

  it("records a check of the place that a helper function makes", () => {
    expect(refusals("Alias")).toBe("NOT_IN_DIRECTORY NOT_IN_FILES");
    expect(refusals("ScriptAlias")).toBe("NOT_IN_DIRECTORY NOT_IN_FILES");
    expect(refusals("ProxyPass")).toBe("NOT_IN_DIRECTORY NOT_IN_FILES");
    expect(refusals("ProxyPassMatch")).toBe("NOT_IN_DIRECTORY NOT_IN_FILES");
    expect(refusals("MDCertificateAuthority")).toBe(
      "NOT_IN_DIRECTORY NOT_IN_LOCATION",
    );
    // The same check written in the handler itself was known before.
    expect(refusals("ProxyPassReverse")).toBe("NOT_IN_DIRECTORY NOT_IN_FILES");
    // The helper of Redirect tests nothing.
    expect(refusals("Redirect")).toBe("");
  });

  it("records a check under a condition that every current build meets", () => {
    expect(find("SSLVHostSNIPolicy").forbidden).toEqual([
      "NOT_IN_VIRTUALHOST",
      "NOT_IN_LIMIT",
      "NOT_IN_DIRECTORY",
      "NOT_IN_LOCATION",
      "NOT_IN_FILES",
      "NOT_IN_PROXY",
    ]);
  });

  it("tells ACCESS_CONF apart from the AllowOverride classes", () => {
    expect(flag("AllowOverride")).toEqual([true, ""]);
    expect(flag("ServerSignature")).toEqual([false, "All"]);
    expect(flag("AuthUserFile")).toEqual([false, "AuthConfig"]);
    expect(flag("Options")).toEqual([false, "Options"]);
    expect(flag("Listen")).toEqual([false, ""]);
    expect(flag("Directory", true)).toEqual([false, ""]);
    const named = catalog.directives.filter(
      (entry) => entry.allowed?.accessConf,
    );
    expect(named.length).toBeGreaterThan(90);
    // The table names it for directory sections, so that level is open.
    expect(named.filter((entry) => !entry.allowed!.directoryLevel)).toEqual([]);
  });

  it("keeps apart the module that provided AuthName up to 2.4.68", () => {
    const authName = find("AuthName");
    expect(authName.module).toBe("mod_authn_core");
    expect(authName.providers).toBeUndefined();
    expect(authName.earlierProviders).toEqual({
      auth_digest_module: "2.4.69",
    });
    expect(
      catalog.directives.filter((entry) => entry.earlierProviders),
    ).toHaveLength(1);
  });

  it("names the release from which the two RemoteIP lists are no longer read at once", () => {
    const early = catalog.directives.filter((entry) => entry.execOnReadBefore);
    expect(early.map((entry) => [entry.name, entry.execOnReadBefore])).toEqual([
      ["RemoteIPInternalProxyList", "2.4.71"],
      ["RemoteIPTrustedProxyList", "2.4.71"],
    ]);
    for (const entry of early) {
      expect(entry.allowed).toMatchObject({
        serverLevel: true,
        directoryLevel: false,
        execOnRead: false,
      });
    }
  });

  it("records the three handlers that test whether the place has a path", () => {
    const tested = catalog.directives.filter((entry) => entry.pathCheck);
    expect(
      tested.map((entry) => [entry.name, entry.pathCheck]).toSorted(),
    ).toEqual([
      ["RewriteBase", "required"],
      ["SSLCACertificateFile", "refused"],
      ["SSLCACertificatePath", "refused"],
    ]);
  });

  it("builds the manual's anchor, with the suffix of <MDomainSet>", () => {
    expect(find("MDomainSet", true).docUrl).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_md.html#mdomainsetsection",
    );
    expect(find("Listen").docUrl).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mpm_common.html#listen",
    );
  });

  it("gives a directive its own status or its module's", () => {
    expect(find("ContentDigest").status).toBe("Experimental");
    expect(find("ServerName").status).toBe("Core");
    expect(find("Order").status).toBe("Deprecated");
  });

  it("keeps the line breaks of a syntax and plain defaults", () => {
    expect(find("ProxyHTMLDocType").syntax).toBe(
      "ProxyHTMLDocType HTML|XHTML [Legacy]\nOR\nProxyHTMLDocType fpi [SGML|XML]",
    );
    expect(find("KeepAlive").syntax).toBe("KeepAlive On|Off");
    expect(find("KeepAlive").default).toBe("KeepAlive On");
    expect(find("Directory", true).syntax).toBe(
      "<Directory directory-path> ... </Directory>",
    );
  });

  it("summarises the usage text in Markdown", () => {
    expect(find("KeepAlive").summary).toMatch(/^The Keep-Alive extension/);
    expect(find("Directory", true).summary).toContain("`</Directory>`");
    // A link to another entry is kept; a link to the entry itself is not.
    expect(find("AllowOverride").summary).toContain(
      "[`AccessFileName`](https://httpd.apache.org/docs/2.4/mod/core.html#accessfilename)",
    );
    expect(find("SetEnvIf").summary).toMatch(/^The `SetEnvIf` directive/);
    expect(find("MaxClients").summary).toBeUndefined();
  });
});
