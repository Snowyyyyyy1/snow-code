import type { Bot } from "@t3tools/contracts";

import { cn } from "~/lib/utils";

const SIZE_CLASSNAMES = {
  xs: "size-4 text-2xs",
  sm: "size-5 text-xs",
  md: "size-8 text-base",
} as const;

/** An emoji on its color. An image avatar shows the name's first letter until clients can load it. */
export function BotAvatar({
  avatar,
  displayName,
  size = "sm",
}: Pick<Bot, "avatar" | "displayName"> & {
  readonly size?: keyof typeof SIZE_CLASSNAMES;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center rounded-full bg-muted leading-none",
        SIZE_CLASSNAMES[size],
      )}
      style={avatar.kind === "emoji" ? { backgroundColor: avatar.color } : undefined}
    >
      {avatar.kind === "emoji" ? avatar.emoji : displayName.slice(0, 1).toUpperCase()}
    </span>
  );
}
