import { describe, expect, it } from "vitest";
import { printable, printableName, writePieces, type Output } from "./io.ts";
import { shortMessage } from "../core/short-message.ts";

describe("printable", () => {
  it("leaves ordinary text as it is, also outside ASCII", () => {
    const text = 'conf/café "quoted" \\n 日本語 🙂.conf';
    expect(printable(text)).toBe(text);
  });

  it("spells out line ends and tabs the way they are written in code", () => {
    expect(printable("a\nb\r\nc\td")).toBe(String.raw`a\nb\r\nc\td`);
  });

  it("spells out every other control character as its number", () => {
    expect(printable("\u0000\u0007\u001B[2J\u007F\u0080\u009B")).toBe(
      String.raw`\x00\x07\x1B[2J\x7F\x80\x9B`,
    );
  });

  it("keeps the characters next to the control characters", () => {
    expect(printable("\u001F \u00A0")).toBe(String.raw`\x1F` + " \u00A0");
  });
});

// GitHub Actions reads the log of a job for commands.
describe("names that a log would run as a command", () => {
  it("puts ./ in front of a file name that starts with ::", () => {
    expect(printableName("::error file=a.conf::x")).toBe(
      "./::error file=a.conf::x",
    );
    // The runner skips blank characters at the start of a line.
    expect(printableName(" \u00A0::error::x")).toBe("./ \u00A0::error::x");
    expect(printableName("conf/::error::x")).toBe("conf/::error::x");
    expect(printableName("site.conf")).toBe("site.conf");
  });

  it("spells out ##[ wherever it stands", () => {
    expect(printable("a ##[error]b ##[c]")).toBe(
      String.raw`a #\x23[error]b #\x23[c]`,
    );
    expect(printable("## [a] #[b]")).toBe("## [a] #[b]");
  });
});

describe("shortMessage", () => {
  it("leaves an ordinary message as it is, however many words it has", () => {
    const message = `"${"a".repeat(190)}" is not known. ${"Some words. ".repeat(50)}`;
    expect(shortMessage(message)).toBe(message);
  });

  it("cuts a long name, says how much is missing and keeps what follows", () => {
    expect(shortMessage(`<${"x".repeat(1000)}> was not closed.`)).toBe(
      `<${"x".repeat(199)}... [801 more characters]> was not closed.`,
    );
    expect(shortMessage(`"${"x".repeat(1000)}". Next.`)).toBe(
      `"${"x".repeat(199)}... [801 more characters]". Next.`,
    );
  });

  it("leaves a long run of blank characters out", () => {
    expect(shortMessage(`"a${" ".repeat(500)}b" is not known.`)).toBe(
      '"a [500 blank characters] b" is not known.',
    );
  });

  it("does not cut a character in half", () => {
    const cut = shortMessage(`x${"🙂".repeat(300)} is not known.`);
    expect(cut).toMatch(/^x🙂+\.\.\. \[\d+ more characters\] is not known\.$/u);
  });

  it("stops a message of very many words", () => {
    const cut = shortMessage("word ".repeat(1_000_000));
    expect(cut.length).toBeLessThan(2100);
    expect(cut).toMatch(/\.\.\. \[the message is cut here\]$/);
  });
});

describe("writePieces", () => {
  it("joins small pieces and keeps their order", async () => {
    const written: string[] = [];
    const output: Output = { write: (text) => written.push(text) };
    await writePieces(output, ["ab", "cd", "ef", "g"], 4);
    expect(written).toEqual(["abcd", "efg"]);
  });

  it("waits for a slow reader before the next piece is made", async () => {
    const events: string[] = [];
    const output: Output = {
      write(text) {
        events.push(`write ${text}`);
        return false;
      },
      async drain() {
        await Promise.resolve();
        events.push("drained");
      },
    };
    await writePieces(
      output,
      (function* () {
        for (const piece of ["one", "two"]) {
          events.push(`make ${piece}`);
          yield piece;
        }
      })(),
      1,
    );
    expect(events).toEqual([
      "make one",
      "write one",
      "drained",
      "make two",
      "write two",
      "drained",
    ]);
  });

  it("writes nothing for no pieces", async () => {
    const written: string[] = [];
    await writePieces({ write: (text) => written.push(text) }, []);
    expect(written).toEqual([]);
  });
});
