// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- drives a real nginx container with real sockets.
/** Verifies `nginx/snow-relay-http.conf` in Docker against a real L7 relay (`node infra/vps-relay/scripts/verify-nginx.ts`). */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  VPS_RELAY_MUX_PROTOCOL,
  VPS_RELAY_STREAM_PATH,
  VpsRelayStreamAssignment,
} from "@t3tools/contracts";
import { MuxSession } from "@t3tools/shared/relayMux";
import * as Schema from "effect/Schema";
import { WebSocket, WebSocketServer } from "ws";

import { sha256 } from "../src/config.ts";
import { startRelay, type Relay, type RelayLogEvent } from "../src/relay.ts";
import { TEST_IDENTITIES } from "../test/certificates.ts";
import { SECRETS, agentUpgrade, relayAuthorization } from "../test/harness.ts";

const NGINX_IMAGE =
  "nginx:1.29-alpine@sha256:5616878291a2eed594aee8db4dade5878cf7edcb475e59193904b198d9b830de";
const SITE_NAME = TEST_IDENTITIES.mbp.name;
const SITE_BODY = "existing site";

const here = NodePath.dirname(new URL(import.meta.url).pathname);
const decodeAssignment = Schema.decodeUnknownSync(Schema.fromJsonString(VpsRelayStreamAssignment));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const docker = (...args: Array<string>) =>
  NodeChildProcess.execFileSync("docker", args, { encoding: "utf8" }).trim();

const print = (line: string) => process.stdout.write(`${line}\n`);
const failures: Array<string> = [];
const check = (name: string, ok: boolean, detail = "") => {
  print(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures.push(name);
};

const replaceOnce = (text: string, from: string, to: string) => {
  if (!text.includes(from)) throw new Error(`sample no longer contains ${JSON.stringify(from)}`);
  return text.replace(from, to);
};

/** The shipped L7 blind-relay sample with this test's host name, loopback port, and certs. */
const renderHttpConfig = (relayHttpPort: number) => {
  let config = NodeFS.readFileSync(NodePath.join(here, "../nginx/snow-relay-http.conf"), "utf8");
  config = replaceOnce(
    config,
    "server 127.0.0.1:28444;",
    `server host.docker.internal:${relayHttpPort};`,
  );
  config = replaceOnce(
    config,
    "server_name *.r2.relay.example.com;",
    `server_name ${TEST_IDENTITIES.mini.name};`,
  );
  config = replaceOnce(
    config,
    "/etc/letsencrypt/live/r2.relay.example.com/fullchain.pem",
    "/etc/nginx/relay-host.crt",
  );
  config = replaceOnce(
    config,
    "/etc/letsencrypt/live/r2.relay.example.com/privkey.pem",
    "/etc/nginx/relay-host.key",
  );
  return config.replace("    listen [::]:443 ssl http2;\n", "");
};

const siteServerBlock = `
server {
    listen 443 ssl http2 default_server;
    server_name ${SITE_NAME};
    ssl_certificate     /etc/nginx/site.crt;
    ssl_certificate_key /etc/nginx/site.key;
    access_log /var/log/nginx/site.log site;
    location / { return 200 "${SITE_BODY}\\n"; }
}
`;

const httpsRequest = (options: {
  readonly port: number;
  readonly hostHeader: string;
  readonly servername?: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: Buffer;
}) =>
  new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
    const req = NodeHttps.request(
      {
        host: "127.0.0.1",
        port: options.port,
        servername: options.servername ?? options.hostHeader,
        method: options.method,
        path: options.path,
        rejectUnauthorized: false,
        headers: {
          host: options.hostHeader,
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      },
    );
    req.on("error", reject);
    if (options.body) req.end(options.body);
    else req.end();
  });

const wsBinaryEcho = (port: number, hostName: string, payload: Buffer) =>
  new Promise<Buffer>((resolve, reject) => {
    const agent = new NodeHttps.Agent({ servername: hostName, rejectUnauthorized: false });
    const ws = new WebSocket(`wss://127.0.0.1:${port}/ws?e2ee=1`, {
      agent,
      headers: { host: hostName },
    });
    ws.once("open", () => ws.send(payload, { binary: true }));
    ws.once("message", (data) => {
      ws.close();
      agent.destroy();
      resolve(Buffer.from(data as Buffer));
    });
    ws.once("error", (error) => {
      agent.destroy();
      reject(error);
    });
  });

