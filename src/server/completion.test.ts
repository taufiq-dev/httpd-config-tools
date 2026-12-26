import {
  CompletionItemKind,
  CompletionItemTag,
  InsertTextFormat,
  type CompletionItem,
} from "vscode-languageserver";
import { describe, expect, it } from "vitest";
import { defaultCatalog } from "../core/catalog-data.ts";
import { lint, type LintOptions } from "../core/lint.ts";
import { rules as structureRules } from "../core/rules/structure.ts";
import {
  completionsAt,
  resolveCompletion,
  sectionArgumentHint,
  standingAt,
  takesOnOrOff,
  type CompletionOptions,
} from "./completion.ts";
import { analysisAt, applyEdits, cursor } from "./test-support.ts";

function complete(
  marked: string,
  lintOptions: LintOptions = {},
  options: CompletionOptions = {},
): CompletionItem[] {
  const { analysis, point } = analysisAt(marked, lintOptions);
  return completionsAt(analysis, point, options);
}

const labels = (items: CompletionItem[]): string[] =>
  items.map((item) => item.label);

const pick = (items: CompletionItem[], label: string): CompletionItem => {
  const item = items.find((candidate) => candidate.label === label);
  if (!item) throw new Error(`No completion item "${label}".`);
  return item;
};

/** The text after the item is accepted. Snippet marks stay as they are. */
function accept(marked: string, item: CompletionItem): string {
  const edit = item.textEdit;
  if (!edit || !("range" in edit)) throw new Error("The item has no edit.");
  return applyEdits(cursor(marked).text, [edit]);
}

/** The file is the whole configuration, so its top is the top of the server config. */
const WHOLE: LintOptions = { wholeConfig: true };

