import { sha256 } from "@t3tools/shared/e2ee/crypto";
import {
  E2EE_DEVICE_KEY_ID_BYTES,
  E2EE_PAIRING_SECRET_BYTES,
  type E2eeHandshakeSuite,
  ReplayWindow,
  fromBase64Url,
  toBase64Url,
  utf8ToBytes,
} from "@t3tools/shared/e2ee/protocol";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

export interface E2eeKeyStoreShape {
  readonly storePairingSecret: (input: {
    readonly pairingToken: string;
    readonly pairingSecret: Uint8Array;
    readonly expiresAt: string;
  }) => Effect.Effect<void>;
  readonly consumePairingSecret: (pairingToken: string) => Effect.Effect<Option.Option<Uint8Array>>;
  readonly saveDeviceKey: (input: {
    readonly deviceKeyId: string;
    readonly deviceKey: Uint8Array;
    readonly suite?: E2eeHandshakeSuite;
    readonly sessionId?: string | null;
  }) => Effect.Effect<void>;
  readonly getDeviceKey: (deviceKeyId: string) => Effect.Effect<Option.Option<Uint8Array>>;
  readonly getDeviceKeySuite: (
    deviceKeyId: string,
  ) => Effect.Effect<Option.Option<E2eeHandshakeSuite>>;
  readonly bindSession: (deviceKeyId: string, sessionId: string) => Effect.Effect<void>;
  readonly revokeDeviceKey: (deviceKeyId: string) => Effect.Effect<void>;
  readonly revokeBySessionId: (sessionId: string) => Effect.Effect<void>;
  readonly replayWindow: ReplayWindow;
}

export class E2eeKeyStore extends Context.Service<E2eeKeyStore, E2eeKeyStoreShape>()(
  "t3/e2ee/E2eeKeyStore",
) {}

export interface E2eeInterceptorRuntime {
  readonly environmentId: string;
  readonly consumePairingSecret: (pairingToken: string) => Promise<Uint8Array | null>;
  readonly saveDeviceKey: (input: {
    readonly deviceKeyId: string;
    readonly deviceKey: Uint8Array;
    readonly suite?: E2eeHandshakeSuite;
    readonly sessionId?: string | null;
  }) => Promise<void>;
  readonly getDeviceKey: (deviceKeyId: string) => Promise<Uint8Array | null>;
  readonly replayWindow: ReplayWindow;
}

export interface E2eeHttpBridgeShape {
  readonly getRuntime: () => E2eeInterceptorRuntime | undefined;
  readonly setRuntime: (runtime: E2eeInterceptorRuntime) => void;
}

export class E2eeHttpBridge extends Context.Service<E2eeHttpBridge, E2eeHttpBridgeShape>()(
  "t3/e2ee/E2eeKeyStore/E2eeHttpBridge",
) {}

export const createE2eeHttpBridge = (): E2eeHttpBridgeShape => {
  let current: E2eeInterceptorRuntime | undefined;
  return {
    getRuntime: () => current,
    setRuntime: (runtime) => {
      current = runtime;
    },
  };
};

export const bindHttpBridge = Effect.fn("E2eeKeyStore.bindHttpBridge")(function* (
  bridge: E2eeHttpBridgeShape,
  environmentId: string,
) {
  const keyStore = yield* E2eeKeyStore;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  bridge.setRuntime({
    environmentId,
    consumePairingSecret: (pairingToken) =>
      runPromise(keyStore.consumePairingSecret(pairingToken)).then(Option.getOrNull),
    saveDeviceKey: (input) => runPromise(keyStore.saveDeviceKey(input)),
    getDeviceKey: (deviceKeyId) =>
      runPromise(keyStore.getDeviceKey(deviceKeyId)).then(Option.getOrNull),
    replayWindow: keyStore.replayWindow,
  });
});

