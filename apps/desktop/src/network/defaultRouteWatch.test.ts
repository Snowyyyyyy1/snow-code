import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import {
  addressKey,
  type DefaultRoute,
  type Interfaces,
  parseDefaultRoutes,
  routeFingerprint,
  watchDefaultRoute,
} from "./defaultRouteWatch.ts";

const v4 = (address: string) => ({ address, family: "IPv4", internal: false });
const v6 = (address: string) => ({ address, family: "IPv6", internal: false });

const hotspot: Interfaces = {
  lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  en0: [v4("172.20.10.2"), v6("fe80::1"), v6("2408:8000::a1")],
  utun4: [v4("198.18.0.1")],
  awdl0: [v6("fe80::2")],
};
const homeWifi: Interfaces = { ...hotspot, en0: [v4("192.168.1.23"), v6("fe80::1")] };

const SURGE_ON_HOTSPOT = `Routing tables

Internet:
Destination        Gateway            Flags               Netif Expire
default            link#35            UCSg                utun4
default            172.20.10.1        UGScIg                en0
127                127.0.0.1          UCS                   lo0
`;

describe("parseDefaultRoutes", () => {
  it("reads every default route from the macOS table, the tunnel's without a gateway", () => {
    assert.deepStrictEqual(parseDefaultRoutes("darwin", SURGE_ON_HOTSPOT), [
      { interfaceName: "utun4", gateway: null },
      { interfaceName: "en0", gateway: "172.20.10.1" },
    ]);
  });

  it("reads Linux default routes", () => {
    assert.deepStrictEqual(
      parseDefaultRoutes(
        "linux",
        "default via 192.168.1.1 dev wlan0 proto dhcp metric 600\ndefault dev wg0 scope link\n",
      ),
      [
        { interfaceName: "wlan0", gateway: "192.168.1.1" },
        { interfaceName: "wg0", gateway: null },
      ],
    );
  });
});

describe("routeFingerprint", () => {
  const routes = (gateway: string): ReadonlyArray<DefaultRoute> => [
    { interfaceName: "utun4", gateway: null },
    { interfaceName: "en0", gateway },
  ];

  it("changes when the Wi-Fi under a TUN proxy changes", () => {
    assert.notStrictEqual(
      routeFingerprint(hotspot, routes("172.20.10.1")),
      routeFingerprint(homeWifi, routes("192.168.1.1")),
    );
  });

  it("ignores IPv6, link-local, and interfaces off the default routes", () => {
    const rotated: Interfaces = {
      ...hotspot,
      en0: [v4("172.20.10.2"), v6("2408:8000::b2")],
      awdl0: [],
      en5: [v4("169.254.10.10")],
      bridge0: [v4("10.0.0.1")],
    };
    assert.strictEqual(
      routeFingerprint(rotated, routes("172.20.10.1")),
      routeFingerprint(hotspot, routes("172.20.10.1")),
    );
  });

  it("falls back to every address without a route table", () => {
    assert.strictEqual(routeFingerprint(hotspot, null), addressKey(hotspot));
    assert.strictEqual(addressKey(hotspot), "en0 172.20.10.2,utun4 198.18.0.1");
  });
});

describe("watchDefaultRoute", () => {
  it.effect("reports a switch once it settles, and not a change that comes back", () =>
    Effect.gen(function* () {
      const interfaces = yield* Ref.make<Interfaces>(hotspot);
      const gateway = yield* Ref.make("172.20.10.1");
      const reports = yield* Ref.make(0);
      const routeReads = yield* Ref.make(0);
      const watch = yield* watchDefaultRoute({
        readInterfaces: Ref.get(interfaces),
        readDefaultRoutes: Ref.update(routeReads, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(gateway)),
          Effect.map((current): ReadonlyArray<DefaultRoute> => [
            { interfaceName: "utun4", gateway: null },
            { interfaceName: "en0", gateway: current },
          ]),
        ),
        onChange: Ref.update(reports, (count) => count + 1),
      }).pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      // Nothing changed: the route table is not read again.
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual(yield* Ref.get(reports), 0);
      assert.strictEqual(yield* Ref.get(routeReads), 1);

      // Leaving the hotspot: the address goes first, the new one comes a moment later.
      yield* Ref.set(interfaces, { ...hotspot, en0: [] });
      yield* TestClock.adjust("2 seconds");
      yield* Ref.set(interfaces, homeWifi);
      yield* Ref.set(gateway, "192.168.1.1");
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Ref.get(reports), 0);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Ref.get(reports), 1);

      // A blip that ends where it started reports nothing.
      yield* Ref.set(interfaces, { ...homeWifi, en0: [] });
      yield* TestClock.adjust("2 seconds");
      yield* Ref.set(interfaces, homeWifi);
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(yield* Ref.get(reports), 1);

      yield* Fiber.interrupt(watch);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
