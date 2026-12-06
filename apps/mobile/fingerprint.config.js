// @ts-check
const fs = require("node:fs");
const path = require("node:path");

// Include the major version, which Expo ignores, to prevent OTAs reaching older store binaries.
const appConfig = fs.readFileSync(path.join(__dirname, "app.config.ts"), "utf8");
const version =
  process.env.T3CODE_MOBILE_VERSION ??
  appConfig.match(/^ {2}version: repoEnv\.T3CODE_MOBILE_VERSION \?\? "([^"]+)"/m)?.[1];
const majorVersion = version?.match(/^(\d+)\./)?.[1];
if (!majorVersion) {
  throw new Error("fingerprint.config.js could not read the app version from app.config.ts");
}

module.exports = {
  nativeModuleSourceType: "files",
  extraSources: [
    { type: "contents", id: "appMajorVersion", contents: majorVersion },
    // Expo skips symlinks when hashing local modules.
    {
      type: "file",
      filePath: "../../native/apple-speech/AppleSpeechEngine.swift",
      reasons: ["appleSpeech"],
    },
    // iroh-direct compiles out-of-tree into gitignored native libraries; hash its crate so FFI changes bump runtimeVersion.
    {
      type: "file",
      filePath: "../../native/iroh-direct/Cargo.toml",
      reasons: ["irohDirect"],
    },
    {
      type: "file",
      filePath: "../../native/iroh-direct/Cargo.lock",
      reasons: ["irohDirect"],
    },
    {
      type: "dir",
      filePath: "../../native/iroh-direct/src",
      reasons: ["irohDirect"],
    },
  ],
};
