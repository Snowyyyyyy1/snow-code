// oxlint-disable effecttsgo/node-builtin-import -- exercises L7 blind HTTP/WS relay and dual-stack coexistence over loopback sockets.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeFS from "node:fs";

import {
  VPS_RELAY_MUX_PROTOCOL,
  VPS_RELAY_STREAM_PATH,
  VpsRelayStreamAssignment,
} from "@t3tools/contracts";
import { MuxSession } from "@t3tools/shared/relayMux";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { WebSocket, WebSocketServer } from "ws";

import { TEST_IDENTITIES } from "../test/certificates.ts";
import {
  SECRETS,
  agentUpgrade,
  connectPinned,
  echo,
  openEcho,
  pinOfCertificate,
  relayAuthorization,
} from "../test/harness.ts";
import { sha256 } from "./config.ts";
import { startRelay, type RelayLogEvent } from "./relay.ts";

const MINI = TEST_IDENTITIES.mini;
const MINI_PIN = pinOfCertificate(MINI.cert);
const decodeAssignment = Schema.decodeUnknownSync(Schema.fromJsonString(VpsRelayStreamAssignment));

const startDualStackRelay = async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snow-relay-http-"));
  const events: Array<RelayLogEvent> = [];
  const relay = await startRelay({
    listen: { host: "127.0.0.1", port: 0, httpHost: "127.0.0.1", httpPort: 0 },
    relayName: TEST_IDENTITIES.relay.name,
    tls: {
      key: Buffer.from(TEST_IDENTITIES.relay.key),
      cert: Buffer.from(TEST_IDENTITIES.relay.cert),
    },
    hooks: { databaseFile: NodePath.join(dir, "hooks.sqlite") },
    hosts: [{ name: MINI.name, secretSha256: sha256(SECRETS.mini) }],
    log: (event) => events.push(event),
  });
  return {
    relay,
    events,
    [Symbol.asyncDispose]: async () => {
      await relay.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    },
  };
};

describe("L7 blind HTTP/WS relay dual-stack", () => {
  it("forwards HTTP and WebSocket traffic over raw-http mux streams alongside legacy SNI TLS", async () => {
    await using harness = await startDualStackRelay();
    const { relay } = harness;
    expect(relay.httpPort).toBeTypeOf("number");

    const assignments: Array<VpsRelayStreamAssignment> = [];
    const rawHttpServer = NodeHttp.createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.concat([Buffer.from(`${req.method}:${req.url}:`), ...chunks]));
      });
    });
    const rawWsServer = new WebSocketServer({ noServer: true });
    rawHttpServer.on("upgrade", (req, socket, head) => {
      rawWsServer.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data, isBinary) => {
          ws.send(
            isBinary
              ? Buffer.concat([Buffer.from("bin:"), Buffer.from(data as Buffer)])
              : `txt:${String(data)}`,
            {
              binary: isBinary,
            },
          );
        });
      });
    });

    const tlsHttpServer = NodeHttp.createServer();
    const tlsWsServer = new WebSocketServer({ noServer: true });
    tlsHttpServer.on("upgrade", (req, socket, head) => {
      tlsWsServer.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data) => ws.send(`${MINI.name}:${String(data)}`));
      });
    });

    const upgrade = await agentUpgrade(
      relay.port,
      VPS_RELAY_STREAM_PATH,
      relayAuthorization(SECRETS.mini),
      VPS_RELAY_MUX_PROTOCOL,
    );
    expect(upgrade.status).toBe(101);
    if (!("socket" in upgrade)) throw new Error("expected upgraded mux socket");

    const tls = await import("node:tls");
    const secureContext = tls.createSecureContext({
      key: MINI.key,
      cert: MINI.cert,
      minVersion: "TLSv1.3",
    });

    const session = new MuxSession({
      socket: upgrade.socket,
      role: "host",
      onClose: () => {},
      onStream: (stream, bytes) => {
        const assignment = decodeAssignment(bytes.toString("utf8"));
        assignments.push(assignment);
        if (assignment.mode === "raw-http") {
          rawHttpServer.emit("connection", stream);
        } else {
          const tlsSocket = new tls.TLSSocket(stream, {
            isServer: true,
            secureContext,
            ALPNProtocols: ["http/1.1"],
          });
          tlsSocket.on("error", () => {});
          tlsHttpServer.emit("connection", tlsSocket);
        }
      },
    });

    try {
      // 1. L7 blind HTTP POST over httpPort
      const httpReply = await new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port: relay.httpPort,
            path: "/_e2ee/v1/http",
            method: "POST",
            headers: {
              host: `${MINI.name}:443`,
              "x-real-ip": "203.0.113.42",
              "content-type": "application/vnd.snow.e2ee-v1",
            },
          },
          (res) => {
            const chunks: Array<Buffer> = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }),
            );
          },
        );
        req.on("error", reject);
        req.end(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      });
      expect(httpReply.status).toBe(200);
      expect(httpReply.body).toEqual(
        Buffer.concat([Buffer.from("POST:/_e2ee/v1/http:"), Buffer.from([0xde, 0xad, 0xbe, 0xef])]),
      );

      // 2. L7 blind WebSocket upgrade over httpPort (binary frame)
      const wsReply = await new Promise<Buffer>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${relay.httpPort}/ws?e2ee=1`, {
          headers: { host: MINI.name },
        });
        ws.once("open", () => ws.send(Buffer.from("ciphertext-frame"), { binary: true }));
        ws.once("message", (data) => {
          ws.close();
          resolve(Buffer.from(data as Buffer));
        });
        ws.once("error", reject);
      });
      expect(wsReply.toString("utf8")).toBe("bin:ciphertext-frame");

      // 3. Legacy SNI TLS passthrough over port still works simultaneously on the same MuxSession
      const pinnedSocket = await connectPinned(relay.port, MINI.name, MINI_PIN);
      const legacyWs = await openEcho(pinnedSocket, MINI.name);
      expect(await echo(legacyWs, "legacy-ok")).toBe(`${MINI.name}:legacy-ok`);
      legacyWs.terminate();

      expect(assignments[0]).toMatchObject({
        serverName: MINI.name,
        clientAddress: "203.0.113.42",
        mode: "raw-http",
      });
      expect(assignments[1]).toMatchObject({
        serverName: MINI.name,
        mode: "raw-http",
      });
      expect(assignments[2]?.mode).toBeUndefined();
    } finally {
      session.close();
      rawWsServer.close();
      tlsWsServer.close();
    }
  });

  it("rejects unknown, offline, and malformed HTTP requests on httpPort", async () => {
    await using harness = await startDualStackRelay();
    const { relay } = harness;

    const sendRaw = async (payload: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const socket = NodeNet.connect(relay.httpPort!, "127.0.0.1", () => {
          socket.write(payload);
        });
        const chunks: Array<Buffer> = [];
        socket.on("data", (chunk) => chunks.push(chunk));
        socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        socket.on("error", reject);
      });

    // Missing Host -> 400
    expect(await sendRaw("GET /healthz HTTP/1.1\r\n\r\n")).toContain("400 Bad Request");
    // Unknown Host -> 404
    expect(await sendRaw("GET /healthz HTTP/1.1\r\nHost: unknown.example.com\r\n\r\n")).toContain(
      "404 Not Found",
    );
    // Registered Host that is offline -> 502
    expect(await sendRaw(`GET /healthz HTTP/1.1\r\nHost: ${MINI.name}\r\n\r\n`)).toContain(
      "502 Bad Gateway",
    );
  });
});
