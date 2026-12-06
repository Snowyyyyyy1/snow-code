import { expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({ lost: "https://mini.example.com" }));
vi.mock("../../platform/native.ts", () => ({
  t3Platform: () => ({
    trustHostKey: async () => ({
      forwarderOrigin: "http://127.0.0.1:41234",
      token: "launch-token",
      mismatch: false,
    }),
    isHostKeyPinned: (origin: string) =>
      origin === "https://192.168.1.10:3774" || origin === native.lost,
    hostKeyMismatch: () => false,
    hostKeyForwarder: (origin: string) =>
      origin === native.lost
        ? undefined
        : { forwarderOrigin: "http://127.0.0.1:41234", token: "launch-token", mismatch: false },
  }),
}));

import { trustPinnedHost } from "../../platform/hostKeyTransport.ts";
import { pinnedPreviewPdfUrl } from "./previewPdf.ts";

it("opens a pinned host's PDF through its forwarder and never without one", async () => {
  await trustPinnedHost("https://192.168.1.10:3774/", `sha256/${"a".repeat(43)}`);
  const pdf = "https://192.168.1.10:3774/api/assets/signed/a.pdf?sig=1";

  expect(pinnedPreviewPdfUrl(pdf, "https://192.168.1.10:3774/")).toBe(
    "http://127.0.0.1:41234/launch-token/api/assets/signed/a.pdf?sig=1",
  );
  expect(
    pinnedPreviewPdfUrl("https://relay.example.com/api/assets/a.pdf", "https://relay.example.com/"),
  ).toBe("https://relay.example.com/api/assets/a.pdf");
  expect(
    pinnedPreviewPdfUrl("https://other.example/api/assets/a.pdf", "https://192.168.1.10:3774/"),
  ).toBeNull();

  // A pin that outlived a JS reload has no forwarder until the next trust.
  expect(
    pinnedPreviewPdfUrl("https://mini.example.com/api/assets/a.pdf", "https://mini.example.com/"),
  ).toBeNull();
});
