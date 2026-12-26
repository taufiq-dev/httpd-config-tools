import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { format, type FormatEdit, type FormatOptions } from "./format.ts";
import { isCodeSection } from "./format/frozen.ts";
import { joinLines, splitLines, trimSpace } from "./format/lines.ts";
import { firstJoinDisagreement, readText } from "./format/reading.ts";
import { meaningDifference } from "./format/safety.ts";
import { resolveTemplates } from "./lint.ts";
import { cpuMs } from "./testing/cpu-time.ts";

/** Set by one test to make the formatter forget its frozen lines once, as a bug would. */
const sabotage = vi.hoisted(() => ({ forgetFrozenLines: false }));

vi.mock("./format/frozen.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./format/frozen.ts")>();
  return {
    ...real,
    findFrozenLines: (
      ...args: Parameters<typeof real.findFrozenLines>
    ): ReturnType<typeof real.findFrozenLines> => {
      const result = real.findFrozenLines(...args);
      if (!sabotage.forgetFrozenLines) return result;
      sabotage.forgetFrozenLines = false;
      return { frozen: result.frozen.map(() => false) };
    },
  };
});

const lines = (...parts: string[]): string => `${parts.join("\n")}\n`;

function applyEdits(text: string, edits: readonly FormatEdit[]): string {
  let result = text;
  for (const edit of edits.toReversed()) {
    result =
      result.slice(0, edit.range.start.offset) +
      edit.newText +
      result.slice(edit.range.end.offset);
  }
  return result;
}

const withoutWhitespace = (text: string): string =>
  text.replaceAll(/[ \t\r\n]/g, "");

/**
 * The lines of a text that are not blank, each without the spaces and tabs
 * at its two ends. The formatter may change nothing else: it never joins or
 * splits a line, never moves one, and never touches what stands between the
 * first and the last character of a line.
 */
const inkOfLines = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.replace(/^[ \t]+/, "").replace(/[ \t\r]+$/, ""))
    .filter((line) => line !== "");

/**
 * What must hold for every input, refused or not. Returns the result so a
 * test can go on to look at the text.
 */
function checked(text: string, options: FormatOptions = {}) {
  const result = format(text, options);
  expect(applyEdits(text, result.edits ?? [])).toBe(result.text);
  expect(result.changed).toBe(result.text !== text);
  const refused = result.refused !== undefined;
  // A refusal gives the input back.
  expect(refused && result.text !== text).toBe(false);
  if (refused) return result;
  const templates = resolveTemplates(text, options.templates);
  expect(meaningDifference(text, result.text, templates)).toBeNull();
  expect(withoutWhitespace(result.text)).toBe(withoutWhitespace(text));
  expect(inkOfLines(result.text)).toEqual(inkOfLines(text));
  const again = format(result.text, options);
  expect(again.refused).toBeUndefined();
  expect(again.text).toBe(result.text);
  expect(again.changed).toBe(false);
  expect(again.edits).toEqual([]);
  return result;
}

/** The formatted text of an input that must not be refused. */
function formatted(text: string, options: FormatOptions = {}): string {
  const result = checked(text, options);
  expect(result.refused).toBeUndefined();
  return result.text;
}

/** The same for a text that is read as a template, whatever it looks like. */
const inTemplate = (text: string): string =>
  formatted(text, { templates: true });

/** Every line of a text without the whitespace at its two ends, blank lines too. */
const trimmed = (text: string): string[] =>
  text.split("\n").map((line) => line.trim());

/** What formatting turned the text into, or null when it left the text as it is. */
function change(text: string, options: FormatOptions = {}): string | null {
  const result = formatted(text, options);
  return result === text ? null : result;
}

/** The statements httpd reads from a text, by the formatter's own line rules. */
const statements = (text: string): string[] =>
  joinLines(splitLines(text))
    .map((line) => line.text)
    .filter((line) => line !== "");

const wouldChangeMeaning = (before: string, after: string) =>
  meaningDifference(before, after, false);

describe("indentation", () => {
  it("indents by nesting depth, four spaces by default", () => {
    expect(
      formatted(
        lines(
          "<VirtualHost *:80>",
          "ServerName www.example.com",
          "<Directory /srv/www>",
          "Options None",
          "</Directory>",
          "</VirtualHost>",
        ),
      ),
    ).toBe(
      lines(
        "<VirtualHost *:80>",
        "    ServerName www.example.com",
        "    <Directory /srv/www>",
        "        Options None",
        "    </Directory>",
        "</VirtualHost>",
      ),
    );
  });

  it("replaces the indentation that is there, tabs or spaces", () => {
    expect(
      formatted("\t<IfModule a>\n \t  Listen 80\n\t\t\t</IfModule>\n"),
    ).toBe("<IfModule a>\n    Listen 80\n</IfModule>\n");
  });

  it("uses the indent option", () => {
    const text = "<A>\n<B>\nx 1\n</B>\n</A>\n";
    expect(formatted(text, { indent: "\t" })).toBe(
      "<A>\n\t<B>\n\t\tx 1\n\t</B>\n</A>\n",
    );
    expect(formatted(text, { indent: "  " })).toBe(
      "<A>\n  <B>\n    x 1\n  </B>\n</A>\n",
    );
    expect(formatted(text, { indent: "" })).toBe(text);
  });

  it("indents comments to the depth around them", () => {
    expect(
      formatted("# top\n<A>\n# inside\n      # too far\nx 1\n</A>\n# end\n"),
    ).toBe("# top\n<A>\n    # inside\n    # too far\n    x 1\n</A>\n# end\n");
  });

  it("leaves the text of a line alone, spaces between arguments too", () => {
    expect(formatted('<A>\n  Header   set  X   "a   b"\n</A>\n')).toBe(
      '<A>\n    Header   set  X   "a   b"\n</A>\n',
    );
  });

  it("refuses an indent that is not spaces or tabs", () => {
    const result = checked("<A>\nx 1\n</A>\n", { indent: "--" });
    expect(result.refused).toMatch(/indent option/);
  });
});

describe("lines that continue a statement", () => {
  it("leaves them exactly as they are", () => {
    expect(
      formatted(
        "<IfModule a>\nHeader set X \\\n\t  one \\\n  two   \nListen 80\n</IfModule>\n",
      ),
    ).toBe(
      "<IfModule a>\n    Header set X \\\n\t  one \\\n  two   \n    Listen 80\n</IfModule>\n",
    );
  });

  it("keeps the spaces inside a quoted string that spans lines", () => {
    expect(change('Define X "a\\\n      b"\n')).toBeNull();
    expect(formatted('<A>\nDefine X "a\\\n      b"\n</A>\n')).toBe(
      '<A>\n    Define X "a\\\n      b"\n</A>\n',
    );
  });

  it("does not read a # line after a backslash as a comment", () => {
    expect(formatted("<A>\nSetEnv V \\\n# b\n</A>\n")).toBe(
      "<A>\n    SetEnv V \\\n# b\n</A>\n",
    );
  });

  it("lets a comment that ends in a backslash take the next line with it", () => {
    expect(
      change("# note \\\n<VirtualHost *:80>\nServerName www.example.com\n"),
    ).toBeNull();
    expect(
      formatted("<A>\n# note \\\n  <Directory /srv/www>\nx 1\n</A>\n"),
    ).toBe("<A>\n    # note \\\n  <Directory /srv/www>\n    x 1\n</A>\n");
  });

  it("indents only the first line of a section tag that continues", () => {
    expect(
      formatted(
        "<A>\n<Directory \\\n  /srv/www>\nOptions None\n</Directory>\n</A>\n",
      ),
    ).toBe(
      "<A>\n    <Directory \\\n  /srv/www>\n        Options None\n    </Directory>\n</A>\n",
    );
  });

  it("joins an empty line and the line after it to two backslashes", () => {
    expect(formatted("<A>\nDefine V a\\\\\n\n  b\nx 1\n</A>\n")).toBe(
      "<A>\n    Define V a\\\\\n\n  b\n    x 1\n</A>\n",
    );
  });

  it("does not join at a backslash before two carriage returns", () => {
    expect(formatted("<A>\nDefine V a\\\r\r\nDefine W b\n</A>\n")).toBe(
      "<A>\n    Define V a\\\r\r\n    Define W b\n</A>\n",
    );
  });

  it("continues after two backslashes when the next line has text", () => {
    expect(formatted("<A>\nDefine V a\\\\\n  b\nx 1\n</A>\n")).toBe(
      "<A>\n    Define V a\\\\\n  b\n    x 1\n</A>\n",
    );
  });

  it("handles a backslash before a CRLF line ending", () => {
    expect(formatted("<A>\r\nx \\\r\n   y  \r\nz 1\r\n</A>\r\n")).toBe(
      "<A>\r\n    x \\\r\n   y  \r\n    z 1\r\n</A>\r\n",
    );
  });
});

