// A secret-input handoff is a `secret_request` card carrying an ephemeral X25519 public key.
// The client seals its values to that key, so the wire sees only ciphertext; the private key
// lives in this in-memory map until the card ends, and the value lands in an owner-only file.
import {
  CommandId,
  SecretRequestError,
  type SecretInputHandoffAnswerInput,
  type SecretInputHandoffEncryption,
  type EnvironmentId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import {
  decryptSecretInput,
  generateSecretInputKeyPair,
  SECRET_INPUT_HANDOFF_SCHEME,
} from "@t3tools/shared/e2ee/secretInput";
import { toBase64Url } from "@t3tools/shared/e2ee/protocol";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "./SecretRequests.ts";

/** What the waiting tool call reads once the card records `saved`. */
export type SecretInputHandoffFiles =
  | { readonly file: string }
  | { readonly files: { readonly [name: string]: string } };

interface HandoffEntry {
  privateKey: Uint8Array;
  readonly expiresAt: number;
  delivered?: SecretInputHandoffFiles;
}

const AnswerPayload = Schema.fromJsonString(
  Schema.Struct({ values: Schema.Record(Schema.String, Schema.String) }),
);
const decodeAnswerPayload = Schema.decodeUnknownEffect(AnswerPayload);

export class SecretInputHandoffs extends Context.Service<
  SecretInputHandoffs,
  {
    /** Makes the card's encryption block; the private key stays in memory until it ends. */
    readonly create: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: TurnItemId;
      readonly environmentId: EnvironmentId;
      readonly ttlMs: number;
    }) => Effect.Effect<SecretInputHandoffEncryption>;
    readonly answer: (
      input: SecretInputHandoffAnswerInput,
    ) => Effect.Effect<void, SecretRequestError>;
    /** The files a saved handoff delivered, once; deletes the entry. */
    readonly delivered: (input: {
      readonly turnItemId: TurnItemId;
    }) => Effect.Effect<Option.Option<SecretInputHandoffFiles>>;
    /** Drops the key when the card ends without a saved answer. */
    readonly discard: (input: { readonly turnItemId: TurnItemId }) => Effect.Effect<void>;
  }
