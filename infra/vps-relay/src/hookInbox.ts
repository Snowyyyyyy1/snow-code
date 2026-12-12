// oxlint-disable effecttsgo/node-builtin-import -- the relay is a plain Node program; node:sqlite holds the held webhooks.
import * as NodeSqlite from "node:sqlite";

/**
 * A webhook the relay accepted and that no host has acked. Everything is kept byte-for-byte; the
 * relay never reads the body. `hookId` is decoded, `rawHookId` and `rawToken` are not.
 */
export interface HeldHook {
  readonly deliveryId: string;
  readonly hostName: string;
  readonly receivedAtMs: number;
  readonly method: string;
  readonly hookId: string;
  readonly rawHookId: string;
  readonly rawToken: string;
  readonly query: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export type HookRefusal = "inbox-rows" | "host-rows" | "hook-rows" | "inbox-bytes" | "host-bytes";

export type StoreResult =
  | { readonly stored: true; readonly pending: number }
  | { readonly stored: false; readonly refusal: HookRefusal };

export const HOOK_INBOX_TTL_MS = 24 * 60 * 60 * 1000;
/** The relay cannot verify tokens, so one noisy hook must not fill the inbox for the others. */
export const HOOK_INBOX_MAX_ROWS = 1_000;
export const HOOK_INBOX_MAX_ROWS_PER_HOST = 200;
export const HOOK_INBOX_MAX_ROWS_PER_HOOK = 100;
export const HOOK_INBOX_MAX_BYTES = 50 * 1024 * 1024;
export const HOOK_INBOX_MAX_BYTES_PER_HOST = 10 * 1024 * 1024;

/** The host name and the decoded hook id. JSON keeps the pair unambiguous for any id bytes. */
const hookKeyOf = (hostName: string, hookId: string) => JSON.stringify([hostName, hookId]);

interface HeldHookRow {
  readonly delivery_id: string;
  readonly host: string;
  readonly received_at_ms: number;
  readonly method: string;
  readonly hook_id: string;
  readonly raw_hook_id: string;
  readonly raw_token: string;
  readonly query: string;
  readonly headers: string;
  readonly body: Uint8Array;
}

/**
 * Durable inbox of held webhooks. Each call runs to completion on the event loop, so the caps hold
 * across concurrent requests without a lock. Rows leave only by TTL or ack; a read never deletes.
 */
export class HookInbox {
  readonly #db: NodeSqlite.DatabaseSync;
  readonly #expireStatement: NodeSqlite.StatementSync;
  readonly #totalsStatement: NodeSqlite.StatementSync;
  readonly #perHostStatement: NodeSqlite.StatementSync;
  readonly #perHookStatement: NodeSqlite.StatementSync;
  readonly #insertStatement: NodeSqlite.StatementSync;
  readonly #pendingStatement: NodeSqlite.StatementSync;
  readonly #countStatement: NodeSqlite.StatementSync;
  readonly #ackStatement: NodeSqlite.StatementSync;

