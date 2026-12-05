import {
  dueOnFromPreset,
  remindAtFromPreset,
  type DueOnPreset,
  type RemindAtPreset,
} from "@t3tools/client-runtime/state/todoReminders";
import type { IsoDate, Todo } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { T, useGT } from "gt-react";
import { CalendarClockIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "~/components/ui/popover";

export interface TodoSchedulePatch {
  readonly dueOn?: IsoDate | null;
  readonly remindAt?: string | null;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** `datetime-local` wants local wall time without a zone. */
function toLocalInput(iso: string | null): string {
  if (iso === null) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The due day and reminder of a to-do: presets first, then any day or time. */
export function TodoSchedulePopover(props: {
  readonly todo: Todo;
  readonly onChange: (patch: TodoSchedulePatch) => void;
}) {
  const gt = useGT();
  const now = () => DateTime.setZone(DateTime.nowUnsafe(), DateTime.zoneMakeLocal());
  const setReminder = (remindAt: string | null) => {
    // A reminder is a desktop notification; ask while the click still counts as a gesture.
    if (
      remindAt !== null &&
      typeof Notification !== "undefined" &&
      Notification.permission === "default"
    ) {
      void Notification.requestPermission().catch(() => undefined);
    }
    props.onChange({ remindAt });
  };
  const duePresets: ReadonlyArray<readonly [DueOnPreset, string]> = [
    ["today", gt({ context: "due date preset" })`Today`],
    ["tomorrow", gt({ context: "due date preset" })`Tomorrow`],
    ["next-week", gt({ context: "due date preset" })`Next week`],
  ];
  const reminderPresets: ReadonlyArray<readonly [RemindAtPreset, string]> = [
    ["in-1-hour", gt`In 1 hour`],
    ["this-evening", gt`This evening`],
    ["tomorrow-morning", gt`Tomorrow morning`],
  ];

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Set due date or reminder`}
            title={gt`Set due date or reminder`}
          />
        }
      >
        <CalendarClockIcon />
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" padding="compact">
        <div className="flex w-64 flex-col gap-3">
          <section className="flex flex-col gap-1.5">
            <PopoverTitle>
              <T>Due</T>
            </PopoverTitle>
            <div className="flex flex-wrap gap-1">
              {duePresets.map(([preset, label]) => (
                <Button
                  key={preset}
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => props.onChange({ dueOn: dueOnFromPreset(preset, now()) })}
                >
                  {label}
                </Button>
              ))}
              {props.todo.dueOn === null ? null : (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => props.onChange({ dueOn: null })}
                >
                  <T>Clear</T>
                </Button>
              )}
            </div>
            <Input
              type="date"
              size="sm"
              aria-label={gt`Due date`}
              value={props.todo.dueOn ?? ""}
              onChange={(event) => {
                const value = event.currentTarget.value;
                props.onChange({ dueOn: value === "" ? null : value });
              }}
            />
          </section>
          <section className="flex flex-col gap-1.5">
            <PopoverTitle>
              <T>Remind me</T>
            </PopoverTitle>
            <div className="flex flex-wrap gap-1">
              {reminderPresets.map(([preset, label]) => (
                <Button
                  key={preset}
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => setReminder(remindAtFromPreset(preset, now()))}
                >
                  {label}
                </Button>
              ))}
              {props.todo.remindAt === null ? null : (
                <Button type="button" size="xs" variant="ghost" onClick={() => setReminder(null)}>
                  <T>Clear</T>
                </Button>
              )}
            </div>
            <Input
              type="datetime-local"
              size="sm"
              aria-label={gt`Reminder time`}
              value={toLocalInput(props.todo.remindAt)}
              onChange={(event) => {
                const value = event.currentTarget.value;
                const date = new Date(value);
                if (value === "") setReminder(null);
                else if (!Number.isNaN(date.getTime())) setReminder(date.toISOString());
              }}
            />
          </section>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
