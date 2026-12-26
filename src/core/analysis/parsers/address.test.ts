import { describe, expect, it } from "vitest";
import type { Argument, Directive, Section } from "../../ast.ts";
import { parse } from "../../parser.ts";
import {
  parseAddressSpec,
  parseListen,
  parseServerName,
  readHostAddresses,
  readListenFact,
} from "./address.ts";

const listen = (text: string) =>
  parseListen(parse(text + "\n").nodes[0] as Directive);

describe("parseAddressSpec", () => {
  it.each([
    ["*:80", "*", 80, "any", true],
    ["_default_:81", "_default_", 81, "any", true],
    ["[::1]:82", "::1", 82, "ipv6", false],
    ["127.0.0.1", "127.0.0.1", null, "ipv4", false],
    ["example.com:*", "example.com", "*", "name", false],
    ["*", "*", null, "any", true],
    ["0.0.0.0:8080", "0.0.0.0", 8080, "ipv4", true],
    ["[::]:443", "::", 443, "ipv6", true],
    ["WWW.Example.COM:443", "www.example.com", 443, "name", false],
    ["192.0.2.10:8443", "192.0.2.10", 8443, "ipv4", false],
    ["[2001:db8::1]", "2001:db8::1", null, "ipv6", false],
  ] as const)("%s", (text, host, port, family, wildcard) => {
    // httpd -t accepts all of these in one <VirtualHost> line.
    expect(parseAddressSpec(text)).toEqual({
      raw: text,
      host,
      port,
      family,
      wildcard,
    });
  });

  it("gives a null port for one that is not a number", () => {
    expect(parseAddressSpec("example.com:http").port).toBeNull();
  });
});

describe("parseListen", () => {
  it("returns null for other directives and for no argument", () => {
    expect(listen("ServerName a")).toBeNull();
    expect(listen("Listen")).toBeNull();
  });

  it("reads a lone port", () => {
    expect(listen("Listen 80")).toMatchObject({
      port: 80,
      protocol: null,
      effectiveProtocol: "http",
      address: { host: null, port: 80, wildcard: true },
    });
  });

  it("takes https for port 443 when no protocol is written", () => {
    expect(listen("Listen 443")?.effectiveProtocol).toBe("https");
    expect(listen("Listen 443 http")?.effectiveProtocol).toBe("http");
  });

  it("reads address, port and protocol", () => {
    // httpd -t: Listen [::1]:18115 https and Listen localhost:18115 are Syntax OK.
    expect(listen("Listen [::1]:18115 HTTPS")).toMatchObject({
      port: 18115,
      protocol: "https",
      effectiveProtocol: "https",
      address: { host: "::1", family: "ipv6" },
    });
    expect(listen("Listen localhost:18115")?.address).toMatchObject({
      host: "localhost",
      family: "name",
      port: 18115,
    });
    expect(listen("Listen *:18115")?.address.wildcard).toBe(true);
  });
});

describe("parseServerName", () => {
  it("reads scheme, host and port", () => {
    // httpd -t: ServerName https://a.example:443 is Syntax OK.
    expect(parseServerName("https://www.example.com:443")).toEqual({
      scheme: "https",
      host: "www.example.com",
      port: 443,
    });
  });

  it("reads a bare name, in lower case", () => {
    expect(parseServerName("WWW.Example.com")).toEqual({
      scheme: null,
      host: "www.example.com",
      port: null,
    });
  });

  it("reads a name with a port and no scheme", () => {
    expect(parseServerName("example.com:8080")).toEqual({
      scheme: null,
      host: "example.com",
      port: 8080,
    });
  });
});

/** Fills in `${NAME}` from a fixed table; null for a name that is not in it. */
const fill =
  (values: Record<string, string>) =>
  (argument: Argument | undefined): string | null => {
    if (!argument || argument.templated) return null;
    let known = true;
    const text = argument.value.replace(/\$\{(\w+)\}/g, (_, name: string) => {
      if (values[name] === undefined) known = false;
      return values[name] ?? "";
    });
    return known ? text : null;
  };