describe("whitespace at the end of a line", () => {
  it("removes spaces and tabs", () => {
    expect(formatted("Listen 80 \t \n# note  \n<A> \n</A>\t\n")).toBe(
      "Listen 80\n# note\n<A>\n</A>\n",
    );
  });

  it("keeps them after a backslash, where removing them would join the next line", () => {
    expect(change("Foo x \\ \nBar 1\n")).toBeNull();
    expect(change("Foo x \\\t\nBar 1\n")).toBeNull();
    expect(change("Foo x \\\\  \nBar 1\n")).toBeNull();
    expect(change("<A>\n    Foo x \\ \n    Bar 1\n</A>\n")).toBeNull();
  });

  it("keeps them after a backslash and a lone carriage return", () => {
    expect(change("Foo x \\\r \nBar 1\n")).toBeNull();
  });

  it("empties a line of only spaces and tabs", () => {
    expect(formatted("x 1\n \t \ny 2\n")).toBe("x 1\n\ny 2\n");
  });

  it("removes them after a quote that is never closed, as httpd does", () => {
    expect(formatted('Define V "a b   \n')).toBe('Define V "a b\n');
  });

  it("keeps whitespace inside closed quotes", () => {
    expect(formatted('Define V "keep   "   \n')).toBe('Define V "keep   "\n');
  });

  it("does not take a no-break space for whitespace", () => {
    expect(change("Listen 80\u00A0\n")).toBeNull();
    expect(change("\u00A0Listen 80\n")).toBeNull();
    expect(formatted("<A>\n \u00A0Listen 80\u00A0 \n</A>\n")).toBe(
      "<A>\n    \u00A0Listen 80\u00A0\n</A>\n",
    );
  });

  it("removes only spaces and tabs, not other whitespace", () => {
    expect(change("x 1\f\n\f\n\v\ny 2\n")).toBeNull();
  });
});

describe("blank lines", () => {
  it("shrinks three or more to two", () => {
    expect(formatted("x 1\n\n\n\n\ny 2\n")).toBe("x 1\n\n\ny 2\n");
    expect(formatted("x 1\n\n \n\t\n\ny 2\n")).toBe("x 1\n\n\ny 2\n");
  });

  it("keeps one and two as they are", () => {
    expect(change("x 1\n\ny 2\n\n\nz 3\n")).toBeNull();
  });

  it("keeps up to two at the start of the file", () => {
    expect(change("\n\nx 1\n")).toBeNull();
    expect(formatted("\n\n\n\nx 1\n")).toBe("\n\nx 1\n");
  });

  it("drops them at the end of the file", () => {
    expect(formatted("x 1\n\n\n")).toBe("x 1\n");
    expect(formatted("x 1\n  \n\t")).toBe("x 1\n");
  });

  it("never removes the blank line that ends a statement after a backslash", () => {
    expect(formatted("x 1 \\\n\n\n\n\ny 2\n")).toBe("x 1 \\\n\n\n\ny 2\n");
    expect(formatted("x 1 \\\n\n\n")).toBe("x 1 \\\n\n");
    expect(change("x 1 \\\n\ny 2\n")).toBeNull();
  });

  it("leaves a line of only spaces after a backslash as it is", () => {
    expect(change("x 1 \\\n   \ny 2\n")).toBeNull();
    expect(change("x 1\\\\\n \ny 2\n")).toBeNull();
  });

  it("does not shrink blank lines inside a code body", () => {
    expect(change("<Perl>\nmy $x;\n\n\n\n\nmy $y;\n</Perl>\n")).toBeNull();
  });
});

describe("the end of the file", () => {
  it("adds a missing line feed", () => {
    expect(formatted("Listen 80")).toBe("Listen 80\n");
    expect(formatted("<A>\nx 1\n</A>")).toBe("<A>\n    x 1\n</A>\n");
  });

  it("adds CRLF when the line before ends in CRLF", () => {
    expect(formatted("Listen 80\r\nListen 81")).toBe(
      "Listen 80\r\nListen 81\r\n",
    );
  });

  it("adds nothing after a final backslash, which httpd reads as text", () => {
    expect(change("x 1\ny 2 \\")).toBeNull();
    expect(change("x 1\ny 2 \\\r")).toBeNull();
  });

  it("leaves a last line that ends in a backslash exactly as it is", () => {
    expect(formatted("<A>\nx 1\n</A>\n  y 2 \\")).toBe(
      "<A>\n    x 1\n</A>\n  y 2 \\",
    );
  });

  it("adds nothing when a backslash is followed by the last line feed", () => {
    expect(change("x 1\ny 2 \\\n")).toBeNull();
    expect(change("x 1\ny 2 \\\\\n")).toBeNull();
  });

  it("ends a last continuation line too", () => {
    expect(formatted("x 1 \\\n  y")).toBe("x 1 \\\n  y\n");
  });

  it("adds no line feed after a last line that ends in a carriage return", () => {
    // The two would be read as one line ending, and the next run would then
    // drop the line as a blank one.
    for (const text of [
      "x 1\n\r",
      "x 1\n \r",
      "x 1\ny 2\r",
      "<A>\n</A>\n\t\r",
    ]) {
      expect(formatted(text)).toBe(text);
    }
    expect(formatted("  x 1\n  y 2\r")).toBe("x 1\ny 2\r");
  });

  it("leaves an empty text empty, and turns only whitespace into nothing", () => {
    expect(change("")).toBeNull();
    expect(formatted("\n\n")).toBe("");
    expect(formatted("  \t")).toBe("");
  });
});

describe("line endings", () => {
  it("keeps CRLF", () => {
    expect(formatted("<A>\r\nx 1  \r\n\r\n\r\n\r\n</A>\r\n")).toBe(
      "<A>\r\n    x 1\r\n\r\n\r\n</A>\r\n",
    );
  });

  it("keeps each line's own ending in a mixed file", () => {
    expect(formatted("<A>\r\nx 1\ny 2\r\n</A>\n")).toBe(
      "<A>\r\n    x 1\n    y 2\r\n</A>\n",
    );
  });

  it("does not take a lone carriage return for a line end", () => {
    expect(change("x 1\ry 2\n")).toBeNull();
    expect(change("x 1 \r\r\n")).toBeNull();
    expect(formatted("<A>\n\rx 1\n</A>\n")).toBe("<A>\n    \rx 1\n</A>\n");
  });
});

