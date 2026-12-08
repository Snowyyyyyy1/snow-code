// An encrypted answer is decrypted in memory and delivered as owner-only files; the store and
// every dispatched command see only status. A tampered or replayed ciphertext never opens.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  SecretRequestError,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import { encryptSecretInput } from "@t3tools/shared/e2ee/secretInput";
import { utf8ToBytes } from "@t3tools/shared/e2ee/protocol";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretInputHandoffs from "./SecretInputHandoffs.ts";
import * as SecretRequests from "./SecretRequests.ts";

const threadId = ThreadId.make("thread-orchestrator");
const turnItemId = TurnItemId.make("turn-item:secret-input:1");
const projectId = ProjectId.make("project-1");
const environmentId = EnvironmentId.make("env-1");
const PUBLIC_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const withService = <A>(
  body: (input: {
    readonly service: SecretInputHandoffs.SecretInputHandoffs["Service"];
    readonly stored: Map<string, Uint8Array>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
    readonly directory: string;
  }) => Effect.Effect<
    A,
    SecretRequestError | PlatformError.PlatformError | void,
    FileSystem.FileSystem
  >,
  options: {
    readonly fields?: ReadonlyArray<{ readonly name: string; readonly label: string }>;
    readonly encrypted?: boolean;
    readonly runStatus?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>();
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let secretStatus = "pending";
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const layerSecretStore = Layer.succeed(
      ServerSecretStore.ServerSecretStore,
      ServerSecretStore.ServerSecretStore.of({
        directory,
        get: (name) => Effect.yieldNow.pipe(Effect.as(Option.fromNullishOr(stored.get(name)))),
        set: (name, value) => Effect.sync(() => void stored.set(name, value)),
        create: (name, value) =>
          stored.has(name)
            ? Effect.fail(
                new ServerSecretStore.SecretStorePersistError({
                  resource: name,
                  cause: new PlatformError.PlatformError(
                    new PlatformError.SystemError({
                      _tag: "AlreadyExists",
                      module: "FileSystem",
                      method: "open",
                    }),
                  ),
                } as never),
              )
            : Effect.sync(() => void stored.set(name, value)),
        getOrCreateRandom: (name, bytes) =>
          Effect.sync(() => {
            const existing = stored.get(name);
            if (existing) return existing;
            const value = new Uint8Array(bytes).fill(7);
            stored.set(name, value);
            return value;
          }),
        remove: (name) => Effect.sync(() => void stored.delete(name)),
      }),
    );
    const layerThreadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadRecords: () =>
        Effect.yieldNow.pipe(
          Effect.as({
            thread: { projectId },
            runs: [{ id: "run-1", status: options.runStatus ?? "running" }],
            turnItems: [
              {
                id: turnItemId,
                threadId,
                runId: "run-1",
                nodeId: "node-root",
                type: "secret_request",
                label: "sudo password",
                reason: "Needed for sudo.",
                delivery: "file",
                ...(options.fields === undefined ? {} : { fields: options.fields }),
                ...(options.encrypted === false
                  ? {}
                  : {
                      encryption: {
                        scheme: "x25519-aesgcm",
                        publicKey: PUBLIC_KEY,
                        environmentId,
                        expiresAt: Number.MAX_SAFE_INTEGER,
                      },
                    }),
                secretStatus,
              },
            ],
          } as never),
        ),
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command);
          if (command.type === "secret_request.record" && secretStatus === "pending") {
            secretStatus = command.secretStatus;
          }
          return {} as never;
        }),
    });
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      NodeServices.layer,
      SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }).pipe(
        Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      ),
      layerSecretStore,
      layerThreadManagement,
    );
    const layerHandoffs = SecretInputHandoffs.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerThreadManagement,
          SecretRequests.layer.pipe(Layer.provide(layerDependencies)),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const service = yield* SecretInputHandoffs.SecretInputHandoffs;
      return yield* body({ service, stored, dispatched, directory });
    }).pipe(Effect.provide(layerHandoffs));
  }).pipe(Effect.provide(NodeServices.layer));

const sealAnswer = (publicKey: string, values: Record<string, string>, item = turnItemId) =>
  Effect.promise(() =>
    encryptSecretInput(publicKey, item, utf8ToBytes(JSON.stringify({ values }))),
  );

