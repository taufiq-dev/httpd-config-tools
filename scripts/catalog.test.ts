import { describe, expect, it } from "vitest";
import {
  checksOnEveryPath,
  pathCheckOf,
  resolveConditions,
  type FunctionText,
} from "./catalog/c-flow.ts";
import {
  handlerChecks,
  obsoleteNotice,
  readCTables,
  scanSource,
  tableItems,
  type CEntry,
} from "./catalog/c-tables.ts";
import {
  conditionsByLine,
  decodeCString,
  evalStringExpression,
  expandMacro,
  matchingBracket,
  readCallArguments,
  readDefines,
  stripComments,
} from "./catalog/c-text.ts";
import {
  buildEntities,
  parseEntityDeclarations,
  unknownEntities,
} from "./catalog/entities.ts";
import {
  allowedPlaces,
  evalFlags,
  FORBIDDEN_BITS,
  forbiddenNames,
  OVERRIDE_BITS,
} from "./catalog/flags.ts";
import { readManual } from "./catalog/manual.ts";
import { OVERRIDES, type Overrides } from "./catalog/overrides.ts";
import { readUpgrading } from "./catalog/upgrading.ts";
import {
  codeSpan,
  inlineMarkdown,
  plainText,
  shortenMarkdown,
  shortenText,
  type LinkContext,
} from "./catalog/markdown.ts";
import {
  buildCatalog,
  isConditional,
  serializeCatalog,
} from "./catalog/merge.ts";
import { apacheLicenseText, noticeText } from "./catalog/notice.ts";
import { fatalProblems } from "./catalog/problems.ts";
import { childNamed, childrenNamed, parseXml, rawText } from "./catalog/xml.ts";

const VERSION_ENT = `<!-- release -->
<!ENTITY httpd.major "2">
<!ENTITY httpd.minor "4">
<!ENTITY httpd.patch "99">

<!ENTITY httpd.docs "2.4">
`;
const entities = buildEntities(VERSION_ENT);
const xml = (text: string) => parseXml(text, "sample.xml", entities);

describe("entities", () => {
  it("reads the declarations of version.ent", () => {
    expect(parseEntityDeclarations(VERSION_ENT)).toEqual({
      "httpd.major": "2",
      "httpd.minor": "4",
      "httpd.patch": "99",
      "httpd.docs": "2.4",
    });
  });

  it("knows the XHTML names the manual uses", () => {
    expect(entities["nbsp"]).toBe("\u00a0");
    expect(entities["mdash"]).toBe("\u2014");
    expect(entities["THORN"]).toBe("\u00de");
    expect(entities["yuml"]).toBe("\u00ff");
    expect(entities["httpd.docs"]).toBe("2.4");
  });

  it("lists the names a text uses that are not known", () => {
    const text =
      "a&nbsp;b &lt; &madeup; &httpd.docs; &also-new; &#222; &madeup;";
    expect(unknownEntities(text, entities)).toEqual(["madeup", "also-new"]);
    expect(unknownEntities("x &amp; y &quot;z&quot;", {})).toEqual([]);
  });

  it("replaces named and numeric entities while parsing", () => {
    const root = xml(
      "<p>a&nbsp;b &mdash; &httpd.docs; &lt;x&gt; &amp; &#222;</p>",
    );
    expect(rawText(root)).toBe("a\u00a0b \u2014 2.4 <x> & \u00de");
  });

  it("stops on an unknown entity and names the file and the entity", () => {
    expect(() => xml("<p>one &madeup; two</p>")).toThrow(
      /sample\.xml.*undefined entity.*&madeup;/s,
    );
  });

  it("stops on XML that is not well formed", () => {
    expect(() => xml("<p><b>open</p>")).toThrow(/XML error in sample\.xml/);
    expect(() => parseXml("", "empty.xml", entities)).toThrow(/empty\.xml/);
  });
});

describe("the XML tree", () => {
  it("keeps elements, attributes and text in order", () => {
    const root = xml(
      '<list kind="x"><item>one</item>text<item>two</item><other/></list>',
    );
    expect(root.name).toBe("list");
    expect(root.attrs).toEqual({ kind: "x" });
    expect(childrenNamed(root, "item").map(rawText)).toEqual(["one", "two"]);
    expect(childNamed(root, "other")?.children).toEqual([]);
    expect(childNamed(root, "missing")).toBeUndefined();
    expect(root.children[1]).toBe("text");
  });

  it("joins text and CDATA that stand side by side", () => {
    const root = xml("<p>a<![CDATA[<b>]]>c</p>");
    expect(root.children).toEqual(["a<b>c"]);
  });
});

describe("plain text", () => {
  it("drops markup and collapses whitespace", () => {
    const node = xml(
      "<description>Sets  the\n   <em>name</em> of the\tserver</description>",
    );
    expect(plainText(node)).toBe("Sets the name of the server");
  });

  it("turns <br/> into the asked line break", () => {
    const node = xml(
      "<syntax>A x<br/><strong>OR</strong>\n<br/>A <var>y</var></syntax>",
    );
    expect(plainText(node, "\n")).toBe("A x\nOR\nA y");
    expect(plainText(node)).toBe("A x OR A y");
  });

  it("gives null for a missing or empty element", () => {
    expect(plainText(undefined)).toBeNull();
    expect(plainText(xml("<default>  \n </default>"))).toBeNull();
  });
});

describe("inline Markdown", () => {
  const links: LinkContext = {
    pageUrl: "https://httpd.apache.org/docs/2.4/mod/core.html",
    directiveUrl: (name, section, module) =>
      name === "Unknown"
        ? undefined
        : `https://example.com/${module ?? "here"}#${name.toLowerCase()}${section ? "-section" : ""}`,
    moduleUrl: (name) =>
      name === "mod_alias" ? "https://example.com/mod_alias.html" : undefined,
  };
  const render = (text: string) => inlineMarkdown(xml(`<p>${text}</p>`), links);

  it("writes code, emphasis and placeholders", () => {
    expect(
      render("Set <code>KeepAlive On</code> for <var>file-path</var>."),
    ).toBe("Set `KeepAlive On` for *file-path*.");
    expect(render("<strong>Never</strong> <em>ever</em>")).toBe(
      "**Never** *ever*",
    );
    expect(render("<code>a `b` c</code>")).toBe("`` a `b` c ``");
    expect(codeSpan("  ")).toBe("");
  });

  it("escapes characters that Markdown would read as markup", () => {
    expect(render("a_b *c* [d] &lt;e&gt; `f`")).toBe(
      "a\\_b \\*c\\* \\[d\\] \\<e> \\`f\\`",
    );
  });

  it("links directives, with brackets around a section", () => {
    expect(render('<directive module="mod_alias">Alias</directive>')).toBe(
      "[`Alias`](https://example.com/mod_alias#alias)",
    );
    expect(render('<directive type="section">Directory</directive>')).toBe(
      "[`<Directory>`](https://example.com/here#directory-section)",
    );
    expect(render("<directive>Unknown</directive>")).toBe("`Unknown`");
  });

  it("accepts a tag whose attributes start on the next line", () => {
    expect(render('<directive\n   module="core">Options</directive>')).toBe(
      "[`Options`](https://example.com/core#options)",
    );
  });

  it("links modules, pages and RFCs", () => {
    expect(
      render("<module>mod_alias</module> and <module>mod_perl</module>"),
    ).toBe("[mod\\_alias](https://example.com/mod_alias.html) and mod\\_perl");
    expect(render('<a href="../expr.html#x">expressions</a>')).toBe(
      "[expressions](https://httpd.apache.org/docs/2.4/expr.html#x)",
    );
    expect(render('<a href="#here">here</a>')).toBe(
      "[here](https://httpd.apache.org/docs/2.4/mod/core.html#here)",
    );
    expect(render('<rfc section="5.1">9110</rfc>')).toBe(
      "[RFC 9110](https://www.rfc-editor.org/rfc/rfc9110#section-5.1)",
    );
  });
});

describe("shortening a summary", () => {
  it("returns a text that fits as it is", () => {
    expect(shortenMarkdown("One. Two.", 20)).toBe("One. Two.");
  });

  it("keeps whole sentences", () => {
    const text = "First sentence here. Second one is longer. Third.";
    expect(shortenMarkdown(text, 30)).toBe("First sentence here.");
    expect(shortenMarkdown(text, 45)).toBe(
      "First sentence here. Second one is longer.",
    );
  });

  it("keeps the first sentence whole when it alone is over the limit", () => {
    const text = "First sentence here. Second one is longer. Third.";
    expect(shortenMarkdown(text, 5)).toBe("First sentence here.");
    // No ellipsis and no cut inside a sentence, whatever the limit.
    for (let limit = 1; limit < text.length; limit++) {
      expect(shortenMarkdown(text, limit)).toMatch(/\.$/);
      expect(text.startsWith(shortenMarkdown(text, limit))).toBe(true);
    }
  });

  it("does not take an abbreviation for the end of a sentence", () => {
    const text =
      "Use a name, e.g. the host name of the machine. More text follows here.";
    expect(shortenMarkdown(text, 50)).toBe(
      "Use a name, e.g. the host name of the machine.",
    );
    expect(
      shortenMarkdown("Use a name (*i.e.* the host name). More follows.", 40),
    ).toBe("Use a name (*i.e.* the host name).");
    expect(
      shortenText("Available in 2.4.8 and later. More follows here.", 32),
    ).toBe("Available in 2.4.8 and later.");
  });

  it("takes a closing quote or bracket into the sentence", () => {
    expect(
      shortenMarkdown('It answers "no." Then more text follows here.', 20),
    ).toBe('It answers "no."');
    expect(
      shortenMarkdown("It is set (see below). Then more text follows.", 25),
    ).toBe("It is set (see below).");
    expect(shortenText("Is it on? Yes it is.", 10)).toBe("Is it on?");
  });

  it("never cuts a link or a code span in two", () => {
    // The full stop and the space inside the address are no place to cut.
    const link = "[`Name`](https://example.com/a. b/c)";
    expect(shortenMarkdown(`${link} is the one. Tail end here.`, 30)).toBe(
      `${link} is the one.`,
    );
    expect(shortenMarkdown(`See ${link} now. Tail end here.`, 50)).toBe(
      `See ${link} now.`,
    );
    const code = "`a. b c d e f g h i j`";
    expect(shortenMarkdown(`${code} twice and thrice. More.`, 12)).toBe(
      `${code} twice and thrice.`,
    );
  });

  it("reads brackets as plain characters in a text that is no Markdown", () => {
    expect(shortenMarkdown("See [a. b](c. d) now. Tail.", 12)).toBe(
      "See [a. b](c. d) now.",
    );
    expect(shortenText("See [a. B](c. d) now. Tail.", 12)).toBe("See [a.");
  });

  it("drops a last sentence that only announces what follows", () => {
    expect(shortenMarkdown("It sets the type. The values are:", 100)).toBe(
      "It sets the type.",
    );
    expect(shortenMarkdown("It applies the rest. For example: In", 100)).toBe(
      "It applies the rest.",
    );
  });

  it("gives nothing when the announcement is all there is", () => {
    expect(shortenMarkdown("The values are:", 100)).toBe("");
    expect(shortenMarkdown("The following modes are supported:", 100)).toBe("");
  });

  it("ends a sentence that stops at a colon or a comma with a full stop", () => {
    expect(
      shortenMarkdown("The server waits in various circumstances:", 100),
    ).toBe("The server waits in various circumstances.");
    expect(shortenMarkdown("It sets the name, the type,", 100)).toBe(
      "It sets the name, the type.",
    );
    expect(shortenMarkdown("alpha beta gamma", 100)).toBe("alpha beta gamma.");
  });
});

