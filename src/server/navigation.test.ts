import { describe, expect, it } from "vitest";
import { definitionAt, referencesAt } from "./navigation.ts";
import { analysisAt, textIn } from "./test-support.ts";

/** Each place as "line: text". */
function definitions(marked: string): string[] {
  const { analysis, point } = analysisAt(marked);
  return definitionAt(analysis, point).map(
    (range) => `${range.start.line}: ${textIn(analysis, range)}`,
  );
}

function references(marked: string, includeDeclaration = true): string[] {
  const { analysis, point } = analysisAt(marked);
  return referencesAt(analysis, point, includeDeclaration).map(
    (range) => `${range.start.line}: ${textIn(analysis, range)}`,
  );
}

const DEFINES = [
  "Define ROOT /srv/www", // 0
  'DocumentRoot "${ROOT}/html"', // 1
  "<IfDefine !ROOT>", // 2
  "  Define ROOT /var/www", // 3
  "</IfDefine>", // 4
  "<Directory ${ROOT}>", // 5
  "  ErrorLog ${LOGS}/error.log", // 6
  "</Directory>", // 7
  "UnDefine ROOT", // 8
  "",
].join("\n");

const at = (text: string, find: string, offset: number): string => {
  const index = text.indexOf(find);
  if (index === -1) throw new Error(`"${find}" is not in the text.`);
  return text.slice(0, index + offset) + "@@" + text.slice(index + offset);
};

describe("definition of a ${NAME}", () => {
  it("goes from a use to every Define line of the name", () => {
    expect(definitions(at(DEFINES, "${ROOT}/html", 4))).toEqual([
      "0: ROOT",
      "3: ROOT",
    ]);
  });

  it("works from a use inside the opening tag of a section", () => {
    expect(definitions(at(DEFINES, "<Directory ${ROOT}", 14))).toEqual([
      "0: ROOT",
      "3: ROOT",
    ]);
  });

  it("works from <IfDefine> and from UnDefine, with a ! in front", () => {
    expect(definitions(at(DEFINES, "!ROOT>", 2))).toEqual([
      "0: ROOT",
      "3: ROOT",
    ]);
    expect(definitions(at(DEFINES, "UnDefine ROOT", 10))).toEqual([
      "0: ROOT",
      "3: ROOT",
    ]);
  });

  it("finds nothing for a name no line defines", () => {
    expect(definitions(at(DEFINES, "${LOGS}", 3))).toEqual([]);
  });

  it("compares the names without case, as the server does", () => {
    expect(
      definitions("Define Root /srv/www\nDocumentRoot ${RO@@OT}\n"),
    ).toEqual(["0: Root"]);
  });

  it("finds nothing on a directive name or a plain argument", () => {
    expect(definitions(at(DEFINES, "DocumentRoot", 3))).toEqual([]);
    expect(definitions(at(DEFINES, "/srv/www", 2))).toEqual([]);
    expect(definitions("# ${RO@@OT}\nDefine ROOT /srv/www\n")).toEqual([]);
  });
});

describe("references of a Define name", () => {
  const all = [
    "0: ROOT",
    "1: ${ROOT}",
    "2: ROOT",
    "3: ROOT",
    "5: ${ROOT}",
    "8: ROOT",
  ];

  it("lists every use and every Define line, in the order of the file", () => {
    expect(references(at(DEFINES, "Define ROOT", 8))).toEqual(all);
    expect(references(at(DEFINES, "${ROOT}/html", 3))).toEqual(all);
  });

  it("leaves the Define lines out when asked to", () => {
    expect(references(at(DEFINES, "Define ROOT", 8), false)).toEqual([
      "1: ${ROOT}",
      "2: ROOT",
      "5: ${ROOT}",
      "8: ROOT",
    ]);
  });

  it("finds a use on a line that a backslash continues", () => {
    const text =
      "Define LOGS /var/log\nCustomLog \\\n  ${LOGS}/access.log \\\n  common\n";
    expect(references(at(text, "Define LOGS", 8))).toEqual([
      "0: LOGS",
      "2: ${LOGS}",
    ]);
  });

  it("does not count a use in a comment", () => {
    expect(references("Define RO@@OT /srv/www\n# ${ROOT}\n")).toEqual([
      "0: ROOT",
    ]);
  });
});

const LOGS = [
  'LogFormat "%h %l %u %t" common', // 0
  'LogFormat "%h" tiny', // 1
  "CustomLog logs/access.log common", // 2
  "<VirtualHost *:80>", // 3
  "  CustomLog logs/host.log COMMON env=!dontlog", // 4
  '  CustomLog logs/raw.log "%h %r"', // 5
  "</VirtualHost>", // 6
  "",
].join("\n");

describe("LogFormat nicknames", () => {
  it("goes from the nickname in CustomLog to its LogFormat line", () => {
    expect(definitions(at(LOGS, "access.log common", 13))).toEqual([
      "0: common",
    ]);
    expect(definitions(at(LOGS, "COMMON env", 2))).toEqual(["0: common"]);
  });

  it("lists every CustomLog that uses a nickname", () => {
    expect(references(at(LOGS, '%t" common', 6))).toEqual([
      "0: common",
      "2: common",
      "4: COMMON",
    ]);
    expect(references(at(LOGS, '%t" common', 6), false)).toEqual([
      "2: common",
      "4: COMMON",
    ]);
    expect(references(at(LOGS, "tiny", 2))).toEqual(["1: tiny"]);
  });

  it("does not take a format string for a nickname", () => {
    expect(definitions(at(LOGS, '"%h %r"', 3))).toEqual([]);
    expect(references(at(LOGS, '"%h %r"', 3))).toEqual([]);
  });

  it("finds nothing on the file argument", () => {
    expect(definitions(at(LOGS, "logs/access.log", 4))).toEqual([]);
  });
});
