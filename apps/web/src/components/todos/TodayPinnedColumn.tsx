import { useAtomValue } from "@effect/atom-react";
import { stripTodoInlineMentions } from "@t3tools/client-runtime/state/todoMention";
import { buildOutline, type OutlineRow } from "@t3tools/client-runtime/state/todoOutline";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { PinOffIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useResizeDrag } from "~/hooks/useResizeDrag";
import { cn } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { todoEnvironment } from "~/state/todos";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  clampTodayColumnWidth,
  resolveTodayColumnMaximumWidth,
  TODAY_COLUMN_DEFAULT_WIDTH,
  TODAY_COLUMN_MIN_WIDTH,
  TODAY_COLUMN_PINNED_STORAGE_KEY,
  TODAY_COLUMN_WIDTH_STORAGE_KEY,
} from "./todayColumn";

const INDENT_PX = 16;
const BASE_INDENT_PX = 8;

function subscribeToViewportWidth(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function readViewportWidth(): number {
  return window.innerWidth;
}

/**
 * Today's outline beside the main app. The main layout renders it only while Today is pinned
 * and the route is not /todos, so the column never repeats the page it would duplicate.
 */
export function TodayPinnedColumn() {
  const gt = useGT();
  const navigate = useNavigate();
  const connectedIds = useConnectedEnvironmentIds();
  const todosAtom = todoEnvironment.acrossEnvironments(connectedIds);
  const todosView = useAtomValue(todosAtom);
  const upsert = useAtomCommand(todoEnvironment.upsert, "Update to-do");
  const [, setPinned] = useLocalStorage(TODAY_COLUMN_PINNED_STORAGE_KEY, false, Schema.Boolean);
  const [storedWidth, setStoredWidth] = useLocalStorage(
    TODAY_COLUMN_WIDTH_STORAGE_KEY,
    TODAY_COLUMN_DEFAULT_WIDTH,
    Schema.Finite,
  );
  const viewportWidth = useSyncExternalStore(subscribeToViewportWidth, readViewportWidth);
  const width = clampTodayColumnWidth(storedWidth, viewportWidth);

  const now = DateTime.setZone(DateTime.nowUnsafe(), DateTime.zoneMakeLocal());
  const today = DateTime.formatIsoDate(now);
  const rows = buildOutline(todosView.todos, {
    day: today,
    project: null,
    collapsed: new Set(),
    zoom: null,
  });

  // A drag writes the column width directly and commits it to storage once, on release.
  const resize = useResizeDrag<HTMLDivElement>((event) => {
    const column = event.currentTarget.parentElement;
    if (!(column instanceof HTMLElement)) return null;
    return {
      width: column.getBoundingClientRect().width,
      edge: "left",
      bounds: {
        min: TODAY_COLUMN_MIN_WIDTH,
        max: resolveTodayColumnMaximumWidth(window.innerWidth),
      },
      resize(nextWidth) {
        column.style.width = `${nextWidth}px`;
        return nextWidth;
      },
      finish(finalWidth, moved) {
        if (moved) setStoredWidth(Math.round(finalWidth));
      },
      cleanup(committed) {
        if (!committed) column.style.removeProperty("width");
      },
    };
  });
  const { ref: handleRef, ...drag } = resize;

  const toggleComplete = (row: OutlineRow) => {
    void upsert({
      environmentId: row.environmentId,
      input: { id: row.todo.id, completed: row.todo.completedAt === null },
    });
  };

  return (
    <aside
      aria-label={gt`Today`}
      className="relative hidden h-dvh min-h-0 shrink-0 flex-col border-l bg-sidebar surface-grain text-sidebar-foreground md:flex"
      data-today-column=""
      style={{ width: `${width}px` }}
    >
      <div
        ref={handleRef}
        aria-label={gt`Resize Today column`}
        aria-orientation="vertical"
        className="absolute inset-y-0 left-0 z-10 w-2 -translate-x-1/2 cursor-col-resize [-webkit-app-region:no-drag]"
        role="separator"
        onLostPointerCapture={drag.onLostPointerCapture}
        onPointerCancel={drag.onPointerCancel}
        onPointerDown={drag.onPointerDown}
        onPointerMove={drag.onPointerMove}
        onPointerUp={drag.onPointerUp}
      />
      <header className="flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 border-b px-3">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">
          <T>Today</T>
        </h2>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Unpin Today`}
          onClick={() => setPinned(false)}
        >
          <PinOffIcon />
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-1 py-2">
        {rows.length === 0 ? (
          <p className="px-3 py-2 text-sm text-muted-foreground">
            <T>Nothing planned for today.</T>
          </p>
        ) : (
          <ul className="m-0 list-none p-0">
            {rows.map((row) => {
              const completed = row.todo.completedAt !== null;
              return (
                <li
                  key={row.key}
                  className="flex items-center gap-2 rounded py-1 pe-2"
                  style={{ paddingInlineStart: `${row.depth * INDENT_PX + BASE_INDENT_PX}px` }}
                >
                  <Checkbox
                    checked={completed}
                    onCheckedChange={() => toggleComplete(row)}
                    aria-label={completed ? gt`Reopen to-do` : gt`Complete to-do`}
                  />
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate text-sm",
                      completed && "text-muted-foreground line-through",
                    )}
                  >
                    {stripTodoInlineMentions(row.todo.text) || gt`Untitled`}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <footer className="shrink-0 border-t p-2">
        <Button
          className="w-full"
          size="sm"
          variant="outline"
          onClick={() => void navigate({ to: "/todos" })}
        >
          <T>Open Today</T>
        </Button>
      </footer>
    </aside>
  );
}