const forbiddenMask = (expression: string): number =>
  evalFlags(expression, FORBIDDEN_BITS).mask;

describe("flag decoding", () => {
  it("adds up the names of a req_override expression", () => {
    expect(evalFlags("RSRC_CONF", OVERRIDE_BITS)).toEqual({
      mask: 128,
      unknown: [],
    });
    expect(evalFlags("RSRC_CONF|ACCESS_CONF", OVERRIDE_BITS).mask).toBe(192);
    expect(evalFlags("OR_ALL", OVERRIDE_BITS).mask).toBe(31);
    expect(evalFlags("(RSRC_CONF | PROXY_CONF)", OVERRIDE_BITS).mask).toBe(
      2176,
    );
    expect(evalFlags("OR_ALL|EXEC_ON_READ", OVERRIDE_BITS).mask).toBe(287);
  });

  it("follows a file's own names for flags", () => {
    const aliases = new Map([
      ["DIR_CMD_PERMS", "OR_INDEXES"],
      ["BOTH", "DIR_CMD_PERMS|RSRC_CONF"],
      ["LOOP", "LOOP|OR_LIMIT"],
    ]);
    expect(evalFlags("DIR_CMD_PERMS", OVERRIDE_BITS, aliases).mask).toBe(16);
    expect(evalFlags("BOTH", OVERRIDE_BITS, aliases).mask).toBe(144);
    expect(evalFlags("LOOP", OVERRIDE_BITS, aliases)).toEqual({
      mask: 1,
      unknown: ["LOOP"],
    });
  });

  it("reports a word that is no flag", () => {
    expect(evalFlags("RSRC_CONF|NEW_CONF", OVERRIDE_BITS)).toEqual({
      mask: 128,
      unknown: ["NEW_CONF"],
    });
    expect(evalFlags("RSRC_CONF & ~OR_LIMIT", OVERRIDE_BITS).unknown).toEqual([
      "&",
      "~",
    ]);
  });

  it("works out where a mask lets a directive stand", () => {
    expect(allowedPlaces(128)).toEqual({
      serverLevel: true,
      directoryLevel: false,
      accessConf: false,
      htaccess: false,
      allowOverride: [],
      proxyOnly: false,
      execOnRead: false,
    });
    // OR_AUTHCFG: directory sections and .htaccess, not the server level.
    expect(allowedPlaces(8)).toMatchObject({
      serverLevel: false,
      directoryLevel: true,
      htaccess: true,
      allowOverride: ["AuthConfig"],
    });
    // OR_FILEINFO is in the top-level mask too.
    expect(allowedPlaces(4)).toMatchObject({
      serverLevel: true,
      directoryLevel: true,
      allowOverride: ["FileInfo"],
    });
    // ACCESS_CONF alone never reaches .htaccess.
    expect(allowedPlaces(64)).toMatchObject({
      serverLevel: false,
      directoryLevel: true,
      accessConf: true,
      htaccess: false,
      allowOverride: [],
    });
    // A class of AllowOverride opens directory sections without ACCESS_CONF.
    expect(allowedPlaces(8).accessConf).toBe(false);
    expect(allowedPlaces(64 | 8)).toMatchObject({
      accessConf: true,
      allowOverride: ["AuthConfig"],
    });
    expect(allowedPlaces(128 | 64)).toMatchObject({
      serverLevel: true,
      directoryLevel: true,
      accessConf: true,
    });
    expect(allowedPlaces(1 | 8).allowOverride).toEqual(["AuthConfig", "Limit"]);
    expect(allowedPlaces(31).allowOverride).toEqual(["All"]);
    expect(allowedPlaces(31 | 256).execOnRead).toBe(true);
    expect(allowedPlaces(128 | 2048).proxyOnly).toBe(true);
    expect(allowedPlaces(128 | 64 | 2048).proxyOnly).toBe(false);
  });

  it("splits the combined NOT_IN names into single ones", () => {
    expect(forbiddenNames(forbiddenMask("GLOBAL_ONLY"))).toEqual([
      "NOT_IN_VIRTUALHOST",
      "NOT_IN_LIMIT",
      "NOT_IN_DIRECTORY",
      "NOT_IN_LOCATION",
      "NOT_IN_FILES",
      "NOT_IN_PROXY",
    ]);
    expect(
      forbiddenNames(forbiddenMask("NOT_IN_DIR_LOC_FILE|NOT_IN_HTACCESS")),
    ).toEqual([
      "NOT_IN_DIRECTORY",
      "NOT_IN_LOCATION",
      "NOT_IN_FILES",
      "NOT_IN_HTACCESS",
    ]);
    expect(forbiddenNames(forbiddenMask("NOT_IN_DIR_CONTEXT"))).not.toContain(
      "NOT_IN_VIRTUALHOST",
    );
    expect(forbiddenNames(0)).toEqual([]);
  });
});

describe("reading C text", () => {
  it("blanks comments and keeps strings, offsets and lines", () => {
    const source = 'a /* x\ny */ b // z\n"/* not */" c \'"\' d';
    const out = stripComments(source);
    expect(out).toBe('a     \n     b     \n"/* not */" c \'"\' d');
    expect(out.length).toBe(source.length);
  });

  it("finds the closing bracket, passing over literals", () => {
    const source = 'f(a, ")", (b)) + g()';
    expect(matchingBracket(source, 1)).toBe(13);
    expect(matchingBracket("{ a { b } '}' }", 0)).toBe(14);
    expect(matchingBracket("{ never", 0)).toBe(-1);
  });

  it("splits call arguments at top-level commas only", () => {
    const source =
      'X("a, b", f(c, d), NULL, RSRC_CONF|ACCESS_CONF, "h" "i") rest';
    const call = readCallArguments(source, 2);
    expect(call.args).toEqual([
      '"a, b"',
      "f(c, d)",
      "NULL",
      "RSRC_CONF|ACCESS_CONF",
      '"h" "i"',
    ]);
    expect(source.slice(call.end)).toBe(" rest");
    expect(readCallArguments("X(a, b", 2).args).toBeNull();
  });

  it("decodes C string literals", () => {
    expect(decodeCString('"a\\tb\\n"')).toBe("a\tb\n");
    expect(decodeCString('"say \\"hi\\" \\\\ \\101\\x42"')).toBe(
      'say "hi" \\ AB',
    );
  });

  it("joins adjacent literals and name macros", () => {
    const defines = new Map([["BEGIN_MACRO", "<Macro"]]);
    expect(evalStringExpression('"SSL" "Engine"', defines)).toBe("SSLEngine");
    expect(evalStringExpression("BEGIN_MACRO", defines)).toBe("<Macro");
    expect(evalStringExpression('"a" BEGIN_MACRO "b"', defines)).toBe(
      "a<Macrob",
    );
    expect(evalStringExpression("OTHER_MACRO", defines)).toBeNull();
    expect(evalStringExpression('"a" APR_STRINGIFY(X)', defines)).toBeNull();
    expect(evalStringExpression("", defines)).toBeNull();
  });

  it("reads #define lines, with continuations and parameters", () => {
    const defines = readDefines(
      [
        '#define BEGIN_MACRO "<Macro"',
        "#  define DIR_CMD_PERMS OR_INDEXES",
        "#define WRAP(name, args) \\",
        '    AP_INIT_##args("X"#name, set_##name, NULL, RSRC_CONF, "help"),',
        "int not_a_define;",
      ].join("\n"),
    );
    expect(
      defines.map(({ name, params, body }) => ({ name, params, body })),
    ).toEqual([
      { name: "BEGIN_MACRO", params: null, body: '"<Macro"' },
      { name: "DIR_CMD_PERMS", params: null, body: "OR_INDEXES" },
      {
        name: "WRAP",
        params: ["name", "args"],
        body: 'AP_INIT_##args("X"#name, set_##name, NULL, RSRC_CONF, "help"),',
      },
    ]);
  });

  it("expands a wrapper macro with # and ##", () => {
    const macro = {
      params: ["name", "args", "desc"],
      body: 'AP_INIT_##args("SSL"#name, ssl_cmd_SSL##name, NULL, RSRC_CONF, desc),',
    };
    expect(expandMacro(macro, ["Engine", "FLAG", '"SSL switch ($1)"'])).toBe(
      'AP_INIT_FLAG("SSL""Engine", ssl_cmd_SSLEngine, NULL, RSRC_CONF, "SSL switch ($1)"),',
    );
    const typed = { params: ["type"], body: "OR_##type | x_##type##_y" };
    expect(expandMacro(typed, ["AUTHCFG"])).toBe("OR_AUTHCFG | x_AUTHCFG_y");
  });

  it("tracks the preprocessor conditions of every line", () => {
    const lines = [
      "#ifndef MOD_X_H", // 1
      "a", // 2
      "#ifdef HAVE_A", // 3
      "b", // 4
      "#else", // 5
      "c", // 6
      "#endif", // 7
      "#if defined(B) && \\", // 8
      "    defined(C)", // 9
      "d", // 10
      "#elif D", // 11
      "e", // 12
      "#endif", // 13
      "f", // 14
      "#endif", // 15
    ];
    const conditions = conditionsByLine(lines.join("\n"));
    const at = (line: number) => conditions[line - 1];
    // The include guard is not a build condition.
    expect(at(2)).toEqual([]);
    expect(at(4)).toEqual(["defined(HAVE_A)"]);
    expect(at(6)).toEqual(["!(defined(HAVE_A))"]);
    expect(at(10)).toEqual(["defined(B) && defined(C)"]);
    expect(at(12)).toEqual(["!(defined(B) && defined(C))", "D"]);
    expect(at(14)).toEqual([]);
  });
});

