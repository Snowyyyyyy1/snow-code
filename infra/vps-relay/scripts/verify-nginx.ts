// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- drives a real nginx container with real sockets.
/**
 * Checks that nginx `stream` can share port 443 with the relay: run the shipped sample
 * `nginx/snow-relay-stream.conf` in a Docker container in front of a real relay and hosts.
 * Needs Docker and the pinned nginx image, and touches no other machine:
 *
 *   node infra/vps-relay/scripts/verify-nginx.ts
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";

import { sha256 } from "../src/config.ts";
import { startRelay, type Relay, type RelayLogEvent } from "../src/relay.ts";
import { TEST_IDENTITIES } from "../test/certificates.ts";
import {
  FakeHost,
  SECRETS,
  connectPinned,
  echo,
  openEcho,
  pinOfCertificate,
} from "../test/harness.ts";
import { FakeMuxHost } from "../test/muxHost.ts";

const NGINX_IMAGE =
  "nginx:1.29-alpine@sha256:5616878291a2eed594aee8db4dade5878cf7edcb475e59193904b198d9b830de";
const PROXY_TIMEOUT_SECONDS = 4;
const SITE_NAME = TEST_IDENTITIES.mbp.name;
const SITE_BODY = "existing site";

const here = NodePath.dirname(new URL(import.meta.url).pathname);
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

/** The shipped sample with this test's names, the relay's address and a short idle timeout. */
const renderStreamConfig = (relayPort: number) => {
  let config = NodeFS.readFileSync(NodePath.join(here, "../nginx/snow-relay-stream.conf"), "utf8");
  config = replaceOnce(
    config,
    ".relay.example.com  snow_relay;",
    `${TEST_IDENTITIES.mini.name}  snow_relay;`,
  );
  config = replaceOnce(config, "relay.example.com ", `${TEST_IDENTITIES.relay.name} `);
  config = replaceOnce(
    config,
    "server 127.0.0.1:28443;",
    `server host.docker.internal:${relayPort};`,
  );
  config = replaceOnce(config, "proxy_timeout 1h;", `proxy_timeout ${PROXY_TIMEOUT_SECONDS}s;`);
  return config.replace("    listen [::]:443;\n", "");
};

const siteConfig = `
http {
  log_format site '$remote_addr via=$realip_remote_addr sni=$ssl_server_name';
  access_log /var/log/nginx/site.log site;
  server {
    listen 127.0.0.1:8443 ssl proxy_protocol;
    ssl_certificate /etc/nginx/site.crt;
    ssl_certificate_key /etc/nginx/site.key;
    set_real_ip_from 127.0.0.1;
    real_ip_header proxy_protocol;
    location / { return 200 "${SITE_BODY}\\n"; }
  }
}
`;

/** One HTTPS GET, with or without SNI, to nginx's published port. */
const get = (port: number, servername: string | undefined) =>
  new Promise<string>((resolve) => {
    const socket = NodeTls.connect({
      host: "127.0.0.1",
      port,
      ...(servername === undefined ? {} : { servername }),
      rejectUnauthorized: false,
    });
    let body = "";
    socket.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    socket.on("secureConnect", () =>
      socket.write("GET / HTTP/1.1\r\nhost: site\r\nconnection: close\r\n\r\n"),
    );
    socket.on("error", () => {});
    socket.once("close", () => resolve(body));
  });

const startRelayBehindNginx = (port: number, events: Array<RelayLogEvent>, mux: boolean) =>
  startRelay({
    listen: { host: "0.0.0.0", port, proxyProtocol: true },
    mux,
    relayName: TEST_IDENTITIES.relay.name,
    tls: {
      key: Buffer.from(TEST_IDENTITIES.relay.key),
      cert: Buffer.from(TEST_IDENTITIES.relay.cert),
    },
    hosts: [{ name: TEST_IDENTITIES.mini.name, secretSha256: sha256(SECRETS.mini) }],
    hooks: { databaseFile: ":memory:" },
    limits: { muxPingIntervalMs: 1_000 },
    log: (event) => events.push(event),
  });

const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snow-relay-nginx-"));
const container = `snow-relay-nginx-${process.pid}`;
let relay: Relay | undefined;

