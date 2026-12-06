import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const BINARY_NAME = "snw-relay-quic";

/** The sidecar builds for unix hosts on the two architectures that ship it. */
const relayQuicSupported = (platform: NodeJS.Platform, architecture: NodeJS.Architecture) =>
  (platform === "darwin" || platform === "linux") &&
  (architecture === "arm64" || architecture === "x64");

/**
 * Where the sidecar may live, most specific first: an explicit override, beside the packaged
 * executable (CLI archive, then desktop app resources), then a local cargo build.
 */
const relayQuicCandidates = (input: {
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly executablePath: string;
  readonly moduleDirectory: string;
  readonly environment: NodeJS.ProcessEnv;
}): ReadonlyArray<string> => {
  const { path } = input;
  const beside = path.dirname(input.executablePath);
  const resources =
    input.platform === "darwin"
      ? path.join(beside, "..", "Resources")
      : path.join(beside, "resources");
  const sources = ["../../../..", "../../.."].flatMap((up) =>
    ["release", "debug"].map((profile) =>
      path.resolve(input.moduleDirectory, up, "native/relay-quic/target", profile, BINARY_NAME),
    ),
  );
  return [
    ...(input.environment.SNW_RELAY_QUIC_PATH ? [input.environment.SNW_RELAY_QUIC_PATH] : []),
    path.join(beside, "relay-quic", BINARY_NAME),
    path.join(resources, "relay-quic", BINARY_NAME),
    ...sources,
  ];
};

/** The sidecar's path, or none when this platform has no build or none is installed. */
export const resolveRelayQuicBinary = Effect.fn("VpsRelay.resolveRelayQuicBinary")(function* () {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  if (!relayQuicSupported(platform, architecture)) return Option.none<string>();
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const candidates = relayQuicCandidates({
    path,
    platform,
    executablePath: yield* HostProcess.ExecutablePath,
    moduleDirectory: import.meta.dirname,
    environment: yield* HostProcess.Environment,
  });
  for (const candidate of candidates) {
    const usable = yield* fileSystem.stat(candidate).pipe(
      Effect.map((stat) => stat.type === "File" && (stat.mode & 0o111) !== 0),
      Effect.orElseSucceed(() => false),
    );
    if (usable) return Option.some(candidate);
  }
  return Option.none<string>();
});