describe("code bodies and switched-off regions", () => {
  it("knows the sections whose body is code", () => {
    for (const name of [
      "Perl",
      "LuaHookPreTranslateName",
      "LuaHookTranslateName",
      "LuaHookFixups",
      "LuaHookMapToStorage",
      "LuaHookCheckUserID",
      "LuaHookTypeChecker",
      "LuaHookAccessChecker",
      "LuaHookAuthChecker",
      "LuaQuickHandler",
      "luahookfixups",
    ]) {
      expect(isCodeSection(name)).toBe(true);
    }
    for (const name of ["Macro", "IfModule", "Directory", "Lua", "LuaHook"]) {
      expect(isCodeSection(name)).toBe(false);
    }
  });

  it("leaves a mod_lua block's body as it is and indents its tags", () => {
    expect(
      formatted(
        lines(
          "<VirtualHost *:80>",
          "<LuaHookFixups early>",
          '  local s = "a \\',
          '     b"',
          "\tif r.uri < s then   ",
          "",
          "",
          "",
          "    return apache2.DECLINED",
          "  end",
          "  </LuaHookFixups>",
          "Listen 80",
          "</VirtualHost>",
        ),
      ),
    ).toBe(
      lines(
        "<VirtualHost *:80>",
        "    <LuaHookFixups early>",
        '  local s = "a \\',
        '     b"',
        "\tif r.uri < s then   ",
        "",
        "",
        "",
        "    return apache2.DECLINED",
        "  end",
        "    </LuaHookFixups>",
        "    Listen 80",
        "</VirtualHost>",
      ),
    );
  });

  it("finds a mod_lua block whatever case its name is in", () => {
    expect(
      change("<luaquickhandler>\n   return 1\n</LuaQuickHandler>\n"),
    ).toBeNull();
  });

  it("leaves the body of <Perl> as it is", () => {
    expect(
      formatted(
        lines(
          "<IfModule perl_module>",
          "<Perl>",
          "  my $x = 1;   ",
          "\tif ($x) {",
          "  }",
          "</Perl>",
          "Listen 80",
          "</IfModule>",
        ),
      ),
    ).toBe(
      lines(
        "<IfModule perl_module>",
        "    <Perl>",
        "  my $x = 1;   ",
        "\tif ($x) {",
        "  }",
        "    </Perl>",
        "    Listen 80",
        "</IfModule>",
      ),
    );
  });

  it("is not misled by lines that look like tags inside <Perl>", () => {
    expect(
      change(
        lines(
          "<Perl>",
          "$PerlConfig .= <<EOT;",
          "  <Location /a>",
          "  SetHandler perl-script",
          "  </Location>",
          "EOT",
          "</Perl>",
        ),
      ),
    ).toBeNull();
  });

  it("refuses when <Perl> is not closed by exactly </Perl>", () => {
    expect(checked("<Perl>\nmy $x;\n</perl>\nListen 80\n").refused).toMatch(
      /<Perl> was not closed/,
    );
    expect(
      checked("<Perl>\nmy $x;\n</Perl> done\nListen 80\n").refused,
    ).toMatch(/<Perl> was not closed/);
  });

  it("refuses when a template tag hides the start of a code body", () => {
    const text = "{{#if perl}}<Perl>\n  my $x;\n</Perl>\n{{/if}}\n";
    expect(checked(text).refused).toMatch(/program code/);
  });

  it("leaves text between =pod and =cut as it is", () => {
    expect(
      formatted(
        lines(
          "<A>",
          "=pod",
          "  Notes   ",
          "      indented on purpose",
          "=cut",
          "x 1",
          "</A>",
        ),
      ),
    ).toBe(
      lines(
        "<A>",
        "    =pod",
        "  Notes   ",
        "      indented on purpose",
        "    =cut",
        "    x 1",
        "</A>",
      ),
    );
  });

  it("is not misled by tags in text that mod_perl hides", () => {
    expect(
      formatted(
        "=pod\n  <Directory> is explained here\n=cut\n<A>\nx 1\n</A>\n__END__\n  </B>\n",
      ),
    ).toBe(
      "=pod\n  <Directory> is explained here\n=cut\n<A>\n    x 1\n</A>\n__END__\n  </B>\n",
    );
  });

  it("freezes hidden text that starts at a quoted =pod", () => {
    expect(formatted('<A>\n"=pod"\n   notes   \n=cut\nx 1\n</A>\n')).toBe(
      '<A>\n    "=pod"\n   notes   \n    =cut\n    x 1\n</A>\n',
    );
  });

  it("leaves everything after __END__ as it is", () => {
    expect(formatted("  x 1  \n  __END__\n   notes   \n\n\n\n")).toBe(
      "x 1\n__END__\n   notes   \n\n\n\n",
    );
    expect(formatted("  __END__\n   notes")).toBe("__END__\n   notes");
  });

  it("leaves the lines between httpd-format: off and on as they are", () => {
    expect(
      formatted(
        lines(
          "<A>",
          "# httpd-format: off",
          "x     1   ",
          "    y    22",
          "",
          "",
          "",
          "# httpd-format: on",
          "z   3   ",
          "</A>",
        ),
      ),
    ).toBe(
      lines(
        "<A>",
        "    # httpd-format: off",
        "x     1   ",
        "    y    22",
        "",
        "",
        "",
        "    # httpd-format: on",
        "    z   3",
        "</A>",
      ),
    );
  });

  it("keeps everything after httpd-format: off when it is never switched on", () => {
    expect(formatted("  x 1\n#httpd-format:off\n  y 2  \n\n\n")).toBe(
      "x 1\n#httpd-format:off\n  y 2  \n\n\n",
    );
  });

  it("formats the body of <Macro>, which is configuration", () => {
    expect(
      formatted(
        lines(
          "<Macro VHost $name $port>",
          "<VirtualHost *:$port>",
          "ServerName $name",
          "</VirtualHost>",
          "</Macro>",
          "Use VHost www.example.com 80",
        ),
      ),
    ).toBe(
      lines(
        "<Macro VHost $name $port>",
        "    <VirtualHost *:$port>",
        "        ServerName $name",
        "    </VirtualHost>",
        "</Macro>",
        "Use VHost www.example.com 80",
      ),
    );
  });
});

describe("templates", () => {
  it("puts block tags at the depth around them, without adding a level", () => {
    expect(
      formatted(
        lines(
          "<VirtualHost *:{{port}}>",
          "{{#each aliases}}",
          "ServerAlias {{this}}",
          "{{/each}}",
          "{{#if tls}}",
          "<IfModule ssl_module>",
          "SSLEngine on",
          "</IfModule>",
          "{{else}}",
          "# plain",
          "{{/if}}",
          "</VirtualHost>",
        ),
      ),
    ).toBe(
      lines(
        "<VirtualHost *:{{port}}>",
        "    {{#each aliases}}",
        "    ServerAlias {{this}}",
        "    {{/each}}",
        "    {{#if tls}}",
        "    <IfModule ssl_module>",
        "        SSLEngine on",
        "    </IfModule>",
        "    {{else}}",
        "    # plain",
        "    {{/if}}",
        "</VirtualHost>",
      ),
    );
  });

  it("indents a line that starts with block tags before a statement", () => {
    expect(
      formatted(
        "<A>\n{{#each paths}}{{#if @first}}# note\n  {{/if}}RewriteCond %{REQUEST_URI} !^/{{ this }}/\n{{/each}}\n</A>\n",
      ),
    ).toBe(
      "<A>\n    {{#each paths}}{{#if @first}}# note\n    {{/if}}RewriteCond %{REQUEST_URI} !^/{{ this }}/\n    {{/each}}\n</A>\n",
    );
  });

  it("reads a section tag after block tags, when templates are on", () => {
    const text = "{{#if a}}<A>\nx 1\n{{/if}}</A>\n";
    expect(formatted(text)).toBe("{{#if a}}<A>\n    x 1\n{{/if}}</A>\n");
    expect(formatted(text, { templates: true })).toBe(
      "{{#if a}}<A>\n    x 1\n{{/if}}</A>\n",
    );
    expect(formatted(text, { templates: false })).toBe(text);
  });

  it("leaves the inside of a tag alone", () => {
    expect(formatted("<A>\nListen {{  port  }}   \n</A>\n")).toBe(
      "<A>\n    Listen {{  port  }}\n</A>\n",
    );
  });

  describe("comments of several lines", () => {
    it("leaves the lines inside the comment exactly as they are written", () => {
      const text = lines(
        "<VirtualHost *:{{port}}>",
        "{{!-- Why there are two names:",
        "      - www   the site\t  ",
        "        - old   kept for links from outside",
        "",
        "",
        "",
        "\t<Directory /srv/old>",
        "  ServerAlias old.example.com   ",
        "--}}",
        "ServerName www.example.com",
        "</VirtualHost>",
      );
      expect(inTemplate(text)).toBe(
        lines(
          "<VirtualHost *:{{port}}>",
          "    {{!-- Why there are two names:",
          "      - www   the site\t  ",
          "        - old   kept for links from outside",
          "",
          "",
          "",
          "\t<Directory /srv/old>",
          "  ServerAlias old.example.com   ",
          "    --}}",
          "    ServerName www.example.com",
          "</VirtualHost>",
        ),
      );
      // The same lines are indented and trimmed when they are statements.
      expect(inTemplate("<A>\n      x 1   \n</A>\n")).toBe(
        "<A>\n    x 1\n</A>\n",
      );
    });

    it("indents the line the comment starts on, and a last line that holds only the mark", () => {
      expect(
        inTemplate(
          "<A>\n<B>\n  x 1 {{!-- note\n more\n  --~}}  \n</B>\n</A>\n",
        ),
      ).toBe(
        "<A>\n    <B>\n        x 1 {{!-- note\n more\n        --~}}\n    </B>\n</A>\n",
      );
    });

    it("indents a last line that holds only the mark and a statement after it", () => {
      expect(inTemplate("<A>\n{{!--\n      note\n  --}} x 1  \n</A>\n")).toBe(
        "<A>\n    {{!--\n      note\n    --}} x 1\n</A>\n",
      );
    });

    it("keeps a last line that holds comment text before the mark, whatever follows", () => {
      const text =
        "<A>\n    {{!--\n   note\n      more --}} x 1  \n    y 2\n</A>\n";
      expect(inTemplate(text)).toBe(text);
      // A form feed before the mark is text too.
      const feed = "<A>\n    {{!--\n \f --}}\n</A>\n";
      expect(inTemplate(feed)).toBe(feed);
    });

    it("does the same for the short form", () => {
      expect(
        inTemplate("<A>\n{{! a note\n      over two lines\n}}\nx 1\n</A>\n"),
      ).toBe(
        "<A>\n    {{! a note\n      over two lines\n    }}\n    x 1\n</A>\n",
      );
    });

    it("keeps every blank line inside the comment, also at the end of the file", () => {
      const text = "x 1\n{{!--\n\n\n\n\n  note --}}\n\n\n\n\n\n";
      expect(inTemplate(text)).toBe("x 1\n{{!--\n\n\n\n\n  note --}}\n");
    });

    it("adds no line ending to a last line that is comment text", () => {
      const text = "x 1\n{{!--\n  note --}}";
      expect(inTemplate(text)).toBe(text);
      expect(inTemplate("x 1\n{{!--\n  note\n --}}")).toBe(
        "x 1\n{{!--\n  note\n--}}\n",
      );
    });

    it("finds the comment in a file that is read as a template by itself", () => {
      expect(
        formatted("<A>\nListen {{port}}\n{{!--\n      note\n--}}\n</A>\n"),
      ).toBe(
        "<A>\n    Listen {{port}}\n    {{!--\n      note\n    --}}\n</A>\n",
      );
    });

    it("reads the same lines as statements when templates are off", () => {
      expect(
        formatted("<A>\n{{!--\n      note\n--}}\n</A>\n", {
          templates: false,
        }),
      ).toBe("<A>\n    {{!--\n    note\n    --}}\n</A>\n");
    });

    it("is caught by the safety net when a line inside is changed", () => {
      const before = "<A>\n{{!--\n      note\n--}}\n</A>\n";
      const correct = "<A>\n    {{!--\n      note\n    --}}\n</A>\n";
      const wrong = "<A>\n    {{!--\n    note\n    --}}\n</A>\n";
      expect(meaningDifference(before, correct, true)).toBeNull();
      expect(meaningDifference(before, wrong, true)).toBe(
        "lines that must stay as they are would change",
      );

      sabotage.forgetFrozenLines = true;
      const result = format(before, { templates: true });
      expect(sabotage.forgetFrozenLines).toBe(false);
      expect(result.refused).toMatch(/formatter stopped itself/);
      expect(result.text).toBe(before);
    });
  });

  it("refuses a template whose sections do not balance", () => {
    const text = lines(
      "{{#if tls}}",
      "<VirtualHost *:443>",
      "{{else}}",
      "<VirtualHost *:80>",
      "{{/if}}",
      "ServerName www.example.com",
      "</VirtualHost>",
    );
    expect(checked(text).refused).toMatch(/was not closed/);
  });
});

