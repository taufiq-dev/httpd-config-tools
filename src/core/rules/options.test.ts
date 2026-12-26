/**
 * What the fixture files cannot show for the rules of `options.ts`: the
 * exact place of a finding, its words, what each fix does to the text, how
 * serious a finding is in a piece of a configuration, and when a rule must
 * keep quiet.
 */
import { describe, expect, it } from "vitest";
import { conf } from "../analysis/test-support.ts";
import type { Position } from "../ast.ts";
import type { Diagnostic } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";
import { rules } from "./options.ts";

const INVALID = "invalid-options";
const SSI = "includes-filter-without-options";
const SYMLINKS = "rewrite-without-followsymlinks";
const REGEX = "allowoverride-in-regex-section";
const UNSET = "allowoverride-unset";

/** The findings of one rule on a text that stands for a whole configuration with every module loaded. */
function run(
  id: string,
  text: string,
  options: LintOptions = {},
): Diagnostic[] {
  const result = lint(text, {
    wholeConfig: true,
    assumeModulesLoaded: true,
    ...options,
  });
  expect(result.failures).toEqual([]);
  return result.diagnostics.filter((diagnostic) => diagnostic.rule === id);
}

/** The only finding of a rule; fails when there is none or more than one. */
function only(id: string, text: string, options: LintOptions = {}): Diagnostic {
  const found = run(id, text, options);
  expect(found).toHaveLength(1);
  return found[0]!;
}

/** A filter line at server level, and a `<Directory>` with the given lines. */
const withDirectory = (...lines: string[]): string =>
  conf(
    "AddOutputFilter INCLUDES .shtml",
    '<Directory "/srv/www">',
    ...lines,
    "</Directory>",
  );

/** The text a finding underlines. */
const underlined = (text: string, diagnostic: Diagnostic): string =>
  text.slice(diagnostic.range.start.offset, diagnostic.range.end.offset);

function positionAt(text: string, offset: number): Position {
  const before = text.slice(0, offset);
  return {
    line: before.split("\n").length - 1,
    character: offset - (before.lastIndexOf("\n") + 1),
    offset,
  };
}

/**
 * The text after the first fix of a finding. Each edit must give its place
 * by line and character as well as by offset, because editors use those.
 */
function applyFix(text: string, diagnostic: Diagnostic): string {
  const fix = diagnostic.fixes?.[0];
  if (!fix) throw new Error("the finding has no fix");
  let result = text;
  const edits = fix.edits.toSorted(
    (a, b) => b.range.start.offset - a.range.start.offset,
  );
  for (const edit of edits) {
    expect(edit.range.start).toEqual(positionAt(text, edit.range.start.offset));
    expect(edit.range.end).toEqual(positionAt(text, edit.range.end.offset));
    result =
      result.slice(0, edit.range.start.offset) +
      edit.newText +
      result.slice(edit.range.end.offset);
  }
  return result;
}

describe("the rules of this group", () => {
  it("are the five rules about Options and AllowOverride", () => {
    expect(rules.map((rule) => rule.meta.id)).toEqual([
      INVALID,
      SSI,
      SYMLINKS,
      REGEX,
      UNSET,
    ]);
  });

  it("each point at a page of the Apache manual", () => {
    for (const rule of rules) {
      expect(rule.meta.url).toMatch(
        /^https:\/\/httpd\.apache\.org\/docs\/2\.4\//,
      );
    }
  });
});

describe("invalid-options", () => {
  it("underlines the word that breaks the form of the line", () => {
    const text = conf("Options -Indexes FollowSymLinks");
    const found = only(INVALID, text);
    expect(found.severity).toBe("error");
    expect(underlined(text, found)).toBe("FollowSymLinks");
    expect(found.message).toBe(
      'The words of an Options line must all start with "+" or "-", or none of them may, and "FollowSymLinks" breaks that. The server refuses to start. Words with a sign change what is inherited, words without one replace it, so choose one form for the line.',
    );
    // Whether to add the sign or to take the other one away is for the writer to say.
    expect(found.fixes).toBeUndefined();
  });

  it("repairs a slip of one letter, and only offers a guess for two", () => {
    const text = conf("Options +FollowSymlink -Indexes");
    const found = only(INVALID, text);
    expect(found.fixes![0]!.applicability).toBe("safe");
    const fixed = applyFix(text, found);
    expect(fixed).toBe(conf("Options +FollowSymLinks -Indexes"));
    expect(run(INVALID, fixed)).toEqual([]);
    const two = only(INVALID, conf("Options Index"));
    expect(two.message).toContain('Write "Indexes".');
    expect(two.fixes![0]!.applicability).toBe("manual");
  });

  it("puts spaces in place of commas", () => {
    const text = conf("Options Indexes,FollowSymLinks");
    const found = only(INVALID, text);
    expect(found.fixes![0]!.applicability).toBe("safe");
    expect(applyFix(text, found)).toBe(conf("Options Indexes FollowSymLinks"));
  });

  it("offers no fix that leaves a line the server still refuses", () => {
    const commas = only(INVALID, conf("Options Indexes,+FollowSymLinks"));
    expect(commas.fixes).toBeUndefined();
    expect(commas.message).toContain(
      'Put spaces between the words, and start all of them with "+" or "-", or none.',
    );
    const slip = only(INVALID, conf("Options FollowSymlink -Indexes"));
    expect(slip.fixes).toBeUndefined();
  });

  it.each([
    ["Options Indexes None", "None is only allowed as the first word"],
    ["Options All All", "All is only allowed as the first word"],
    ["Options +None", 'None and All take no "+" or "-"'],
    ["Options +Non", '"Non" is not an option.'],
    ["Options +", '"+" names no option.'],
    ["Options Everything", "The options are All, ExecCGI, "],
  ])("%s: %s", (line, words) => {
    const found = only(INVALID, conf(line));
    expect(found.message).toContain(words);
    expect(found.fixes).toBeUndefined();
  });

  it("says what happens in a .htaccess file", () => {
    const text = conf("Options -Indexes FollowSymLinks");
    expect(only(INVALID, text, { fileKind: "htaccess" }).message).toContain(
      "Every request for this folder fails with an error 500.",
    );
  });

  it("is a warning in a block the server may skip", () => {
    const text = conf("<IfDefine LIST>", "    Options -All", "</IfDefine>");
    expect(only(INVALID, text).severity).toBe("warning");
  });

  it.each([
    "Options {{options}} Indexes",
    "Options +Indexes ${MORE}",
    "Options None -Indexes",
    "Options",
  ])("says nothing about %s", (line) => {
    expect(run(INVALID, conf(line))).toEqual([]);
  });
});

