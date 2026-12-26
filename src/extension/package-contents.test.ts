/** What the .vsix holds, as `.vscodeignore` says it: the files the editor loads, and no more. */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NOTICES_FILE } from "./third-party-notices.ts";

const root = (name: string): string =>
  fileURLToPath(new URL(`../../${name}`, import.meta.url));

const lines = readFileSync(root(".vscodeignore"), "utf8")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line !== "" && !line.startsWith("#"));
const letIn = lines
  .filter((line) => line.startsWith("!"))
  .map((line) => line.slice(1));

interface Manifest {
  main: string;
  icon: string;
  bin: Record<string, string>;
  private: boolean;
  files?: string[];
  scripts: Record<string, string>;
  contributes: {
    languages: { configuration: string }[];
    grammars: { path: string }[];
  };
}
const manifest = JSON.parse(
  readFileSync(root("package.json"), "utf8"),
) as Manifest;
const plain = (path: string): string => path.replace(/^\.\//, "");

describe("the files of the .vsix", () => {
  it("are named one by one: everything else stays out", () => {
    expect(lines.filter((line) => !line.startsWith("!"))).toEqual(["**"]);
    expect(letIn.filter((path) => /[*?[]/.test(path))).toEqual([]);
  });

  it("hold what the manifest tells the editor to load", () => {
    const loaded = [
      manifest.main,
      manifest.icon,
      ...manifest.contributes.languages.map(
        (language) => language.configuration,
      ),
      ...manifest.contributes.grammars.map((grammar) => grammar.path),
    ].map(plain);
    for (const path of [...loaded, "dist/server.cjs"]) {
      expect(letIn).toContain(path);
    }
  });

  it("hold the pages the editor shows for an extension, and they exist", () => {
    for (const path of ["README.md", "CHANGELOG.md", manifest.icon]) {
      expect(letIn).toContain(path);
      expect(existsSync(root(path))).toBe(true);
    }
  });

  it("have an icon of 256 by 256 pixels, drawn from the SVG beside it", () => {
    expect(manifest.icon).toBe("assets/icon.png");
    const png = readFileSync(root(manifest.icon));
    // A PNG starts with eight fixed bytes; width and height follow the
    // header of the first chunk, as two numbers of four bytes.
    expect(png.subarray(0, 8).toString("latin1")).toBe("\x89PNG\r\n\x1a\n");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([256, 256]);
    expect(existsSync(root("assets/icon.svg"))).toBe(true);
    // The source of the drawing is for the repository, not for the editor.
    expect(letIn).not.toContain("assets/icon.svg");
  });

  it("hold the license of the code and the two files the manual's texts ask for", () => {
    for (const path of ["LICENSE", "data/NOTICE", "data/LICENSE-APACHE-2.0"]) {
      expect(letIn).toContain(path);
      expect(existsSync(root(path))).toBe(true);
    }
  });

  it("hold the license texts of the packages that are built into the two code files", () => {
    // The build writes the file beside the code, see `third-party-notices.ts`.
    expect(letIn).toContain(`dist/${NOTICES_FILE}`);
    expect(readFileSync(root("tsdown.config.ts"), "utf8")).toContain(
      "plugins: [notices.plugin()]",
    );
  });

  it("hold nothing the editor does not use", () => {
    expect(letIn.toSorted()).toEqual(
      [
        "CHANGELOG.md",
        "LICENSE",
        "README.md",
        "assets/icon.png",
        "data/LICENSE-APACHE-2.0",
        "data/NOTICE",
        "dist/ThirdPartyNotices.txt",
        "dist/extension.cjs",
        "dist/server.cjs",
        "language-configuration.json",
        "syntaxes/httpd-config.tmLanguage.json",
      ].toSorted(),
    );
    // The command-line tool is a third of the size and no part of the extension.
    expect(letIn).not.toContain("dist/cli.cjs");
  });
});

describe("the command-line tool", () => {
  it("is built by the same build, and stays out of the .vsix", () => {
    // The manifest names it for a checkout and for a package of its own one
    // day. The .vsix does not hold the file, so no editor may rely on it.
    expect(manifest.bin).toEqual({ "httpd-config-tools": "./dist/cli.cjs" });
    expect(letIn).not.toContain(plain(manifest.bin["httpd-config-tools"]!));
    expect(readFileSync(root("tsdown.config.ts"), "utf8")).toContain(
      'entry: { cli: "src/cli/main.ts" }',
    );
  });

  it("is in no package that could be published by accident", () => {
    // "private" is what keeps npm from publishing the whole repository. A
    // "files" list cannot do it here: vsce stops when it finds one beside a
    // .vscodeignore. An npm package needs a manifest of its own.
    expect(manifest.private).toBe(true);
    expect(manifest.files).toBeUndefined();
  });
});

describe("packaging", () => {
  it("builds first, with the command of the build script", () => {
    expect(manifest.scripts["vscode:prepublish"]).toBe(manifest.scripts.build);
    expect(manifest.scripts.build).toBe("tsdown");
  });
});
