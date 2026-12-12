/**
 * [INPUT]: depends on the current route, media tickets and session key derivation.
 * [OUTPUT]: provides the desktop tunnel access reader and the native tunnel URL reader.
 * [POS]: caches one ticket per route and derives fresh keys for each dial.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import type { DesktopPreviewTunnelAccess, EnvironmentId } from "@t3tools/contracts";
import { randomBytes } from "@t3tools/shared/e2ee/crypto";
import { encodeWsInitFrame } from "@t3tools/shared/e2ee/frames";
import { deriveWsSessionKeys, previewDeviceKey } from "@t3tools/shared/e2ee/handshake";
import { E2EE_CONN_NONCE_BYTES, E2EE_PREVIEW_PATH } from "@t3tools/shared/e2ee/protocol";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type { HttpClient } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import { mintMediaTicket } from "./deviceHubAccess.ts";

const TICKET_REFRESH_MARGIN_MS = 30_000;

interface ReaderInput<R, E> {
  readonly runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly preparedConnectionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Option.Option<PreparedConnection>>;
}

export function createPreviewTunnelUrlReader<R, E>(input: ReaderInput<R, E>) {
  const read = createPreviewTunnelAccessReader(input);
  return async (environmentId: EnvironmentId) => {
    const access = await read(environmentId);
    // Native URL proxies cannot encrypt frames, so the media ticket must never reach the relay.
    return typeof access === "string" ? access : null;
  };
}

export function createPreviewTunnelAccessReader<R, E>(input: ReaderInput<R, E>) {
  const accessAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime
      .atom((get) => {
        const prepared = Option.getOrNull(get(input.preparedConnectionAtom(environmentId)));
        // Mid-reconnect, wait for the connection rather than refuse the page; the read times out.
        if (prepared === null) return Effect.never;
        // The proxy cannot send cookies, so only ticketed connections tunnel.
        if (prepared.httpAuthorization === null) return Effect.succeed(null);
        return mintMediaTicket(prepared).pipe(
          Effect.map((ticket) => ({
            httpBaseUrl: prepared.httpBaseUrl,
            key: prepared.e2ee && Redacted.make(prepared.e2ee.key),
            ticket: ticket.ticket,
            expiresAtMillis: DateTime.toEpochMillis(ticket.expiresAt),
          })),
        );
      })
      .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`preview-tunnel-access:${environmentId}`)),
  );

  return (environmentId: EnvironmentId): Promise<DesktopPreviewTunnelAccess | null> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const atom = accessAtom(environmentId);
        const current = input.registry.get(atom);
        const now = yield* Clock.currentTimeMillis;
        const reusable =
          AsyncResult.isSuccess(current) &&
          current.value !== null &&
          current.value.expiresAtMillis - now > TICKET_REFRESH_MARGIN_MS;
        if (!reusable && !current.waiting) input.registry.refresh(atom);
        const access = yield* AtomRegistry.getResult(input.registry, atom, {
          suspendOnWaiting: true,
        });
        if (!access) return null;
        const ticket = Redacted.value(access.ticket);
        const url = new URL(
          environmentEndpointUrl(
            access.httpBaseUrl,
            access.key ? E2EE_PREVIEW_PATH : "/api/preview/tunnel",
          ),
        );
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        if (!access.key) {
          url.searchParams.set("wsTicket", ticket);
          return url.toString();
        }
        // The ticket can be reused, but each probe, forward and concurrent page request needs its own nonce.
        const key = Redacted.value(access.key);
        const session = {
          deviceKey: previewDeviceKey(key.deviceKey),
          deviceKeyId: key.deviceKeyId,
          environmentId,
          connNonce: randomBytes(E2EE_CONN_NONCE_BYTES),
        };
        return {
          url: url.toString(),
          ticket,
          init: encodeWsInitFrame(session),
          ...deriveWsSessionKeys(session),
        };
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => null),
      ),
    );
}
