// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- drives the webhook routes over real loopback TLS.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  FakeHost,
  SECRETS,
  relayAuthorization,
  relayRequest,
  startTestRelay,
} from "../test/harness.ts";
import { TEST_IDENTITIES } from "../test/certificates.ts";
import { HookInbox, HOOK_INBOX_MAX_ROWS, HOOK_INBOX_MAX_ROWS_PER_HOOK } from "./hookInbox.ts";

const MINI = TEST_IDENTITIES.mini.name;
const MBP = TEST_IDENTITIES.mbp.name;
const MIB = 1024 * 1024;
const HOOK_RATE_PER_HOOK = 60;
const FIXED_NOW = Date.UTC(2026, 11, 4);

const send = (
  port: number,
  path: string,
  options: { method?: string; body?: string | Buffer; headers?: Record<string, string> } = {},
) =>
  relayRequest(port, {
    method: options.method ?? "POST",
    path,
    ...(options.body === undefined ? {} : { body: Buffer.from(options.body) }),
    ...(options.headers === undefined ? {} : { headers: options.headers }),
  });

/** Posts one webhook and returns its delivery id. */
const postHook = async (port: number, path: string, body = "payload") => {
  const answer = await send(port, path, { body });
  expect(answer.status).toBe(202);
  return JSON.parse(answer.body).deliveryId as string;
};

const pull = (port: number, hostSecret: string, query = "") =>
  relayRequest(port, {
    method: "GET",
    path: `/v1/agent/hooks${query}`,
    authorization: relayAuthorization(hostSecret),
  });

const pulledHooks = async (port: number, hostSecret: string, query = "") => {
  const answer = await pull(port, hostSecret, query);
  expect(answer.status).toBe(200);
  return JSON.parse(answer.body).hooks as Array<{
    deliveryId: string;
    hookId: string;
    rawHookId: string;
    rawToken: string;
    query: string;
    method: string;
    headers: Record<string, string>;
    bodyBase64: string;
  }>;
};

const ack = (port: number, hostSecret: string, deliveryId: string) =>
  relayRequest(port, {
    method: "POST",
    path: `/v1/agent/hooks/${deliveryId}/ack`,
    authorization: relayAuthorization(hostSecret),
  });

const inboxFile = () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vps-relay-held-"));
  return { file: NodePath.join(directory, "hooks.sqlite"), directory };
};

