import { HostKeyPin } from "@t3tools/contracts";
import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { describe, expect, it } from "vite-plus/test";

import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing";

const SAMPLE_HOST_KEY = HostKeyPin.make(`sha256/${"a".repeat(43)}`);

describe("buildPairingUrl", () => {
  it("uses HTTP for a schemeless IP address", () => {
    expect(buildPairingUrl("192.168.1.100:3773", "pairing-token")).toBe(
      "http://192.168.1.100:3773/#token=pairing-token",
    );
  });

  it("keeps HTTPS as the default for a schemeless hostname", () => {
    expect(buildPairingUrl("remote.example.com", "pairing-token")).toBe(
      "https://remote.example.com/#token=pairing-token",
    );
  });

  it("pairs with the address's own origin when the address carries a query", () => {
    const pairingUrl = buildPairingUrl(
      "https://remote.example.com/?host=https%3A%2F%2Fother.example.com",
      "pairing-token",
    );

    expect(pairingUrl).toBe("https://remote.example.com/#token=pairing-token");
    expect(resolveRemotePairingTarget({ pairingUrl })).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("preserves hostKey in the fragment so resolveRemotePairingTarget reads hostKeyPin", () => {
    const pairingUrl = buildPairingUrl(
      "https://mbp.relay.snw.moe:28443",
      "pairing-token",
      SAMPLE_HOST_KEY,
    );

    expect(pairingUrl).toBe(
      `https://mbp.relay.snw.moe:28443/#token=pairing-token&hostKey=${encodeURIComponent(SAMPLE_HOST_KEY)}`,
    );
    expect(resolveRemotePairingTarget({ pairingUrl })).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://mbp.relay.snw.moe:28443/",
      wsBaseUrl: "wss://mbp.relay.snw.moe:28443/",
      hostKeyPin: SAMPLE_HOST_KEY,
    });
  });
});

describe("extractPairingUrlFromQrPayload", () => {
  it("unwraps mobile deep links that carry an encoded pairing url", () => {
    expect(
      extractPairingUrlFromQrPayload(
        "snowcode://pair?pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token",
      ),
    ).toBe("https://remote.example.com/pair#token=pairing-token");
  });

  it("preserves hostKey when unwrapping mobile deep links", () => {
    const inner = `https://mbp.relay.snw.moe:28443/pair#token=pairing-token&hostKey=${encodeURIComponent(SAMPLE_HOST_KEY)}`;
    expect(
      extractPairingUrlFromQrPayload(`snowcode://pair?pairingUrl=${encodeURIComponent(inner)}`),
    ).toBe(inner);
  });
});

describe("parsePairingUrl", () => {
  it("reads hosted pairing links into backend host fields", () => {
    expect(
      parsePairingUrl(
        "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%2F#token=pairing-token",
      ),
    ).toEqual({
      host: "https://desktop.tailnet.ts.net",
      code: "pairing-token",
    });
  });

  it("extracts hostKey from direct, hosted, and snowcode deep-link pairing URLs", () => {
    const directUrl = `https://mbp.relay.snw.moe:28443/pair#token=pairing-token&hostKey=${encodeURIComponent(SAMPLE_HOST_KEY)}`;
    expect(parsePairingUrl(directUrl)).toEqual({
      host: "https://mbp.relay.snw.moe:28443",
      code: "pairing-token",
      hostKey: SAMPLE_HOST_KEY,
    });

    expect(
      parsePairingUrl(
        `https://app.t3.codes/pair?host=https%3A%2F%2Fmbp.relay.snw.moe%3A28443%2F#token=pairing-token&hostKey=${encodeURIComponent(SAMPLE_HOST_KEY)}`,
      ),
    ).toEqual({
      host: "https://mbp.relay.snw.moe:28443",
      code: "pairing-token",
      hostKey: SAMPLE_HOST_KEY,
    });

    expect(parsePairingUrl(`snowcode://pair?pairingUrl=${encodeURIComponent(directUrl)}`)).toEqual({
      host: "https://mbp.relay.snw.moe:28443",
      code: "pairing-token",
      hostKey: SAMPLE_HOST_KEY,
    });
  });
});