const MODULE_SOURCE = stripComments(`
#include "httpd.h"
#define BEGIN_MACRO "<Macro"
#define USE_MACRO   "Use"
#define DIR_CMD_PERMS OR_INDEXES
#define SSL_CMD_SRV(name, args, desc) \\
        AP_INIT_##args("SSL"#name, ssl_cmd_SSL##name, \\
                       NULL, RSRC_CONF, desc),
#define AP_END_CMD { NULL }

static const char *set_name(cmd_parms *cmd, void *dummy, const char *arg)
{
    const char *err = ap_check_cmd_context(cmd, GLOBAL_ONLY);
    if (err != NULL) {
        return err;
    }
    return NULL;
}

static const command_rec sample_cmds[] = {
    /* a section, named by a macro */
    AP_INIT_RAW_ARGS(BEGIN_MACRO, macro_section, NULL, EXEC_ON_READ | OR_ALL,
                     "Beginning of a macro definition section."),
    AP_INIT_RAW_ARGS(USE_MACRO, use_macro, NULL, EXEC_ON_READ | OR_ALL,
                     "Use of a macro."),
    AP_INIT_TAKE1("SampleName", set_name, NULL, RSRC_CONF,
                  "The name, " "in two parts"),
    AP_INIT_ITERATE("SampleIndex", add_index, NULL, DIR_CMD_PERMS,
                    HELP_MACRO),
#ifdef HAVE_EXTRA
    AP_INIT_FLAG("SampleExtra", ap_set_flag_slot,
                 (void *)APR_OFFSETOF(conf, extra), ACCESS_CONF|OR_AUTHCFG,
                 "On or Off, with a comma"),
#endif
    SSL_CMD_SRV(Engine, FLAG,
                "SSL switch "
                "(\`on', \`off')")
    AP_INIT_NO_ARGS("SampleNone", none, NULL, OR_AUTHCFG, "no arguments"),
    AP_END_CMD
};

AP_DECLARE_MODULE(sample) = {
    STANDARD20_MODULE_STUFF,
    NULL, NULL, NULL, NULL,
    sample_cmds,
    register_hooks
};
`);

const problemKinds = (text: string): string[] =>
  scanSource("x.c", text).problems.map((problem) => problem.kind);

describe("scanning a C file", () => {
  const scan = scanSource("modules/sample/mod_sample.c", MODULE_SOURCE);
  const entry = (name: string) => {
    const found = scan.entries.find((item) => item.name === name);
    if (!found) throw new Error(`no entry ${name}`);
    return found;
  };

  it("finds every entry in table order, without problems", () => {
    expect(scan.problems).toEqual([]);
    expect(scan.entries.map((item) => item.name)).toEqual([
      "Macro",
      "Use",
      "SampleName",
      "SampleIndex",
      "SampleExtra",
      "SSLEngine",
      "SampleNone",
    ]);
  });

  it("resolves a name written as a macro and sees the section", () => {
    expect(entry("Macro")).toMatchObject({
      section: true,
      kind: "RAW_ARGS",
      mask: 287,
      handler: "macro_section",
      help: "Beginning of a macro definition section.",
    });
    expect(entry("Use").section).toBe(false);
  });

  it("reads the kind, the flags and the help text", () => {
    expect(entry("SampleName")).toMatchObject({
      kind: "TAKE1",
      mask: 128,
      help: "The name, in two parts",
      conditions: [],
    });
    expect(entry("SampleName").line).toBe(
      MODULE_SOURCE.slice(
        0,
        MODULE_SOURCE.indexOf('AP_INIT_TAKE1("SampleName"'),
      ).split("\n").length,
    );
    expect(entry("SampleNone").kind).toBe("NO_ARGS");
    // A flag alias of the file, and a help text built from an unknown macro.
    expect(entry("SampleIndex")).toMatchObject({
      kind: "ITERATE",
      mask: 16,
      help: null,
    });
  });

  it("records the condition an entry is compiled under", () => {
    expect(entry("SampleExtra")).toMatchObject({
      kind: "FLAG",
      mask: 72,
      conditions: ["defined(HAVE_EXTRA)"],
      help: "On or Off, with a comma",
    });
  });

  it("expands a wrapper macro into an entry", () => {
    expect(entry("SSLEngine")).toMatchObject({
      kind: "FLAG",
      mask: 128,
      handler: "ssl_cmd_SSLEngine",
      help: "SSL switch (`on', `off')",
    });
    expect(scan.wrappers).toEqual(["SSL_CMD_SRV"]);
    expect(scan.terminators).toEqual(["AP_END_CMD"]);
  });

  it("finds the table and the module declaration", () => {
    expect(scan.tables.map((table) => table.name)).toEqual(["sample_cmds"]);
    expect(scan.modules).toEqual([
      {
        identifier: "sample_module",
        file: "modules/sample/mod_sample.c",
        words: expect.arrayContaining(["sample_cmds"]),
      },
    ]);
  });

  it("reads a module declared with another export macro", () => {
    const other = scanSource(
      "mod_dav.c",
      "module DAV_DECLARE_DATA dav_module =\n{ STUFF, dav_cmds, hooks };",
    );
    expect(other.modules.map((module) => module.identifier)).toEqual([
      "dav_module",
    ]);
  });

  it("reports a name it cannot work out", () => {
    const bad = scanSource(
      "x.c",
      'static const command_rec c[] = {\nAP_INIT_TAKE1(NAME_FROM_ELSEWHERE, f, NULL, RSRC_CONF, "h"),\n{NULL} };',
    );
    expect(bad.entries).toEqual([]);
    expect(bad.problems.map((problem) => problem.kind)).toEqual([
      "unresolved-name",
    ]);
    expect(bad.problems[0]?.message).toContain("x.c:2");
  });

  it("reports an unknown flag, an unknown kind and a short entry", () => {
    expect(
      problemKinds('AP_INIT_TAKE1("A", f, NULL, RSRC_CONF|NEW_CONF, "h")'),
    ).toEqual(["unknown-flag"]);
    expect(problemKinds('AP_INIT_TAKE4("A", f, NULL, RSRC_CONF, "h")')).toEqual(
      ["unknown-args-kind"],
    );
    expect(problemKinds('AP_INIT_TAKE1("A", f, NULL)')).toEqual([
      "malformed-entry",
    ]);
  });

  it("passes over a table's closing entry and the macro definitions", () => {
    const text = [
      "#define AP_INIT_TAKE1(directive, func, mconfig, where, help) \\",
      "    { directive, func, mconfig, where, TAKE1, help }",
      "#define AP_END_CMD AP_INIT_TAKE1(NULL, NULL, NULL, RSRC_CONF, NULL)",
      'AP_INIT_TAKE1("Real", f, NULL, RSRC_CONF, "h"),',
      "AP_INIT_TAKE1(NULL, NULL, NULL, RSRC_CONF, NULL)",
    ].join("\n");
    const result = scanSource("x.c", text);
    expect(result.problems).toEqual([]);
    expect(result.entries.map((item) => item.name)).toEqual(["Real"]);
    expect(result.entryMacros).toEqual(["AP_END_CMD"]);
  });
});

describe("the items of a command table", () => {
  it("splits calls, macro words and the closing braces", () => {
    const body = [
      'AP_INIT_TAKE1("A", f, NULL, RSRC_CONF, "x, y"),',
      "LISTEN_COMMANDS,",
      "#ifdef X",
      'SSL_CMD_SRV(B, FLAG, "b")',
      'SSL_CMD_ALL(C, TAKE1, "c")',
      "#endif",
      "{ NULL }",
    ].join("\n");
    expect(tableItems(body)).toEqual([
      { kind: "call", text: "AP_INIT_TAKE1" },
      { kind: "word", text: "LISTEN_COMMANDS" },
      { kind: "call", text: "SSL_CMD_SRV" },
      { kind: "call", text: "SSL_CMD_ALL" },
      { kind: "braces", text: "{ NULL }" },
    ]);
  });

  it("shows an entry written as a bare initialiser", () => {
    const items = tableItems(
      '{ "Old", f, NULL, RSRC_CONF, TAKE1, "h" },\n{NULL}',
    );
    expect(items.map((item) => item.kind)).toEqual(["braces", "braces"]);
    expect(items[0]?.text).toContain('"Old"');
  });
});

describe("placement checks in a handler", () => {
  it("counts a check whose result decides", () => {
    const body = `{
    const char *err = ap_check_cmd_context(cmd, NOT_IN_DIR_LOC_FILE | NOT_IN_HTACCESS);
    if (err) return err;
}`;
    expect(handlerChecks(body)).toEqual([
      { expression: "NOT_IN_DIR_LOC_FILE|NOT_IN_HTACCESS", decisive: true },
    ]);
    expect(
      handlerChecks("{\n  return ap_check_cmd_context(cmd, GLOBAL_ONLY);\n}"),
    ).toEqual([{ expression: "GLOBAL_ONLY", decisive: true }]);
    expect(
      handlerChecks(
        "{\n  if ((err = ap_check_cmd_context(cmd, GLOBAL_ONLY))) {\n return err; }\n}",
      )[0]?.decisive,
    ).toBe(true);
  });

  it("does not count a check inside a block or used only for a warning", () => {
    const nested = `{
    if (cmd->path) {
        err = ap_check_cmd_context(cmd, NOT_IN_HTACCESS);
    }
}`;
    expect(handlerChecks(nested)[0]?.decisive).toBe(false);
    const warning = `{
    if (ap_check_cmd_context(cmd, GLOBAL_ONLY)) { log("ignored"); }
}`;
    expect(handlerChecks(warning)[0]?.decisive).toBe(false);
  });

  it("does not count a check that only some builds compile", () => {
    const body = `{
#ifndef SSL_OP_NO_COMPRESSION
    const char *err = ap_check_cmd_context(cmd, GLOBAL_ONLY);
    if (err) return "no";
#endif
    return NULL;
}`;
    expect(handlerChecks(body)).toEqual([
      { expression: "GLOBAL_ONLY", decisive: false },
    ]);
    const after = `{
#ifdef X
    int x;
#endif
    const char *err = ap_check_cmd_context(cmd, GLOBAL_ONLY);
}`;
    expect(handlerChecks(after)[0]?.decisive).toBe(true);
  });
});

const fn = (params: string, body: string): FunctionText => ({ params, body });
const flow = (
  helpers: Record<string, FunctionText> = {},
  alwaysTrue: string[] = [],
) => ({
  helper: (name: string) => helpers[name],
  alwaysTrue: new Set(alwaysTrue),
});
const checked = (
  handler: FunctionText,
  helpers: Record<string, FunctionText> = {},
  alwaysTrue: string[] = [],
): string =>
  forbiddenNames(checksOnEveryPath(handler, flow(helpers, alwaysTrue))).join(
    " ",
  );
const HANDLER_PARAMS = "cmd_parms *cmd, void *dummy, const char *arg";

