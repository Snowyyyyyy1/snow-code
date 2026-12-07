// Target resolution, SHA256SUMS merging, and dynamic release notes for Snow Code releases.
// Shared by .github/workflows/snow-release.yml (zero-dep) and scripts/snow-native-release.ts.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const VALID_RELEASE_TARGETS = Object.freeze(["all", "desktop-cli", "mobile", "ios", "android"]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SHA256SUM_LINE_RE = /^([0-9a-f]{64}) [ *](.+)$/i;

function parseBooleanInput(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "" || normalized === "false" || normalized === "0") return false;
    if (normalized === "true" || normalized === "1") return true;
    throw new Error(`Invalid boolean value '${value}'.`);
  }
  return false;
}

function resolveReleaseTargets({
  eventName = "workflow_dispatch",
  targets = "all",
  skipMobile = false,
} = {}) {
  if (eventName === "push") {
    return {
      targets: "all",
      buildDesktopCli: true,
      buildAndroid: true,
      buildIos: true,
    };
  }

  const normalizedTargets =
    typeof targets === "string" && targets.trim() !== "" ? targets.trim() : "all";
  if (!VALID_RELEASE_TARGETS.includes(normalizedTargets)) {
    throw new Error(
      `Unsupported release targets '${normalizedTargets}'. Expected one of: ${VALID_RELEASE_TARGETS.join(", ")}.`,
    );
  }

  const skipMobileFlag = parseBooleanInput(skipMobile);
  let buildDesktopCli = normalizedTargets === "all" || normalizedTargets === "desktop-cli";
  let buildAndroid =
    normalizedTargets === "all" ||
    normalizedTargets === "mobile" ||
    normalizedTargets === "android";
  let buildIos =
    normalizedTargets === "all" || normalizedTargets === "mobile" || normalizedTargets === "ios";

  if (skipMobileFlag) {
    buildAndroid = false;
    buildIos = false;
  }

  if (!buildDesktopCli && !buildAndroid && !buildIos) {
    throw new Error(
      `No release targets selected: targets='${normalizedTargets}' conflicts with skip_mobile=true.`,
    );
  }

  return {
    targets: normalizedTargets,
    buildDesktopCli,
    buildAndroid,
    buildIos,
  };
}

function normalizeAssetFilename(filename) {
  const trimmed = String(filename).trim();
  if (trimmed === "" || trimmed.includes("/") || trimmed.includes("\\")) {
    throw new Error(`Invalid release asset filename '${filename}'.`);
  }
  if (trimmed === "SHA256SUMS") {
    throw new Error("SHA256SUMS must not be listed inside itself.");
  }
  return trimmed;
}

function parseSha256Sums(text) {
  const entries = new Map();
  if (!text) return entries;
  const lines = String(text).split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "") continue;
    const match = SHA256SUM_LINE_RE.exec(line);
    if (!match) {
      throw new Error(`Malformed SHA256SUMS line: '${rawLine}'.`);
    }
    const sha256 = match[1].toLowerCase();
    const filename = normalizeAssetFilename(match[2]);
    entries.set(filename, sha256);
  }
  return entries;
}

function formatSha256Sums(entries) {
  const sortedNames = Array.from(entries.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sortedNames.length === 0) return "";
  return `${sortedNames.map((name) => `${entries.get(name)}  ${name}`).join("\n")}\n`;
}

function mergeSha256Sums(existingText, updates) {
  const merged = parseSha256Sums(existingText);
  const items = Array.isArray(updates)
    ? updates
    : Object.entries(updates).map(([filename, sha256]) => ({ filename, sha256 }));

  for (const item of items) {
    const filename = normalizeAssetFilename(item.filename);
    const sha256 = String(item.sha256).trim().toLowerCase();
    if (!SHA256_HEX_RE.test(sha256)) {
      throw new Error(`Invalid SHA-256 digest '${item.sha256}' for '${filename}'.`);
    }
    merged.set(filename, sha256);
  }

  return formatSha256Sums(merged);
}

