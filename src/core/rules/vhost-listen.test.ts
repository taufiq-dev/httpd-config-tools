import { describe, expect, it } from "vitest";
import { conf } from "../analysis/test-support.ts";
import type { Range } from "../ast.ts";
import type { Diagnostic, Fix } from "../diagnostic.ts";
import { lint, type LintOptions } from "../lint.ts";
import { allRules } from "./index.ts";
import { timedLint } from "../../../test/timed-lint.ts";
import { cpuMs } from "../testing/cpu-time.ts";

/** Lints as the fixtures do: a whole configuration whose modules are all loaded. */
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

const textAt = (text: string, range: Range): string =>
  text.slice(range.start.offset, range.end.offset);

function applyFix(text: string, fix: Fix): string {
  const edits = fix.edits.toSorted(
    (a, b) => b.range.start.offset - a.range.start.offset,
  );
  let result = text;
  for (const edit of edits) {
    result =
      result.slice(0, edit.range.start.offset) +
      edit.newText +
      result.slice(edit.range.end.offset);
  }
  return result;
}

const lines = (diagnostics: Diagnostic[]): number[] =>
  diagnostics.map((diagnostic) => diagnostic.range.start.line + 1);

/** The lines of a virtual host with a name. */
const host = (address: string, name: string): string[] => [
  `<VirtualHost ${address}>`,
  `    ServerName ${name}`,
  "</VirtualHost>",
];

/** A named host in front, so that an unnamed one behind it is not the fallback of its address. */
const NAMED = host("*:80", "first.example.com");

