/** The notices file: which packages it names, what it holds for each, and that the build wrote it. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  createNotices,
  dependencyRootOf,
  NOTICES_FILE,
  packageRootOf,
  readPackage,
  renderNotices,
} from "./third-party-notices.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "notices-")));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Writes a package folder with the given files and returns its path. */
function install(
  folder: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): string {
  const root = join(scratch, folder);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root.replaceAll("\\", "/");
}

describe("the package a bundled file belongs to", () => {
  it("is the folder below the last node_modules", () => {
    expect(packageRootOf("/p/node_modules/one/lib/a.js")).toBe(
      "/p/node_modules/one",
    );
    expect(
      packageRootOf("/p/node_modules/.store/one@1/node_modules/one/index.js"),
    ).toBe("/p/node_modules/.store/one@1/node_modules/one");
    expect(packageRootOf("C:\\p\\node_modules\\one\\index.js")).toBe(
      "C:/p/node_modules/one",
    );
  });

  it("takes two parts for a name with a scope", () => {
    expect(packageRootOf("/p/node_modules/@scope/name/lib/a.js")).toBe(
      "/p/node_modules/@scope/name",
    );
  });

  it("is nothing for the project's own files and for names the bundler makes up", () => {
    expect(packageRootOf("/p/src/server/main.ts")).toBeNull();
    expect(packageRootOf("\0rolldown/runtime.js")).toBeNull();
    expect(packageRootOf("/p/node_modules/one")).toBeNull();
  });

  it("leaves a query behind the file name out", () => {
    expect(packageRootOf("/p/node_modules/one/a.js?raw")).toBe(
      "/p/node_modules/one",
    );
  });
});

describe("what is read from a package", () => {
  it("is its name, version, license, and the license and notice files", () => {
    const root = install(
      "read/node_modules/one",
      {
        name: "one",
        version: "1.2.3",
        license: "MIT",
        dependencies: { two: "^1.0.0" },
      },
      {
        "License.txt":
          "Copyright (c) Someone\r\n\r\nPermission is granted.\r\n",
        "thirdpartynotices.txt": "Holds parts of other code.",
        NOTICE: "A notice.",
        "README.md": "Not a license.",
        "lib/license-check.js": "// not in the top folder",
      },
    );
    expect(readPackage(root)).toEqual({
      name: "one",
      version: "1.2.3",
      license: "MIT",
      texts: [
        {
          file: "License.txt",
          text: "Copyright (c) Someone\n\nPermission is granted.\n",
        },
        { file: "NOTICE", text: "A notice." },
        { file: "thirdpartynotices.txt", text: "Holds parts of other code." },
      ],
      dependencies: ["two"],
    });
  });

  it("takes the usual names of a license file", () => {
    for (const name of [
      "LICENSE",
      "LICENCE",
      "LICENSE.md",
      "license.txt",
      "LICENSE-MIT",
      "COPYING",
    ]) {
      const root = install(
        `names/${name}/node_modules/one`,
        { name: "one", version: "1.0.0" },
        { [name]: "The text." },
      );
      expect(readPackage(root).texts.map((text) => text.file)).toEqual([name]);
    }
  });

  it("stops the build for a package without a license file", () => {
    const root = install(
      "bare/node_modules/bare",
      { name: "bare", version: "0.1.0", license: "MIT" },
      { "README.md": "MIT licensed." },
    );
    expect(() => readPackage(root)).toThrow(
      /bare 0\.1\.0 .* has no license file/,
    );
  });
});

describe("where a package finds a dependency", () => {
  it("is its own node_modules first, then the folders above", () => {
    const one = install("deps/node_modules/one", { name: "one" });
    const own = install("deps/node_modules/one/node_modules/two", {
      name: "two",
    });
    const above = install("deps/node_modules/three", { name: "three" });
    expect(dependencyRootOf(one, "two")).toBe(own);
    expect(dependencyRootOf(one, "three")).toBe(above);
    expect(dependencyRootOf(one, "four")).toBeNull();
  });

  it("follows a link to the real folder, so one package is read once", () => {
    const real = install("links/store/two@1/node_modules/two", { name: "two" });
    const one = install("links/store/one@1/node_modules/one", { name: "one" });
    symlinkSync(
      real,
      join(scratch, "links/store/one@1/node_modules/two"),
      "dir",
    );
    expect(dependencyRootOf(one, "two")).toBe(real);
  });
});