describe("refusing", () => {
  const cases: [name: string, text: string, reason: RegExp][] = [
    [
      "a section that is never closed",
      "<VirtualHost *:80>\n  x 1\n",
      /^Line 1: <VirtualHost> was not closed/,
    ],
    [
      "a closing tag with nothing open",
      "x 1\n  </Directory>\n",
      /^Line 2: <\/Directory> without a matching/,
    ],
    [
      "the wrong closing tag",
      "<Directory /srv>\n  </Files>\n</Directory>\n",
      /^Line 2: Expected <\/Directory> but saw <\/Files>/,
    ],
    [
      "an opening tag without >",
      "<Directory /srv\n  x 1\n</Directory>\n",
      /^Line 1: .*missing its closing ">"/,
    ],
    [
      "a closing tag without >",
      "<Directory /srv>\n  x 1\n</Directory\n",
      /^Line 3: .*missing its closing ">"/,
    ],
    [
      "a section without a name",
      "< Directory /srv>\n  x 1\n</>\n",
      /^Line 1: /,
    ],
    [
      "an opening and a closing tag on one line",
      "<Location /a></Location>\n  x 1\n",
      /was not closed/,
    ],
    [
      "a section left open inside one that is closed",
      "<VirtualHost *:80>\n<Directory /srv>\n</VirtualHost>\n",
      /^Line 2: <Directory> was not closed/,
    ],
    [
      "a mod_lua block whose last line ends in a backslash",
      "<LuaHookFixups>\n  x = 'a\\\n</LuaHookFixups>\n",
      /was not closed/,
    ],
    ["a NUL character", "x 1\n  y\0 2\n", /^Line 2: .*NUL/],
    [
      "a section left open in <IfModule>, which httpd may accept",
      "<IfModule a>\n<Directory /srv>\n  x 1\n",
      /^Line \d: <\w+> was not closed/,
    ],
    [
      "a <Perl> section that is never closed, which httpd accepts",
      "  x 1\n<Perl>\n  my $x;\n",
      /^Line 2: <Perl> was not closed/,
    ],
    [
      "a macro that opens a section for its user",
      "<Macro Open>\n<VirtualHost *:80>\n</Macro>\n  Use Open\n</VirtualHost>\n",
      /^Line 2: <VirtualHost> was not closed/,
    ],
    [
      "a macro that closes a section for its user",
      "<Macro Close>\n  </VirtualHost>\n</Macro>\n",
      /^Line 2: this closing tag does not close a section/,
    ],
  ];

  it.each(cases)("refuses %s", (_name, text, reason) => {
    const result = checked(text);
    expect(result.refused).toMatch(reason);
    expect(result.text).toBe(text);
    expect(result.changed).toBe(false);
    expect(result.edits).toEqual([]);
  });

  it("refuses when the parser and the line rules do not agree on a join", () => {
    const reading = readText("x 1 \\\n  y\nz 2\n", false);
    expect(firstJoinDisagreement(reading)).toBe(-1);
    reading.document.lines[1] = { kind: "directive", depth: 0 };
    expect(firstJoinDisagreement(reading)).toBe(1);
    reading.document.lines.pop();
    expect(firstJoinDisagreement(reading)).toBe(0);
  });

  it("does not refuse a tag that has no > and no arguments, as httpd does not", () => {
    expect(formatted("<RequireAll\nRequire all granted\n</RequireAll>\n")).toBe(
      "<RequireAll\n    Require all granted\n</RequireAll>\n",
    );
  });

  it("does not refuse a quote that is never closed", () => {
    expect(formatted('<A>\nErrorLog "logs/error.log\n</A>\n')).toBe(
      '<A>\n    ErrorLog "logs/error.log\n</A>\n',
    );
  });
});

describe("other traps", () => {
  it("keeps text after the > of a section tag where it is", () => {
    expect(
      formatted(
        "<IfModule a>\n<Directory /srv> # note  \nx 1\n</Directory> # end\n</IfModule> \n",
      ),
    ).toBe(
      "<IfModule a>\n    <Directory /srv> # note\n        x 1\n    </Directory> # end\n</IfModule>\n",
    );
  });

  it("reads the last > of a section tag as its end", () => {
    expect(
      formatted(
        '<If "%{HTTP_HOST} > 9">\nx 1\n</If>\n<IfVersion >= 2.4>\ny 2\n</IfVersion>\n',
      ),
    ).toBe(
      '<If "%{HTTP_HOST} > 9">\n    x 1\n</If>\n<IfVersion >= 2.4>\n    y 2\n</IfVersion>\n',
    );
  });

  it("does not see a section in a < that is not first on its line", () => {
    expect(formatted("<A>\nRewriteCond %{REQUEST_URI} <b\n</A>\n")).toBe(
      "<A>\n    RewriteCond %{REQUEST_URI} <b\n</A>\n",
    );
  });

  it("indents a line that httpd drops for its empty first word", () => {
    expect(formatted('<A>\n"" x 1\n</A>\n')).toBe('<A>\n    "" x 1\n</A>\n');
  });

  it("does not read a # after a directive as a comment", () => {
    expect(formatted("<A>\nx 1 # </A>\n</A>\n")).toBe(
      "<A>\n    x 1 # </A>\n</A>\n",
    );
  });

  it("leaves a byte order mark where it is", () => {
    expect(change("\uFEFFListen 80\n")).toBeNull();
    expect(formatted("\uFEFF  Listen 80  \n")).toBe("\uFEFF  Listen 80\n");
    // After spaces it is part of the first word. At the start of the text
    // an editor would take it for the mark of the file and drop it.
    expect(formatted("  \uFEFFx 1  \n  y 2\n")).toBe("  \uFEFFx 1\ny 2\n");
  });

  it("reads a tag after a byte order mark as httpd does, as no tag", () => {
    expect(checked("\uFEFF<A>\nx 1\n</A>\n").refused).toMatch(/^Line 3: /);
  });

  it("keeps text that is not ASCII", () => {
    expect(formatted("<A>\n# caf\u00E9 \u{1F600}  \nx \u00FC\n</A>\n")).toBe(
      "<A>\n    # caf\u00E9 \u{1F600}\n    x \u00FC\n</A>\n",
    );
  });
});

describe("edits", () => {
  it("gives one small edit per changed line, in order", () => {
    const text = "<A>\nx 1\n  y 2  \n\n\n\n</A>";
    const result = checked(text);
    expect(result.text).toBe("<A>\n    x 1\n    y 2\n\n\n</A>\n");
    expect(result.edits).toEqual([
      {
        range: {
          start: { line: 1, character: 0, offset: 4 },
          end: { line: 1, character: 0, offset: 4 },
        },
        newText: "    ",
      },
      {
        range: {
          start: { line: 2, character: 2, offset: 10 },
          end: { line: 2, character: 7, offset: 15 },
        },
        newText: "  y 2",
      },
      {
        range: {
          start: { line: 5, character: 0, offset: 18 },
          end: { line: 6, character: 0, offset: 19 },
        },
        newText: "",
      },
      {
        range: {
          start: { line: 6, character: 4, offset: 23 },
          end: { line: 6, character: 4, offset: 23 },
        },
        newText: "\n",
      },
    ]);
  });

  it("gives no edits for a text that is already formatted", () => {
    const result = checked("<A>\n    x 1\n</A>\n");
    expect(result).toEqual({
      text: "<A>\n    x 1\n</A>\n",
      changed: false,
      edits: [],
    });
  });
});

