// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - serves the relay's TLS identity on a private-network socket; the handshake deadline lives in Node's connection callback.
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { acceptsPrivateNetworkConnection } from "../startupAccess.ts";

/** Where the pinned LAN listener accepts connections, for the endpoints this host advertises. */
export interface PinnedLanListener {
  readonly host: string;
  readonly port: number;
}

// A peer that opens a socket and never finishes the handshake must not hold it open.
const HANDSHAKE_TIMEOUT_MS = 10_000;

export class PinnedLanListenError extends Schema.TaggedError<PinnedLanListenError>()(
  "PinnedLanListenError",
  {
    host: Schema.String,
    port: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not open the pinned LAN listener on ${this.host}:${this.port}.`;
  }
}

const listen = (server: NodeNet.Server, host: string, port: number) =>
  Effect.callback<number, PinnedLanListenError>((resume) => {
    const onError = (cause: Error) => {
      server.off("listening", onListening);
      resume(Effect.fail(new PinnedLanListenError({ host, port, cause })));
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address();
      resume(
        typeof address === "object" && address !== null
          ? Effect.succeed(address.port)
          : Effect.fail(new PinnedLanListenError({ host, port, cause: address })),
      );
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen(port, host);
    } catch (cause) {
      server.off("error", onError);
      server.off("listening", onListening);
      resume(Effect.fail(new PinnedLanListenError({ host, port, cause })));
    }
  });

interface PinnedLanClients {
  readonly secureContext: NodeTls.SecureContext;
  readonly onClient: (socket: NodeTls.TLSSocket) => void;
}

/** Closes a peer outside the private network before any TLS byte; wraps the rest in TLS. */
export const admitPinnedLanClient = (raw: NodeNet.Socket, input: PinnedLanClients): void => {
  if (!acceptsPrivateNetworkConnection(raw)) {
    raw.destroy();
    return;
  }
  const socket = new NodeTls.TLSSocket(raw, {
    isServer: true,
    secureContext: input.secureContext,
    ALPNProtocols: ["http/1.1"],
  });
  const timer = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT_MS);
  socket.once("secure", () => clearTimeout(timer));
  socket.once("close", () => clearTimeout(timer));
  input.onClient(socket);
};

/**
 * Accepts TLS on the private network with the same key and certificate the relay route uses, so a
 * paired app that pins this host's key can reach it directly. Peers outside the private network
 * are closed before any TLS byte. Each handshake hands the socket to `onClient`, the same sink
 * relay connections use, so both reach one HTTP server. The listener closes with the scope.
 */
export const listenPinnedLan = Effect.fn("VpsRelay.listenPinnedLan")(function* (
  input: PinnedLanClients & { readonly host: string; readonly preferredPort: number },
) {
  const server = NodeNet.createServer((raw) => admitPinnedLanClient(raw, input));
  yield* Effect.addFinalizer(() => Effect.sync(() => server.close()));
  // Another server can hold the preferred port; any free port still serves, since clients learn
  // the port from the endpoints this host advertises.
  const port = yield* listen(server, input.host, input.preferredPort).pipe(
    Effect.catch(() => listen(server, input.host, 0)),
  );
  // Accept errors such as EMFILE come after listening; unhandled, they would crash the server.
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  server.on("error", (cause) =>
    runSync(Effect.logWarning("The pinned LAN listener failed to accept a connection", { cause })),
  );
  return { host: input.host, port } satisfies PinnedLanListener;
});
