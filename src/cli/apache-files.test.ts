import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fileKindOf } from "../core/config.ts";
import {
  APACHE_FILES,
  OTHER_ENDINGS,
  OTHER_NAMES,
  createMatcher,
  isApacheConfigPath,
  isLeftover,
  isOtherKind,
  namesFromManifest,
  patternToRegExp,
} from "./apache-files.ts";

describe("namesFromManifest", () => {
  it("joins the names of every language, each once", () => {
    expect(
      namesFromManifest({
        contributes: {
          languages: [
            { filenames: ["a.conf"], extensions: [".x"] },
            { filenames: ["a.conf", "b.conf"], filenamePatterns: ["c*"] },
          ],
        },
      }),
    ).toEqual({
      filenames: ["a.conf", "b.conf"],
      extensions: [".x"],
      filenamePatterns: ["c*"],
    });
  });

  it("gives empty lists for a manifest without languages", () => {
    expect(namesFromManifest({})).toEqual({
      filenames: [],
      extensions: [],
      filenamePatterns: [],
    });
  });
});

describe("patternToRegExp", () => {
  it.each([
    ["httpd-*.conf", "httpd-ssl.conf", true],
    ["httpd-*.conf", "httpd-.conf", true],
    ["httpd-*.conf", "httpd.conf", false],
    ["httpd-*.conf", "httpd-a/b.conf", false],
    ["httpd-*.conf", "httpd-sslxconf", false],
    ["site?.conf", "site1.conf", true],
    ["site?.conf", "site12.conf", false],
    ["**/apache2/*.conf", "/etc/apache2/ports.conf", true],
    ["**/apache2/*.conf", "apache2/ports.conf", true],
    ["**/apache2/*.conf", "/etc/myapache2/ports.conf", false],
    ["**/apache2/*.conf", "/etc/apache2/sub/ports.conf", false],
    ["**/apache2/**/*.conf", "/etc/apache2/a/b/ports.conf", true],
    ["**/apache2/**/*.conf", "/etc/apache2/ports.conf", true],
    ["**/sites/*", "/srv/sites/anything", true],
    ["*.{conf,load}", "ssl.load", true],
    ["*.{conf,load}", "ssl.conf", true],
    ["*.{conf,load}", "ssl.cnf", false],
    ["site[0-9].conf", "site7.conf", true],
    ["site[0-9].conf", "sitex.conf", false],
    ["site[!0-9].conf", "sitex.conf", true],
    ["site[!0-9].conf", "site7.conf", false],
    ["a+b(c).conf", "a+b(c).conf", true],
    ["a+b(c).conf", "aab(c).conf", false],
  ])("%s against %s is %s", (pattern, path, expected) => {
    expect(patternToRegExp(pattern).test(path)).toBe(expected);
  });
});

describe("createMatcher", () => {
  const matches = createMatcher({
    filenames: ["Main.conf"],
    extensions: [".vh"],
    filenamePatterns: ["web-*.conf", "**/Web/conf.d/*"],
  });

  it.each([
    ["main.conf", true],
    ["/srv/www/MAIN.CONF", true],
    ["not-main.conf", false],
    ["site.vh", true],
    ["site.vhx", false],
    ["web-1.conf", true],
    ["/srv/web-1.conf", true],
    ["/srv/web-1/other.conf", false],
    ["/etc/web/conf.d/anything", true],
    ["/etc/WEB/conf.d/x.conf", true],
    ["/etc/web/conf.d/sub/x.conf", false],
    ["/etc/web/conf.d/", false],
    ["", false],
  ])("%s is %s", (path, expected) => {
    expect(matches(path)).toBe(expected);
  });

  it("reads a backslash as a separator on Windows only", () => {
    const names = {
      filenames: ["Main.conf"],
      extensions: [],
      filenamePatterns: ["web/conf.d/*.conf"],
    };
    const onWindows = createMatcher(names, true);
    const elsewhere = createMatcher(names, false);
    expect(onWindows("C:\\srv\\main.conf")).toBe(true);
    expect(elsewhere("C:\\srv\\main.conf")).toBe(false);
    // One file whose name holds a backslash.
    expect(elsewhere("web/conf.d/a\\b.conf")).toBe(true);
    expect(onWindows("web/conf.d/a\\b.conf")).toBe(false);
  });

  it("never takes a file that an editor or a package manager left behind", () => {
    // Each of them is in the folder whose every file the pattern takes.
    const leftovers = [
      "/etc/web/conf.d/main.conf~",
      "/etc/web/conf.d/site.conf.bak",
      "/etc/web/conf.d/.site.conf.swp",
      "/etc/web/conf.d/site.conf.dpkg-old",
      "/etc/web/conf.d/site.conf.rpmnew",
      "/etc/web/conf.d/#site.conf#",
      "/etc/web/conf.d/.#site.conf",
      "/etc/web/conf.d/site.conf.ORIG",
    ];
    expect(leftovers.filter(matches)).toEqual([]);
    expect(matches("/etc/web/conf.d/site.conf")).toBe(true);
  });
});