it.effect("an encrypted answer is delivered as an owner-only file, never as plaintext", () =>
  withService(({ service, stored, dispatched }) =>
    Effect.gen(function* () {
      const encryption = yield* service.create({
        threadId,
        turnItemId,
        environmentId,
        ttlMs: 60_000,
      });
      const sealed = yield* sealAnswer(encryption.publicKey, { "": "hunter2" });
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "encrypted", ...sealed },
      });
      assert.equal(dispatched.length, 1);
      assert.include(dispatched[0] as object, {
        type: "secret_request.record",
        secretStatus: "saved",
      });
      // Nothing the orchestration recorded or the store kept holds the value.
      assert.notInclude(JSON.stringify(dispatched), "hunter2");
      assert.isFalse(
        Array.from(stored.values()).some((bytes) =>
          new TextDecoder().decode(bytes).includes("hunter2"),
        ),
      );
      const delivered = yield* service.delivered({ turnItemId });
      assert.isTrue(Option.isSome(delivered));
      const file =
        Option.isSome(delivered) && "file" in delivered.value
          ? delivered.value.file
          : assert.fail("expected a single file");
      const fs = yield* FileSystem.FileSystem;
      assert.equal(yield* fs.readFileString(file), "hunter2");
      // One use: the delivered paths are gone once read.
      assert.isTrue(Option.isNone(yield* service.delivered({ turnItemId })));
    }),
  ),
);

it.effect("a declined answer records declined and drops the key", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      yield* service.create({ threadId, turnItemId, environmentId, ttlMs: 60_000 });
      yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
      assert.include(dispatched[0] as object, { secretStatus: "declined" });
      assert.isTrue(Option.isNone(yield* service.delivered({ turnItemId })));
      // A later answer finds neither card nor key.
      const again = yield* service
        .answer({ threadId, turnItemId, answer: { type: "decline" } })
        .pipe(Effect.flip);
      assert.equal(again.reason, "already_answered");
    }),
  ),
);

it.effect("a ciphertext that fails authentication is rejected and the card stays pending", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      const encryption = yield* service.create({
        threadId,
        turnItemId,
        environmentId,
        ttlMs: 60_000,
      });
      // Sealed against another card's id: the AAD binds ciphertext to this request.
      const sealed = yield* sealAnswer(
        encryption.publicKey,
        { "": "hunter2" },
        TurnItemId.make("turn-item:secret-input:other"),
      );
      const failed = yield* service
        .answer({ threadId, turnItemId, answer: { type: "encrypted", ...sealed } })
        .pipe(Effect.flip);
      assert.equal(failed.reason, "decrypt_failed");
      assert.deepEqual(dispatched, []);
      const retry = yield* sealAnswer(encryption.publicKey, { "": "hunter2" });
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "encrypted", ...retry },
      });
      assert.include(dispatched[0] as object, { secretStatus: "saved" });
    }),
  ),
);

it.effect("an answer after the key is dropped or missing fails as expired", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const encryption = yield* service.create({
        threadId,
        turnItemId,
        environmentId,
        ttlMs: 60_000,
      });
      yield* service.discard({ turnItemId });
      const sealed = yield* sealAnswer(encryption.publicKey, { "": "hunter2" });
      const failed = yield* service
        .answer({ threadId, turnItemId, answer: { type: "encrypted", ...sealed } })
        .pipe(Effect.flip);
      assert.equal(failed.reason, "handoff_expired");
    }),
  ),
);

it.effect("a card without encryption cannot take a handoff answer", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        const failed = yield* service
          .answer({ threadId, turnItemId, answer: { type: "decline" } })
          .pipe(Effect.flip);
        assert.equal(failed.reason, "not_a_handoff");
      }),
    { encrypted: false },
  ),
);

it.effect("field values land in one file per field name", () =>
  withService(
    ({ service, dispatched }) =>
      Effect.gen(function* () {
        const encryption = yield* service.create({
          threadId,
          turnItemId,
          environmentId,
          ttlMs: 60_000,
        });
        const sealed = yield* sealAnswer(encryption.publicKey, {
          EMAIL: "a@b.dev",
          PASSWORD: "p4ss",
        });
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "encrypted", ...sealed },
        });
        assert.include(dispatched[0] as object, { secretStatus: "saved" });
        assert.notInclude(JSON.stringify(dispatched), "p4ss");
        const delivered = Option.getOrThrow(yield* service.delivered({ turnItemId }));
        const files = "files" in delivered ? delivered.files : assert.fail("expected files");
        const fs = yield* FileSystem.FileSystem;
        assert.equal(yield* fs.readFileString(files.EMAIL ?? ""), "a@b.dev");
        assert.equal(yield* fs.readFileString(files.PASSWORD ?? ""), "p4ss");
      }),
    {
      fields: [
        { name: "EMAIL", label: "Email" },
        { name: "PASSWORD", label: "Password" },
      ],
    },
  ),
);

it.effect("missing field values in the payload fail as fields_mismatch", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        const encryption = yield* service.create({
          threadId,
          turnItemId,
          environmentId,
          ttlMs: 60_000,
        });
        const sealed = yield* sealAnswer(encryption.publicKey, { EMAIL: "a@b.dev" });
        const failed = yield* service
          .answer({ threadId, turnItemId, answer: { type: "encrypted", ...sealed } })
          .pipe(Effect.flip);
        assert.equal(failed.reason, "fields_mismatch");
      }),
    {
      fields: [
        { name: "EMAIL", label: "Email" },
        { name: "PASSWORD", label: "Password" },
      ],
    },
  ),
);
