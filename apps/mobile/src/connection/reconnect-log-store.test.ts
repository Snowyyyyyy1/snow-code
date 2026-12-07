import { it as effectIt } from "@effect/vitest";
import type { ReconnectLog } from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const files = vi.hoisted(() => new Map<string, string>());
const LOG_URI = "file:///documents/reconnect-log.json";

vi.mock("expo-file-system", () => ({
  Paths: { document: "file:///documents" },
  File: class {
    readonly uri: string;

    constructor(parent: string, name: string) {
      this.uri = `${parent}/${name}`;
    }

    get exists(): boolean {
      return files.has(this.uri);
    }

    async text(): Promise<string> {
      await Promise.resolve();
      return files.get(this.uri) ?? "";
    }
  },
}));
vi.mock("../lib/atomic-file", () => ({
  writeFileAtomically: async (file: { readonly uri: string }, contents: string) => {
    await Promise.resolve();
    files.set(file.uri, contents);
  },
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

import {
  appendReconnectRecord,
  formatReconnectRecords,
  readReconnectRecords,
} from "./reconnect-log-store";

const record = (index: number): ReconnectLog.ReconnectRecord => ({
  environmentId: `environment-${index}`,
  platform: "ios",
  cause: "sleep",
  lastFailure: null,
  disconnectedAt: index,
  recoveredAt: index + 1,
  durationMs: 1,
  attempts: 1,
  route: "lan",
});

describe("reconnect log store", () => {
  beforeEach(() => files.clear());

  effectIt.effect("reads back appended records in order", () =>
    Effect.gen(function* () {
      yield* appendReconnectRecord(record(1));
      yield* appendReconnectRecord(record(2));

      expect(yield* readReconnectRecords).toEqual([record(1), record(2)]);
    }),
  );

  effectIt.effect("keeps two concurrent appends", () =>
    Effect.gen(function* () {
      yield* Effect.all([appendReconnectRecord(record(1)), appendReconnectRecord(record(2))], {
        concurrency: "unbounded",
      });

      expect(yield* readReconnectRecords).toHaveLength(2);
    }),
  );

  effectIt.effect("caps the log at the 200 newest records", () =>
    Effect.gen(function* () {
      for (let index = 0; index < 205; index += 1) {
        yield* appendReconnectRecord(record(index));
      }

      const records = yield* readReconnectRecords;
      expect(records).toHaveLength(200);
      expect(records[0]?.environmentId).toBe("environment-5");
      expect(records[199]?.environmentId).toBe("environment-204");
    }),
  );

  effectIt.effect("reads a corrupt file as no records", () =>
    Effect.gen(function* () {
      files.set(LOG_URI, "{not json");

      expect(yield* readReconnectRecords).toEqual([]);
    }),
  );

  it("formats one JSON object per line, newest last", () => {
    expect(formatReconnectRecords([record(1), record(2)])).toBe(
      `${JSON.stringify(record(1))}\n${JSON.stringify(record(2))}`,
    );
    expect(formatReconnectRecords([])).toBe("");
  });
});
