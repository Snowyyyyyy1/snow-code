import { expect, it } from "@effect/vitest";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import { IrohDirectEndpoint } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

const native = vi.hoisted(() => {
  const forwarders = new Map<number, { connected: boolean; stopped: boolean }>();
  let nextId = 1;
  return {
    forwarders,
    isAvailable: () => true,
    start: vi.fn(async (_config: string) => {
      const id = nextId++;
      forwarders.set(id, { connected: false, stopped: false });
      return JSON.stringify({ id, port: 40000 + id });
    }),
    warm: vi.fn((_id: number) => {}),
    state: (id: number) =>
      JSON.stringify(forwarders.get(id) ?? { connected: false, stopped: true }),
    stop: (_id: number) => {},
    systemProxy: () => null,
  };
});
vi.mock("../native/irohModule", () => ({ irohModule: native }));

import { layerIrohTransport } from "./iroh-transport";

const endpoint = Schema.decodeUnknownSync(IrohDirectEndpoint)({
  nodeId: "a".repeat(64),
  relays: [{ url: "https://relay.example" }],
});

const open = Effect.gen(function* () {
  const transport = yield* ClientCapabilities.IrohTransport;
  return yield* transport.open({ endpoint, timeoutMs: 800 });
});

const connectAfter = (id: number, ms: number) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(open);
    yield* TestClock.adjust(ms);
    native.forwarders.set(id, { connected: true, stopped: false });
    yield* TestClock.adjust(800);
    return yield* Fiber.join(fiber);
  });

it.effect(
  "answers the loopback origin once the QUIC connection is up, and none when it is late",
  () =>
    Effect.gen(function* () {
      native.start.mockClear();
      native.warm.mockClear();
      const late = yield* Effect.forkChild(open);
      yield* TestClock.adjust(800);
      expect(yield* Fiber.join(late)).toEqual(Option.none());
      expect(native.warm).toHaveBeenCalledTimes(1);

      const [id] = [...native.forwarders.keys()].slice(-1);
      expect(yield* connectAfter(id!, 200)).toEqual(Option.some(`http://127.0.0.1:${40000 + id!}`));
      expect(native.start).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(layerIrohTransport)),
);

it.effect("starts a new forwarder once the previous one stopped after idling", () =>
  Effect.gen(function* () {
    native.start.mockClear();
    const first = yield* Effect.forkChild(open);
    yield* TestClock.adjust(800);
    yield* Fiber.join(first);
    const [stopped] = [...native.forwarders.keys()].slice(-1);
    native.forwarders.set(stopped!, { connected: false, stopped: true });

    const second = yield* Effect.forkChild(open);
    yield* TestClock.adjust(800);
    yield* Fiber.join(second);
    expect(native.start).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(layerIrohTransport)),
);
