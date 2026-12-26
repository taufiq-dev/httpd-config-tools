/**
 * Writes the license texts of the packages that are built into the shipped
 * files. It runs in the build (`tsdown.config.ts`), not in the editor.
 *
 * `dist/extension.cjs` and `dist/server.cjs` hold the code of other packages,
 * and the build removes the comments that name their authors. Their licenses
 * ask that the copyright line and the license text go with every copy. So the
 * build asks the bundler which files went into each output, finds the package
 * each file belongs to, and writes the license files of those packages into
 * one text file beside the output.
 *
 * Some packages ship with the code of their dependencies inside their own
 * files. The bundler then sees one file of one package. So the packages a
 * built-in package names under `dependencies` are listed too, and theirs in
 * turn. What a package holds without naming it as a dependency has to be in
 * its own notice files, and those are copied as well.
 *
 * A package that has no license file stops the build: its code must not ship
 * without one.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** The name of the file, in the folder of the built files. */
export const NOTICES_FILE = "ThirdPartyNotices.txt";

/** One file a package came with: its license, or a notice it has to carry. */
export interface NoticeText {
  /** The name of the file in the package, such as `LICENSE`. */
  file: string;
  text: string;
}

export interface BundledPackage {
  name: string;
  version: string;
  /** The license as the package's `package.json` names it, such as `MIT`. */
  license: string;
  /** The license files first, then the notice files. Never empty. */
  texts: NoticeText[];
  /** The names under `dependencies` in its `package.json`. */
  dependencies: string[];
}

const LICENSE_FILE = /^(?:licen[cs]e|copying|unlicense)(?:[.-].*)?$/i;
const NOTICE_FILE = /^(?:notice|third-?party-?notices?)(?:[.-].*)?$/i;

const withSlashes = (path: string): string => path.replaceAll("\\", "/");

/**
 * The folder of the package a bundled file belongs to, or null for a file
 * that is no part of an installed package, such as this project's own source.
 *
 *     packageRootOf("/p/node_modules/@scope/name/lib/a.js") // "/p/node_modules/@scope/name"
 *     packageRootOf("/p/src/server/main.ts")                // null
 */
