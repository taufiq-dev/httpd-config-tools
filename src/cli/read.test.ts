import { chmodSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { decodeText, readTextFile, reasonOf } from "./read.ts";
import { removeWorkspaces, workspace } from "./test-support.ts";

afterAll(removeWorkspaces);

const bytes = (...values: number[]) => new Uint8Array(values);

describe("decodeText", () => {
  it("reads UTF-8", () => {
    expect(
      decodeText(new TextEncoder().encode("Listen 80\n# caf\u00E9\n")),
    ).toEqual({ ok: true, text: "Listen 80\n# caf\u00E9\n" });
  });

  it("keeps a byte-order mark as the first character", () => {
    expect(decodeText(bytes(0xef, 0xbb, 0xbf, 0x41))).toEqual({
      ok: true,
      text: "\uFEFFA",
    });
  });

  it("reads an empty file", () => {
    expect(decodeText(bytes())).toEqual({ ok: true, text: "" });
  });

  it("refuses bytes that are not UTF-8 and names the first such line", () => {
    // "# caf" + a Latin-1 e-acute on line 3.
    const latin1 = bytes(0x41, 0x0a, 0x42, 0x0a, 0x23, 0x20, 0xe9, 0x0a, 0x43);
    expect(decodeText(latin1)).toEqual({
      ok: false,
      message:
        "Line 3 is not valid UTF-8 text. Save the file as UTF-8 and run again.",
    });
  });

  it("names line 1 for UTF-16 text", () => {
    expect(decodeText(bytes(0xff, 0xfe, 0x41, 0x00, 0x0a, 0x00))).toEqual({
      ok: false,
      message:
        "Line 1 is not valid UTF-8 text. Save the file as UTF-8 and run again.",
    });
  });

  it("names the last line when the text ends in half a character", () => {
    expect(decodeText(bytes(0x41, 0x0a, 0xc3))).toEqual({
      ok: false,
      message:
        "Line 2 is not valid UTF-8 text. Save the file as UTF-8 and run again.",
    });
  });
});

describe("readTextFile", () => {
  const root = workspace({ "ok.conf": "Listen 80\n", "locked.conf": "x\n" });

  it("reads a file", () => {
    expect(readTextFile(join(root, "ok.conf"))).toEqual({
      ok: true,
      text: "Listen 80\n",
    });
  });

  it("says in plain words that a file is missing", () => {
    expect(readTextFile(join(root, "missing.conf"))).toEqual({
      ok: false,
      message: "No such file or folder.",
    });
  });

  it("says that a folder is not a file", () => {
    expect(readTextFile(root)).toEqual({
      ok: false,
      message: "This is a folder, not a file.",
    });
  });

  // The administrator may read every file, so the check proves nothing there.
  it.skipIf(process.getuid?.() === 0)(
    "says that a file may not be read",
    () => {
      chmodSync(join(root, "locked.conf"), 0o000);
      expect(readTextFile(join(root, "locked.conf"))).toEqual({
        ok: false,
        message: "Permission denied.",
      });
    },
  );
});

describe("reasonOf", () => {
  it.each([
    ["ENOSPC", "The disk is full."],
    ["EROFS", "The disk is read-only."],
    ["EBUSY", "The file is in use by another program."],
  ])("says in plain words what %s means", (code, words) => {
    const error = Object.assign(new Error(`${code}: write`), { code });
    expect(reasonOf(error)).toBe(words);
  });

  it("falls back to the text of the error", () => {
    expect(reasonOf(new Error("disk on fire"))).toBe("disk on fire");
    expect(reasonOf("odd")).toBe("odd");
  });
});
