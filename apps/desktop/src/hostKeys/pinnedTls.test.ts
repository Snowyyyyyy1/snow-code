// @effect-diagnostics nodeBuiltinImport:off -- Real TLS servers and certificate fixtures, read from disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import { assert, describe, it } from "@effect/vitest";

import { hostKeyPinOfCertificate, PinnedHttpsAgent } from "./pinnedTls.ts";

const fixture = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const host = { key: fixture("pinned-host-key.pem"), cert: fixture("pinned-host-cert.pem") };
const other = { key: fixture("other-host-key.pem"), cert: fixture("other-host-cert.pem") };
const caIssued = {
  key: fixture("test-ca-issued-key.pem"),
  cert: fixture("test-ca-issued-cert.pem"),
};
const testCa = fixture("test-ca-cert.pem");
const hostPin = hostKeyPinOfCertificate(new NodeCrypto.X509Certificate(host.cert));

/** A TLS server that counts every decrypted byte a client sends, and answers HTTP with 200. */
const serve = async (identity: { readonly key: string; readonly cert: string }) => {
  let receivedBytes = 0;
  const server = NodeTls.createServer(identity, (socket) => {
    socket.on("data", (chunk: Buffer) => {
      receivedBytes += chunk.length;
      socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok");
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  return {
    port,
    server,
    receivedBytes: () => receivedBytes,
    [Symbol.asyncDispose]: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const get = (port: number, agent: NodeHttps.Agent, hostname = "localhost") =>
  new Promise<{ readonly status: number } | { readonly error: Error }>((resolve) => {
    NodeHttps.get({ hostname, port, path: "/", agent }, (response) => {
      response.resume();
      resolve({ status: response.statusCode ?? 0 });
    }).on("error", (error) => resolve({ error }));
  });

describe("PinnedHttpsAgent", () => {
  it("connects to the paired key, whatever CA trusts it", async () => {
    await using server = await serve(host);
    assert.deepStrictEqual(await get(server.port, new PinnedHttpsAgent(hostPin)), { status: 200 });
    assert.deepStrictEqual(await get(server.port, new PinnedHttpsAgent(hostPin), "127.0.0.1"), {
      status: 200,
    });
  });

  it.each([
    ["another self-signed key", other],
    ["a certificate from a CA the client trusts", caIssued],
  ])("refuses %s before writing a byte", async (_name, identity) => {
    await using server = await serve(identity);
    const result = await get(server.port, new PinnedHttpsAgent(hostPin, { ca: testCa }));
    assert.isTrue("error" in result && result.error.name === "HostKeyPinMismatchError");
    assert.strictEqual(server.receivedBytes(), 0);
  });

  it("checks every new connection, so a host that changes keys is refused", async () => {
    await using server = await serve(host);
    const agent = new PinnedHttpsAgent(hostPin, { keepAlive: true });
    assert.deepStrictEqual(await get(server.port, agent), { status: 200 });
    const before = server.receivedBytes();
    server.server.setSecureContext(other);
    const result = await get(server.port, agent);
    assert.isTrue("error" in result && result.error.name === "HostKeyPinMismatchError");
    assert.strictEqual(server.receivedBytes(), before);
  });
});
