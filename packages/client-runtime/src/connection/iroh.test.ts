import { EnvironmentId, type IrohDirectStatus, IrohNodeId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { BearerConnectionProfile, type ConnectionRoute } from "./catalog.ts";
import { mergeIrohRoute } from "./iroh.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./model.ts";
import { connectionRouteId, connectionRouteKind, routesAfterRemoving } from "./routes.ts";

const environmentId = EnvironmentId.make("environment-1");
const label = "Host";

const bearerRoute = (
  connectionId: string,
  httpBaseUrl: string,
  authorization?: "t3-connect",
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
    // An unchanged report changes nothing; a new node id replaces the route.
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
