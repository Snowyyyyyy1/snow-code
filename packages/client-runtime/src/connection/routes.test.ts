import { EnvironmentId, type HostKeyPin } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { mFallback } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import { pullRequestRoutingConnectionKey } from "./pullRequestRoutingPermissions.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./model.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRouteLabelText,
  credentialConnectionId,
  insertRoute,
  entryWithRoutes,
  mergeLearnedRoutes,
  relayEndpointOf,
  relocationCandidate,
  routeHostKeyPin,
  routeHttpBaseUrl,
  isDirectUploadConnection,
  routeKeepsItsHost,
  routesAfterRemoving,
  sendsTokenInClear,
  upsertRoute,
  usableRoutes,
} from "./routes.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

function direct(id: string, httpBaseUrl: string): ConnectionRoute {
  return {
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Desk",
      connectionId: id,
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: id,
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
  };
}

const RELAY: ConnectionRoute = {
  target: new RelayConnectionTarget({ environmentId: ENVIRONMENT_ID, label: "Desk" }),
  profile: Option.none(),
};
const LAN = direct("lan", "http://192.168.1.10:3773/");
const TAILNET = direct("tailnet", "https://desk.tail1234.ts.net/");
const PUBLIC = direct("public", "https://desk.example.com/");

function learned(id: string, httpBaseUrl: string): ConnectionRoute {
  const route = direct(id, httpBaseUrl);
  const profile = Option.getOrThrow(route.profile) as BearerConnectionProfile;
  return {
    target: route.target,
    profile: Option.some(new BearerConnectionProfile({ ...profile, learned: true })),
  };
}

describe("connection routes", () => {
  it("knows which addresses reach the same machine on every network", () => {
    const tailnetIp = direct("ts-ip", "http://100.101.102.103:3773/");
    const profile = Option.getOrThrow(tailnetIp.profile) as BearerConnectionProfile;
    const marked = {
      target: tailnetIp.target,
      profile: Option.some(new BearerConnectionProfile({ ...profile, network: "tailscale" })),
    };
    expect(routeKeepsItsHost(PUBLIC)).toBe(true);
    expect(routeKeepsItsHost(direct("ts-tls", "https://desk.tail1234.ts.net/"))).toBe(true);
    expect(routeKeepsItsHost(direct("lo", "http://127.0.0.1:3773/"))).toBe(true);
    // With Tailscale down, a plain http tailnet address can reach another host:
    // carrier networks use 100.64.0.0/10 too, and nothing proves who answers.
    expect(routeKeepsItsHost(direct("ts", "http://desk.tail1234.ts.net:3773/"))).toBe(false);
    expect(routeKeepsItsHost(marked)).toBe(false);
    expect(routeKeepsItsHost(tailnetIp)).toBe(false);
    expect(routeKeepsItsHost(LAN)).toBe(false);
    expect(routeKeepsItsHost(direct("http", "http://desk.example.com/"))).toBe(false);
    expect(routeKeepsItsHost(RELAY)).toBe(false);
  });

  it("takes large uploads only on loopback and Tailscale routes it reaches itself", () => {
    const connection = (route: ConnectionRoute, httpBaseUrl: string) => ({
      target: route.target,
      httpBaseUrl,
    });
    const direct = (httpBaseUrl: string) => isDirectUploadConnection(connection(LAN, httpBaseUrl));
    expect(direct("http://127.0.0.1:3773/")).toBe(true);
    expect(direct("https://desk.tail1234.ts.net/")).toBe(true);
    expect(direct("http://100.101.102.103:3773/")).toBe(true);
    expect(direct("http://192.168.1.10:3773/")).toBe(false);
    expect(direct("https://desk.example.com/")).toBe(false);
    // A short MagicDNS name also resolves on a LAN, so only the server's view of the peer counts.
    expect(direct("http://desk:3773/")).toBe(false);
    expect(isDirectUploadConnection(connection(LAN, "http://desk:3773/"), true)).toBe(true);
    // A relay's address says nothing about the path the bytes take.
    expect(isDirectUploadConnection(connection(RELAY, "http://127.0.0.1:3773/"), true)).toBe(false);
    expect(isDirectUploadConnection(null)).toBe(false);
  });

  it("translates the Tailscale HTTPS label", () => {
    const resolve: M = (encodedMsg, options) => {
      const english = mFallback(encodedMsg, options);
      return `[${english}]` as typeof english;
    };
    expect(connectionRouteLabelText(TAILNET, resolve)).toBe("[Tailscale HTTPS]");
    expect(
      connectionRouteLabelText(direct("ts", "http://desk.tail1234.ts.net:3773/"), resolve),
    ).toBe("Tailscale");
  });

  it("places a new route after faster kinds and ahead of T3 Connect", () => {
    expect(insertRoute([RELAY], LAN)).toEqual([LAN, RELAY]);
    expect(insertRoute([LAN, RELAY], TAILNET)).toEqual([LAN, TAILNET, RELAY]);
    expect(insertRoute([TAILNET], LAN)).toEqual([LAN, TAILNET]);
    expect(insertRoute([LAN, TAILNET], RELAY)).toEqual([LAN, TAILNET, RELAY]);
  });

  it("puts a newly paired route ahead of saved routes of the same kind", () => {
    const pasted = direct("lan-2", "http://192.168.1.11:3773/");
    expect(upsertRoute([LAN, TAILNET], pasted)).toEqual([pasted, LAN, TAILNET]);
  });
});

