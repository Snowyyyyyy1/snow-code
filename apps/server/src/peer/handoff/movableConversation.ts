import type { OrchestratorMcpImportedMessage, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";

const MAX_MESSAGES = 2_000;
const MAX_BYTES = 4 * 1024 * 1024;

/**
 * A thread's conversation as a thread on another environment will see it: the latest user and
 * assistant messages with text, oldest first, within what one import carries.
 */
export const movableConversation = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
  reports: ReadonlyArray<string> = [],
) =>
  threads
    .getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user", "assistant"],
      recentMessageLimit: MAX_MESSAGES,
    })
    .pipe(
      Effect.flatMap((records) =>
        DateTime.now.pipe(
          Effect.map((now) => {
            const messages: Array<OrchestratorMcpImportedMessage> = reports.map((text) => ({
              role: "assistant" as const,
              text,
              createdAt: DateTime.formatIso(now),
            }));
            let bytes = messages.reduce(
              (sum, message) => sum + Buffer.byteLength(JSON.stringify(message)) + 1,
              0,
            );
            for (const message of records.messages.toReversed()) {
              if (messages.length === MAX_MESSAGES) break;
              if (
                message.streaming ||
                message.notification !== undefined ||
                message.delegatedCompletion !== undefined ||
                message.text.trim() === ""
              )
                continue;
              const imported = {
                role: message.role === "user" ? ("user" as const) : ("assistant" as const),
                text: message.text.slice(0, 200_000),
                createdAt: DateTime.formatIso(message.createdAt),
              };
              bytes += Buffer.byteLength(JSON.stringify(imported)) + 1;
              if (bytes > MAX_BYTES) break;
              messages.push(imported);
            }
            return messages.reverse();
          }),
        ),
      ),
    );
