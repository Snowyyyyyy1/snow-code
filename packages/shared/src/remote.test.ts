import { describe, expect, it } from "vite-plus/test";

import {
  buildPairingAppLink,
  readPairingAppLink,
  resolveRemotePairingTarget,
  setHostKeyPinOnUrl,
  setPairingTokenOnUrl,
  stripPairingTokenFromUrl,
} from "./remote.ts";
import type { HostKeyPin } from "@t3tools/contracts";

const PIN = `sha256/${"A".repeat(43)}` as HostKeyPin;

describe("remote", () => {
  it("derives backend urls and token from a pairing url", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("keeps the E2EE secret handed over with a host and code", () => {
    expect(
      resolveRemotePairingTarget({
        host: "https://mini.relay.example",
        pairingCode: "pairing-token",
        e2eePairingSecret: "secret",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://mini.relay.example/",
      wsBaseUrl: "wss://mini.relay.example/",
      e2eePairingSecret: "secret",
    });
  });

  it("accepts pairing urls that still use a query token", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair?token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("derives backend urls from hosted app pairing links", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl:
          "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%3A44342%2F#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://desktop.tailnet.ts.net:44342/",
      wsBaseUrl: "wss://desktop.tailnet.ts.net:44342/",
    });
  });

  it("derives backend urls from a host and pairing code", () => {
    expect(
      resolveRemotePairingTarget({
        host: "https://remote.example.com",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("preserves host ports when normalizing a bare host input", () => {
    expect(
      resolveRemotePairingTarget({
        host: "myserver.com:3000",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://myserver.com:3000/",
      wsBaseUrl: "wss://myserver.com:3000/",
    });
  });

  it("round-trips pairing urls through app links on every channel scheme", () => {
    const pairingUrl = "https://vps.example.com/pair#token=ABC123";
    const appLink = buildPairingAppLink(pairingUrl);
    expect(appLink.startsWith("snowcode://pair?")).toBe(true);
    expect(readPairingAppLink(appLink)).toBe(pairingUrl);
    expect(readPairingAppLink(appLink.replace("snowcode:", "snowcode-dev:"))).toBe(pairingUrl);
    expect(readPairingAppLink("snowcode://pair")).toBeNull();
    expect(readPairingAppLink(appLink.replace("//pair?", "//pair/other?"))).toBeNull();
    expect(
      readPairingAppLink(`snowcode://threads?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
    expect(
      readPairingAppLink(`https://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
  });

  describe("host key pin", () => {
    const pairingUrl = setHostKeyPinOnUrl(
      setPairingTokenOnUrl(new URL("https://mini.relay.example.com/pair"), "pairing-token"),
      PIN,
    );

    it("carries the pin next to the token in the fragment and reads it back", () => {
      expect(pairingUrl.search).toBe("");
      expect(resolveRemotePairingTarget({ pairingUrl: pairingUrl.toString() })).toEqual({
        credential: "pairing-token",
        httpBaseUrl: "https://mini.relay.example.com/",
        wsBaseUrl: "wss://mini.relay.example.com/",
        hostKeyPin: PIN,
      });
    });

    it("reads the pin from hosted pairing links too", () => {
      const hosted = new URL("https://app.example.com/pair?host=https://mini.relay.example.com");
      hosted.hash = pairingUrl.hash;
      expect(resolveRemotePairingTarget({ pairingUrl: hosted.toString() }).hostKeyPin).toBe(PIN);
    });

    it("rejects a malformed pin instead of pairing without one", () => {
      expect(() =>
        resolveRemotePairingTarget({
          pairingUrl: "https://mini.relay.example.com/pair#token=t&hostKey=sha256/short",
        }),
      ).toThrowError(expect.objectContaining({ _tag: "RemotePairingUrlInvalidError" }));
    });

    it("strips the pin with the token", () => {
      expect(stripPairingTokenFromUrl(pairingUrl).hash).toBe("");
    });
  });
});
