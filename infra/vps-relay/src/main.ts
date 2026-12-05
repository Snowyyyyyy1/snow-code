// @effect-diagnostics globalDate:off - a standalone Node entry point that writes JSON log lines.
import { generateHostSecret, loadRelayConfig, sha256 } from "./config.ts";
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
  await startRelay({ ...loadRelayConfig(command), log: writeLog });
} else {
  process.stderr.write(`${USAGE}\n`);
  process.exitCode = 2;
}