describe("httpd's rule for joining lines", () => {
  // Each of these was checked against httpd 2.4.67.
  it("joins at a backslash and adds nothing", () => {
    expect(statements("Define A one\\\ntwo\n")).toEqual(["Define A onetwo"]);
    expect(statements("Define A a\\\r\nb\r\n")).toEqual(["Define A ab"]);
  });

  it("does not join at a backslash followed by a space", () => {
    expect(statements("Define A x \\ \nDefine B y\n")).toEqual([
      "Define A x \\",
      "Define B y",
    ]);
  });

  it("lets an empty line use up a backslash that was left over", () => {
    expect(statements("Define A a\\\\\n\nb\n")).toEqual(["Define A ab"]);
    expect(statements("Define A a\\\\\n \nDefine B b\n")).toEqual([
      "Define A a\\",
      "Define B b",
    ]);
  });

  it("does not join at a backslash and two carriage returns", () => {
    expect(statements("Define A a\\\r\r\nDefine B b\n")).toEqual([
      "Define A a\\",
      "Define B b",
    ]);
  });

  it("keeps a backslash at the very end of the file as text", () => {
    const [last] = joinLines(splitLines("Define B y \\")).slice(-1);
    expect(last).toMatchObject({
      text: "Define B y \\",
      endsInLiteralBackslash: true,
    });
    const [ended] = joinLines(splitLines("Define B y \\\n")).slice(-1);
    expect(ended).toMatchObject({
      text: "Define B y",
      endsInLiteralBackslash: false,
    });
  });

  it("trims httpd's six whitespace characters and nothing else", () => {
    expect(trimSpace(" \t\r\n\v\fx\u00A0 \f")).toBe("x\u00A0");
    expect(trimSpace("\uFEFFx\u2028")).toBe("\uFEFFx\u2028");
  });
});

describe("the safety net", () => {
  it("accepts a correct formatting", () => {
    expect(
      wouldChangeMeaning("<A>\nx 1  \n\n\n\n</A>", "<A>\n    x 1\n\n\n</A>\n"),
    ).toBeNull();
  });

  const broken: [name: string, before: string, after: string][] = [
    [
      "a blank line removed after a backslash",
      "x 1 \\\n\ny 2\n",
      "x 1 \\\ny 2\n",
    ],
    ["spaces removed after a backslash", "x 1 \\ \ny 2\n", "x 1 \\\ny 2\n"],
    [
      "a continuation line indented again inside quotes",
      'Define X "a\\\n   b"\n',
      'Define X "a\\\n b"\n',
    ],
    [
      "a continuation line indented again outside quotes",
      "x 1 \\\n  b\n",
      "x 1 \\\nb\n",
    ],
    ["a line feed added after a final backslash", "x 1 \\", "x 1 \\\n"],
    ["two lines joined", "x 1\ny 2\n", "x 1 y 2\n"],
    ["a line split", "x 1 y 2\n", "x 1\ny 2\n"],
    ["two lines in the other order", "x 1\ny 2\n", "y 2\nx 1\n"],
    ["a comment dropped", "# note\nx 1\n", "x 1\n"],
    ["spaces changed inside a comment", "# a  b\n", "# a b\n"],
    ["spaces changed between arguments", "x  1\n", "x 1\n"],
    ["a no-break space dropped", "Listen 80\u00A0\n", "Listen 80\n"],
    ["text after > dropped", "<A> note\n</A>\n", "<A>\n</A>\n"],
    [
      "text after > moved to its own line",
      "<A> x 1\n</A>\n",
      "<A>\n    x 1\n</A>\n",
    ],
    [
      "a mod_lua body indented again",
      "<LuaHookFixups>\n  return 1\n</LuaHookFixups>\n",
      "<LuaHookFixups>\n    return 1\n</LuaHookFixups>\n",
    ],
    [
      "a <Perl> body trimmed",
      "<Perl>\nmy $x;  \n</Perl>\n",
      "<Perl>\nmy $x;\n</Perl>\n",
    ],
    [
      "a switched-off line indented",
      "# httpd-format: off\nx 1\n",
      "# httpd-format: off\n    x 1\n",
    ],
    ["a quote changed", "x 'a b'\n", 'x "a b"\n'],
    ["a section closed that was open", "<A>\nx 1\n", "<A>\nx 1\n</A>\n"],
  ];

  it.each(broken)("catches %s", (_name, before, after) => {
    expect(wouldChangeMeaning(before, after)).toEqual(expect.any(String));
  });

  it("makes format refuse when its own result is wrong", () => {
    const text = "<LuaHookFixups>\n  return 1   \n</LuaHookFixups>\n";
    expect(formatted(text)).toBe(text);

    sabotage.forgetFrozenLines = true;
    const result = format(text);
    expect(sabotage.forgetFrozenLines).toBe(false);
    expect(result.refused).toMatch(/formatter stopped itself/);
    expect(result.text).toBe(text);
    expect(result.changed).toBe(false);
    expect(result.edits).toEqual([]);
  });
});

interface Sample {
  name: string;
  text: string;
  /** No continuation lines, code bodies or other frozen text: any indentation of it formats to the same result. */
  plain?: boolean;
  refused?: boolean;
}

/**
 * Files that are Apache configuration only in part: something else was
 * pasted into them, or left behind in them. The formatter cannot know what
 * that text means. So whatever it is, the result must be the input with
 * nothing changed but spaces and tabs at the two ends of lines and the
 * number of blank lines, or the input itself with a reason. `checked` holds
 * the tests for that.
 *
 * Where the foreign text is read as directives, its lines are indented like
 * directives. Text whose indentation carries meaning (YAML, Python) loses
 * that indentation, as these samples show; every other character stays.
 */
const hostile: Sample[] = [
  {
    name: "a JSON file pasted into a virtual host",
    text: lines(
      "<VirtualHost *:80>",
      "ServerName www.example.com",
      "{",
      '  "name": "example-site",',
      '  "scripts": {',
      '    "build": "vite build",',
      '    "serve": "httpd -f \\"conf/httpd.conf\\""',
      "  },",
      '  "paths": ["<Directory /srv>", "</VirtualHost>"],',
      '  "tags": [',
      '    "{{a}}",',
      '    "#not-a-comment"',
      "  ]",
      "}",
      "DocumentRoot /srv/www",
      "</VirtualHost>",
    ),
  },
  {
    name: "a YAML file pasted after the configuration",
    text: lines(
      "Listen 80",
      "<Directory /srv/www>",
      "    Require all granted",
      "</Directory>",
      "services:",
      "  web:",
      "    image: httpd:2.4",
      "    ports:",
      '      - "8080:80"',
      "    command: >",
      "      httpd -D FOREGROUND",
      "    # a note",
      "  db:",
      "    image: postgres:16",
      "ServerAdmin webmaster@example.com",
    ),
  },
  {
    name: "a shell script pasted between two sections",
    text: lines(
      "<Directory /srv/www>",
      "Require all granted",
      "</Directory>",
      "#!/bin/sh",
      "set -eu",
      "for file in conf/*.conf; do \\",
      '    echo "$file" \\',
      "      | tr a-z A-Z",
      "done",
      "cat > /tmp/site.conf <<EOF",
      "    Listen 8080",
      "EOF",
      'if [ "$1" = "<stop>" ]; then apachectl stop; fi',
      'path="C:\\sites\\"',
      "<Location /status>",
      "SetHandler server-status",
      "</Location>",
    ),
  },
  {
    name: "an nginx server block pasted into a virtual host",
    text: lines(
      "<VirtualHost *:443>",
      "    SSLEngine on",
      "    server {",
      "        listen 443 ssl;",
      "        location ~ \\.php$ {",
      "            fastcgi_pass unix:/run/php.sock;",
      "        }",
      "        location / { try_files $uri =404; }",
      "    }",
      "    ServerName www.example.com",
      "</VirtualHost>",
    ),
  },
  {
    name: "an HTML page pasted into the configuration",
    text: lines(
      "ServerName www.example.com",
      "<!DOCTYPE html>",
      "<html>",
      "  <head><title>It works</title></head>",
      "  <body>",
      "    <h1>It works!</h1>",
      "    <br>",
      "  </body>",
      "</html>",
      "Listen 80",
    ),
    refused: true,
  },
  {
    name: "tags of another language that happen to balance",
    text: lines(
      "<IfModule mod_ssl.c>",
      "<project>",
      "  <modules>",
      "      <module>",
      "core",
      "      </module>",
      "  </modules>",
      "    <name>",
      "  site",
      "    </name>",
      "</project>",
      "SSLEngine on",
      "</IfModule>",
    ),
  },
  {
    name: "a merge conflict left in the file",
    text: lines(
      "<VirtualHost *:80>",
      "<<<<<<< HEAD",
      "    ServerName www.example.com",
      "=======",
      "    ServerName example.com",
      ">>>>>>> feature/rename",
      "</VirtualHost>",
    ),
    refused: true,
  },
  {
    name: "a Python script pasted after a section",
    text: lines(
      "<Directory /srv/www>",
      "    Options None",
      "</Directory>",
      "import os",
      "def main():",
      "    paths = [",
      '        "/srv/www",',
      "    ]",
      "    for path in paths:",
      "        if os.path.exists(path) and \\",
      "                os.access(path, os.R_OK):",
      '            print("""',
      "    indented text",
      '""")',
      "Listen 80",
    ),
  },
  {
    name: "a page of another template language in a template",
    text: lines(
      "<VirtualHost *:{{port}}>",
      "ServerName {{name}}",
      "{% for host in hosts %}",
      "  {{ host.name | default('x') }}",
      "{%- endfor %}",
      "{{- range .Values.aliases }}",
      "  ServerAlias {{ . }}",
      "{{- end }}",
      "{{/* a note */}}",
      "{{!-- pasted from the old file:",
      "   </VirtualHost>",
      "     <Directory /srv>",
      '   "name": "x",',
      "--}}",
      "{{{{raw}}}} {{x}} {{{{/raw}}}}",
      "DocumentRoot /srv/www",
      "</VirtualHost>",
    ),
  },
  {
    name: "control characters, odd line ends and marks of mod_perl",
    text:
      "Listen 80\n" +
      "\u0001\u0002\u007F\u001B[31m binary \u0003\n" +
      "PK\u0003\u0004\rline two\rline three\u2028four\u0085five\n" +
      "<Directory /srv>\n" +
      "\t\f \v Options None \f\n" +
      "  \uFEFFOptions None\n" +
      "</Directory>\n" +
      "=pod\n" +
      "   kept   as   it   is   \n" +
      "</VirtualHost>\n" +
      "=cut\n" +
      "ServerName www.example.com\n" +
      "__END__\n" +
      "  <Directory\n" +
      "\t\tanything at all \\\n",
  },
];

