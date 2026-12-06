import { HostKeyPin } from "@t3tools/contracts";
import {
  buildPairingAppLink,
  readPairingAppLink,
  resolveRemotePairingTarget,
} from "@t3tools/shared/remote";
import { describe, expect, it } from "vite-plus/test";
import {
  isServerNetworkAccessible,
  resolveCurrentOriginPairingUrl,
  relayPairingEndpoint,
  resolveAdvertisedEndpointPairingUrl,
  selectQrEndpointOption,
  togglePairingScopeSelection,
} from "./ConnectionsSettings.logic";

it("keeps the relay endpoint and host pin through a pairing app link", () => {
  const httpBaseUrl = "https://mini.example.com/";
  const hostKeyPin = HostKeyPin.make("sha256/" + "a".repeat(43));
  const endpoint = relayPairingEndpoint(
    { state: "connected", poolSize: 6, endpoint: { httpBaseUrl, hostKeyPin } },
    "VPS relay",
  );
  if (endpoint === null) throw new Error("A connected relay must advertise an endpoint.");
  const pairingUrl = resolveAdvertisedEndpointPairingUrl(endpoint, "fixture-credential");
  expect(new URL(pairingUrl).origin).toBe(new URL(httpBaseUrl).origin);
  expect(
    resolveRemotePairingTarget({
      pairingUrl: readPairingAppLink(buildPairingAppLink(pairingUrl))!,
    }),
  ).toEqual({
    httpBaseUrl,
    wsBaseUrl: "wss://mini.example.com/",
    credential: "fixture-credential",
    hostKeyPin,
  });
});

describe("togglePairingScopeSelection", () => {
  it.each([
    {
      label: "adds terminal:read when terminal:operate is selected",
      current: ["orchestration:read"],
      scope: "terminal:operate",
      checked: true,
      expected: ["orchestration:read", "terminal:operate", "terminal:read"],
    },
    {
      label: "drops terminal:operate when terminal:read is cleared",
      current: ["terminal:read", "terminal:operate", "relay:read"],
      scope: "terminal:read",
      checked: false,
      expected: ["relay:read"],
    },
    {
      label: "toggles unrelated scopes on their own",
      current: ["terminal:read"],
      scope: "filesystem:read",
      checked: true,
      expected: ["terminal:read", "filesystem:read"],
    },
  ] as const)("$label", ({ current, scope, checked, expected }) => {
    expect(togglePairingScopeSelection(current, scope, checked)).toEqual(expected);
  });
});

describe("resolveCurrentOriginPairingUrl", () => {
  it.each([
    ["snowcode://app/settings/connections", null],
    ["http://127.0.0.1:3774/settings", null],
    ["https://host.example.ts.net/settings", "https://host.example.ts.net/pair#token=abc"],
  ])("from %s", (href, expected) => {
    expect(resolveCurrentOriginPairingUrl("abc", href)).toBe(expected);
  });
});

describe("selectQrEndpointOption", () => {
  const options = [
    {
      id: "desktop-loopback:4780",
      preferenceKey: "desktop-core:loopback:http",
      qrShareable: false,
    },
    {
      id: "tailscale-ip:http://100.84.12.7:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "tailscale-ip:http://100.84.12.8:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "desktop-lan:http://192.168.1.42:4780",
      preferenceKey: "desktop-core:lan:http",
      qrShareable: true,
    },
  ];

  it("skips non-QR-shareable options in the fallback so the panel never opens on loopback", () => {
    expect(selectQrEndpointOption(options, "tailscale-ip:gone", "nope")?.id).toBe(
      "tailscale-ip:http://100.84.12.7:4780",
    );
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  // The VPS relay's LAN direct listener: only apps that check the key can use it.
  const pinnedLan = [
    {
      kind: "lan",
      httpBaseUrl: "https://192.168.1.10:3774/",
      hostKeyPin: HostKeyPin.make(`sha256/${"a".repeat(43)}`),
    },
  ] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: pinnedLan, expected: false },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});
