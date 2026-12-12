// oxlint-disable effecttsgo/node-builtin-import -- drives both ends of a mux link over an in-memory duplex pair.
import * as NodeStream from "node:stream";

import { VpsRelayMuxReset } from "@t3tools/contracts";
import { MuxResetError, MuxSession, type MuxStream } from "@t3tools/shared/relayMux";
import { expect, it } from "vite-plus/test";

import { acceptMuxStream } from "./muxRelayLink.ts";

const HOST = "mini.relay.example";
const ignore = () => {};

const makeLink = () => {
  const [relaySocket, hostSocket] = NodeStream.duplexPair();
  let accept: (stream: MuxStream) => void = ignore;
  const client = new Promise<MuxStream>((resolve) => {
    accept = resolve;
  });
  const host = new MuxSession({
    socket: hostSocket,
    role: "host",
    onStream: (stream, bytes) => acceptMuxStream(stream, bytes, HOST, accept),
    onClose: ignore,
  });
  const relay = new MuxSession({ socket: relaySocket, role: "relay", onClose: ignore });
  return { host, relay, client };
};

const assignment = (mode?: string) =>
  Buffer.from(
    JSON.stringify({
      streamId: "s",
      serverName: HOST,
      clientAddress: null,
      ...(mode === undefined ? {} : { mode }),
    }),
  );

// The service died on 2026-12-10 when the host refused a legacy TLS-splice stream: the refusal
// reached `error` with no listener. Vitest fails the run on any such uncaught error.
it("refuses a legacy TLS-splice stream without an uncaught error", async () => {
  const { host, relay } = makeLink();
  const relayEnd = relay.openStream(assignment());
  const failure = await new Promise<Error>((resolve) => relayEnd.once("error", resolve));
  expect((failure as MuxResetError).resetCode).toBe(VpsRelayMuxReset.Refused);
  expect(host.streamCount).toBe(0);
  host.close();
  relay.close();
});

it("survives a relay reset after the HTTP server let go of the stream", async () => {
  const { host, relay, client } = makeLink();
  const relayEnd = relay.openStream(assignment("raw-http"));
  relayEnd.on("error", ignore);
  // An upgrade hands the socket off and the HTTP server drops its own error listener.
  const hostEnd = await client;
  const closed = new Promise<void>((resolve) => hostEnd.once("close", () => resolve()));
  relayEnd.destroy();
  await closed;
  expect(host.streamCount).toBe(0);
  host.close();
  relay.close();
});
