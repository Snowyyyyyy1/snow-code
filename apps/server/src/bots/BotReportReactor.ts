import {
  botOwnerIdFromThreadTags,
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ThreadId,
} from "@t3tools/contracts";
import { truncate } from "@t3tools/shared/String";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as BotStore from "./BotStore.ts";
import { BOT_REPORT_ASSISTANT_ANSWER_MAX_CHARS } from "./botWork.ts";

export class BotReportReactor extends Context.Service<
  BotReportReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/bots/BotReportReactor") {}

const reportStatuses = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);

const endState = (status: OrchestrationV2Run["status"]) =>
  status === "completed"
    ? "completed"
    : status === "failed"
      ? "failed"
      : status === "interrupted"
        ? "was interrupted"
        : "was cancelled";

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const botStore = yield* BotStore.BotStore;
  const environment = yield* ServerEnvironmentIdentity;

  const handle: BotReportReactor["Service"]["handle"] = Effect.fn("BotReportReactor.handle")(
    function* (event) {
      if (event.type !== "run.updated" || !reportStatuses.has(event.payload.status)) return;
      const run = event.payload;
      // Every run end in the server lands here: read messages only for a bot's opened thread.
      const shell = (yield* projections.getThreadRecords(event.threadId, [])).thread;
      if (shell.archivedAt !== null || shell.deletedAt !== null) return;
      const botId = botOwnerIdFromThreadTags(shell.tags);
      if (botId === undefined) return;
      const bot = yield* botStore.get(botId).pipe(Effect.orElseSucceed(() => null));
      const mainThreadId = bot?.mainThreadId ?? null;
      if (mainThreadId === null || mainThreadId === shell.id) return;
      const child = yield* projections.getThreadRecords(event.threadId, ["messages"]);
      const trigger = child.messages.find((message) => message.id === run.userMessageId);
      if (trigger?.senderThreadId !== mainThreadId) return;
      const alreadyReported = yield* projections.hasMessageFromSenderSince({
        threadId: mainThreadId,
        senderThreadId: child.thread.id,
        since: run.startedAt ?? run.requestedAt,
      });
      if (alreadyReported) return;

      const answer = child.messages
        .filter((message) => message.role === "assistant" && message.runId === run.id)
        .at(-1)?.text;
      const answerText =
        answer === undefined || answer.trim() === ""
          ? "The thread ended without an assistant answer."
          : truncate(answer, BOT_REPORT_ASSISTANT_ANSWER_MAX_CHARS);
      const environmentId = yield* environment.getEnvironmentId;
      const link = formatThreadLink(
        { environmentId, threadId: child.thread.id },
        child.thread.title,
      );
      const state = endState(run.status);
      const text = [
        `[Snow Code server report: ${link} ${state} without sending a report here. This is a system report, not a message from the user.]`,
        "",
        `End state: ${run.status}`,
        "Last assistant answer:",
        answerText,
        "",
        "Check the thread if needed, then use this as the report you were waiting for.",
      ].join("\n");
      const key = `${child.thread.id}:${run.id}:${run.status}`;
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:bot-thread-report:${key}`),
        threadId: mainThreadId,
        messageId: MessageId.make(`message:bot-thread-report:${key}`),
        text,
        notification: {
          source: { kind: "system", childThreadId: child.thread.id },
          outcome:
            run.status === "completed"
              ? "completed"
              : run.status === "cancelled"
                ? "cancelled"
                : "failed",
          summary: `Opened thread ${state}`,
          detail: text,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reporting a bot-opened thread's result failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: BotReportReactor["Service"]["start"] = Effect.fn("BotReportReactor.start")(
    function* () {
      const reactions = yield* KeyedLock.makeRunner<ThreadId>();
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          event.type === "run.updated" ? reactions.run(event.threadId, handle(event)) : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("bot thread report event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle } satisfies BotReportReactor["Service"];
});

export const layer = Layer.effect(BotReportReactor, make);
