/**
 * Builds `data/catalog.json` from a checkout of the Apache httpd source at a
 * release tag: the manual's module pages, its page on upgrading from 2.2,
 * and the C command tables.
 *
 *   node scripts/build-catalog.ts [--source <checkout>] [--out <folder>]
 *
 * Without `--source` the pinned release is fetched with git into `.cache/`.
 * The checkout is only read; nothing in it is run.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { readCTables } from "./catalog/c-tables.ts";
import { readManual } from "./catalog/manual.ts";
import { buildCatalog, serializeCatalog } from "./catalog/merge.ts";
import { ALWAYS_TRUE_CONDITIONS } from "./catalog/overrides.ts";
import { apacheLicenseText, noticeText } from "./catalog/notice.ts";
import { fatalProblems } from "./catalog/problems.ts";

/** The httpd release the shipped catalog is built from. */
const HTTPD_TAG = "2.4.72";
const HTTPD_REPOSITORY = "https://github.com/apache/httpd.git";

/** The parts of the repository the build reads. */
const SPARSE_PATHS = [
  "/docs/manual/mod/*.xml",
  "/docs/manual/upgrading.xml",
  "/docs/manual/style/version.ent",
  "/modules/",
  "/server/",
  "/include/",
  "/os/",
  "/LICENSE",
  "/NOTICE",
];

/** The folders that hold command tables and their handlers. */
const SOURCE_FOLDERS = ["modules", "server", "os", "include"];

const projectRoot = path.resolve(import.meta.dirname, "..");

function git(args: string[]): void {
  execFileSync("git", args, { stdio: "inherit" });
}

/** Fetches the pinned release into `.cache/`, or returns the copy a previous run left there. */
function fetchSource(): string {
  const folder = path.join(projectRoot, ".cache", `httpd-${HTTPD_TAG}`);
  // The last path added to the list shows that the copy is complete.
  if (fs.existsSync(path.join(folder, "docs/manual/upgrading.xml"))) {
    return folder;
  }
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  git([
    "clone",
    "--depth=1",
    `--branch=${HTTPD_TAG}`,
    "--filter=blob:none",
    "--sparse",
    "--no-checkout",
    HTTPD_REPOSITORY,
    folder,
  ]);
  git(["-C", folder, "sparse-checkout", "set", "--no-cone", ...SPARSE_PATHS]);
  git(["-C", folder, "checkout"]);
  return folder;
}

/** The `.c` and `.h` files below a folder, as paths from the checkout's root with forward slashes. */
function sourceFiles(root: string, folder: string): string[] {
  const start = path.join(root, folder);
  if (!fs.existsSync(start)) return [];
  return fs
    .readdirSync(start, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.[ch]$/.test(file))
    .map((file) => path.posix.join(folder, file.split(path.sep).join("/")))
    .toSorted();
}

function main(): void {
  const { values } = parseArgs({
    options: { source: { type: "string" }, out: { type: "string" } },
  });
  const source = values.source ? path.resolve(values.source) : fetchSource();
  const outFolder = path.resolve(values.out ?? path.join(projectRoot, "data"));
  const read = (file: string): string =>
    fs.readFileSync(path.join(source, file), "utf8");

  const manual = readManual(read);
  if (!values.source && manual.version !== HTTPD_TAG) {
    throw new Error(
      `${source} holds httpd ${manual.version}, not ${HTTPD_TAG}; delete it and run again`,
    );
  }
  const tables = readCTables(
    {
      paths: SOURCE_FOLDERS.flatMap((folder) => sourceFiles(source, folder)),
      read,
    },
    { alwaysTrue: ALWAYS_TRUE_CONDITIONS },
  );
  const { data, problems, counts } = buildCatalog(manual, tables);

  const byKind = new Map<string, number>();
  for (const problem of problems) {
    byKind.set(problem.kind, (byKind.get(problem.kind) ?? 0) + 1);
  }
  const fatal = fatalProblems(problems);
  if (fatal.length > 0) {
    const list = fatal
      .map((problem) => `  [${problem.kind}] ${problem.message}`)
      .join("\n");
    throw new Error(
      `The httpd source holds something this script does not know. Nothing was written.\n${list}`,
    );
  }

  const json = serializeCatalog(data);
  fs.mkdirSync(outFolder, { recursive: true });
  fs.writeFileSync(path.join(outFolder, "catalog.json"), json);
  fs.writeFileSync(
    path.join(outFolder, "NOTICE"),
    noticeText(data.httpdVersion, read("NOTICE")),
  );
  fs.writeFileSync(
    path.join(outFolder, "LICENSE-APACHE-2.0"),
    apacheLicenseText(read("LICENSE")),
  );

  console.log(
    JSON.stringify(
      {
        httpdVersion: data.httpdVersion,
        ...counts,
        directives: data.directives.length,
        sourceFiles: tables.counts.files,
        commandTables: tables.counts.tables,
        knownProblems: Object.fromEntries(byKind),
        bytes: Buffer.byteLength(json),
      },
      null,
      2,
    ),
  );
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