describe("vhost-without-servername", () => {
  const id = "vhost-without-servername";

  it("warns on every unnamed host of one address and names the other block", () => {
    const text = conf(
      "<VirtualHost *:80>",
      '    DocumentRoot "/srv/www/a"',
      "</VirtualHost>",
      "<VirtualHost _default_:80>",
      '    DocumentRoot "/srv/www/b"',
      "</VirtualHost>",
    );
    const found = run(id, text);
    expect(found.map((d) => d.severity)).toEqual(["warning", "warning"]);
    expect(found.map((d) => textAt(text, d.range))).toEqual([
      "VirtualHost",
      "VirtualHost",
    ]);
    expect(found[0]!.message).toBe(
      "This virtual host and the one on line 4 for the same address have no ServerName, so both take the main server's name and only the first is ever chosen by it. Give each one a ServerName.",
    );
    expect(found[1]!.message).toContain("the one on line 1 ");
  });

  // Fresh installations have one such host for each port. It answers
  // whatever no other host does, and that needs no name.
  it("stays silent on the first host of an address", () => {
    for (const address of ["*:80", "_default_:443", "*:80 *:443"]) {
      const alone = conf(`<VirtualHost ${address}>`, "</VirtualHost>");
      expect(run(id, alone)).toEqual([]);
      expect(run(id, alone, { wholeConfig: false })).toEqual([]);
      const others = conf(...host("*:80", "www.example.com"));
      expect(run(id, alone + others)).toEqual([]);
    }
  });

  it("gives a note for a first host that has other names", () => {
    const found = run(
      id,
      conf(
        "<VirtualHost *:80>",
        "    ServerAlias www.example.com",
        "</VirtualHost>",
      ),
    );
    expect(found.map((d) => d.severity)).toEqual(["information"]);
  });

  it("gives a note for a single unnamed host below a named one", () => {
    const found = run(
      id,
      conf(...NAMED, "<VirtualHost *:80>", "</VirtualHost>"),
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("information");
    expect(found[0]!.message).toBe(
      "This virtual host has no ServerName and takes the main server's name. Add a ServerName so that it is clear which requests it answers.",
    );
  });

  it("does not count unnamed hosts on different addresses together", () => {
    const found = run(
      id,
      conf(
        "<VirtualHost *:80>",
        "</VirtualHost>",
        "<VirtualHost *:8080>",
        "</VirtualHost>",
      ),
    );
    expect(found).toEqual([]);
  });

  it("counts unnamed hosts together that share one of their addresses", () => {
    // Both go by the main server's name on *:80, so the second is never chosen there.
    const text = conf(
      "<VirtualHost *:80 *:8080>",
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "</VirtualHost>",
      "<VirtualHost *:8081>",
      "</VirtualHost>",
    );
    const found = run(id, text);
    expect(found.map((d) => d.severity)).toEqual(["warning", "warning"]);
    expect(found[0]!.message).toBe(
      "This virtual host and the one on line 3 for *:80 have no ServerName, so both take the main server's name and only the first is ever chosen by it. Give each one a ServerName.",
    );
    expect(found[1]!.message).toContain(
      "the one on line 1 for the same address have",
    );
  });

  it("looks at every address of the tag for one that is shared", () => {
    const found = run(
      id,
      conf(
        "<VirtualHost *:8080 *:80>",
        "</VirtualHost>",
        "<VirtualHost *:80>",
        "</VirtualHost>",
      ),
    );
    expect(found.map((d) => d.severity)).toEqual(["warning", "warning"]);
    expect(found[0]!.message).toContain("the one on line 3 for *:80 have");
  });

  it("names the first other host when three share an address", () => {
    const found = run(
      id,
      conf(
        "<VirtualHost *:80>",
        "</VirtualHost>",
        "<VirtualHost *:80>",
        "</VirtualHost>",
        "<VirtualHost *:80>",
        "</VirtualHost>",
      ),
    );
    expect(found.map((d) => /line (\d+)/.exec(d.message)![1])).toEqual([
      "3",
      "1",
      "1",
    ]);
  });

  it("does not count hosts together that stand under different conditions", () => {
    const found = run(
      id,
      conf(
        "<IfDefine BLUE>",
        "<VirtualHost *:80>",
        "</VirtualHost>",
        "</IfDefine>",
        "<IfDefine !BLUE>",
        "<VirtualHost *:80>",
        "</VirtualHost>",
        "</IfDefine>",
      ),
    );
    expect(found).toEqual([]);
  });

  // The server refuses a line such as "ServerNmae www.example.com", and a
  // syntax rule reports it. The host has a name line, a broken one.
  it("stays silent when the host has a ServerName line that the server cannot read", () => {
    for (const line of [
      "\u00a0\u00a0ServerName www.example.com",
      "    ServerName\u00a0www.example.com",
      "    ServerNmae www.example.com",
      "    SeverName www.example.com",
      "    ServerName: www.example.com",
      "    <IfModule mod_ssl.c>\n        ServerNam www.example.com\n    </IfModule>",
    ]) {
      const text = conf("<VirtualHost *:80>", line, "</VirtualHost>");
      expect(run(id, text)).toEqual([]);
      // Another rule has the line.
      const others = lint(text, {
        wholeConfig: true,
        assumeModulesLoaded: true,
      });
      expect(others.diagnostics.map((d) => d.rule)).toContain(
        line.includes("\u00a0") ? "no-break-space" : "unknown-directive",
      );
    }
  });

  it("still reports a host whose other lines only look a little like ServerName", () => {
    for (const line of [
      "    ServerAlias www.example.com",
      "    ServerAdmin webmaster@example.com",
      "    ServerPath /site",
      '    <Directory "/srv/www">\n        ServerNmae www.example.com\n    </Directory>',
    ]) {
      const text = conf(...NAMED, "<VirtualHost *:80>", line, "</VirtualHost>");
      expect(run(id, text)).toHaveLength(1);
    }
  });

  it("warns about the DNS lookup for a host on one address", () => {
    const found = run(
      id,
      conf("<VirtualHost 192.0.2.10:80 [2001:db8::1]:80>", "</VirtualHost>"),
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      "This virtual host has no ServerName, so the server names it by a reverse DNS lookup of 192.0.2.10 at start-up and logs AH00549 when the lookup fails. Add a ServerName.",
    );
  });

  it("takes a list with one wildcard address as a wildcard host", () => {
    // The server gives such a host the main server's name without asking DNS.
    const found = run(
      id,
      conf(
        ...NAMED,
        "<VirtualHost 192.0.2.10:80 0.0.0.0:80>",
        "</VirtualHost>",
      ),
    );
    expect(found.map((d) => d.severity)).toEqual(["information"]);
  });

  it("accepts a ServerName inside a conditional section", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    <IfDefine LIVE>",
      "        ServerName www.example.com",
      "    </IfDefine>",
      "</VirtualHost>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("leaves a tag alone that has a note after a # in it", () => {
    // The server reads "#" and "intranet" as host names and drops them when DNS has none.
    const text = conf(
      "<VirtualHost 192.0.2.10:80 # intranet>",
      "</VirtualHost>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("stays silent when the host pulls in lines from elsewhere", () => {
    for (const line of ["Use SiteName a", 'Include "conf/name.conf"']) {
      expect(
        run(id, conf("<VirtualHost *:80>", `    ${line}`, "</VirtualHost>")),
      ).toEqual([]);
    }
  });

  it("stays silent when the address or the body comes from a template", () => {
    expect(
      run(id, conf("<VirtualHost {{address}}:80>", "</VirtualHost>"), {
        templates: true,
      }),
    ).toEqual([]);
    const body = conf(
      "<VirtualHost *:80>",
      "    {{#if name}}",
      "    {{/if}}",
      "</VirtualHost>",
    );
    expect(run(id, body)).toEqual([]);
  });

  it("stays silent for a host inside a macro", () => {
    const text = conf(
      "<Macro Site $port>",
      "    <VirtualHost *:$port>",
      "    </VirtualHost>",
      "</Macro>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("reports in a fragment too, since the line must be inside the host", () => {
    const text = conf(...NAMED, "<VirtualHost *:80>", "</VirtualHost>");
    expect(run(id, text, { wholeConfig: false })).toHaveLength(1);
  });

  it("can be switched off or given another severity", () => {
    const text = conf(...NAMED, "<VirtualHost *:80>", "</VirtualHost>");
    expect(run(id, text, { rules: { [id]: "off" } })).toEqual([]);
    expect(run(id, text, { rules: { [id]: "error" } })[0]!.severity).toBe(
      "error",
    );
  });
});

describe("a <VirtualHost> tag without its >", () => {
  it("is left to the syntax rule, which reports that the server refuses it", () => {
    const text = conf(...NAMED, "<VirtualHost *:80", ">", "</VirtualHost>");
    const result = lint(text, { wholeConfig: true, assumeModulesLoaded: true });
    expect(result.diagnostics.map((d) => d.rule)).toContain(
      "missing-closing-bracket",
    );
    expect(run("vhost-without-servername", text)).toEqual([]);
    // With the ">" the block is read and has no name.
    expect(
      run(
        "vhost-without-servername",
        conf(...NAMED, "<VirtualHost *:80>", "</VirtualHost>"),
      ),
    ).toHaveLength(1);
  });
});

describe("vhost-duplicate-servername", () => {
  const id = "vhost-duplicate-servername";

  it("underlines the name in the later block and says who wins", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "    ServerName https://A.Example.com:443",
      "</VirtualHost>",
    );
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(textAt(text, found[0]!.range)).toBe("https://A.Example.com:443");
    expect(found[0]!.message).toBe(
      "The virtual host on line 1 already answers to a.example.com on *:80 and the first one wins, so this section is never chosen for that name there. Change the name here, or remove this section.",
    );
  });

  it("underlines the one alias that collides", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "    ServerAlias *.a.example.com",
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "    ServerName b.example.com",
      "    ServerAlias www.b.example.com *.A.example.com a.example.com",
      "</VirtualHost>",
    );
    const found = run(id, text);
    expect(found.map((d) => textAt(text, d.range))).toEqual([
      "*.A.example.com",
      "a.example.com",
    ]);
  });

  it("takes _default_ and * as the same address", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "</VirtualHost>",
      "<VirtualHost _default_:80>",
      "    ServerName a.example.com",
      "</VirtualHost>",
    );
    expect(lines(run(id, text))).toEqual([5]);
  });

  it("compares per address when a block has several", () => {
    const text = conf(
      "<VirtualHost *:443>",
      "    ServerName a.example.com",
      "</VirtualHost>",
      "<VirtualHost *:80 *:443>",
      "    ServerName a.example.com",
      "</VirtualHost>",
    );
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("on *:443 and");
  });

  it("reports the ServerName line that a later one replaces", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "    ServerName www.a.example.com",
      "</VirtualHost>",
    );
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(textAt(text, found[0]!.range)).toBe("a.example.com");
    expect(found[0]!.range.start.line).toBe(1);
    expect(found[0]!.message).toBe(
      "The ServerName on line 3 replaces this one, so the virtual host does not answer to a.example.com. Use ServerAlias for a second name.",
    );
  });

  it("leaves two ServerName lines alone when they are alternatives or the same", () => {
    const alternatives = conf(
      "<VirtualHost *:80>",
      "    <IfDefine LIVE>",
      "        ServerName www.example.com",
      "    </IfDefine>",
      "    <IfDefine !LIVE>",
      "        ServerName test.example.com",
      "    </IfDefine>",
      "</VirtualHost>",
    );
    expect(run(id, alternatives)).toEqual([]);
    const same = conf(
      "<VirtualHost *:80>",
      "    ServerName www.example.com",
      "    ServerName WWW.example.com",
      "</VirtualHost>",
    );
    expect(run(id, same)).toEqual([]);
  });

  it("leaves hosts alone that stand under different conditions", () => {
    const text = conf(
      "<IfDefine BLUE>",
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "</VirtualHost>",
      "</IfDefine>",
      "<IfDefine GREEN>",
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "</VirtualHost>",
      "</IfDefine>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("compares hosts under the same condition", () => {
    const text = conf(
      "<IfModule mod_ssl.c>",
      "<VirtualHost *:443>",
      "    ServerName a.example.com",
      "</VirtualHost>",
      "</IfModule>",
      "<IfModule mod_ssl.c>",
      "<VirtualHost *:443>",
      "    ServerName a.example.com",
      "</VirtualHost>",
      "</IfModule>",
    );
    expect(lines(run(id, text))).toEqual([8]);
  });

  it("fills in Define values and skips names it cannot know", () => {
    const known = conf(
      "Define SITE example.com",
      "Define PORT 8080",
      "<VirtualHost *:${PORT}>",
      "    ServerName www.${SITE}",
      "</VirtualHost>",
      "<VirtualHost *:8080>",
      "    ServerName www.example.com",
      "</VirtualHost>",
    );
    expect(lines(run(id, known))).toEqual([7]);
    const unknown = conf(
      "<VirtualHost *:80>",
      "    ServerName ${SITE_A}",
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "    ServerName ${SITE_A}",
      "</VirtualHost>",
    );
    expect(run(id, unknown)).toEqual([]);
  });

  it("stays silent across template tags", () => {
    const text = conf(
      "{{#if blue}}",
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "</VirtualHost>",
      "{{else}}",
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "</VirtualHost>",
      "{{/if}}",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("reports in a fragment and can be switched off", () => {
    const text = conf(
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "</VirtualHost>",
      "<VirtualHost *:80>",
      "    ServerName a.example.com",
      "</VirtualHost>",
    );
    expect(run(id, text, { wholeConfig: false })).toHaveLength(1);
    expect(run(id, text, { rules: { [id]: "off" } })).toEqual([]);
  });
});

describe("vhost-port-not-listened", () => {
  const id = "vhost-port-not-listened";

  it("underlines the port and names it", () => {
    const text = conf(
      "Listen 80",
      "<VirtualHost *:8443>",
      "    ServerName a.example.com",
      "</VirtualHost>",
    );
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(textAt(text, found[0]!.range)).toBe("8443");
    expect(found[0]!.message).toBe(
      'No Listen line opens port 8443, so this virtual host never receives a request. Add "Listen 8443" or change the port.',
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("underlines the port of an IPv6 address", () => {
    const text = conf(
      "Listen 80",
      '<VirtualHost "[2001:db8::1]:8081">',
      "</VirtualHost>",
    );
    expect(textAt(text, run(id, text)[0]!.range)).toBe("8081");
  });

  it("reports a host only when none of its ports is open", () => {
    const partly = conf(
      "Listen 80",
      "<VirtualHost *:80 *:8443>",
      "</VirtualHost>",
    );
    expect(run(id, partly)).toEqual([]);
    const none = conf(
      "Listen 80",
      "<VirtualHost *:8443 192.0.2.10:8444>",
      "</VirtualHost>",
    );
    expect(run(id, none)[0]!.message).toContain("port 8443 or 8444,");
  });

  it("leaves a port alone that the server itself refuses", () => {
    // httpd -t: "The address or port is invalid". No Listen line can open such a port.
    for (const port of ["0", "65536", "99999"]) {
      const text = conf(
        "Listen 80",
        `<VirtualHost *:${port}>`,
        "</VirtualHost>",
      );
      expect(run(id, text)).toEqual([]);
    }
    const highest = conf(
      "Listen 80",
      "<VirtualHost *:65535>",
      "</VirtualHost>",
    );
    expect(run(id, highest)).toHaveLength(1);
  });

  it("stays silent when a Listen line has a port the server refuses", () => {
    // The file does not load, so nothing is known about the listeners.
    const text = conf("Listen 0", "<VirtualHost *:8443>", "</VirtualHost>");
    expect(run(id, text)).toEqual([]);
  });

  it("accepts an address for every port", () => {
    for (const address of ["*", "*:*", "_default_", "192.0.2.10"]) {
      const text = conf(
        "Listen 80",
        `<VirtualHost ${address}>`,
        "</VirtualHost>",
      );
      expect(run(id, text)).toEqual([]);
    }
  });

  it("counts a Listen with an address, a protocol or a Define value", () => {
    for (const listen of [
      "Listen 192.0.2.10:8443 https",
      "Listen [::]:8443",
      "Listen ${TLS_PORT}",
    ]) {
      const text = conf(
        "Define TLS_PORT 8443",
        listen,
        "<VirtualHost *:8443>",
        "</VirtualHost>",
      );
      expect(run(id, text)).toEqual([]);
    }
  });

  it("counts a Listen under a condition that may hold", () => {
    const text = conf(
      "Listen 80",
      "<IfDefine TLS>",
      "    Listen 443",
      "</IfDefine>",
      "<VirtualHost *:443>",
      "</VirtualHost>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("stays silent when a Listen line cannot be read", () => {
    const text = conf(
      "Listen 80",
      "Listen ${OTHER_PORT}",
      "<VirtualHost *:8443>",
      "</VirtualHost>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("stays silent when the Listen lines may be elsewhere", () => {
    const block = ["<VirtualHost *:8443>", "</VirtualHost>"];
    // No Listen line at all.
    expect(run(id, conf(...block))).toEqual([]);
    // A fragment.
    expect(
      run(id, conf("Listen 80", ...block), { wholeConfig: false }),
    ).toEqual([]);
    // Another file or a macro at the top level.
    expect(
      run(id, conf("Listen 80", 'Include "conf/ports.conf"', ...block)),
    ).toEqual([]);
    expect(run(id, conf("Listen 80", "Use Ports", ...block))).toEqual([]);
    // A file that says nothing about being whole, with an Include line.
    expect(
      lint(
        conf("Listen 80", "Include conf/ports.conf", ...block),
      ).diagnostics.filter((diagnostic) => diagnostic.rule === id),
    ).toEqual([]);
  });

  it("stays silent in a template", () => {
    const text = conf(
      "Listen 80",
      "{{#each ports}}",
      "Listen {{this}}",
      "{{/each}}",
      "<VirtualHost *:8443>",
      "</VirtualHost>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("stays silent when a template tag may add Listen lines", () => {
    const text = conf(
      "Listen 80",
      "{{> more-listeners}}",
      "<VirtualHost *:8443>",
      "</VirtualHost>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("can be switched off", () => {
    const text = conf("Listen 80", "<VirtualHost *:81>", "</VirtualHost>");
    expect(run(id, text)).toHaveLength(1);
    expect(run(id, text, { rules: { [id]: "off" } })).toEqual([]);
  });
});

describe("vhost-wildcard-port-mix", () => {
  const id = "vhost-wildcard-port-mix";

  it("notes the wider address once and counts the blocks behind it", () => {
    const text = conf(
      ...host("*:80", "a.example.com"),
      ...host("*:80", "b.example.com"),
      ...host("*:80", "c.example.com"),
      ...host("192.0.2.10:80", "d.example.com"),
    );
    const found = run(id, text);
    expect(found).toHaveLength(1);
    // A host for one address beside wildcard hosts is often meant.
    expect(found[0]!.severity).toBe("information");
    expect(found[0]!.range.start.line).toBe(0);
    expect(textAt(text, found[0]!.range)).toBe("*:80");
    expect(found[0]!.message).toBe(
      "The virtual host on line 10 answers every connection to 192.0.2.10:80, whatever the Host header says, so this section and the 2 other sections on *:80 only answer on other addresses. If both should answer there, write the same address in both tags.",
    );
  });

  // Hosting panels write one default host for every address without a site.
  it("stays silent on a default host that lists an address of its own beside *", () => {
    const customer = host("192.0.2.4:80", "a.example.com");
    const fallback = host("127.0.0.1:80 *:80", "panel.example.com");
    expect(run(id, conf(...fallback, ...customer))).toEqual([]);
    // Another host on the wildcard is still noted, at its own tag.
    const found = run(
      id,
      conf(...fallback, ...host("*:80", "b.example.com"), ...customer),
    );
    expect(found.map((d) => d.range.start.line)).toEqual([fallback.length]);
    expect(found[0]!.severity).toBe("information");
    // Without a socket that reaches it the default host gets nothing at all.
    const closed = run(
      id,
      conf(
        "Listen 192.0.2.4:80",
        ...host("192.0.2.9:80 *:80", "panel.example.com"),
        ...customer,
      ),
    );
    expect(closed.map((d) => d.severity)).toEqual(["warning"]);
  });

  it("notes a status host on the loopback address beside a public site", () => {
    const text = conf(
      'ServerRoot "/usr/local/apache2"',
      "Listen 80",
      ...host("*:80", "www.example.com"),
      ...host("127.0.0.1:80", "localhost"),
    );
    const found = run(id, text);
    expect(found.map((d) => d.severity)).toEqual(["information"]);
    expect(found[0]!.message).toBe(
      "The virtual host on line 6 answers every connection to 127.0.0.1:80, whatever the Host header says, so this section only answers on other addresses. If both should answer there, write the same address in both tags.",
    );
  });

  it("warns when the Listen lines leave the wildcard block no address", () => {
    const text = conf(
      "Listen 192.0.2.10:80",
      ...host("*:80", "a.example.com"),
      ...host("192.0.2.10:80", "b.example.com"),
    );
    const found = run(id, text);
    expect(found.map((d) => d.severity)).toEqual(["warning"]);
    expect(lines(found)).toEqual([2]);
    expect(found[0]!.message).toBe(
      "Every address and port that a Listen line opens belongs to a more specific virtual host, such as the one on line 5, so this section never receives a request. Write the same address in both tags.",
    );
    // One more socket that only the wildcard block can answer on.
    for (const extra of [
      "Listen 192.0.2.11:80",
      "Listen 80",
      "Listen [::]:80",
    ]) {
      const open = run(id, conf(extra, text));
      expect(open.map((d) => d.severity)).toEqual(["information"]);
    }
  });

  const severities = (text: string, options?: LintOptions): string[] =>
    run(id, text, options).map((d) => d.severity);

  it("does not say never when the Listen lines are not all in view", () => {
    const hosts = [
      ...host("*:80", "a.example.com"),
      ...host("192.0.2.10:80", "b.example.com"),
    ];
    const listen = "Listen 192.0.2.10:80";
    expect(severities(conf(listen, ...hosts))).toEqual(["warning"]);
    expect(severities(conf(listen, ...hosts), { wholeConfig: false })).toEqual([
      "information",
    ]);
    expect(
      severities(conf(listen, 'Include "conf/ports.conf"', ...hosts)),
    ).toEqual(["information"]);
    expect(severities(conf(listen, "Listen ${EXTRA}", ...hosts))).toEqual([
      "information",
    ]);
    // What a host name resolves to is only known when the server starts.
    expect(
      severities(conf(listen, "Listen www.example.com:80", ...hosts)),
    ).toEqual(["information"]);
  });

  it("counts every more specific block when it says never", () => {
    const text = conf(
      "Listen 192.0.2.10:80",
      "Listen 192.0.2.11:80",
      ...host("*:80", "a.example.com"),
      ...host("192.0.2.10:80", "b.example.com"),
      ...host("192.0.2.11", "c.example.com"),
    );
    expect(run(id, text).map((d) => d.severity)).toEqual(["warning"]);
    // Without the third block, 192.0.2.11:80 reaches the wildcard block.
    const open = conf(
      "Listen 192.0.2.10:80",
      "Listen 192.0.2.11:80",
      ...host("*:80", "a.example.com"),
      ...host("192.0.2.10:80", "b.example.com"),
    );
    expect(run(id, open).map((d) => d.severity)).toEqual(["information"]);
  });

  it("leaves a port that no Listen line opens to vhost-port-not-listened", () => {
    const text = conf(
      "Listen 8080",
      ...host("*:80", "a.example.com"),
      ...host("192.0.2.10:80", "b.example.com"),
    );
    expect(run(id, text)).toEqual([]);
    expect(lines(run("vhost-port-not-listened", text))).toEqual([2, 5]);
  });

  it("warns on * without a port beside *:port", () => {
    const text = conf(
      ...host("*:80", "b.example.com"),
      ...host("*", "a.example.com"),
    );
    const found = run(id, text);
    expect(lines(found)).toEqual([4]);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      "The virtual host on line 1 answers every connection on port 80, whatever the Host header says, so this section only answers on other ports. Write the port in both tags or in neither.",
    );
  });

  it("says never for * without a port when every open port has its own block", () => {
    const hosts = [
      ...host("*:80", "b.example.com"),
      ...host("*", "a.example.com"),
    ];
    const found = run(id, conf("Listen 80", ...hosts));
    expect(found.map((d) => d.severity)).toEqual(["warning"]);
    expect(found[0]!.message).toBe(
      "Every address and port that a Listen line opens belongs to a more specific virtual host, such as the one on line 2, so this section never receives a request. Write the port in both tags or in neither.",
    );
    const other = run(id, conf("Listen 80", "Listen 8080", ...hosts));
    expect(other[0]!.message).toContain("only answers on other ports");
  });

  it("reports an address without a port beside the same address with one", () => {
    const text = conf(
      ...host("192.0.2.10", "a.example.com"),
      ...host("192.0.2.10:80", "b.example.com"),
    );
    const found = run(id, text);
    expect(lines(found)).toEqual([1]);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      "The virtual host on line 4 answers every connection to 192.0.2.10:80, whatever the Host header says, so this section only answers on other ports. Write the port in both tags or in neither.",
    );
    // The Listen lines can show that no other port of the address is open.
    for (const listen of ["Listen 192.0.2.10:80", "Listen 80"]) {
      expect(run(id, conf(listen, text))[0]!.message).toContain(
        "so this section never receives a request.",
      );
    }
    expect(
      run(id, conf("Listen 80", "Listen 192.0.2.10:8080", text))[0]!.message,
    ).toContain("only answers on other ports");
  });

  it("takes 0.0.0.0 and [::] as wildcards, as the server does", () => {
    const text = conf(
      ...host("0.0.0.0:80", "a.example.com"),
      ...host("[::]:80", "b.example.com"),
      ...host("*:80", "c.example.com"),
    );
    expect(run(id, text)).toEqual([]);
  });

  it("leaves a tag alone that has a note after a # in it", () => {
    // The server takes "#" and "first" for host names, finds none and drops them (AH00547).
    const text = conf(
      "<VirtualHost *:80 # first>",
      "    ServerName a.example.com",
      "</VirtualHost>",
      ...host("*:80", "b.example.com"),
    );
    expect(run(id, text)).toEqual([]);
  });

  it("finds an address for every port beside a wildcard with a port", () => {
    // httpd -S lists the second block as 192.0.2.10:* and tries it first.
    const text = conf(
      ...host("*:80", "a.example.com"),
      ...host("192.0.2.10", "b.example.com"),
    );
    const found = run(id, text);
    expect(lines(found)).toEqual([1]);
    expect(found[0]!.severity).toBe("information");
    expect(found[0]!.message).toContain(
      "The virtual host on line 4 answers every connection to 192.0.2.10, whatever the Host header says",
    );
  });

  it("does not compare a block with one that has a template tag in front", () => {
    const text = conf(
      ...host("*:80", "a.example.com"),
      "{{#if intranet}}<VirtualHost 192.0.2.10:80>",
      "    ServerName b.example.com",
      "</VirtualHost>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("names the first stronger block that is read together with the weaker one", () => {
    const text = conf(
      "<IfDefine INTRANET>",
      ...host("192.0.2.10:80", "a.example.com"),
      "</IfDefine>",
      ...host("192.0.2.11:80", "b.example.com"),
      ...host("*:80", "c.example.com"),
    );
    const found = run(id, text);
    expect(lines(found)).toEqual([9]);
    expect(found[0]!.message).toContain(
      "The virtual host on line 6 answers every connection to 192.0.2.11:80",
    );
  });

  it("accepts a catch-all whose every port is spelled out", () => {
    const text = conf(
      ...host("_default_:*", "fallback.example.com"),
      ...host("*:80", "a.example.com"),
      ...host("192.0.2.10:443", "b.example.com"),
    );
    expect(run(id, text)).toEqual([]);
  });

  it("accepts one block that lists both forms", () => {
    const text = conf(...host("*:80 192.0.2.10:80", "a.example.com"));
    expect(run(id, text)).toEqual([]);
  });

  it("leaves blocks alone that stand under different conditions", () => {
    const text = conf(
      "<IfDefine ONE_ADDRESS>",
      ...host("192.0.2.10:80", "a.example.com"),
      "</IfDefine>",
      "<IfDefine !ONE_ADDRESS>",
      ...host("*:80", "a.example.com"),
      "</IfDefine>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("stays silent when an address cannot be known", () => {
    const variable = conf(
      ...host("*:${HTTP_PORT}", "a.example.com"),
      ...host("*:80", "b.example.com"),
    );
    expect(run(id, variable)).toEqual([]);
    const template = conf(
      ...host("{{address}}:80", "a.example.com"),
      ...host("*", "b.example.com"),
    );
    expect(run(id, template, { templates: true })).toEqual([]);
  });

  it("reports in a fragment and can be switched off", () => {
    const text = conf(
      ...host("*:80", "a.example.com"),
      ...host("192.0.2.10:80", "b.example.com"),
    );
    expect(run(id, text, { wholeConfig: false })).toHaveLength(1);
    expect(run(id, text, { rules: { [id]: "off" } })).toEqual([]);
  });
});

describe("listen-overlap", () => {
  const id = "listen-overlap";

  it("reports an identical line as an error and removes it", () => {
    const text = conf("Listen 8080", "ServerName a.example.com", "Listen 8080");
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("error");
    expect(found[0]!.range.start.line).toBe(2);
    expect(textAt(text, found[0]!.range)).toBe("8080");
    expect(found[0]!.message).toBe(
      'The Listen on line 1 already opens this address and port, so the server refuses the configuration ("Cannot define multiple Listeners on the same IP:port"). Remove one of the two lines.',
    );
    expect(found[0]!.fixes).toHaveLength(1);
    expect(applyFix(text, found[0]!.fixes![0]!)).toBe(
      conf("Listen 8080", "ServerName a.example.com"),
    );
    // A fix that takes a line out is never applied without asking.
    expect(found[0]!.fixes![0]!.applicability).toBe("manual");
  });

  it("removes a duplicate on the last line, with or without a line ending", () => {
    const text = "Listen 8080\r\n    Listen *:8080";
    const found = run(id, text);
    expect(found[0]!.severity).toBe("error");
    expect(applyFix(text, found[0]!.fixes![0]!)).toBe("Listen 8080");
    const indented =
      "<IfDefine X>\n    Listen 80\n    Listen 80  \n</IfDefine>\n";
    expect(applyFix(indented, run(id, indented)[0]!.fixes![0]!)).toBe(
      "<IfDefine X>\n    Listen 80\n</IfDefine>\n",
    );
  });

  it("offers no fix when the two lines differ in the protocol", () => {
    const text = conf("Listen 192.0.2.10:8443", "Listen 192.0.2.10:8443 https");
    const found = run(id, text);
    expect(found[0]!.severity).toBe("error");
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("keeps the fix when the protocol is the same in other words", () => {
    const text = conf("Listen 443", "Listen 443 HTTPS");
    expect(run(id, text)[0]!.fixes).toHaveLength(1);
  });

  it("warns when a line for every address meets a line for one", () => {
    const text = conf("Listen 8080", "Listen 127.0.0.1:8080");
    const found = run(id, text);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("warning");
    expect(textAt(text, found[0]!.range)).toBe("127.0.0.1:8080");
    expect(found[0]!.message).toBe(
      'The Listen on line 1 opens port 8080 on every address and this line opens it on 127.0.0.1, so on most systems the server fails to start ("Address already in use"). Keep one of the two lines.',
    );
    expect(found[0]!.fixes).toBeUndefined();
  });

  it("warns for the wildcard of one family and an address of that family", () => {
    expect(
      run(id, conf("Listen 192.0.2.10:80", "Listen 0.0.0.0:80"))[0]!.message,
    ).toContain(
      "on 192.0.2.10 and this line opens it on every IPv4 address, so on most systems",
    );
    expect(
      run(id, conf("Listen [::]:80", "Listen [2001:db8::1]:80"))[0]!.message,
    ).toContain(
      "on every IPv6 address and this line opens it on [2001:db8::1], so on most systems",
    );
    expect(run(id, conf("Listen 80", "Listen [::]:80"))[0]!.message).toContain(
      "on every address and this line opens it on every IPv6 address, so on most systems",
    );
  });

  it("warns for localhost next to a loopback address, and says that it depends on the system", () => {
    const text = conf("Listen localhost:8080", "Listen 127.0.0.1:8080");
    const found = run(id, text);
    expect(found[0]!.severity).toBe("warning");
    expect(found[0]!.message).toBe(
      'The Listen on line 1 opens localhost:8080 and this line opens 127.0.0.1:8080. On almost every system localhost stands for 127.0.0.1 and ::1, so both lines open the same address and the server fails to start there ("Address already in use"). Remove one of the two lines.',
    );
    const other = run(id, conf("Listen [::1]:8080", "Listen localhost:8080"));
    expect(other[0]!.severity).toBe("warning");
    expect(other[0]!.message).toContain("On almost every system");
  });

  // The same address in another letter case is one socket on every system:
  // a start that fails for certain is an error, like the identical line.
  it("reports the same address in another letter case as an error", () => {
    const found = run(
      id,
      conf("Listen [2001:DB8::1]:80", "Listen [2001:db8::1]:80"),
    );
    expect(found[0]!.severity).toBe("error");
    expect(found[0]!.message).toBe(
      'The Listen on line 1 already opens [2001:DB8::1]:80, the same address and port, so the server fails to start ("Address already in use"). Remove one of the two lines.',
    );
    // httpd -t accepts the pair, so no line is removed without asking.
    expect(found[0]!.fixes ?? []).toEqual([]);
  });

  it("states a failed start without doubt only at the error level", () => {
    for (const text of [
      conf("Listen 8080", "Listen 8080"),
      conf("Listen LOCALHOST:8080", "Listen localhost:8080"),
      conf("Listen localhost:8080", "Listen 127.0.0.1:8080"),
      conf("Listen 8080", "Listen 127.0.0.1:8080"),
      conf("Listen [::]:8080", "Listen [::1]:8080"),
    ]) {
      const [found] = run(id, text);
      const hedged = /on (?:most|almost every) systems?/i.test(found!.message);
      expect(hedged).toBe(found!.severity !== "error");
    }
  });

  it("names the first line in the file that collides", () => {
    const text = conf(
      "Listen 192.0.2.10:8080",
      "Listen 8080",
      "Listen 192.0.2.10:8080",
      "Listen [::]:8080",
      "Listen [::1]:8080",
    );
    const found = run(id, text);
    expect(found.map((d) => [d.range.start.line + 1, d.severity])).toEqual([
      [2, "warning"],
      [3, "error"],
      [4, "warning"],
      [5, "warning"],
    ]);
    // Line 3 repeats line 1; that line 2 covers it too is the lesser problem.
    expect(found[1]!.message).toContain("The Listen on line 1 already opens");
    expect(found[2]!.message).toContain("The Listen on line 2 opens port 8080");
    expect(found[3]!.message).toContain("The Listen on line 2 opens port 8080");
  });

  it("names the first of several lines that are the same", () => {
    const found = run(
      id,
      conf(
        "Listen 192.0.2.10:8080",
        "Listen 192.0.2.10:8080",
        "Listen 192.0.2.10:8080",
        "Listen 192.0.2.10:8080",
      ),
    );
    expect(found.map((d) => /line (\d+)/.exec(d.message)![1])).toEqual([
      "1",
      "1",
      "1",
    ]);
  });

  it("does not compare a line with one in a template block that ends before it or starts after it", () => {
    for (const text of [
      conf("Listen 8080", "{{#if extra}}Listen 8080"),
      conf("{{#if extra}}Listen 8080{{/if}}", "Listen 8080"),
      conf("{{#if a}}Listen 8080", "{{#if b}}Listen 8080"),
      conf("{{#if a}}Listen 8080{{/if}}", "{{#if b}}Listen 8080{{/if}}"),
      conf("{{#if a}}", "Listen 8080", "{{else}}", "Listen 8080", "{{/if}}"),
    ]) {
      expect(run(id, text)).toEqual([]);
    }
  });

  it("compares two lines that one template block renders together", () => {
    expect(
      lines(
        run(id, conf("{{#if extra}}Listen 8080", "Listen 8080", "{{/if}}")),
      ),
    ).toEqual([2]);
    expect(
      lines(
        run(id, conf("{{#if extra}}", "Listen 8080", "Listen 8080", "{{/if}}")),
      ),
    ).toEqual([3]);
  });

  it("finds an address behind the wildcard of its family, in either order", () => {
    for (const pair of [
      ["Listen 0.0.0.0:8080", "Listen 192.0.2.10:8080"],
      ["Listen 192.0.2.10:8080", "Listen 0.0.0.0:8080"],
      ["Listen [2001:db8::1]:8080", "Listen [::]:8080"],
      ["Listen localhost:8080", "Listen [::1]:8080"],
      ["Listen 127.0.0.1:8080", "Listen localhost:8080"],
    ]) {
      const found = run(id, conf(...pair));
      expect(found.map((d) => d.severity)).toEqual(["warning"]);
      expect(found[0]!.range.start.line).toBe(1);
    }
  });

  it("leaves lines alone whose port the server refuses", () => {
    // httpd -t: "Invalid address or port", whatever else the file holds.
    for (const port of ["0", "65536"]) {
      expect(run(id, conf(`Listen ${port}`, `Listen ${port}`))).toEqual([]);
    }
    expect(run(id, conf("Listen 65535", "Listen 65535"))).toHaveLength(1);
  });

  it("accepts lines that open different sockets", () => {
    for (const pair of [
      ["Listen 0.0.0.0:80", "Listen [::]:80"],
      ["Listen 0.0.0.0:80", "Listen [::1]:80"],
      ["Listen 192.0.2.10:80", "Listen 192.0.2.11:80"],
      ["Listen www.example.com:80", "Listen 192.0.2.10:80"],
      ["Listen 80", "Listen 8080"],
    ]) {
      expect(run(id, conf(...pair))).toEqual([]);
    }
  });

  it("leaves lines alone that stand under different conditions", () => {
    const text = conf(
      "Listen 80",
      "<IfModule ssl_module>",
      "    Listen 443",
      "</IfModule>",
      "<IfModule mod_gnutls.c>",
      "    Listen 443",
      "</IfModule>",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("fills in Define values and skips lines it cannot know", () => {
    expect(
      lines(run(id, conf("Define PORT 8080", "Listen ${PORT}", "Listen 8080"))),
    ).toEqual([3]);
    expect(run(id, conf("Listen ${PORT_A}", "Listen ${PORT_A}"))).toEqual([]);
    expect(
      run(id, conf("Listen {{port}}", "Listen {{port}}"), { templates: true }),
    ).toEqual([]);
  });

  it("stays silent across template tags", () => {
    const text = conf(
      "{{#if tls}}",
      "Listen 443",
      "{{else}}",
      "Listen 443 http",
      "{{/if}}",
    );
    expect(run(id, text)).toEqual([]);
  });

  it("reports in a fragment and can be switched off", () => {
    const text = conf("Listen 80", "Listen 80");
    expect(run(id, text, { wholeConfig: false })).toHaveLength(1);
    expect(run(id, text, { rules: { [id]: "off" } })).toEqual([]);
    expect(run(id, text, { rules: { [id]: "warning" } })[0]!.severity).toBe(
      "warning",
    );
  });
});

const MINE = new Set([
  "vhost-without-servername",
  "vhost-duplicate-servername",
  "vhost-port-not-listened",
  "vhost-wildcard-port-mix",
  "listen-overlap",
]);

/** Lints with only the rules of this file and measures their time. */
const timed = (text: string) =>
  timedLint(
    text,
    allRules.filter((rule) => MINE.has(rule.meta.id)),
    { wholeConfig: true },
    600,
  );

describe("the vhost and listener rules on a large file", () => {
  it("stay fast on 5,000 lines of virtual hosts", () => {
    const parts: string[] = [];
    for (let i = 0; i < 1000; i++) {
      // Half the blocks on a wildcard, half on one of 250 addresses, names used twice.
      const address = i % 2 === 0 ? "*" : `192.0.2.${i % 250}`;
      parts.push(
        `Listen 192.0.2.${i % 250}:${8000 + i}`,
        `<VirtualHost ${address}:80>`,
        `    ServerName host${i % 500}.example.com`,
        `    ServerAlias www.host${i}.example.com`,
        "</VirtualHost>",
      );
    }
    const text = conf("Listen 80", ...parts);
    const started = cpuMs();
    const result = lint(text, { wholeConfig: true, assumeModulesLoaded: true });
    const elapsed = cpuMs() - started;
    expect(result.failures).toEqual([]);
    const count = (id: string): number =>
      result.diagnostics.filter((d) => d.rule === id).length;
    // host0 … host499 come back as host500 … host999 on the same kind of address.
    expect(count("vhost-duplicate-servername")).toBe(500);
    expect(count("vhost-wildcard-port-mix")).toBe(1);
    expect(count("listen-overlap")).toBe(0);
    expect(elapsed).toBeLessThan(1200);
  });

  it("does not compare every Listen line of a port with every other", () => {
    const parts: string[] = [];
    for (let i = 0; i < 30000; i++) {
      parts.push(`Listen 10.${i >> 16}.${(i >> 8) & 255}.${i & 255}:8080`);
    }
    // The last line is the only one that meets another: the very first.
    const text = conf(...parts, "Listen 10.0.0.0:8080");
    const { diagnostics, elapsed } = timed(text);
    expect(diagnostics.map((d) => [d.rule, d.range.start.line])).toEqual([
      ["listen-overlap", 30000],
    ]);
    expect(elapsed).toBeLessThan(1200);
  });

  it("does not compare every Listen line with every one under another condition", () => {
    const parts: string[] = [];
    for (let i = 0; i < 10000; i++) {
      parts.push(`<IfDefine SITE${i}>`, "    Listen 8080", "</IfDefine>");
    }
    const { diagnostics, elapsed } = timed(conf(...parts));
    expect(diagnostics).toEqual([]);
    expect(elapsed).toBeLessThan(1200);
  });

  it("does not go through every Listen line for each block without a port", () => {
    const parts: string[] = ['ServerRoot "/usr/local/apache2"'];
    for (let i = 0; i < 40000; i++) parts.push(`Listen ${10000 + i}`);
    const pairs = 15000;
    for (let i = 0; i < pairs; i++) {
      const address = `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`;
      parts.push(
        ...host(address, `a${i}.example.com`),
        ...host(`${address}:80`, `b${i}.example.com`),
      );
    }
    // Too many lines to pass as arguments.
    const { diagnostics, elapsed } = timed(`${parts.join("\n")}\n`);
    // Each block without a port still answers on the ports above 10000.
    const mix = diagnostics.filter((d) => d.rule === "vhost-wildcard-port-mix");
    expect(mix).toHaveLength(pairs);
    expect(mix[0]!.message).toContain("only answers on other ports");
    expect(elapsed).toBeLessThan(1200);
  });

  it("does not compare every wildcard block with every block under another condition", () => {
    const parts: string[] = [];
    for (let i = 0; i < 5000; i++) {
      parts.push(
        `<IfDefine WILD${i}>`,
        ...host("*", `wild${i}.example.com`),
        "</IfDefine>",
        `<IfDefine ONE${i}>`,
        ...host(`10.0.${i >> 8}.${i & 255}:80`, `one${i}.example.com`),
        "</IfDefine>",
      );
    }
    // Only the last two blocks are read together.
    const text = conf(
      ...parts,
      ...host("*", "last.example.com"),
      ...host("192.0.2.10:80", "last.example.com"),
    );
    const { diagnostics, elapsed } = timed(text);
    expect(diagnostics.map((d) => [d.rule, d.range.start.line])).toEqual([
      ["vhost-wildcard-port-mix", 50000],
    ]);
    expect(elapsed).toBeLessThan(1200);
  });
});