describe("names at the start of a line", () => {
  it("offers directives and sections at the top of a server config", () => {
    const found = labels(complete("@@\n"));
    expect(found).toContain("Listen");
    expect(found).toContain("ServerName");
    expect(found).toContain("<VirtualHost>");
    expect(found).toContain("<Directory>");
  });

  it("leaves out what may only stand in a directory, at the top of a whole config", () => {
    const found = labels(complete("@@\n", WHOLE));
    expect(found).toContain("Listen");
    expect(found).not.toContain("Require");
    expect(found).not.toContain("<Limit>");
    expect(found).not.toContain("AuthType");
  });

  it("offers it after the rest at the top of a file that may be included in a section", () => {
    // A file without ServerRoot may be read inside a <Directory>. The
    // checker reports nothing there, so the names are offered, but last.
    const found = complete("@@\n");
    const sure = pick(found, "Listen").sortText!;
    for (const label of ["Require", "AuthType", "<Limit>", "RewriteBase"]) {
      expect(pick(found, label).sortText! > sure).toBe(true);
    }
    expect(pick(found, "RewriteEngine").sortText! < "2").toBe(true);
    // Inside a section of the file the place is known, included or not.
    expect(
      labels(complete("<VirtualHost *:80>\n  @@\n</VirtualHost>\n")),
    ).not.toContain("Require");
  });

  it("offers per-directory names inside <Directory>, and no server-only ones", () => {
    const found = labels(
      complete("<Directory /srv/www>\n  @@\n</Directory>\n"),
    );
    expect(found).toContain("Require");
    expect(found).toContain("Options");
    expect(found).toContain("<Limit>");
    expect(found).toContain("<Files>");
    expect(found).not.toContain("Listen");
    expect(found).not.toContain("<VirtualHost>");
    expect(found).not.toContain("<Directory>");
    expect(found).not.toContain("ServerName");
  });

  it("leaves out what a virtual host refuses", () => {
    const found = labels(
      complete("<VirtualHost *:80>\n  @@\n</VirtualHost>\n"),
    );
    expect(found).toContain("ServerName");
    expect(found).toContain("<Directory>");
    expect(found).not.toContain("Listen");
    expect(found).not.toContain("<VirtualHost>");
    // httpd -t: "ExtendedStatus cannot occur within <VirtualHost> section".
    expect(found).not.toContain("ExtendedStatus");
    // httpd -t takes ServerRoot here: it runs while the file is read, when
    // the server does not yet know that it is inside a virtual host.
    expect(found).toContain("ServerRoot");
  });

  it("leaves out at server level what a module accepts in a directory only", () => {
    // httpd -t: "RewriteBase: only valid in per-directory config files".
    for (const text of ["@@\n", "<VirtualHost *:80>\n  @@\n</VirtualHost>\n"]) {
      const found = labels(complete(text, WHOLE));
      expect(found).not.toContain("RewriteBase");
      expect(found).toContain("RewriteEngine");
      // The manual lists it for directories; the server takes it here too.
      expect(found).toContain("ForceType");
    }
    expect(
      labels(complete("<Directory /srv/www>\n  @@\n</Directory>\n")),
    ).toContain("RewriteBase");
  });

  it("offers ServerAlias in a virtual host only, when the file is the whole config", () => {
    // httpd -t: "ServerAlias only used in <VirtualHost>".
    expect(labels(complete("@@\n", WHOLE))).not.toContain("ServerAlias");
    expect(
      labels(complete("<VirtualHost *:80>\n  @@\n</VirtualHost>\n", WHOLE)),
    ).toContain("ServerAlias");
    // An included file may start inside a virtual host.
    expect(labels(complete("@@\n"))).toContain("ServerAlias");
  });

  it("offers only authorization directives inside <RequireAll>", () => {
    // httpd -t: "Options not allowed in <RequireAll> context".
    const found = labels(
      complete(
        "<Directory /srv/www>\n<RequireAll>\n  @@\n</RequireAll>\n</Directory>\n",
      ),
    );
    expect(found).toContain("Require");
    expect(found).toContain("<RequireAny>");
    expect(found).toContain("<RequireNone>");
    expect(found).not.toContain("Options");
    expect(found).not.toContain("RewriteEngine");
    expect(found).not.toContain("Header");
    expect(found).not.toContain("DirectoryIndex");
  });

  it("offers a proxy directive of the server level outside <Proxy> too", () => {
    for (const text of [
      "@@\n",
      "<VirtualHost *:443>\n  @@\n</VirtualHost>\n",
    ]) {
      expect(labels(complete(text))).toContain("SSLProxyEngine");
    }
    expect(labels(complete("<Proxy *>\n  @@\n</Proxy>\n"))).toContain(
      "SSLProxyEngine",
    );
    expect(
      labels(complete("<Directory /srv/www>\n  @@\n</Directory>\n")),
    ).not.toContain("SSLProxyEngine");
  });

  it("leaves out what a directive's own code refuses in <Directory> and <Files>", () => {
    // httpd -t: "ProxyPass cannot occur within <Directory> section".
    const inDirectory = labels(
      complete("<Directory /srv/www>\n  @@\n</Directory>\n"),
    );
    expect(inDirectory).not.toContain("ProxyPass");
    expect(inDirectory).not.toContain("Alias");
    const inLocation = labels(complete("<Location /app>\n  @@\n</Location>\n"));
    expect(inLocation).toContain("ProxyPass");
    expect(inLocation).toContain("Alias");
  });

  it("offers only what .htaccess allows in a .htaccess file", () => {
    const found = labels(complete("@@\n", { fileKind: "htaccess" }));
    expect(found).toContain("RewriteRule");
    expect(found).toContain("Require");
    expect(found).toContain("<Files>");
    expect(found).not.toContain("Listen");
    expect(found).not.toContain("<Directory>");
    expect(found).not.toContain("DocumentRoot");
  });

  it("never offers a name the server no longer accepts, and marks deprecated ones", () => {
    const found = complete("@@\n");
    expect(labels(found)).not.toContain("Port");
    expect(pick(found, "NameVirtualHost").tags).toEqual([
      CompletionItemTag.Deprecated,
    ]);
    expect(pick(found, "Listen").tags).toBeUndefined();
  });

  it("lists each name once", () => {
    const found = labels(complete("@@\n"));
    expect(new Set(found).size).toBe(found.length);
  });

  it("replaces the word under the cursor, keeping the indentation", () => {
    const marked = "  Serv@@Na on\n";
    const item = pick(complete(marked), "ServerName");
    expect(accept(marked, item)).toBe("  ServerName on\n");
    expect(item.kind).toBe(CompletionItemKind.Keyword);
    expect(item.detail).toBe(
      "Hostname and port that the server uses to identify itself",
    );
  });

  it("puts a directive of a module that is not loaded last, and says so", () => {
    const marked =
      "ServerRoot /usr/local/apache2\nLoadModule alias_module modules/mod_alias.so\n@@\n";
    const found = complete(marked);
    const missing = pick(found, "RewriteRule");
    const loaded = pick(found, "Alias");
    expect(missing.detail).toContain("(mod_rewrite is not loaded)");
    expect(loaded.detail).not.toContain("not loaded");
    expect(missing.sortText! > loaded.sortText!).toBe(true);
  });

  it("offers nothing where a name cannot start", () => {
    expect(complete("Listen 80 \\\n  @@\n")).toEqual([]);
  });
});