describe("the checks a handler makes on every way through it", () => {
  const helper = fn(
    "cmd_parms *cmd, void *dummy, const char *arg, int use_regex",
    `{
    const char *err = ap_check_cmd_context(cmd, NOT_IN_DIRECTORY|NOT_IN_FILES);
    if (err != NULL) {
        return err;
    }
    return NULL;
}`,
  );

  it("counts a check of its own", () => {
    const own = fn(
      HANDLER_PARAMS,
      `{
    const char *err = ap_check_cmd_context(cmd, NOT_IN_HTACCESS);
    if (err) return err;
    return NULL;
}`,
    );
    expect(checked(own)).toBe("NOT_IN_HTACCESS");
    const inCondition = fn(
      HANDLER_PARAMS,
      `{
    const char *err;
    if ((err = ap_check_cmd_context(cmd, NOT_IN_LIMIT))) {
        return err;
    }
    return NULL;
}`,
    );
    expect(checked(inCondition)).toBe("NOT_IN_LIMIT");
  });

  it("follows the handler's cmd into a helper", () => {
    const alias = fn(
      HANDLER_PARAMS,
      "{\n    return add_internal(cmd, dummy, arg, 0);\n}",
    );
    expect(checked(alias, { add_internal: helper })).toBe(
      "NOT_IN_DIRECTORY NOT_IN_FILES",
    );
    // Without the helper's text there is nothing to know.
    expect(checked(alias)).toBe("");
  });

  it("does not follow a call that gets another value, or whose result is thrown away", () => {
    const other = fn(
      HANDLER_PARAMS,
      "{\n    return add_internal(parent, dummy, arg, 0);\n}",
    );
    expect(checked(other, { add_internal: helper })).toBe("");
    const ignored = fn(
      HANDLER_PARAMS,
      "{\n    add_internal(cmd, dummy, arg, 0);\n    return NULL;\n}",
    );
    expect(checked(ignored, { add_internal: helper })).toBe("");
  });

  it("counts a check under if only when the else makes it too", () => {
    const oneBranch = fn(
      HANDLER_PARAMS,
      `{
    const char *err = NULL;
    if (cmd->path) {
        err = ap_check_cmd_context(cmd, NOT_IN_HTACCESS);
    }
    return err;
}`,
    );
    expect(checked(oneBranch)).toBe("");
    const both = fn(
      HANDLER_PARAMS,
      `{
    const char *err;
    if (arg) {
        err = ap_check_cmd_context(cmd, NOT_IN_HTACCESS|NOT_IN_LIMIT);
    }
    else {
        err = ap_check_cmd_context(cmd, NOT_IN_HTACCESS);
    }
    return err;
}`,
    );
    // Only what both branches refuse is refused every time.
    expect(checked(both)).toBe("NOT_IN_HTACCESS");
  });

  it("does not count a check that is only tested, or made on a computed value", () => {
    const tested = fn(
      HANDLER_PARAMS,
      `{
    if (ap_check_cmd_context(cmd, GLOBAL_ONLY)) {
        log_it();
    }
    return NULL;
}`,
    );
    expect(checked(tested)).toBe("");
    const computed = fn(
      HANDLER_PARAMS,
      "{\n    return ap_check_cmd_context(cmd, flags);\n}",
    );
    expect(checked(computed)).toBe("");
  });

  const guarded = fn(
    HANDLER_PARAMS,
    `{
#ifdef HAVE_FEATURE
    const char *err = ap_check_cmd_context(cmd, NOT_IN_HTACCESS);
    if (err) return err;
    return NULL;
#else
    return "this build has no such feature";
#endif
}`,
  );

  it("counts a check under a condition only when every build meets it", () => {
    expect(checked(guarded)).toBe("");
    expect(checked(guarded, {}, ["defined(HAVE_FEATURE)"])).toBe(
      "NOT_IN_HTACCESS",
    );
    const turned = fn(
      HANDLER_PARAMS,
      `{
#ifndef HAVE_FEATURE
    return "this build has no such feature";
#else
    const char *err = ap_check_cmd_context(cmd, NOT_IN_LIMIT);
    if (err) return err;
    return NULL;
#endif
}`,
    );
    expect(checked(turned)).toBe("");
    expect(checked(turned, {}, ["defined(HAVE_FEATURE)"])).toBe("NOT_IN_LIMIT");
  });

  it("takes out the lines that only some builds have and keeps the line count", () => {
    const always = new Set(["defined(HAVE_FEATURE)"]);
    const resolved = resolveConditions(guarded.body, always);
    expect(resolved.split("\n")).toHaveLength(guarded.body.split("\n").length);
    expect(resolved).toContain("ap_check_cmd_context");
    expect(resolved).not.toContain("no such feature");
    expect(resolved).not.toContain("#");
    const unknown = resolveConditions(guarded.body, new Set());
    expect(unknown).not.toContain("ap_check_cmd_context");
    expect(unknown).not.toContain("no such feature");
  });

  it("stops at a helper that calls itself and after three helpers", () => {
    const loop = fn("cmd_parms *cmd", "{\n    return again(cmd);\n}");
    expect(checked(loop, { again: loop })).toBe("");
    const pass = (next: string) =>
      fn("cmd_parms *cmd", `{\n    return ${next}(cmd);\n}`);
    const last = fn(
      "cmd_parms *c",
      "{\n    return ap_check_cmd_context(c, NOT_IN_LIMIT);\n}",
    );
    const helpers = { two: pass("three"), three: pass("four"), four: last };
    expect(checked(pass("two"), helpers)).toBe("NOT_IN_LIMIT");
    expect(checked(pass("one"), { ...helpers, one: pass("two") })).toBe("");
  });
});

/** The path test of a handler with this body. */
const pathTest = (body: string, params = HANDLER_PARAMS) =>
  pathCheckOf(fn(params, body), new Set());

describe("the test a handler makes of the place's path", () => {
  it("knows a handler that needs a path", () => {
    expect(
      pathTest(`{
    if (cmd->path == NULL) {
        return "only valid in per-directory config files";
    }
    return NULL;
}`),
    ).toBe("required");
    expect(
      pathTest('{\n    if (!cmd->path) return "no";\n    return NULL;\n}'),
    ).toBe("required");
    expect(
      pathTest(
        '{\n    if (cmd->path == NULL || dummy == NULL) return "no";\n    return NULL;\n}',
      ),
    ).toBe("required");
  });

  it("knows a handler that refuses a path", () => {
    expect(
      pathTest(`{
    if (cmd->path) {
        return "no support for per-directory settings";
    }
    return NULL;
}`),
    ).toBe("refused");
    expect(
      pathTest(
        '{\n    if (cmd->path != NULL) return "no";\n    return NULL;\n}',
      ),
    ).toBe("refused");
  });

  it("goes by the name the handler gives its cmd", () => {
    const body =
      '{\n    if (parms->path == NULL) return "no";\n    return NULL;\n}';
    expect(pathTest(body, "cmd_parms *parms, void *dummy")).toBe("required");
    expect(pathTest(body, "void *dummy")).toBeNull();
    expect(pathTest(body)).toBeNull();
  });

  it("leaves out a test that also depends on something else, or ends without an error", () => {
    expect(
      pathTest(
        '{\n    if (cmd->path && arg) return "no";\n    return NULL;\n}',
      ),
    ).toBeNull();
    expect(
      pathTest(
        '{\n    if (arg) {\n        if (cmd->path) return "no";\n    }\n    return NULL;\n}',
      ),
    ).toBeNull();
    expect(
      pathTest("{\n    if (cmd->path) return NULL;\n    return NULL;\n}"),
    ).toBeNull();
    expect(
      pathTest(
        "{\n    if (cmd->path) {\n        depth = 1;\n    }\n    return NULL;\n}",
      ),
    ).toBeNull();
  });
});

/** The notice of a handler with this body, for a directive called OldThing. */
const noticeIn = (body: string) =>
  obsoleteNotice(fn(HANDLER_PARAMS, body), "OldThing");

describe("the notice of an obsolete directive", () => {
  it("is the string that names the directive and calls it obsolete", () => {
    expect(
      noticeIn(`{
    ap_log_error(APLOG_MARK, APLOG_WARNING, 0, cmd->server,
                 "OldThing is obsolete "
                 "and will be ignored");
    return NULL;
}`),
    ).toBe("OldThing is obsolete and will be ignored");
    expect(noticeIn('{\n    return "OldThing is no longer needed";\n}')).toBe(
      "OldThing is no longer needed",
    );
  });

  it("is not a string about another name, with a placeholder, or about something else", () => {
    expect(
      noticeIn('{\n    log("NewThing is obsolete");\n    return NULL;\n}'),
    ).toBeNull();
    expect(
      noticeIn(
        '{\n    log("%s: OldThing is obsolete", cmd->cmd->name);\n    return NULL;\n}',
      ),
    ).toBeNull();
    expect(
      noticeIn('{\n    return "OldThing takes one argument";\n}'),
    ).toBeNull();
  });
});

describe("entries that no build has", () => {
  const source = stripComments(`
#define KEEP_IT 1
#undef EXTRA_CONFIGS
#undef KEEP_IT
static const char *set_base(cmd_parms *cmd, void *dummy, const char *arg)
{
    if (cmd->path == NULL) {
        return "SampleBase: only valid in per-directory config files";
    }
    return NULL;
}
static const char *set_old(cmd_parms *cmd, void *dummy, const char *arg)
{
    ap_log_error(APLOG_MARK, APLOG_WARNING, 0, cmd->server,
                 "SampleOld is obsolete and will be ignored");
    return NULL;
}
static const command_rec sample_cmds[] = {
AP_INIT_TAKE1("SampleBase", set_base, NULL, OR_FILEINFO, "the base"),
AP_INIT_TAKE1("SampleOld", set_old, NULL, RSRC_CONF, "an old switch"),
#ifdef EXTRA_CONFIGS
AP_INIT_RAW_ARGS("<SampleNever", start_never, NULL, RSRC_CONF, "never there"),
#endif
#ifdef KEEP_IT
AP_INIT_TAKE1("SampleKept", set_kept, NULL, RSRC_CONF, "kept"),
#endif
#ifdef WIN32
AP_INIT_TAKE1("SampleThere", set_there, NULL, RSRC_CONF, "one platform"),
#endif
{ NULL }
};
AP_DECLARE_MODULE(sample) = { STANDARD20_MODULE_STUFF, sample_cmds, hooks };
`);

  it("leaves out an entry under a macro the file switches off and never defines", () => {
    const scan = scanSource("modules/sample/mod_sample.c", source);
    expect(scan.entries.map((entry) => entry.name)).toEqual([
      "SampleBase",
      "SampleOld",
      // The file defines KEEP_IT itself, and WIN32 comes from outside.
      "SampleKept",
      "SampleThere",
    ]);
    expect(scan.dead).toEqual(["<SampleNever"]);
    expect(scan.problems).toEqual([]);
  });

  it("keeps an entry that stands before the #undef", () => {
    const scan = scanSource(
      "modules/sample/mod_early.c",
      stripComments(`
static const command_rec early_cmds[] = {
#ifdef EXTRA_CONFIGS
AP_INIT_TAKE1("SampleEarly", set_early, NULL, RSRC_CONF, "early"),
#endif
{ NULL }
};
#undef EXTRA_CONFIGS
`),
    );
    expect(scan.entries.map((entry) => entry.name)).toEqual(["SampleEarly"]);
    expect(scan.dead).toEqual([]);
  });

  it("counts them, and reads the handlers of the others", () => {
    const tables = readCTables(tree({ "modules/sample/mod_sample.c": source }));
    expect(tables.counts.deadEntries).toEqual(["<SampleNever"]);
    expect(tables.problems).toEqual([]);
    const entry = (name: string) =>
      tables.entries.find((item) => item.name === name);
    expect(entry("SampleNever")).toBeUndefined();
    expect(entry("SampleBase")).toMatchObject({
      pathCheck: "required",
      notice: null,
      forbidden: [],
    });
    expect(entry("SampleOld")).toMatchObject({
      pathCheck: null,
      notice: "SampleOld is obsolete and will be ignored",
    });
    // A handler the tree does not hold says nothing.
    expect(entry("SampleKept")).toMatchObject({
      pathCheck: null,
      notice: null,
      forbidden: null,
    });
  });
});

