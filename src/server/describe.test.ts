import { describe, expect, it } from "vitest";
import { defaultCatalog } from "../core/catalog-data.ts";
import {
  code,
  describeDirective,
  describeModule,
  displayName,
} from "./describe.ts";

const catalog = defaultCatalog();

describe("code", () => {
  it("wraps text in backticks", () => {
    expect(code("Listen 80")).toBe("`Listen 80`");
  });

  it("uses a longer fence for text that has a backtick", () => {
    expect(code("a`b")).toBe("`` a`b ``");
    expect(code("a``b`c")).toBe("``` a``b`c ```");
    expect(code("`")).toBe("`` ` ``");
  });

  it("keeps the text on one line, and says something for an empty text", () => {
    expect(code("a\n\n b")).toBe("`a b`");
    expect(code("")).toBe('`""`');
    expect(code(" a ")).toBe("`  a  `");
  });
});

describe("displayName", () => {
  it("puts a section in angle brackets", () => {
    expect(displayName(catalog.directive("Directory", true)!)).toBe(
      "<Directory>",
    );
    expect(displayName(catalog.directive("Listen", false)!)).toBe("Listen");
  });
});

describe("describeDirective", () => {
  it("starts with the name and ends with the link to the manual", () => {
    const entry = catalog.directive("DocumentRoot", false)!;
    const text = describeDirective(entry, catalog);
    expect(text.startsWith("**DocumentRoot**\n\n")).toBe(true);
    expect(
      text.endsWith(`[Apache manual: DocumentRoot](${entry.docUrl})`),
    ).toBe(true);
    expect(text).toContain(`- Syntax: \`${entry.syntax}\``);
    expect(text).toContain("- Context: server config, virtual host");
    expect(text).toContain("- Module: core (`core_module`)");
    expect(text).toContain(entry.summary);
  });

  it("says where .htaccess may use it", () => {
    const text = describeDirective(
      catalog.directive("Options", false)!,
      catalog,
    );
    expect(text).toContain("- Override: Options");
  });

  it("says that the server refuses a removed name, and why", () => {
    const entry = catalog.directive("Port", false)!;
    expect(entry.removed).toBeTruthy();
    expect(describeDirective(entry, catalog)).toContain(
      `The server refuses this name: ${entry.removed}`,
    );
  });

  it("says the reason once when the description of a removed name is the reason", () => {
    const entry = catalog.directive("Port", false)!;
    expect(entry.description).toBe(entry.removed);
    const text = describeDirective(entry, catalog);
    expect(text.split(entry.removed!)).toHaveLength(2);
    // A description that says something else is kept.
    const other = describeDirective(
      { ...entry, description: "Sets the port." },
      catalog,
    );
    expect(other).toContain("Sets the port.");
    expect(other).toContain(`The server refuses this name: ${entry.removed}`);
  });

  it("says of a name of an earlier release when it went, and what to use now", () => {
    const entry = catalog.directive("AcceptMutex", false)!;
    expect(entry.removedIn).toBe("2.4");
    const text = describeDirective(entry, catalog);
    expect(text).toBe(
      `**AcceptMutex** was removed in httpd 2.4. ${entry.advice}\n\n${entry.removed}\n\n[Apache manual](${entry.docUrl})`,
    );
    expect(entry.advice).toContain("Mutex");
  });

  it("shows no module, syntax or context for a name the catalog only keeps to explain", () => {
    // Such an entry has a stand-in for a module, so nothing of it is a fact.
    const gone = catalog.directives.filter(
      (entry) => entry.removedIn !== undefined,
    );
    expect(gone.length).toBeGreaterThan(10);
    for (const entry of gone) {
      const text = describeDirective(entry, catalog);
      expect(text).toContain(`was removed in httpd ${entry.removedIn}.`);
      expect(text).not.toMatch(/- (?:Module|Syntax|Context|Override|Status):/);
      expect(text).not.toContain("undefined");
      expect(text).not.toContain("null");
    }
  });

  it("says that a name is deprecated, and what to use", () => {
    const entry = catalog.directive("NameVirtualHost", false)!;
    expect(describeDirective(entry, catalog)).toContain(
      `Deprecated: ${entry.deprecated}`,
    );
  });

  it("names every module that defines the directive", () => {
    const entry = catalog.directive("HeartbeatStorage", false)!;
    const others = catalog
      .definitions("HeartbeatStorage")
      .map((other) => other.module)
      .filter((module) => module !== entry.module);
    expect(others).toHaveLength(1);
    expect(describeDirective(entry, catalog)).toContain(`, also ${others[0]}`);
  });

  it("leaves out the facts the catalog does not have", () => {
    const entry = catalog.directive("VirtualHost", true)!;
    expect(entry.default).toBeFalsy();
    expect(describeDirective(entry, catalog)).not.toContain("- Default:");
  });
});

describe("describeModule", () => {
  it("gives both names <IfModule> accepts", () => {
    const text = describeModule(catalog.module("rewrite_module")!);
    expect(text).toContain("**mod_rewrite**");
    expect(text).toContain("- Name for LoadModule: `rewrite_module`");
    expect(text).toContain("- Source file: `mod_rewrite.c`");
    expect(text).not.toContain("needs no LoadModule line");
  });

  it("says that a built-in module needs no LoadModule line", () => {
    expect(describeModule(catalog.module("core_module")!)).toContain(
      "It needs no LoadModule line.",
    );
  });
});
