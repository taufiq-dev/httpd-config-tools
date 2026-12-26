/**
 * A folder with more files than a function call takes arguments: a host
 * with one file for each of its 150,000 sites. Making that many files would
 * take the test half a minute, so the listing of one folder is made up.
 */
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { findFiles } from "./discover.ts";
import { removeWorkspaces, workspace } from "./test-support.ts";

// vi.mock runs before the rest of the file, so what it needs is hoisted too.
const { MANY, BIG_FOLDER } = vi.hoisted(() => ({
  MANY: 150_000,
  BIG_FOLDER: "sites-available",
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const madeUp = Array.from(
    { length: MANY },
    (_, index) =>
      ({
        name: `site${String(index).padStart(6, "0")}.conf`,
        isDirectory: () => false,
        isFile: () => true,
        isSymbolicLink: () => false,
      }) as Dirent,
  );
  return {
    ...real,
    readdirSync: ((path: string, options: { withFileTypes: true }) =>
      path.endsWith(BIG_FOLDER)
        ? madeUp
        : real.readdirSync(path, options)) as typeof real.readdirSync,
    // The made-up files are not on the disk, so they have no other name.
    realpathSync: ((path: string) =>
      path.includes(BIG_FOLDER)
        ? path
        : real.realpathSync(path)) as typeof real.realpathSync,
  };
});

afterAll(removeWorkspaces);

describe("findFiles in a very large folder", () => {
  it("takes every file of a folder with 150,000 of them", () => {
    const root = workspace({ [`apache2/${BIG_FOLDER}/keep`]: "" });
    const { targets, failures } = findFiles(["apache2"], root);
    expect(failures).toEqual([]);
    expect(targets).toHaveLength(MANY);
    expect(targets[0]).toEqual({
      path: join(root, "apache2", BIG_FOLDER, "site000000.conf"),
      file: `apache2/${BIG_FOLDER}/site000000.conf`,
    });
    expect(targets.at(-1)!.file).toBe(
      `apache2/${BIG_FOLDER}/site${MANY - 1}.conf`,
    );
    // The test is about the number of files. On a busy machine it is slow.
  }, 60_000);
});