/** A source tree held in memory. */
function tree(files: Record<string, string>) {
  return {
    paths: Object.keys(files),
    read: (path: string) => files[path] ?? "",
  };
}
describe("reading the command tables of a tree", () => {
  const files = {
    "include/ap_listen.h": `
#ifndef AP_LISTEN_H
#define AP_LISTEN_H
#define LISTEN_COMMANDS \\
AP_INIT_TAKE_ARGV("Listen", ap_set_listener, NULL, RSRC_CONF, \\
  "A port number"), \\
AP_INIT_TAKE1("ListenBacklog", ap_set_listenbacklog, NULL, RSRC_CONF, \\
  "Queue length")
#endif
`,
    "server/listen.c": `
AP_DECLARE_NONSTD(const char *) ap_set_listener(cmd_parms *cmd, void *dummy,
                                                int argc, char *const argv[])
{
    const char *err = ap_check_cmd_context(cmd, GLOBAL_ONLY);
    if (err != NULL) {
        return err;
    }
    return NULL;
}
`,
    "server/mpm/one/one.c": `
static const command_rec one_cmds[] = {
LISTEN_COMMANDS,
AP_INIT_TAKE1("StartServers", set_daemons, NULL, RSRC_CONF, "Number of children"),
{ NULL }
};
AP_DECLARE_MODULE(mpm_one) = { MPM20_MODULE_STUFF, NULL, one_cmds, hooks };
`,
    "server/mpm/two/two.c": `
static const command_rec two_cmds[] = {
    LISTEN_COMMANDS,
    {NULL}
};
AP_DECLARE_MODULE(mpm_two) = { MPM20_MODULE_STUFF, NULL, two_cmds, hooks };
`,
    "modules/http2/h2_config.c": `
static const char *h2_conf_set_window(cmd_parms *cmd, void *dirconf, const char *value)
{
    if (cmd->path) {
        return ap_check_cmd_context(cmd, NOT_IN_DIR_LOC_FILE);
    }
    return NULL;
}
#define AP_END_CMD     AP_INIT_TAKE1(NULL, NULL, NULL, RSRC_CONF, NULL)
const command_rec h2_cmds[] = {
    AP_INIT_TAKE1("H2WindowSize", h2_conf_set_window, NULL, RSRC_CONF, "window size"),
    AP_END_CMD
};
`,
    "modules/http2/mod_http2.c": `
AP_DECLARE_MODULE(http2) = { STANDARD20_MODULE_STUFF, NULL, h2_cmds, hooks };
`,
  };
  const result = readCTables(tree(files));
  const entry = (name: string): CEntry => {
    const found = result.entries.find((item) => item.name === name);
    if (!found) throw new Error(`no entry ${name}`);
    return found;
  };

  it("reads every table without a problem", () => {
    expect(result.problems).toEqual([]);
    expect(result.counts).toMatchObject({ files: 6, tables: 3 });
    expect(
      result.modules.map((module) => module.identifier).toSorted(),
    ).toEqual(["http2_module", "mpm_one_module", "mpm_two_module"]);
  });

  it("gives an entry of a header macro to every module that uses the macro", () => {
    expect(entry("Listen").file).toBe("include/ap_listen.h");
    expect(entry("Listen").modules.map((module) => module.identifier)).toEqual([
      "mpm_one_module",
      "mpm_two_module",
    ]);
    expect(entry("StartServers").modules).toEqual([
      { identifier: "mpm_one_module", file: "server/mpm/one/one.c" },
    ]);
  });

  it("finds the module of a table that is declared in another file", () => {
    expect(entry("H2WindowSize").modules).toEqual([
      { identifier: "http2_module", file: "modules/http2/mod_http2.c" },
    ]);
  });

  it("reads the checks of a handler, in the same file or another", () => {
    expect(entry("Listen").forbidden).toEqual([
      "NOT_IN_VIRTUALHOST",
      "NOT_IN_LIMIT",
      "NOT_IN_DIRECTORY",
      "NOT_IN_LOCATION",
      "NOT_IN_FILES",
      "NOT_IN_PROXY",
    ]);
    // Found, but its only check is inside a block.
    expect(entry("H2WindowSize").forbidden).toEqual([]);
    // No such function anywhere in the tree.
    expect(entry("StartServers").forbidden).toBeNull();
  });

  it("reports a table item in an unknown form and an entry without a module", () => {
    const broken = readCTables(
      tree({
        "modules/x/mod_x.c": `
static const command_rec x_cmds[] = {
    { "OldStyle", set_old, NULL, RSRC_CONF, TAKE1, "an old entry" },
    AP_INIT_TAKE1("Lonely", set_lonely, NULL, RSRC_CONF, "no module"),
    SOME_OTHER_MACRO,
    {NULL}
};
`,
      }),
    );
    expect(broken.problems.map((problem) => problem.kind).toSorted()).toEqual([
      "entry-without-module",
      "unknown-table-item",
      "unknown-table-item",
    ]);
  });
});

const MANUAL_FILES: Record<string, string> = {
  "docs/manual/style/version.ent": VERSION_ENT,
  "docs/manual/mod/allmodules.xml": `<?xml version="1.0"?>
<modulefilelist>
  <modulefile>core.xml</modulefile>
  <modulefile>mod_sample.xml</modulefile>
  <modulefile>mpm_common.xml</modulefile>
  <modulefile>worker.xml</modulefile>
</modulefilelist>`,
  "docs/manual/mod/core.xml": `<?xml version="1.0"?>
<!DOCTYPE modulesynopsis SYSTEM "../style/modulesynopsis.dtd">
<modulesynopsis metafile="core.xml.meta">
<name>core</name>
<description>Core features that are
  always available</description>
<status>Core</status>
<directivesynopsis type="section">
<name>Directory</name>
<description>Enclose a group of directives</description>
<syntax>&lt;Directory <var>directory-path</var>&gt;
... &lt;/Directory&gt;</syntax>
<contextlist><context>server config</context><context>virtual
host</context></contextlist>
<usage>
    <p><directive type="section">Directory</directive> and
    <code>&lt;/Directory&gt;</code> enclose directives. See
    <directive module="mod_sample">SampleName</directive>&nbsp;too.</p>
    <p>A second paragraph.</p>
</usage>
</directivesynopsis>
<directivesynopsis>
<name>ContentDigest</name>
<description>Enables the generation of headers</description>
<syntax>ContentDigest On|Off</syntax>
<default>ContentDigest Off</default>
<contextlist><context>server config</context><context>directory</context>
<context>.htaccess</context></contextlist>
<override>Options</override>
<status>Experimental</status>
<compatibility>Available in version &httpd.docs; and later</compatibility>
<usage><p>...</p></usage>
</directivesynopsis>
</modulesynopsis>`,
  "docs/manual/mod/mod_sample.xml": `<?xml version="1.0"?>
<modulesynopsis>
<name>mod_sample</name>
<description>A sample</description>
<status>Extension</status>
<sourcefile>mod_sample.c</sourcefile>
<identifier>sample_module</identifier>
<directivesynopsis>
<name>SampleName</name>
<description>Sets the name</description>
<syntax>SampleName <var>name</var><br/>SampleName off</syntax>
<contextlist><context>server config</context></contextlist>
<override>AuthConfig, Limit</override>
<usage>
<note><title>SampleName is deprecated</title>
<p>Use <directive module="core" type="section">Directory</directive>
instead.</p></note>
<p>Sets the name. The values are:</p>
</usage>
</directivesynopsis>
<directivesynopsis type="section" idtype="section">
<name>SampleSet</name>
<description>A set</description>
<syntax>&lt;SampleSet&gt;</syntax>
<contextlist><context>server config</context></contextlist>
<usage><p>See <directive module="worker">ListenBacklog</directive>.</p></usage>
</directivesynopsis>
</modulesynopsis>`,
  "docs/manual/mod/mpm_common.xml": `<?xml version="1.0"?>
<modulesynopsis>
<name>mpm_common</name>
<description>Shared by the MPMs</description>
<status>MPM</status>
<directivesynopsis>
<name>ListenBackLog</name>
<description>Queue length</description>
<syntax>ListenBackLog <var>backlog</var></syntax>
<contextlist><context>server config</context></contextlist>
<usage><p>The queue of <directive>ListenBackLog</directive>.</p></usage>
</directivesynopsis>
</modulesynopsis>`,
  "docs/manual/mod/worker.xml": `<?xml version="1.0"?>
<modulesynopsis>
<name>worker</name>
<description>A threaded MPM</description>
<status>MPM</status>
<sourcefile>worker.c</sourcefile>
<identifier>mpm_worker_module</identifier>
<directivesynopsis location="mpm_common"><name>ListenBacklog</name>
</directivesynopsis>
</modulesynopsis>`,
};
MANUAL_FILES["docs/manual/upgrading.xml"] = `<?xml version="1.0"?>
<manualpage metafile="upgrading.xml.meta">
<title>Upgrading to 2.4 from 2.2</title>
<section id="compile-time"><title>Compile-Time Configuration Changes</title>
  <ul><li>The BuildTimeSwitch option has been removed.</li></ul>
</section>
<section id="run-time"><title>Run-Time Configuration Changes</title>
  <section id="config"><title>Other configuration changes</title>
  <ul>
    <li>Directives OldLockFile and <directive>OtherLock</directive> have been
    replaced with a single <directive module="core">ContentDigest</directive>
    directive. See also the notes on locks.</li>
    <li><module>mod_sample</module>: SampleLevel is no longer supported.
    Data is always logged.</li>
    <li><directive module="core">FormerName</directive> has been renamed to
    LaterName. The old name is still supported.</li>
    <li>Support for BeOS, and for the TPF platform, has been removed.</li>
    <li>ContentDigest has been replaced by nothing at all.</li>
    <li>StayingSetting works as it did before.</li>
  </ul>
  </section>
</section>
<section id="misc"><title>Misc Changes</title>
  <ul>
    <li>The <directive>GoneLog</directive> and
    <directive>GoneLogLevel</directive> directives have been removed. Use
    ContentDigest now.</li>
  </ul>
</section>
<section id="third-party"><title>Third Party Modules</title>
  <ul><li>ThirdPartyHook has been removed.</li></ul>
</section>
</manualpage>`;
const readFrom =
  (files: Record<string, string>) =>
  (path: string): string => {
    const text = files[path];
    if (text === undefined) throw new Error(`no file ${path}`);
    return text;
  };