const samples: Sample[] = [
  {
    name: "a main server file",
    plain: true,
    text: lines(
      'ServerRoot "/usr/local/apache2"',
      "Listen 80",
      "",
      "LoadModule mpm_event_module modules/mod_mpm_event.so",
      "LoadModule authz_core_module modules/mod_authz_core.so",
      "",
      "<IfModule unixd_module>",
      "User daemon",
      "Group daemon",
      "</IfModule>",
      "",
      "ServerAdmin webmaster@example.com",
      "",
      "<Directory />",
      "    AllowOverride none",
      "    Require all denied",
      "</Directory>",
      "",
      'DocumentRoot "/usr/local/apache2/htdocs"',
      '<Directory "/usr/local/apache2/htdocs">',
      "    Options Indexes FollowSymLinks",
      "    AllowOverride None",
      "    Require all granted",
      "</Directory>",
      "",
      "<IfModule dir_module>",
      "    DirectoryIndex index.html",
      "</IfModule>",
      "",
      '<Files ".ht*">',
      "    Require all denied",
      "</Files>",
    ),
  },
  {
    name: "a virtual host with nested sections",
    plain: true,
    text: lines(
      "<VirtualHost *:443>",
      "ServerName www.example.com",
      "ServerAlias example.com",
      "DocumentRoot /srv/www",
      "<Directory /srv/www>",
      "Options -Indexes",
      "<Files secret.txt>",
      "Require all denied",
      "</Files>",
      "<Limit POST PUT>",
      "Require valid-user",
      "</Limit>",
      "</Directory>",
      "<Location /status>",
      "SetHandler server-status",
      "</Location>",
      "</VirtualHost>",
    ),
  },
  {
    name: "six levels of nesting",
    plain: true,
    text: lines(
      "<A>",
      "<B>",
      "<C>",
      "<D>",
      "<E>",
      "<F>",
      "x 1",
      "</F>",
      "</E>",
      "</D>",
      "</C>",
      "</B>",
      "</A>",
    ),
  },
  {
    name: "rewrite rules",
    plain: true,
    text: lines(
      "<IfModule rewrite_module>",
      "RewriteEngine On",
      "RewriteCond %{HTTP_HOST} ^(www\\.)?example\\.com$ [NC]",
      "RewriteCond %{REQUEST_URI} !^/a\\ b/",
      "RewriteRule ^/(\\d{2,4})/(.*)$ /y/$1?q=$2 [L,R=301,QSA]",
      'RewriteRule "^/old path/(.*)" "/new/$1" [PT]',
      "</IfModule>",
    ),
  },
  {
    name: "a JSON log format with double braces",
    plain: true,
    text: lines(
      '  LogFormat "{{\\"host\\":\\"%h\\"},{\\"time\\":\\"%t\\"}}" json',
      "CustomLog logs/access.json json",
      '<If "%{HTTP_HOST} =~ /a{{2}}/">',
      "Header set X-Match yes",
      "</If>",
    ),
  },
  {
    name: "a log format continued over three lines",
    text: lines(
      "<IfModule log_config_module>",
      'LogFormat "%h %l %u %t \\',
      '    \\"%r\\" %>s %b \\',
      '    \\"%{Referer}i\\"" combined',
      "</IfModule>",
    ),
  },
  {
    name: "a quoted value across a continuation",
    text: lines(
      "<VirtualHost *:80>",
      "  Header set Content-Security-Policy \"default-src 'self'; \\",
      "      script-src 'self' https://cdn.example.com; \\",
      "      style-src 'self'\"",
      "</VirtualHost>",
    ),
  },
  {
    name: "a comment that ends in a backslash",
    text: lines(
      "<Directory /srv/www>",
      "# the next line is part of this comment \\",
      "<Files x>",
      "Options None",
      "</Directory>",
    ),
  },
  {
    name: "a # line after a backslash",
    text: lines("<A>", "SetEnvIf Host x \\", "# not-a-comment", "y 2", "</A>"),
  },
  {
    name: "blank lines after backslashes",
    text: "<A>\nx 1 \\\n\n\n\n\ny 2 \\\n   \nz 3\n</A>\n\n\n",
  },
  {
    name: "a backslash followed by spaces",
    text: "<A>\nx 1 \\  \ny 2 \\\t\nz 3\n</A>\n",
  },
  {
    name: "a CRLF file",
    text: "<VirtualHost *:80>\r\n\tServerName a  \r\n\r\n\r\n\r\n\tHeader set X \\\r\n\t  y\r\n</VirtualHost>\r\n",
  },
  {
    name: "mixed line endings",
    text: "<A>\r\nx 1\ny 2\r\n\n\r\n\n</A>",
  },
  {
    name: "tab indentation",
    plain: true,
    text: "<A>\n\t<B>\n\t\tx 1\n\t\t# note\n\t</B>\n</A>\n",
  },
  { name: "no final line feed", plain: true, text: "<A>\n  x 1\n</A>" },
  { name: "a final backslash", text: "<A>\n  x 1\n</A>\ny 2 \\" },
  { name: "a final backslash and line feed", text: "<A>\nx 1\n</A>\ny 2 \\\n" },
  {
    name: "text after the > of tags",
    plain: true,
    text: lines(
      "<IfModule a> # why",
      "<Directory /srv> Options None",
      "x 1",
      "</Directory> # end of /srv",
      "</IfModule> # a",
    ),
  },
  {
    name: "tags with > in their arguments",
    plain: true,
    text: lines(
      '<If "%{SERVER_PORT} > 1024">',
      "<IfVersion >= 2.4>",
      '<Directory "/srv/a>b">',
      "x 1",
      "</Directory>",
      "</IfVersion>",
      "</If>",
    ),
  },
  {
    name: "macros",
    plain: true,
    text: lines(
      "<Macro VHost $name $root>",
      "<VirtualHost *:80>",
      "ServerName $name",
      'DocumentRoot "$root"',
      "<Directory $root>",
      "Require all granted",
      "</Directory>",
      "</VirtualHost>",
      "</Macro>",
      "",
      "Use VHost www.example.com /srv/www",
      "Use VHost static.example.com /srv/static",
      "UndefMacro VHost",
    ),
  },
  {
    name: "a Perl section",
    text: lines(
      "<IfModule perl_module>",
      "<Perl>",
      "  use strict;",
      "    my %h = (a => 1,   ",
      "             b => 2);",
      "",
      "",
      "",
      "  1;",
      "</Perl>",
      "PerlModule Example::Handler",
      "</IfModule>",
    ),
  },
  {
    name: "a mod_lua block",
    text: lines(
      "<Location /lua>",
      "<LuaHookAccessChecker check early>",
      "function check(r)",
      "    if r.uri == [[",
      "</x>]] then return 403 end   ",
      "    return apache2.OK",
      "end",
      "</LuaHookAccessChecker>",
      "</Location>",
    ),
    // A line of the Lua code starts with `</`, so where mod_lua ends the
    // block is not certain.
    refused: true,
  },
  {
    name: "a mod_lua block between sections",
    text: lines(
      "<IfModule lua_module>",
      "<LuaQuickHandler>",
      "\tlocal t = { 1,",
      "\t            2 }",
      "\treturn apache2.DECLINED",
      "</LuaQuickHandler>",
      "LuaScope thread",
      "</IfModule>",
    ),
  },
  {
    name: "pod and __END__",
    text: lines(
      "<A>",
      "=pod",
      "",
      "  Notes about this file.",
      "",
      "      a code sample",
      "",
      "=cut",
      "x 1",
      "</A>",
      "__END__",
      "anything   goes   here",
      "    </A>",
    ),
  },
  {
    name: "pod only",
    text: "x 1\n  =pod\n   text   \n\n\n\n  =cut\n  y 2\n",
  },
  {
    name: "a switched-off region",
    text: lines(
      "<A>",
      "x 1",
      "  # httpd-format: off",
      "AddType   text/html        .html",
      "AddType   application/json .json",
      "  # httpd-format: on",
      "y 2",
      "</A>",
    ),
  },
  {
    name: "a template with blocks",
    text: lines(
      "{{#each hosts}}",
      "<VirtualHost *:{{port}}>",
      "ServerName {{name}}",
      "{{#each aliases}}",
      "ServerAlias {{this}}",
      "{{/each}}",
      "{{#if tls}}",
      "SSLEngine on",
      "{{else}}",
      "# no tls",
      "{{/if}}",
      "</VirtualHost>",
      "{{/each}}",
    ),
  },
  {
    name: "a template with tags before statements",
    text: lines(
      "<IfModule rewrite_module>",
      "{{#each paths}}{{#if @first}}# first",
      "{{/if}}RewriteCond %{REQUEST_URI} !^{{{this}}}(/)?",
      "{{/each}}",
      "{{{{raw}}}}",
      'Header set X "{{safe value}}"',
      "{{{{/raw}}}}",
      "RewriteRule ^ - [F]",
      "</IfModule>",
    ),
  },
  {
    name: "quotes of every kind",
    plain: true,
    text: lines(
      "<A>",
      "x 'single quoted' \"double quoted\" plain",
      "x \"esc \\\" aped\" 'it\\'s'",
      'x "never closed',
      'x a"b c"d',
      "</A>",
    ),
  },
  {
    name: "text that is not ASCII",
    plain: true,
    text: "<A>\n# \u00FCber caf\u00E9 \u4E2D\u6587 \u{1F600}\nx \u00A0y\u00A0\n\u00A0z 1\n</A>\n",
  },
  {
    name: "only comments and blank lines",
    plain: true,
    text: "# one\n\n   # two\n\n\n\n\t# three   \n\n",
  },
  { name: "an empty file", plain: true, text: "" },
  { name: "only whitespace", text: " \n\t\n   \n" },
  {
    name: "closing tags in another case",
    plain: true,
    text: "<IfModule a>\n<directory /srv>\nx 1\n</DIRECTORY>\n</ifmodule>\n",
  },
  {
    name: "authorisation sections",
    plain: true,
    text: lines(
      "<Directory /srv/www>",
      "<RequireAll>",
      "Require all granted",
      "<RequireAny>",
      "Require ip 192.0.2.0/24",
      "Require host example.com",
      "</RequireAny>",
      "<RequireNone>",
      "Require ip 192.0.2.7",
      "</RequireNone>",
      "</RequireAll>",
      "</Directory>",
    ),
  },
  {
    name: "a very long line",
    plain: true,
    text: `<A>\nHeader set X "${"abc ".repeat(3000)}"\n</A>\n`,
  },
  {
    name: "blank lines everywhere",
    plain: true,
    text: "\n\n\n\n<A>\n\n\n\n\nx 1\n\n\n\n\n\n</A>\n\n\n\n\ny 2\n\n\n\n",
  },
  {
    name: "includes and variables",
    plain: true,
    text: lines(
      "Define ROOT /srv/www",
      "Define NAME www.example.com",
      "<VirtualHost *:${PORT}>",
      "ServerName ${NAME}",
      'DocumentRoot "${ROOT}/htdocs"',
      "IncludeOptional conf.d/*.conf",
      "Include ${ROOT}/extra.conf",
      "</VirtualHost>",
    ),
  },
  {
    name: "vertical tab and form feed",
    text: "<A>\n\fx\v1\n\f\n  y 2 \v\n</A>\n",
  },
  { name: "a lone carriage return", text: "<A>\nx 1\ry 2\n\r\n</A>\n" },
  {
    name: "a section tag continued over lines",
    text: "<VirtualHost \\\n   *:80 \\\n   *:8080>\nx 1\n</VirtualHost>\n",
  },
  {
    name: "two backslashes before a line with text",
    text: "<A>\nDefine V a\\\\\nb\nDefine W c\\\\\\\nd\n</A>\n",
  },
  {
    name: "a line of only a backslash",
    text: "<A>\n  \\\n  x 1\n\\\n\n</A>\n",
  },
  {
    name: "a byte order mark",
    text: "\uFEFF# note\n<A>\nx 1\n</A>\n",
  },
  {
    name: "a section that is never closed",
    text: "<A>\n<B>\nx 1\n</B>\n",
    refused: true,
  },
  { name: "a stray closing tag", text: "x 1\n</A>\ny 2\n", refused: true },
  {
    name: "a mismatched closing tag",
    text: "<A>\nx 1\n</B>\n</A>\n",
    refused: true,
  },
  { name: "a tag without >", text: "<A /srv\nx 1\n</A>\n", refused: true },
  { name: "a NUL character", text: "<A>\nx\0 1\n</A>\n", refused: true },
  {
    name: "two backslashes before an empty line",
    text: "<A>\nDefine V a\\\\\n\nb\nx 1\n</A>\n",
  },
  {
    name: "a section left open at the end of <IfModule>",
    text: "<IfModule a>\n<Directory /srv>\nx 1\n",
    refused: true,
  },
  {
    name: "a macro that opens a section for its user",
    text: "<Macro Open $p>\n<VirtualHost *:$p>\n</Macro>\nUse Open 80\nx 1\n</VirtualHost>\n",
    refused: true,
  },
  {
    name: "a template comment of several lines",
    text: "<VirtualHost *:{{port}}>\n{{!-- a note\n      - one  \n\n\n\n   <Directory /srv>\n  --}}\nServerName {{name}} {{! and\n  two }} ServerAlias x\n</VirtualHost>\n",
  },
  ...hostile,
];

