// oxlint-disable effecttsgo/node-builtin-import -- the inbox test writes a real SQLite file to restart from.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  HOOK_INBOX_MAX_BYTES,
  HOOK_INBOX_MAX_ROWS,
  HOOK_INBOX_MAX_ROWS_PER_HOST,
  HOOK_INBOX_MAX_ROWS_PER_HOOK,
  HOOK_INBOX_MAX_BYTES_PER_HOST,
  HOOK_INBOX_TTL_MS,
  HookInbox,
  type HeldHook,
} from "./hookInbox.ts";

const MIB = 1024 * 1024;
const T0 = 1_800_000_000_000;

let counter = 0;
const hook = (overrides: Partial<HeldHook> & Pick<HeldHook, "hostName">): HeldHook => {
  counter += 1;
  return {
    deliveryId: `delivery-${counter}`,
    receivedAtMs: T0,
    method: "POST",
    hookId: "hook",
    rawHookId: "hook",
    rawToken: "token",
    query: "",
    headers: { "content-type": "application/json" },
    body: new Uint8Array([1]),
    ...overrides,
  };
};

const openedFiles: Array<string> = [];
afterEach(() => {
  for (const file of openedFiles.splice(0))
    NodeFS.rmSync(NodePath.dirname(file), { recursive: true });
});

