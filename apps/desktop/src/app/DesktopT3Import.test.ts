// oxlint-disable effecttsgo/node-builtin-import -- builds a throwaway T3 Code home on the real filesystem.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  T3_IMPORT_READY_DIR,
  T3_IMPORT_REQUEST_FILE,
  T3_IMPORT_RESULT_FILE,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { offerOnFirstLaunch, reportPausedAfterImport } from "./DesktopT3Import.ts";

const write = (target: string, content = "") => {
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, content);
};

/** A home directory with T3 Code's data and an empty Snow Code state directory. */
const withHome = <A, E, R>(
  body: (input: { readonly home: string; readonly stateDir: string }) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-offer-"))),
    (home) => {
      write(NodePath.join(home, ".t3", "userdata", "statev2.sqlite"));
      const stateDir = NodePath.join(home, ".snw", "userdata");
      NodeFS.mkdirSync(stateDir, { recursive: true });
      return body({ home, stateDir });
    },
    (home) => Effect.sync(() => NodeFS.rmSync(home, { recursive: true, force: true })),
  );

const withDesktop = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  input: {
    readonly home: string;
    readonly stateDir: string;
    readonly response: number;
    readonly asked: Array<string>;
    readonly details?: Array<string>;
    readonly whileAsking?: () => void;
  },
) =>
  effect.pipe(
    Effect.provideService(HostProcess.HomeDirectory, input.home),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          isDevelopment: false,
          stateDir: input.stateDir,
          path: NodePath,
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        Layer.succeed(ElectronDialog.ElectronDialog, {
          showMessageBox: (options: { readonly message: string; readonly detail?: string }) =>
            Effect.sync(() => {
              input.asked.push(options.message);
              if (options.detail !== undefined) input.details?.push(options.detail);
              input.whileAsking?.();
              return { response: input.response, checkboxChecked: false };
            }),
        } as unknown as ElectronDialog.ElectronDialog["Service"]),
      ),
    ),
  );

const offer = (input: Parameters<typeof withDesktop>[1]) => withDesktop(offerOnFirstLaunch, input);

const request = (stateDir: string) => NodePath.join(stateDir, T3_IMPORT_REQUEST_FILE);

describe("offerOnFirstLaunch", () => {
  it.effect("asks on a first launch beside T3 Code and records a yes as a request", () =>
    withHome(({ home, stateDir }) =>
      Effect.gen(function* () {
        const asked: Array<string> = [];
        const details: Array<string> = [];
        yield* offer({ home, stateDir, response: 0, asked, details });
        expect(asked).toEqual(["Import your data from T3 Code?"]);
        expect(details[0]).toContain(
          "\n\nQuit T3 Code before importing. A thread you continue in Snow Code continues the same Claude or Codex session it used in T3 Code, so don't continue the same thread in both apps at the same time.",
        );
        expect(JSON.parse(NodeFS.readFileSync(request(stateDir), "utf8"))).toEqual({
          sourceDir: NodePath.join(home, ".t3", "userdata"),
        });
        expect(NodeFS.readdirSync(stateDir)).toEqual([T3_IMPORT_REQUEST_FILE]);
      }),
    ),
  );

  it.effect("writes nothing when the user declines", () =>
    withHome(({ home, stateDir }) =>
      Effect.gen(function* () {
        const asked: Array<string> = [];
        yield* offer({ home, stateDir, response: 1, asked });
        expect(asked).toHaveLength(1);
        expect(NodeFS.readdirSync(stateDir)).toEqual([]);
      }),
    ),
  );

  it.effect(
    "never asks with Snow Code data, a pending request, a staged import, or no T3 Code",
    () =>
      withHome(({ home, stateDir }) =>
        Effect.gen(function* () {
          const asked: Array<string> = [];
          for (const existing of ["statev2.sqlite", T3_IMPORT_REQUEST_FILE, T3_IMPORT_READY_DIR]) {
            const target = NodePath.join(stateDir, existing);
            write(target, "{}");
            yield* offer({ home, stateDir, response: 0, asked });
            NodeFS.rmSync(target);
          }
          NodeFS.rmSync(NodePath.join(home, ".t3"), { recursive: true });
          yield* offer({ home, stateDir, response: 0, asked });
          expect(asked).toEqual([]);
          expect(NodeFS.readdirSync(stateDir)).toEqual([]);
        }),
      ),
  );

  it.effect("writes no request when Snow Code data appeared while it asked", () =>
    withHome(({ home, stateDir }) =>
      Effect.gen(function* () {
        const asked: Array<string> = [];
        const database = NodePath.join(stateDir, "statev2.sqlite");
        yield* offer({ home, stateDir, response: 0, asked, whileAsking: () => write(database) });
        expect(asked).toHaveLength(1);
        expect(NodeFS.readdirSync(stateDir)).toEqual(["statev2.sqlite"]);
      }),
    ),
  );
});

describe("reportPausedAfterImport", () => {
  const report = (
    input: {
      readonly home: string;
      readonly stateDir: string;
      readonly asked: Array<string>;
      readonly details?: Array<string>;
    },
    result: object,
  ) => {
    write(NodePath.join(input.stateDir, T3_IMPORT_RESULT_FILE), JSON.stringify(result));
    return withDesktop(reportPausedAfterImport(100, Effect.succeed(true)), {
      ...input,
      response: 0,
    });
  };

  it.effect("says what the requested import paused once the backend is ready", () =>
    withHome(({ home, stateDir }) =>
      Effect.gen(function* () {
        const asked: Array<string> = [];
        const details: Array<string> = [];
        yield* report(
          { home, stateDir, asked, details },
          {
            sourceDir: "/t3",
            finishedAt: 200,
            paused: { scheduledTasks: 2, restartContinuation: true },
          },
        );
        expect(asked).toEqual(["Imported your data from T3 Code"]);
        expect(details).toEqual([
          "Scheduled tasks from T3 Code are paused and Continue threads after restarts is off, so nothing runs on its own. You can turn them back on in Settings.",
        ]);
      }),
    ),
  );

  it.effect("stays quiet for an earlier result, a failure, or nothing paused", () =>
    withHome(({ home, stateDir }) =>
      Effect.gen(function* () {
        const asked: Array<string> = [];
        const paused = { scheduledTasks: 1, restartContinuation: false };
        yield* report({ home, stateDir, asked }, { sourceDir: "/t3", finishedAt: 50, paused });
        yield* report(
          { home, stateDir, asked },
          { sourceDir: "/t3", finishedAt: 200, failure: "no", paused },
        );
        yield* report(
          { home, stateDir, asked },
          {
            sourceDir: "/t3",
            finishedAt: 200,
            paused: { scheduledTasks: 0, restartContinuation: false },
          },
        );
        expect(asked).toEqual([]);
      }),
    ),
  );
});