function renderReleaseNotes({ tag, sha, assetNames, macosSigned = false, macosNotarized = false }) {
  const names = Array.from(
    new Set(assetNames.filter((name) => name && name !== "SHA256SUMS")),
  ).sort();
  const dmg = names.find((name) => name.endsWith(".dmg"));
  const apk = names.find((name) => name.endsWith(".apk"));
  const ipa = names.find((name) => name.endsWith(".ipa"));
  const tgz = names.find((name) => name.endsWith(".tgz"));
  const hasRelayQuic = names.some((name) => name.startsWith("snw-relay-quic-linux-"));
  const hasCliArchive = names.some((name) => name.endsWith(".tar.gz"));

  const rows = [];
  if (dmg) {
    const dmgInstallNote = macosSigned
      ? macosNotarized
        ? "macOS on Apple silicon. Open the DMG and drag Snow Code to Applications. Signed with Developer ID and notarized by Apple."
        : "macOS on Apple silicon. Open the DMG and drag Snow Code to Applications. Signed with Developer ID (not notarized)."
      : 'macOS on Apple silicon. Open the DMG and drag Snow Code to Applications. The app is unsigned, so the first launch needs right-click → Open, or `xattr -dr com.apple.quarantine "/Applications/Snow Code.app"`.';
    rows.push(`| \`${dmg}\` | ${dmgInstallNote} |`);
  }
  if (apk) {
    rows.push(
      `| \`${apk}\` | Android (arm64). Allow installs from unknown sources, then open the APK. |`,
    );
  }
  if (ipa) {
    rows.push(
      `| \`${ipa}\` | iPhone. Unsigned: re-sign it with your own Apple ID or certificate (for example with Sideloadly or AltStore) before installing. |`,
    );
  }
  if (tgz) {
    rows.push(
      `| \`${tgz}\` | The \`snw\` npm launcher, not published to npm. \`npm install -g ./${tgz}\`; on first run it downloads this release's CLI archive for your platform. |`,
    );
  }
  if (hasRelayQuic) {
    rows.push(
      `| \`snw-relay-quic-linux-<arch>\` | The QUIC sidecar for a self-hosted VPS relay (x86_64, aarch64). \`infra/vps-relay/install.sh --quic\` downloads it and checks its hash; you do not install it by hand. |`,
    );
  }
  if (hasCliArchive) {
    rows.push(
      `| \`snw-<version>-<platform>.tar.gz\` | The self-contained \`snw\` CLI for darwin-arm64, linux-x64 and linux-arm64. Extract it and run \`./snw\`. |`,
    );
  }

  const signingSummary = macosSigned
    ? macosNotarized
      ? "The macOS builds (DMG and CLI) are signed and notarized, and the Android APK is signed. The iOS IPA is unsigned."
      : "The macOS builds and Android APK are signed (macOS not notarized). The iOS IPA is unsigned."
    : "Only the Android APK is signed. The macOS and iOS builds are unsigned and not notarized.";

  const shortSha = String(sha || "").slice(0, 10);
  const lines = [
    `Snow Code ${tag}, built from ${shortSha}.`,
    "",
    signingSummary,
    "",
    "| Package | Install |",
    "| --- | --- |",
    ...rows,
    "",
    "Check downloads against `SHA256SUMS`.",
  ];
  return `${lines.join("\n")}\n`;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function parseCliFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = "true";
      } else {
        flags[key] = next;
        i += 1;
      }
    }
  }
  return flags;
}

if (require.main === module) {
  const [subcommand, ...rest] = process.argv.slice(2);
  const flags = parseCliFlags(rest);

  if (subcommand === "resolve") {
    const result = resolveReleaseTargets({
      eventName: flags["event-name"] ?? process.env.EVENT_NAME ?? "workflow_dispatch",
      targets: flags.targets ?? process.env.INPUT_TARGETS ?? "all",
      skipMobile: flags["skip-mobile"] ?? process.env.INPUT_SKIP_MOBILE ?? "false",
    });
    process.stdout.write(
      [
        `targets=${result.targets}`,
        `build_desktop_cli=${result.buildDesktopCli}`,
        `build_android=${result.buildAndroid}`,
        `build_ios=${result.buildIos}`,
      ].join("\n") + "\n",
    );
  } else if (subcommand === "merge-sums") {
    const dir = flags.dir;
    const output = flags.output;
    if (!dir || !output) {
      throw new Error("merge-sums requires --dir and --output.");
    }
    const existingText =
      flags.existing && fs.existsSync(flags.existing)
        ? fs.readFileSync(flags.existing, "utf8")
        : "";
    const updates = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name === "SHA256SUMS") continue;
      updates.push({
        filename: entry.name,
        sha256: sha256File(path.join(dir, entry.name)),
      });
    }
    const merged = mergeSha256Sums(existingText, updates);
    fs.writeFileSync(output, merged, "utf8");
    process.stdout.write(merged);
  } else if (subcommand === "notes") {
    const tag = flags.tag;
    const sha = flags.sha ?? "";
    const output = flags.output;
    if (!tag || !output) {
      throw new Error("notes requires --tag and --output.");
    }
    const rawNames = flags["assets-file"]
      ? fs.readFileSync(flags["assets-file"], "utf8").split(/\r?\n/)
      : (flags.assets ?? "").split(",");
    const notes = renderReleaseNotes({
      tag,
      sha,
      assetNames: rawNames.map((name) => name.trim()).filter(Boolean),
      macosSigned: parseBooleanInput(flags["macos-signed"] ?? "false"),
      macosNotarized: parseBooleanInput(flags["macos-notarized"] ?? "false"),
    });
    fs.writeFileSync(output, notes, "utf8");
  } else {
    throw new Error(`Unknown subcommand '${subcommand ?? ""}'. Use resolve, merge-sums, or notes.`);
  }
}

module.exports = {
  VALID_RELEASE_TARGETS,
  resolveReleaseTargets,
  parseSha256Sums,
  formatSha256Sums,
  mergeSha256Sums,
  renderReleaseNotes,
};