describe("includes-filter-without-options", () => {
  const plain = conf(
    '<Directory "/srv/www/app">',
    "    Options +FollowSymLinks -Indexes",
    "    SetOutputFilter INCLUDES",
    "</Directory>",
  );

  it("says what the server does and what to add", () => {
    const found = only(SSI, plain);
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      "The INCLUDES filter needs Options Includes or IncludesNOEXEC, and neither is on here, so the server sends the pages with their SSI tags unparsed (AH01374). " +
        'Add "Options +IncludesNOEXEC".',
    );
  });

  it("underlines the filter name, also inside a list", () => {
    expect(underlined(plain, only(SSI, plain))).toBe("INCLUDES");
    const list = conf("AddOutputFilter DEFLATE;includes .shtml");
    const found = only(SSI, list);
    expect(underlined(list, found)).toBe("includes");
    expect(found.message).toContain("The includes filter needs");
  });

  it("underlines the handler name and the XBitHack value", () => {
    const handler = conf("AddHandler server-parsed .shtml");
    expect(underlined(handler, only(SSI, handler))).toBe("server-parsed");
    expect(only(SSI, handler).message).toContain(
      "The server-parsed handler needs",
    );
    const xbit = conf("XBitHack full");
    expect(underlined(xbit, only(SSI, xbit))).toBe("full");
    expect(only(SSI, xbit).message).toContain("XBitHack full needs");
  });

  it("finds AddOutputFilterByType and SetHandler too", () => {
    expect(
      run(SSI, conf("AddOutputFilterByType INCLUDES text/html")),
    ).toHaveLength(1);
    expect(run(SSI, conf("SetHandler server-parsed"))).toHaveLength(1);
  });

  it("leaves other filters, other handlers and XBitHack off alone", () => {
    const text = conf(
      "SetOutputFilter DEFLATE",
      "AddHandler cgi-script .cgi",
      "XBitHack off",
    );
    expect(run(SSI, text)).toEqual([]);
  });

  describe("the fix", () => {
    it("adds the option after the last Options line of the section", () => {
      const found = only(SSI, plain);
      expect(found.fixes?.map((fix) => fix.title)).toEqual([
        'Add "Options +IncludesNOEXEC" to allow server-side includes here',
      ]);
      const fixed = applyFix(plain, found);
      expect(fixed).toBe(
        conf(
          '<Directory "/srv/www/app">',
          "    Options +FollowSymLinks -Indexes",
          "    Options +IncludesNOEXEC",
          "    SetOutputFilter INCLUDES",
          "</Directory>",
        ),
      );
      expect(run(SSI, fixed)).toEqual([]);
    });

    it("works after a line that sets the options without a sign", () => {
      const text = conf(
        '<Directory "/srv/www/app">',
        "\tAddOutputFilter INCLUDES .shtml",
        "\tOptions Indexes",
        "</Directory>",
      );
      const fixed = applyFix(text, only(SSI, text));
      expect(fixed).toBe(
        conf(
          '<Directory "/srv/www/app">',
          "\tAddOutputFilter INCLUDES .shtml",
          "\tOptions Indexes",
          "\tOptions +IncludesNOEXEC",
          "</Directory>",
        ),
      );
      expect(run(SSI, fixed)).toEqual([]);
    });

    it("goes before the line when the section has no Options line", () => {
      const text = conf(
        "<VirtualHost *:80>",
        "    ServerName www.example.com",
        "    AddOutputFilter INCLUDES .shtml",
        "</VirtualHost>",
      );
      const fixed = applyFix(text, only(SSI, text));
      expect(fixed).toBe(
        conf(
          "<VirtualHost *:80>",
          "    ServerName www.example.com",
          "    Options +IncludesNOEXEC",
          "    AddOutputFilter INCLUDES .shtml",
          "</VirtualHost>",
        ),
      );
      expect(run(SSI, fixed)).toEqual([]);
    });

    it("keeps Windows line endings", () => {
      const text = "Options -Indexes\r\nSetOutputFilter INCLUDES\r\n";
      expect(applyFix(text, only(SSI, text))).toBe(
        "Options -Indexes\r\nOptions +IncludesNOEXEC\r\nSetOutputFilter INCLUDES\r\n",
      );
    });

    it("copes with a last line that has no line end", () => {
      const text = "SetOutputFilter INCLUDES\nOptions -Indexes";
      expect(applyFix(text, only(SSI, text))).toBe(
        "SetOutputFilter INCLUDES\nOptions -Indexes\nOptions +IncludesNOEXEC",
      );
    });

    it("is not offered when the last Options line sits in a block of its own", () => {
      const text = conf(
        '<Directory "/srv/www/app">',
        "    <IfDefine LISTING>",
        "        Options +Indexes",
        "    </IfDefine>",
        "    SetOutputFilter INCLUDES",
        "</Directory>",
      );
      // While the block may be skipped, the options in effect are not known at all.
      expect(run(SSI, text)).toEqual([]);
      const found = only(SSI, text, { knownDefines: ["LISTING"] });
      expect(found.fixes).toBeUndefined();
    });

    it("is offered inside the block that holds both lines", () => {
      const text = conf(
        "<IfDefine SSI>",
        "    Options -Indexes",
        "    SetOutputFilter INCLUDES",
        "</IfDefine>",
      );
      const found = only(SSI, text, { knownDefines: ["SSI"] });
      expect(applyFix(text, found)).toBe(
        conf(
          "<IfDefine SSI>",
          "    Options -Indexes",
          "    Options +IncludesNOEXEC",
          "    SetOutputFilter INCLUDES",
          "</IfDefine>",
        ),
      );
    });

    it("is not offered in a .htaccess file, where Options may be refused", () => {
      const text = conf("Options Indexes", "AddOutputFilter INCLUDES .shtml");
      const found = only(SSI, text, {
        fileKind: "htaccess",
        wholeConfig: undefined,
      });
      expect(found.severity).toBe("warning");
      expect(found.fixes).toBeUndefined();
    });

    it("is not offered for a line continued over two lines", () => {
      const text = conf("AddOutputFilter INCLUDES \\", "    .shtml");
      expect(only(SSI, text).fixes).toBeUndefined();
    });
  });

  describe("in a piece of a configuration", () => {
    const fragment: LintOptions = { wholeConfig: false };

    it("is information when no line sets Options without a sign", () => {
      const found = only(SSI, plain, fragment);
      expect(found.severity).toBe("information");
      expect(found.message).toBe(
        "The INCLUDES filter needs Options Includes or IncludesNOEXEC, and this file switches neither on. " +
          "Unless another file does, the server sends the pages with their SSI tags unparsed (AH01374).",
      );
    });

    it("leaves a ready-made mapping of an extension alone", () => {
      const mapping = conf(
        "<IfModule mod_include.c>",
        "    AddOutputFilter INCLUDES .shtml",
        "</IfModule>",
      );
      const main = conf(
        "ServerRoot /etc/httpd",
        "Include conf.modules.d/*.conf",
        '<Directory "/var/www/html">',
        "    Options Indexes FollowSymLinks",
        "    AllowOverride None",
        "</Directory>",
        "AddOutputFilter INCLUDES .shtml",
      );
      const host = conf(
        "<VirtualHost *:80>",
        "    AddHandler server-parsed .shtml",
        "</VirtualHost>",
      );
      expect(run(SSI, mapping, fragment)).toEqual([]);
      expect(run(SSI, main, { wholeConfig: undefined })).toEqual([]);
      expect(run(SSI, host, fragment)).toEqual([]);
      // With the whole configuration known, nothing switches the option on.
      for (const text of [mapping, main, host]) {
        expect(only(SSI, text).severity).toBe("warning");
      }
    });

    it("still speaks of a mapping where somebody wrote it for a site", () => {
      const directory = conf(
        '<Directory "/srv/www/app">',
        "    AddOutputFilter INCLUDES .shtml",
        "</Directory>",
      );
      const host = conf(
        "<VirtualHost *:80>",
        "    AddOutputFilter INCLUDES .shtml",
        '    <Directory "/srv/www/app">',
        "        Options +Indexes",
        "    </Directory>",
        "</VirtualHost>",
      );
      for (const text of [directory, host]) {
        expect(only(SSI, text, fragment).severity).toBe("information");
      }
      // The option is taken away in this very file.
      const taken = conf(
        "Options -Includes",
        "AddOutputFilter INCLUDES .shtml",
      );
      expect(only(SSI, taken, fragment).severity).toBe("warning");
    });

    it("stays a warning below a line that sets Options without a sign", () => {
      const text = conf(
        '<Directory "/srv/www/app">',
        "    Options Indexes",
        "    SetOutputFilter INCLUDES",
        "</Directory>",
      );
      expect(only(SSI, text, fragment).severity).toBe("warning");
    });

    it("takes a file with only a Listen line for a piece", () => {
      const text = conf("Listen 443", "SetOutputFilter INCLUDES");
      const found = only(SSI, text, { wholeConfig: undefined });
      expect(found.severity).toBe("information");
    });

    it("takes a file with a ServerRoot line and no Include for the whole", () => {
      const text = conf(
        'ServerRoot "/usr/local/apache2"',
        "SetOutputFilter INCLUDES",
      );
      const found = only(SSI, text, { wholeConfig: undefined });
      expect(found.severity).toBe("warning");
    });
  });

  it("is information where a .htaccess file may switch the option on", () => {
    for (const allow of ["All", "Options", "Options=IncludesNOEXEC,Indexes"]) {
      const text = conf(
        '<Directory "/srv/www/app">',
        `    AllowOverride ${allow}`,
        "    SetOutputFilter INCLUDES",
        "</Directory>",
      );
      const found = only(SSI, text);
      expect(found.severity).toBe("information");
      expect(found.message).toContain(
        "Unless a .htaccess file switches one on,",
      );
    }
  });

  it("stays a warning where .htaccess files may not change that option", () => {
    for (const allow of ["None", "FileInfo", "Options=Indexes"]) {
      const text = conf(
        '<Directory "/srv/www/app">',
        `    AllowOverride ${allow}`,
        "    SetOutputFilter INCLUDES",
        "</Directory>",
      );
      expect(only(SSI, text).severity).toBe("warning");
    }
  });

  describe("for a line outside <Directory>, which applies wherever the files are", () => {
    it("is information when a .htaccess file of some directory may switch the option on", () => {
      for (const allow of ["All", "Options", "Options=Includes"]) {
        const found = only(SSI, withDirectory(`    AllowOverride ${allow}`));
        expect(found.severity).toBe("information");
        expect(found.message).toContain(
          "Unless a .htaccess file switches one on,",
        );
      }
    });

    it("stays a warning when no directory lets .htaccess files change the option", () => {
      for (const allow of ["None", "FileInfo", "Options=Indexes"]) {
        const found = only(SSI, withDirectory(`    AllowOverride ${allow}`));
        expect(found.severity).toBe("warning");
      }
    });

    it("looks at a <Location> line the same way", () => {
      const text = conf(
        '<Location "/docs">',
        "    SetOutputFilter INCLUDES",
        "</Location>",
        '<Directory "/srv/www">',
        "    AllowOverride Options=IncludesNOEXEC",
        "</Directory>",
      );
      expect(only(SSI, text).severity).toBe("information");
    });

    it("does not count a directory of another virtual host", () => {
      const text = conf(
        "<VirtualHost *:80>",
        "    ServerName a.example.com",
        "    AddOutputFilter INCLUDES .shtml",
        "</VirtualHost>",
        "<VirtualHost *:80>",
        "    ServerName b.example.com",
        '    <Directory "/srv/www/b">',
        "        AllowOverride All",
        "    </Directory>",
        "</VirtualHost>",
      );
      expect(only(SSI, text).severity).toBe("warning");
    });

    it("counts a directory of the main server for a line in a virtual host", () => {
      const text = conf(
        "<VirtualHost *:80>",
        "    ServerName a.example.com",
        "    AddOutputFilter INCLUDES .shtml",
        "</VirtualHost>",
        '<Directory "/srv/www">',
        "    AllowOverride All",
        "</Directory>",
      );
      expect(only(SSI, text).severity).toBe("information");
    });

    it("does not count AllowOverride in a <DirectoryMatch>, which the server ignores", () => {
      const text = conf(
        "AddOutputFilter INCLUDES .shtml",
        '<DirectoryMatch "^/srv/www">',
        "    AllowOverride All",
        "</DirectoryMatch>",
      );
      expect(only(SSI, text).severity).toBe("warning");
    });
  });

  describe("at server level, next to a section that sets Options without a sign", () => {
    // The shape of the sample httpd.conf with its two SSI lines switched on.
    const sample = conf(
      'DocumentRoot "/srv/www/htdocs"',
      '<Directory "/srv/www/htdocs">',
      "    Options Indexes FollowSymLinks",
      "    AllowOverride None",
      "</Directory>",
      "AddType text/html .shtml",
      "AddOutputFilter INCLUDES .shtml",
    );

    it("offers no fix, because a line at server level would not reach the section", () => {
      const found = only(SSI, sample);
      expect(found.severity).toBe("warning");
      expect(found.fixes).toBeUndefined();
    });

    it("says where the option has to go", () => {
      expect(only(SSI, sample).message).toBe(
        "The INCLUDES filter needs Options Includes or IncludesNOEXEC, and neither is on here, so the server sends the pages with their SSI tags unparsed (AH01374). " +
          'A section that sets Options without + or - drops the options set here. Add "Options +IncludesNOEXEC" in each section that serves these files.',
      );
    });

    it("does the same for a line at the level of a virtual host", () => {
      const text = conf(
        "<VirtualHost *:80>",
        "    ServerName www.example.com",
        "    AddOutputFilter INCLUDES .shtml",
        '    <Directory "/srv/www/htdocs">',
        "        Options Indexes",
        "    </Directory>",
        "</VirtualHost>",
      );
      expect(only(SSI, text).fixes).toBeUndefined();
    });

    it("still offers the fix when the section only adds to the options", () => {
      const text = conf(
        "AddOutputFilter INCLUDES .shtml",
        '<Directory "/srv/www/htdocs">',
        "    Options -Indexes",
        "</Directory>",
      );
      const found = only(SSI, text);
      expect(found.message).toContain('Add "Options +IncludesNOEXEC".');
      const fixed = applyFix(text, found);
      expect(fixed).toBe(
        conf(
          "Options +IncludesNOEXEC",
          "AddOutputFilter INCLUDES .shtml",
          '<Directory "/srv/www/htdocs">',
          "    Options -Indexes",
          "</Directory>",
        ),
      );
      expect(run(SSI, fixed)).toEqual([]);
    });

    it("still offers the fix when the section belongs to another virtual host", () => {
      const text = conf(
        "<VirtualHost *:80>",
        "    ServerName a.example.com",
        "    AddOutputFilter INCLUDES .shtml",
        "</VirtualHost>",
        "<VirtualHost *:80>",
        "    ServerName b.example.com",
        '    <Directory "/srv/www/b">',
        "        Options Indexes",
        "    </Directory>",
        "</VirtualHost>",
      );
      expect(only(SSI, text).fixes).toHaveLength(1);
    });

    it("still offers the fix inside the section itself", () => {
      const text = conf(
        '<Directory "/srv/www/htdocs">',
        "    Options Indexes FollowSymLinks",
        "    AddOutputFilter INCLUDES .shtml",
        "</Directory>",
      );
      expect(run(SSI, applyFix(text, only(SSI, text)))).toEqual([]);
    });
  });

  describe("keeps quiet", () => {
    it("when the argument is a template tag or a variable", () => {
      expect(
        run(SSI, conf("SetOutputFilter {{filter}}"), { templates: true }),
      ).toEqual([]);
      expect(run(SSI, conf("SetOutputFilter ${FILTER}"))).toEqual([]);
    });

    it("when an Options word is a template tag", () => {
      const text = conf("Options {{options}}", "SetOutputFilter INCLUDES");
      expect(run(SSI, text, { templates: true })).toEqual([]);
    });

    it("when an Options line stands in a block that may be skipped", () => {
      const text = conf(
        "<IfDefine SSI>",
        "    Options +Includes",
        "</IfDefine>",
        "SetOutputFilter INCLUDES",
      );
      expect(run(SSI, text)).toEqual([]);
    });

    it("inside a macro body", () => {
      const text = conf(
        "<Macro Ssi $dir>",
        "    <Directory $dir>",
        "        SetOutputFilter INCLUDES",
        "    </Directory>",
        "</Macro>",
      );
      expect(run(SSI, text)).toEqual([]);
    });

    it("when mod_include is not loaded, which is another rule's finding", () => {
      const text = conf(
        "LoadModule mime_module modules/mod_mime.so",
        "AddOutputFilter INCLUDES .shtml",
      );
      expect(run(SSI, text, { assumeModulesLoaded: false })).toEqual([]);
      const loaded = conf(
        "LoadModule mime_module modules/mod_mime.so",
        "LoadModule include_module modules/mod_include.so",
        "AddOutputFilter INCLUDES .shtml",
      );
      expect(run(SSI, loaded, { assumeModulesLoaded: false })).toHaveLength(1);
    });

    it("when a section for part of the same files switches the option on", () => {
      const text = conf(
        '<Directory "/srv/www">',
        "    AddOutputFilter INCLUDES .shtml",
        "</Directory>",
        '<Directory "/srv/www/ssi">',
        "    Options +IncludesNOEXEC",
        "</Directory>",
      );
      expect(run(SSI, text)).toEqual([]);
      const elsewhere = conf(
        '<Directory "/srv/www">',
        "    AddOutputFilter INCLUDES .shtml",
        "</Directory>",
        '<Directory "/srv/other">',
        "    Options +IncludesNOEXEC",
        "</Directory>",
      );
      expect(run(SSI, elsewhere)).toHaveLength(1);
    });

    it("when a <Location> may switch the option on for the same requests", () => {
      const text = conf(
        '<Directory "/srv/www">',
        "    AddOutputFilter INCLUDES .shtml",
        "</Directory>",
        '<Location "/docs">',
        "    Options +Includes",
        "</Location>",
      );
      expect(run(SSI, text)).toEqual([]);
    });

    it("when a virtual host switches the option on for a line of the main server", () => {
      const text = conf(
        "AddOutputFilter INCLUDES .shtml",
        "<VirtualHost *:80>",
        "    ServerName www.example.com",
        "    Options +IncludesNOEXEC",
        "</VirtualHost>",
      );
      expect(run(SSI, text)).toEqual([]);
    });

    it("when a wildcard <Directory> with Options may cover the same directory", () => {
      const text = conf(
        '<Directory "/home/*/public_html">',
        "    Options +Includes",
        "</Directory>",
        '<Directory "/home/alice/public_html">',
        "    AddOutputFilter INCLUDES .shtml",
        "</Directory>",
      );
      expect(run(SSI, text)).toEqual([]);
    });

    it("when a macro that is used for the place brings the option", () => {
      const text = conf(
        "<Macro Ssi>",
        "    Options +IncludesNOEXEC",
        "</Macro>",
        '<Directory "/srv/www/app">',
        "    Options Indexes",
        "    Use Ssi",
        "    SetOutputFilter INCLUDES",
        "</Directory>",
      );
      expect(run(SSI, text)).toEqual([]);
      // The same macro used for another directory does not help this one.
      const elsewhere =
        text.replace("    Use Ssi\n", "") +
        conf('<Directory "/srv/www/other">', "    Use Ssi", "</Directory>");
      expect(run(SSI, elsewhere)).toHaveLength(1);
      // A macro with another Options word does not help either.
      const other = text.replace("+IncludesNOEXEC", "+Indexes");
      expect(run(SSI, other)).toHaveLength(1);
    });

    it("when a macro of another file is used for the place", () => {
      const text = conf(
        '<Directory "/srv/www/app">',
        "    Options Indexes",
        "    Use Ssi",
        "    SetOutputFilter INCLUDES",
        "</Directory>",
      );
      expect(run(SSI, text)).toEqual([]);
    });

    it("in a .htaccess file that does not set Options itself", () => {
      const text = conf("AddOutputFilter INCLUDES .shtml");
      expect(
        run(SSI, text, { fileKind: "htaccess", wholeConfig: undefined }),
      ).toEqual([]);
    });
  });

  it("reports a .htaccess file that takes the option away itself", () => {
    const text = conf("Options -Includes", "AddOutputFilter INCLUDES .shtml");
    const found = only(SSI, text, {
      fileKind: "htaccess",
      wholeConfig: undefined,
    });
    // No other file can give it back, so this is no "unless another file" finding.
    expect(found.severity).toBe("warning");
    expect(found.message).toContain("and neither is on here, so the server");
    expect(found.fixes).toBeUndefined();
  });

  it("is a warning in a piece that takes the option away itself", () => {
    const text = conf(
      '<Directory "/srv/www/app">',
      "    Options -IncludesNOEXEC",
      "    SetOutputFilter INCLUDES",
      "</Directory>",
    );
    expect(only(SSI, text, { wholeConfig: false }).severity).toBe("warning");
  });

  it("marks its fix as one a person has to decide on", () => {
    const fixes = only(SSI, plain).fixes ?? [];
    expect(fixes.map((fix) => fix.applicability)).toEqual(["manual"]);
  });

  it("underlines the filter name in a quoted list and on a continued line", () => {
    const text = conf(
      '<Directory "/srv/www/app">',
      "    Options Indexes",
      '    SetOutputFilter "DEFLATE;INCLUDES"',
      "</Directory>",
    );
    expect(underlined(text, only(SSI, text))).toBe("INCLUDES");
    const continued = text.replace(
      '"DEFLATE;INCLUDES"',
      "DEFLATE;\\\nINCLUDES",
    );
    expect(underlined(continued, only(SSI, continued))).toBe("INCLUDES");
  });

  it("is not fooled by a virtual host when the section sets Options itself", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "    Options Indexes",
      "    AddOutputFilter INCLUDES .shtml",
      "</Directory>",
      "<VirtualHost *:80>",
      "    ServerName www.example.com",
      "    Options +IncludesNOEXEC",
      "</VirtualHost>",
    );
    expect(underlined(text, only(SSI, text))).toBe("INCLUDES");
  });

  it("follows the merge order: a later absolute line in the section wins", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "    Options +Includes",
      "    Options Indexes",
      "    AddOutputFilter INCLUDES .shtml",
      "</Directory>",
    );
    expect(run(SSI, text)).toHaveLength(1);
    const other = conf(
      '<Directory "/srv/www">',
      "    Options Indexes",
      "    Options +Includes",
      "    AddOutputFilter INCLUDES .shtml",
      "</Directory>",
    );
    expect(run(SSI, other)).toEqual([]);
  });

  it("can be switched off or given another severity", () => {
    expect(run(SSI, plain, { rules: { [SSI]: "off" } })).toEqual([]);
    expect(only(SSI, plain, { rules: { [SSI]: "error" } }).severity).toBe(
      "error",
    );
  });

  it("can be silenced with a comment", () => {
    const text = conf(
      `# httpd-lint: disable-next-line ${SSI}`,
      "SetOutputFilter INCLUDES",
    );
    expect(run(SSI, text)).toEqual([]);
  });
});