export function packageRootOf(id: string): string | null {
  // A name the bundler made up for a module of its own starts with a zero byte.
  if (id.startsWith("\0")) return null;
  const path = withSlashes(id).replace(/[?#].*$/, "");
  const marker = "/node_modules/";
  const at = path.lastIndexOf(marker);
  if (at === -1) return null;
  const parts = path.slice(at + marker.length).split("/");
  const length = parts[0]?.startsWith("@") ? 2 : 1;
  // The last part is the file, so a package folder has at least one more.
  if (parts.length <= length) return null;
  return path.slice(0, at + marker.length) + parts.slice(0, length).join("/");
}

/**
 * Reads what a package says about itself and the license files in its
 * folder. Throws when the package has no license file.
 */
export function readPackage(root: string): BundledPackage {
  const manifest = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  ) as {
    name?: unknown;
    version?: unknown;
    license?: unknown;
    dependencies?: unknown;
  };
  const name = typeof manifest.name === "string" ? manifest.name : root;
  const version =
    typeof manifest.version === "string" ? manifest.version : "unknown";
  const names = readdirSync(root).toSorted();
  const read = (file: string): NoticeText => ({
    file,
    text: readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n"),
  });
  const licenses = names.filter((file) => LICENSE_FILE.test(file)).map(read);
  if (licenses.length === 0) {
    throw new Error(
      `${name} ${version} is built into the shipped files and has no license file in ${root}. Its code cannot ship without one.`,
    );
  }
  return {
    name,
    version,
    license:
      typeof manifest.license === "string" ? manifest.license : "see below",
    texts: [
      ...licenses,
      ...names.filter((file) => NOTICE_FILE.test(file)).map(read),
    ],
    dependencies:
      typeof manifest.dependencies === "object" &&
      manifest.dependencies !== null
        ? Object.keys(manifest.dependencies)
        : [],
  };
}

/**
 * The folder a package finds a dependency in, as Node looks for it: in
 * `node_modules` of its own folder, then of each folder above. Null when the
 * dependency is not installed.
 */
export function dependencyRootOf(root: string, name: string): string | null {
  for (let folder = withSlashes(root); ;) {
    const found = `${folder}/node_modules/${name}`;
    if (existsSync(`${found}/package.json`)) {
      return withSlashes(realpathSync(found));
    }
    const parent = withSlashes(dirname(folder));
    if (parent === folder) return null;
    folder = parent;
  }
}

const RULE = "=".repeat(72);
const THIN_RULE = "-".repeat(72);

/**
 * The text of the notices file. `builtInto` gives, for each package by
 * `name@version`, the built files that hold its code.
 */
export function renderNotices(
  packages: readonly BundledPackage[],
  builtInto: ReadonlyMap<string, readonly string[]> = new Map(),
): string {
  const sorted = packages.toSorted(
    (a, b) =>
      a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
  const parts = [
    "Third-party notices",
    "",
    "The built files in this folder hold code of the packages listed below.",
    "Each package is given with its license and the notices it came with.",
    "",
    "A package is listed when one of its files was built in, or when a listed",
    "package names it as a dependency: some packages ship with the code of",
    "their dependencies inside their own files.",
    "",
    ...(sorted.length === 0
      ? ["No package is built into the files."]
      : sorted.map(
          (entry) => `- ${entry.name} ${entry.version} (${entry.license})`,
        )),
    "",
  ];
  for (const entry of sorted) {
    const files = builtInto.get(`${entry.name}@${entry.version}`) ?? [];
    parts.push(
      RULE,
      `${entry.name} ${entry.version}`,
      `License: ${entry.license}`,
      ...(files.length > 0
        ? [`Built into: ${files.toSorted().join(", ")}`]
        : []),
      RULE,
    );
    for (const { file, text } of entry.texts) {
      parts.push("", `${file}:`, THIN_RULE, text.trim(), "");
    }
  }
  return `${parts.join("\n").trimEnd()}\n`;
}

/** What the bundler tells about one file it wrote. */
interface WrittenChunk {
  type: string;
  fileName: string;
  /** The source files in the chunk, with how much of each is left in it. */
  modules?: Record<string, { renderedLength: number }>;
}

/** The part of a bundler plugin that is used here. */
export interface NoticesPlugin {
  name: string;
  generateBundle(
    output: { dir?: string | undefined },
    bundle: Record<string, WrittenChunk>,
  ): void;
}

/**
 * Collects the packages of every build that shares a folder and keeps the
 * notices file of that folder up to date.
 *
 *     const notices = createNotices();
 *     // in each build: plugins: [notices.plugin()]
 *
 * Each build adds what it holds and the file is written again with
 * everything known so far, so the last build leaves the complete file. In a
 * watch build a package that is no longer used stays listed until the build
 * is started again.
 */
export function createNotices(): {
  plugin(): NoticesPlugin;
  /** Every package seen so far. */
  packages(): BundledPackage[];
} {
  const byRoot = new Map<string, BundledPackage>();
  /** For `name@version`: the built files that hold the package. */
  const builtInto = new Map<string, Set<string>>();

  /** Notes a package for a built file, and the packages it depends on with it. */
  const add = (root: string, file: string): void => {
    let entry = byRoot.get(root);
    if (!entry) {
      entry = readPackage(root);
      byRoot.set(root, entry);
    }
    const key = `${entry.name}@${entry.version}`;
    const files = builtInto.get(key);
    // Seen for this file already: its dependencies are noted too.
    if (files?.has(file)) return;
    if (files) files.add(file);
    else builtInto.set(key, new Set([file]));
    for (const name of entry.dependencies) {
      const found = dependencyRootOf(root, name);
      if (found !== null) add(found, file);
    }
  };

  /** One entry for each package: the same release can be installed in two folders. */
  const packages = (): BundledPackage[] => {
    const byKey = new Map<string, BundledPackage>();
    for (const entry of byRoot.values()) {
      byKey.set(`${entry.name}@${entry.version}`, entry);
    }
    return [...byKey.values()];
  };

  return {
    packages,
    plugin: () => ({
      name: "third-party-notices",
      generateBundle(output, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== "chunk" || !chunk.modules) continue;
          for (const [id, module] of Object.entries(chunk.modules)) {
            // A file of which nothing is left in the output is not shipped.
            if (module.renderedLength === 0) continue;
            const root = packageRootOf(id);
            if (root !== null && existsSync(join(root, "package.json"))) {
              add(root, chunk.fileName);
            }
          }
        }
        const file = join(output.dir ?? "dist", NOTICES_FILE);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(
          file,
          renderNotices(
            packages(),
            new Map([...builtInto].map(([key, files]) => [key, [...files]])),
          ),
        );
      },
    }),
  };
}