describe("hook inbox", () => {
  it("returns each host's held hooks oldest first, and ack removes only that host's row", () => {
    const inbox = new HookInbox(":memory:");
    const first = hook({ hostName: "mini.snow.test" });
    const other = hook({ hostName: "mbp.snow.test" });
    const second = hook({ hostName: "mini.snow.test" });
    for (const row of [first, other, second]) {
      expect(inbox.store(row, T0).stored).toBe(true);
    }

    const pending = inbox.pending("mini.snow.test", 20, T0);
    expect(pending.map((row) => row.deliveryId)).toEqual([first.deliveryId, second.deliveryId]);
    expect(inbox.pending("mbp.snow.test", 20, T0).map((row) => row.deliveryId)).toEqual([
      other.deliveryId,
    ]);

    inbox.ack("mbp.snow.test", first.deliveryId);
    expect(inbox.pendingCount("mini.snow.test", T0)).toBe(2);
    inbox.ack("mini.snow.test", first.deliveryId);
    expect(inbox.pending("mini.snow.test", 20, T0).map((row) => row.deliveryId)).toEqual([
      second.deliveryId,
    ]);
    inbox.close();
  });

  it("reads at most the limit, and keeps the rest for the next pull", () => {
    const inbox = new HookInbox(":memory:");
    const rows = [1, 2, 3].map(() => hook({ hostName: "mini.snow.test" }));
    for (const row of rows) inbox.store(row, T0);
    expect(inbox.pending("mini.snow.test", 2, T0).map((row) => row.deliveryId)).toEqual([
      rows[0]!.deliveryId,
      rows[1]!.deliveryId,
    ]);
    expect(inbox.pendingCount("mini.snow.test", T0)).toBe(3);
    inbox.close();
  });

  it("stores bytes and metadata exactly, including raw path segments", () => {
    const inbox = new HookInbox(":memory:");
    const body = new Uint8Array([0, 255, 10, 13]);
    const row = hook({
      hostName: "mini.snow.test",
      method: "PATCH",
      hookId: "a b",
      rawHookId: "a%20b",
      rawToken: "t%2Fk",
      query: "x=1&y=%2F",
      headers: { "x-hub-signature-256": "sha256=abc" },
      body,
    });
    inbox.store(row, T0);
    const [held] = inbox.pending("mini.snow.test", 1, T0);
    expect(held).toEqual({ ...row, body });
    expect(Array.from(held!.body)).toEqual([0, 255, 10, 13]);
    inbox.close();
  });

  it("caps the inbox at 1000 rows in total", () => {
    const inbox = new HookInbox(":memory:");
    // Ten hosts with 100 hooks each: no single hook key reaches its own cap.
    for (let host = 0; host < 10; host++) {
      for (let id = 0; id < HOOK_INBOX_MAX_ROWS / 10; id++) {
        expect(
          inbox.store(hook({ hostName: `h${host}.snow.test`, hookId: `id${id}` }), T0).stored,
        ).toBe(true);
      }
    }
    expect(inbox.store(hook({ hostName: "h0.snow.test", hookId: "extra" }), T0)).toEqual({
      stored: false,
      refusal: "inbox-rows",
    });
    inbox.close();
  });

  it("caps each host at 200 rows without filling the shared inbox", () => {
    const inbox = new HookInbox(":memory:");
    for (let id = 0; id < HOOK_INBOX_MAX_ROWS_PER_HOST; id++) {
      expect(inbox.store(hook({ hostName: "noisy.snow.test", hookId: `id${id}` }), T0).stored).toBe(
        true,
      );
    }
    expect(inbox.store(hook({ hostName: "noisy.snow.test", hookId: "extra" }), T0)).toEqual({
      stored: false,
      refusal: "host-rows",
    });
    expect(inbox.store(hook({ hostName: "quiet.snow.test", hookId: "first" }), T0).stored).toBe(
      true,
    );
    inbox.close();
  });

  it("caps each hook at 100 rows without letting it block another hook or host", () => {
    const inbox = new HookInbox(":memory:");
    for (let index = 0; index < HOOK_INBOX_MAX_ROWS_PER_HOOK; index++) {
      inbox.store(hook({ hostName: "mini.snow.test", hookId: "noisy" }), T0);
    }
    expect(inbox.store(hook({ hostName: "mini.snow.test", hookId: "noisy" }), T0)).toEqual({
      stored: false,
      refusal: "hook-rows",
    });
    // Same hook id on another host is a different hook key.
    expect(inbox.store(hook({ hostName: "mbp.snow.test", hookId: "noisy" }), T0).stored).toBe(true);
    expect(inbox.store(hook({ hostName: "mini.snow.test", hookId: "quiet" }), T0).stored).toBe(
      true,
    );
    inbox.close();
  });

  it("caps the bodies at 50 MiB in total", () => {
    const inbox = new HookInbox(":memory:");
    const megabyte = new Uint8Array(MIB);
    const fitsPerHost = HOOK_INBOX_MAX_BYTES_PER_HOST / MIB;
    for (let host = 0; host < HOOK_INBOX_MAX_BYTES / HOOK_INBOX_MAX_BYTES_PER_HOST; host++) {
      for (let index = 0; index < fitsPerHost; index++) {
        expect(
          inbox.store(
            hook({ hostName: `big${host}.snow.test`, hookId: `big${index}`, body: megabyte }),
            T0,
          ).stored,
        ).toBe(true);
      }
    }
    expect(
      inbox.store(hook({ hostName: "empty.snow.test", hookId: "one-more", body: megabyte }), T0),
    ).toEqual({ stored: false, refusal: "inbox-bytes" });
    inbox.close();
  });

  it("caps each host's bodies at 10 MiB without filling the shared byte budget", () => {
    const inbox = new HookInbox(":memory:");
    const megabyte = new Uint8Array(MIB);
    const fits = HOOK_INBOX_MAX_BYTES_PER_HOST / MIB;
    for (let index = 0; index < fits; index++) {
      expect(
        inbox.store(
          hook({ hostName: "noisy.snow.test", hookId: `big${index}`, body: megabyte }),
          T0,
        ).stored,
      ).toBe(true);
    }
    expect(
      inbox.store(hook({ hostName: "noisy.snow.test", hookId: "one-more", body: megabyte }), T0),
    ).toEqual({ stored: false, refusal: "host-bytes" });
    expect(
      inbox.store(hook({ hostName: "quiet.snow.test", hookId: "first", body: megabyte }), T0)
        .stored,
    ).toBe(true);
    inbox.close();
  });

  it("expires rows after 24 hours, on read and on write", () => {
    const inbox = new HookInbox(":memory:");
    inbox.store(hook({ hostName: "mini.snow.test", hookId: "old" }), T0);

    expect(inbox.pendingCount("mini.snow.test", T0 + HOOK_INBOX_TTL_MS)).toBe(1);
    expect(inbox.pendingCount("mini.snow.test", T0 + HOOK_INBOX_TTL_MS + 1)).toBe(0);

    // A write also frees the stale row before it checks the caps.
    for (let index = 0; index < HOOK_INBOX_MAX_ROWS_PER_HOOK; index++) {
      inbox.store(hook({ hostName: "mini.snow.test", hookId: "old" }), T0);
    }
    const later = T0 + HOOK_INBOX_TTL_MS + 1;
    expect(
      inbox.store(hook({ hostName: "mini.snow.test", hookId: "old", receivedAtMs: later }), later)
        .stored,
    ).toBe(true);
    expect(inbox.pendingCount("mini.snow.test", later)).toBe(1);
    inbox.close();
  });

  it("expires stale rows on demand and reports how many it removed", () => {
    const inbox = new HookInbox(":memory:");
    inbox.store(hook({ hostName: "mini.snow.test", receivedAtMs: T0 }), T0);
    inbox.store(hook({ hostName: "mini.snow.test", receivedAtMs: T0 + 1_000 }), T0 + 1_000);
    expect(inbox.expire(T0 + HOOK_INBOX_TTL_MS + 1)).toBe(1);
    inbox.close();
  });

  it("holds an unacked row across a reopen, so a crashed host gets it again", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vps-relay-hooks-"));
    const file = NodePath.join(directory, "hooks.sqlite");
    openedFiles.push(file);
    const row = hook({ hostName: "mini.snow.test", hookId: "crash" });

    const before = new HookInbox(file);
    before.store(row, T0);
    before.pending("mini.snow.test", 20, T0);
    before.close();

    const after = new HookInbox(file);
    expect(after.pending("mini.snow.test", 20, T0).map((held) => held.deliveryId)).toEqual([
      row.deliveryId,
    ]);
    after.ack("mini.snow.test", row.deliveryId);
    expect(after.pendingCount("mini.snow.test", T0)).toBe(0);
    after.close();
  });
});
