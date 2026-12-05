import { T3_IMPORT_REQUEST_FILE } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { offerOnFirstLaunch } from "./DesktopT3Import.ts";

const run = (input: {
  readonly existing: ReadonlyArray<string>;
  readonly response: number;
  readonly writes: Map<string, string>;
  readonly asked: Array<string>;
}) =>
  offerOnFirstLaunch.pipe(
    Effect.provideService(HostProcess.HomeDirectory, "/home"),
    Effect.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          exists: (target) => Effect.succeed(input.existing.includes(target)),
          makeDirectory: () => Effect.void,
          writeFileString: (target, content) =>
            Effect.sync(() => void input.writes.set(target, content)),
        }),
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          isDevelopment: false,
          stateDir: "/home/.snw/userdata",
          path: { join: (...parts: string[]) => parts.join("/") },
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        Layer.succeed(ElectronDialog.ElectronDialog, {
          showMessageBox: (options: { readonly message: string }) =>
            Effect.sync(() => {
              input.asked.push(options.message);
              return { response: input.response, checkboxChecked: false };
            }),
        } as unknown as ElectronDialog.ElectronDialog["Service"]),
      ),
    ),
  );

describe("offerOnFirstLaunch", () => {
  it.effect("asks on a first launch beside T3 Code and records a yes as a request", () =>
    Effect.gen(function* () {
      const writes = new Map<string, string>();
      const asked: Array<string> = [];
      yield* run({
        existing: ["/home/.t3/userdata/statev2.sqlite"],
        response: 0,
        writes,
        asked,
      });
      expect(asked).toEqual(["Import your data from T3 Code?"]);
      expect(JSON.parse(writes.get(`/home/.snw/userdata/${T3_IMPORT_REQUEST_FILE}`)!)).toEqual({
        sourceDir: "/home/.t3/userdata",
      });
    }),
  );

  it.effect("writes nothing when the user declines", () =>
    Effect.gen(function* () {
      const writes = new Map<string, string>();
      const asked: Array<string> = [];
      yield* run({ existing: ["/home/.t3/userdata/statev2.sqlite"], response: 1, writes, asked });
      expect(asked).toHaveLength(1);
      expect(writes.size).toBe(0);
    }),
  );

  it.effect("never asks once Snow Code has a database, or without T3 Code", () =>
    Effect.gen(function* () {
      const writes = new Map<string, string>();
      const asked: Array<string> = [];
      yield* run({
        existing: ["/home/.t3/userdata/statev2.sqlite", "/home/.snw/userdata/statev2.sqlite"],
        response: 0,
        writes,
        asked,
      });
      yield* run({ existing: [], response: 0, writes, asked });
      expect(asked).toEqual([]);
      expect(writes.size).toBe(0);
    }),
  );
});
