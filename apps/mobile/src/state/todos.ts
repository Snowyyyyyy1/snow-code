import { createTodoEnvironmentAtoms } from "@t3tools/client-runtime/state/todos";

import { connectionAtomRuntime } from "../connection/runtime";

export const todoEnvironment = createTodoEnvironmentAtoms(connectionAtomRuntime);
