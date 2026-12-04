import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { TodosToolkit } from "./tools.ts";

it("accepts a due day only as YYYY-MM-DD", () => {
  const decode = Schema.decodeUnknownExit(TodosToolkit.tools.save_todo.parametersSchema);
  expect(Exit.isSuccess(decode({ text: "Pay rent", dueOn: "2026-12-31" }))).toBe(true);
  expect(Exit.isSuccess(decode({ text: "Pay rent", dueOn: null }))).toBe(true);
  expect(Exit.isFailure(decode({ text: "Pay rent", dueOn: "next Friday" }))).toBe(true);
});

it("lists only the views the handler knows", () => {
  const decode = Schema.decodeUnknownExit(TodosToolkit.tools.list_todos.parametersSchema);
  expect(Exit.isSuccess(decode({ view: "today" }))).toBe(true);
  expect(Exit.isFailure(decode({ view: "tomorrow" }))).toBe(true);
});
