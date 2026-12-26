import { describe, expect, it } from "vitest";
import { findConfigVariables, isStartupVariable } from "./defines.ts";
import { build, conf } from "./test-support.ts";

describe("findConfigVariables", () => {
  it("finds each reference with its place", () => {
    const text = "${ROOT}/logs/${NAME}.log";
    const found = findConfigVariables(text);
    expect(found.map((r) => r.name)).toEqual(["ROOT", "NAME"]);
    expect(text.slice(found[1]!.start, found[1]!.end)).toBe("${NAME}");
  });

  it("runs to the first closing brace: no nesting, no escape", () => {
    expect(findConfigVariables("${${A}}").map((r) => r.name)).toEqual(["${A"]);
    expect(findConfigVariables("\\${A}").map((r) => r.name)).toEqual(["A"]);
  });

  it("keeps an empty name and a name with spaces", () => {
    expect(findConfigVariables("${}").map((r) => r.name)).toEqual([""]);
    expect(findConfigVariables("${a b}").map((r) => r.name)).toEqual(["a b"]);
  });

  it("flags names with a colon, for which the server prints no warning", () => {
    const [mapped, plain] = findConfigVariables("${map:key} ${PLAIN}");
    expect(mapped?.hasColon).toBe(true);
    expect(plain?.hasColon).toBe(false);
  });

  it("finds nothing without a closing brace", () => {
    expect(findConfigVariables("${OPEN")).toEqual([]);
    expect(findConfigVariables("$NAME {x}")).toEqual([]);
  });
});

describe("isStartupVariable", () => {
  it("knows the usual start-up names and the APACHE_ prefix", () => {
    for (const name of [
      "PATH",
      "HOME",
      "LANG",
      "LC_ALL",
      "TZ",
      "USER",
      "HOSTNAME",
      "TMPDIR",
    ]) {
      expect(isStartupVariable(name)).toBe(true);
    }
    expect(isStartupVariable("APACHE_LOG_DIR")).toBe(true);
    expect(isStartupVariable("DEPLOY_ENV")).toBe(false);
    // The process environment has case.
    expect(isStartupVariable("path")).toBe(false);
  });
});