const readHosts = (tag: string, values: Record<string, string> = {}) =>
  readHostAddresses(
    parse(`${tag}\n</VirtualHost>\n`).nodes[0] as Section,
    fill(values),
  );

describe("readHostAddresses", () => {
  it("gives one host for every way to write all addresses", () => {
    const addresses = readHosts(
      "<VirtualHost *:80 _default_:80 0.0.0.0:80 [::]:80>",
    );
    expect(addresses?.map((address) => address.key)).toEqual([
      "*:80",
      "*:80",
      "*:80",
      "*:80",
    ]);
    expect(addresses?.map((address) => address.written)).toEqual([
      "*",
      "_default_",
      "0.0.0.0",
      "::",
    ]);
    expect(addresses?.every((address) => address.wildcard)).toBe(true);
  });

  it("tells a missing port from a written :*", () => {
    const [plain, star, ipv6] = readHosts(
      "<VirtualHost 192.0.2.10 *:* [2001:db8::1]:8443>",
    )!;
    expect(plain).toMatchObject({
      host: "192.0.2.10",
      family: "ipv4",
      port: null,
      everyPortWritten: false,
      key: "192.0.2.10:*",
    });
    expect(star).toMatchObject({ port: null, everyPortWritten: true });
    expect(ipv6).toMatchObject({
      host: "2001:db8::1",
      family: "ipv6",
      port: 8443,
      key: "[2001:db8::1]:8443",
    });
  });

  it("fills in ${NAME}, and gives up when one cannot be filled in", () => {
    const filled = readHosts("<VirtualHost ${ADDR}:${PORT}>", {
      ADDR: "192.0.2.10",
      PORT: "8443",
    });
    expect(filled).toMatchObject([
      { text: "192.0.2.10:8443", host: "192.0.2.10", port: 8443 },
    ]);
    expect(readHosts("<VirtualHost *:80 *:${PORT}>")).toBeNull();
  });

  it.each([
    ["no address", "<VirtualHost>"],
    ["a template tag", "<VirtualHost {{address}}:80>"],
    ["a port that is not a number", "<VirtualHost *:http>"],
    ["port 0", "<VirtualHost *:0>"],
    ["a port above 65535", "<VirtualHost *:70000>"],
    ["a # word", "<VirtualHost *:80 # public>"],
  ])("gives null for %s", (_, tag) => {
    expect(readHosts(tag)).toBeNull();
  });
});

const readListen = (line: string, values: Record<string, string> = {}) =>
  readListenFact(parse(line + "\n").nodes[0] as Directive, fill(values));

describe("readListenFact", () => {
  it("reads a bare port, with the protocol the server picks", () => {
    expect(readListen("Listen 80")).toMatchObject({
      hostText: null,
      host: null,
      family: "any",
      port: 80,
      protocol: "http",
      protocolWritten: false,
    });
    expect(readListen("Listen 443")).toMatchObject({ protocol: "https" });
    expect(readListen("Listen *:8080")).toMatchObject({
      host: null,
      port: 8080,
    });
  });

  it("reads an address, and a written protocol", () => {
    expect(readListen("Listen 192.0.2.10:8443 HTTPS")).toMatchObject({
      hostText: "192.0.2.10",
      host: "192.0.2.10",
      family: "ipv4",
      port: 8443,
      protocol: "https",
      protocolWritten: true,
    });
    expect(readListen("Listen [2001:DB8::1]:80")).toMatchObject({
      hostText: "[2001:DB8::1]",
      host: "2001:db8::1",
      family: "ipv6",
    });
  });

  it("fills in ${NAME}", () => {
    expect(readListen("Listen ${PORT}", { PORT: "8080" })).toMatchObject({
      port: 8080,
    });
    expect(readListen("Listen ${PORT}")).toBeNull();
    // The address is known, the protocol is not.
    expect(readListen("Listen 80 ${PROTO}")).toMatchObject({
      port: 80,
      protocol: null,
      protocolWritten: true,
    });
  });

  it.each(["Listen", "Listen 0", "Listen 70000", "Listen :80", "Listen a:b"])(
    "gives null for %s, which the server refuses",
    (line) => {
      expect(readListen(line)).toBeNull();
    },
  );
});
