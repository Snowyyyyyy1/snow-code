import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { matchTodoMentionThreads } from "@t3tools/client-runtime/state/todoMention";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useQuietThreadShell, useVisibleThreadShells } from "../../state/entities";
import { TodoThreadChip } from "./TodoThreadChip";

/**
 * The threads an open `@query` can mention, under the line being written. Mounted only while the
 * query is open, so the thread shells are read only then.
 */
export function TodoMentionPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly query: string;
  readonly mentionThreadIds: ReadonlyArray<ThreadId>;
  readonly now: string;
  readonly onPick: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const shells = useVisibleThreadShells();
  const items = matchTodoMentionThreads({
    shells,
    environmentId: props.environmentId,
    mentionThreadIds: props.mentionThreadIds,
    query: props.query,
    now: Date.parse(props.now),
  });
  return (
    <View className="mx-8 mb-1 rounded-md border border-border-subtle bg-subtle">
      {items.length === 0 ? (
        <Text className="px-3 py-2 text-sm text-foreground-muted">
          {props.query.trim() === "" ? gt`Type a thread name` : gt`No matching threads`}
        </Text>
      ) : (
        items.map((item) => (
          <Pressable
            key={item.id}
            accessibilityRole="button"
            accessibilityLabel={item.label}
            onPress={() => props.onPick(item.thread.threadId)}
            className="min-h-11 justify-center px-3"
          >
            <Text className="text-base text-foreground" numberOfLines={1}>
              {item.label}
            </Text>
          </Pressable>
        ))
      )}
    </View>
  );
}

/** A thread a line mentions: its live chip, or a fallback that can still be removed. */
export function TodoMentionChip(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly now: string;
  readonly disabled: boolean;
  readonly onOpen: () => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const live = shell !== null && shell.deletedAt === null ? shell : null;
  return (
    <View className="h-9 flex-row items-center gap-0.5">
      {live === null ? (
        <Text className="rounded bg-subtle px-1 text-xs text-foreground-muted">
          {gt`Thread unavailable`}
        </Text>
      ) : (
        <TodoThreadChip shell={live} now={props.now} onPress={props.onOpen} />
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Remove thread mention`}
        disabled={props.disabled}
        hitSlop={8}
        onPress={props.onRemove}
        className="size-6 items-center justify-center"
      >
        <SymbolView name="xmark" size={10} tintColorClassName="accent-icon-muted" />
      </Pressable>
    </View>
  );
}