describe("learned routes", () => {
  const relayOnly: ConnectionCatalogEntry = {
    target: RELAY.target,
    profile: RELAY.profile,
    enabled: true,
  };
  const ids = (routes: ReadonlyArray<ConnectionRoute> | null) =>
    routes?.map((route) => connectionRouteId(route.target)) ?? null;
  const profileOf = (route: ConnectionRoute) => Option.getOrThrow(route.profile);

  it("learns a LAN address over T3 Connect, ahead of it, using the T3 Connect credential", () => {
    const routes = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
      canPinHostKeys: false,
    });
    expect(ids(routes)).toEqual([`learned:${ENVIRONMENT_ID}:http://192.168.1.10:3773`, "relay"]);
    expect(profileOf(routes![0]!)).toMatchObject({
      learned: true,
      authorization: "t3-connect",
      wsBaseUrl: "ws://192.168.1.10:3773/",
    });
  });

  it("replaces a learned LAN address when the server reports a new one", () => {
    const first = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
      canPinHostKeys: false,
    })!;
    const entry: ConnectionCatalogEntry = {
      ...relayOnly,
      target: first[0]!.target,
      profile: first[0]!.profile,
      alternateRoutes: first.slice(1),
    };
    const moved = mergeLearnedRoutes({
      entry,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://10.0.0.42:3773/" }],
      allowInsecure: true,
      canPinHostKeys: false,
    });
    expect(ids(moved)).toEqual([`learned:${ENVIRONMENT_ID}:http://10.0.0.42:3773`, "relay"]);
  });

  it("marks a plain http route as Tailscale only when its host belongs to a tailnet", () => {
    const networks = (routes: ReadonlyArray<ConnectionRoute> | null, fallback: ConnectionRoute) =>
      (routes ?? [fallback]).map((route) => {
        const profile = Option.getOrNull(route.profile);
        return profile?._tag === "BearerConnectionProfile" ? profile.network : undefined;
      });
    const entryFor = (route: ConnectionRoute): ConnectionCatalogEntry => ({
      target: route.target,
      profile: route.profile,
      alternateRoutes: [RELAY],
      enabled: true,
    });
    const reportAs = (route: ConnectionRoute, httpBaseUrl: string) =>
      mergeLearnedRoutes({
        entry: entryFor(route),
        activeRoute: RELAY,
        reported: [{ kind: "tailnet", httpBaseUrl }],
        allowInsecure: true,
        canPinHostKeys: false,
      });

    // A host that claims `tailnet` for a LAN address does not make that address an authenticated tunnel.
    expect(networks(reportAs(LAN, "http://192.168.1.10:3773/"), LAN)).not.toContain("tailscale");
    expect(networks(reportAs(LAN, "http://192.168.1.10:3773/"), LAN)[0]).toBeUndefined();
    // Nor does it make an address of its own choosing a learned tailnet route.
    const learned = reportAs(LAN, "http://203.0.113.9:3773/") ?? [];
    expect(learned.flatMap((route) => networks([route], route))).not.toContain("tailscale");

    const tailnetRoute = direct("tailnet", "http://100.101.102.103:3773/");
    expect(
      networks(reportAs(tailnetRoute, "http://100.101.102.103:3773/"), tailnetRoute),
    ).toContain("tailscale");
  });

  it("leaves user routes alone and does not learn an address already saved", () => {
    const entry: ConnectionCatalogEntry = {
      target: LAN.target,
      profile: LAN.profile,
      alternateRoutes: [RELAY],
      enabled: true,
    };
    expect(
      mergeLearnedRoutes({
        entry,
        activeRoute: RELAY,
        reported: [{ httpBaseUrl: "http://192.168.1.10:3773" }],
        allowInsecure: true,
        canPinHostKeys: false,
      }),
    ).toBeNull();
    expect(
      mergeLearnedRoutes({
        entry,
        activeRoute: RELAY,
        reported: [],
        allowInsecure: true,
        canPinHostKeys: false,
      }),
    ).toBeNull();
  });

  it("borrows the paired token when learned over a bearer route", () => {
    const entry: ConnectionCatalogEntry = {
      ...relayOnly,
      target: LAN.target,
      profile: LAN.profile,
    };
    const routes = mergeLearnedRoutes({
      entry,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/" }],
      allowInsecure: true,
      canPinHostKeys: false,
    })!;
    const learned = routes.find((route) => connectionRouteKind(route) === "tailnet")!;
    expect(profileOf(learned)).not.toHaveProperty("authorization");
    expect(credentialConnectionId(connectionRouteId(learned.target))).toBe("lan");
  });

  it("keeps a token paired over HTTPS off plain HTTP addresses outside the tailnet", () => {
    const entry = entryWithRoutes(relayOnly, [PUBLIC, RELAY]);
    const routes = mergeLearnedRoutes({
      entry,
      activeRoute: PUBLIC,
      reported: [
        { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
        { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
        { kind: "tailnet", httpBaseUrl: "https://desk.tail1234.ts.net/" },
      ],
      allowInsecure: true,
      canPinHostKeys: false,
    });
    expect(ids(routes)).toEqual([
      `learned:${ENVIRONMENT_ID}:http://100.101.102.103:3773@public`,
      `learned:${ENVIRONMENT_ID}:https://desk.tail1234.ts.net@public`,
      "public",
      "relay",
    ]);
  });

  it("drops a stale plain HTTP route borrowing an HTTPS-paired token while another route is active", () => {
    const lanOrigin = "http://10.0.0.42:3773";
    const stale = learned(`learned:${ENVIRONMENT_ID}:${lanOrigin}@public`, `${lanOrigin}/`);
    const entry = entryWithRoutes(relayOnly, [stale, PUBLIC, RELAY]);
    expect(sendsTokenInClear([stale, PUBLIC, RELAY], stale)).toBe(true);
    expect(ids(usableRoutes(entry))).toEqual(["public", "relay"]);
    const routes = mergeLearnedRoutes({
      entry,
      activeRoute: RELAY,
      reported: [{ kind: "lan", httpBaseUrl: `${lanOrigin}/` }],
      allowInsecure: true,
      canPinHostKeys: false,
    });
    // The stale route is gone; the address is learned again with T3 Connect's credential.
    expect(ids(routes)).toEqual([`learned:${ENVIRONMENT_ID}:${lanOrigin}`, "public", "relay"]);
    expect(profileOf(routes![0]!)).toMatchObject({ authorization: "t3-connect" });
  });

  it("learns plain HTTP LAN addresses over a token paired over plain HTTP", () => {
    const entry = entryWithRoutes(relayOnly, [LAN, RELAY]);
    const routes = mergeLearnedRoutes({
      entry,
      activeRoute: LAN,
      reported: [{ kind: "lan", httpBaseUrl: "http://10.0.0.42:3773/" }],
      allowInsecure: true,
      canPinHostKeys: false,
    });
    expect(ids(routes)).toEqual([
      "lan",
      `learned:${ENVIRONMENT_ID}:http://10.0.0.42:3773@lan`,
      "relay",
    ]);
  });

  it("skips plain HTTP from an HTTPS page and never learns loopback", () => {
    expect(
      mergeLearnedRoutes({
        entry: relayOnly,
        activeRoute: RELAY,
        reported: [
          { httpBaseUrl: "http://192.168.1.10:3773/" },
          { httpBaseUrl: "http://127.0.0.1:3773/" },
        ],
        allowInsecure: false,
        canPinHostKeys: false,
      }),
    ).toBeNull();
  });

  it("removes learned routes along with the route whose credential they borrow", () => {
    const overRelay = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
      canPinHostKeys: false,
    })!;
    expect(routesAfterRemoving(overRelay, "relay")).toEqual([]);

    const paired: ConnectionCatalogEntry = {
      ...relayOnly,
      target: LAN.target,
      profile: LAN.profile,
      alternateRoutes: [RELAY],
    };
    const overLan = mergeLearnedRoutes({
      entry: paired,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/" }],
      allowInsecure: true,
      canPinHostKeys: false,
    })!;
    expect(ids(routesAfterRemoving(overLan, "lan"))).toEqual(["relay"]);
    expect(ids(routesAfterRemoving(overLan, "relay"))).toHaveLength(2);
  });

  it("keeps pull request routing trust when a route is learned", () => {
    const learned = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
      canPinHostKeys: false,
    })!;
    const withLearned: ConnectionCatalogEntry = {
      ...relayOnly,
      target: learned[0]!.target,
      profile: learned[0]!.profile,
      alternateRoutes: learned.slice(1),
    };
    expect(pullRequestRoutingConnectionKey(withLearned)).toBe(
      pullRequestRoutingConnectionKey(relayOnly),
    );
  });

  it("keeps the T3 Connect credential when learning over a learned T3 Connect route", () => {
    const first = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
      canPinHostKeys: false,
    })!;
    const learnedLan = first[0]!;
    const entry: ConnectionCatalogEntry = {
      ...relayOnly,
      target: learnedLan.target,
      profile: learnedLan.profile,
      alternateRoutes: first.slice(1),
    };
    const next = mergeLearnedRoutes({
      entry,
      activeRoute: learnedLan,
      reported: [
        { httpBaseUrl: "http://192.168.1.10:3773/" },
        { httpBaseUrl: "https://desk.tail1234.ts.net/" },
      ],
      allowInsecure: true,
      canPinHostKeys: false,
    })!;
    for (const route of next.filter((candidate) => connectionRouteKind(candidate) !== "relay")) {
      expect(profileOf(route)).toMatchObject({ authorization: "t3-connect" });
      expect(connectionRouteId(route.target)).not.toContain("@");
    }
  });
});