describe("rewrite-without-followsymlinks", () => {
  const plain = conf(
    '<Directory "/srv/www/app">',
    "    Options Indexes",
    "    RewriteEngine On",
    "    RewriteRule ^old$ new [L]",
    "</Directory>",
  );

  it("says what the server does and what to add", () => {
    const found = only(SYMLINKS, plain);
    expect(found.severity).toBe("error");
    expect(found.message).toBe(
      'mod_rewrite is on for "/srv/www/app", where Options has neither FollowSymLinks nor SymLinksIfOwnerMatch, so the server answers every request there with 403 (AH00670). ' +
        'Add "Options +FollowSymLinks".',
    );
  });

  it("underlines the Options line that replaces the inherited options", () => {
    expect(underlined(plain, only(SYMLINKS, plain))).toBe("Options Indexes");
  });

  it("underlines the word that takes the option away", () => {
    const text = conf(
      '<Directory "/srv/www/app">',
      "    Options +Indexes -FollowSymLinks",
      "    RewriteEngine On",
      "</Directory>",
    );
    expect(underlined(text, only(SYMLINKS, text))).toBe("-FollowSymLinks");
  });

  it("underlines the first rewrite line when the loss is inherited", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "    Options -FollowSymLinks",
      "</Directory>",
      '<Directory "/srv/www/app">',
      "    RewriteEngine On",
      "    RewriteRule ^old$ new [L]",
      "</Directory>",
    );
    const found = only(SYMLINKS, text);
    expect(underlined(text, found)).toBe("RewriteEngine");
    expect(found.range.start.line).toBe(4);
  });

  it("names the section whose rules a child inherits", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "    RewriteEngine On",
      "    RewriteRule ^old$ new [L]",
      "</Directory>",
      '<Directory "/srv/www/uploads">',
      "    Options None",
      "</Directory>",
    );
    const found = only(SYMLINKS, text);
    expect(underlined(text, found)).toBe("Options None");
    expect(found.message).toBe(
      'The rewrite rules of <Directory "/srv/www"> also apply to "/srv/www/uploads", where Options has neither FollowSymLinks nor SymLinksIfOwnerMatch, so the server answers every request there with 403 (AH00670). ' +
        'Add "Options +FollowSymLinks".',
    );
  });

  it("reports a subtree once, at the section that causes it", () => {
    const text = conf(
      '<Directory "/srv/www">',
      "    Options None",
      "    RewriteEngine On",
      "</Directory>",
      '<Directory "/srv/www/app">',
      "    Options +Indexes",
      "    Require all granted",
      "</Directory>",
    );
    expect(only(SYMLINKS, text).range.start.line).toBe(1);
  });

  describe("the fix", () => {
    it("adds the option after the last Options line of the section", () => {
      const found = only(SYMLINKS, plain);
      expect(found.fixes?.map((fix) => fix.title)).toEqual([
        'Add "Options +FollowSymLinks" to this section',
      ]);
      const fixed = applyFix(plain, found);
      expect(fixed).toBe(
        conf(
          '<Directory "/srv/www/app">',
          "    Options Indexes",
          "    Options +FollowSymLinks",
          "    RewriteEngine On",
          "    RewriteRule ^old$ new [L]",
          "</Directory>",
        ),
      );
      expect(run(SYMLINKS, fixed)).toEqual([]);
    });

    it("goes before the first rewrite line when the section has no Options line", () => {
      const text = conf(
        "Options -FollowSymLinks",
        '<Directory "/srv/www/app">',
        "    Require all granted",
        "    RewriteEngine On",
        "</Directory>",
      );
      const fixed = applyFix(text, only(SYMLINKS, text));
      expect(fixed).toBe(
        conf(
          "Options -FollowSymLinks",
          '<Directory "/srv/www/app">',
          "    Require all granted",
          "    Options +FollowSymLinks",
          "    RewriteEngine On",
          "</Directory>",
        ),
      );
      expect(run(SYMLINKS, fixed)).toEqual([]);
    });
  });

  describe("how serious it is", () => {
    it("is a warning in a piece of a configuration that sets Options itself", () => {
      expect(only(SYMLINKS, plain, { wholeConfig: false }).severity).toBe(
        "warning",
      );
    });

    it("is information in a piece that only takes an option away", () => {
      const text = conf(
        '<Directory "/srv/www/app">',
        "    Options -FollowSymLinks",
        "    RewriteEngine On",
        "</Directory>",
      );
      const found = only(SYMLINKS, text, { wholeConfig: false });
      expect(found.severity).toBe("information");
      expect(found.message).toBe(
        'mod_rewrite is on for "/srv/www/app", where Options has neither FollowSymLinks nor SymLinksIfOwnerMatch as far as this file shows. ' +
          "Unless another file switches one on, the server answers every request there with 403 (AH00670).",
      );
      expect(only(SYMLINKS, text).severity).toBe("error");
    });

    it("is information where a .htaccess file may switch the option on", () => {
      const text = conf(
        '<Directory "/srv/www/app">',
        "    AllowOverride Options=FollowSymLinks",
        "    Options Indexes",
        "    RewriteEngine On",
        "</Directory>",
      );
      const found = only(SYMLINKS, text);
      expect(found.severity).toBe("information");
      expect(found.message).toContain(
        "Unless a .htaccess file switches one on,",
      );
    });

    it("is a warning when the rewrite lines stand in a block that may be skipped", () => {
      const text = conf(
        '<Directory "/srv/www/app">',
        "    Options None",
        "    <IfDefine REWRITE>",
        "        RewriteEngine On",
        "    </IfDefine>",
        "</Directory>",
      );
      expect(only(SYMLINKS, text).severity).toBe("warning");
    });
  });

  describe("in a .htaccess file", () => {
    const htaccess: LintOptions = {
      fileKind: "htaccess",
      wholeConfig: undefined,
    };

    it("is a warning without a fix when the file sets Options itself", () => {
      const text = conf(
        "Options Indexes",
        "RewriteEngine On",
        "RewriteRule ^old$ new [L]",
      );
      const found = only(SYMLINKS, text, htaccess);
      expect(found.severity).toBe("warning");
      expect(found.fixes).toBeUndefined();
      expect(underlined(text, found)).toBe("Options Indexes");
      expect(found.message).toContain("mod_rewrite is on for this directory");
    });

    it("keeps quiet when the Options come from the server configuration", () => {
      const text = conf(
        "Options -Indexes",
        "RewriteEngine On",
        "RewriteRule ^old$ new [L]",
      );
      expect(run(SYMLINKS, text, htaccess)).toEqual([]);
      // One of the two options may still come from there.
      const oneLeft = text.replace("-Indexes", "-FollowSymLinks");
      expect(run(SYMLINKS, oneLeft, htaccess)).toEqual([]);
    });

    it("reports a file that takes both options away, whatever the server configuration says", () => {
      const text = conf(
        "Options -FollowSymLinks -SymLinksIfOwnerMatch",
        "RewriteEngine On",
        "RewriteRule ^old$ new [L]",
      );
      const found = only(SYMLINKS, text, htaccess);
      expect(found.severity).toBe("warning");
      expect(underlined(text, found)).toBe("-SymLinksIfOwnerMatch");
      expect(found.message).toContain(
        "so the server answers every request there with 403 (AH00670)",
      );
    });

    it("lets a <Files> or <If> of the file give the option back", () => {
      const lines = [
        "Options Indexes",
        "RewriteEngine On",
        "RewriteRule ^old$ new [L]",
      ];
      const withIf = conf(
        ...lines,
        '<If "true">',
        "    Options +FollowSymLinks",
        "</If>",
      );
      expect(run(SYMLINKS, withIf, htaccess)).toEqual([]);
      const withFiles = conf(
        ...lines,
        '<Files "*.php">',
        "    Options +FollowSymLinks",
        "</Files>",
      );
      expect(only(SYMLINKS, withFiles, htaccess).message).toContain(
        'every request that <Files "*.php"> on line 4 does not cover',
      );
    });

    it("keeps quiet when the file does not switch the engine on", () => {
      const text = conf("Options Indexes", "RewriteRule ^old$ new [L]");
      expect(run(SYMLINKS, text, htaccess)).toEqual([]);
    });
  });

  describe("keeps quiet", () => {
    it("when the nearest RewriteEngine says off", () => {
      const text = conf(
        "RewriteEngine On",
        "<VirtualHost *:80>",
        "    ServerName www.example.com",
        "    RewriteEngine Off",
        '    <Directory "/srv/www/app">',
        "        Options None",
        "        RewriteRule ^old$ new [L]",
        "    </Directory>",
        "</VirtualHost>",
      );
      expect(run(SYMLINKS, text)).toEqual([]);
      expect(run(SYMLINKS, text.replace("Off", "On"))).toHaveLength(1);
    });

    it("when no RewriteEngine line is in sight", () => {
      const text = conf(
        '<Directory "/srv/www/app">',
        "    Options None",
        "    RewriteRule ^old$ new [L]",
        "</Directory>",
      );
      expect(run(SYMLINKS, text)).toEqual([]);
    });

    it("when the RewriteEngine value is a template tag or a variable", () => {
      const text = conf(
        '<Directory "/srv/www/app">',
        "    Options None",
        "    RewriteEngine {{engine}}",
        "</Directory>",
      );
      expect(run(SYMLINKS, text, { templates: true })).toEqual([]);
      expect(run(SYMLINKS, text.replace("{{engine}}", "${ENGINE}"))).toEqual(
        [],
      );
    });

    it("when an Options word is a template tag", () => {
      const text = conf(
        '<Directory "/srv/www/app">',
        "    Options {{options}}",
        "    RewriteEngine On",
        "</Directory>",
      );
      expect(run(SYMLINKS, text, { templates: true })).toEqual([]);
    });

    it("for rules at server level", () => {
      const text = conf(
        "Options None",
        "RewriteEngine On",
        "RewriteRule ^/old$ /new [L]",
        "<VirtualHost *:80>",
        "    ServerName www.example.com",
        "    RewriteRule ^/a$ /b [L]",
        "</VirtualHost>",
      );
      expect(run(SYMLINKS, text)).toEqual([]);
    });

    it("for sections that are not a plain <Directory>", () => {
      const text = conf(
        '<DirectoryMatch "^/srv/www/[a-z]+">',
        "    Options None",
        "    RewriteEngine On",
        "</DirectoryMatch>",
        '<Location "/app">',
        "    Options None",
        "    RewriteEngine On",
        "</Location>",
      );
      expect(run(SYMLINKS, text)).toEqual([]);
    });

    it("when a section that is merged later may give the option back", () => {
      const sections = [
        ['<Location "/">', "</Location>"],
        ['<LocationMatch "^/">', "</LocationMatch>"],
        ['<DirectoryMatch "^/srv/www/">', "</DirectoryMatch>"],
        ['<Directory "/srv/*/app">', "</Directory>"],
        ["<If \"%{HTTPS} == 'on'\">", "</If>"],
        ['<Files "*">', "</Files>"],
        ['<FilesMatch ".">', "</FilesMatch>"],
        ['<Files "${NAMES}">', "</Files>"],
      ];
      for (const [open, close] of sections) {
        for (const word of ["+FollowSymLinks", "+SymLinksIfOwnerMatch"]) {
          const text = plain + conf(open!, `    Options ${word}`, close!);
          expect(run(SYMLINKS, text)).toEqual([]);
        }
      }
    });

    it("when an <If> inside the directory gives the option back", () => {
      // Tried on httpd 2.4.67: the rules run and the answer is 200.
      for (const [open, close] of [
        ['<If "true">', "</If>"],
        ['<If "false">\n    </If>\n    <Else>', "</Else>"],
      ]) {
        const text = conf(
          '<Directory "/srv/www/app">',
          "    Options None",
          "    RewriteEngine On",
          "    RewriteRule ^old$ new.html [L]",
          `    ${open}`,
          "        Options +FollowSymLinks",
          `    ${close}`,
          "</Directory>",
        );
        expect(run(SYMLINKS, text)).toEqual([]);
      }
    });

    it("when an <If> of a parent directory gives the option back", () => {
      const text =
        conf(
          '<Directory "/srv/www">',
          '    <If "true">',
          "        Options +SymLinksIfOwnerMatch",
          "    </If>",
          "</Directory>",
        ) + plain;
      expect(run(SYMLINKS, text)).toEqual([]);
    });

    it("when a macro that is used for the place brings the option", () => {
      const text = conf(
        "<Macro Links>",
        "    Options +FollowSymLinks",
        "</Macro>",
        '<Directory "/srv/www/app">',
        "    Options Indexes",
        "    RewriteEngine On",
        "    Use Links",
        "</Directory>",
      );
      expect(run(SYMLINKS, text)).toEqual([]);
      expect(
        run(SYMLINKS, text.replace("+FollowSymLinks", "+Indexes")),
      ).toHaveLength(1);
    });

    it("for a quoted ~, which makes the section match by regular expression", () => {
      const text = conf(
        '<Directory "~" "^/srv/www/app">',
        "    Options None",
        "    RewriteEngine On",
        "</Directory>",
      );
      expect(run(SYMLINKS, text)).toEqual([]);
    });

    it("when a virtual host switches the option on for a section of the main server", () => {
      const text = conf(
        "Options None",
        '<Directory "/srv/www/app">',
        "    RewriteEngine On",
        "</Directory>",
        "<VirtualHost *:80>",
        "    ServerName www.example.com",
        "    Options +FollowSymLinks",
        "</VirtualHost>",
      );
      expect(run(SYMLINKS, text)).toEqual([]);
    });

    it("when mod_rewrite is not loaded", () => {
      const text = "LoadModule mime_module modules/mod_mime.so\n" + plain;
      expect(run(SYMLINKS, text, { assumeModulesLoaded: false })).toEqual([]);
    });

    it("inside a macro body", () => {
      const text = conf(
        "<Macro App $dir>",
        "    <Directory $dir>",
        "        Options None",
        "        RewriteEngine On",
        "    </Directory>",
        "</Macro>",
      );
      expect(run(SYMLINKS, text)).toEqual([]);
    });

    it("when the path of the section is not known", () => {
      const text = conf(
        '<Directory "${APP_DIR}">',
        "    Options None",
        "    RewriteEngine On",
        "</Directory>",
      );
      expect(run(SYMLINKS, text)).toEqual([]);
    });
  });

  describe("is not talked out of a finding", () => {
    it("by a section that gives the option back for a directory below", () => {
      const text =
        plain +
        conf(
          '<Directory "/srv/www/app/sub">',
          "    Options +FollowSymLinks",
          "</Directory>",
        );
      expect(only(SYMLINKS, text).severity).toBe("error");
    });

    it("by a <Files> section, which gives the option back for its file names only", () => {
      // Tried on httpd 2.4.67: /app/old is answered 403, /app/old.html is not.
      const inside = conf(
        '<Directory "/srv/www/app">',
        "    Options None",
        "    RewriteEngine On",
        "    RewriteRule ^old$ new.html [L]",
        '    <Files "*.html">',
        "        Options +FollowSymLinks",
        "    </Files>",
        "</Directory>",
      );
      const found = only(SYMLINKS, inside);
      expect(found.severity).toBe("warning");
      expect(found.message).toBe(
        'mod_rewrite is on for "/srv/www/app", where Options has neither FollowSymLinks nor SymLinksIfOwnerMatch, so the server answers with 403 (AH00670) every request that <Files "*.html"> on line 5 does not cover. ' +
          'Add "Options +FollowSymLinks" to the directory itself.',
      );
      expect(applyFix(inside, found)).toContain(
        "    Options None\n    Options +FollowSymLinks\n",
      );
    });

    it("by a <Files> section outside the directory", () => {
      for (const [open, close] of [
        ['<Files "other.txt">', "</Files>"],
        ['<FilesMatch "\\.php$">', "</FilesMatch>"],
      ]) {
        const text = plain + conf(open!, "    Options +FollowSymLinks", close!);
        const found = only(SYMLINKS, text);
        expect(found.severity).toBe("warning");
        expect(found.message).toContain(
          `every request that ${open} on line 6 does not cover`,
        );
      }
    });

    it("by a <Files> section of a parent directory", () => {
      const text =
        conf(
          '<Directory "/srv/www">',
          '    <Files "*.php">',
          "        Options +FollowSymLinks",
          "    </Files>",
          "</Directory>",
        ) + plain;
      expect(only(SYMLINKS, text).message).toContain(
        'every request that <Files "*.php"> on line 2 does not cover',
      );
    });

    it("by an <If> inside a directory below or beside it", () => {
      for (const path of ["/srv/www/app/sub", "/srv/www/other"]) {
        const text =
          plain +
          conf(
            `<Directory "${path}">`,
            '    <If "true">',
            "        Options +FollowSymLinks",
            "    </If>",
            "</Directory>",
          );
        const found = only(SYMLINKS, text);
        expect(found.severity).toBe("error");
        expect(found.message).toContain("answers every request there");
      }
    });

    it("by a <Location> of another virtual host", () => {
      const text = conf(
        "<VirtualHost *:80>",
        "    ServerName a.example.com",
        '    <Directory "/srv/www/app">',
        "        Options None",
        "        RewriteEngine On",
        "    </Directory>",
        "</VirtualHost>",
        "<VirtualHost *:80>",
        "    ServerName b.example.com",
        '    <Location "/">',
        "        Options +FollowSymLinks",
        "    </Location>",
        "</VirtualHost>",
      );
      expect(only(SYMLINKS, text).severity).toBe("error");
    });

    it("by a section that takes the option away or sets other options", () => {
      for (const options of ["-FollowSymLinks", "+Indexes", "Indexes"]) {
        const text =
          plain +
          conf('<Location "/">', `    Options ${options}`, "</Location>");
        expect(run(SYMLINKS, text)).toHaveLength(1);
      }
    });

    it("by a virtual host, when the section itself sets Options without a sign", () => {
      const text =
        plain +
        conf(
          "<VirtualHost *:80>",
          "    ServerName www.example.com",
          "    Options +FollowSymLinks",
          "</VirtualHost>",
        );
      expect(only(SYMLINKS, text).severity).toBe("error");
    });

    it("by a virtual host, when the section takes away the very option the host adds", () => {
      const text = conf(
        '<Directory "/srv/www/app">',
        "    Options -FollowSymLinks",
        "    RewriteEngine On",
        "</Directory>",
        "<VirtualHost *:80>",
        "    ServerName www.example.com",
        "    Options +FollowSymLinks",
        "</VirtualHost>",
      );
      expect(run(SYMLINKS, text)).toHaveLength(1);
    });
  });

  it("is information where a .htaccess file may switch the option on, by its exact name too", () => {
    const text = conf(
      '<Directory "/srv/www/app">',
      "    Options None",
      "    AllowOverride Options=FollowSymLinks",
      "    RewriteEngine On",
      "</Directory>",
    );
    expect(only(SYMLINKS, text).severity).toBe("information");
  });

  it("is a warning in a piece that takes both options away itself", () => {
    const text = conf(
      '<Directory "/srv/www/app">',
      "    Options -FollowSymLinks -SymLinksIfOwnerMatch",
      "    RewriteEngine On",
      "</Directory>",
    );
    const found = only(SYMLINKS, text, { wholeConfig: false });
    expect(found.severity).toBe("warning");
    expect(found.message).not.toContain("Unless another file");
  });

  it("marks its fix as one a person has to decide on", () => {
    const fixes = only(SYMLINKS, plain).fixes ?? [];
    expect(fixes.map((fix) => fix.applicability)).toEqual(["manual"]);
  });

  it("takes -All and an inherited loss from server level into account", () => {
    const text = conf(
      "Options -All",
      "RewriteEngine On",
      '<Directory "/srv/www/app">',
      "    RewriteBase /app",
      "</Directory>",
    );
    expect(underlined(text, only(SYMLINKS, text))).toBe("RewriteBase");
  });

  it("can be switched off", () => {
    expect(run(SYMLINKS, plain, { rules: { [SYMLINKS]: "off" } })).toEqual([]);
  });
});

