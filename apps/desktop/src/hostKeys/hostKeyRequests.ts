import type { CallbackResponse, Session } from "electron";

import type { HostKeyPins } from "./HostKeyPins.ts";

// A cached verdict can skip the certificate callback, including on a new connection.
export const guardHostKeyRequests = (
  session: Session,
  pins: HostKeyPins["Service"],
  route?: (url: URL) => CallbackResponse,
): void => {
  session.webRequest.onBeforeRequest(
    { urls: ["*://*/*", "ws://*/*", "wss://*/*"] },
    (request, respond) => {
      const url = new URL(request.url);
      const host = pins.lookup(url.href);
      respond(
        host.state === "revoked" ||
          (host.state === "pinned" && (url.protocol === "http:" || url.protocol === "ws:"))
          ? { cancel: true }
          : (route?.(url) ?? {}),
      );
    },
  );
};
