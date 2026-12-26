import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiagnosticSeverity } from "vscode-languageserver";
import { afterAll, describe, expect, it } from "vitest";
import { lint } from "../core/lint.ts";
import {
  BOM_RULE,
  bomDiagnostic,
  fileStartsWithBom,
  startsWithBom,
  textHasBom,
} from "./bom.ts";
import { SOURCE } from "./diagnostics.ts";

describe("startsWithBom", () => {
  it("knows the three bytes of the mark", () => {
    expect(startsWithBom(Uint8Array.of(0xef, 0xbb, 0xbf, 0x4c))).toBe(true);
    expect(startsWithBom(Uint8Array.of(0xef, 0xbb))).toBe(false);
    expect(startsWithBom(Uint8Array.of(0x4c, 0xef, 0xbb, 0xbf))).toBe(false);
    expect(startsWithBom(new Uint8Array())).toBe(false);
  });
});

describe("fileStartsWithBom", () => {
  const folder = mkdtempSync(join(tmpdir(), "bom-test-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const write = (name: string, bytes: number[]): string => {
    const path = join(folder, name);
    writeFileSync(path, Uint8Array.from(bytes));
    return path;
  };

  it("finds the mark at the start of a file", () => {
    expect(
      fileStartsWithBom(write("with.conf", [0xef, 0xbb, 0xbf, 0x4c, 0x0a])),
    ).toBe(true);
  });

  it("finds none in a plain file, a short file or an empty one", () => {
    expect(
      fileStartsWithBom(write("plain.conf", [0x4c, 0x69, 0x73, 0x0a])),
    ).toBe(false);
    expect(fileStartsWithBom(write("short.conf", [0xef, 0xbb]))).toBe(false);
    expect(fileStartsWithBom(write("empty.conf", []))).toBe(false);
  });

  it("gives false for a file that cannot be read, and for a folder", () => {
    expect(fileStartsWithBom(join(folder, "missing.conf"))).toBe(false);
    expect(fileStartsWithBom(folder)).toBe(false);
  });
});

describe("bomDiagnostic", () => {
  it("is the checker's own finding, at the start of the file", () => {
    const diagnostic = bomDiagnostic();
    const own = lint("\uFEFFListen 80\n").diagnostics.find(
      (found) => found.rule === BOM_RULE,
    )!;
    expect(diagnostic).toMatchObject({
      code: BOM_RULE,
      source: SOURCE,
      severity: DiagnosticSeverity.Error,
      message: own.message,
      codeDescription: { href: own.url },
      range: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: 0 },
      },
    });
    expect(diagnostic!.message).toContain("Save the file as UTF-8 without");
  });

  it("carries no fix: the editor's text does not have the character to remove", () => {
    expect(bomDiagnostic()).not.toHaveProperty("data");
  });

  it("follows the rules setting", () => {
    expect(bomDiagnostic({ rules: { [BOM_RULE]: "hint" } })?.severity).toBe(
      DiagnosticSeverity.Hint,
    );
    expect(bomDiagnostic({ rules: { [BOM_RULE]: "off" } })).toBeNull();
  });
});

describe("textHasBom", () => {
  it("is true only for a text that starts with the mark", () => {
    expect(textHasBom("\uFEFFListen 80\n")).toBe(true);
    expect(textHasBom("Listen 80\n\uFEFF")).toBe(false);
    expect(textHasBom("")).toBe(false);
  });
});