describe("allowoverride-in-regex-section", () => {
  it("underlines the directive and names the section", () => {
    const text = conf(
      '<DirectoryMatch "^/srv/www/[^/]+/public">',
      "    AllowOverride All",
      "</DirectoryMatch>",
    );
    const found = only(REGEX, text);
    expect(found.severity).toBe("warning");
    expect(underlined(text, found)).toBe("AllowOverride");
    expect(found.message).toBe(
      "The server ignores AllowOverride in <DirectoryMatch>, because the section matches by regular expression. " +
        "Move the line to a plain <Directory> section.",
    );
    expect(found.fixes).toBeUndefined();
  });

  it("knows the ~ form and uses the names as written", () => {
    const text = conf(
      '<directory ~ "^/srv/www/(a|b)">',
      "    allowoverridelist Header",
      "</directory>",
    );
    expect(only(REGEX, text).message).toContain(
      "The server ignores allowoverridelist in <directory ~>,",
    );
  });

  it("looks through a conditional block", () => {
    const text = conf(
      '<DirectoryMatch "/uploads/">',
      "    <IfModule mod_headers.c>",
      "        AllowOverride None",
      "    </IfModule>",
      "</DirectoryMatch>",
    );
    expect(run(REGEX, text)).toHaveLength(1);
  });

  // The server reads the words after it has taken the quotes away, so "~"
  // is the same word as ~. With a pattern that does not compile, httpd -t
  // says "Regex could not be compiled" for both spellings.
  it("takes a quoted ~ for the regular-expression form, as the server does", () => {
    for (const tilde of ['"~"', "'~'"]) {
      const text = conf(
        `<Directory ${tilde} "^/srv/www/(a|b)">`,
        "    AllowOverride None",
        "</Directory>",
      );
      const found = only(REGEX, text);
      expect(underlined(text, found)).toBe("AllowOverride");
      expect(found.message).toContain(
        "The server ignores AllowOverride in <Directory ~>,",
      );
    }
  });

  it("does not take a path that starts with ~ for the regular-expression form", () => {
    const text = conf(
      '<Directory "~/public_html">',
      "    AllowOverride None",
      "</Directory>",
    );
    expect(run(REGEX, text)).toEqual([]);
  });

  it("keeps quiet for a wildcard path and a nested <Files>", () => {
    const text = conf(
      '<Directory "/home/*/public_html">',
      "    AllowOverride FileInfo",
      "</Directory>",
      '<DirectoryMatch "^/srv">',
      '    <Files "*.html">',
      "        AllowOverride None",
      "    </Files>",
      "</DirectoryMatch>",
    );
    expect(run(REGEX, text)).toEqual([]);
  });

  it("keeps quiet inside a macro body", () => {
    const text = conf(
      "<Macro Site $re>",
      "    <DirectoryMatch $re>",
      "        AllowOverride All",
      "    </DirectoryMatch>",
      "</Macro>",
    );
    expect(run(REGEX, text)).toEqual([]);
  });

  it("can be switched off", () => {
    const text = conf(
      '<DirectoryMatch "/x">',
      "    AllowOverride All",
      "</DirectoryMatch>",
    );
    expect(run(REGEX, text, { rules: { [REGEX]: "off" } })).toEqual([]);
  });
});

