import type { ScheduledTaskWebhookDeliveryId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

/** The relay enforces the same cap. */
export const WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;

export interface WebhookDeliveryRequest {
  readonly method: string;
  readonly hookId: string;
  readonly token: string;
  readonly query: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly bodyText: string;
  readonly relayDeliveryId?: string;
  readonly receivedAt?: string;
  /** True when the carrying relay is outside the product's trusted managed tunnel. */
  readonly untrustedRelay?: boolean;
}

export type WebhookDeliveryResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      readonly outcome: "accepted" | "duplicate" | "coalesced" | "prompt_too_long" | "filtered";
    }
  | { readonly _tag: "workflow_accepted"; readonly runId: string }
  | { readonly _tag: "invalid_request"; readonly problem: string }
  | { readonly _tag: "busy" }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "blocked_by_policy" }
  | { readonly _tag: "rate_limited"; readonly outcome: "rate_limited" | "queue_full" }
  | { readonly _tag: "expired" }
  | { readonly _tag: "error" };

/** Local outcomes after which a redelivery would have no different meaning. */
export const isDefinitiveWebhookDelivery = (result: WebhookDeliveryResult): boolean =>
  result._tag !== "busy" && result._tag !== "rate_limited" && result._tag !== "error";

export class WebhookDelivery extends Context.Service<
  WebhookDelivery,
  {
    /** Delivers one already-read webhook request in process and classifies its local outcome. */
    readonly deliver: (request: WebhookDeliveryRequest) => Effect.Effect<WebhookDeliveryResult>;
  }
>()("t3/scheduledTasks/webhookDelivery") {}

const asInternalError = (hookId: string, cause: Cause.Cause<unknown>) =>
  Cause.hasInterruptsOnly(cause)
    ? Effect.failCause(cause as Cause.Cause<never>)
    : Effect.logWarning("Webhook delivery failed").pipe(
        Effect.annotateLogs({ hookId }),
        Effect.andThen(Effect.logDebug("Webhook delivery failure cause", { cause })),
        Effect.as({ _tag: "error" as const }),
      );

const make = Effect.gen(function* () {
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const workflows = yield* Workflows.Workflows;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;

  const deliver = Effect.fn("WebhookDelivery.deliver")(function* (request: WebhookDeliveryRequest) {
    if (request.hookId.startsWith(Workflows.HOOK_PREFIX)) {
      if (ManagedPolicy.deniedBy(managedPolicy, "webhookTasks") !== undefined) {
        return { _tag: "blocked_by_policy" as const };
      }
      // Workflow triggers do not yet have a third-party signature secret. Until they do,
      // accepting them through the relay would let the relay forge work.
      if (request.untrustedRelay === true) {
        return { _tag: "rejected_signature" as const };
      }
      return yield* workflows
        .deliver({
          hookId: request.hookId,
          token: request.token,
          request: {
            method: request.method,
            headers: request.headers,
            query: request.query,
            body: request.bodyText,
          },
          ...(request.relayDeliveryId === undefined
            ? {}
            : { deliveryId: `relay:${request.relayDeliveryId}` }),
        })
        .pipe(
          Effect.map((started): WebhookDeliveryResult =>
            Option.isNone(started)
              ? { _tag: "not_found" }
              : { _tag: "workflow_accepted", runId: started.value.runId },
          ),
          Effect.catchTags({
            WorkflowInputError: (failure) =>
              Effect.succeed<WebhookDeliveryResult>({
                _tag: "invalid_request",
                problem: failure.problem,
              }),
            WorkflowHookBusyError: () => Effect.succeed<WebhookDeliveryResult>({ _tag: "busy" }),
          }),
          Effect.catchCause((cause) => asInternalError(request.hookId, cause)),
        );
    }

    return yield* scheduledTasks
      .triggerWebhook({
        hookId: request.hookId,
        token: request.token,
        method: request.method,
        path: `${ScheduledTaskService.WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(request.hookId)}`,
        query: request.query,
        headers: request.headers,
        body: request.body,
        bodyText: request.bodyText,
        ...(request.relayDeliveryId === undefined
          ? {}
          : {
              relayDeliveryId: request.relayDeliveryId,
              ...(request.untrustedRelay === true ? { requireSignature: true } : {}),
            }),
        ...(request.receivedAt === undefined ? {} : { receivedAt: request.receivedAt }),
      })
      .pipe(
        Effect.map((result): WebhookDeliveryResult => {
          switch (result._tag) {
            case "accepted":
              return {
                _tag: "accepted",
                deliveryId: result.deliveryId,
                outcome: result.outcome,
              };
            case "rate_limited":
              return { _tag: "rate_limited", outcome: result.outcome };
            default:
              return { _tag: result._tag };
          }
        }),
        Effect.catchCause((cause) => asInternalError(request.hookId, cause)),
      );
  });

  return WebhookDelivery.of({ deliver });
});

export const layer = Layer.effect(WebhookDelivery, make);