describe("the text of the notices file", () => {
  const one = {
    name: "one",
    version: "1.0.0",
    license: "MIT",
    texts: [{ file: "LICENSE", text: "Copyright (c) One\n\nThe terms.\n" }],
    dependencies: [],
  };
  const two = {
    name: "@scope/two",
    version: "2.0.0",
    license: "ISC",
    texts: [
      { file: "LICENSE.md", text: "The terms of two." },
      { file: "NOTICE", text: "A notice of two." },
    ],
    dependencies: [],
  };

  it("lists every package, sorted by name, then gives each one's texts whole", () => {
    const text = renderNotices(
      [one, two],
      new Map([
        ["one@1.0.0", ["server.cjs", "extension.cjs"]],
        ["@scope/two@2.0.0", ["server.cjs"]],
      ]),
    );
    expect(text.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      "- @scope/two 2.0.0 (ISC)",
      "- one 1.0.0 (MIT)",
    ]);
    expect(text).toContain(
      "one 1.0.0\nLicense: MIT\nBuilt into: extension.cjs, server.cjs\n",
    );
    expect(text).toContain(
      "LICENSE:\n" + "-".repeat(72) + "\nCopyright (c) One\n\nThe terms.\n",
    );
    expect(text).toContain(
      "NOTICE:\n" + "-".repeat(72) + "\nA notice of two.\n",
    );
    expect(text.indexOf("@scope/two 2.0.0\nLicense")).toBeLessThan(
      text.indexOf("one 1.0.0\nLicense"),
    );
    // One line ending at the end, whatever the last text ends with.
    expect(text.endsWith("The terms.\n")).toBe(true);
  });

  it("says so when no package is built in", () => {
    expect(renderNotices([])).toContain("No package is built into the files.");
  });
});

describe("the notices of a build", () => {
  it("name the packages of the bundled files and the packages those depend on", () => {
    const out = join(scratch, "build/dist");
    const top = install(
      "build/node_modules/top",
      {
        name: "top",
        version: "1.0.0",
        license: "MIT",
        dependencies: { inner: "*" },
      },
      { LICENSE: "Copyright (c) Top" },
    );
    // Its code is inside a file of "top", so the bundler never names it.
    install(
      "build/node_modules/inner",
      {
        name: "inner",
        version: "2.0.0",
        license: "ISC",
        dependencies: { deepest: "*" },
      },
      { LICENSE: "Copyright (c) Inner" },
    );
    install(
      "build/node_modules/deepest",
      { name: "deepest", version: "3.0.0", license: "MIT" },
      { "LICENSE.md": "Copyright (c) Deepest" },
    );
    const unused = install(
      "build/node_modules/unused",
      { name: "unused", version: "4.0.0", license: "MIT" },
      { LICENSE: "Copyright (c) Unused" },
    );
    const other = install(
      "build/node_modules/other",
      { name: "other", version: "5.0.0", license: "MIT" },
      { LICENSE: "Copyright (c) Other" },
    );

    const notices = createNotices();
    notices.plugin().generateBundle(
      { dir: out },
      {
        "server.cjs": {
          type: "chunk",
          fileName: "server.cjs",
          modules: {
            [`${scratch}/build/src/main.ts`]: { renderedLength: 10 },
            [`${top}/lib/index.js`]: { renderedLength: 10 },
            // Nothing of this file is left in the output.
            [`${unused}/index.js`]: { renderedLength: 0 },
          },
        },
        "server.cjs.map": { type: "asset", fileName: "server.cjs.map" },
      },
    );
    const first = readFileSync(join(out, NOTICES_FILE), "utf8");
    expect(first.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      "- deepest 3.0.0 (MIT)",
      "- inner 2.0.0 (ISC)",
      "- top 1.0.0 (MIT)",
    ]);
    expect(first).toContain("Copyright (c) Deepest");
    expect(first).not.toContain("Unused");

    // A second build that shares the folder adds to the same file.
    notices.plugin().generateBundle(
      { dir: out },
      {
        "extension.cjs": {
          type: "chunk",
          fileName: "extension.cjs",
          modules: {
            [`${top}/lib/index.js`]: { renderedLength: 10 },
            [`${other}/index.js`]: { renderedLength: 10 },
          },
        },
      },
    );
    const second = readFileSync(join(out, NOTICES_FILE), "utf8");
    expect(second.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      "- deepest 3.0.0 (MIT)",
      "- inner 2.0.0 (ISC)",
      "- other 5.0.0 (MIT)",
      "- top 1.0.0 (MIT)",
    ]);
    expect(second).toContain(
      "top 1.0.0\nLicense: MIT\nBuilt into: extension.cjs, server.cjs\n",
    );
    expect(second).toContain(
      "other 5.0.0\nLicense: MIT\nBuilt into: extension.cjs\n",
    );
    expect(
      notices
        .packages()
        .map((entry) => entry.name)
        .toSorted(),
    ).toEqual(["deepest", "inner", "other", "top"]);
  });

  it("fail when a bundled package has no license file", () => {
    const bare = install("fail/node_modules/bare", {
      name: "bare",
      version: "1.0.0",
    });
    expect(() =>
      createNotices()
        .plugin()
        .generateBundle(
          { dir: join(scratch, "fail/dist") },
          {
            "server.cjs": {
              type: "chunk",
              fileName: "server.cjs",
              modules: { [`${bare}/index.js`]: { renderedLength: 1 } },
            },
          },
        ),
    ).toThrow(/has no license file/);
  });
});

