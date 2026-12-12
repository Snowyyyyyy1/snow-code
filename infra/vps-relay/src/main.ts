// oxlint-disable effecttsgo/global-date -- a standalone Node entry point that writes JSON log lines.
import { generateHostSecret, loadRelayConfig, sha256 } from "./config.ts";
import { startQuicSidecar, type QuicTransport } from "./quicSidecar.ts";
import { startRelay, type RelayLogEvent } from "./relay.ts";

const USAGE = `Usage:
  vps-relay <config.json>        run the relay
  vps-relay secret <host-name>   make a host secret and its config entry`;

const writeLog = (event: RelayLogEvent) =>
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...event })}\n`);

const [command, argument, ...rest] = process.argv.slice(2);

if (command === "secret" && argument && rest.length === 0) {
  const secret = generateHostSecret();
  const entry = { name: argument.toLowerCase(), secretSha256: sha256(secret).toString("hex") };
  process.stdout.write(
    `Give this secret to the host, and to no one else. It is not stored anywhere:\n  ${secret}\n` +
      `Add this entry to "hosts" in the relay config:\n  ${JSON.stringify(entry)}\n`,
  );
} else if (command && command !== "secret" && argument === undefined) {
  const identity = loadRelayConfig(command);
  // QUIC is an extra path. A relay that cannot start it still serves every host over TCP.
  const quic: QuicTransport | undefined = identity.quic
    ? await startQuicSidecar({
        binary: identity.quic.binary,
        listen: { host: identity.listen.host, port: identity.quic.port },
        tls: identity.tls,
        hosts: identity.hosts,
        ...(identity.quic.congestion === undefined ? {} : { congestion: identity.quic.congestion }),
        log: writeLog,
      }).catch((error: unknown) => {
        writeLog({ ev: "quic-unavailable", error: String(error) });
        return undefined;
      })
    : undefined;
  const relay = await startRelay({
    ...identity,
    ...(quic === undefined ? {} : { quicTransport: quic }),
    log: writeLog,
  });
  // The first signal drains: hosts learn the relay is leaving and open streams get a grace period.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => void relay.drain().then(() => process.exit(0)));
  }
} else {
  process.stderr.write(`${USAGE}\n`);
  process.exitCode = 2;
}
