// oxlint-disable effecttsgo/node-builtin-import -- runs a stand-in sidecar executable as a child process.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { sha256 } from "./config.ts";
import { relayStdinConfig, startQuicSidecar } from "./quicSidecar.ts";

const FIXTURES = new URL("../../../native/relay-quic/tests/fixtures/", import.meta.url);

let directory: string;
beforeEach(() => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snw-sidecar-test-"));
});
afterEach(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

/**
 * A stand-in for `snw-relay-quic`. Its first run reports a host and crashes. Its later runs
 * report the host after a pause, so a test can see the gap between two processes.
 */
const writeFakeSidecar = () => {
  const file = NodePath.join(directory, "fake-sidecar.mjs");
  NodeFS.writeFileSync(
    file,
    `#!${process.execPath}
import * as fs from "node:fs";
const state = ${JSON.stringify(NodePath.join(directory, "runs"))};
const runs = fs.existsSync(state) ? Number(fs.readFileSync(state, "utf8")) : 0;
fs.writeFileSync(state, String(runs + 1));
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const newline = buffer.indexOf("\\n");
  if (newline < 0) return;
  const line = buffer.slice(0, newline);
  buffer = "";
  fs.writeFileSync(state + ".config", line);
  const config = JSON.parse(line);
  console.log(JSON.stringify({ ev: "listening", addr: "0.0.0.0:4433" }));
  const announce = () => {
    for (const host of config.hosts) console.log(JSON.stringify({ ev: "host-up", host: host.name }));
  };
  if (runs === 0) {
    announce();
    setTimeout(() => process.exit(1), 100);
  } else {
    setTimeout(announce, 300);
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  return file;
};

const options = (binary: string) => ({
  binary,
  listen: { host: "127.0.0.1", port: 0 },
  tls: { key: Buffer.from("KEY\n"), cert: Buffer.from("CERT\n") },
  hosts: [{ name: "mini.example.com", secretSha256: sha256("test") }],
  restartBaseMs: 20,
  log: () => {},
});

describe("the relay's QUIC sidecar", () => {
  it("starts again after it exits, and reports the host only once the new process does", async () => {
    const events: Array<string> = [];
    const sidecar = await startQuicSidecar({
      ...options(writeFakeSidecar()),
      log: (event) => events.push(event.ev),
    });
    try {
      await expect.poll(() => sidecar.isUp("mini.example.com")).toBe(true);
      await expect.poll(() => sidecar.isUp("mini.example.com")).toBe(false);
      await expect.poll(() => sidecar.isUp("mini.example.com"), { timeout: 5_000 }).toBe(true);
      expect(events).toContain("quic-restart");
    } finally {
      await sidecar.close();
    }
  });

  it("does not start again once it is closed", async () => {
    const sidecar = await startQuicSidecar(options(writeFakeSidecar()));
    await sidecar.close();
    expect(NodeFS.readFileSync(NodePath.join(directory, "runs"), "utf8")).toBe("1");
    expect(sidecar.isUp("mini.example.com")).toBe(false);
  });

  it("sends the configuration shape the Rust side reads", () => {
    const fixture: unknown = JSON.parse(
      NodeFS.readFileSync(new URL("relay-config.json", FIXTURES), "utf8"),
    );
    expect(
      relayStdinConfig(
        {
          ...options("unused"),
          listen: { host: "0.0.0.0", port: 443 },
          congestion: "bbr",
        },
        "/run/relay.sock",
      ),
    ).toEqual(fixture);
  });
});
