import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { TodosPage } from "../components/todos/TodosPage";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProjectId = Schema.decodeUnknownOption(ProjectId);

export interface TodosSearch {
  readonly view?: "today" | "all" | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | undefined;
  /** A to-do to focus, by `todoKey`; a reminder notification opens the page on it. */
  readonly todo?: string | undefined;
}

export const Route = createFileRoute("/_chat/todos")({
  validateSearch: (raw: Record<string, unknown>): TodosSearch => ({
    view: raw.view === "all" ? "all" : raw.view === "today" ? "today" : undefined,
    environmentId: Option.getOrUndefined(decodeEnvironmentId(raw.environmentId)),
    projectId: Option.getOrUndefined(decodeProjectId(raw.projectId)),
    todo: typeof raw.todo === "string" && raw.todo !== "" ? raw.todo : undefined,
  }),
  component: TodosPage,
});
