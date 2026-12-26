import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiagnosticSeverity } from "vscode-languageserver";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_FILE_NAME } from "../core/config.ts";
import {
  configProblemDiagnostics,
  createConfigFileStore,
  folderOf,
  readTextOrEmpty,
} from "./config-files.ts";
import { SOURCE } from "./diagnostics.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "config-files-test-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let folder = "";
let count = 0;
beforeEach(() => {
  folder = join(root, `case-${count++}`);
  mkdirSync(join(folder, "project", "conf", "extra"), { recursive: true });
});

const project = (...parts: string[]): string =>
  join(folder, "project", ...parts);

/** Writes a settings file and gives it a time stamp of its own, so a change is seen whatever the clock does. */
function writeSettings(path: string, content: unknown, second = count++): void {
  writeFileSync(
    path,
    typeof content === "string" ? content : JSON.stringify(content),
  );
  utimesSync(path, 1_000_000 + second, 1_000_000 + second);
}

describe("folderOf", () => {
  it("gives the workspace folder that holds a path", () => {
    expect(folderOf(["/srv/a", "/srv/b"], "/srv/b/conf/httpd.conf")).toBe(
      "/srv/b",
    );
    expect(folderOf(["/srv/a"], "/srv/a")).toBe("/srv/a");
  });

  it("gives the deepest one when folders are nested", () => {
    expect(folderOf(["/srv", "/srv/a/site"], "/srv/a/site/httpd.conf")).toBe(
      "/srv/a/site",
    );
  });

  it("is not fooled by a folder whose name only starts the same", () => {
    expect(folderOf(["/srv/a"], "/srv/ab/httpd.conf")).toBeUndefined();
    expect(folderOf([], "/srv/a/httpd.conf")).toBeUndefined();
  });
});

describe("the settings file store", () => {
  it("finds the file in the folder of the checked file or above it", () => {
    const store = createConfigFileStore(() => [project()]);
    writeSettings(project(CONFIG_FILE_NAME), { templates: true });
    const found = store.lookup(project("conf", "extra", "httpd-ssl.conf"));
    expect(found?.path).toBe(project(CONFIG_FILE_NAME));
    expect(found?.config).toEqual({ templates: true });
    expect(found?.problems).toEqual([]);
  });

  it("takes the nearest file", () => {
    const store = createConfigFileStore(() => [project()]);
    writeSettings(project(CONFIG_FILE_NAME), { templates: true });
    writeSettings(project("conf", CONFIG_FILE_NAME), { templates: false });
    expect(store.lookup(project("conf", "extra", "a.conf"))?.config).toEqual({
      templates: false,
    });
    expect(store.lookup(project("httpd.conf"))?.config).toEqual({
      templates: true,
    });
  });

  it("does not look above the workspace folder", () => {
    writeSettings(join(folder, CONFIG_FILE_NAME), { templates: true });
    const inside = createConfigFileStore(() => [project()]);
    expect(inside.lookup(project("conf", "httpd.conf"))).toBeUndefined();
    // A file outside every workspace folder is searched to the top.
    const outside = createConfigFileStore(() => []);
    expect(outside.lookup(project("conf", "httpd.conf"))?.path).toBe(
      join(folder, CONFIG_FILE_NAME),
    );
  });

  it("follows the workspace folders as they are at each lookup", () => {
    writeSettings(join(folder, CONFIG_FILE_NAME), { templates: true });
    let folders = [project()];
    const store = createConfigFileStore(() => folders);
    expect(store.lookup(project("httpd.conf"))).toBeUndefined();
    folders = [folder];
    expect(store.lookup(project("httpd.conf"))?.config).toEqual({
      templates: true,
    });
  });

  it("reads the file once while it does not change", () => {
    const store = createConfigFileStore(() => [project()]);
    writeSettings(project(CONFIG_FILE_NAME), { templates: true });
    const first = store.lookup(project("httpd.conf"));
    expect(store.lookup(project("conf", "a.conf"))).toBe(first);
  });

  it("reads the file again after it changed", () => {
    const store = createConfigFileStore(() => [project()]);
    writeSettings(project(CONFIG_FILE_NAME), { knownDefines: ["A"] });
    expect(store.lookup(project("httpd.conf"))?.config).toEqual({
      knownDefines: ["A"],
    });
    writeSettings(project(CONFIG_FILE_NAME), { knownDefines: ["B"] });
    expect(store.lookup(project("httpd.conf"))?.config).toEqual({
      knownDefines: ["B"],
    });
  });

  it("reads again after clear(), also when the file looks the same", () => {
    const store = createConfigFileStore(() => [project()]);
    writeSettings(project(CONFIG_FILE_NAME), { knownDefines: ["A"] }, 5);
    const first = store.lookup(project("httpd.conf"));
    writeSettings(project(CONFIG_FILE_NAME), { knownDefines: ["B"] }, 5);
    expect(store.lookup(project("httpd.conf"))).toBe(first);
    store.clear();
    expect(store.lookup(project("httpd.conf"))?.config).toEqual({
      knownDefines: ["B"],
    });
  });

  it("notices a file that is deleted or added", () => {
    const store = createConfigFileStore(() => [project()]);
    expect(store.lookup(project("httpd.conf"))).toBeUndefined();
    writeSettings(project(CONFIG_FILE_NAME), { templates: true });
    expect(store.lookup(project("httpd.conf"))?.config).toEqual({
      templates: true,
    });
    rmSync(project(CONFIG_FILE_NAME));
    expect(store.lookup(project("httpd.conf"))).toBeUndefined();
  });

  it("reports a broken file as problems and never throws", () => {
    const store = createConfigFileStore(() => [project()]);
    writeSettings(project(CONFIG_FILE_NAME), "{ not json");
    const broken = store.lookup(project("httpd.conf"));
    expect(broken?.config).toEqual({});
    expect(broken?.problems[0]?.message).toContain("Not valid JSON");

    writeSettings(project(CONFIG_FILE_NAME), { templates: "maybe", colour: 1 });
    expect(
      store
        .lookup(project("httpd.conf"))
        ?.problems.map((problem) => problem.key),
    ).toEqual(["templates", "colour"]);
  });
});

