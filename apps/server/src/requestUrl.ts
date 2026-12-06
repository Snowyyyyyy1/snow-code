import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";

import { relayRouteFromRequestSource } from "./vpsRelay/relayRoute.ts";

/**
 * `HttpServerRequest.toURL` that honors `X-Forwarded-Proto: https`. Effect 4.1
 * stopped reading it, but TLS-terminating proxies in front of the server
 * (Tailscale Serve, tunnels) rely on it for OAuth, DPoP and pairing URLs.
 */
export const requestUrl = (request: HttpServerRequest.HttpServerRequest): Option.Option<URL> =>
  HttpServerRequest.toURL(
    request.protocol !== "https" &&
      // A direct iroh peer signs for the loopback http URL of its own forwarder, so only a VPS
      // relay connection, which the relay's TLS fronts, reads as https.
      (relayRouteFromRequestSource(request.source)?.kind === "relay" ||
        request.headers["x-forwarded-proto"] === "https")
      ? request.modify({ protocol: "https" })
      : request,
  );
