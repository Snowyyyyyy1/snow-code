import { EnvironmentId, type IrohDirectStatus, IrohNodeId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { BearerConnectionProfile, type ConnectionRoute } from "./catalog.ts";
import { irohRouteBaseUrl, mergeIrohRoute } from "./iroh.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./model.ts";
import { connectionRouteId, connectionRouteKind, routesAfterRemoving } from "./routes.ts";

const environmentId = EnvironmentId.make("environment-1");
const label = "Host";

const bearerRoute = (
  connectionId: string,
  httpBaseUrl: string,
  authorization?: "t3-connect",
  network?: "tailscale",
): ConnectionRoute => ({
  target: new BearerConnectionTarget({ environmentId, label, connectionId }),
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId,
      environmentId,
      label,
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      ...(authorization === undefined ? {} : { authorization }),
      ...(network === undefined ? {} : { network }),
    }),
  ),
});

const online = (nodeId: string): IrohDirectStatus => ({
  state: "online",
  endpoint: {
    nodeId: IrohNodeId.make(nodeId.repeat(64)),
    relays: [{ url: "https://iroh.example.com", token: "relay-token" }],
  },
  relayConnected: true,
});

describe("mergeIrohRoute", () => {
  const lan = bearerRoute("paired-lan", "http://192.168.1.20:3773/");
  const publicRoute = bearerRoute("paired-public", "https://host.example.com/");

  it("adds one direct route ahead of public routes that borrows the active route's credential", () => {
    const routes = mergeIrohRoute({
      routes: [lan, publicRoute],
      activeRoute: publicRoute,
      status: online("a"),
    });

    expect(routes?.map((route) => connectionRouteKind(route))).toEqual(["lan", "p2p", "public"]);
    const iroh = routes![1]!;
    expect(connectionRouteId(iroh.target)).toBe("iroh:environment-1@paired-public");
    // The route goes with the credential it borrows.
    expect(routesAfterRemoving(routes!, "paired-public").map((route) => route.target)).toEqual([
      lan.target,
    ]);
    // An unchanged report changes nothing; another authenticated channel may move the pin.
    expect(
      mergeIrohRoute({ routes: routes!, activeRoute: publicRoute, status: online("a") }),
    ).toBeNull();
    const moved = mergeIrohRoute({
      routes: routes!,
      activeRoute: publicRoute,
      status: online("b"),
    });
    expect(moved?.filter((route) => connectionRouteKind(route) === "p2p")).toHaveLength(1);
  });

  it("never lets a plain http session set, move or remove the node id pin", () => {
    const pinned = mergeIrohRoute({
      routes: [lan, publicRoute],
      activeRoute: publicRoute,
      status: online("a"),
    })!;

    expect(mergeIrohRoute({ routes: [lan], activeRoute: lan, status: online("a") })).toBeNull();
    expect(mergeIrohRoute({ routes: pinned, activeRoute: lan, status: online("b") })).toBeNull();
    expect(mergeIrohRoute({ routes: pinned, activeRoute: lan, status: undefined })).toBeNull();
  });

  it("learns over Tailscale, which authenticates the host without TLS", () => {
    const tailnet = bearerRoute(
      "paired-tailnet",
      "http://100.64.0.7:3773/",
      undefined,
      "tailscale",
    );

    const routes = mergeIrohRoute({ routes: [tailnet], activeRoute: tailnet, status: online("a") });

    expect(routes?.map((route) => connectionRouteId(route.target))).toContain(
      "iroh:environment-1@paired-tailnet",
    );
  });

  it("does not take a tailscale label on a plain http route outside the tailnet", () => {
    const relabeled = bearerRoute(
      "paired-lan",
      "http://192.168.1.20:3773/",
      undefined,
      "tailscale",
    );
    const lookalike = bearerRoute(
      "paired-evil",
      "http://tailscale.evil.example/",
      undefined,
      "tailscale",
    );

    for (const activeRoute of [relabeled, lookalike]) {
      expect(
        mergeIrohRoute({ routes: [activeRoute], activeRoute, status: online("a") }),
      ).toBeNull();
    }
    for (const host of ["http://host.tail1234.ts.net/", "http://[fd7a:115c:a1e0::1]:3773/"]) {
      const inside = bearerRoute("paired-ts", host, undefined, "tailscale");
      expect(
        mergeIrohRoute({ routes: [inside], activeRoute: inside, status: online("a") }),
      ).not.toBeNull();
    }
  });

  it("removes the direct route once the host turns direct connections off", () => {
    const routes = mergeIrohRoute({
      routes: [publicRoute],
      activeRoute: publicRoute,
      status: online("a"),
    })!;

    expect(mergeIrohRoute({ routes, activeRoute: publicRoute, status: undefined })).toEqual([
      publicRoute,
    ]);
    expect(
      mergeIrohRoute({ routes: [publicRoute], activeRoute: publicRoute, status: undefined }),
    ).toBeNull();
  });

  it("never learns a direct route over a connection with no credential of its own", () => {
    const relay: ConnectionRoute = {
      target: new RelayConnectionTarget({ environmentId, label }),
      profile: Option.none(),
    };
    const learnedOverConnect = bearerRoute(
      "learned:environment-1:https://host.example.com",
      "https://host.example.com/",
      "t3-connect",
    );

    for (const activeRoute of [relay, learnedOverConnect]) {
      expect(
        mergeIrohRoute({ routes: [activeRoute], activeRoute, status: online("a") }),
      ).toBeNull();
    }
  });
});

describe("irohRouteBaseUrl", () => {
  const route = () => {
    const merged = mergeIrohRoute({
      routes: [bearerRoute("public", "https://host.example.com")],
      activeRoute: bearerRoute("public", "https://host.example.com"),
      status: online("a"),
    });
    const iroh = merged?.find((candidate) => connectionRouteKind(candidate) === "p2p");
    if (iroh === undefined) throw new Error("expected a p2p route");
    return iroh;
  };

  it.effect("treats a transport that never answers as no route once the warm timeout passes", () =>
    Effect.gen(function* () {
      const fiber = yield* irohRouteBaseUrl(route()).pipe(
        Effect.provideService(ClientCapabilities.IrohTransport, { open: () => Effect.never }),
        Effect.forkChild,
      );
      yield* TestClock.adjust("799 millis");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 millis");
      expect(yield* Fiber.join(fiber)).toEqual(Option.none());
    }),
  );

  it.effect("has no route without a transport, as in browsers", () =>
    Effect.gen(function* () {
      expect(yield* irohRouteBaseUrl(route())).toEqual(Option.none());
    }),
  );
});