/** The same sample written in other ways. Each is a new input, not always with the same meaning. */
const variants: [name: string, make: (text: string) => string][] = [
  ["as written", (text) => text],
  ["with CRLF", (text) => text.replaceAll(/\r?\n/g, "\r\n")],
  ["without its last line ending", (text) => text.replace(/[\r\n]+$/, "")],
  [
    "with every line indented by a tab and a space",
    (text) => text.replaceAll(/^/gm, "\t "),
  ],
  [
    "with two spaces at the end of every line",
    (text) => text.replaceAll(/(\r?\n)/g, "  $1"),
  ],
  [
    "with every blank line doubled",
    (text) => text.replaceAll("\n\n", "\n\n\n"),
  ],
];

describe("varied configs", () => {
  it("has a few dozen samples", () => {
    expect(samples.length).toBeGreaterThanOrEqual(36);
    expect(new Set(samples.map((sample) => sample.name)).size).toBe(
      samples.length,
    );
  });

  it("has ten files with text in them that is not Apache configuration", () => {
    expect(hostile).toHaveLength(10);
    // Both answers are tested: most are formatted, some are refused.
    const refused = hostile.filter((sample) => sample.refused).length;
    expect(refused).toBeGreaterThanOrEqual(2);
    expect(hostile.length - refused).toBeGreaterThanOrEqual(6);
  });

  it("changes nothing in such a file but the spaces and tabs around its lines", () => {
    const kept = hostile.filter((sample) => !sample.refused);
    for (const { text } of kept) {
      const result = checked(text);
      expect(result.changed).toBe(true);
      expect(trimmed(result.text)).toEqual(trimmed(text));
    }
  });

  it("gives such a file back as it is when it refuses", () => {
    const refused = hostile.filter((sample) => sample.refused);
    for (const { text } of refused) {
      const result = checked(text);
      expect(result.refused).toMatch(/nothing was changed\.$/);
      expect(result.text).toBe(text);
      expect(result.edits).toEqual([]);
    }
  });

  describe.each(samples)("$name", ({ text, plain, refused }) => {
    it("is refused or not, as expected", () => {
      const result = format(text);
      expect(result.refused === undefined).toBe(refused !== true);
    });

    it.each(variants)("is safe and stable %s", (_name, make) => {
      const input = make(text);
      for (const indent of ["    ", "\t", "  "]) {
        // `checked` holds the tests. Here: a refusal never comes with a change.
        const result = checked(input, { indent });
        expect(result.refused !== undefined && result.changed).toBe(false);
      }
    });

    it.runIf(plain)("formats to the same text however it was indented", () => {
      const expected = formatted(text);
      for (const [name, make] of variants) {
        if (name === "with CRLF" || name === "with every blank line doubled") {
          continue;
        }
        expect(formatted(make(text))).toBe(expected);
      }
    });
  });
});

/** Where to find a real httpd, and the lines every test file needs before its own. */
interface Server {
  bin: string;
  base: string;
  folder: string;
  /** The file of a module such as `macro`, or null when this httpd does not have it. */
  moduleFile: (name: string) => string | null;
}