describe("allowoverride-unset", () => {
  const plain = conf(
    'DocumentRoot "/srv/www/site"',
    '<Directory "/srv/www/site">',
    "    Require all granted",
    "</Directory>",
  );

  it("underlines the document root and says what to add", () => {
    const found = only(UNSET, plain);
    expect(found.severity).toBe("information");
    expect(underlined(plain, found)).toBe('"/srv/www/site"');
    expect(found.message).toBe(
      'No AllowOverride applies to "/srv/www/site", so the server reads .htaccess files there and answers 500 when one holds a directive. ' +
        'Add "AllowOverride None" in <Directory "/">, or allow what the files need.',
    );
    expect(found.fixes).toBeUndefined();
  });

  it("is silent about a line that the server refuses", () => {
    expect(run(UNSET, conf("DocumentRoot /srv/www/my site"))).toEqual([]);
    expect(run(UNSET, conf("DocumentRoot /srv/www # the site"))).toEqual([]);
  });

  it("reports each document root that is not covered", () => {
    const text = conf(
      'DocumentRoot "/srv/www/main"',
      '<Directory "/srv/www/main">',
      "    AllowOverride None",
      "</Directory>",
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      '    DocumentRoot "/srv/www/a"',
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "    ServerName b.example.com",
      '    DocumentRoot "/srv/www/b"',
      '    <Directory "/srv/www">',
      "        AllowOverride FileInfo",
      "    </Directory>",
      "</VirtualHost>",
    );
    const found = only(UNSET, text);
    expect(underlined(text, found)).toBe('"/srv/www/a"');
  });

  it("accepts a <Directory> of the main server for a virtual host", () => {
    const text = conf(
      '<Directory "/">',
      "    AllowOverride None",
      "</Directory>",
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      '    DocumentRoot "/srv/www/a"',
      "</VirtualHost>",
    );
    expect(run(UNSET, text)).toEqual([]);
  });

  it("does not accept a <Directory> of another virtual host", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      '    <Directory "/">',
      "        AllowOverride None",
      "    </Directory>",
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "    ServerName b.example.com",
      '    DocumentRoot "/srv/www/b"',
      "</VirtualHost>",
    );
    expect(run(UNSET, text)).toHaveLength(1);
  });

  it("resolves a relative path against ServerRoot", () => {
    const text = conf(
      'ServerRoot "/usr/local/apache2/"',
      "DocumentRoot htdocs",
      '<Directory "/usr/local/apache2/htdocs">',
      "    AllowOverride None",
      "</Directory>",
    );
    expect(run(UNSET, text)).toEqual([]);
    const uncovered = text.replace("apache2/htdocs", "apache2/other");
    expect(underlined(uncovered, only(UNSET, uncovered))).toBe("htdocs");
  });

  it("resolves a Define variable in the path", () => {
    const text = conf(
      "Define SITE /srv/www/site",
      "DocumentRoot ${SITE}/public",
      '<Directory "/srv/www/site">',
      "    AllowOverride None",
      "</Directory>",
    );
    expect(run(UNSET, text)).toEqual([]);
    expect(
      run(UNSET, text.replace('"/srv/www/site"', '"/srv/else"')),
    ).toHaveLength(1);
  });

  describe("keeps quiet", () => {
    it("in a piece of a configuration", () => {
      expect(run(UNSET, plain, { wholeConfig: false })).toEqual([]);
    });

    it("in a file that only has a Listen line, which other files include", () => {
      const text = "Listen 443\n" + plain;
      expect(run(UNSET, text, { wholeConfig: undefined })).toEqual([]);
    });

    it("in a main configuration that includes other files", () => {
      const text =
        'ServerRoot "/usr/local/apache2"\nInclude conf/extra/*.conf\n' + plain;
      expect(run(UNSET, text, { wholeConfig: undefined })).toEqual([]);
      const alone = 'ServerRoot "/usr/local/apache2"\n' + plain;
      expect(run(UNSET, alone, { wholeConfig: undefined })).toHaveLength(1);
    });

    it("when the path is not known", () => {
      expect(run(UNSET, conf("DocumentRoot ${UNDEFINED_ROOT}"))).toEqual([]);
      expect(
        run(UNSET, conf('DocumentRoot "{{root}}"'), { templates: true }),
      ).toEqual([]);
      expect(run(UNSET, conf("DocumentRoot htdocs"))).toEqual([]);
      expect(run(UNSET, conf('DocumentRoot "C:/Apache24/htdocs"'))).toEqual([]);
    });

    it("when a wildcard <Directory> with AllowOverride may cover the path", () => {
      const text = conf(
        'DocumentRoot "/srv/www/site"',
        '<Directory "/srv/*/site">',
        "    AllowOverride None",
        "</Directory>",
      );
      expect(run(UNSET, text)).toEqual([]);
    });

    it("when only AllowOverrideList is set, which is a choice too", () => {
      const text = conf(
        'DocumentRoot "/srv/www/site"',
        '<Directory "/srv/www">',
        "    AllowOverrideList Header",
        "</Directory>",
      );
      expect(run(UNSET, text)).toEqual([]);
    });

    it("in a .htaccess file", () => {
      expect(run(UNSET, plain, { fileKind: "htaccess" })).toEqual([]);
    });
  });

  it("does not take a <DirectoryMatch> for an answer", () => {
    const text = conf(
      'DocumentRoot "/srv/www/site"',
      '<DirectoryMatch "^/srv/www">',
      "    AllowOverride None",
      "</DirectoryMatch>",
    );
    expect(run(UNSET, text)).toHaveLength(1);
  });

  it("can be switched off", () => {
    expect(run(UNSET, plain, { rules: { [UNSET]: "off" } })).toEqual([]);
  });
});

describe("rewrite-without-followsymlinks and a module list without mod_rewrite", () => {
  const text = conf(
    "LoadModule mpm_event_module modules/mod_mpm_event.so",
    '<Directory "/srv/www/site">',
    "    Options None",
    "    RewriteEngine On",
    "</Directory>",
  );
  const ids = (options: LintOptions): string[] =>
    lint(text, options).diagnostics.map(({ rule }) => rule);

  it("leaves the lines to module-not-loaded when the list is the whole list", () => {
    const found = ids({ wholeConfig: true });
    expect(found).toContain("module-not-loaded");
    expect(found).not.toContain(SYMLINKS);
  });

  it("reports when nobody says that the module is missing", () => {
    const off = { "module-not-loaded": "off" } as const;
    expect(ids({ wholeConfig: true, rules: off })).toContain(SYMLINKS);
    // The module list of a piece of a configuration says nothing.
    expect(ids({ wholeConfig: false })).toContain(SYMLINKS);
    expect(ids({ wholeConfig: false })).not.toContain("module-not-loaded");
  });
});
