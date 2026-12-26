import * as fs from "node:fs";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeWorkspaces, workspace } from "./test-support.ts";
import { CHANGED_MEANWHILE, replaceFile, type FileOps } from "./write.ts";

afterAll(removeWorkspaces);

const OLD = "old text\n";
const NEW = "new text, and longer than the old one\n";

const isRoot = process.getuid?.() === 0;

function fails(code: string): never {
  throw Object.assign(new Error(`${code}: made up for the test`), { code });
}

describe("replaceFile", () => {
  it("puts the new text in the file and leaves nothing else behind", () => {
    const root = workspace({ "site.conf": OLD });
    replaceFile(join(root, "site.conf"), NEW);
    expect(readFileSync(join(root, "site.conf"), "utf8")).toBe(NEW);
    expect(readdirSync(root)).toEqual(["site.conf"]);
  });

  it("writes the bytes of the text as UTF-8, a byte-order mark included", () => {
    const root = workspace({ "site.conf": OLD });
    replaceFile(join(root, "site.conf"), "\uFEFFServerAdmin é\r\n");
    expect([...readFileSync(join(root, "site.conf"))]).toEqual([
      0xef,
      0xbb,
      0xbf,
      ...Buffer.from("ServerAdmin é\r\n", "utf8"),
    ]);
  });

  // The file is never opened for writing: the text goes to a new file,
  // which then takes the place of the old one in one step.
  it("replaces the file in one step instead of writing into it", () => {
    const root = workspace({ "site.conf": OLD });
    const before = statSync(join(root, "site.conf")).ino;
    replaceFile(join(root, "site.conf"), NEW);
    expect(statSync(join(root, "site.conf")).ino).not.toBe(before);
  });

  it.each([
    ["the disk is full while the text is written", "writeFileSync", "ENOSPC"],
    ["the text cannot be flushed to the disk", "fsyncSync", "EIO"],
    [
      "the new file cannot take the place of the old one",
      "renameSync",
      "EBUSY",
    ],
  ] as const)("leaves the file as it was when %s", (_what, step, code) => {
    const root = workspace({ "site.conf": OLD });
    const ops: FileOps = { ...fs, [step]: () => fails(code) };
    expect(() => replaceFile(join(root, "site.conf"), NEW, ops)).toThrow(code);
    expect(readFileSync(join(root, "site.conf"), "utf8")).toBe(OLD);
    // The half-written copy is gone too.
    expect(readdirSync(root)).toEqual(["site.conf"]);
  });

  it("leaves the file as it was when half of the text got written", () => {
    const root = workspace({ "site.conf": OLD });
    const ops: FileOps = {
      ...fs,
      writeFileSync(file, data) {
        fs.writeFileSync(file, String(data).slice(0, 5));
        fails("ENOSPC");
      },
    };
    expect(() => replaceFile(join(root, "site.conf"), NEW, ops)).toThrow(
      "ENOSPC",
    );
    expect(readFileSync(join(root, "site.conf"), "utf8")).toBe(OLD);
    expect(readdirSync(root)).toEqual(["site.conf"]);
  });

  it("keeps a link a link and replaces the file it points at", () => {
    const root = workspace({ "sites-available/site.conf": OLD });
    mkdirSync(join(root, "sites-enabled"));
    symlinkSync(
      "../sites-available/site.conf",
      join(root, "sites-enabled", "site.conf"),
    );
    replaceFile(join(root, "sites-enabled", "site.conf"), NEW);
    expect(
      lstatSync(join(root, "sites-enabled", "site.conf")).isSymbolicLink(),
    ).toBe(true);
    expect(readFileSync(join(root, "sites-available/site.conf"), "utf8")).toBe(
      NEW,
    );
    expect(readdirSync(join(root, "sites-enabled"))).toEqual(["site.conf"]);
    expect(readdirSync(join(root, "sites-available"))).toEqual(["site.conf"]);
  });

  it.each([0o600, 0o640, 0o755])(
    "keeps the permissions %o of the file",
    (mode) => {
      const root = workspace({ "site.conf": OLD });
      chmodSync(join(root, "site.conf"), mode);
      replaceFile(join(root, "site.conf"), NEW);
      expect(statSync(join(root, "site.conf")).mode & 0o7777).toBe(mode);
    },
  );

  it.skipIf(isRoot)("refuses a file that may not be written", () => {
    const root = workspace({ "site.conf": OLD });
    chmodSync(join(root, "site.conf"), 0o444);
    expect(() => replaceFile(join(root, "site.conf"), NEW)).toThrow(
      expect.objectContaining({ code: "EACCES" }),
    );
    expect(readFileSync(join(root, "site.conf"), "utf8")).toBe(OLD);
    expect(readdirSync(root)).toEqual(["site.conf"]);
  });

  it.skipIf(isRoot)(
    "says that the folder is the problem when no file can be made in it",
    () => {
      const root = workspace({ "conf/site.conf": OLD });
      chmodSync(join(root, "conf"), 0o555);
      try {
        expect(() => replaceFile(join(root, "conf", "site.conf"), NEW)).toThrow(
          "The folder of the file may not be written to. The new text is put in a new file there first, so that the file is never half written.",
        );
        expect(readFileSync(join(root, "conf/site.conf"), "utf8")).toBe(OLD);
      } finally {
        chmodSync(join(root, "conf"), 0o755);
      }
    },
  );

  it("refuses to replace a file whose owner it cannot keep", () => {
    const root = workspace({ "site.conf": OLD });
    const real = statSync(join(root, "site.conf"));
    const ops: FileOps = {
      ...fs,
      // The file belongs to somebody else, and only root may give a file away.
      statSync: ((path: fs.PathLike) =>
        Object.assign(fs.statSync(path), {
          uid: real.uid + 1,
        })) as typeof fs.statSync,
      fchownSync: () => fails("EPERM"),
    };
    expect(() => replaceFile(join(root, "site.conf"), NEW, ops)).toThrow(
      "The file belongs to another user or group, and replacing it would change that. Run the command as the owner of the file.",
    );
    expect(readFileSync(join(root, "site.conf"), "utf8")).toBe(OLD);
    expect(readdirSync(root)).toEqual(["site.conf"]);
  });

  it("gives the new file the owner and group of the old one", () => {
    const root = workspace({ "site.conf": OLD });
    const real = statSync(join(root, "site.conf"));
    const given: number[][] = [];
    const ops: FileOps = {
      ...fs,
      statSync: ((path: fs.PathLike) =>
        Object.assign(fs.statSync(path), {
          uid: real.uid + 1,
          gid: real.gid + 2,
        })) as typeof fs.statSync,
      fchownSync: (_fd, uid, gid) => void given.push([uid, gid]),
    };
    replaceFile(join(root, "site.conf"), NEW, ops);
    expect(given).toEqual([[real.uid + 1, real.gid + 2]]);
    expect(readFileSync(join(root, "site.conf"), "utf8")).toBe(NEW);
  });

  it("reports a file that is gone", () => {
    const root = workspace();
    expect(() => replaceFile(join(root, "site.conf"), NEW)).toThrow(
      expect.objectContaining({ code: "ENOENT" }),
    );
    expect(readdirSync(root)).toEqual([]);
  });
});

