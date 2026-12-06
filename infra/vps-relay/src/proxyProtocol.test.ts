import { describe, expect, it } from "vite-plus/test";

import { readProxyHeader } from "./proxyProtocol.ts";

const read = (text: string) => readProxyHeader(Buffer.from(text, "latin1"));

describe("PROXY protocol v1 header", () => {
  it("reads the client address of an IPv4 and an IPv6 line, and how many bytes it used", () => {
    expect(read("PROXY TCP4 203.0.113.9 10.0.0.1 40000 443\r\n\x16\x03")).toEqual({
      _tag: "Complete",
      address: "203.0.113.9",
      length: 43,
    });
    expect(read("PROXY TCP6 2001:db8::9 ::1 40000 443\r\n")).toMatchObject({
      _tag: "Complete",
      address: "2001:db8::9",
    });
  });

  it("takes UNKNOWN as no address", () => {
    expect(read("PROXY UNKNOWN\r\n")).toEqual({ _tag: "Complete", address: null, length: 15 });
  });

  it("waits for more bytes while the line could still be valid", () => {
    expect(read("")).toEqual({ _tag: "Incomplete" });
    expect(read("PRO")).toEqual({ _tag: "Incomplete" });
    expect(read("PROXY TCP4 203.0.113.9 10.0.0")).toEqual({ _tag: "Incomplete" });
  });

  it.each([
    ["a TLS record", "\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03"],
    ["a wrong prefix", "PROXZ TCP4 1.2.3.4 1.2.3.5 1 2\r\n"],
    ["a family that does not match the address", "PROXY TCP4 2001:db8::9 ::1 1 2\r\n"],
    ["an address that is not an IP", "PROXY TCP4 example.com 1.2.3.5 1 2\r\n"],
    ["a missing field", "PROXY TCP4 1.2.3.4 1.2.3.5 1\r\n"],
    ["a line with no end", `PROXY TCP4 ${"1".repeat(120)}`],
    ["the binary v2 signature", "\r\n\r\n\x00\r\nQUIT\n"],
  ])("rejects %s", (_name, text) => {
    expect(read(text)).toEqual({ _tag: "Invalid" });
  });
});
