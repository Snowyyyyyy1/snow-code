// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- a standalone Node entry point that writes JSON log lines and sweeps expired state.
// oxlint-disable effecttsgo/node-builtin-import -- the gateway is a plain Node program.
import * as NodeHttp from "node:http";

import { createApnsClient } from "./apnsClient.ts";
import { generateHostToken, loadGatewayConfig, sha256 } from "./config.ts";
import { createGatewayHandler, fileDeviceGroups, type GatewayLogEvent } from "./gateway.ts";
import { fileLiveActivityDeviceStore } from "./liveActivity.ts";

const LIVE_ACTIVITY_SWEEP_INTERVAL_MS = 60_000;

const USAGE = `Usage:
  push-gateway <config.json>                run the gateway
  push-gateway token <host-name> <group>    make a host token and its config entry`;

const writeLog = (event: GatewayLogEvent) =>
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...event })}\n`);

const [command, ...rest] = process.argv.slice(2);

if (command === "token" && rest.length === 2) {
  const [name, group] = rest as [string, string];
  const token = generateHostToken();
  const entry = {
    name: name.toLowerCase(),
    group: group.toLowerCase(),
    tokenSha256: sha256(token).toString("hex"),
  };
  process.stdout.write(
    `Give this token to the host, and to no one else. It is not stored anywhere:\n  ${token}\n` +
      `Add this entry to "hosts" in the gateway config:\n  ${JSON.stringify(entry)}\n`,
  );
} else if (command && command !== "token" && rest.length === 0) {
  const config = loadGatewayConfig(command);
  const apns = createApnsClient();
  const handler = createGatewayHandler({
    apnsKey: config.apnsKey,
    bundleIds: config.bundleIds,
    hosts: config.hosts,
    deviceGroups: fileDeviceGroups(config.deviceGroupsFile),
    liveActivityDevices: fileLiveActivityDeviceStore(config.liveActivityDevicesFile),
    apns,
    log: writeLog,
  });
  const server = NodeHttp.createServer(handler);
  const sweepTimer = setInterval(() => {
    handler.sweepExpired().catch((error: unknown) => {
      writeLog({ ev: "live-activity-sweep-error", error: String(error) });
    });
  }, LIVE_ACTIVITY_SWEEP_INTERVAL_MS);
  sweepTimer.unref();
  server.listen(config.listen.port, config.listen.host, () =>
    writeLog({
      ev: "listening",
      host: config.listen.host,
      port: config.listen.port,
      hosts: config.hosts.length,
    }),
  );
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      clearInterval(sweepTimer);
      apns.close();
      server.close(() => process.exit(0));
    });
  }
} else {
  process.stderr.write(`${USAGE}\n`);
  process.exitCode = 2;
}