describe("sections", () => {
  it("inserts the opening and the closing tag as a snippet", () => {
    const marked = "@@\n";
    const item = pick(complete(marked), "<VirtualHost>");
    expect(item.insertTextFormat).toBe(InsertTextFormat.Snippet);
    expect(item.kind).toBe(CompletionItemKind.Struct);
    expect(accept(marked, item)).toBe(
      "<VirtualHost ${1:addr[:port]}>\n\t$0\n</VirtualHost>\n",
    );
  });

  it("gives a tag without arguments no placeholder", () => {
    const marked = "<Directory /srv/www>\n  <Req@@\n</Directory>\n";
    const item = pick(complete(marked), "<RequireAll>");
    expect(accept(marked, item)).toBe(
      "<Directory /srv/www>\n  <RequireAll>\n\t$0\n</RequireAll>\n</Directory>\n",
    );
  });

  it("offers only sections after <", () => {
    const found = complete("<@@\n");
    expect(labels(found)).toContain("<IfModule>");
    expect(found.every((item) => item.label.startsWith("<"))).toBe(true);
    expect(pick(found, "<IfModule>").filterText).toBe("<IfModule");
  });

  it("replaces the < that is already typed", () => {
    const marked = "<IfMod@@\n";
    expect(accept(marked, pick(complete(marked), "<IfModule>"))).toBe(
      "<IfModule ${1:module-file|module-identifier}>\n\t$0\n</IfModule>\n",
    );
  });

  it("writes only the name on a tag that has its arguments already", () => {
    for (const [marked, result] of [
      [
        "<Dir@@ectory /srv/www>\n</Directory>\n",
        "<DirectoryMatch /srv/www>\n</Directory>\n",
      ],
      ["<Dir@@ /srv/www>\n", "<DirectoryMatch /srv/www>\n"],
      ["<Dir@@>\n", "<DirectoryMatch>\n"],
      ["  <@@ /srv/www>\n", "  <DirectoryMatch /srv/www>\n"],
    ] as const) {
      const item = pick(complete(marked), "<DirectoryMatch>");
      expect(item.insertTextFormat).toBeUndefined();
      expect(accept(marked, item)).toBe(result);
    }
    // Nothing but spaces after the name: the whole section is still written.
    const marked = "<Dir@@   \n";
    const item = pick(complete(marked), "<DirectoryMatch>");
    expect(item.insertTextFormat).toBe(InsertTextFormat.Snippet);
    expect(accept(marked, item)).toContain("</DirectoryMatch>");
  });

  it("inserts plain text for an editor without snippets", () => {
    const marked = "<@@\n";
    const found = complete(marked, {}, { snippets: false });
    const item = pick(found, "<VirtualHost>");
    expect(item.insertTextFormat).toBeUndefined();
    expect(accept(marked, item)).toBe("<VirtualHost \n");
    const inside = "<Directory /srv/www>\n<@@\n</Directory>\n";
    expect(
      accept(
        inside,
        pick(complete(inside, {}, { snippets: false }), "<RequireAll>"),
      ),
    ).toBe("<Directory /srv/www>\n<RequireAll>\n</Directory>\n");
  });
});

