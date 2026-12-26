/** Every verdict here was compared with `httpd -t` 2.4.67. */
import { describe, expect, it } from "vitest";
import { expressionFault } from "./expr-check.ts";
import { cpuMs } from "../../testing/cpu-time.ts";

const at = (text: string): string => {
  const { start, end } = expressionFault(text)!;
  return text.slice(start, end);
};

describe("expressions the server takes", () => {
  it.each([
    "true",
    "!(true || false) && not true",
    "%{HTTP_HOST} == 'example.com'",
    '%{http_host} = "example.com"',
    "%{TIME_HOUR} -ge 9 and %{TIME_HOUR} lt 17",
    "%{REQUEST_STATUS}>=400",
    "%{REQUEST_URI} =~ /^.admin/i || %{REQUEST_URI} !~ m#^/a(b)?/#",
    "-n reqenv('A') && -z %{QUERY_STRING}",
    "-f %{DOCUMENT_ROOT} . '/index.html'",
    "%{REQUEST_METHOD} in {'GET', 'HEAD', tolower('X')}",
    "'1.2' in PeerExtList('1.2')",
    "%{HTTP:X-Forwarded-Proto} == 'https'",
    "%{base64:%{HTTP_HOST}} == 'x' . $1",
    "-R '10.0.0.0/8' || %{REMOTE_ADDR} -ipmatch '192.168'",
    "'x' -strmatch '*.php' || 'x' -STRCMATCH 'X'",
    "%{SSL_PROTOCOL} == 'TLSv1.2' && ssl('SSL_CIPHER') != ''",
    "'it\\'s \\101 %{HTTPS} 100%' != ''",
    // Numbers put together: "10" . "1".
    "%{QUERY_STRING} == 10.1",
    // The server drops an unfinished pattern after a whole expression.
    "true /",
  ])("%s", (text) => {
    expect(expressionFault(text)).toBeNull();
  });

  it("in a header value, where quotes and operators are plain text", () => {
    for (const text of ["", "a == 'b", "%{HTTPS} 50% }", "$1 \\$ ok"]) {
      expect(expressionFault(text, "string")).toBeNull();
    }
  });
});

describe("expressions the server refuses", () => {
  it.each([
    ["%{HTTP_HOST} == example.com", "example.com", "not in quotes"],
    ["%{HTTPS} == on", "on", "not in quotes"],
    ["%{HTTPS} == true", "true", "not in quotes"],
    ["-d /var/www", "/var/www", "not in quotes"],
    ["%{HTTP_HOST} ==", "==", "Nothing stands after"],
    ["&& true", "&&", "Nothing stands before"],
    ["%{HTTPS}", "%{HTTPS}", "not a test"],
    ["-n %{HTTP_HOST", "%{HTTP_HOST", 'has no "}"'],
    ["%{HTTP_HOST == 'x'", "%{HTTP_HOST == 'x'", 'has no "}"'],
    ["%{X-Y} == ''", "%{X-Y}", "does not name a variable"],
    ["%{ENV:} == ''", "%{ENV:}", 'nothing after the ":"'],
    ["-n %{req:'X'}", "'", "cannot read a quote"],
    ["%{HTTPS} == 'on", "'on", "single quote that closes"],
    ["%{HTTPS} == 'a\\8'", "\\8", "not a character number"],
    ["%{HTTPS} == 'a\\400'", "\\400", "not a character number"],
    ["%{REQUEST_URI} =~ '^/x'", "'^/x'", "between two slashes, not one"],
    ["%{REQUEST_URI} =~ m#^/x", "m#^/x", 'has no "#"'],
    ["%{REQUEST_URI} =~ /^\\/x/", "/", "also after a backslash"],
    ["%{REQUEST_URI} =~ /x/g", "g", "only the letter i"],
    ["%{REQUEST_URI} =~ /a(b/", "(", 'has no ")"'],
    ["%{HTTPS} == 'on' & true", "&", 'single "&"'],
    ["(true", "(", 'has no ")"'],
    ["true)", ")", 'no "(" before it'],
    ["-n reqenv('A'", "reqenv(", 'has no ")"'],
    ["%{HTTPS} in 'a','b'", "in 'a'", "a list in curly brackets"],
    ["%{HTTPS} in {'a', 'b'", "{", 'has no "}"'],
    ["%{HTTPS} in {}", "}", "Nothing stands after"],
    ["-R 10.0.0.0/8", "-R 10.0.0.0", "fixed address in quotes"],
    ["-R '10.0.0.256'", "'10.0.0.256'", "not an address"],
    ["%{REMOTE_ADDR} -ipmatch %{HTTPS}", "-ipmatch %{HTTPS}", "fixed address"],
    ["%{HTTPS} 'on'", "'on'", "does not expect"],
    ["", "", "ends where a test is expected"],
  ])("%s", (text, place, problem) => {
    const fault = expressionFault(text)!;
    expect(fault.problem).toContain(problem);
    expect(fault.unknown).toBeUndefined();
    expect(text.slice(fault.start, fault.end)).toContain(place);
    expect(fault.advice).toMatch(/[.?]$/);
  });

  it.each([
    ["%{REQUEST_STATU} == 503", "variable", "REQUEST_STATU"],
    ["-n lower(%{HTTP_HOST})", "function", "lower"],
    ["-n %{lower:X}", "function", "lower"],
    ["'a' in Names('x')", "list function", "Names"],
    ["-q 'x'", "operator", "-q"],
    ["-N 'x'", "operator", "-N"],
    ["'a' -matches 'x'", "operator", "-matches"],
  ])("%s uses a name the server does not have", (text, kind, name) => {
    expect(expressionFault(text)!.unknown).toEqual({ kind, name });
    expect(at(text)).toContain(name);
  });

  it("names a mistake in the writing before an unknown name", () => {
    expect(expressionFault("%{NOPE} == on")!.unknown).toBeUndefined();
  });

  it("in a header value too", () => {
    expect(expressionFault("a %{HTTPS", "string")).not.toBeNull();
    expect(expressionFault("%{NOPE}", "string")!.unknown?.name).toBe("NOPE");
  });
});

describe("very long expressions", () => {
  it("does not judge brackets nested beyond what anyone writes", () => {
    for (const piece of ["(", "%{req:", "tolower("]) {
      expect(expressionFault(piece.repeat(50_000))).toBeNull();
    }
  });

  it("reads each character once", () => {
    const start = cpuMs();
    expect(expressionFault("!".repeat(100_000) + "true")).toBeNull();
    expect(
      expressionFault(Array(20_000).fill("%{HTTPS} == 'on'").join(" || ")),
    ).toBeNull();
    expect(expressionFault("%{HTTPS}".repeat(50_000), "string")).toBeNull();
    expect(expressionFault(`-n '${"\\'".repeat(100_000)}'`)).toBeNull();
    expect(cpuMs() - start).toBeLessThan(1500);
  });
});
