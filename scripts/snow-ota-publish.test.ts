// oxlint-disable effecttsgo/node-builtin-import -- Ephemeral RSA keypairs verify expo-signature signing and verification in tests.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  buildManifestHeaders,
  buildPlatformOtaPackage,
  channelToAppVariant,
  contentTypeForExtension,
  expandPlatforms,
  matchRuntimeVersion,
  md5Hex,
  normalizeBaseUrl,
  sha256Base64Url,
  signManifestPayload,
  verifyManifestSignature,
} from "./lib/snow-ota.ts";

describe("snow-ota protocol v1 helpers", () => {
  it("expands platforms and maps channels to APP_VARIANT", () => {
    expect(expandPlatforms("all")).toEqual(["ios", "android"]);
    expect(expandPlatforms("ios")).toEqual(["ios"]);
    expect(expandPlatforms("android")).toEqual(["android"]);
    expect(channelToAppVariant("prod")).toBe("production");
    expect(channelToAppVariant("preview")).toBe("preview");
  });

  it.effect("normalizes valid http(s) base URLs and rejects invalid ones", () =>
    Effect.gen(function* () {
      const normalized = yield* normalizeBaseUrl("https://ota.snw.moe/static///");
      expect(normalized).toBe("https://ota.snw.moe/static");

      const invalidUrlError = yield* Effect.flip(normalizeBaseUrl("not-a-url"));
      expect(invalidUrlError.message).toMatch(/must be a valid http\(s\) URL/);

      const invalidProtocolError = yield* Effect.flip(normalizeBaseUrl("ftp://ota.snw.moe"));
      expect(invalidProtocolError.message).toMatch(/protocol must be http or https/);
    }),
  );

  it("computes Expo-compatible base64url SHA-256 and hex MD5 asset digests", () => {
    const payload = new TextEncoder().encode("snow-code-ota-bundle");
    const hash = sha256Base64Url(payload);
    expect(hash).not.toContain("=");
    expect(hash).not.toContain("+");
    expect(hash).not.toContain("/");
    expect(hash).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const key = md5Hex(payload);
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(contentTypeForExtension("png")).toBe("image/png");
    expect(contentTypeForExtension(".hbc")).toBe("application/javascript");
    expect(contentTypeForExtension(".unknown")).toBe("application/octet-stream");
  });

  it("enforces exact runtimeVersion / fingerprint matching", () => {
    const available = ["07702e76035a47d7547d57d945632541ed3744ee", "abc123"];
    expect(matchRuntimeVersion("07702e76035a47d7547d57d945632541ed3744ee", available)).toBe(
      "07702e76035a47d7547d57d945632541ed3744ee",
    );
    expect(matchRuntimeVersion("old-native-fingerprint", available)).toBeNull();
    expect(matchRuntimeVersion("   ", available)).toBeNull();
  });

  it("signs and verifies manifest payloads with RSA-SHA256 expo-signature headers", () => {
    const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const otherKeyPair = NodeCrypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const manifestJson = JSON.stringify({ id: "00000000-0000-4000-8000-000000000001" });
    const header = signManifestPayload(manifestJson, privateKey, "snow-main");

    expect(header).toMatch(/^sig="[A-Za-z0-9+/=]+", keyid="snow-main", alg="rsa-v1_5-sha256"$/);
    expect(verifyManifestSignature(manifestJson, header, publicKey, "snow-main")).toBe(true);
    expect(verifyManifestSignature(`${manifestJson} `, header, publicKey, "snow-main")).toBe(false);
    expect(verifyManifestSignature(manifestJson, header, publicKey, "wrong-keyid")).toBe(false);
    expect(verifyManifestSignature(manifestJson, header, otherKeyPair.publicKey, "snow-main")).toBe(
      false,
    );
    expect(verifyManifestSignature(manifestJson, "malformed", publicKey)).toBe(false);
  });

  it("builds Protocol v1 response headers with and without signature", () => {
    expect(buildManifestHeaders()).toEqual({
      "content-type": "application/expo+json; charset=utf-8",
      "expo-protocol-version": "1",
      "expo-sfv-version": "0",
      "cache-control": "private, max-age=0",
    });
    expect(buildManifestHeaders('sig="abc", keyid="main", alg="rsa-v1_5-sha256"')).toMatchObject({
      "expo-protocol-version": "1",
      "expo-sfv-version": "0",
      "expo-signature": 'sig="abc", keyid="main", alg="rsa-v1_5-sha256"',
    });
  });
});

