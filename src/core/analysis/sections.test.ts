import { describe, expect, it } from "vitest";
import { sectionShape } from "./sections.ts";

describe("sectionShape", () => {
  it("knows the virtual host, whatever the case", () => {
    expect(sectionShape("VirtualHost")).toEqual({ kind: "virtual-host" });
    expect(sectionShape("virtualhost")).toEqual({ kind: "virtual-host" });
  });

  it.each([
    ["Directory", "filesystem", false],
    ["DirectoryMatch", "filesystem", true],
    ["Location", "url", false],
    ["LocationMatch", "url", true],
    ["Files", "file-name", false],
    ["FilesMatch", "file-name", true],
    ["If", "expression", false],
    ["ElseIf", "expression", false],
    ["Else", "expression", false],
    ["Proxy", "proxy-url", false],
    ["ProxyMatch", "proxy-url", true],
  ] as const)("%s is directory-like", (name, target, regex) => {
    expect(sectionShape(name.toUpperCase())).toEqual({
      kind: "directory-like",
      which: name,
      target,
      regex,
    });
  });

  it.each([
    "IfModule",
    "IfDefine",
    "IfVersion",
    "IfFile",
    "IfDirective",
    "IfSection",
  ] as const)("%s is a conditional", (name) => {
    expect(sectionShape(name.toLowerCase())).toEqual({
      kind: "conditional",
      which: name,
    });
  });

  it("knows Limit and LimitExcept", () => {
    expect(sectionShape("Limit")).toEqual({ kind: "limit", except: false });
    expect(sectionShape("LimitExcept")).toEqual({
      kind: "limit",
      except: true,
    });
  });

  it.each([
    "RequireAll",
    "RequireAny",
    "RequireNone",
    "RequireNotAll",
  ] as const)("%s is a Require container", (name) => {
    expect(sectionShape(name)).toEqual({ kind: "require", which: name });
  });

  it("knows Macro, the provider aliases and the raw blocks", () => {
    expect(sectionShape("Macro")).toEqual({ kind: "macro" });
    expect(sectionShape("AuthnProviderAlias")).toEqual({
      kind: "provider-alias",
      which: "AuthnProviderAlias",
    });
    expect(sectionShape("AuthzProviderAlias")).toEqual({
      kind: "provider-alias",
      which: "AuthzProviderAlias",
    });
    expect(sectionShape("Perl")).toEqual({ kind: "raw" });
    expect(sectionShape("LuaHookFixups")).toEqual({ kind: "raw" });
  });

  it("is null for a name it has no handling for", () => {
    expect(sectionShape("MDomainSet")).toBeNull();
    expect(sectionShape("Nonsense")).toBeNull();
  });
});
