import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";

export type FollowUpBehavior = Extract<ActiveTurnComposerAction, "queue" | "steer">;

export const DEFAULT_FOLLOW_UP_BEHAVIOR: FollowUpBehavior = "steer";

/** Bot chats queue by default, apart from project threads. */
export const DEFAULT_BOT_FOLLOW_UP_BEHAVIOR: FollowUpBehavior = "queue";