describe("buildPlatformOtaPackage", () => {
  it.effect("builds a signed Expo Updates Protocol v1 directory from an Expo export fixture", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const exportDir = yield* fs.makeTempDirectoryScoped({ prefix: "snow-ota-test-export-" });
        const outDir = yield* fs.makeTempDirectoryScoped({ prefix: "snow-ota-test-out-" });

        const bundleBytes = new TextEncoder().encode("hermes-bytecode-fixture");
        const iconBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const fontBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);

        yield* fs.makeDirectory(path.join(exportDir, "_expo/static/js/ios"), { recursive: true });
        yield* fs.makeDirectory(path.join(exportDir, "assets"), { recursive: true });
        yield* fs.writeFile(
          path.join(exportDir, "_expo/static/js/ios/index-1234.hbc"),
          bundleBytes,
        );
        yield* fs.writeFile(path.join(exportDir, "assets/icon-hash"), iconBytes);
        yield* fs.writeFile(path.join(exportDir, "assets/font-hash"), fontBytes);
        yield* fs.writeFileString(
          path.join(exportDir, "metadata.json"),
          JSON.stringify({
            version: 0,
            bundler: "metro",
            fileMetadata: {
              ios: {
                bundle: "_expo/static/js/ios/index-1234.hbc",
                assets: [
                  { path: "assets/icon-hash", ext: "png" },
                  { path: "assets/icon-hash", ext: "png" },
                  { path: "assets/font-hash", ext: "ttf" },
                ],
              },
            },
          }),
        );

        const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("rsa", {
          modulusLength: 2048,
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
        });

        const runtimeVersion = "07702e76035a47d7547d57d945632541ed3744ee";
        const built = yield* buildPlatformOtaPackage({
          exportDir,
          outDir,
          channel: "prod",
          platform: "ios",
          runtimeVersion,
          baseUrl: "https://ota.snw.moe/",
          expoClient: { name: "Snow Code", slug: "t3-code", version: "2.5.0" },
          privateKeyPem: privateKey,
          keyId: "main",
          createdAt: "2026-12-06T08:00:00.000Z",
          updateId: "11111111-2222-4333-8444-555555555555",
        });

        expect(built.signed).toBe(true);
        expect(built.assetCount).toBe(2);
        expect(built.bundleSizeBytes).toBe(bundleBytes.byteLength);
        expect(built.manifest.id).toBe("11111111-2222-4333-8444-555555555555");
        expect(built.manifest.runtimeVersion).toBe(runtimeVersion);
        expect(built.manifest.launchAsset).toEqual({
          hash: sha256Base64Url(bundleBytes),
          key: md5Hex(bundleBytes),
          fileExtension: ".bundle",
          contentType: "application/javascript",
          url: `https://ota.snw.moe/prod/${runtimeVersion}/ios/bundles/${md5Hex(bundleBytes)}.hbc`,
        });
        expect(built.manifest.assets).toHaveLength(2);
        expect(built.manifest.assets[0]).toMatchObject({
          hash: sha256Base64Url(iconBytes),
          key: md5Hex(iconBytes),
          fileExtension: ".png",
          contentType: "image/png",
        });

        const writtenManifest = yield* fs.readFileString(built.manifestPath);
        const writtenSig = (yield* fs.readFileString(built.signaturePath!)).trim();
        expect(verifyManifestSignature(writtenManifest, writtenSig, publicKey, "main")).toBe(true);

        const writtenHeaders = JSON.parse(yield* fs.readFileString(built.headersPath));
        expect(writtenHeaders).toMatchObject({
          "content-type": "application/expo+json; charset=utf-8",
          "expo-protocol-version": "1",
          "expo-sfv-version": "0",
          "expo-signature": writtenSig,
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
