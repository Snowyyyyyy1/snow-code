// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- node:https runs the pull and ack requests; their timers live in Node callbacks inside one Effect.callback each.
import * as NodeHttps from "node:https";

import {
  VPS_RELAY_AGENT_HOOKS_PATH,
  VPS_RELAY_AUTH_SCHEME,
  VpsRelayHeldHooksPage,
  VpsRelayProblem,
  type VpsRelayHeldHook,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type {
  WebhookDeliveryRequest,
  WebhookDeliveryResult,
} from "../scheduledTasks/webhookDelivery.ts";
import { isDefinitiveWebhookDelivery } from "../scheduledTasks/webhookDelivery.ts";

/** The relay serves at most this many hooks per pull. */
const HELD_HOOKS_PAGE_LIMIT = 20;
/** Twenty one-megabyte bodies base64-encoded plus headers, with room to spare. */
const HELD_HOOKS_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const HELD_HOOKS_REQUEST_TIMEOUT_MS = 15_000;

export class VpsRelayHookRequestError extends Schema.TaggedError<VpsRelayHookRequestError>()(
  "VpsRelayHookRequestError",
  {
    operation: Schema.Literals(["pull", "ack"]),
    problem: VpsRelayProblem,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not ${this.operation} held webhooks from the VPS relay (${this.problem}).`;
  }
}

const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
]);

const problemOf = (error: unknown): VpsRelayProblem => {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (typeof code !== "string") return "unreachable";
  if (UNREACHABLE_CODES.has(code)) return "unreachable";
  return /CERT|SELF_SIGNED|UNABLE_TO|ALTNAME|SIGNATURE/.test(code) ? "certificate" : "protocol";
};

const problemOfStatus = (statusCode: number | undefined): VpsRelayProblem => {
  if (statusCode === 401 || statusCode === 403) return "unauthorized";
  if (statusCode !== undefined && statusCode >= 500) return "unreachable";
  return "protocol";
};

const decodePage = Schema.decodeUnknownOption(VpsRelayHeldHooksPage);

/** One HTTPS request to the relay's agent endpoints, answered as text within the size cap. */
const requestText = (input: {
  readonly method: "GET" | "POST";
  readonly url: URL;
  readonly secret: string;
  readonly ca?: string;
  readonly operation: "pull" | "ack";
  readonly expectedStatus: number;
}) =>
  Effect.callback<string, VpsRelayHookRequestError>((resume) => {
    let settled = false;
    const fail = (problem: VpsRelayProblem) => {
      if (settled) return;
      settled = true;
      resume(Effect.fail(new VpsRelayHookRequestError({ operation: input.operation, problem })));
    };
    const succeed = (text: string) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(text));
    };
    const request = NodeHttps.request(
      input.url,
      {
        method: input.method,
        agent: false,
        rejectUnauthorized: true,
        ca: input.ca,
        headers: { authorization: `${VPS_RELAY_AUTH_SCHEME} ${input.secret}` },
      },
      (response) => {
        if (response.statusCode !== input.expectedStatus) {
          const problem = problemOfStatus(response.statusCode);
          response.destroy();
          fail(problem);
          return;
        }
        const chunks: Array<Buffer> = [];
        let total = 0;
        response.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > HELD_HOOKS_MAX_RESPONSE_BYTES) {
            response.destroy();
            fail("protocol");
            return;
          }
          chunks.push(chunk);
        });
        response.once("end", () => succeed(Buffer.concat(chunks).toString("utf8")));
        response.once("error", (error) => fail(problemOf(error)));
      },
    );
    request.setTimeout(HELD_HOOKS_REQUEST_TIMEOUT_MS, () => {
      request.destroy(
        Object.assign(new Error("Held hooks request timed out"), { code: "ETIMEDOUT" }),
      );
    });
    request.once("error", (error) => fail(problemOf(error)));
    request.end();
    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        request.destroy();
      }
    });
  });

export interface HeldHooksClient {
  readonly pull: (limit: number) => Effect.Effect<VpsRelayHeldHooksPage, VpsRelayHookRequestError>;
  readonly ack: (deliveryId: string) => Effect.Effect<void, VpsRelayHookRequestError>;
}

/** A client for the relay's held-hooks endpoints, verifying the relay certificate as any HTTPS client does. */
export const makeHeldHooksClient = (input: {
  readonly endpoint: string;
  readonly secret: string;
  readonly ca?: string;
}): HeldHooksClient => ({
  pull: (limit) =>
    requestText({
      method: "GET",
      url: new URL(`${VPS_RELAY_AGENT_HOOKS_PATH}?limit=${limit}`, input.endpoint),
      secret: input.secret,
      ...(input.ca === undefined ? {} : { ca: input.ca }),
      operation: "pull",
      expectedStatus: 200,
    }).pipe(
      Effect.flatMap((text) => {
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          return Effect.fail(
            new VpsRelayHookRequestError({ operation: "pull", problem: "protocol" }),
          );
        }
        return Effect.mapError(
          Effect.fromOption(decodePage(json)),
          (cause) =>
            new VpsRelayHookRequestError({ operation: "pull", problem: "protocol", cause }),
        );
      }),
    ),
  ack: (deliveryId) =>
    requestText({
      method: "POST",
      url: new URL(
        `${VPS_RELAY_AGENT_HOOKS_PATH}/${encodeURIComponent(deliveryId)}/ack`,
        input.endpoint,
      ),
      secret: input.secret,
      ...(input.ca === undefined ? {} : { ca: input.ca }),
      operation: "ack",
      expectedStatus: 204,
    }).pipe(Effect.asVoid),
});

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Headers the host itself strips, even when the relay already did. */
const isPassedHeader = (name: string) =>
  name !== "cookie" && !name.startsWith("x-t3-relay-") && name !== "host" && name !== "connection";

/**
 * Decodes one held hook into the in-process delivery shape. The raw path segments, not the
 * relay's own decoding, decide hook id and token. Undefined means the relay stored something
 * malformed; the drain then acks it as a definitive invalid request instead of redelivering.
 */
export const decodeHeldHook = (hook: VpsRelayHeldHook): WebhookDeliveryRequest | undefined => {
  let hookId: string;
  let token: string;
  try {
    hookId = decodeURIComponent(hook.rawHookId);
    token = decodeURIComponent(hook.rawToken);
  } catch {
    return undefined;
  }
  if (!BASE64_PATTERN.test(hook.bodyBase64)) return undefined;
  const body = new Uint8Array(Buffer.from(hook.bodyBase64, "base64"));
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(hook.headers)) {
    const lower = name.toLowerCase();
    if (isPassedHeader(lower)) headers[lower] = value;
  }
  return {
    method: hook.method,
    hookId,
    token,
    query: hook.query,
    headers,
    body,
    bodyText: new TextDecoder().decode(body),
    relayDeliveryId: hook.deliveryId,
    receivedAt: hook.receivedAt,
    untrustedRelay: true,
  };
};

export type HeldHooksDrainResult =
  | { readonly _tag: "empty" }
  | { readonly _tag: "retry"; readonly reason: "local" }
  | { readonly _tag: "retry"; readonly reason: "relay"; readonly error: VpsRelayHookRequestError };

const malformed: WebhookDeliveryResult = {
  _tag: "invalid_request",
  problem: "The relay held a malformed webhook request.",
};

/**
 * Pulls held hooks oldest first and acks each only after a definitive local outcome. A busy,
 * rate-limited, or failed delivery keeps its hook unacked for a later pass, and an unreachable
 * or refusing relay stops the pass where it is.
 */
export const drainHeldHooksOnce = Effect.fn("VpsRelay.drainHeldHooksOnce")(function* (input: {
  readonly client: HeldHooksClient;
  readonly deliver: (request: WebhookDeliveryRequest) => Effect.Effect<WebhookDeliveryResult>;
}): Effect.fn.Return<HeldHooksDrainResult> {
  while (true) {
    const pulled = yield* input.client.pull(HELD_HOOKS_PAGE_LIMIT).pipe(Effect.result);
    if (Result.isFailure(pulled)) {
      return { _tag: "retry", reason: "relay", error: pulled.failure };
    }
    if (pulled.success.hooks.length === 0) return { _tag: "empty" };
    for (const hook of pulled.success.hooks) {
      const request = decodeHeldHook(hook);
      const delivered = yield* (
        request === undefined ? Effect.succeed(malformed) : input.deliver(request)
      ).pipe(Effect.exit);
      if (Exit.isFailure(delivered)) {
        if (Cause.hasInterruptsOnly(delivered.cause)) {
          return yield* Effect.failCause(delivered.cause as Cause.Cause<never>);
        }
        yield* Effect.logWarning("Held webhook delivery failed; trying again later");
        yield* Effect.logDebug("Held webhook delivery failure cause", { cause: delivered.cause });
        return { _tag: "retry", reason: "local" };
      }
      if (!isDefinitiveWebhookDelivery(delivered.value)) {
        return { _tag: "retry", reason: "local" };
      }
      const acked = yield* input.client.ack(hook.deliveryId).pipe(Effect.result);
      if (Result.isFailure(acked)) {
        return { _tag: "retry", reason: "relay", error: acked.failure };
      }
    }
  }
});