describe("sectionArgumentHint", () => {
  it("takes the first word the tag asks for", () => {
    expect(
      sectionArgumentHint("<Directory directory-path> ... </Directory>"),
    ).toBe("directory-path");
    expect(
      sectionArgumentHint(
        "<IfModule [!]module-file|module-identifier> ... </IfModule>",
      ),
    ).toBe("module-file|module-identifier");
    expect(
      sectionArgumentHint("<IfVersion [[!]operator] version> ... </IfVersion>"),
    ).toBe("version");
    expect(
      sectionArgumentHint("<LuaHookFixups ...> ... </LuaHookFixups>"),
    ).toBeNull();
    expect(sectionArgumentHint("<RequireAll> ... </RequireAll>")).toBeNull();
    expect(sectionArgumentHint("<Proxy wildcard-url> ...</Proxy>")).toBe(
      "wildcard-url",
    );
  });
});

/** What the model knows about the place of the cursor. */
const context = (marked: string, options: LintOptions = {}) => {
  const { analysis, point } = analysisAt(marked, options);
  return analysis.model.inside(analysis.enclosing(point.line).at(-1) ?? null);
};

describe("standingAt", () => {
  const catalog = defaultCatalog();
  const known = { topKnown: true };

  it("gives the checker's answer for a directive", () => {
    const listen = catalog.directive("Listen", false)!;
    expect(standingAt(listen, context("@@\n"), known)).toBe("yes");
    expect(
      standingAt(listen, context("<VirtualHost *:80>\n@@\n</VirtualHost>\n")),
    ).toBe("no");
    expect(standingAt(listen, context("@@\n", { fileKind: "htaccess" }))).toBe(
      "no",
    );
  });

  it("refuses <Directory> inside <Location> and <Files>", () => {
    const directory = catalog.directive("Directory", true)!;
    expect(
      standingAt(directory, context("<Location />\n@@\n</Location>\n")),
    ).toBe("no");
    expect(standingAt(directory, context("<Files a>\n@@\n</Files>\n"))).toBe(
      "no",
    );
    expect(
      standingAt(directory, context("<IfModule mod_dir.c>\n@@\n</IfModule>\n")),
    ).toBe("yes");
  });

  it("says elsewhere at the top of a file that may be included in a section", () => {
    const require = catalog.directive("Require", false)!;
    const listen = catalog.directive("Listen", false)!;
    expect(standingAt(require, context("@@\n"), known)).toBe("no");
    expect(standingAt(require, context("@@\n"))).toBe("elsewhere");
    expect(standingAt(listen, context("@@\n"))).toBe("yes");
    // The server takes ServerAlias in a virtual host only.
    const alias = catalog.directive("ServerAlias", false)!;
    expect(standingAt(alias, context("@@\n"))).toBe("elsewhere");
  });

  it("allows everything inside a macro, where the place of use is not known", () => {
    const require = catalog.directive("Require", false)!;
    expect(
      standingAt(require, context("<Macro Lock $dir>\n@@\n</Macro>\n"), known),
    ).toBe("yes");
  });

  it("keeps out of a .htaccess file what only AllowOverrideList lets in", () => {
    // The server takes such a line when AllowOverrideList names it, and
    // the checker warns. A warning is no reason to offer the name.
    const top = context("@@\n", { fileKind: "htaccess" });
    const allowOverride = catalog.directive("AllowOverride", false)!;
    expect(allowOverride.allowed).toMatchObject({
      directoryLevel: true,
      htaccess: false,
    });
    expect(standingAt(allowOverride, top)).toBe("no");
    expect(standingAt(catalog.directive("Require", false)!, top)).toBe("yes");
  });

  it("offers nothing the rule about places calls an error", () => {
    const rule = structureRules.find(
      (candidate) => candidate.meta.id === "directive-not-allowed-here",
    )!;
    const places = [
      "@@\n",
      "<VirtualHost *:80>\n@@\n</VirtualHost>\n",
      '<Directory "/srv/www">\n@@\n</Directory>\n',
      '<Location "/app">\n@@\n</Location>\n',
      '<Directory "/srv/www">\n<RequireAll>\n@@\n</RequireAll>\n</Directory>\n',
    ];
    // These also test their arguments, which a bare name does not have.
    const byArguments = new Set([
      "Alias",
      "ScriptAlias",
      "ProxyPass",
      "ProxyPassMatch",
      "ProxyPassReverse",
      "CacheEnable",
      "CacheDisable",
    ]);
    let tried = 0;
    for (const options of [WHOLE, {}, { fileKind: "htaccess" as const }]) {
      for (const place of options.fileKind ? places.slice(0, 1) : places) {
        for (const item of complete(place, options, { snippets: false })) {
          // A bare name is tried. A section would need its closing tag.
          if (item.kind !== CompletionItemKind.Keyword) continue;
          if (byArguments.has(item.label)) continue;
          const text = accept(place, item);
          const errors = lint(text, { ...options, ruleList: [rule] })
            .diagnostics.filter((found) => found.severity === "error")
            .map((found) => found.message);
          expect([item.label, place, errors]).toEqual([item.label, place, []]);
          tried++;
        }
      }
    }
    expect(tried).toBeGreaterThan(2500);
  });

  it("rules out a place that only newer releases refuse when the release is named", () => {
    // Releases up to 2.4.70 take the list anywhere; 2.4.71 does not.
    const inDirectory = '<Directory "/srv/www">\n@@\n</Directory>\n';
    const offered = (options: LintOptions): boolean =>
      labels(complete(inDirectory, options)).includes(
        "RemoteIPTrustedProxyList",
      );
    expect(offered({})).toBe(true);
    expect(offered({ serverVersion: "2.4.62" })).toBe(true);
    expect(offered({ serverVersion: "2.4.72" })).toBe(false);
    // A value that is no release number counts as not given.
    expect(offered({ serverVersion: "latest" })).toBe(true);
  });
});

