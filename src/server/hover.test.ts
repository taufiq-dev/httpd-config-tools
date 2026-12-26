import { describe, expect, it } from "vitest";
import type { LintOptions } from "../core/lint.ts";
import { hoverAt } from "./hover.ts";
import { analysisAt, textIn } from "./test-support.ts";

function hover(marked: string, options: LintOptions = {}) {
  const { analysis, point } = analysisAt(marked, options);
  const found = hoverAt(analysis, point);
  return (
    found && { markdown: found.markdown, on: textIn(analysis, found.range) }
  );
}

describe("hover on a name", () => {
  it("describes a directive from the catalog", () => {
    const found = hover("SSL@@Engine on\n");
    expect(found?.on).toBe("SSLEngine");
    expect(found?.markdown).toContain("**SSLEngine**");
    expect(found?.markdown).toContain("SSL Engine Operation Switch");
    expect(found?.markdown).toContain("- Syntax: `SSLEngine on|off`");
    expect(found?.markdown).toContain("- Default: `SSLEngine off`");
    expect(found?.markdown).toContain("- Context: server config, virtual host");
    expect(found?.markdown).toContain("- Module: mod_ssl (`ssl_module`)");
    expect(found?.markdown).toContain("- Status: Extension");
    expect(found?.markdown).toContain(
      "[Apache manual: SSLEngine](https://httpd.apache.org/docs/2.4/mod/mod_ssl.html#sslengine)",
    );
  });

  it("finds the name whatever its case", () => {
    expect(hover("@@listen 80\n")?.markdown).toContain("**Listen**");
    expect(hover("listen@@ 80\n")?.on).toBe("listen");
  });

  it("describes a section on its opening and on its closing tag", () => {
    const text = "<Virtual@@Host *:80>\n</VirtualHost>\n";
    expect(hover(text)?.markdown).toContain("**<VirtualHost>**");
    expect(hover(text)?.on).toBe("VirtualHost");
    const closing = hover("<VirtualHost *:80>\n</Virtual@@Host>\n");
    expect(closing?.markdown).toContain("**<VirtualHost>**");
    expect(closing?.on).toBe("VirtualHost");
  });

  it("tells a section from the directive of the same name", () => {
    const section = hover("<Limit@@ GET>\n</Limit>\n", {
      fileKind: "htaccess",
    });
    expect(section?.markdown).toContain("**<Limit>**");
    expect(section?.markdown).toContain("#limit)");
  });

  it("says when a name is deprecated", () => {
    expect(hover("Name@@VirtualHost *:80\n")?.markdown).toContain(
      "Deprecated:",
    );
  });

  it("says nothing on a name the catalog does not have", () => {
    expect(hover("NoSuch@@Directive on\n")).toBeNull();
  });

  it("says nothing on blank space, a comment or a plain argument", () => {
    expect(hover("Listen 80\n@@\n")).toBeNull();
    expect(hover("# Lis@@ten 80\n")).toBeNull();
    expect(hover("Listen 8@@0\n")).toBeNull();
    expect(hover("<VirtualHost *:80>\n<@@/VirtualHost>\n")).toBeNull();
  });
});