// The file the build wrote, checked against the sources: the packages the
// three entry files import, found here by reading the import lines, and the
// packages those depend on, found by Node's own lookup.
const base =
  process.env["BUNDLE_DIR"] ?? fileURLToPath(new URL("../..", import.meta.url));
const repo = fileURLToPath(new URL("../..", import.meta.url));
const noticesFile = join(base, "dist", NOTICES_FILE);
const isBuilt = ["extension.cjs", "server.cjs"].every((name) =>
  existsSync(join(base, "dist", name)),
);

/** The outside packages that the source files reachable from `entry` import for their code. */
function importedPackages(entry: string, seen = new Set<string>()): string[] {
  const file = resolve(entry);
  if (seen.has(file)) return [];
  seen.add(file);
  const found: string[] = [];
  const text = readFileSync(file, "utf8");
  // An import of types only leaves no code behind.
  for (const match of text.matchAll(
    /^(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s+)?"([^"]+)"/gm,
  )) {
    const name = match[1]!;
    if (name.startsWith(".")) {
      found.push(...importedPackages(resolve(dirname(file), name), seen));
    } else if (!name.startsWith("node:") && name !== "vscode") {
      const parts = name.split("/");
      found.push(parts.slice(0, name.startsWith("@") ? 2 : 1).join("/"));
    }
  }
  return found;
}

/** `name version` of each package and of everything it depends on. */
function withDependencies(names: readonly string[]): string[] {
  const seen = new Map<string, string>();
  const visit = (name: string, from: URL): void => {
    const found = findPackageJSON(name, from);
    if (found === undefined) return;
    const file = realpathSync(found);
    if (seen.has(file)) return;
    const manifest = JSON.parse(readFileSync(file, "utf8")) as {
      name: string;
      version: string;
      dependencies?: Record<string, string>;
    };
    seen.set(file, `${manifest.name} ${manifest.version}`);
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      visit(dependency, pathToFileURL(file));
    }
  };
  for (const name of names) visit(name, pathToFileURL(join(repo, "x.js")));
  return [...new Set(seen.values())].toSorted();
}

describe.skipIf(!isBuilt)("the notices file of the built files", () => {
  const text = existsSync(noticesFile) ? readFileSync(noticesFile, "utf8") : "";
  const listed = text
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).replace(/ \([^)]*\)$/, ""));

  it("is written beside them", () => {
    expect(existsSync(noticesFile)).toBe(true);
  });

  it("names every package the shipped code imports, and what those depend on", () => {
    const imported = [
      "src/extension/extension.ts",
      "src/server/main.ts",
      "src/cli/main.ts",
    ].flatMap((entry) => importedPackages(join(repo, entry)));
    expect(imported.length).toBeGreaterThan(0);
    expect(listed.toSorted()).toEqual(withDependencies(imported));
  });

  it("holds a license text for each package it names", () => {
    expect(listed.length).toBeGreaterThan(0);
    const sections = text.split(`\n${"=".repeat(72)}\n`);
    for (const name of listed) {
      // A section is a heading between two rules, then the texts.
      const at = sections.findIndex((section) =>
        section.startsWith(`${name}\nLicense: `),
      );
      const body = at === -1 ? "" : (sections[at + 1] ?? "");
      expect({
        name,
        startsWithFile: /^\n\S+:\n-{72}\n/.test(body),
        // No license text is shorter than this.
        longEnough: body.length > 300,
        isLicense: /copyright|license/i.test(body),
      }).toEqual({
        name,
        startsWithFile: true,
        longEnough: true,
        isLicense: true,
      });
    }
  });
});