describe("closing tags", () => {
  it("offers the open sections after </, the innermost first", () => {
    const marked = "<VirtualHost *:80>\n  <Directory /srv/www>\n    </@@\n";
    const found = complete(marked);
    expect(labels(found)).toEqual(["</Directory>", "</VirtualHost>"]);
    expect(found[0]!.preselect).toBe(true);
    expect(found[0]!.detail).toBe("Closes the <Directory> of line 2");
    expect(accept(marked, found[0]!)).toBe(
      "<VirtualHost *:80>\n  <Directory /srv/www>\n    </Directory>\n",
    );
  });

  it("replaces a half-written closing tag", () => {
    const marked = "<IfModule mod_ssl.c>\n</IfM@@od>\n";
    const found = complete(marked);
    expect(labels(found)).toEqual(["</IfModule>"]);
    expect(accept(marked, found[0]!)).toBe(
      "<IfModule mod_ssl.c>\n</IfModule>\n",
    );
  });

  it("offers nothing when no section is open", () => {
    expect(complete("Listen 80\n</@@\n")).toEqual([]);
    expect(complete("<Directory />\n</Directory>\n</@@\n")).toEqual([]);
  });
});

describe("arguments", () => {
  it("offers On and Off for a directive that takes a flag", () => {
    const marked = "RewriteEngine @@\n";
    const found = complete(marked);
    expect(labels(found)).toEqual(["On", "Off"]);
    expect(accept(marked, found[0]!)).toBe("RewriteEngine On\n");
  });

  it("replaces the flag that is half written", () => {
    const marked = "UseCanonicalPhysicalPort o@@\n";
    expect(accept(marked, pick(complete(marked), "Off"))).toBe(
      "UseCanonicalPhysicalPort Off\n",
    );
  });

  it("offers On and Off when the syntax line lists both words", () => {
    expect(labels(complete("UseCanonicalName @@\n"))).toEqual(["On", "Off"]);
    expect(labels(complete("SSLEngine @@\n"))).toEqual(["On", "Off"]);
    const catalog = defaultCatalog();
    expect(takesOnOrOff(catalog.directive("KeepAlive", false)!)).toBe(true);
    expect(takesOnOrOff(catalog.directive("AuthType", false)!)).toBe(false);
    expect(takesOnOrOff(catalog.directive("ServerName", false)!)).toBe(false);
  });

  it("offers nothing after the flag or for other kinds of directive", () => {
    expect(complete("RewriteEngine On @@\n")).toEqual([]);
    expect(complete("ServerName @@\n")).toEqual([]);
    expect(complete("Listen 80 @@\n")).toEqual([]);
  });

  it("offers module identifiers after LoadModule", () => {
    const marked = "LoadModule rewr@@\n";
    const found = complete(marked);
    expect(labels(found)).toContain("rewrite_module");
    expect(labels(found)).toContain("ssl_module");
    expect(labels(found)).not.toContain("mod_rewrite.c");
    // Part of every server: there is no file to load.
    expect(labels(found)).not.toContain("core_module");
    const item = pick(found, "rewrite_module");
    expect(item.kind).toBe(CompletionItemKind.Module);
    expect(accept(marked, item)).toBe("LoadModule rewrite_module\n");
  });

  it("offers the usual file of the module as the second argument", () => {
    const marked = "LoadModule rewrite_module @@\n";
    const found = complete(marked);
    expect(labels(found)).toEqual(["modules/mod_rewrite.so"]);
    expect(accept(marked, found[0]!)).toBe(
      "LoadModule rewrite_module modules/mod_rewrite.so\n",
    );
    expect(complete("LoadModule nosuch_module @@\n")).toEqual([]);
  });

  it("offers both names of a module inside <IfModule>, after a ! too", () => {
    const marked = "<IfModule !mod_rew@@>\n</IfModule>\n";
    const found = complete(marked);
    expect(labels(found)).toContain("mod_rewrite.c");
    expect(labels(found)).toContain("rewrite_module");
    expect(labels(found)).toContain("core.c");
    expect(accept(marked, pick(found, "mod_rewrite.c"))).toBe(
      "<IfModule !mod_rewrite.c>\n</IfModule>\n",
    );
  });

  it("puts the modules the file loads first in <IfModule>", () => {
    const found = complete(
      "LoadModule ssl_module modules/mod_ssl.so\n<IfModule @@>\n</IfModule>\n",
    );
    const first = found.toSorted((a, b) =>
      a.sortText! < b.sortText! ? -1 : 1,
    )[0]!;
    expect(["ssl_module", "mod_ssl.c"]).toContain(first.label);
  });

  it("offers nothing after the closing bracket of a tag", () => {
    expect(complete("<IfModule mod_ssl.c> @@\n</IfModule>\n")).toEqual([]);
  });

  it("offers the LogFormat nicknames as the format of CustomLog", () => {
    const text =
      'LogFormat "%h %l %u" short\nLogFormat "%h" tiny\nCustomLog logs/access.log @@\n';
    expect(labels(complete(text))).toEqual(["short", "tiny"]);
    expect(complete('LogFormat "%h" tiny\nCustomLog @@\n')).toEqual([]);
  });

  it("offers the macros of the file after Use", () => {
    const text =
      "<Macro VHost $name>\n</Macro>\n<Macro Lock>\n</Macro>\nUse @@\n";
    expect(labels(complete(text))).toEqual(["VHost", "Lock"]);
  });
});

