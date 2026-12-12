// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- drives a real HTTP server over a mux link in memory.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import { MuxSession, type MuxStream } from "@t3tools/shared/relayMux";
import { expect, it } from "vite-plus/test";

import { acceptMuxStream } from "../vpsRelay/muxRelayLink.ts";
import { attachE2eeHttpInterceptor } from "./e2eeHttpInterceptor.ts";
import * as E2eeKeyStore from "./E2eeKeyStore.ts";

const HOST = "mini.relay.example";
const ignore = () => {};
const closed = (emitter: NodeStream.Stream) =>
  new Promise<void>((resolve) => emitter.once("close", () => resolve()));

// Relay-side bookkeeping, as infra/vps-relay `assignMux` does it: a client socket piped to the
// stream, with both destroyed when either one closes.
const connectClient = async (relay: MuxSession, listener: NodeNet.Server, request: string) => {
  const accepted = new Promise<NodeNet.Socket>((resolve) => listener.once("connection", resolve));
  const client = NodeNet.connect((listener.address() as NodeNet.AddressInfo).port, "127.0.0.1");
  client.on("error", ignore);
  const proxy = await accepted;
  const tunnel = relay.openStream(
    Buffer.from(
      JSON.stringify({ streamId: "s", serverName: HOST, clientAddress: null, mode: "raw-http" }),
    ),
  );
  tunnel.on("error", ignore);
  proxy.on("error", ignore);
  tunnel.write(Buffer.from(request));
  proxy.pipe(tunnel);
  tunnel.pipe(proxy);
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    proxy.destroy();
    tunnel.destroy();
  };
  proxy.once("close", finish);
  tunnel.once("close", finish);
  return { client, tunnel };
};

// Production leak: a WebSocket upgrade over the relay that is not the E2EE socket gets a 426 and
// `socket.end`. Nobody reads the upgraded socket again, so once the client closes cleanly the
// relay frees its stream (no RST after a two-sided FIN) and the host's stream stays open forever.
it("frees the stream of a rejected WebSocket upgrade after the client closes cleanly", async () => {
  const [relaySocket, hostSocket] = NodeStream.duplexPair();
  const server = attachE2eeHttpInterceptor(
    NodeHttp.createServer((_request, response) => response.end("ok")),
    E2eeKeyStore.createE2eeHttpBridge(),
  );
  // A listener, as the app's own server has: the interceptor decides before it is reached.
  server.on("upgrade", ignore);
  const hostStreams: Array<MuxStream> = [];
  const host = new MuxSession({
    socket: hostSocket,
    role: "host",
    onClose: ignore,
    onStream: (stream, bytes) =>
      acceptMuxStream(stream, bytes, HOST, (client) => {
        hostStreams.push(client);
        server.emit("connection", client);
      }),
  });
  const relay = new MuxSession({ socket: relaySocket, role: "relay", onClose: ignore });
  const listener = NodeNet.createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));

  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const { client, tunnel } = await connectClient(
        relay,
        listener,
        "GET /api/preview/tunnel HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n",
      );
      const answered = new Promise<string>((resolve) =>
        client.once("data", (d) => resolve(String(d))),
      );
      expect(await answered).toContain("426");
      client.end();
      await Promise.all([closed(client), closed(tunnel)]);
    }
    // Every host stream must close on its own; before the fix they stayed open indefinitely.
    await Promise.all(hostStreams.map((stream) => (stream.destroyed ? undefined : closed(stream))));
    expect(relay.streamCount).toBe(0);
    expect(host.streamCount).toBe(0);
  } finally {
    host.close();
    relay.close();
    listener.close();
  }
});
