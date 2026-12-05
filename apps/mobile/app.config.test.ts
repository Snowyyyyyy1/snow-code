import { afterEach, expect, it, vi } from "vite-plus/test";

const ACCOUNT_ENV = [
  "T3CODE_APPLE_TEAM_ID",
  "T3CODE_EAS_PROJECT_ID",
  "T3CODE_EAS_OWNER",
  "T3CODE_MOBILE_CLERK_RELYING_PARTY",
  "T3CODE_MOBILE_APP_LINK_HOST",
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

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "moe.snw.snowcode"],
  ["development", "moe.snw.snowcode.dev"],
  ["preview", "moe.snw.snowcode.preview"],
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