describe("${ names", () => {
  const text = "Define ROOT /srv/www\nDefine LOGS /var/log\nUnDefine GONE\n";

  it("offers the names of the Define lines and of the setting", () => {
    const found = complete(`${text}DocumentRoot \${@@\n`, {
      knownDefines: ["SSL"],
    });
    expect(labels(found)).toEqual(["ROOT", "LOGS", "SSL"]);
    expect(found[0]!.kind).toBe(CompletionItemKind.Variable);
  });

  it("closes the brace when it is not there yet", () => {
    const marked = `${text}DocumentRoot "\${RO@@/html"\n`;
    expect(accept(marked, pick(complete(marked), "ROOT"))).toBe(
      `${text}DocumentRoot "\${ROOT}/html"\n`,
    );
  });

  it("keeps a brace that is there, and replaces the whole name", () => {
    const marked = `${text}DocumentRoot \${RO@@OTS}/html\n`;
    expect(accept(marked, pick(complete(marked), "LOGS"))).toBe(
      `${text}DocumentRoot \${LOGS}/html\n`,
    );
  });

  it("lists a name once when it is defined twice", () => {
    expect(labels(complete("Define A 1\nDefine A 2\nListen ${@@\n"))).toEqual([
      "A",
    ]);
  });

  it("is not offered after the reference is closed", () => {
    expect(complete("Define A 1\nServerName ${A}@@\n")).toEqual([]);
  });
});