describe("reading the manual", () => {
  const manual = readManual(readFrom(MANUAL_FILES));
  const entry = (name: string) => {
    const found = manual.directives.find((item) => item.name === name);
    if (!found) throw new Error(`no entry ${name}`);
    return found;
  };

  it("reads the release and the modules", () => {
    expect(manual.version).toBe("2.4.99");
    expect(manual.modules).toEqual([
      {
        name: "core",
        page: "core",
        identifier: null,
        sourceFile: null,
        status: "Core",
        description: "Core features that are always available",
        docUrl: "https://httpd.apache.org/docs/2.4/mod/core.html",
      },
      expect.objectContaining({
        name: "mod_sample",
        identifier: "sample_module",
        sourceFile: "mod_sample.c",
      }),
      expect.objectContaining({ name: "mpm_common", identifier: null }),
      expect.objectContaining({ name: "worker", sourceFile: "worker.c" }),
    ]);
  });

  it("reads the short fields of a directive", () => {
    expect(entry("ContentDigest")).toMatchObject({
      section: false,
      module: "core",
      description: "Enables the generation of headers",
      syntax: "ContentDigest On|Off",
      default: "ContentDigest Off",
      contexts: ["server config", "directory", ".htaccess"],
      override: ["Options"],
      compatibility: "Available in version 2.4 and later",
      docUrl: "https://httpd.apache.org/docs/2.4/mod/core.html#contentdigest",
    });
    expect(entry("SampleName").override).toEqual(["AuthConfig", "Limit"]);
    expect(entry("SampleName").syntax).toBe("SampleName name\nSampleName off");
    expect(entry("SampleName").default).toBeNull();
  });

  it("reads a context that is written over two lines", () => {
    expect(entry("Directory").contexts).toEqual([
      "server config",
      "virtual host",
    ]);
    expect(entry("Directory").syntax).toBe(
      "<Directory directory-path> ... </Directory>",
    );
    expect(entry("Directory").section).toBe(true);
  });

  it("takes a directive's own status before its module's", () => {
    expect(entry("ContentDigest").status).toBe("Experimental");
    expect(entry("Directory").status).toBe("Core");
    expect(entry("SampleName").status).toBe("Extension");
  });

  it("adds the idtype to the anchor", () => {
    expect(entry("SampleSet").docUrl).toBe(
      "https://httpd.apache.org/docs/2.4/mod/mod_sample.html#samplesetsection",
    );
  });

  it("writes the first paragraph as a summary, without a link to itself", () => {
    // The no-break space before "too" comes out as a plain space.
    expect(entry("Directory").summary).toBe(
      "`<Directory>` and `</Directory>` enclose directives. See [`SampleName`](https://httpd.apache.org/docs/2.4/mod/mod_sample.html#samplename) too.",
    );
    expect(entry("ListenBackLog").summary).toBe(
      "The queue of `ListenBackLog`.",
    );
    // A placeholder is no summary; a sentence that announces a list goes.
    expect(entry("ContentDigest").summary).toBeNull();
    expect(entry("SampleName").summary).toBe("Sets the name.");
  });

  it("follows a stub to the real entry, whatever its letter case", () => {
    expect(entry("SampleSet").summary).toBe(
      "See [`ListenBacklog`](https://httpd.apache.org/docs/2.4/mod/mpm_common.html#listenbacklog).",
    );
    expect(manual.stubs).toBe(1);
    expect(manual.directives.map((item) => item.name)).not.toContain(
      "ListenBacklog",
    );
    expect(manual.problems).toEqual([
      {
        kind: "stub-spelling",
        message:
          "worker: ListenBacklog is spelt ListenBackLog on its real page (mpm_common)",
      },
    ]);
    expect(fatalProblems(manual.problems)).toEqual([]);
  });

  it("keeps the note that says a directive is deprecated", () => {
    expect(entry("SampleName").deprecationNote).toBe("Use Directory instead.");
    expect(entry("Directory").deprecationNote).toBeNull();
  });

  it("reports a stub that points nowhere and a context it does not know", () => {
    const files = {
      ...MANUAL_FILES,
      "docs/manual/mod/worker.xml": (
        MANUAL_FILES["docs/manual/mod/worker.xml"] ?? ""
      ).replace("ListenBacklog", "NoSuchThing"),
      "docs/manual/mod/mpm_common.xml": (
        MANUAL_FILES["docs/manual/mod/mpm_common.xml"] ?? ""
      ).replace(
        "<context>server config</context>",
        "<context>everywhere</context>",
      ),
    };
    const broken = readManual(readFrom(files));
    expect(broken.problems.map((problem) => problem.kind).toSorted()).toEqual([
      "unknown-context",
      "unresolved-stub",
    ]);
    expect(fatalProblems(broken.problems)).toHaveLength(2);
  });

  it("stops on an entity that is not declared", () => {
    const files = {
      ...MANUAL_FILES,
      "docs/manual/mod/worker.xml": (
        MANUAL_FILES["docs/manual/mod/worker.xml"] ?? ""
      ).replace("A threaded MPM", "A threaded&newentity;MPM"),
    };
    expect(() => readManual(readFrom(files))).toThrow(
      /worker\.xml.*&newentity;/s,
    );
  });
});

describe("reading the page on upgrading from 2.2", () => {
  const manual = readManual(readFrom(MANUAL_FILES));
  const known = new Set(["contentdigest", "formername", "samplename"]);
  const page = readUpgrading(manual.upgrading.root, (name) =>
    known.has(name.toLowerCase()),
  );

  const advice = (name: string) =>
    page.gone.find((item) => item.name === name)?.advice;

  it("gives the address of the page", () => {
    expect(manual.upgrading.url).toBe(
      "https://httpd.apache.org/docs/2.4/upgrading.html",
    );
  });

  it("finds the names written as plain words and as references without a module", () => {
    expect(page.gone.map((item) => [item.name, item.section])).toEqual([
      ["GoneLog", "misc"],
      ["GoneLogLevel", "misc"],
      ["OldLockFile", "config"],
      ["OtherLock", "config"],
      ["SampleLevel", "config"],
    ]);
  });

  it("gives the item as advice, without a leading module name or a closing pointer", () => {
    expect(advice("OtherLock")).toBe(
      "Directives OldLockFile and OtherLock have been replaced with a single ContentDigest directive.",
    );
    expect(advice("SampleLevel")).toBe(
      "SampleLevel is no longer supported. Data is always logged.",
    );
  });

  it("does not take a name the release still has", () => {
    const names = page.gone.map((item) => item.name);
    // The item about ContentDigest says "replaced" and the name is known.
    expect(names).not.toContain("ContentDigest");
    expect(names).not.toContain("FormerName");
    // With no knowledge of the release, both would be taken.
    const blind = readUpgrading(manual.upgrading.root, () => false);
    expect(blind.gone.map((item) => item.name)).toContain("ContentDigest");
  });

  it("does not take a word that is no directive name, or an item that reports no removal", () => {
    const names = page.gone.map((item) => item.name);
    expect(names).not.toContain("BeOS");
    expect(names).not.toContain("Support");
    expect(names).not.toContain("StayingSetting");
    expect(names).not.toContain("LaterName");
  });

  it("reads only the sections about configuration files", () => {
    const names = page.gone.map((item) => item.name);
    expect(names).not.toContain("BuildTimeSwitch");
    expect(names).not.toContain("ThirdPartyHook");
  });

  it("keeps what the page says about a name that is still there", () => {
    expect([...page.notes]).toEqual([
      [
        "formername",
        "FormerName has been renamed to LaterName. The old name is still supported.",
      ],
    ]);
  });
});

/** The synthetic tree has none of the names the real overrides are about. */
const NO_OVERRIDES: Overrides = {
  earlierProviders: [],
  earlierReadTime: [],
  formerNames: [],
};

