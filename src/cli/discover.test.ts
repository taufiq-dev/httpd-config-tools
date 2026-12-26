import { chmodSync, mkdirSync, symlinkSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  displayPath,
  findFiles,
  folderOfPattern,
  isPattern,
} from "./discover.ts";
import { removeWorkspaces, workspace } from "./test-support.ts";

afterAll(removeWorkspaces);

const root = workspace({
  "httpd.conf": "",
  "notes.txt": "",
  "other.conf": "",
  ".htaccess": "",
  "conf/httpd-vhosts.conf": "",
  "conf/httpd-vhosts.conf~": "",
  "conf/extra.conf": "",
  "conf/deep/down/.htaccess": "",
  ".git/httpd.conf": "",
  "node_modules/pkg/httpd.conf": "",
  "node_modules/pkg/.htaccess": "",
  "empty/readme.txt": "",
  "apache2/sites-available/b.conf": "",
  "apache2/sites-available/a.conf": "",
  "apache2/sites-available/a.conf.bak": "",
});
mkdirSync(join(root, "apache2", "sites-enabled"));
symlinkSync(
  join(root, "apache2", "sites-available", "a.conf"),
  join(root, "apache2", "sites-enabled", "a.conf"),
);
symlinkSync(
  join(root, "apache2", "sites-available", "gone.conf"),
  join(root, "apache2", "sites-enabled", "gone.conf"),
);
// A link to a folder above would make a search that follows it run forever.
symlinkSync(root, join(root, "conf", "loop"));

const files = (...args: string[]) =>
  findFiles(args, root).targets.map((target) => target.file);

describe("displayPath", () => {
  it("shows a path inside the working folder from there", () => {
    expect(displayPath(join(root, "conf", "a.conf"), root)).toBe("conf/a.conf");
  });

  it("shows a path outside the working folder whole", () => {
    expect(displayPath("/srv/www/a.conf", root)).toBe("/srv/www/a.conf");
    expect(displayPath(root, join(root, "conf"))).toBe(root);
  });

  it("shows a folder whose name starts with two dots from the working folder", () => {
    expect(
      displayPath(join("/srv", "www", "..old", "a.conf"), "/srv/www"),
    ).toBe("..old/a.conf");
    expect(displayPath(join("/srv", "old", "a.conf"), "/srv/www")).toBe(
      "/srv/old/a.conf",
    );
  });

  it("shows the working folder itself whole", () => {
    expect(displayPath(root, root)).toBe(root);
  });
});

describe("isPattern", () => {
  it.each(["*.conf", "conf/**", "site?.conf", "{a,b}.conf", "site[12].conf"])(
    "%s is a pattern",
    (text) => expect(isPattern(text)).toBe(true),
  );

  it.each(["httpd.conf", "conf/extra", "-", "a b.conf"])(
    "%s is a plain path",
    (text) => expect(isPattern(text)).toBe(false),
  );
});

describe("findFiles", () => {
  it("takes a file as it is, whatever its name", () => {
    expect(files("notes.txt", "other.conf")).toEqual([
      "notes.txt",
      "other.conf",
    ]);
  });

  it("gives the absolute path next to the name", () => {
    expect(findFiles(["conf/extra.conf"], root).targets).toEqual([
      { path: join(root, "conf", "extra.conf"), file: "conf/extra.conf" },
    ]);
  });

  it("searches a folder for Apache file names, in the order of the names", () => {
    expect(files("conf")).toEqual([
      "conf/deep/down/.htaccess",
      "conf/httpd-vhosts.conf",
    ]);
  });

  it("stays out of dot folders and node_modules, and takes a link once", () => {
    expect(files(".")).toEqual([
      ".htaccess",
      "apache2/sites-available/a.conf",
      "apache2/sites-available/b.conf",
      "conf/deep/down/.htaccess",
      "conf/httpd-vhosts.conf",
      "httpd.conf",
    ]);
  });

  it("follows a link to a file, and passes over a link whose file is gone", () => {
    expect(files("apache2/sites-enabled")).toEqual([
      "apache2/sites-enabled/a.conf",
    ]);
  });

  it("takes a file once when it is given twice", () => {
    expect(files("httpd.conf", "./httpd.conf", "*.conf")).toEqual([
      "httpd.conf",
      "other.conf",
    ]);
  });

  it("keeps the order of the arguments", () => {
    expect(files("other.conf", "conf", "httpd.conf")).toEqual([
      "other.conf",
      "conf/deep/down/.htaccess",
      "conf/httpd-vhosts.conf",
      "httpd.conf",
    ]);
  });

  it("takes every file a pattern matches, whatever its name", () => {
    expect(files("conf/*.conf")).toEqual([
      "conf/extra.conf",
      "conf/httpd-vhosts.conf",
    ]);
    expect(files("*.{txt,conf}")).toEqual([
      "httpd.conf",
      "notes.txt",
      "other.conf",
    ]);
  });

  it("keeps a pattern out of node_modules unless the pattern names it", () => {
    expect(files("**/httpd.conf")).toEqual(["httpd.conf"]);
    expect(files("**/.htaccess")).toEqual([
      ".htaccess",
      "conf/deep/down/.htaccess",
    ]);
    expect(files("node_modules/**/httpd.conf")).toEqual([
      "node_modules/pkg/httpd.conf",
    ]);
  });

  it("searches a folder that a pattern matches", () => {
    expect(files("c*")).toEqual([
      "conf/deep/down/.htaccess",
      "conf/httpd-vhosts.conf",
    ]);
  });

  it("reports a path that does not exist", () => {
    expect(findFiles(["missing.conf", "httpd.conf"], root)).toEqual({
      targets: [{ path: join(root, "httpd.conf"), file: "httpd.conf" }],
      failures: [{ file: "missing.conf", message: "No such file or folder." }],
    });
  });

  it("reports a pattern that matches nothing", () => {
    expect(findFiles(["nothing/*.conf"], root)).toEqual({
      targets: [],
      failures: [
        { file: "nothing/*.conf", message: "No file matches this pattern." },
      ],
    });
  });

  it("reports a folder without Apache files", () => {
    expect(findFiles(["empty"], root)).toEqual({
      targets: [],
      failures: [
        {
          file: "empty",
          message:
            "No Apache configuration files were found in this folder. A folder is searched only for file names that are certainly Apache's. Give other files by name or with a pattern.",
        },
      ],
    });
  });

  it.skipIf(process.getuid?.() === 0)(
    "reports a folder it may not open, and goes on",
    () => {
      const locked = workspace({ "a/httpd.conf": "", "b/httpd.conf": "" });
      chmodSync(join(locked, "a"), 0o000);
      try {
        expect(findFiles(["."], locked)).toEqual({
          targets: [
            { path: join(locked, "b", "httpd.conf"), file: "b/httpd.conf" },
          ],
          failures: [{ file: "a", message: "Permission denied." }],
        });
      } finally {
        chmodSync(join(locked, "a"), 0o700);
      }
    },
  );
});

