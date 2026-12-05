import { DesktopTodayCompanionStateSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const openTodayCompanion = makeIpcMethod({
  channel: IpcChannels.OPEN_TODAY_COMPANION_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.todayCompanion.open")(function* () {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    yield* desktopWindow.openTodayCompanion;
  }),
});

export const closeTodayCompanion = makeIpcMethod({
  channel: IpcChannels.CLOSE_TODAY_COMPANION_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.todayCompanion.close")(function* () {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    yield* desktopWindow.closeTodayCompanion;
  }),
});

export const getTodayCompanionState = makeIpcMethod({
  channel: IpcChannels.GET_TODAY_COMPANION_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopTodayCompanionStateSchema,
  handler: Effect.fn("desktop.ipc.todayCompanion.getState")(function* () {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    return yield* desktopWindow.getTodayCompanionState;
  }),
});

export const setTodayCompanionAlwaysOnTop = makeIpcMethod({
  channel: IpcChannels.SET_TODAY_COMPANION_ALWAYS_ON_TOP_CHANNEL,
  payload: Schema.Boolean,
  result: DesktopTodayCompanionStateSchema,
  handler: Effect.fn("desktop.ipc.todayCompanion.setAlwaysOnTop")(function* (enabled) {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    return yield* desktopWindow.setTodayCompanionAlwaysOnTop(enabled);
  }),
});