describe("joining the manual and the tables", () => {
  const cFiles = {
    "server/core.c": `
static const char *dirsection(cmd_parms *cmd, void *mconfig, const char *arg)
{
    const char *err = ap_check_cmd_context(cmd, NOT_IN_DIR_CONTEXT);
    if (err != NULL) return err;
    return NULL;
}
static const char *set_warned(cmd_parms *cmd, void *mconfig, const char *arg)
{
    ap_log_error(APLOG_MARK, APLOG_WARNING, 0, cmd->server,
                 "WarnedName is obsolete and will be ignored");
    return NULL;
}
static const command_rec core_cmds[] = {
AP_INIT_RAW_ARGS("<Directory", dirsection, NULL, RSRC_CONF, "Container for directives"),
AP_INIT_FLAG("ContentDigest", set_content_md5, NULL, OR_OPTIONS, "whether or not to send a Content-MD5 header"),
AP_INIT_TAKE1("Port", ap_set_deprecated, NULL, RSRC_CONF, "Port was replaced with Listen"),
AP_INIT_TAKE1("OldName", set_old, NULL, RSRC_CONF, "Deprecated name of NewName"),
AP_INIT_TAKE1("FormerName", set_old, NULL, RSRC_CONF, "Deprecated name of LaterName"),
AP_INIT_TAKE1("WarnedName", set_warned, NULL, RSRC_CONF, "DEPRECATED: use NewName"),
AP_INIT_TAKE1("MarkedName", set_marked, NULL, RSRC_CONF, "disabled, this name has no longer an effect."),
AP_INIT_TAKE1("CountName", set_marked, NULL, RSRC_CONF, "number of files to keep (obsolete)"),
AP_INIT_RAW_ARGS("Internal____Hack", hack, NULL, OR_ALL, "(internal) not for users"),
#ifdef WIN32
AP_INIT_TAKE1("OnlyThere", set_there, NULL, RSRC_CONF, "one platform"),
#endif
{ NULL }
};
AP_DECLARE_MODULE(core) = { MPM20_MODULE_STUFF, core_cmds, hooks };
`,
    "modules/sample/mod_sample.c": `
static const command_rec sample_cmds[] = {
AP_INIT_TAKE12("samplename", set_name, NULL, OR_AUTHCFG|OR_LIMIT, "the name"),
AP_INIT_RAW_ARGS("<SampleSet", start_set, NULL, RSRC_CONF, "a set"),
AP_INIT_RAW_ARGS("<SampleShort", start_set, NULL, RSRC_CONF, "Short form of the set"),
{ NULL }
};
AP_DECLARE_MODULE(sample) = { STANDARD20_MODULE_STUFF, sample_cmds, hooks };
`,
    "modules/examples/mod_demo.c": `
static const command_rec demo_cmds[] = {
AP_INIT_FLAG("DemoSwitch", set_demo, NULL, RSRC_CONF, "a demo"),
{ NULL }
};
AP_DECLARE_MODULE(demo) = { STANDARD20_MODULE_STUFF, demo_cmds, hooks };
`,
    "server/mpm/worker/worker.c": `
static const command_rec worker_cmds[] = {
AP_INIT_TAKE1("ListenBacklog", ap_set_listenbacklog, NULL, RSRC_CONF, "Queue length"),
{ NULL }
};
AP_DECLARE_MODULE(mpm_worker) = { MPM20_MODULE_STUFF, worker_cmds, hooks };
`,
  };

  /** The catalog of the sample files with some of the overrides filled in. */
  const catalogWith = (overrides: Partial<Overrides>) =>
    buildCatalog(
      readManual(readFrom(MANUAL_FILES)),
      readCTables(tree(cFiles)),
      {
        ...NO_OVERRIDES,
        ...overrides,
      },
    );
  const built = buildCatalog(
    readManual(readFrom(MANUAL_FILES)),
    readCTables(tree(cFiles)),
    NO_OVERRIDES,
  );
  const entry = (name: string, section = false) => {
    const found = built.data.directives.find(
      (item) => item.name === name && item.section === section,
    );
    if (!found) throw new Error(`no entry ${name}`);
    return found;
  };
  const moduleNamed = (name: string) =>
    built.data.modules.find((module) => module.name === name);

  it("has nothing fatal to report", () => {
    expect(fatalProblems(built.problems)).toEqual([]);
    expect(built.data.httpdVersion).toBe("2.4.99");
  });

  it("gives the core module the identifier and file of the source", () => {
    expect(moduleNamed("core")).toMatchObject({
      identifier: "core_module",
      sourceFile: "core.c",
      builtIn: true,
    });
    expect(moduleNamed("mod_sample")).toMatchObject({
      identifier: "sample_module",
      sourceFile: "mod_sample.c",
      builtIn: false,
    });
    expect(moduleNamed("mpm_common")).toMatchObject({
      identifier: null,
      sourceFile: null,
      builtIn: false,
    });
  });

  it("adds the table's facts to a manual entry", () => {
    expect(entry("Directory", true)).toMatchObject({
      module: "core",
      contexts: ["server config", "virtual host"],
      args: "RAW_ARGS",
      allowed: { serverLevel: true, directoryLevel: false, htaccess: false },
      forbidden: [
        "NOT_IN_LIMIT",
        "NOT_IN_DIRECTORY",
        "NOT_IN_LOCATION",
        "NOT_IN_FILES",
        "NOT_IN_PROXY",
      ],
      deprecated: null,
      conditional: false,
    });
    expect(entry("Directory", true).providers).toBeUndefined();
    expect(entry("ContentDigest")).toMatchObject({
      args: "FLAG",
      allowed: {
        serverLevel: true,
        htaccess: true,
        allowOverride: ["Options"],
      },
      forbidden: [],
    });
    expect(entry("ContentDigest").summary).toBeUndefined();
  });

  it("matches names without regard to case and keeps the table's spelling", () => {
    expect(entry("SampleName")).toMatchObject({
      args: "TAKE12",
      tableName: "samplename",
      allowed: { serverLevel: false, allowOverride: ["AuthConfig", "Limit"] },
      deprecated: "Use Directory instead.",
      summary: "Sets the name.",
    });
    expect(entry("ListenBackLog")).toMatchObject({
      module: "mpm_common",
      tableName: "ListenBacklog",
      providers: ["mpm_worker_module"],
    });
  });

  it("adds the names that only the tables know", () => {
    expect(entry("OldName")).toMatchObject({
      module: "core",
      undocumented: true,
      description: "Deprecated name of NewName",
      // Nothing better is known, so the help text is the note.
      deprecated: "Deprecated name of NewName.",
      syntax: "OldName ...",
      contexts: ["server config", "virtual host"],
      args: "TAKE1",
      docUrl: "https://httpd.apache.org/docs/2.4/mod/core.html",
      status: "Core",
    });
    expect(entry("Port")).toMatchObject({
      removed: "Port was replaced with Listen",
      deprecated: null,
      undocumented: true,
    });
    expect(entry("SampleShort", true)).toMatchObject({
      module: "mod_sample",
      syntax: "<SampleShort ...> ... </SampleShort>",
      undocumented: true,
    });
    expect(entry("OnlyThere").conditional).toBe(true);
  });

  it("takes the best note there is for a deprecated name", () => {
    // The manual's own note comes before everything else.
    expect(entry("SampleName").deprecated).toBe("Use Directory instead.");
    // Then what the upgrading page says about the name.
    expect(entry("FormerName").deprecated).toBe(
      "FormerName has been renamed to LaterName. The old name is still supported.",
    );
    // Then the warning the handler logs.
    expect(entry("WarnedName").deprecated).toBe(
      "WarnedName is obsolete and will be ignored.",
    );
    // Then the help text, without the word that only marks it.
    expect(entry("MarkedName").deprecated).toBe(
      "This name has no longer an effect.",
    );
    expect(entry("CountName").deprecated).toBe("Number of files to keep.");
    // A name nothing calls old is not deprecated, whatever the page says.
    expect(entry("ContentDigest").deprecated).toBeNull();
  });

  it("adds the names of httpd 2.2 that the upgrading page says are gone", () => {
    expect(built.counts.gone).toEqual([
      "GoneLog",
      "GoneLogLevel",
      "OldLockFile",
      "OtherLock",
      "SampleLevel",
    ]);
    expect(entry("OldLockFile")).toEqual({
      name: "OldLockFile",
      section: false,
      module: "core",
      description:
        "Directives OldLockFile and OtherLock have been replaced with a single ContentDigest directive.",
      syntax: "OldLockFile ...",
      default: null,
      contexts: [],
      override: [],
      status: null,
      compatibility: null,
      docUrl: "https://httpd.apache.org/docs/2.4/upgrading.html#config",
      args: null,
      allowed: null,
      forbidden: [],
      deprecated: null,
      conditional: false,
      removed:
        "Directives OldLockFile and OtherLock have been replaced with a single ContentDigest directive.",
      removedIn: "2.4",
      undocumented: true,
    });
    expect(entry("GoneLogLevel")).toMatchObject({
      removed:
        "The GoneLog and GoneLogLevel directives have been removed. Use ContentDigest now.",
      docUrl: "https://httpd.apache.org/docs/2.4/upgrading.html#misc",
    });
    // They are no names of the manual or the tables.
    expect(built.counts.manualOnly).toEqual([]);
    expect(built.counts.tableOnlyAdded).not.toContain("OldLockFile");
  });

  it("applies what earlier releases did differently", () => {
    const overrides: Overrides = {
      earlierProviders: [
        {
          directive: "ContentDigest",
          provider: "sample_module",
          before: "2.4.50",
        },
      ],
      earlierReadTime: [{ directive: "SampleName", before: "2.4.60" }],
      formerNames: [
        {
          name: "SampleFormer",
          removedIn: "2.4.70",
          page: "mod_sample",
          advice: "SampleFormer never did anything. Remove the line.",
        },
      ],
    };
    const result = buildCatalog(
      readManual(readFrom(MANUAL_FILES)),
      readCTables(tree(cFiles)),
      overrides,
    );
    expect(fatalProblems(result.problems)).toEqual([]);
    const found = (name: string) =>
      result.data.directives.find((item) => item.name === name);
    expect(found("ContentDigest")).toMatchObject({
      earlierProviders: { sample_module: "2.4.50" },
    });
    // The module is not listed as a provider of this release.
    expect(found("ContentDigest")?.providers).toBeUndefined();
    expect(found("SampleName")?.execOnReadBefore).toBe("2.4.60");
    expect(found("SampleFormer")).toMatchObject({
      module: "core",
      removed: "SampleFormer never did anything. Remove the line.",
      removedIn: "2.4.70",
      docUrl: "https://httpd.apache.org/docs/2.4/mod/mod_sample.html",
      args: null,
      undocumented: true,
    });
    expect(result.counts.gone).toContain("SampleFormer");
    // Without them the entries carry no such field.
    expect(entry("ContentDigest").earlierProviders).toBeUndefined();
    expect(entry("SampleName").execOnReadBefore).toBeUndefined();
    const text = serializeCatalog(result.data);
    expect(JSON.parse(text)).toEqual(result.data);
  });

  /** The fatal problems of a build with these overrides, as kind and name. */
  const stale = (overrides: Partial<Overrides>): string[] =>
    fatalProblems(
      buildCatalog(
        readManual(readFrom(MANUAL_FILES)),
        readCTables(tree(cFiles)),
        { ...NO_OVERRIDES, ...overrides },
      ).problems,
    ).map((problem) => `${problem.kind}: ${problem.message.split(":")[0]}`);

  it("stops the build on an override that no longer applies", () => {
    // The module defines the name in this release.
    expect(
      stale({
        earlierProviders: [
          {
            directive: "SampleName",
            provider: "sample_module",
            before: "2.4.50",
          },
        ],
      }),
    ).toEqual(["stale-override: SampleName"]);
    // No such directive, or no such module.
    expect(
      stale({
        earlierProviders: [
          { directive: "Missing", provider: "sample_module", before: "2.4.50" },
          {
            directive: "ContentDigest",
            provider: "missing_module",
            before: "2.4.50",
          },
        ],
      }),
    ).toEqual(["stale-override: Missing", "stale-override: ContentDigest"]);
    expect(
      stale({ earlierReadTime: [{ directive: "Missing", before: "2.4.60" }] }),
    ).toEqual(["stale-override: Missing"]);
    // The release has the name again.
    expect(
      stale({
        formerNames: [
          {
            name: "ContentDigest",
            removedIn: "2.4.70",
            page: "core",
            advice: "Gone.",
          },
        ],
      }),
    ).toEqual(["stale-override: ContentDigest"]);
    expect(
      stale({
        formerNames: [
          {
            name: "SampleFormer",
            removedIn: "2.4.70",
            page: "mod_missing",
            advice: "Gone.",
          },
        ],
      }),
    ).toEqual(["stale-override: SampleFormer"]);
  });

  it("uses the overrides of the real release unless told otherwise", () => {
    // None of their names is in this tree, so each one is reported.
    const result = buildCatalog(
      readManual(readFrom(MANUAL_FILES)),
      readCTables(tree(cFiles)),
    );
    expect(
      result.problems.filter((problem) => problem.kind === "stale-override"),
    ).toHaveLength(
      OVERRIDES.earlierProviders.length +
        OVERRIDES.earlierReadTime.length +
        OVERRIDES.formerNames.length +
        (OVERRIDES.remedies?.length ?? 0),
    );
    // And the names this tree deprecates or refuses have no advice there.
    expect(
      result.problems
        .filter((problem) => problem.kind === "missing-remedy")
        .map((problem) => problem.message.split(":")[0]),
    ).toEqual(expect.arrayContaining(["SampleName", "OldName"]));
  });

  it("writes down what to do about a name that is gone or deprecated", () => {
    // Without the list nothing is written and nothing is asked for.
    const without = catalogWith({});
    expect(fatalProblems(without.problems)).toEqual([]);
    expect(
      without.data.directives.some((item) => item.advice !== undefined),
    ).toBe(false);
    // With it, every such name needs an entry.
    const needed = without.data.directives
      .filter((item) => item.removed !== undefined || item.deprecated !== null)
      .map((item) => item.name);
    expect(needed).toEqual(expect.arrayContaining(["SampleName", "Port"]));
    const empty = catalogWith({ remedies: [] });
    expect(
      fatalProblems(empty.problems)
        .map((problem) => `${problem.kind}: ${problem.message.split(":")[0]}`)
        .toSorted(),
    ).toEqual(needed.map((name) => `missing-remedy: ${name}`).toSorted());
    const remedies = needed.map((name) => ({
      name: name.toLowerCase(),
      replacedBy: name === "Port" ? ["ContentDigest"] : [],
      advice:
        name === "Port" ? "Use ContentDigest instead." : "Remove the line.",
    }));
    const full = catalogWith({ remedies });
    expect(fatalProblems(full.problems)).toEqual([]);
    const port = full.data.directives.find((item) => item.name === "Port");
    expect(port).toMatchObject({
      advice: "Use ContentDigest instead.",
      replacedBy: ["ContentDigest"],
    });
    const sample = full.data.directives.find(
      (item) => item.name === "SampleName",
    );
    expect(sample?.advice).toBe("Remove the line.");
    expect(sample && "replacedBy" in sample).toBe(false);
    // A name nothing is wrong with gets neither field.
    const fine = full.data.directives.find(
      (item) => item.name === "ContentDigest",
    );
    expect(fine && ("advice" in fine || "replacedBy" in fine)).toBe(false);
    // The fields survive the trip through the file.
    expect(JSON.parse(serializeCatalog(full.data))).toEqual(full.data);
    expect(serializeCatalog(full.data)).toContain(
      '"advice":"Use ContentDigest instead.","replacedBy":["ContentDigest"]',
    );

    const problemsOf = (changed: (typeof remedies)[number]) =>
      fatalProblems(
        catalogWith({
          remedies: [
            ...remedies.filter((remedy) => remedy.name !== changed.name),
            changed,
          ],
        }).problems,
      ).map((problem) => `${problem.kind}: ${problem.message.split(":")[0]}`);
    // The name to use instead must be one the release has, spelt its way,
    // and not one that is deprecated itself.
    expect(
      problemsOf({ name: "port", replacedBy: ["Listn"], advice: "Use it." }),
    ).toEqual(["stale-override: Port"]);
    expect(
      problemsOf({
        name: "port",
        replacedBy: ["contentdigest"],
        advice: "Use it.",
      }),
    ).toEqual(["stale-override: Port"]);
    expect(
      problemsOf({
        name: "port",
        replacedBy: ["SampleName"],
        advice: "Use it.",
      }),
    ).toEqual(["stale-override: Port"]);
    // The advice is whole sentences.
    expect(
      problemsOf({ name: "port", replacedBy: [], advice: "use Listen" }),
    ).toEqual(["stale-override: Port"]);
    // A remedy for a name nothing is wrong with is out of date.
    expect(
      problemsOf({
        name: "ContentDigest",
        replacedBy: [],
        advice: "Remove the line.",
      }),
    ).toEqual(["stale-override: ContentDigest"]);
  });

  it("writes down the handler's test of the path", () => {
    const withBase = {
      ...cFiles,
      "modules/sample/mod_base.c": `
static const char *set_base(cmd_parms *cmd, void *dummy, const char *arg)
{
    if (cmd->path == NULL) {
        return "SampleBase: only valid in per-directory config files";
    }
    return NULL;
}
static const command_rec base_cmds[] = {
AP_INIT_TAKE1("SampleBase", set_base, NULL, OR_FILEINFO, "the base"),
{ NULL }
};
AP_DECLARE_MODULE(sample) = { STANDARD20_MODULE_STUFF, base_cmds, hooks };
`,
    };
    const result = buildCatalog(
      readManual(readFrom(MANUAL_FILES)),
      readCTables(tree(withBase)),
      NO_OVERRIDES,
    );
    const base = result.data.directives.find(
      (item) => item.name === "SampleBase",
    );
    expect(base?.pathCheck).toBe("required");
    expect(entry("ContentDigest").pathCheck).toBeUndefined();
    expect(serializeCatalog(result.data)).toContain('"pathCheck":"required"');
  });

  it("leaves out internal names and names of modules without a page", () => {
    const names = built.data.directives.map((item) => item.name);
    expect(names).not.toContain("Internal____Hack");
    expect(names).not.toContain("DemoSwitch");
    expect(built.counts.tableOnlySkipped.toSorted()).toEqual([
      "DemoSwitch",
      "Internal____Hack",
    ]);
    expect(built.counts.manualOnly).toEqual([]);
    expect(built.counts.matched).toBe(5);
  });

  it("sorts by name and writes one record per line", () => {
    const names = built.data.directives.map((item) => item.name.toLowerCase());
    expect(names).toEqual(names.toSorted());
    const text = serializeCatalog(built.data);
    expect(JSON.parse(text)).toEqual(built.data);
    const lines = text.split("\n");
    expect(lines).toHaveLength(
      built.data.modules.length + built.data.directives.length + 8,
    );
    expect(
      lines.filter((line) => line.startsWith('{"name":"Directory"')),
    ).toHaveLength(1);
    expect(text.endsWith("]\n}\n")).toBe(true);
  });

  it("reports a manual module that the source does not declare", () => {
    const withoutSample = { ...cFiles, "modules/sample/mod_sample.c": "" };
    const result = buildCatalog(
      readManual(readFrom(MANUAL_FILES)),
      readCTables(tree(withoutSample)),
      NO_OVERRIDES,
    );
    expect(
      fatalProblems(result.problems).map((problem) => problem.kind),
    ).toEqual(["module-not-in-source"]);
    const lost = result.data.directives.find(
      (item) => item.name === "SampleName",
    );
    expect(lost).toMatchObject({ args: null, allowed: null, forbidden: [] });
    expect(result.counts.manualOnly).toEqual(["SampleName", "SampleSet"]);
  });

  it("reports two definitions that disagree", () => {
    const twice = {
      ...cFiles,
      "modules/sample/mod_other.c": `
static const command_rec other_cmds[] = {
AP_INIT_TAKE2("SampleName", set_name, NULL, OR_AUTHCFG|OR_LIMIT, "the name"),
{ NULL }
};
AP_DECLARE_MODULE(demo) = { STANDARD20_MODULE_STUFF, other_cmds, hooks };
`,
    };
    const result = buildCatalog(
      readManual(readFrom(MANUAL_FILES)),
      readCTables(tree(twice)),
      NO_OVERRIDES,
    );
    expect(result.problems.map((problem) => problem.kind)).toContain(
      "inconsistent-definitions",
    );
  });
});