describe("isLeftover", () => {
  it("leaves ordinary names alone", () => {
    const ordinary = ["httpd.conf", ".htaccess", "backup.conf", "old.conf"];
    expect(ordinary.filter(isLeftover)).toEqual([]);
  });
});

describe("isOtherKind", () => {
  it.each([
    "README",
    "readme",
    "README.md",
    "README.txt",
    "LICENSE",
    "Makefile",
    "notes.txt",
    "index.html",
    "example.com.crt",
    "example.com.key",
    "fullchain.pem",
    "example.com.csr",
    ".htpasswd",
    "site.json",
    "docker-compose.yml",
    "vhosts.yaml",
    "php.ini",
    "index.php",
    "access.log",
    "sites.tar.gz",
    "logo.PNG",
  ])("is true for %s", (name) => {
    expect(isOtherKind(name)).toBe(true);
  });

  // A site file is often named after its host, and several endings of
  // programs and texts are endings of host names too. Such a file must be
  // checked: leaving it out would tell nobody.
  it.each([
    "000-default.conf",
    "default",
    "default-ssl",
    "example.com",
    "example.com.conf",
    "example.pl",
    "example.sh",
    "example.py",
    "example.md",
    "example.zip",
    "readme.example.com",
    "license.example.com.conf",
    "site.conf.dist",
    "site.conf.sample",
    "site.disabled",
    "vhost.inc",
    "ssl.load",
    "keys",
    "txt",
  ])("is false for %s", (name) => {
    expect(isOtherKind(name)).toBe(false);
  });
});

describe("a folder whose every file a pattern takes", () => {
  const matches = createMatcher({
    filenames: ["htaccess.txt"],
    extensions: [],
    filenamePatterns: ["**/sites/*", "**/sites/*.json", "notes-*"],
  });

  it("gives its site files, whatever they are called", () => {
    const sites = [
      "/etc/web/sites/000-default.conf",
      "/etc/web/sites/default",
      "/etc/web/sites/example.com",
      "/etc/web/sites/example.pl",
    ];
    expect(sites.filter((path) => !matches(path))).toEqual([]);
  });

  it("does not give a file whose name says it is something else", () => {
    const others = [
      "/etc/web/sites/README",
      "/etc/web/sites/README.md",
      "/etc/web/sites/example.com.crt",
      "/etc/web/sites/example.com.key",
      "/etc/web/sites/notes.txt",
      "/etc/web/sites/deploy.yml",
    ];
    expect(others.filter(matches)).toEqual([]);
  });

  // The names are asked about only where a pattern takes every name. What
  // the manifest names itself stays, whatever its ending.
  it("still gives what a file name, an ending or a narrower pattern names", () => {
    expect(matches("/etc/web/sites/htaccess.txt")).toBe(true);
    expect(matches("/etc/web/sites/hosts.json")).toBe(true);
    expect(matches("/srv/notes-2.txt")).toBe(true);
  });
});