describe("hover on a ${NAME}", () => {
  it("gives the value and the line that sets it", () => {
    const found = hover("Define ROOT /srv/www\nDocumentRoot ${RO@@OT}/html\n");
    expect(found?.on).toBe("${ROOT}");
    expect(found?.markdown).toBe(
      "`${ROOT}` is `/srv/www` here, from the `Define` on line 1.",
    );
  });

  it("keeps the value in its code span, whatever backticks it has", () => {
    // Text that left the span would be read as a link or an image.
    const value = "a`` [a link](https://example.invalid/x) ``b";
    const found = hover(`Define X "${value}"\nServerName \${@@X}\n`);
    expect(found?.markdown).toBe(
      `\`\${X}\` is \`\`\` ${value} \`\`\` here, from the \`Define\` on line 1.`,
    );
  });

  it("keeps a name with backticks in its code span", () => {
    const name = "`` ![x](https://example.invalid/x) ``";
    expect(hover(`ServerName \${@@${name}}\n`)?.markdown).toContain(
      `\`\`\` \${${name}} \`\`\``,
    );
    expect(hover(`RewriteCond %{@@${name}} x\n`)?.markdown).toContain(
      `\`\`\` %{${name}} \`\`\``,
    );
  });

  it("says when no Define line gives it a value", () => {
    expect(hover("DocumentRoot ${NO@@PE}/html\n")?.markdown).toBe(
      "`${NOPE}` has no value here: no `Define` line above gives it one. The server then leaves the text as it is.",
    );
  });

  it("knows a name from the knownDefines setting", () => {
    expect(
      hover("DocumentRoot ${RO@@OT}\n", { knownDefines: ["ROOT"] })?.markdown,
    ).toContain("defined outside this file");
  });

  it("is unsure when the Define line may be skipped", () => {
    const found = hover(
      "<IfDefine STAGING>\n  Define ROOT /srv/www\n</IfDefine>\nDocumentRoot ${RO@@OT}\n",
    );
    expect(found?.markdown).toContain("not certain");
    expect(found?.markdown).toContain("line 2");
  });

  it("works on a line that a backslash continues", () => {
    const found = hover(
      "Define ROOT /srv/www\nCustomLog \\\n  ${RO@@OT}/access.log common\n",
    );
    expect(found?.on).toBe("${ROOT}");
    expect(found?.markdown).toContain("`/srv/www`");
  });
});

describe("hover in mod_rewrite lines", () => {
  it("explains a server variable", () => {
    const found = hover("RewriteCond %{REQUEST@@_URI} ^/a\n");
    expect(found?.on).toBe("%{REQUEST_URI}");
    expect(found?.markdown).toBe(
      "`%{REQUEST_URI}`: a server variable that mod_rewrite fills in for each request.",
    );
  });

  it("explains a prefix", () => {
    expect(hover("RewriteCond %{ENV:APP@@_ENV} =prod\n")?.markdown).toBe(
      "`%{ENV:APP_ENV}`: the request environment variable `APP_ENV`.",
    );
    expect(hover("RewriteRule ^ - [E=H:%{HTTP:Ho@@st}]\n")?.markdown).toBe(
      "`%{HTTP:Host}`: the request header `Host`.",
    );
  });

  it("warns about a name mod_rewrite does not know", () => {
    const found = hover("RewriteCond %{APP@@_ENV} =prod\n");
    expect(found?.markdown).toContain("mod_rewrite does not know this name");
    expect(found?.markdown).toContain("`%{ENV:APP_ENV}`");
  });

  it("leaves %{...} alone in other directives", () => {
    expect(hover('Header set X "%{REQUEST@@_URI}e"\n')).toBeNull();
  });
});

describe("hover on a module name", () => {
  it("describes the module after LoadModule", () => {
    const found = hover("LoadModule rewrite@@_module modules/mod_rewrite.so\n");
    expect(found?.on).toBe("rewrite_module");
    expect(found?.markdown).toContain("**mod_rewrite**");
    expect(found?.markdown).toContain(
      "- Name for LoadModule: `rewrite_module`",
    );
    expect(found?.markdown).toContain("- Source file: `mod_rewrite.c`");
    expect(found?.markdown).toContain("mod/mod_rewrite.html");
  });

  it("describes the module in <IfModule>, by either name and with a !", () => {
    expect(hover("<IfModule mod_ssl@@.c>\n</IfModule>\n")?.markdown).toContain(
      "**mod_ssl**",
    );
    expect(
      hover("<IfModule !ssl_mod@@ule>\n</IfModule>\n")?.markdown,
    ).toContain("**mod_ssl**");
  });

  it("says nothing on the file argument or an unknown module", () => {
    expect(
      hover("LoadModule rewrite_module modules/mod_re@@write.so\n"),
    ).toBeNull();
    expect(hover("LoadModule nosuch@@_module modules/x.so\n")).toBeNull();
  });
});