describe("pinned LAN routes", () => {
  const PIN = `sha256/${"A".repeat(43)}` as HostKeyPin;
  const OTHER_PIN = `sha256/${"B".repeat(43)}` as HostKeyPin;
  const pinned = (id: string, httpBaseUrl: string, hostKeyPin: HostKeyPin): ConnectionRoute => {
    const route = direct(id, httpBaseUrl);
    const profile = Option.getOrThrow(route.profile) as BearerConnectionProfile;
    return {
      target: route.target,
      profile: Option.some(new BearerConnectionProfile({ ...profile, hostKeyPin })),
    };
  };
  // Paired through the VPS relay: an https name and the host key learned at pairing.
  const VPS_RELAY = pinned("vps", "https://mini.relay.example.com/", PIN);
  const vpsOnly: ConnectionCatalogEntry = {
    target: VPS_RELAY.target,
    profile: VPS_RELAY.profile,
    enabled: true,
  };
  const REPORTED = [
    { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
    { kind: "lan", httpBaseUrl: "https://192.168.1.10:3774/", hostKeyPin: PIN },
  ] as const;
  const ids = (routes: ReadonlyArray<ConnectionRoute> | null) =>
    routes?.map((route) => connectionRouteId(route.target)) ?? null;

  it("learns the pinned https address ahead of the relay and still refuses plain http", () => {
    const routes = mergeLearnedRoutes({
      entry: vpsOnly,
      activeRoute: VPS_RELAY,
      reported: REPORTED,
      allowInsecure: true,
      canPinHostKeys: true,
    })!;

    expect(ids(routes)).toEqual([`learned:${ENVIRONMENT_ID}:https://192.168.1.10:3774@vps`, "vps"]);
    expect(connectionRouteKind(routes[0]!)).toBe("lan");
    expect(routeHostKeyPin(routes[0]!)).toBe(PIN);
    expect(sendsTokenInClear(routes, routes[0]!)).toBe(false);
  });

  it("skips pinned addresses on a device that cannot check a host key", () => {
    expect(
      mergeLearnedRoutes({
        entry: vpsOnly,
        activeRoute: VPS_RELAY,
        reported: REPORTED,
        allowInsecure: true,
        canPinHostKeys: false,
      }),
    ).toBeNull();
  });

  it("skips an address that names a key other than the one the session was pinned to", () => {
    expect(
      mergeLearnedRoutes({
        entry: vpsOnly,
        activeRoute: VPS_RELAY,
        reported: [
          { kind: "lan", httpBaseUrl: "https://192.168.1.10:3774/", hostKeyPin: OTHER_PIN },
        ],
        allowInsecure: true,
        canPinHostKeys: true,
      }),
    ).toBeNull();
  });

  it("keeps one route per address and learns only a key the user paired", () => {
    const first = mergeLearnedRoutes({
      entry: vpsOnly,
      activeRoute: VPS_RELAY,
      reported: [...REPORTED, REPORTED[1]],
      allowInsecure: true,
      canPinHostKeys: true,
    })!;
    const entry = entryWithRoutes(vpsOnly, first);
    expect(first).toHaveLength(2);
    expect(
      mergeLearnedRoutes({
        entry,
        activeRoute: VPS_RELAY,
        reported: REPORTED,
        allowInsecure: true,
        canPinHostKeys: true,
      }),
    ).toBeNull();

    // A session with no pin of its own still answers to the key the user paired with the relay.
    const plainLan = direct("lan", "http://192.168.1.10:3773/");
    const rekeyed = (hostKeyPin: HostKeyPin) =>
      mergeLearnedRoutes({
        entry: entryWithRoutes(vpsOnly, [plainLan, VPS_RELAY]),
        activeRoute: plainLan,
        reported: [{ kind: "lan", httpBaseUrl: "https://192.168.1.10:3774/", hostKeyPin }],
        allowInsecure: true,
        canPinHostKeys: true,
      });
    const pinOf = (routes: ReadonlyArray<ConnectionRoute> | null) => {
      const lan = routes?.find((route) => routeHttpBaseUrl(route) === "https://192.168.1.10:3774/");
      return lan === undefined ? undefined : routeHostKeyPin(lan);
    };
    expect(pinOf(rekeyed(OTHER_PIN))).toBeUndefined();
    expect(pinOf(rekeyed(PIN))).toBe(PIN);
  });

  it("never trusts a reported key on first sight when no route of the entry is pinned", () => {
    const plainLan = direct("lan", "http://192.168.1.10:3773/");
    const routes = mergeLearnedRoutes({
      entry: { target: plainLan.target, profile: plainLan.profile, enabled: true },
      activeRoute: plainLan,
      reported: [
        { kind: "lan", httpBaseUrl: "https://192.168.1.10:3774/", hostKeyPin: OTHER_PIN },
        { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
      ],
      allowInsecure: true,
      canPinHostKeys: true,
    });
    const urls = routes?.map((route) => routeHttpBaseUrl(route)) ?? [];
    expect(urls).toContain("http://100.101.102.103:3773/");
    expect(urls).not.toContain("https://192.168.1.10:3774/");
  });
});

describe("the host's relay address", () => {
  const E2EE = { version: 1, deviceKeyId: "device-key", suite: "v2-pq" } as const;
  const paired = (httpBaseUrl: string, e2ee?: typeof E2EE): ConnectionRoute => {
    const route = direct("paired", httpBaseUrl);
    const profile = Option.getOrThrow(route.profile) as BearerConnectionProfile;
    return {
      target: route.target,
      profile: Option.some(
        new BearerConnectionProfile({ ...profile, ...(e2ee === undefined ? {} : { e2ee }) }),
      ),
    };
  };
  const moved = relayEndpointOf({
    state: "connected",
    endpoint: { httpBaseUrl: "https://mini.relay.example/" },
    poolSize: 1,
  })!;
  const learnRelay = (route: ConnectionRoute) =>
    mergeLearnedRoutes({
      entry: entryWithRoutes({ target: route.target, profile: route.profile, enabled: true }, [
        route,
      ]),
      activeRoute: route,
      reported: [moved],
      allowInsecure: false,
      canPinHostKeys: true,
    });

  it("is learned with the E2EE key of the credential it borrows", () => {
    const routes = learnRelay(paired("https://mini.relay.example:28443/", E2EE))!;
    const learnedRelay = routes.find(
      (route) => routeHttpBaseUrl(route) === "https://mini.relay.example/",
    )!;
    expect(Option.getOrThrow(learnedRelay.profile)).toMatchObject({ learned: true, e2ee: E2EE });
    expect(credentialConnectionId(connectionRouteId(learnedRelay.target))).toBe("paired");
  });

  it("is never learned for a credential without an E2EE key", () => {
    // The relay's TLS vouches only for the VPS: without E2EE that would trust the VPS and its CA.
    expect(learnRelay(paired("https://mini.relay.example:28443/"))).toBeNull();
  });

  it("is absent while the relay has no address", () => {
    expect(relayEndpointOf(undefined)).toBeUndefined();
    expect(relayEndpointOf({ state: "failed", problem: "unreachable" })).toBeUndefined();
  });
});

describe("relocation candidates", () => {
  const entryOf = (...routes: ReadonlyArray<ConnectionRoute>) =>
    entryWithRoutes(
      { target: routes[0]!.target, profile: routes[0]!.profile, enabled: true },
      routes,
    );

  it("is the same name on the default port, for a paired HTTPS address with its own port", () => {
    const route = direct("old", "https://mini.relay.example:28443/");
    expect(relocationCandidate(entryOf(route), route)).toBe("https://mini.relay.example/");
  });

  it("is none for plain HTTP, the default port, learned routes, or an address already saved", () => {
    const lan = direct("lan", "http://192.168.1.10:3773/");
    const standard = direct("std", "https://mini.relay.example/");
    const old = direct("old", "https://mini.relay.example:28443/");
    const learnedOld = learned("learned", "https://mini.relay.example:28443/");
    expect(relocationCandidate(entryOf(lan), lan)).toBeNull();
    expect(relocationCandidate(entryOf(standard), standard)).toBeNull();
    expect(relocationCandidate(entryOf(learnedOld), learnedOld)).toBeNull();
    expect(relocationCandidate(entryOf(old, standard), old)).toBeNull();
  });
});
