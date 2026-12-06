import { expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { requestUrl } from "./requestUrl.ts";
import { tagRelayRoute } from "./vpsRelay/relayRoute.ts";

const requestOn = (socket: object, headers: Record<string, string> = {}) => {
  const request = {
    protocol: "http",
    url: "/api/auth/session",
    originalUrl: "/api/auth/session",
    headers: { host: "127.0.0.1:41000", ...headers },
    source: { socket },
    modify: (patch: object) => ({ ...request, ...patch }),
  };
  return request as never;
};

const origin = (request: never) => Option.getOrThrow(requestUrl(request)).origin;

it("rewrites a VPS relay request to https, which is the scheme the client signed", () => {
  const socket = {};
  tagRelayRoute(socket, { kind: "relay", clientAddress: undefined, keyExchange: undefined });
  expect(origin(requestOn(socket))).toBe("https://127.0.0.1:41000");
});

it("keeps a direct iroh request on the loopback http URL its client signed for DPoP", () => {
  const socket = {};
  tagRelayRoute(socket, { kind: "p2p", clientAddress: undefined, keyExchange: undefined });
  expect(origin(requestOn(socket))).toBe("http://127.0.0.1:41000");
});

it("still honors X-Forwarded-Proto on an untagged connection", () => {
  expect(origin(requestOn({}, { "x-forwarded-proto": "https" }))).toBe("https://127.0.0.1:41000");
});