>()("t3/secrets/SecretInputHandoffs") {}

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const secretRequests = yield* SecretRequests.SecretRequests;
  const entries = new Map<string, HandoffEntry>();

  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [turnItemId, entry] of entries) {
      if (entry.expiresAt <= now) {
        entry.privateKey.fill(0);
        entries.delete(turnItemId);
      }
    }
  });
  yield* sweep.pipe(
    Effect.delay("1 hour"),
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.forkScoped,
  );

  const create: SecretInputHandoffs["Service"]["create"] = Effect.fn("SecretInputHandoffs.create")(
    function* (input) {
      yield* sweep;
      const now = yield* Clock.currentTimeMillis;
      const keyPair = generateSecretInputKeyPair();
      // An unanswered card that asked again with the same clientRequestId reuses the turn item;
      // replace its key so an old ciphertext can never be replayed into the new request.
      entries.get(input.turnItemId)?.privateKey.fill(0);
      entries.set(input.turnItemId, {
        privateKey: keyPair.privateKey,
        expiresAt: now + input.ttlMs,
      });
      return {
        scheme: SECRET_INPUT_HANDOFF_SCHEME,
        publicKey: toBase64Url(keyPair.publicKey),
        environmentId: input.environmentId,
        expiresAt: now + input.ttlMs,
      };
    },
  );

  const discard: SecretInputHandoffs["Service"]["discard"] = (input) =>
    Effect.sync(() => {
      entries.get(input.turnItemId)?.privateKey.fill(0);
      entries.delete(input.turnItemId);
    });

  const delivered: SecretInputHandoffs["Service"]["delivered"] = Effect.fn(
    "SecretInputHandoffs.delivered",
  )(function* (input) {
    const entry = entries.get(input.turnItemId);
    if (entry?.delivered === undefined) return Option.none<SecretInputHandoffFiles>();
    const files = entry.delivered;
    yield* discard(input);
    return Option.some(files);
  });

  const answerLock = yield* Semaphore.make(1);
  const answer: SecretInputHandoffs["Service"]["answer"] = Effect.fn("SecretInputHandoffs.answer")(
    function* (input) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.thread_id": input.threadId,
        "secret_input_handoff.answer": input.answer.type,
      });
      const records = yield* threadManagement
        .getThreadRecords(input.threadId, ["runs", "turnItems"], {
          turnItemTypes: ["secret_request"],
          messageRoles: [],
        })
        .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
      const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
      if (
        item?.type !== "secret_request" ||
        item.runId === null ||
        item.nodeId === null ||
        item.encryption === undefined
      ) {
        return yield* new SecretRequestError({ reason: "not_a_handoff" });
      }
      if (item.secretStatus !== "pending") {
        return yield* new SecretRequestError({ reason: "already_answered" });
      }
      const run = records.runs.find((candidate) => candidate.id === item.runId);
      if (run === undefined || ThreadManagementService.isTerminalRunStatus(run.status)) {
        return yield* new SecretRequestError({ reason: "agent_stopped" });
      }
      const entry = entries.get(input.turnItemId);
      if (entry === undefined || (yield* Clock.currentTimeMillis) > entry.expiresAt) {
        return yield* new SecretRequestError({ reason: "handoff_expired" });
      }
      const secretStatus = input.answer.type === "decline" ? "declined" : "saved";
      const encrypted = input.answer;

      if (encrypted.type === "encrypted") {
        const plaintext = yield* Effect.tryPromise({
          try: () => decryptSecretInput(entry.privateKey, input.turnItemId, encrypted),
          catch: (cause) => new SecretRequestError({ reason: "decrypt_failed", cause }),
        });
        const payload = yield* decodeAnswerPayload(new TextDecoder().decode(plaintext)).pipe(
          Effect.mapError((cause) => new SecretRequestError({ reason: "decrypt_failed", cause })),
        );
        plaintext.fill(0);
        const keys = item.fields === undefined ? [""] : item.fields.map((field) => field.name);
        if (keys.some((key) => payload.values[key] === undefined)) {
          return yield* new SecretRequestError({ reason: "fields_mismatch" });
        }
        // Deliver the way `request_secret` `delivery: "file"` does: owner-only files the agent's
        // commands read, never the transcript. Each value is moved, not copied, into its file.
        const files: Record<string, string> = {};
        for (const key of keys) {
          files[key] = yield* secretRequests.savePasted({
            threadId: input.threadId,
            requestNamespace: "secret-input-handoff",
            requestKey: `${input.turnItemId}:${key}`,
            value: payload.values[key] ?? "",
          });
        }
        entry.delivered = item.fields === undefined ? { file: files[""] ?? "" } : { files };
      }

      yield* threadManagement
        .dispatch({
          type: "secret_request.record",
          commandId: CommandId.make(`secret-input-handoff:${item.id}:${secretStatus}`),
          threadId: input.threadId,
          runId: item.runId,
          nodeId: item.nodeId,
          turnItemId: item.id,
          label: item.label,
          reason: item.reason,
          ...(item.url === undefined ? {} : { url: item.url }),
          ...(item.placeholder === undefined ? {} : { placeholder: item.placeholder }),
          ...(item.delivery === undefined ? {} : { delivery: item.delivery }),
          ...(item.fields === undefined ? {} : { fields: item.fields }),
          ...(item.encryption === undefined ? {} : { encryption: item.encryption }),
          secretStatus,
        })
        .pipe(
          Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })),
        );
      if (secretStatus !== "saved") yield* discard({ turnItemId: input.turnItemId });
    },
    answerLock.withPermits(1),
  );

  return SecretInputHandoffs.of({ create, answer, delivered, discard });
});

export const layer = Layer.effect(SecretInputHandoffs, make);