const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snow-relay-nginx-"));
const container = `snow-relay-nginx-${process.pid}`;
let relay: Relay | undefined;
let muxSession: MuxSession | undefined;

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
          ? Buffer.concat([Buffer.from("e2ee-bin:"), Buffer.from(data as Buffer)])
          : `e2ee-txt:${String(data)}`,
        { binary: isBinary },
      );
    });
  });
});

try {
  docker("version", "--format", "{{.Server.Version}}");
  const events: Array<RelayLogEvent> = [];
  const assignments: Array<VpsRelayStreamAssignment> = [];
  relay = await startRelay({
    listen: { host: "127.0.0.1", port: 0, httpHost: "0.0.0.0", httpPort: 0 },
    relayName: TEST_IDENTITIES.relay.name,
    tls: {
      key: Buffer.from(TEST_IDENTITIES.relay.key),
      cert: Buffer.from(TEST_IDENTITIES.relay.cert),
    },
    hosts: [{ name: TEST_IDENTITIES.mini.name, secretSha256: sha256(SECRETS.mini) }],
    hooks: { databaseFile: ":memory:" },
    log: (event) => events.push(event),
  });
  const relayHttpPort = relay.httpPort;
  if (relayHttpPort === undefined) throw new Error("expected relay.httpPort to be bound");

  // Connect one mux host that serves raw-http streams.
  const upgrade = await agentUpgrade(
    relay.port,
    VPS_RELAY_STREAM_PATH,
    relayAuthorization(SECRETS.mini),
    VPS_RELAY_MUX_PROTOCOL,
  );
  if (upgrade.status !== 101 || !("socket" in upgrade)) {
    throw new Error(`mux upgrade failed with status ${upgrade.status}`);
  }
  muxSession = new MuxSession({
    socket: upgrade.socket,
    role: "host",
    onClose: () => {},
    onStream: (stream, bytes) => {
      const assignment = decodeAssignment(bytes.toString("utf8"));
      assignments.push(assignment);
      rawHttpServer.emit("connection", stream);
    },
  });

  NodeFS.writeFileSync(NodePath.join(directory, "site.crt"), TEST_IDENTITIES.mbp.cert);
  NodeFS.writeFileSync(NodePath.join(directory, "site.key"), TEST_IDENTITIES.mbp.key);
  NodeFS.writeFileSync(NodePath.join(directory, "relay-host.crt"), TEST_IDENTITIES.mini.cert);
  NodeFS.writeFileSync(NodePath.join(directory, "relay-host.key"), TEST_IDENTITIES.mini.key);
  NodeFS.writeFileSync(
    NodePath.join(directory, "http-relay.conf"),
    renderHttpConfig(relayHttpPort),
  );
  NodeFS.writeFileSync(
    NodePath.join(directory, "nginx.conf"),
    `worker_processes 1;\nevents {}\nhttp {\n  log_format site '$remote_addr sni=$ssl_server_name';\n${siteServerBlock}\n  include /etc/nginx/http-relay.conf;\n}\n`,
  );
  docker(
    "run",
    "-d",
    "--rm",
    "--name",
    container,
    "--add-host",
    "host.docker.internal:host-gateway",
    "-p",
    "127.0.0.1::443",
    "-v",
    `${directory}/nginx.conf:/etc/nginx/nginx.conf:ro`,
    "-v",
    `${directory}/http-relay.conf:/etc/nginx/http-relay.conf:ro`,
    "-v",
    `${directory}/site.crt:/etc/nginx/site.crt:ro`,
    "-v",
    `${directory}/site.key:/etc/nginx/site.key:ro`,
    "-v",
    `${directory}/relay-host.crt:/etc/nginx/relay-host.crt:ro`,
    "-v",
    `${directory}/relay-host.key:/etc/nginx/relay-host.key:ro`,
    NGINX_IMAGE,
  );
  const published = Number(docker("port", container, "443/tcp").split("\n")[0]!.split(":").at(-1));
  await sleep(500);
  const logs = docker("logs", container);
  check(
    "nginx accepts the shipped snow-relay-http.conf sample",
    !/\[(emerg|alert|crit)\]/.test(logs),
    logs.split("\n").at(-1),
  );

  // 1. Existing HTTPS site stays on port 443 unmodified.
  const siteRes = await httpsRequest({
    port: published,
    hostHeader: SITE_NAME,
    method: "GET",
    path: "/",
  });
  check(
    "existing site answers its own name on shared port 443",
    siteRes.status === 200 && siteRes.body.toString("utf8").includes(SITE_BODY),
  );
  const unknownRes = await httpsRequest({
    port: published,
    hostHeader: "other.example.test",
    method: "GET",
    path: "/",
  });
  check(
    "an unknown name reaches the existing default_server site",
    unknownRes.status === 200 && unknownRes.body.toString("utf8").includes(SITE_BODY),
  );
  const siteLog = docker("exec", container, "cat", "/var/log/nginx/site.log").split("\n");
  const siteClient = siteLog[0]?.split(" ")[0] ?? "";
  check("the site logs the connecting client address", siteClient !== "", siteLog[0]);

  // 2. L7 blind HTTP tunnel POST /_e2ee/v1/http passes ciphertext through nginx -> 28444 -> mux host.
  const cipherPayload = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
  const e2eeHttpRes = await httpsRequest({
    port: published,
    hostHeader: TEST_IDENTITIES.mini.name,
    method: "POST",
    path: "/_e2ee/v1/http",
    headers: { "content-type": "application/vnd.snow.e2ee-v1" },
    body: cipherPayload,
  });
  check(
    "L7 POST /_e2ee/v1/http forwards raw ciphertext to the host",
    e2eeHttpRes.status === 200 &&
      e2eeHttpRes.body.equals(Buffer.concat([Buffer.from("POST:/_e2ee/v1/http:"), cipherPayload])),
  );
  check(
    "L7 HTTP stream carries raw-http assignment with forwarded client address",
    assignments[0]?.mode === "raw-http" && assignments[0]?.clientAddress === siteClient,
    `mode=${String(assignments[0]?.mode)} client=${String(assignments[0]?.clientAddress)} site=${siteClient}`,
  );

  // 3. L7 blind WebSocket /ws?e2ee=1 upgrades and echoes binary frames through nginx.
  const wsReply = await wsBinaryEcho(
    published,
    TEST_IDENTITIES.mini.name,
    Buffer.from("e2ee-ciphertext-frame"),
  );
  check(
    "L7 WSS /ws?e2ee=1 upgrades and echoes binary ciphertext frames",
    wsReply.toString("utf8") === "e2ee-bin:e2ee-ciphertext-frame",
  );

  // 4. 30 concurrent L7 WebSocket + HTTP clients reach the host cleanly without keepalive cross-talk.
  const concurrent = await Promise.all(
    Array.from({ length: 30 }, (_, index) =>
      wsBinaryEcho(published, TEST_IDENTITIES.mini.name, Buffer.from(`frame-${index}`)),
    ),
  );
  check(
    "30 concurrent L7 WSS clients reach the host through nginx and relay",
    concurrent.every((reply, index) => reply.toString("utf8") === `e2ee-bin:frame-${index}`),
  );

  const splicedEvent = events.find(
    (event) => event.ev === "http-client" && event.result === "spliced",
  );
  check(
    "the relay logs the same client address from X-Real-IP as nginx",
    typeof splicedEvent?.from === "string" && splicedEvent.from === siteClient,
    `relay=${String(splicedEvent?.from)} site=${siteClient}`,
  );

  // 5. When the relay stops, existing sites keep answering and relay host returns 502.
  muxSession.close();
  await relay.close();
  relay = undefined;
  const siteAfterStop = await httpsRequest({
    port: published,
    hostHeader: SITE_NAME,
    method: "GET",
    path: "/",
  });
  check(
    "the existing site still answers while the relay is down",
    siteAfterStop.status === 200 && siteAfterStop.body.toString("utf8").includes(SITE_BODY),
  );
  const relayAfterStop = await httpsRequest({
    port: published,
    hostHeader: TEST_IDENTITIES.mini.name,
    method: "POST",
    path: "/_e2ee/v1/http",
    body: Buffer.from("ping"),
  });
  check(
    "nginx returns 502 for the relay host while the relay is down",
    relayAfterStop.status === 502,
    `status=${relayAfterStop.status}`,
  );
} finally {
  muxSession?.close();
  rawWsServer.close();
  rawHttpServer.close();
  await relay?.close();
  try {
    docker("rm", "-f", container);
  } catch {}
  NodeFS.rmSync(directory, { recursive: true, force: true });
}

print(failures.length === 0 ? "\nall checks passed" : `\n${failures.length} check(s) failed`);
process.exit(failures.length === 0 ? 0 : 1);