describe("webhook ingress", () => {
  it("holds a webhook for an offline host, answers 202 with a delivery id, and returns it byte-for-byte", async () => {
    await using relay = await startTestRelay();
    const path = `/v1/hooks/${MINI}/hook-1/tok-1?x=1&y=%2F`;
    const answer = await send(relay.port, path, {
      body: '{"event":1}',
      headers: { "content-type": "application/json" },
    });
    expect(answer.status).toBe(202);
    const { queued, deliveryId } = JSON.parse(answer.body) as {
      queued: boolean;
      deliveryId: string;
    };
    expect(queued).toBe(true);
    expect(deliveryId).toMatch(/^[0-9a-f-]{36}$/);

    const [held] = await pulledHooks(relay.port, SECRETS.mini);
    expect(held).toMatchObject({
      deliveryId,
      method: "POST",
      hookId: "hook-1",
      rawHookId: "hook-1",
      rawToken: "tok-1",
      query: "x=1&y=%2F",
      headers: expect.objectContaining({ "content-type": "application/json" }),
    });
    expect(Buffer.from(held!.bodyBase64, "base64").toString("utf8")).toBe('{"event":1}');
  });

  it("accepts GET, POST, PUT and PATCH, and refuses HEAD and other methods with 405", async () => {
    await using relay = await startTestRelay();
    for (const method of ["GET", "POST", "PUT", "PATCH"]) {
      const answer = await send(relay.port, `/v1/hooks/${MINI}/m/${method}`, { method });
      expect([method, answer.status]).toEqual([method, 202]);
    }
    for (const method of ["HEAD", "DELETE"]) {
      const answer = await send(relay.port, `/v1/hooks/${MINI}/m/x`, { method });
      expect([method, answer.status]).toEqual([method, 405]);
      expect(answer.headers.allow).toBe("GET, POST, PUT, PATCH");
    }
  });

  it("answers 404 for an unknown host or a malformed path, and stores nothing", async () => {
    await using relay = await startTestRelay();
    for (const path of [
      "/v1/hooks/other.snow.test/hook/tok",
      `/v1/hooks/${MINI}/hook`,
      `/v1/hooks/${MINI}//tok`,
      `/v1/hooks/${MINI}/%E0%A4%A/tok`,
    ]) {
      expect(await send(relay.port, path)).toMatchObject({ status: 404 });
    }
    expect(await pulledHooks(relay.port, SECRETS.mini)).toEqual([]);
  });

  it("caps the body at 1 MiB, by declared length and by a chunked stream", async () => {
    await using relay = await startTestRelay();
    const path = `/v1/hooks/${MINI}/size/tok`;
    const atCap = Buffer.alloc(MIB, 1);
    expect((await send(relay.port, path, { body: atCap.toString("latin1") })).status).toBe(202);
    // Declared too long: the relay answers before it reads a byte, so the sender sends none.
    const declared = await send(relay.port, path, {
      headers: { "content-length": String(MIB + 1) },
    });
    expect(declared.status).toBe(413);
    // Streamed too long: the relay closes mid-upload, so the sender may see the reset instead.
    const streamed = await relayRequest(relay.port, {
      method: "POST",
      path,
      body: Buffer.alloc(MIB + 1, 1),
      chunked: true,
    }).then(
      (answer) => answer.status,
      (error: NodeJS.ErrnoException) => error.code,
    );
    expect([413, "EPIPE", "ECONNRESET"]).toContain(streamed);
    expect(await pulledHooks(relay.port, SECRETS.mini, "?limit=20")).toHaveLength(1);
  });

  it("answers 429 past 60 webhooks a minute for one hook, and another hook keeps its budget", async () => {
    await using relay = await startTestRelay();
    for (let index = 0; index < HOOK_RATE_PER_HOOK; index++) {
      await postHook(relay.port, `/v1/hooks/${MINI}/busy/tok`, "x");
    }
    const refused = await send(relay.port, `/v1/hooks/${MINI}/busy/tok`);
    expect(refused).toMatchObject({ status: 429 });
    expect(refused.headers["retry-after"]).toBe("60");
    await postHook(relay.port, `/v1/hooks/${MINI}/calm/tok`);
  });

  it("gives one hook a single budget and cap across encodings of its id", async () => {
    await using relay = await startTestRelay();
    await postHook(relay.port, `/v1/hooks/${MINI}/a/tok`);
    await postHook(relay.port, `/v1/hooks/${MINI}/%61/tok`);
    const hooks = await pulledHooks(relay.port, SECRETS.mini);
    expect(hooks.map((hook) => [hook.hookId, hook.rawHookId])).toEqual([
      ["a", "a"],
      ["a", "%61"],
    ]);
  });

  it("drops relay, transport, proxy, cookie and trace headers, and keeps webhook signatures", async () => {
    await using relay = await startTestRelay();
    await postHook(relay.port, `/v1/hooks/${MINI}/h/tok`, "{}");
    await send(relay.port, `/v1/hooks/${MINI}/h2/tok`, {
      body: "{}",
      headers: {
        connection: "close, x-private-hop",
        "x-private-hop": "hop",
        cookie: "session=secret",
        "x-forwarded-for": "10.0.0.1",
        "cf-connecting-ip": "10.0.0.2",
        "proxy-authorization": "Basic abc",
        traceparent: "00-abc-def-01",
        b3: "abc",
        "x-t3-relay-delivery": "forged",
        "x-t3-relay-delivery-id": "forged",
        "x-hub-signature-256": "sha256=kept",
        "content-type": "application/json",
      },
    });
    const [first, second] = await pulledHooks(relay.port, SECRETS.mini);
    expect(second!.headers).toEqual({
      "x-hub-signature-256": "sha256=kept",
      "content-type": "application/json",
    });
    expect(first!.headers).not.toHaveProperty("cookie");
    expect(second!.headers).not.toHaveProperty("cookie");
    expect(second!.headers).not.toHaveProperty("x-forwarded-for");
    expect(second!.headers).not.toHaveProperty("traceparent");
    expect(second!.headers).not.toHaveProperty("x-private-hop");
    expect(second!.headers).not.toHaveProperty("x-t3-relay-delivery");
  });

  it("answers 503 inbox_full once the inbox holds the row cap, and keeps what it already holds", async () => {
    const { file, directory } = inboxFile();
    // Only Date is faked, so the relay's own clock reads the same instant as the pre-filled rows.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(FIXED_NOW);
    try {
      // Pre-fill the file the relay will open: five hosts with two hook ids each, every hook at its cap.
      const prefill = new HookInbox(file);
      const now = FIXED_NOW;
      for (let hook = 0; hook < HOOK_INBOX_MAX_ROWS / HOOK_INBOX_MAX_ROWS_PER_HOOK; hook++) {
        for (let index = 0; index < HOOK_INBOX_MAX_ROWS_PER_HOOK; index++) {
          prefill.store(
            {
              deliveryId: `prefill-${hook}-${index}`,
              hostName: hook < 2 ? MINI : `prefill${Math.floor(hook / 2)}.snow.test`,
              receivedAtMs: now,
              method: "POST",
              hookId: `prefill${hook}`,
              rawHookId: `prefill${hook}`,
              rawToken: "tok",
              query: "",
              headers: {},
              body: new Uint8Array(1),
            },
            now,
          );
        }
      }
      prefill.close();

      await using relay = await startTestRelay({}, { databaseFile: file });
      const refused = await send(relay.port, `/v1/hooks/${MINI}/late/tok`);
      expect(refused.status).toBe(503);
      expect(JSON.parse(refused.body)).toEqual({ error: "inbox_full" });
      expect(relay.log.events.find((event) => event.ev === "hook-refused")).toMatchObject({
        refusal: "inbox-rows",
      });
      expect(await pulledHooks(relay.port, SECRETS.mini, "?limit=1")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      NodeFS.rmSync(directory, { recursive: true });
    }
  });

  it("keeps the webhook body and token out of the relay log", async () => {
    await using relay = await startTestRelay();
    await postHook(relay.port, `/v1/hooks/${MINI}/logged/token-value-xyz`, "body-value-abc");
    const logged = JSON.stringify(relay.log.events);
    expect(logged).toContain("hook-held");
    expect(logged).not.toContain("body-value-abc");
    expect(logged).not.toContain("token-value-xyz");
  });
});

describe("agent webhook endpoints", () => {
  it("requires the SnowRelay secret, and each secret pulls only its own host", async () => {
    await using relay = await startTestRelay();
    await postHook(relay.port, `/v1/hooks/${MINI}/a/tok`);
    expect(
      (await relayRequest(relay.port, { method: "GET", path: "/v1/agent/hooks" })).status,
    ).toBe(401);
    expect(
      (
        await relayRequest(relay.port, {
          method: "GET",
          path: "/v1/agent/hooks",
          authorization: `Bearer ${SECRETS.mini}`,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await relayRequest(relay.port, {
          method: "POST",
          path: "/v1/agent/hooks/x/ack",
          authorization: relayAuthorization("wrong"),
        })
      ).status,
    ).toBe(401);
    expect(await pulledHooks(relay.port, SECRETS.mbp)).toEqual([]);
    expect(await pulledHooks(relay.port, SECRETS.mini)).toHaveLength(1);
  });

  it("pulls oldest first, defaults to 20 and never more, and rejects a bad limit", async () => {
    await using relay = await startTestRelay();
    const ids: Array<string> = [];
    for (let index = 0; index < 25; index++) {
      ids.push(await postHook(relay.port, `/v1/hooks/${MINI}/id${index}/tok`));
    }
    const defaulted = await pulledHooks(relay.port, SECRETS.mini);
    expect(defaulted.map((hook) => hook.deliveryId)).toEqual(ids.slice(0, 20));
    expect(
      (await pulledHooks(relay.port, SECRETS.mini, "?limit=1")).map((h) => h.deliveryId),
    ).toEqual([ids[0]]);
    for (const query of ["?limit=0", "?limit=21", "?limit=many"]) {
      expect((await pull(relay.port, SECRETS.mini, query)).status).toBe(400);
    }
  });

  it("keeps a pulled webhook until acked, and a repeated ack changes nothing", async () => {
    await using relay = await startTestRelay();
    const deliveryId = await postHook(relay.port, `/v1/hooks/${MINI}/keep/tok`);
    expect(await pulledHooks(relay.port, SECRETS.mini)).toHaveLength(1);
    expect(await pulledHooks(relay.port, SECRETS.mini)).toHaveLength(1);

    expect((await ack(relay.port, SECRETS.mini, deliveryId)).status).toBe(204);
    expect((await ack(relay.port, SECRETS.mini, deliveryId)).status).toBe(204);
    expect(await pulledHooks(relay.port, SECRETS.mini)).toEqual([]);
  });

  it("never lets one host ack or see another host's webhook", async () => {
    await using relay = await startTestRelay();
    const miniHook = await postHook(relay.port, `/v1/hooks/${MINI}/iso/tok`);
    const mbpHook = await postHook(relay.port, `/v1/hooks/${MBP}/iso/tok`);

    expect((await ack(relay.port, SECRETS.mbp, miniHook)).status).toBe(204);
    expect((await pulledHooks(relay.port, SECRETS.mini)).map((h) => h.deliveryId)).toEqual([
      miniHook,
    ]);
    expect((await pulledHooks(relay.port, SECRETS.mbp)).map((h) => h.deliveryId)).toEqual([
      mbpHook,
    ]);
  });

  it("redelivers a webhook that was pulled but not acked before the relay restarted", async () => {
    const { file, directory } = inboxFile();
    try {
      const deliveryId = await (async () => {
        await using first = await startTestRelay({}, { databaseFile: file });
        const id = await postHook(first.port, `/v1/hooks/${MINI}/crash/tok`, "survive");
        // The host pulls, then crashes before it acks.
        expect(await pulledHooks(first.port, SECRETS.mini)).toHaveLength(1);
        return id;
      })();

      await using second = await startTestRelay({}, { databaseFile: file });
      const [again] = await pulledHooks(second.port, SECRETS.mini);
      expect(again!.deliveryId).toBe(deliveryId);
      expect(Buffer.from(again!.bodyBase64, "base64").toString("utf8")).toBe("survive");

      expect((await ack(second.port, SECRETS.mini, deliveryId)).status).toBe(204);
      expect(await pulledHooks(second.port, SECRETS.mini)).toEqual([]);
    } finally {
      NodeFS.rmSync(directory, { recursive: true });
    }
  });
});

describe("hooks-pending control message", () => {
  it("tells an online host when a webhook is stored for it", async () => {
    await using relay = await startTestRelay();
    using mini = new FakeHost(TEST_IDENTITIES.mini, relay.port, SECRETS.mini);
    await mini.connect();

    const notice = NodeEvents.EventEmitter.once(mini.notices, "hooks-pending");
    await postHook(relay.port, `/v1/hooks/${MINI}/live/tok`);
    expect((await notice)[0]).toBe(1);
  });

  it("tells a host that reconnects that webhooks wait for it", async () => {
    await using relay = await startTestRelay();
    await postHook(relay.port, `/v1/hooks/${MINI}/offline/tok`);
    await postHook(relay.port, `/v1/hooks/${MINI}/offline/tok2`);

    using mini = new FakeHost(TEST_IDENTITIES.mini, relay.port, SECRETS.mini);
    const notice = NodeEvents.EventEmitter.once(mini.notices, "hooks-pending");
    await mini.connect();
    expect((await notice)[0]).toBe(2);
  });

  it("sends nothing to an offline host, and nothing to a host whose inbox is empty", async () => {
    await using relay = await startTestRelay();
    await postHook(relay.port, `/v1/hooks/${MBP}/quiet/tok`);
    using mini = new FakeHost(TEST_IDENTITIES.mini, relay.port, SECRETS.mini);
    await mini.connect();
    const sent = relay.log.events.filter((event) => event.ev === "hooks-pending");
    expect(sent).toEqual([]);
  });
});
