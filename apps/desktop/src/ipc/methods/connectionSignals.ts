// @effect-diagnostics nodeBuiltinImport:off -- the interface list comes from node:os.
import * as NodeOS from "node:os";

import type { DesktopConnectionSignal } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronPowerMonitor from "../../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as HostKeyPins from "../../hostKeys/HostKeyPins.ts";
import { parseDefaultRoutes, watchDefaultRoute } from "../../network/defaultRouteWatch.ts";
import { CONNECTION_SIGNAL_CHANNEL } from "../channels.ts";

const ROUTE_TABLE_TIMEOUT = "2 seconds";

const routeTableCommand = (platform: NodeJS.Platform) => {
  switch (platform) {
    case "darwin":
      return ChildProcess.make("/usr/sbin/netstat", ["-rn", "-f", "inet"], { stdin: "ignore" });
    case "linux":
      return ChildProcess.make("ip", ["-4", "route", "show", "default"], { stdin: "ignore" });
    default:
      return undefined;
  }
};

/**
 * Tells the app's windows about wakes, unlocks, and network path changes. The renderer's own
 * signals miss them: Chromium on desktop has no `navigator.connection.type`, and a window left
 * visible never fires `visibilitychange` across a sleep. A wake or path change also lets refused
 * pinned hosts check their key again, since the network that presented the other key may be gone.
 */
export const installConnectionSignals = Effect.fn("desktop.ipc.installConnectionSignals")(
  function* () {
    const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const pins = yield* HostKeyPins.HostKeyPins;
    const { platform } = yield* DesktopEnvironment.DesktopEnvironment;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runFork = Effect.runForkWith(yield* Effect.context());

    const send = Effect.fn("desktop.connectionSignals.send")(function* (
      signal: DesktopConnectionSignal,
    ) {
      if (signal !== "unlock") {
        const forgotten = pins.forgetRefusals();
        if (forgotten > 0) {
          yield* Effect.logInfo(
            "The network changed; refused pinned hosts check their key again.",
            {
              signal,
              hosts: forgotten,
            },
          );
        }
      }
      yield* electronWindow.sendAll(CONNECTION_SIGNAL_CHANNEL, signal);
    });

    yield* powerMonitor.onSimpleEvent("resume", () => runFork(send("resume")));
    yield* powerMonitor.onSimpleEvent("unlock-screen", () => runFork(send("unlock")));

    const command = routeTableCommand(platform);
    const readDefaultRoutes =
      command === undefined
        ? Effect.succeed(null)
        : Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* spawner.spawn(command);
              const output = yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString);
              return parseDefaultRoutes(platform, output);
            }),
          ).pipe(
            Effect.timeoutOrElse({
              duration: ROUTE_TABLE_TIMEOUT,
              orElse: () => Effect.succeed(null),
            }),
            Effect.orElseSucceed(() => null),
          );

    yield* watchDefaultRoute({
      readInterfaces: Effect.sync(() => NodeOS.networkInterfaces()),
      readDefaultRoutes,
      onChange: send("network-changed"),
    }).pipe(Effect.forkScoped);
  },
);