const hashPairingToken = (pairingToken: string): string =>
  toBase64Url(sha256(utf8ToBytes(pairingToken)));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const replayWindow = new ReplayWindow();

  // Snow fork tables avoid numbered migrations so upstream migration IDs never collide.
  yield* sql`
    CREATE TABLE IF NOT EXISTS snow_e2ee_device_keys (
      device_key_id TEXT PRIMARY KEY NOT NULL,
      device_key_b64u TEXT NOT NULL,
      suite TEXT NOT NULL DEFAULT 'v1',
      session_id TEXT,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`
    ALTER TABLE snow_e2ee_device_keys ADD COLUMN suite TEXT NOT NULL DEFAULT 'v1'
  `.pipe(Effect.ignore);
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_snow_e2ee_device_keys_session_id
    ON snow_e2ee_device_keys (session_id)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS snow_e2ee_pairing_secrets (
      pairing_token_hash TEXT PRIMARY KEY NOT NULL,
      pairing_secret_b64u TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT
    ) WITHOUT ROWID
  `;

  const storePairingSecret = Effect.fn("E2eeKeyStore.storePairingSecret")(function* (input: {
    readonly pairingToken: string;
    readonly pairingSecret: Uint8Array;
    readonly expiresAt: string;
  }) {
    if (input.pairingSecret.byteLength !== E2EE_PAIRING_SECRET_BYTES) {
      return yield* Effect.die(new Error("E2EE pairing secret must be 32 bytes."));
    }
    const tokenHash = hashPairingToken(input.pairingToken);
    const secretB64u = toBase64Url(input.pairingSecret);
    yield* sql`
      INSERT OR REPLACE INTO snow_e2ee_pairing_secrets (
        pairing_token_hash,
        pairing_secret_b64u,
        expires_at,
        consumed_at
      ) VALUES (
        ${tokenHash},
        ${secretB64u},
        ${input.expiresAt},
        NULL
      )
    `.pipe(Effect.orDie);
  });

  const consumePairingSecret = Effect.fn("E2eeKeyStore.consumePairingSecret")(function* (
    pairingToken: string,
  ) {
    const tokenHash = hashPairingToken(pairingToken);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* sql<{ readonly pairing_secret_b64u: string }>`
      UPDATE snow_e2ee_pairing_secrets
      SET consumed_at = ${nowIso}
      WHERE pairing_token_hash = ${tokenHash}
        AND consumed_at IS NULL
        AND expires_at > ${nowIso}
      RETURNING pairing_secret_b64u
    `.pipe(Effect.orDie);
    const row = rows[0];
    if (!row) return Option.none<Uint8Array>();
    return Option.some(fromBase64Url(row.pairing_secret_b64u));
  });

  const saveDeviceKey = Effect.fn("E2eeKeyStore.saveDeviceKey")(function* (input: {
    readonly deviceKeyId: string;
    readonly deviceKey: Uint8Array;
    readonly suite?: E2eeHandshakeSuite;
    readonly sessionId?: string | null;
  }) {
    if (fromBase64Url(input.deviceKeyId).byteLength !== E2EE_DEVICE_KEY_ID_BYTES) {
      return yield* Effect.die(new Error("E2EE device key ID must be 16 bytes."));
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const keyB64u = toBase64Url(input.deviceKey);
    const suite: E2eeHandshakeSuite = input.suite ?? "v1";
    const sessionId = input.sessionId ?? null;
    yield* sql`
      INSERT OR REPLACE INTO snow_e2ee_device_keys (
        device_key_id,
        device_key_b64u,
        suite,
        session_id,
        created_at,
        last_used_at
      ) VALUES (
        ${input.deviceKeyId},
        ${keyB64u},
        ${suite},
        ${sessionId},
        ${nowIso},
        ${nowIso}
      )
    `.pipe(Effect.orDie);
  });

  const getDeviceKey = Effect.fn("E2eeKeyStore.getDeviceKey")(function* (deviceKeyId: string) {
    const rows = yield* sql<{ readonly device_key_b64u: string }>`
      SELECT device_key_b64u
      FROM snow_e2ee_device_keys
      WHERE device_key_id = ${deviceKeyId}
    `.pipe(Effect.orDie);
    const row = rows[0];
    if (!row) return Option.none<Uint8Array>();
    return Option.some(fromBase64Url(row.device_key_b64u));
  });

  const getDeviceKeySuite = Effect.fn("E2eeKeyStore.getDeviceKeySuite")(function* (
    deviceKeyId: string,
  ) {
    const rows = yield* sql<{ readonly suite: string | null }>`
      SELECT suite
      FROM snow_e2ee_device_keys
      WHERE device_key_id = ${deviceKeyId}
    `.pipe(Effect.orDie);
    const row = rows[0];
    if (!row) return Option.none<E2eeHandshakeSuite>();
    return Option.some<E2eeHandshakeSuite>(row.suite === "v2-pq" ? "v2-pq" : "v1");
  });

  const bindSession = Effect.fn("E2eeKeyStore.bindSession")(function* (
    deviceKeyId: string,
    sessionId: string,
  ) {
    yield* sql`
      UPDATE snow_e2ee_device_keys
      SET session_id = ${sessionId}
      WHERE device_key_id = ${deviceKeyId}
    `.pipe(Effect.orDie);
  });

  const revokeDeviceKey = Effect.fn("E2eeKeyStore.revokeDeviceKey")(function* (
    deviceKeyId: string,
  ) {
    yield* sql`
      DELETE FROM snow_e2ee_device_keys
      WHERE device_key_id = ${deviceKeyId}
    `.pipe(Effect.orDie);
  });

  const revokeBySessionId = Effect.fn("E2eeKeyStore.revokeBySessionId")(function* (
    sessionId: string,
  ) {
    yield* sql`
      DELETE FROM snow_e2ee_device_keys
      WHERE session_id = ${sessionId}
    `.pipe(Effect.orDie);
  });

  return E2eeKeyStore.of({
    storePairingSecret,
    consumePairingSecret,
    saveDeviceKey,
    getDeviceKey,
    getDeviceKeySuite,
    bindSession,
    revokeDeviceKey,
    revokeBySessionId,
    replayWindow,
  });
});

export const layer = Layer.effect(E2eeKeyStore, make);