describe("a file that something else changes in the meantime", () => {
  it("is left as it is now, and nothing is left behind", () => {
    const root = workspace({ "site.conf": `${OLD}Listen 8081\n` });
    const path = join(root, "site.conf");
    expect(() => replaceFile(path, NEW, undefined, OLD)).toThrow(
      CHANGED_MEANWHILE,
    );
    expect(readFileSync(path, "utf8")).toBe(`${OLD}Listen 8081\n`);
    expect(readdirSync(root)).toEqual(["site.conf"]);
  });

  it("is noticed up to the moment before it is replaced", () => {
    const root = workspace({ "site.conf": OLD });
    const path = join(root, "site.conf");
    const ops: FileOps = {
      ...fs,
      fsyncSync(fd) {
        fs.fsyncSync(fd);
        fs.appendFileSync(path, "Listen 8081\n");
      },
    };
    expect(() => replaceFile(path, NEW, ops, OLD)).toThrow(CHANGED_MEANWHILE);
    expect(readFileSync(path, "utf8")).toBe(`${OLD}Listen 8081\n`);
  });

  it("is replaced when it still holds the text that was read", () => {
    const text = "\uFEFFServerAdmin é\r\n";
    const root = workspace({ "site.conf": text });
    replaceFile(join(root, "site.conf"), NEW, undefined, text);
    expect(readFileSync(join(root, "site.conf"), "utf8")).toBe(NEW);
  });
});