describe("comments that switch rules off", () => {
  const rules = [
    { id: "listen-overlap", description: "Two Listen lines overlap." },
    {
      id: "limit-method-spelling",
      description: "Method names are upper case.",
    },
  ];

  it("offers the three comments after the #", () => {
    const marked = "  # @@\n";
    const found = complete(marked, {}, { rules });
    expect(labels(found)).toEqual([
      "httpd-lint: disable-next-line",
      "httpd-lint: disable",
      "httpd-lint: enable",
    ]);
    expect(accept(marked, found[0]!)).toBe(
      "  # httpd-lint: disable-next-line \n",
    );
  });

  it("narrows them down as the comment is typed", () => {
    const marked = "#httpd-lint: e@@\n";
    const found = complete(marked, {}, { rules });
    expect(labels(found)).toEqual(["httpd-lint: enable"]);
    expect(accept(marked, found[0]!)).toBe("#httpd-lint: enable \n");
    expect(complete("# some words@@\n", {}, { rules })).toEqual([]);
  });

  it("offers the rule ids after the comment", () => {
    const marked = "# httpd-lint: disable-next-line @@\n";
    const found = complete(marked, {}, { rules });
    expect(labels(found)).toEqual(["listen-overlap", "limit-method-spelling"]);
    expect(found[0]!.detail).toBe("Two Listen lines overlap.");
    expect(accept(marked, found[1]!)).toBe(
      "# httpd-lint: disable-next-line limit-method-spelling\n",
    );
  });

  it("offers nothing when the settings say that these comments are not read", () => {
    for (const marked of ["# @@\n", "# httpd-lint: disable @@\n"]) {
      expect(complete(marked, { inlineConfig: false }, { rules })).toEqual([]);
    }
  });

  it("replaces a half-written id and leaves out the ids already listed", () => {
    const marked = "# httpd-lint: disable listen-overlap lim@@\n";
    const found = complete(marked, {}, { rules });
    expect(labels(found)).toEqual(["limit-method-spelling"]);
    expect(accept(marked, found[0]!)).toBe(
      "# httpd-lint: disable listen-overlap limit-method-spelling\n",
    );
  });

  it("offers every rule of the checker by default", () => {
    const found = labels(complete("# httpd-lint: disable @@\n"));
    expect(found).toContain("module-not-loaded");
    expect(found.length).toBeGreaterThan(20);
  });

  it("offers no directive names inside a comment", () => {
    expect(labels(complete("# Lis@@\n", {}, { rules }))).toEqual([]);
  });

  it("offers the rule that says a file is not for Apache", () => {
    // The comment is the way to tell the checker that it is wrong about a file.
    expect(labels(complete("# httpd-lint: disable @@\n"))).toContain(
      "not-apache-config",
    );
  });
});

