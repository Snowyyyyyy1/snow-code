import { EnvironmentId, IsoDate, ProjectId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { TodosPage } from "../components/todos/TodosPage";
import { isTodayCompanionSearch } from "../components/todos/todayColumn";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProjectId = Schema.decodeUnknownOption(ProjectId);
const decodeDay = Schema.decodeUnknownOption(IsoDate);

export interface TodosSearch {
  /** The day page to show; today when absent. */
  readonly day?: IsoDate | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | undefined;
  /** A to-do to focus, by `todoKey`; a reminder notification opens the page on it. */
  readonly todo?: string | undefined;
  /** A line shown as its own page, by `todoKey`. */
  readonly focus?: string | undefined;
  /** Compact companion window: the page without the app shell around it. */
  readonly companion?: true | undefined;
}

export const Route = createFileRoute("/_chat/todos")({
  validateSearch: (raw: Record<string, unknown>): TodosSearch => ({
    day: Option.getOrUndefined(decodeDay(raw.day)),
    environmentId: Option.getOrUndefined(decodeEnvironmentId(raw.environmentId)),
    projectId: Option.getOrUndefined(decodeProjectId(raw.projectId)),
    todo: typeof raw.todo === "string" && raw.todo !== "" ? raw.todo : undefined,
    focus: typeof raw.focus === "string" && raw.focus !== "" ? raw.focus : undefined,
    companion: isTodayCompanionSearch(raw) ? true : undefined,
  }),
  component: TodosPage,
});
