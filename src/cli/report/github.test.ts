import { describe, expect, it } from "vitest";
import { github } from "./github.ts";
import { cleanRun, crashedRun, sampleRun } from "./test-run.ts";

describe("github", () => {
  it("writes one workflow command for each finding and each unreadable path", () => {
    expect(github(sampleRun)).toBe(
      [
        "::error file=missing.conf::No such file or folder.",
        "::error file=conf/httpd.conf,line=3,col=1,endColumn=4,title=no-foo::Foo is not allowed here. Use Bar.",
        "::warning file=conf/httpd.conf,line=12,col=5,endColumn=8,title=odd-baz::Baz is odd.",
        "::notice file=conf/httpd.conf,line=100,col=1,endColumn=4,title=note-qux::Qux is worth a look.",
        // An empty range has no end column.
        "::notice file=conf/httpd.conf,line=101,col=1,title=tip-quux::Quux could be shorter.",
        // More than one line: no columns. The file name and the message are escaped.
        "::warning file=sites/a b%2Cc%3Ad.conf,line=1,endLine=3,title=wide-section::Wide: 50%25, done%0Anow.",
        "",
      ].join("\n"),
    );
  });

  it("writes an error on the file for a rule that crashed there", () => {
    expect(github(crashedRun).split("\n")[0]).toBe(
      '::error file=conf/clean.conf,title=odd-baz::Bug in httpd-config-tools: the rule "odd-baz" crashed on conf/clean.conf (boom). Its findings are missing; the other rules ran. Please report this.',
    );
    expect(github(crashedRun).split("\n")).toHaveLength(7);
  });

  it("writes nothing when nothing was found", () => {
    expect(github(cleanRun)).toBe("");
  });

  it("escapes a carriage return and a percent sign in a file name", () => {
    expect(
      github({
        reports: [],
        failures: [{ file: "100%.conf", message: "a\r\nb" }],
        crashes: [],
      }),
    ).toBe("::error file=100%25.conf::a%0D%0Ab\n");
  });
});