describe("configProblemDiagnostics", () => {
  const text =
    '{\n  "templates": "maybe",\n  "rules": { "listen-overlap": "loud" }\n}\n';

  it("points at the key that is wrong", () => {
    const [first, second] = configProblemDiagnostics(
      [
        {
          key: "templates",
          message: '"templates" must be true, false or "auto".',
        },
        { key: "rules.listen-overlap", message: "Wrong." },
      ],
      text,
    );
    expect(first).toEqual({
      range: {
        start: { line: 1, character: 2 },
        end: { line: 1, character: 13 },
      },
      severity: DiagnosticSeverity.Warning,
      source: SOURCE,
      message: '"templates" must be true, false or "auto".',
    });
    expect(second!.range).toEqual({
      start: { line: 2, character: 13 },
      end: { line: 2, character: 29 },
    });
  });

  it("points at the start of the file for a problem of the whole file", () => {
    const [problem] = configProblemDiagnostics(
      [{ key: "", message: "Not valid JSON." }],
      "{ not json",
    );
    expect(problem!.range.start).toEqual({ line: 0, character: 0 });
    expect(problem!.range.end).toEqual({ line: 0, character: 0 });
  });

  it("gives nothing for a file without problems", () => {
    expect(configProblemDiagnostics([], text)).toEqual([]);
  });
});

describe("readTextOrEmpty", () => {
  it("reads a file, and gives an empty text for one that is not there", () => {
    writeSettings(project(CONFIG_FILE_NAME), "{}");
    expect(readTextOrEmpty(project(CONFIG_FILE_NAME))).toBe("{}");
    expect(readTextOrEmpty(project("missing.json"))).toBe("");
  });

  it("leaves a byte-order mark out, as an editor does", () => {
    writeSettings(project(CONFIG_FILE_NAME), '\uFEFF{"templates": true}');
    expect(readTextOrEmpty(project(CONFIG_FILE_NAME))).toBe(
      '{"templates": true}',
    );
    // Only the one at the start is a mark.
    writeSettings(project(CONFIG_FILE_NAME), '{"a": "\uFEFF"}');
    expect(readTextOrEmpty(project(CONFIG_FILE_NAME))).toBe('{"a": "\uFEFF"}');
  });
});
