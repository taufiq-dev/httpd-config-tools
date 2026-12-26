import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CONFIG_FILE_NAME } from "../core/config.ts";
import {
  CONFIG_FILE_LIMIT,
  findConfigFile,
  loadConfigFile,
  searchConfigFile,
} from "./config-file.ts";

const root = mkdtempSync(join(tmpdir(), "act-config-"));
const deep = join(root, "a", "b");
mkdirSync(deep, { recursive: true });
const file = join(root, "a", CONFIG_FILE_NAME);
writeFileSync(file, '{"indent": 2, "oops": true}');

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("findConfigFile", () => {
  it("finds the file in a folder above", () => {
    expect(findConfigFile(deep)).toBe(file);
  });

  it("stops at the stop folder", () => {
    expect(findConfigFile(deep, deep)).toBeUndefined();
    expect(findConfigFile(deep, join(root, "a"))).toBe(file);
  });
});

/**
 * A settings file above a repository belongs to something else: a stray
 * file in a home folder, or another project. It must not apply to the files
 * of the repository.
 */
describe("the search and the top folder of a repository", () => {
  const home = join(root, "home");
  const stray = join(home, CONFIG_FILE_NAME);
  const project = join(home, "project");
  const inProject = join(project, "conf", "extra");
  const plain = join(home, "plain", "conf");
  const worktree = join(home, "worktree");
  mkdirSync(join(project, ".git"), { recursive: true });
  mkdirSync(inProject, { recursive: true });
  mkdirSync(plain, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(stray, "{}");
  // In a worktree and in a submodule, .git is a file.
  writeFileSync(join(worktree, ".git"), "gitdir: /srv/git/worktrees/x\n");

  it("ends at the folder with a .git entry", () => {
    expect(findConfigFile(inProject)).toBeUndefined();
    expect(findConfigFile(project)).toBeUndefined();
    expect(searchConfigFile(inProject)).toEqual({
      lastFolder: project,
      end: "repository",
    });
  });

  it("ends at a .git file as well", () => {
    expect(searchConfigFile(worktree)).toEqual({
      lastFolder: worktree,
      end: "repository",
    });
  });

  it("goes on above a folder that has none", () => {
    expect(findConfigFile(plain)).toBe(stray);
    expect(searchConfigFile(plain)).toEqual({
      file: stray,
      lastFolder: home,
      end: "found",
    });
  });

  it("still takes a settings file in the top folder of the repository", () => {
    const own = join(project, CONFIG_FILE_NAME);
    writeFileSync(own, "{}");
    try {
      expect(findConfigFile(inProject)).toBe(own);
      expect(findConfigFile(project)).toBe(own);
    } finally {
      rmSync(own);
    }
  });

  it("takes a settings file below the top folder before it gets there", () => {
    const nearer = join(project, "conf", CONFIG_FILE_NAME);
    writeFileSync(nearer, "{}");
    try {
      expect(findConfigFile(inProject)).toBe(nearer);
    } finally {
      rmSync(nearer);
    }
  });

  it("says where a search without a result ended", () => {
    expect(searchConfigFile(deep, deep)).toEqual({
      lastFolder: deep,
      end: "stop-folder",
    });
  });

  it.skipIf(process.platform === "win32")(
    "takes a .git that is a broken link as a mark too",
    () => {
      const linked = join(home, "linked");
      mkdirSync(linked);
      symlinkSync(join(home, "nowhere"), join(linked, ".git"));
      expect(searchConfigFile(linked).end).toBe("repository");
    },
  );
});

describe("loadConfigFile", () => {
  it("reads the settings and reports unknown keys", () => {
    const loaded = loadConfigFile(file);
    expect(loaded.path).toBe(file);
    expect(loaded.config).toEqual({ indent: 2 });
    expect(loaded.problems.map((problem) => problem.key)).toEqual(["oops"]);
  });

  it("reports a missing file without throwing", () => {
    const loaded = loadConfigFile(join(root, "missing.json"));
    expect(loaded.config).toEqual({});
    expect(loaded.problems).toHaveLength(1);
  });

  // The message is shown to the user after the name of the file, so it
  // must not repeat the path or use the words of the operating system.
  it("says in plain words that a file is missing", () => {
    expect(loadConfigFile(join(root, "missing.json")).problems).toEqual([
      { key: "", message: "Cannot read the file: No such file or folder." },
    ]);
  });

  it("says that a folder is not a file", () => {
    expect(loadConfigFile(deep).problems).toEqual([
      {
        key: "",
        message: "Cannot read the file: This is a folder, not a file.",
      },
    ]);
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "says that a file may not be read",
    () => {
      const locked = join(root, "locked.json");
      writeFileSync(locked, "{}", { mode: 0o000 });
      expect(loadConfigFile(locked).problems).toEqual([
        { key: "", message: "Cannot read the file: Permission denied." },
      ]);
    },
  );

  it("reads a file that an editor saved with a byte-order mark", () => {
    const marked = join(root, "marked.json");
    writeFileSync(marked, '\uFEFF{"indent": "tab"}');
    expect(loadConfigFile(marked)).toEqual({
      path: marked,
      config: { indent: "tab" },
      problems: [],
    });
  });

  // Reading /dev/zero never ends, and opening a pipe that nobody writes to
  // waits for ever. A path given with --config can be a link to either.
  it.skipIf(process.platform === "win32")(
    "does not open a device or a pipe, also behind a link",
    () => {
      const device = join(root, "device.json");
      symlinkSync("/dev/zero", device);
      const pipe = join(root, "pipe.json");
      execFileSync("mkfifo", [pipe]);
      for (const path of [device, pipe]) {
        expect(loadConfigFile(path).problems).toEqual([
          { key: "", message: "Cannot read the file: This is not a file." },
        ]);
      }
    },
  );

  it("does not read a file that is far too large to be one", () => {
    const large = join(root, "large.json");
    writeFileSync(large, `{}${" ".repeat(CONFIG_FILE_LIMIT - 2)}`);
    expect(loadConfigFile(large).problems).toEqual([]);
    writeFileSync(large, `{}${" ".repeat(CONFIG_FILE_LIMIT - 1)}`);
    expect(loadConfigFile(large).problems[0]!.message).toMatch(
      /^Cannot read the file: It is larger than 1 MB/,
    );
  });
});
