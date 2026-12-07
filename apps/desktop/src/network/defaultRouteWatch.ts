import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export type Interfaces = Readonly<
  Record<
    string,
    | ReadonlyArray<{
        readonly address: string;
        readonly family: string;
        readonly internal: boolean;
      }>
    | undefined
  >
>;

/** One default route: the interface it leaves through and the gateway, when it names one. */
export interface DefaultRoute {
  readonly interfaceName: string;
  readonly gateway: string | null;
}

/** The interface list is read this often; it is cheap, unlike the route table. */
const POLL_INTERVAL = Duration.seconds(2);
/** A change waits this long, so the steps of one switch (address gone, new address) arrive as one. */
const SETTLE_DELAY = Duration.seconds(1);

const LINK_LOCAL_IPV4 = /^169\.254\./;
// AirDrop and low-latency WLAN interfaces come and go often and never carry a default route.
const IGNORED_INTERFACE = /^(awdl|llw)\d*$/;

const ipv4Addresses = (interfaces: Interfaces, name: string): ReadonlyArray<string> =>
  (interfaces[name] ?? [])
    .filter(
      (address) =>
        address.family === "IPv4" && !address.internal && !LINK_LOCAL_IPV4.test(address.address),
    )
    .map((address) => address.address)
    .sort();

/**
 * Every usable IPv4 address, as one string. It changes before the route table does, so it decides
 * when the table is read. IPv6 is left out: macOS rotates temporary addresses on its own, and Node
 * cannot tell them from stable ones.
 */
export const addressKey = (interfaces: Interfaces): string =>
  Object.keys(interfaces)
    .filter((name) => !IGNORED_INTERFACE.test(name))
    .flatMap((name) => ipv4Addresses(interfaces, name).map((address) => `${name} ${address}`))
    .sort()
    .join(",");

/**
 * The client's network path: each default route with its gateway and its interface's addresses.
 * Every default route counts, not only the first. With a TUN proxy or VPN on, the first one is the
 * tunnel, which keeps its address while the Wi-Fi under it changes; the Wi-Fi stays a scoped
 * default route. Without a route table it falls back to every address.
 */
export const routeFingerprint = (
  interfaces: Interfaces,
  routes: ReadonlyArray<DefaultRoute> | null,
): string =>
  routes === null || routes.length === 0
    ? addressKey(interfaces)
    : routes
        .map(
          (route) =>
            `${route.interfaceName}>${route.gateway ?? ""}=${ipv4Addresses(interfaces, route.interfaceName).join("+")}`,
        )
        .sort()
        .join(",");

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Reads `netstat -rn -f inet` (macOS) or `ip -4 route show default` (Linux). */
export const parseDefaultRoutes = (
  platform: NodeJS.Platform,
  output: string,
): ReadonlyArray<DefaultRoute> => {
  const routes: Array<DefaultRoute> = [];
  for (const line of output.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (platform === "darwin") {
      // default  172.20.10.1  UGScIg  en0
      if (fields[0] !== "default" || fields.length < 4) continue;
      const gateway = fields[1]!;
      routes.push({ interfaceName: fields[3]!, gateway: IPV4.test(gateway) ? gateway : null });
    } else if (platform === "linux") {
      // default via 192.168.1.1 dev wlan0 proto dhcp metric 600
      if (fields[0] !== "default") continue;
      const dev = fields.indexOf("dev");
      const via = fields.indexOf("via");
      if (dev < 0 || fields[dev + 1] === undefined) continue;
      routes.push({
        interfaceName: fields[dev + 1]!,
        gateway: via >= 0 ? (fields[via + 1] ?? null) : null,
      });
    }
  }
  return routes;
};

/**
 * Calls `onChange` when the network path changes: polls the address list every two seconds,
 * waits for it to settle, then compares the route fingerprint with the last one reported. The
 * route table is read only when the addresses changed.
 */
export const watchDefaultRoute = Effect.fnUntraced(function* (input: {
  readonly readInterfaces: Effect.Effect<Interfaces>;
  readonly readDefaultRoutes: Effect.Effect<ReadonlyArray<DefaultRoute> | null>;
  readonly onChange: Effect.Effect<void>;
}) {
  let addresses = addressKey(yield* input.readInterfaces);
  let reported = routeFingerprint(yield* input.readInterfaces, yield* input.readDefaultRoutes);
  for (;;) {
    yield* Effect.sleep(POLL_INTERVAL);
    const next = addressKey(yield* input.readInterfaces);
    if (next === addresses) continue;
    addresses = next;
    // Settled once two reads a second apart agree.
    for (;;) {
      yield* Effect.sleep(SETTLE_DELAY);
      const settled = addressKey(yield* input.readInterfaces);
      if (settled === addresses) break;
      addresses = settled;
    }
    const fingerprint = routeFingerprint(
      yield* input.readInterfaces,
      yield* input.readDefaultRoutes,
    );
    if (fingerprint === reported) continue;
    reported = fingerprint;
    yield* input.onChange;
  }
});