/**
 * The files of `test/not-apache/` are texts of other kinds, each under the
 * name such a file has (plus `.txt`). The rule `not-apache-config` reports
 * every one of them when it is given by name. A folder search must not
 * bring them in at all.
 */
describe("a folder search and files that are not Apache configuration", () => {
  const foreign = readdirSync(
    new URL("../../test/not-apache/", import.meta.url),
  )
    .filter((name) => name.endsWith(".txt"))
    .map((name) => name.slice(0, -".txt".length));

  it("has samples to go by", () => {
    expect(foreign.length).toBeGreaterThan(20);
    expect(foreign).toContain("nginx.conf");
    expect(foreign).toContain("README.md");
  });

  it.each([
    "/srv/project",
    "/srv/project/conf",
    "/srv/project/config/conf.d",
    "/etc/nginx",
    "/etc/nginx/conf.d",
    "/etc/nginx/sites-available",
    "/etc/haproxy",
    "/etc/squid",
    "/home/user",
  ])("takes none of them from %s", (folder) => {
    expect(
      foreign.filter((name) => isApacheConfigPath(`${folder}/${name}`)),
    ).toEqual([]);
  });

  // In sites-available every name is a site file unless it says otherwise.
  // A Dockerfile or an nginx.conf kept there is taken, and the rule
  // not-apache-config then says what it is.
  it("takes from sites-available only those whose name does not give them away", () => {
    expect(
      foreign.filter((name) =>
        isApacheConfigPath(`/etc/apache2/sites-available/${name}`),
      ),
    ).toEqual([
      "Caddyfile",
      "app.py",
      "backup.sh",
      "deploy.sh",
      "env",
      "haproxy.cfg",
      "nginx-site.conf",
      "nginx.conf",
      "notes",
      "squid.conf",
    ]);
  });
});

