import { describe, expect, it, vi } from "vite-plus/test";

import {
  deriveNativeUpdateManifestUrl,
  evaluateMobileNativeUpdate,
  fetchMobileNativeUpdate,
  parseMobileNativeReleaseManifest,
} from "./mobileNativeUpdate.ts";

describe("mobileNativeUpdate", () => {
  describe("deriveNativeUpdateManifestUrl", () => {
    it("prefers an explicit nativeUpdateUrl over otaUrl", () => {
      expect(
        deriveNativeUpdateManifestUrl({
          nativeUpdateUrl: "https://cdn.snw.moe/mobile/latest.json",
          otaUrl: "https://ota.snw.moe/prod/manifest",
        }),
      ).toBe("https://cdn.snw.moe/mobile/latest.json");
    });

    it("derives latest.json beside the configured self-hosted OTA manifest URL", () => {
      expect(
        deriveNativeUpdateManifestUrl({
          otaUrl: "https://ota.snw.moe/prod/manifest",
        }),
      ).toBe("https://ota.snw.moe/prod/latest.json");
      expect(
        deriveNativeUpdateManifestUrl({
          otaUrl: "https://ota.snw.moe/preview/",
        }),
      ).toBe("https://ota.snw.moe/preview/latest.json");
    });

    it("returns null for Expo EAS host or unset/non-HTTP URLs", () => {
      expect(
        deriveNativeUpdateManifestUrl({
          otaUrl: "https://u.expo.dev/1234-5678",
        }),
      ).toBeNull();
      expect(deriveNativeUpdateManifestUrl({})).toBeNull();
      expect(
        deriveNativeUpdateManifestUrl({
          nativeUpdateUrl: "javascript:alert(1)",
        }),
      ).toBeNull();
    });
  });

  describe("parseMobileNativeReleaseManifest", () => {
    it("parses valid manifests and rejects invalid versions or non-HTTP download URLs", () => {
      const parsed = parseMobileNativeReleaseManifest({
        version: "0.4.0",
        runtimeVersion: "fp-new",
        minVersion: "0.3.0",
        ios: {
          url: "https://github.com/Snowyyyyyy1/snow-code/releases/latest",
          notes: "iOS notes",
        },
        android: { url: "javascript:alert(1)" },
      });
      expect(parsed).toEqual({
        version: "0.4.0",
        runtimeVersion: "fp-new",
        minVersion: "0.3.0",
        ios: {
          url: "https://github.com/Snowyyyyyy1/snow-code/releases/latest",
          notes: "iOS notes",
        },
      });

      expect(parseMobileNativeReleaseManifest({ version: "not-a-semver" })).toBeNull();
      expect(parseMobileNativeReleaseManifest({ version: "0.4.0", minVersion: "bad" })).toBeNull();
      expect(parseMobileNativeReleaseManifest(null)).toBeNull();
    });
  });

  describe("evaluateMobileNativeUpdate", () => {
    const manifest = parseMobileNativeReleaseManifest({
      version: "0.4.0",
      runtimeVersion: "fp-v2",
      minVersion: "0.3.0",
      ios: {
        url: "https://example.com/ios.ipa",
        notes: "New native modules",
      },
      android: {
        url: "https://example.com/android.apk",
        runtimeVersion: "fp-android-v3",
      },
    })!;

    it("marks updates below minVersion as required", () => {
      expect(
        evaluateMobileNativeUpdate({
          manifest,
          platform: "ios",
          currentVersion: "0.2.9 (12)",
          currentRuntimeVersion: "fp-v2",
        }),
      ).toEqual({
        status: "update-available",
        reason: "min-version",
        required: true,
        currentVersion: "0.2.9",
        latestVersion: "0.4.0",
        minVersion: "0.3.0",
        currentRuntimeVersion: "fp-v2",
        targetRuntimeVersion: "fp-v2",
        downloadUrl: "https://example.com/ios.ipa",
        notes: "New native modules",
      });
    });

    it("detects cross-fingerprint runtimeVersion mismatch even on the same version", () => {
      expect(
        evaluateMobileNativeUpdate({
          manifest,
          platform: "ios",
          currentVersion: "0.4.0",
          currentRuntimeVersion: "fp-v1",
        }),
      ).toEqual({
        status: "update-available",
        reason: "runtime-incompatible",
        required: false,
        currentVersion: "0.4.0",
        latestVersion: "0.4.0",
        minVersion: "0.3.0",
        currentRuntimeVersion: "fp-v1",
        targetRuntimeVersion: "fp-v2",
        downloadUrl: "https://example.com/ios.ipa",
        notes: "New native modules",
      });
    });

    it("prefers platform-specific runtimeVersion overrides", () => {
      expect(
        evaluateMobileNativeUpdate({
          manifest,
          platform: "android",
          currentVersion: "0.4.0",
          currentRuntimeVersion: "fp-v2",
        }),
      ).toMatchObject({
        status: "update-available",
        reason: "runtime-incompatible",
        targetRuntimeVersion: "fp-android-v3",
        downloadUrl: "https://example.com/android.apk",
      });
    });

    it("detects a newer native version when runtimeVersion is unset or matches", () => {
      expect(
        evaluateMobileNativeUpdate({
          manifest,
          platform: "ios",
          currentVersion: "0.3.5",
          currentRuntimeVersion: null,
        }),
      ).toMatchObject({
        status: "update-available",
        reason: "newer-version",
        required: false,
        latestVersion: "0.4.0",
      });
    });

    it("returns up-to-date for matching version/runtime or newer local dev builds", () => {
      expect(
        evaluateMobileNativeUpdate({
          manifest,
          platform: "ios",
          currentVersion: "0.4.0",
          currentRuntimeVersion: "fp-v2",
        }),
      ).toEqual({ status: "up-to-date", latestVersion: "0.4.0" });

      // Newer local binary must never be prompted to downgrade even if fingerprint differs.
      expect(
        evaluateMobileNativeUpdate({
          manifest,
          platform: "ios",
          currentVersion: "0.5.0",
          currentRuntimeVersion: "fp-local-dev",
        }),
      ).toEqual({ status: "up-to-date", latestVersion: "0.4.0" });
    });
  });

  describe("fetchMobileNativeUpdate", () => {
    it("evaluates fetched latest.json and fails silently on network or HTTP errors", async () => {
      const okFetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(
            JSON.stringify({
              version: "0.4.0",
              runtimeVersion: "fp-2",
              ios: { url: "https://example.com/ios" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      );

      const available = await fetchMobileNativeUpdate({
        manifestUrl: "https://ota.snw.moe/prod/latest.json",
        platform: "ios",
        currentVersion: "0.3.0",
        currentRuntimeVersion: "fp-1",
        fetchFn: okFetch,
      });
      expect(available).toMatchObject({
        status: "update-available",
        reason: "runtime-incompatible",
        downloadUrl: "https://example.com/ios",
      });

      const offlineFetch = vi.fn<typeof globalThis.fetch>(async () => {
        throw new Error("Network offline");
      });
      expect(
        await fetchMobileNativeUpdate({
          manifestUrl: "https://ota.snw.moe/prod/latest.json",
          platform: "ios",
          currentVersion: "0.3.0",
          fetchFn: offlineFetch,
        }),
      ).toBeNull();

      const notFoundFetch = vi.fn<typeof globalThis.fetch>(
        async () => new Response("Not found", { status: 404 }),
      );
      expect(
        await fetchMobileNativeUpdate({
          manifestUrl: "https://ota.snw.moe/prod/latest.json",
          platform: "ios",
          currentVersion: "0.3.0",
          fetchFn: notFoundFetch,
        }),
      ).toBeNull();
    });
  });
});