  constructor(databaseFile: string) {
    this.#db = new NodeSqlite.DatabaseSync(databaseFile);
    // seq grows monotonically and is never reused, so ORDER BY seq is arrival order.
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS held_hooks (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        delivery_id TEXT NOT NULL UNIQUE,
        host TEXT NOT NULL,
        hook_key TEXT NOT NULL,
        received_at_ms INTEGER NOT NULL,
        method TEXT NOT NULL,
        hook_id TEXT NOT NULL,
        raw_hook_id TEXT NOT NULL,
        raw_token TEXT NOT NULL,
        query TEXT NOT NULL,
        headers TEXT NOT NULL,
        body BLOB NOT NULL
      )
    `);
    this.#expireStatement = this.#db.prepare("DELETE FROM held_hooks WHERE received_at_ms < ?");
    this.#totalsStatement = this.#db.prepare(
      "SELECT count(*) AS rows, coalesce(sum(length(body)), 0) AS bytes FROM held_hooks",
    );
    this.#perHostStatement = this.#db.prepare(
      "SELECT count(*) AS rows, coalesce(sum(length(body)), 0) AS bytes FROM held_hooks WHERE host = ?",
    );
    this.#perHookStatement = this.#db.prepare(
      "SELECT count(*) AS rows FROM held_hooks WHERE hook_key = ?",
    );
    this.#insertStatement = this.#db.prepare(`
      INSERT INTO held_hooks
        (delivery_id, host, hook_key, received_at_ms, method, hook_id, raw_hook_id, raw_token, query, headers, body)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.#pendingStatement = this.#db.prepare(`
      SELECT delivery_id, host, received_at_ms, method, hook_id, raw_hook_id, raw_token, query, headers, body
      FROM held_hooks WHERE host = ? ORDER BY seq LIMIT ?
    `);
    this.#countStatement = this.#db.prepare(
      "SELECT count(*) AS rows FROM held_hooks WHERE host = ?",
    );
    this.#ackStatement = this.#db.prepare(
      "DELETE FROM held_hooks WHERE host = ? AND delivery_id = ?",
    );
  }

  /** Stores the hook only when every cap still holds after expiring stale rows. */
  store(hook: HeldHook, nowMs: number): StoreResult {
    this.expire(nowMs);
    const totals = this.#totalsStatement.get() as { rows: number; bytes: number };
    if (totals.rows >= HOOK_INBOX_MAX_ROWS) return { stored: false, refusal: "inbox-rows" };
    const perHost = this.#perHostStatement.get(hook.hostName) as { rows: number; bytes: number };
    const perHook = this.#perHookStatement.get(hookKeyOf(hook.hostName, hook.hookId)) as {
      rows: number;
    };
    if (perHook.rows >= HOOK_INBOX_MAX_ROWS_PER_HOOK) {
      return { stored: false, refusal: "hook-rows" };
    }
    if (perHost.rows >= HOOK_INBOX_MAX_ROWS_PER_HOST) {
      return { stored: false, refusal: "host-rows" };
    }
    if (totals.bytes + hook.body.byteLength > HOOK_INBOX_MAX_BYTES) {
      return { stored: false, refusal: "inbox-bytes" };
    }
    if (perHost.bytes + hook.body.byteLength > HOOK_INBOX_MAX_BYTES_PER_HOST) {
      return { stored: false, refusal: "host-bytes" };
    }
    this.#insertStatement.run(
      hook.deliveryId,
      hook.hostName,
      hookKeyOf(hook.hostName, hook.hookId),
      hook.receivedAtMs,
      hook.method,
      hook.hookId,
      hook.rawHookId,
      hook.rawToken,
      hook.query,
      JSON.stringify(hook.headers),
      hook.body,
    );
    return { stored: true, pending: this.pendingCount(hook.hostName, nowMs) };
  }

  /** Oldest first, up to `limit`. Reading does not remove anything; only ack does. */
  pending(hostName: string, limit: number, nowMs: number): ReadonlyArray<HeldHook> {
    this.expire(nowMs);
    const rows = this.#pendingStatement.all(
      hostName,
      limit,
    ) as unknown as ReadonlyArray<HeldHookRow>;
    return rows.map((row) => ({
      deliveryId: row.delivery_id,
      hostName: row.host,
      receivedAtMs: row.received_at_ms,
      method: row.method,
      hookId: row.hook_id,
      rawHookId: row.raw_hook_id,
      rawToken: row.raw_token,
      query: row.query,
      headers: JSON.parse(row.headers) as Record<string, string>,
      body: row.body,
    }));
  }

  pendingCount(hostName: string, nowMs: number): number {
    this.expire(nowMs);
    return (this.#countStatement.get(hostName) as { rows: number }).rows;
  }

  /** Removes one delivery of one host. Acking an unknown or foreign id changes nothing. */
  ack(hostName: string, deliveryId: string): void {
    this.#ackStatement.run(hostName, deliveryId);
  }

  /** Removes rows older than the TTL and returns how many it removed. */
  expire(nowMs: number): number {
    return Number(this.#expireStatement.run(nowMs - HOOK_INBOX_TTL_MS).changes);
  }

  close(): void {
    this.#db.close();
  }
}