const definition = (
  conditions: string[],
  identifier = "core_module",
  file = "server/core.c",
): CEntry => ({
  name: "X",
  section: false,
  kind: "TAKE1",
  mask: 128,
  handler: "set_x",
  help: null,
  file,
  line: 1,
  conditions,
  modules: [{ identifier, file }],
  forbidden: null,
  notice: null,
  pathCheck: null,
});

describe("names that only some builds have", () => {
  it("is false for a plain definition and for none at all", () => {
    expect(isConditional([definition([])])).toBe(false);
    expect(isConditional([])).toBe(false);
  });

  it("is true under a preprocessor condition", () => {
    expect(isConditional([definition(["defined(HAVE_SRP)"])])).toBe(true);
  });

  it("is false when both sides of an #ifdef define the name", () => {
    expect(
      isConditional([
        definition(["defined(RLIMIT_CPU)"]),
        definition(["!(defined(RLIMIT_CPU))"]),
      ]),
    ).toBe(false);
    // Two different conditions do not cover every build.
    expect(
      isConditional([
        definition(["defined(A)"]),
        definition(["!(defined(B))"]),
      ]),
    ).toBe(true);
  });

  it("is true for a module of one operating system, unless another module has it too", () => {
    const winnt = definition(
      [],
      "mpm_winnt_module",
      "server/mpm/winnt/mpm_winnt.c",
    );
    const event = definition(
      [],
      "mpm_event_module",
      "server/mpm/event/event.c",
    );
    expect(isConditional([winnt])).toBe(true);
    expect(isConditional([winnt, event])).toBe(false);
  });
});

describe("problems", () => {
  it("lets the known spelling difference pass and stops on the rest", () => {
    const problems = [
      { kind: "stub-spelling", message: "a" },
      { kind: "unresolved-stub", message: "b" },
      { kind: "unresolved-name", message: "c" },
      { kind: "unknown-flag", message: "d" },
      { kind: "unknown-table-item", message: "e" },
    ] as const;
    expect(fatalProblems(problems).map((problem) => problem.message)).toEqual([
      "b",
      "c",
      "d",
      "e",
    ]);
  });
});

describe("the notice and the license", () => {
  const upstream = [
    "Apache HTTP Server\nCopyright 2031 The Apache Software Foundation.",
    "This product includes software developed at\nThe Apache Software Foundation (https://www.apache.org/).",
    "Portions of this software were developed at the National Center\nfor Supercomputing Applications (NCSA).",
    "This software contains code derived from the RSA Data Security\nInc. MD5 Message-Digest Algorithm.",
    "This software contains code derived from the PCRE library pcreposix.c\nsource code.",
  ].join("\n\n");

  it("names the release and keeps the notices that concern the data", () => {
    const notice = noticeText("2.4.99", `${upstream}\n`);
    expect(notice).toContain("version 2.4.99");
    expect(notice).toContain("Copyright 2031 The Apache Software Foundation.");
    expect(notice).toContain("National Center");
    expect(notice).toContain("The data was converted");
    // All three parts of the release that the build reads are named.
    expect(notice).toContain("docs/manual/mod/*.xml");
    expect(notice).toContain("docs/manual/upgrading.xml");
    expect(notice).toContain("command tables");
    expect(notice).not.toMatch(/MD5|PCRE/);
    expect(notice.split("\n\n")).toHaveLength(5);
    expect(
      notice.endsWith("(https://www.apache.org/licenses/LICENSE-2.0).\n"),
    ).toBe(true);
  });

  it("cuts the license text before the licenses of bundled code", () => {
    const license =
      "                                 Apache License\n   limitations under the License.\n\n\n\nAPACHE HTTP SERVER SUBCOMPONENTS: \n\nFor the mod_mime_magic component:\n";
    expect(apacheLicenseText(license)).toBe(
      "                                 Apache License\n   limitations under the License.\n",
    );
    expect(apacheLicenseText("Only the license\n")).toBe("Only the license\n");
  });
});
