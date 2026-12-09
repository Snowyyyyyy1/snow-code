import { assert, describe, it } from "vite-plus/test";

import { verifyPreloadBundle } from "./verify-preload-bundle.mjs";

const validPreload = `
  const electron = require("electron");
  const PICK_FOLDER_CHANNEL = "desktop:pick-folder";
  electron.contextBridge.exposeInMainWorld("__clerk_internal_electron_passkeys", {});
  electron.contextBridge.exposeInMainWorld("desktopBridge", {
    getClientPlatform: () => process.platform,
    getLocalEnvironmentBootstraps: () => [],
    getPathForFile: () => "",
    trustHostKeyPin: () => Promise.resolve("trusted"),
    recheckHostKeyPins: () => Promise.resolve(),
    onHostKeyPinMismatch: () => () => {},
    pickFolder: (options) => electron.ipcRenderer.invoke(PICK_FOLDER_CHANNEL, options),
  });
`;

describe("desktop preload bundle verifier", () => {
  it("rejects a required API whose exposed value is not callable", () => {
    for (const [api, implementation] of [
      ["getClientPlatform", "() => process.platform"],
      ["trustHostKeyPin", '() => Promise.resolve("trusted")'],
      ["recheckHostKeyPins", "() => Promise.resolve()"],
      ["onHostKeyPinMismatch", "() => () => {}"],
    ]) {
      assert.throws(
        () =>
          verifyPreloadBundle(
            validPreload.replace(`${api}: ${implementation},`, `${api}: undefined,`),
          ),
        new RegExp(`missing executable APIs: ${api}`),
      );
    }
  });

  it("rejects dynamic imports with comments before the opening parenthesis", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(`${validPreload}\nimport /* @vite-ignore */("unsupported-module");`),
      /dynamic import\(\)/,
    );
  });

  it("rejects unsupported require calls with comments before the opening parenthesis", () => {
    assert.throws(
      () => verifyPreloadBundle(`${validPreload}\nrequire /* @__PURE__ */ ("node:fs");`),
      /unsupported sandbox imports: node:fs/,
    );
  });
});