describe("folderOfPattern", () => {
  it.each([
    ["conf/sites/*.conf", "/srv/conf/sites"],
    ["*.conf", "/srv"],
    ["**/*.conf", "/srv"],
    ["/etc/*.conf", "/etc"],
    ["/*.conf", "/"],
    ["conf/s[a-z]/x.conf", "/srv/conf"],
    ["../{a,b}/x.conf", "/"],
  ])("%s looks in %s", (pattern, folder) => {
    expect(folderOfPattern(pattern, "/srv")).toBe(resolve(folder));
  });
});

describe("a link that leads out of the folder", () => {
  const site = workspace({
    "outside/compose.yml": "",
    "apache2/sites-enabled/own.conf": "",
    "apache2/sites-available/shop.conf": "",
  });
  const repo = join(site, "apache2");
  symlinkSync(
    "../../outside/compose.yml",
    join(repo, "sites-enabled", "away.conf"),
  );
  symlinkSync("own.conf", join(repo, "sites-enabled", "near.conf"));
  symlinkSync(
    "../sites-available/shop.conf",
    join(repo, "sites-enabled", "shop.conf"),
  );
  const outside = (...args: string[]) =>
    findFiles(args, repo).targets.flatMap((target) =>
      target.outside ? [[target.file, target.outside]] : [],
    );
  const names = (args: string[]) => outside(...args).map(([file]) => file);
  const real = join(site, "outside", "compose.yml").split(sep).join("/");

  it("is marked in a folder search, with the file it leads to", () => {
    expect(outside(".")).toEqual([
      ["sites-enabled/away.conf", { real, searched: "the working folder" }],
    ]);
  });

  it("is marked by the folder that was searched, not by the working folder", () => {
    expect(outside("sites-enabled")).toEqual([
      ["sites-enabled/away.conf", { real, searched: "sites-enabled" }],
      [
        "sites-enabled/shop.conf",
        { real: "sites-available/shop.conf", searched: "sites-enabled" },
      ],
    ]);
  });

  it("is marked when a pattern matches it", () => {
    expect(outside("*/away.conf")).toEqual([
      ["sites-enabled/away.conf", { real, searched: "the working folder" }],
    ]);
  });

  it("is not marked when it is given by name, before or after a search", () => {
    expect(outside("sites-enabled/away.conf")).toEqual([]);
    expect(outside("sites-enabled/away.conf", ".")).toEqual([]);
    expect(outside(".", "sites-enabled/away.conf")).toEqual([]);
  });

  it("is not marked when another folder of the run holds the file itself", () => {
    expect(names(["sites-enabled", "sites-available/*"])).toEqual([
      "sites-enabled/away.conf",
    ]);
    expect(names(["sites-available/*", "sites-enabled"])).toEqual([
      "sites-enabled/away.conf",
    ]);
  });
});

// On Windows a file name cannot hold a backslash.
it.skipIf(sep === "\\")("takes a file with a backslash in its name", () => {
  const odd = workspace({ "apache2/conf.d/a\\b.conf": "" });
  expect(findFiles(["."], odd).targets.map((target) => target.file)).toEqual([
    "apache2/conf.d/a\\b.conf",
  ]);
});