describe("the names the editor extension claims", () => {
  it.each([
    "httpd.conf",
    "/usr/local/apache2/conf/httpd.conf",
    "/srv/www/site/.htaccess",
    "apache2.conf",
    "/etc/apache2/sites-available/000-default.conf",
    "/etc/httpd/conf.d/ssl.conf",
    // FreeBSD keeps the server in /usr/local/etc/apache24.
    "/usr/local/etc/apache24/httpd.conf",
    "/usr/local/etc/apache24/ports.conf",
    "/usr/local/etc/apache24/Includes/site.conf",
    "/usr/local/etc/apache24/modules.d/100_site.conf",
    "/usr/local/etc/apache24/extra/proxy-html.conf",
    // Builds for Windows are unpacked to C:/Apache24, with a conf folder.
    "/Apache24/conf/site.conf",
    "/Apache24/conf/extra/proxy-html.conf",
  ])("takes %s", (path) => {
    expect(isApacheConfigPath(path)).toBe(true);
  });

  it.each([
    "nginx.conf",
    "/etc/nginx/conf.d/default.conf",
    "/srv/app/settings.conf",
    // Folder names count only below a folder that is certainly Apache's.
    "/srv/app/Includes/site.conf",
    "/srv/app/modules.d/100_site.conf",
    "/usr/local/etc/myapache24/Includes/site.conf",
    // Other files the FreeBSD folder holds.
    "/usr/local/etc/apache24/magic",
    "/usr/local/etc/apache24/mime.types",
    "/usr/local/etc/apache24/envvars.d/site.env",
    "/usr/local/etc/apache24/Includes/README",
    "README.md",
    "/srv/www/site/.htaccess.swp",
    "/etc/apache2/sites-available/000-default.conf.dpkg-dist",
  ])("leaves %s", (path) => {
    expect(isApacheConfigPath(path)).toBe(false);
  });

  // The page and the help list the names for people. The program reads
  // them from package.json, so only the page can fall behind. When it does,
  // the message says what to change.
  it("are all listed in docs/cli.md, and the page lists no other", () => {
    const page = readFileSync(
      new URL("../../docs/cli.md", import.meta.url),
      "utf8",
    );
    const heading = "## Paths: files, folders and patterns";
    const section = page.slice(page.indexOf(heading));
    const block = /```text\n([\s\S]*?)```/.exec(section);
    expect(
      block,
      `docs/cli.md needs a \`\`\`text block with the file names under "${heading}".`,
    ).not.toBeNull();
    const listed = block![1]!.split(/\s+/).filter(Boolean);
    const names = [
      ...APACHE_FILES.filenames,
      ...APACHE_FILES.extensions.map((extension) => `*${extension}`),
      ...APACHE_FILES.filenamePatterns,
    ];
    expect(names.length).toBeGreaterThan(0);
    const missing = names.filter((name) => !listed.includes(name));
    const extra = listed.filter((name) => !names.includes(name));
    const where = `the first \`\`\`text block under "${heading}" in docs/cli.md`;
    expect(
      missing,
      `package.json (contributes.languages) names files that docs/cli.md does not list. Add these words to ${where}: ${missing.join(" ")}`,
    ).toEqual([]);
    expect(
      extra,
      `docs/cli.md lists file names that package.json (contributes.languages) does not have. Remove these words from ${where}, or add them to "filenames", "extensions" (without the *) or "filenamePatterns" in package.json: ${extra.join(" ")}`,
    ).toEqual([]);
  });

  // The page tells people which files of a take-all folder are left out.
  // A list that says less than the program does hides why a file was not
  // checked.
  it("has its left-out names of a take-all folder listed in docs/cli.md, and no other", () => {
    const page = readFileSync(
      new URL("../../docs/cli.md", import.meta.url),
      "utf8",
    );
    const opening =
      "whose name says that it is something else is still left out:";
    const start = page.indexOf(opening);
    expect(
      start,
      `docs/cli.md needs the sentence that ends in "${opening}" before the list of left-out names.`,
    ).not.toBe(-1);
    const rest = page.slice(start + opening.length);
    const list = rest.slice(0, rest.indexOf("\n\n", 2));
    const listed = [...list.matchAll(/`([^`]+)`/g)].map((match) =>
      match[1]!.toLowerCase(),
    );
    const names = [...OTHER_NAMES, ...OTHER_ENDINGS];
    const missing = names.filter((name) => !listed.includes(name));
    const extra = listed.filter((name) => !names.includes(name));
    const where = `the list after "${opening}" in docs/cli.md`;
    expect(
      missing,
      `A folder search leaves out names that docs/cli.md does not list. Add these to ${where}, each in backticks: ${missing.join(" ")}`,
    ).toEqual([]);
    expect(
      extra,
      `docs/cli.md lists left-out names that the program does take. Remove these from ${where}, or add them to OTHER_NAMES or OTHER_ENDINGS in src/cli/apache-files.ts: ${extra.join(" ")}`,
    ).toEqual([]);
  });

  // The kind of a file is decided in src/core/config.ts, which cannot read
  // package.json. Every .htaccess name of the manifest must be one there.
  it("are checked as .htaccess files where the manifest says .htaccess", () => {
    const samples = [
      ...APACHE_FILES.filenames,
      ...APACHE_FILES.extensions.map((extension) => `site${extension}`),
      ...APACHE_FILES.filenamePatterns
        .filter((pattern) => !pattern.includes("/"))
        .map((pattern) => pattern.replaceAll("*", "x")),
    ];
    const htaccess = samples.filter((name) => /htaccess/i.test(name));
    expect(htaccess.length).toBeGreaterThan(3);
    const wrong = htaccess.filter((name) => fileKindOf(name) !== "htaccess");
    expect(
      wrong,
      `package.json (contributes.languages) claims these .htaccess names, but fileKindOf() in src/core/config.ts checks them as server configuration. Add them to HTACCESS_NAME there: ${wrong.join(" ")}`,
    ).toEqual([]);
    const server = samples.filter((name) => !/htaccess/i.test(name));
    expect(server.filter((name) => fileKindOf(name) !== "server")).toEqual([]);
  });
});