try {
  docker("version", "--format", "{{.Server.Version}}");
  const events: Array<RelayLogEvent> = [];
  relay = await startRelayBehindNginx(0, events, true);
  const relayPort = relay.port;

  NodeFS.writeFileSync(NodePath.join(directory, "site.crt"), TEST_IDENTITIES.mbp.cert);
  NodeFS.writeFileSync(NodePath.join(directory, "site.key"), TEST_IDENTITIES.mbp.key);
  NodeFS.writeFileSync(NodePath.join(directory, "stream.conf"), renderStreamConfig(relayPort));
  NodeFS.writeFileSync(
    NodePath.join(directory, "nginx.conf"),
    `worker_processes 1;\nevents {}\ninclude /etc/nginx/stream.conf;\n${siteConfig}`,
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
    `${directory}/stream.conf:/etc/nginx/stream.conf:ro`,
    "-v",
    `${directory}/site.crt:/etc/nginx/site.crt:ro`,
    "-v",
    `${directory}/site.key:/etc/nginx/site.key:ro`,
    NGINX_IMAGE,
  );
  const published = Number(docker("port", container, "443/tcp").split("\n")[0]!.split(":").at(-1));
  await sleep(500);
  const logs = docker("logs", container);
  check(
    "nginx accepts the shipped sample",
    !/\[(emerg|alert|crit)\]/.test(logs),
    logs.split("\n").at(-1),
  );

  // 1. The existing sites keep working, with or without a name nginx knows.
  check(
    "existing site answers its own name",
    (await get(published, SITE_NAME)).includes(SITE_BODY),
  );
  check(
    "an unknown name reaches the existing site",
    (await get(published, "other.example.test")).includes(SITE_BODY),
  );
  check(
    "a client without SNI reaches the existing site",
    (await get(published, undefined)).includes(SITE_BODY),
  );
  const siteLog = docker("exec", container, "cat", "/var/log/nginx/site.log").split("\n");
  const siteClient = siteLog[0]?.split(" ")[0] ?? "";
  check(
    "the site sees the real client address, not nginx's own",
    siteClient !== "" && siteClient !== "127.0.0.1" && (siteLog[0] ?? "").includes("via=127.0.0.1"),
    siteLog[0],
  );

  // 2. The relay's mux transport through nginx: two links, then many streams.
  const mux = new FakeMuxHost(TEST_IDENTITIES.mini, published, SECRETS.mini, {
    links: 2,
    limits: { pingIntervalMs: 1_000 },
  });
  await mux.connect();
  check("two mux links open through nginx", mux.sessions.size === 2);
  const pin = pinOfCertificate(TEST_IDENTITIES.mini.cert);
  const replies = await Promise.all(
    Array.from({ length: 50 }, async () => {
      const socket = await connectPinned(published, TEST_IDENTITIES.mini.name, pin);
      const ws = await openEcho(socket, TEST_IDENTITIES.mini.name);
      const reply = await echo(ws, "ping");
      ws.terminate();
      return reply;
    }),
  );
  check(
    "50 concurrent clients reach the host through nginx and the relay",
    replies.every((reply) => reply === `${TEST_IDENTITIES.mini.name}:ping`),
  );
  const clientFrom = events.find(
    (event) => event.ev === "client" && event.result === "spliced",
  )?.from;
  check(
    "the relay logs the same real client address as the site",
    typeof clientFrom === "string" && clientFrom === siteClient,
    `relay ${String(clientFrom)} / site ${siteClient}`,
  );

  // 3. PING keeps a link alive past nginx's idle timeout, which cuts an idle plain connection.
  const idle = NodeTls.connect({
    host: "127.0.0.1",
    port: published,
    servername: SITE_NAME,
    rejectUnauthorized: false,
  });
  idle.on("error", () => {});
  const idleStart = performance.now();
  let idleClosedAfter = -1;
  idle.once("close", () => (idleClosedAfter = performance.now() - idleStart));
  await sleep((PROXY_TIMEOUT_SECONDS + 5) * 1_000);
  check(
    "nginx cuts a connection idle past proxy_timeout",
    idleClosedAfter > 0,
    `${Math.round(idleClosedAfter)} ms`,
  );
  check(
    "both mux links survive the same idle time",
    mux.sessions.size === 2 && mux.closes.length === 0,
  );

  // 4. The relay stops: the sites carry on and relay names fail fast.
  mux.close();
  await relay.close();
  relay = undefined;
  check(
    "the existing site still answers with the relay down",
    (await get(published, SITE_NAME)).includes(SITE_BODY),
  );
  const refused = await get(published, TEST_IDENTITIES.mini.name);
  check("a relay name gets no answer while the relay is down", refused === "");

  // 5. A relay that predates mux still works behind nginx: control WebSocket plus stream pool.
  relay = await startRelayBehindNginx(relayPort, events, false);
  const legacy = new FakeHost(TEST_IDENTITIES.mini, published, SECRETS.mini);
  await legacy.connect();
  await sleep(500);
  const socket = await connectPinned(published, TEST_IDENTITIES.mini.name, pin);
  const ws = await openEcho(socket, TEST_IDENTITIES.mini.name);
  check(
    "the legacy pool transport works through nginx",
    (await echo(ws, "legacy")) === `${TEST_IDENTITIES.mini.name}:legacy`,
  );
  ws.terminate();
  legacy.close();
} finally {
  await relay?.close();
  try {
    docker("rm", "-f", container);
  } catch {}
  NodeFS.rmSync(directory, { recursive: true, force: true });
}

print(failures.length === 0 ? "\nall checks passed" : `\n${failures.length} check(s) failed`);
process.exit(failures.length === 0 ? 0 : 1);