describe("Define lines", () => {
  it("gives a value only below the Define line", () => {
    const { model, d } = build(
      conf(
        "DocumentRoot ${ROOT}",
        "Define ROOT /srv/www",
        "ErrorLog ${ROOT}/error.log",
      ),
    );
    expect(model.defines.valueAt("ROOT", d("DocumentRoot")).state).toBe("no");
    expect(model.defines.valueAt("ROOT", d("ErrorLog"))).toMatchObject({
      state: "yes",
      value: "/srv/www",
    });
    expect(model.defines.valueAt("ROOT", d("ErrorLog")).line?.directive).toBe(
      d("Define"),
    );
  });

  it("looks ${...} values up without case", () => {
    const { model, d } = build(
      conf("Define Root /srv/www", "DocumentRoot ${ROOT}"),
    );
    expect(model.defines.valueAt("ROOT", d("DocumentRoot")).state).toBe("yes");
  });

  it("compares <IfDefine> names with case", () => {
    const { model, s } = build(
      conf(
        "Define Flag",
        "<IfDefine FLAG>",
        "</IfDefine>",
        "<IfDefine Flag>",
        "</IfDefine>",
      ),
    );
    expect(model.defines.isDefinedAt("FLAG", s("IfDefine", 0))).toBe("unknown");
    expect(model.defines.isDefinedAt("Flag", s("IfDefine", 1))).toBe("yes");
  });

  it("gives ${NAME} nothing for a Define without a value, but counts for <IfDefine>", () => {
    const { model, d } = build(conf("Define FLAG", "ServerAdmin ${FLAG}"));
    expect(model.defines.valueAt("FLAG", d("ServerAdmin")).state).toBe("no");
    expect(model.defines.isDefinedAt("FLAG", d("ServerAdmin"))).toBe("yes");
  });

  it("makes a Define inside a virtual host global from its line on", () => {
    const { model, d } = build(
      conf(
        "<VirtualHost *:80>",
        "  Define SITE a.example",
        "</VirtualHost>",
        "ServerName ${SITE}",
      ),
    );
    expect(model.defines.valueAt("SITE", d("ServerName"))).toMatchObject({
      state: "yes",
      value: "a.example",
    });
  });

  it("removes a name with UnDefine", () => {
    const { model, d } = build(
      conf("Define A 1", "UnDefine A", "ServerAdmin ${A}"),
    );
    expect(model.defines.valueAt("A", d("ServerAdmin")).state).toBe("no");
    expect(model.defines.isDefinedAt("A", d("ServerAdmin"))).toBe("no");
  });

  it("is unknown for a name no line defines: it may come from -D", () => {
    const { model, d } = build(conf("ServerAdmin x"));
    expect(model.defines.isDefinedAt("SSL", d("ServerAdmin"))).toBe("unknown");
    // ${SSL} with no Define and no usual start-up name is undefined.
    expect(model.defines.valueAt("SSL", d("ServerAdmin")).state).toBe("no");
  });

  it("is unknown for a start-up name", () => {
    const { model, d } = build(conf("ErrorLog ${APACHE_LOG_DIR}/error.log"));
    expect(model.defines.valueAt("APACHE_LOG_DIR", d("ErrorLog")).state).toBe(
      "unknown",
    );
  });

  it("takes names from the knownDefines option", () => {
    const { model, d } = build(conf("ServerAdmin ${SITE}"), {
      knownDefines: ["SITE"],
    });
    expect(model.defines.valueAt("SITE", d("ServerAdmin"))).toMatchObject({
      state: "yes",
      value: null,
    });
    expect(model.defines.isDefinedAt("SITE", d("ServerAdmin"))).toBe("yes");
  });

  it("is unknown for a Define inside a section that may be skipped", () => {
    const { model, d } = build(
      conf(
        "<IfDefine MAYBE>",
        "  Define ROOT /srv/www",
        "</IfDefine>",
        "DocumentRoot ${ROOT}",
      ),
    );
    expect(model.defines.lines[0]?.active).toBe("unknown");
    expect(model.defines.valueAt("ROOT", d("DocumentRoot")).state).toBe(
      "unknown",
    );
    expect(model.defines.isDefinedAt("ROOT", d("DocumentRoot"))).toBe(
      "unknown",
    );
  });

  it("ignores a Define inside a section that is known to be skipped", () => {
    const { model, d } = build(
      conf(
        "LoadModule headers_module modules/mod_headers.so",
        "<IfModule !mod_headers.c>",
        "  Define ROOT /srv/other",
        "</IfModule>",
        "DocumentRoot ${ROOT}",
      ),
    );
    expect(model.defines.lines[0]?.active).toBe("no");
    expect(model.defines.valueAt("ROOT", d("DocumentRoot")).state).toBe("no");
  });

  it("is unknown after a Define whose name is a template tag", () => {
    const { model, d } = build(
      conf("Define {{name}} x", "DocumentRoot ${ROOT}"),
    );
    expect(model.defines.lines[0]?.name).toBeNull();
    expect(model.defines.valueAt("ROOT", d("DocumentRoot")).state).toBe(
      "unknown",
    );
  });

  it("expands the value of a Define with the names above it", () => {
    const { model, d } = build(
      conf(
        "Define BASE /srv",
        "Define ROOT ${BASE}/www",
        "DocumentRoot ${ROOT}",
      ),
    );
    expect(model.defines.valueAt("ROOT", d("DocumentRoot")).value).toBe(
      "/srv/www",
    );
  });

  it("lists the references of a node with their state and place", () => {
    const text = conf(
      "Define ROOT /srv/www",
      'ErrorLog "${ROOT}/logs/${NAME}.log"',
    );
    const { model, d } = build(text);
    const refs = model.defines.referencesIn(d("ErrorLog"));
    expect(refs.map((r) => [r.name, r.state, r.value])).toEqual([
      ["ROOT", "yes", "/srv/www"],
      ["NAME", "no", null],
    ]);
    expect(
      text.slice(refs[1]!.range.start.offset, refs[1]!.range.end.offset),
    ).toBe("${NAME}");
  });

  it("expands a text and says what it could not replace", () => {
    const { model, d } = build(conf("Define ROOT /srv/www", "DocumentRoot /x"));
    expect(
      model.defines.expand("${ROOT}/a/${OTHER}", d("DocumentRoot")),
    ).toEqual({
      text: "/srv/www/a/${OTHER}",
      unresolved: ["OTHER"],
    });
  });
});
