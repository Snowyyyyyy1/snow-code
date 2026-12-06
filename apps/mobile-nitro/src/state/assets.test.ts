import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../platform/native.ts", () => ({
  t3Platform: () => ({
    trustHostKey: async () => ({
      forwarderOrigin: "http://127.0.0.1:41234",
      token: "launch-token",
      mismatch: false,
    }),
    isHostKeyPinned: (origin: string) => origin === "https://192.168.1.10:3774",
    hostKeyMismatch: () => false,
    hostKeyForwarder: () => ({
      forwarderOrigin: "http://127.0.0.1:41234",
      token: "launch-token",
      mismatch: false,
    }),
  }),
}));
vi.mock("../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("./server.ts", () => ({
  environmentSession: { preparedConnectionValueAtom: (id: string) => id },
}));
vi.mock("./registry.ts", () => ({
  appAtomRegistry: {
    get: (id: string) =>
      Option.some({
        httpBaseUrl: id === "pinned" ? "https://192.168.1.10:3774/" : "https://relay.example.com/",
      }),
  },
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  executeAtomQuery: async () =>
    AsyncResult.success({ relativeUrl: "/api/assets/a?sig=1", expiresAt: 0 }),
}));
vi.mock("@t3tools/client-runtime/state/assets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/assets")>()),
  createAssetEnvironmentAtoms: () => ({ createUrl: () => ({ label: ["asset url"] }) }),
  createProjectFaviconUrlAtomFamily: () => () => null,
}));

import { trustPinnedHost } from "../platform/hostKeyTransport.ts";
import { refreshAssetUrl } from "./assets.ts";

it("hands native viewers a pinned host's asset through its loopback forwarder", async () => {
  await trustPinnedHost("https://192.168.1.10:3774/", `sha256/${"a".repeat(43)}`);
  const resource = { _tag: "file", path: "a" } as never;

  expect(await refreshAssetUrl("pinned" as never, resource)).toBe(
    "http://127.0.0.1:41234/launch-token/api/assets/a?sig=1",
  );
  expect(await refreshAssetUrl("relay" as never, resource)).toBe(
    "https://relay.example.com/api/assets/a?sig=1",
  );
});