function findServer(): Server | null {
  const candidates = [
    process.env["APACHE_HTTPD"],
    "/usr/sbin/httpd",
    "/usr/sbin/apache2",
    "/usr/local/apache2/bin/httpd",
    "/opt/homebrew/bin/httpd",
  ].filter((path): path is string => path !== undefined && existsSync(path));
  for (const bin of candidates) {
    const version = spawnSync(bin, ["-V"], { encoding: "utf8" });
    if (version.status !== 0) continue;
    const root = /HTTPD_ROOT="([^"]+)"/.exec(version.stdout)?.[1];
    if (root === undefined) continue;
    const builtIn = spawnSync(bin, ["-l"], { encoding: "utf8" }).stdout;
    const moduleFolders = [
      join(root, "modules"),
      join(root, "libexec/apache2"),
      join(root, "libexec"),
      join(root, "lib/apache2/modules"),
      "/usr/lib/apache2/modules",
      "/usr/lib64/httpd/modules",
      "/usr/lib/httpd/modules",
    ];
    const moduleFile = (name: string): string | null =>
      moduleFolders
        .map((folder) => join(folder, `mod_${name}.so`))
        .find((path) => existsSync(path)) ?? null;
    let load = "";
    if (!/\b(?:event|worker|prefork)\.c\b/.test(builtIn)) {
      const mpm = ["event", "worker", "prefork"].find(
        (name) => moduleFile(`mpm_${name}`) !== null,
      );
      // Without a processing module httpd stops before it reports most errors.
      if (mpm === undefined) continue;
      load = `LoadModule mpm_${mpm}_module "${moduleFile(`mpm_${mpm}`)}"\n`;
    }
    const folder = mkdtempSync(join(tmpdir(), "httpd-format-"));
    const base =
      `ServerRoot "${root}"\n${load}ServerName localhost\n` +
      `ErrorLog "${join(folder, "error.log")}"\n` +
      `PidFile "${join(folder, "httpd.pid")}"\n`;
    return { bin, base, folder, moduleFile };
  }
  return null;
}

const server = findServer();

/** What `httpd -t` says about a config: exit code, the values it defined, and its messages. */
function serverResult(found: Server, name: string, body: string): string {
  const file = join(found.folder, `${name}.conf`);
  writeFileSync(file, found.base + body);
  const run = spawnSync(found.bin, ["-t", "-D", "DUMP_RUN_CFG", "-f", file], {
    encoding: "utf8",
  });
  const output = (run.stdout + run.stderr).replaceAll(file, "FILE");
  return `exit ${run.status}\n${output}`;
}

describe.skipIf(server === null)("against a real httpd", () => {
  afterAll(() => {
    if (server) rmSync(server.folder, { recursive: true, force: true });
  });

  /** The values and the exit code tell a kept meaning from a changed one. */
  const cases: [name: string, body: string][] = [
    [
      "nested sections with tabs and trailing spaces",
      "\t<IfDefine !NEVER>  \n\t\tDefine A 1 \t\n<Directory /srv/www>\n\t\t\tOptions None\n</Directory>\n\t</IfDefine>\n",
    ],
    [
      "a quoted string across a continuation",
      '<IfDefine !NEVER>\nDefine A "one\\\n      two"   \n</IfDefine>\n',
    ],
    [
      "a continuation without quotes",
      '<IfDefine !NEVER>\nDefine A one\\\ntwo\n  Define B "x\\\\\n  y"\n</IfDefine>\n',
    ],
    [
      "a backslash followed by a space",
      '<IfDefine !NEVER>\n  Define A "x \\ \n  Define B y\n</IfDefine>\n',
    ],
    [
      "a comment that ends in a backslash",
      "<IfDefine !NEVER>\n  # note \\\n  Define A hidden\n  Define B shown\n</IfDefine>\n",
    ],
    [
      "a blank line after a backslash",
      "Define A x \\\n\n\n\n\n  Define B y   \n\n\n",
    ],
    [
      "a line of spaces after two backslashes",
      "  Define A a\\\\\n \n  Define B b\n",
    ],
    [
      "text after the > of tags",
      "<IfDefine !NEVER> junk\n<Directory /srv/www> Options None\n  Define A 1\n</Directory> # end\n</IfDefine>\n",
    ],
    [
      "CRLF line endings",
      '<IfDefine !NEVER>\r\nDefine A "x \\\r\n   y"  \r\n\tDefine B z\t\r\n</IfDefine>\r\n',
    ],
    ["no final line feed", "<IfDefine !NEVER>\n  Define A 1\n</IfDefine>"],
    ["a final backslash", '  Define A x  \nDefine B "y \\'],
    ["a final backslash and line feed", "  Define A x\n  Define B y \\\n"],
    [
      "a quote that is never closed",
      '<IfDefine !NEVER>\nDefine A "a b   \n</IfDefine>\n',
    ],
    [
      "an unknown directive, which stays an error",
      "<IfDefine !NEVER>\n   NoSuchDirective x  \n</IfDefine>\n",
    ],
    [
      "a skipped section with odd content",
      "<IfDefine NEVER>\n  <Whatever x> \n    Define A hidden  \n  </Whatever>\n</IfDefine>\n  Define B shown\n",
    ],
  ];

  it.each(cases)("%s reads the same after formatting", (name, body) => {
    const found = server!;
    const result = format(body);
    expect(result.refused).toBeUndefined();
    expect(result.changed).toBe(true);
    const slug = name.replaceAll(/[^a-z]+/g, "-");
    expect(serverResult(found, `${slug}-after`, result.text)).toBe(
      serverResult(found, `${slug}-before`, body),
    );
  });

  /** Cases that need a module which not every httpd has. */
  const moduleCases: [name: string, module: string, body: string][] = [
    [
      "a macro",
      "macro",
      '<Macro M $v>\nDefine A $v   \n<IfDefine A>\n\t\tDefine B "1\\\n   2"\n</IfDefine>  \n</Macro>  \n  Use M q  \n',
    ],
    [
      "a <Perl> section",
      "perl",
      '<IfDefine !NEVER>\n<Perl>\n  my $x = "a\n   b";   \n  </Perl>\n   Define A 1\n</IfDefine>\n',
    ],
    [
      "=pod and __END__",
      "perl",
      "  =pod\n  NoSuchDirective here   \n   =cut\n  Define A 1  \n   __END__\n  NoSuchDirective here  \n\n\n",
    ],
    [
      "=back, which starts skipped text as =pod does",
      "perl",
      "  =back\n  NoSuchDirective here   \n   =cut\n  Define A 1  \n",
    ],
  ];

  for (const [name, module, body] of moduleCases) {
    const file = server?.moduleFile(module) ?? null;
    it.skipIf(file === null)(`${name} reads the same after formatting`, () => {
      const found = server!;
      const load = `LoadModule ${module}_module "${file}"\n`;
      const result = format(body);
      expect(result.refused).toBeUndefined();
      expect(result.changed).toBe(true);
      const before = serverResult(found, `${module}-before`, load + body);
      expect(before).toMatch(/^exit 0\n[^]*Define: A=/);
      expect(serverResult(found, `${module}-after`, load + result.text)).toBe(
        before,
      );
    });
  }

  it("gives a result that a wrong formatting would change", () => {
    const found = server!;
    const body = "Define A x \\ \nDefine B y\n";
    const wrong = "Define A x \\\nDefine B y\n";
    expect(serverResult(found, "control-after", wrong)).not.toBe(
      serverResult(found, "control-before", body),
    );
    expect(serverResult(found, "control-defines", "Define A 1\n")).toMatch(
      /^exit 0\n[^]*Define: A=1/,
    );
  });

  it("agrees with httpd where the formatter refuses", () => {
    const found = server!;
    for (const body of ["<Directory /srv/www>\nOptions None\n", "</Files>\n"]) {
      expect(format(body).refused).toBeDefined();
      expect(serverResult(found, "refused", body)).toMatch(/^exit 1\n/);
    }
  });
});

const nested = (depth: number) =>
  "<IfDefine !X>\n".repeat(depth) + "</IfDefine>\n".repeat(depth);

describe("text at the edge of what is formatted", () => {
  it.each(["<IfModule mod_headers.c>", "<IfDefine X>", "<Macro m>"])(
    "refuses a tag without its bracket inside %s",
    (open) => {
      const name = /\w+/.exec(open)![0];
      const text = `${open}\n<FilesMatch "\\.php$"\nHeader unset X-Powered-By\n</FilesMatch>\n</${name}>\n`;
      const result = format(text);
      expect(result.text).toBe(text);
      expect(result.refused).toContain(
        'Line 2: <FilesMatch> directive is missing its closing ">".',
      );
    },
  );

  it("does not refuse a tag whose bracket may come from a variable", () => {
    const result = format("<Directory ${REST}\nOptions None\n</Directory>\n");
    expect(result.refused).toBeUndefined();
    expect(result.text).toContain("\n    Options None\n");
  });

  it("formats a thousand nested sections and refuses more", () => {
    const most = format(nested(1000));
    expect(most.refused).toBeUndefined();
    expect(most.text).toContain(`\n${" ".repeat(4 * 999)}<IfDefine !X>\n`);
    const deeper = format(nested(1001));
    expect(deeper.changed).toBe(false);
    expect(deeper.refused).toContain(
      "Line 1001: the sections are nested more than 1000 levels deep",
    );
  });

  it("refuses very deep nesting at once, and does not crash", () => {
    const text = nested(30_000);
    const started = cpuMs();
    expect(format(text).refused).toContain("levels deep");
    expect(cpuMs() - started).toBeLessThan(2000);
  });

  it("reads a statement of very many joined lines in little time", () => {
    const text = `${"a\\\n".repeat(300_000)}\n`;
    const started = cpuMs();
    expect(format(text).refused).toBeUndefined();
    expect(cpuMs() - started).toBeLessThan(2000);
  });
});
