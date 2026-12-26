import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeText } from "./analysis.ts";
import { documentLinks, isFileInside, rootOf } from "./links.ts";
import { textIn } from "./test-support.ts";

const ROOTS = ["/usr/local/apache2"];
const existing = new Set(["/usr/local/apache2/conf/extra/httpd-ssl.conf"]);
const isFile = (path: string): boolean => existing.has(path);

function links(text: string, roots: readonly string[] = ROOTS): string[] {
  const analysis = analyzeText(text);
  return documentLinks(analysis, roots, isFile).map(
    (link) => `${textIn(analysis, link.range)} -> ${link.target}`,
  );
}

describe("documentLinks", () => {
  it("links an Include of a full path to a file that exists", () => {
    expect(
      links("Include /usr/local/apache2/conf/extra/httpd-ssl.conf\n"),
    ).toEqual([
      "/usr/local/apache2/conf/extra/httpd-ssl.conf -> file:///usr/local/apache2/conf/extra/httpd-ssl.conf",
    ]);
  });

  it("links IncludeOptional too, and leaves the quotes out of the link", () => {
    expect(
      links('IncludeOptional "/usr/local/apache2/conf/extra/httpd-ssl.conf"\n'),
    ).toEqual([
      "/usr/local/apache2/conf/extra/httpd-ssl.conf -> file:///usr/local/apache2/conf/extra/httpd-ssl.conf",
    ]);
  });

  it("does not link a file that does not exist", () => {
    expect(
      links("Include /usr/local/apache2/conf/extra/httpd-vhosts.conf\n"),
    ).toEqual([]);
  });

  it("does not look at a path outside the given folders", () => {
    const asked: string[] = [];
    const found = documentLinks(
      analyzeText(
        "Include /etc/hosts\n" +
          "Include /etc/no-such-file-here\n" +
          "IncludeOptional /home/someone/secret.txt\n" +
          "Include /dev/null\n" +
          // Beside the folder, with a name that starts like it.
          "Include /srv/www-old/httpd.conf\n" +
          // Into the folder and out again.
          "Include /srv/www/../../etc/hosts\n" +
          "Include /srv/www/conf/../../www-old/httpd.conf\n" +
          // The folder itself is no file.
          "Include /srv/www\n" +
          "Include /srv/www/conf/httpd.conf\n" +
          "Include /srv/www/conf/../extra.conf\n",
      ),
      ["/srv/www"],
      (path) => {
        asked.push(path);
        return true;
      },
    );
    expect(asked).toEqual(["/srv/www/conf/httpd.conf", "/srv/www/extra.conf"]);
    expect(found.map((link) => link.target)).toEqual([
      "file:///srv/www/conf/httpd.conf",
      "file:///srv/www/extra.conf",
    ]);
  });

  it("looks at nothing when there is no folder, as for a file opened on its own", () => {
    const asked: string[] = [];
    expect(
      documentLinks(
        analyzeText("Include /usr/local/apache2/conf/httpd.conf\n"),
        [],
        (path) => {
          asked.push(path);
          return true;
        },
      ),
    ).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("does not look at a path on another machine", () => {
    const asked: string[] = [];
    const found = documentLinks(
      analyzeText(
        "Include //files.example.com/share/httpd.conf\n" +
          'Include "\\\\files.example.com\\share\\httpd.conf"\n' +
          "Include /usr/local/apache2/conf/httpd.conf\n",
      ),
      // Even when such a place is given as a folder.
      ["/usr/local/apache2", "//files.example.com/share", "/files.example.com"],
      (path) => {
        asked.push(path);
        return true;
      },
    );
    expect(asked).toEqual(["/usr/local/apache2/conf/httpd.conf"]);
    expect(found).toHaveLength(1);
  });

  it("does not link a relative path: it counts from a ServerRoot the file may not say", () => {
    existing.add("conf/extra/httpd-ssl.conf");
    expect(links("Include conf/extra/httpd-ssl.conf\n")).toEqual([]);
  });

  it("does not link a wildcard, a ${NAME} or a template tag", () => {
    existing.add("/usr/local/apache2/conf/extra/*.conf");
    existing.add("${ROOT}/httpd-ssl.conf");
    expect(links("Include /usr/local/apache2/conf/extra/*.conf\n")).toEqual([]);
    expect(links("Define ROOT /x\nInclude ${ROOT}/httpd-ssl.conf\n")).toEqual(
      [],
    );
    expect(links("Include {{ssl_conf}}\n")).toEqual([]);
  });

  it("never links the name of a directive or another directive's path", () => {
    expect(
      links(
        "DocumentRoot /usr/local/apache2/conf/extra/httpd-ssl.conf\nInclude\n",
      ),
    ).toEqual([]);
  });
});

describe("rootOf", () => {
  it("is the folder that holds the path, the deepest one of several", () => {
    expect(rootOf(["/srv/www"], "/srv/www/conf/httpd.conf")).toBe("/srv/www");
    expect(
      rootOf(["/srv", "/srv/www", "/srv/www/conf"], "/srv/www/conf/httpd.conf"),
    ).toBe("/srv/www/conf");
  });

  it("is nothing for a path outside, beside, or equal to the folder", () => {
    expect(rootOf(["/srv/www"], "/etc/hosts")).toBeUndefined();
    expect(rootOf(["/srv/www"], "/srv/www-old/httpd.conf")).toBeUndefined();
    expect(rootOf(["/srv/www"], "/srv")).toBeUndefined();
    expect(rootOf(["/srv/www"], "/srv/www")).toBeUndefined();
    expect(rootOf([], "/srv/www/httpd.conf")).toBeUndefined();
  });
});

describe("isFileInside", () => {
  // The real path: on some systems the folder for temporary files is itself
  // reached through a link.
  const base = realpathSync(mkdtempSync(join(tmpdir(), "links-test-")));
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  const workspace = join(base, "workspace");
  const outside = join(base, "outside");
  mkdirSync(join(workspace, "conf", "sites-available"), { recursive: true });
  mkdirSync(join(workspace, "conf", "sites-enabled"), { recursive: true });
  mkdirSync(outside);
  const file = join(workspace, "conf", "httpd-ssl.conf");
  writeFileSync(file, "Listen 443\n");
  const site = join(workspace, "conf", "sites-available", "site.conf");
  writeFileSync(site, "Listen 80\n");
  const secret = join(outside, "secret.txt");
  writeFileSync(secret, "not for anyone\n");

  it("is true for a file in the folder, false for a folder and for nothing", () => {
    expect(isFileInside(file, [workspace])).toBe(true);
    expect(isFileInside(join(workspace, "conf"), [workspace])).toBe(false);
    expect(isFileInside(join(workspace, "missing.conf"), [workspace])).toBe(
      false,
    );
    expect(isFileInside(join(file, "below-a-file"), [workspace])).toBe(false);
  });

  it("is false for a file outside the folders, though it exists", () => {
    expect(isFileInside(secret, [workspace])).toBe(false);
    expect(isFileInside(secret, [])).toBe(false);
    expect(
      isFileInside(join(workspace, "..", "outside", "secret.txt"), [workspace]),
    ).toBe(false);
    // With its folder given, it is found: the file is there.
    expect(isFileInside(secret, [outside])).toBe(true);
  });

  it("follows a link on the disk that stays inside the folders", () => {
    // As sites-enabled is laid out: a link with a relative target.
    const enabled = join(workspace, "conf", "sites-enabled", "site.conf");
    symlinkSync("../sites-available/site.conf", enabled);
    expect(isFileInside(enabled, [workspace])).toBe(true);
    // A link to a folder, with the file below it.
    symlinkSync(
      join(workspace, "conf", "sites-available"),
      join(workspace, "sites"),
      "dir",
    );
    expect(
      isFileInside(join(workspace, "sites", "site.conf"), [workspace]),
    ).toBe(true);
  });

  it("does not follow a link on the disk that leaves the folders", () => {
    symlinkSync(secret, join(workspace, "conf", "linked-file.conf"));
    symlinkSync(outside, join(workspace, "linked-folder"), "dir");
    symlinkSync("../../outside/secret.txt", join(workspace, "conf", "up.conf"));
    expect(
      isFileInside(join(workspace, "conf", "linked-file.conf"), [workspace]),
    ).toBe(false);
    expect(
      isFileInside(join(workspace, "linked-folder", "secret.txt"), [workspace]),
    ).toBe(false);
    expect(isFileInside(join(workspace, "conf", "up.conf"), [workspace])).toBe(
      false,
    );
  });

  it("gives up on links that lead in a circle", () => {
    symlinkSync(join(workspace, "b.conf"), join(workspace, "a.conf"));
    symlinkSync(join(workspace, "a.conf"), join(workspace, "b.conf"));
    expect(isFileInside(join(workspace, "a.conf"), [workspace])).toBe(false);
  });

  it("is what documentLinks uses when nothing else is given", () => {
    const found = documentLinks(
      analyzeText(
        `Include ${file}\nInclude ${file}.missing\nInclude ${secret}\n` +
          `Include ${join(workspace, "conf", "linked-file.conf")}\n`,
      ),
      [workspace],
    );
    expect(found.map((link) => link.target)).toEqual([
      pathToFileURL(file).href,
    ]);
  });
});