describe("a file that is not Apache configuration", () => {
  const foreign: CompletionOptions = { foreign: true };

  it("gets no names, sections, closing tags or arguments", () => {
    const cases = [
      "@@\n",
      "Lis@@\n",
      "<Dir@@\n",
      "<Directory /srv/www>\n</@@\n",
      "RewriteEngine @@\n",
      "Define SITE www.example.com\nServerName ${@@\n",
    ];
    for (const marked of cases) {
      expect(complete(marked).length).toBeGreaterThan(0);
      expect(complete(marked, {}, foreign)).toEqual([]);
    }
  });

  it("still gets the comments that switch rules off", () => {
    expect(labels(complete("# @@\n", {}, foreign))).toContain(
      "httpd-lint: disable",
    );
    expect(
      labels(complete("# httpd-lint: disable @@\n", {}, foreign)),
    ).toContain("not-apache-config");
  });
});

describe("a name that httpd no longer has", () => {
  const catalog = defaultCatalog();
  const gone = catalog.directives.filter(
    (entry) => entry.removedIn !== undefined || entry.removed,
  );

  it("is never offered, whatever the place and the kind of file", () => {
    expect(gone.length).toBeGreaterThan(15);
    const names = new Set(gone.map((entry) => entry.name));
    const places: [string, LintOptions][] = [
      ["@@\n", {}],
      ["@@\n", WHOLE],
      ["@@\n", { fileKind: "htaccess" }],
      ["<Directory /srv/www>\n@@\n</Directory>\n", {}],
      ["<VirtualHost *:80>\n@@\n</VirtualHost>\n", {}],
    ];
    for (const [marked, options] of places) {
      const found = labels(complete(marked, options));
      expect(found.length).toBeGreaterThan(100);
      expect(found.filter((label) => names.has(label))).toEqual([]);
    }
  });
});

describe("resolveCompletion", () => {
  const catalog = defaultCatalog();

  it("adds the manual's text to a directive or section", () => {
    const item = pick(complete("@@\n"), "<VirtualHost>");
    expect(item.documentation).toBeUndefined();
    const resolved = resolveCompletion(item, catalog);
    expect(resolved.documentation).toMatchObject({ kind: "markdown" });
    expect(JSON.stringify(resolved.documentation)).toContain(
      "**<VirtualHost>**",
    );
  });

  it("adds the module's text to a module name", () => {
    const item = pick(complete("LoadModule @@\n"), "ssl_module");
    expect(
      JSON.stringify(resolveCompletion(item, catalog).documentation),
    ).toContain("**mod_ssl**");
  });

  it.each([
    { kind: "directive" },
    { kind: "directive", name: 5, section: "x" },
    { kind: "module", name: {} },
    "text",
    null,
  ])("returns an item whose data is not its own as it is: %j", (data) => {
    const item = { label: "x", data } as CompletionItem;
    expect(resolveCompletion(item, catalog)).toBe(item);
  });

  it("returns an item it knows nothing about as it is", () => {
    const item = { label: "On" };
    expect(resolveCompletion(item, catalog)).toBe(item);
    const odd = {
      label: "x",
      data: { kind: "directive", name: "NoSuch", section: false },
    };
    expect(resolveCompletion(odd, catalog)).toBe(odd);
  });
});
