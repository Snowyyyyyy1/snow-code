import { describe, expect, it } from "vite-plus/test";

import { captureClientHello, refragment, splitInto } from "../test/harness.ts";
import { ClientHelloBuffer } from "./clientHello.ts";

const feed = (pieces: ReadonlyArray<Buffer>, maxBytes = 16_384) => {
  const buffer = new ClientHelloBuffer(maxBytes);
  const states = pieces.map((piece) => buffer.push(piece));
  return { buffer, states, last: states.at(-1) };
};

describe("ClientHelloBuffer", () => {
  it("reads the SNI from a ClientHello in one piece and keeps every byte", async () => {
    const hello = await captureClientHello("Mini.Snow.Test");
    const { buffer, last } = feed([hello]);
    expect(last).toEqual({
      _tag: "Complete",
      serverName: "mini.snow.test",
      helloBytes: hello.length - 5,
    });
    expect(buffer.received.equals(hello)).toBe(true);
  });

  it("waits for a ClientHello split across 27 TCP segments", async () => {
    const hello = await captureClientHello("mini.snow.test");
    const { states, last } = feed(splitInto(hello, 27));
    expect(states.slice(0, -1).every((state) => state._tag === "Incomplete")).toBe(true);
    expect(last).toMatchObject({ _tag: "Complete", serverName: "mini.snow.test" });
  });

  it("reassembles a ClientHello spread over many TLS records, fed one byte at a time", async () => {
    const records = Buffer.concat(refragment(await captureClientHello("mbp.snow.test"), 40));
    const { buffer, last } = feed(splitInto(records, records.length));
    expect(last).toMatchObject({ _tag: "Complete", serverName: "mbp.snow.test" });
    expect(buffer.received.equals(records)).toBe(true);
  });

  it("reports a ClientHello without SNI", async () => {
    expect(feed([await captureClientHello()]).last).toMatchObject({
      _tag: "Complete",
      serverName: null,
    });
  });

  it("rejects bytes that are not a TLS handshake", () => {
    expect(feed([Buffer.from("GET / HTTP/1.1\r\n\r\n")]).last).toEqual({
      _tag: "Invalid",
      reason: "not-tls-handshake",
    });
  });

  it("rejects a client that sends more than the cap before finishing its ClientHello", async () => {
    const hello = await captureClientHello("mini.snow.test");
    expect(feed(splitInto(hello, 4), hello.length - 1).last).toEqual({
      _tag: "Invalid",
      reason: "too-large",
    });
  });

  it("rejects a ClientHello whose declared lengths overrun its body", async () => {
    const hello = Buffer.from(await captureClientHello("mini.snow.test"));
    // Session id length byte: legacy_version (2) and random (32) follow the 9 header bytes.
    hello[9 + 34] = 0xff;
    expect(feed([hello]).last).toEqual({ _tag: "Invalid", reason: "malformed-client-hello" });
  });
});
