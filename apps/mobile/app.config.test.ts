import * as NodePath from "node:path";

import { afterEach, expect, it, vi } from "vite-plus/test";

const ACCOUNT_ENV = [
  "T3CODE_APPLE_TEAM_ID",
  "T3CODE_EAS_PROJECT_ID",
  "T3CODE_EAS_OWNER",
  "T3CODE_MOBILE_CLERK_RELYING_PARTY",
  "T3CODE_MOBILE_APP_LINK_HOST",
  "T3CODE_MOBILE_OTA_URL",
  "T3CODE_MOBILE_OTA_CHANNEL",
  "T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE",
  "T3CODE_MOBILE_OTA_CODE_SIGNING_KEY_ID",
  "T3CODE_MOBILE_UPDATES_ENABLED",
] as const;

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () =>
    Object.fromEntries(["APP_VARIANT", ...ACCOUNT_ENV].map((name) => [name, process.env[name]])),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined, accounts: Record<string, string> = {}) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  for (const name of ACCOUNT_ENV) vi.stubEnv(name, accounts[name]);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "moe.snw.snowcode"],
  ["production", "moe.snw.snowcode"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
});

it("needs no Apple team, EAS project, Clerk or hosted app when none is configured", async () => {
  const config = await loadConfig(undefined);
  expect(config.ios?.appleTeamId).toBeUndefined();
  expect(config.ios?.associatedDomains).toEqual([]);
  expect(config.android?.intentFilters).toEqual([]);
  expect(config.updates).toMatchObject({ enabled: false });
  expect(config.updates?.url).toBeUndefined();
  expect(config.extra?.eas).toBeUndefined();
  expect(config.owner).toBeUndefined();
});

it("uses the Apple team, EAS project, Clerk and app link host it is given", async () => {
  const config = await loadConfig("production", {
    T3CODE_APPLE_TEAM_ID: "TEAM123456",
    T3CODE_EAS_PROJECT_ID: "project-id",
    T3CODE_EAS_OWNER: "owner",
    T3CODE_MOBILE_CLERK_RELYING_PARTY: "clerk.example.com",
    T3CODE_MOBILE_APP_LINK_HOST: "app.example.com",
  });
  expect(config.ios?.appleTeamId).toBe("TEAM123456");
  expect(config.ios?.associatedDomains).toEqual([
    "applinks:clerk.example.com",
    "webcredentials:clerk.example.com",
    "applinks:app.example.com",
  ]);
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host: "app.example.com", pathPrefix: "/threads/" },
  ]);
  expect(config.updates).toMatchObject({ enabled: true, url: "https://u.expo.dev/project-id" });
  expect(config.extra?.eas).toEqual({ projectId: "project-id" });
  expect(config.owner).toBe("owner");
});

it("enables self-hosted OTA updates without EAS and applies code signing config", async () => {
  const config = await loadConfig("production", {
    T3CODE_MOBILE_OTA_URL: "https://ota.snw.moe/prod/manifest",
    T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE: "./certs/ota-public.pem",
    T3CODE_MOBILE_OTA_CODE_SIGNING_KEY_ID: "snow-2026",
  });
  expect(config.updates).toMatchObject({
    enabled: true,
    url: "https://ota.snw.moe/prod/manifest",
    requestHeaders: { "expo-channel-name": "prod" },
    codeSigningCertificate: "./certs/ota-public.pem",
    codeSigningMetadata: {
      keyid: "snow-2026",
      alg: "rsa-v1_5-sha256",
    },
  });
  expect(config.extra?.eas).toBeUndefined();
});

it("rewrites an absolute OTA code signing certificate path relative to the app root", async () => {
  const config = await loadConfig("production", {
    T3CODE_MOBILE_OTA_URL: "https://ota.snw.moe/prod/manifest",
    T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE: "/tmp/snw-ota-public.pem",
  });
  const certPath = config.updates?.codeSigningCertificate;
  expect(certPath).toBeDefined();
  expect(certPath).not.toMatch(/^\//);
  expect(NodePath.resolve(__dirname, certPath!)).toBe("/tmp/snw-ota-public.pem");
});

it("disables self-hosted OTA when T3CODE_MOBILE_UPDATES_ENABLED=0 and rejects invalid URLs", async () => {
  const disabled = await loadConfig("preview", {
    T3CODE_MOBILE_OTA_URL: "https://ota.snw.moe/preview/manifest",
    T3CODE_MOBILE_UPDATES_ENABLED: "0",
  });
  expect(disabled.updates).toMatchObject({
    enabled: false,
    url: "https://ota.snw.moe/preview/manifest",
    requestHeaders: { "expo-channel-name": "preview" },
  });

  await expect(
    loadConfig("production", {
      T3CODE_MOBILE_OTA_URL: "ftp://ota.snw.moe/prod/manifest",
    }),
  ).rejects.toThrow("T3CODE_MOBILE_OTA_URL must use http or https.");
});
