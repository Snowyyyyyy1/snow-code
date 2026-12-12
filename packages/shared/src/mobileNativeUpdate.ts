// oxlint-disable effecttsgo/global-timers -- imperative fetch timeout runs outside Effect (Hermes lacks AbortSignal.timeout).
import { compareSemverVersions, parseSemver } from "./semver.ts";

export type MobileNativePlatform = "ios" | "android";

export interface MobileNativePlatformRelease {
  readonly url: string;
  readonly notes?: string;
  readonly runtimeVersion?: string;
}

export interface MobileNativeReleaseManifest {
  readonly version: string;
  readonly runtimeVersion?: string;
  readonly minVersion?: string;
  readonly ios?: MobileNativePlatformRelease;
  readonly android?: MobileNativePlatformRelease;
  readonly platforms?: {
    readonly ios?: { readonly runtimeVersion?: string };
    readonly android?: { readonly runtimeVersion?: string };
  };
}

export type MobileNativeUpdateReason = "min-version" | "runtime-incompatible" | "newer-version";

export type MobileNativeUpdateCheckResult =
  | {
      readonly status: "up-to-date";
      readonly latestVersion: string;
    }
  | {
      readonly status: "update-available";
      readonly reason: MobileNativeUpdateReason;
      readonly required: boolean;
      readonly currentVersion: string;
      readonly latestVersion: string;
      readonly minVersion?: string;
      readonly currentRuntimeVersion?: string;
      readonly targetRuntimeVersion?: string;
      readonly downloadUrl: string | null;
      readonly notes?: string;
    };

const DEFAULT_FETCH_TIMEOUT_MS = 8_000;

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeHttpUrl(value: unknown): string | undefined {
  const raw = nonEmptyTrimmed(value);
  if (raw === undefined) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function normalizeNativeVersion(version: string): string {
  return version.trim().replace(/\s*\([^)]*\)\s*$/, "");
}

function parsePlatformRelease(value: unknown): MobileNativePlatformRelease | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Readonly<Record<string, unknown>>;
  const url = normalizeHttpUrl(record.url);
  if (url === undefined) return undefined;
  const notes = nonEmptyTrimmed(record.notes);
  const runtimeVersion = nonEmptyTrimmed(record.runtimeVersion);
  return {
    url,
    ...(notes !== undefined ? { notes } : {}),
    ...(runtimeVersion !== undefined ? { runtimeVersion } : {}),
  };
}

function parseOtaPlatformRuntime(value: unknown): { readonly runtimeVersion?: string } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const runtimeVersion = nonEmptyTrimmed(
    (value as Readonly<Record<string, unknown>>).runtimeVersion,
  );
  return runtimeVersion !== undefined ? { runtimeVersion } : undefined;
}

export function parseMobileNativeReleaseManifest(raw: unknown): MobileNativeReleaseManifest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Readonly<Record<string, unknown>>;
  const version = nonEmptyTrimmed(record.version);
  if (version === undefined || parseSemver(normalizeNativeVersion(version)) === null) {
    return null;
  }
  const minVersion = nonEmptyTrimmed(record.minVersion);
  if (minVersion !== undefined && parseSemver(normalizeNativeVersion(minVersion)) === null) {
    return null;
  }
  const runtimeVersion = nonEmptyTrimmed(record.runtimeVersion);
  const ios = parsePlatformRelease(record.ios);
  const android = parsePlatformRelease(record.android);
  let platforms: MobileNativeReleaseManifest["platforms"];
  if (typeof record.platforms === "object" && record.platforms !== null) {
    const platformsRecord = record.platforms as Readonly<Record<string, unknown>>;
    const iosMeta = parseOtaPlatformRuntime(platformsRecord.ios);
    const androidMeta = parseOtaPlatformRuntime(platformsRecord.android);
    if (iosMeta !== undefined || androidMeta !== undefined) {
      platforms = {
        ...(iosMeta !== undefined ? { ios: iosMeta } : {}),
        ...(androidMeta !== undefined ? { android: androidMeta } : {}),
      };
    }
  }
  return {
    version,
    ...(runtimeVersion !== undefined ? { runtimeVersion } : {}),
    ...(minVersion !== undefined ? { minVersion } : {}),
    ...(ios !== undefined ? { ios } : {}),
    ...(android !== undefined ? { android } : {}),
    ...(platforms !== undefined ? { platforms } : {}),
  };
}

export function deriveNativeUpdateManifestUrl(options: {
  readonly nativeUpdateUrl?: string | null;
  readonly otaUrl?: string | null;
}): string | null {
  const explicit = normalizeHttpUrl(options.nativeUpdateUrl);
  if (explicit !== undefined) return explicit;
  const ota = normalizeHttpUrl(options.otaUrl);
  if (ota === undefined) return null;
  const parsed = new URL(ota);
  if (parsed.hostname === "u.expo.dev") return null;
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  if (trimmedPath.endsWith("/latest.json")) {
    parsed.pathname = trimmedPath;
  } else if (trimmedPath.endsWith("/manifest")) {
    parsed.pathname = `${trimmedPath.slice(0, -"/manifest".length)}/latest.json`;
  } else {
    parsed.pathname = `${trimmedPath}/latest.json`;
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export function evaluateMobileNativeUpdate(input: {
  readonly manifest: MobileNativeReleaseManifest;
  readonly platform: MobileNativePlatform;
  readonly currentVersion: string;
  readonly currentRuntimeVersion?: string | null | undefined;
}): MobileNativeUpdateCheckResult {
  const currentVersion = normalizeNativeVersion(input.currentVersion);
  const latestVersion = normalizeNativeVersion(input.manifest.version);
  const minVersion = input.manifest.minVersion
    ? normalizeNativeVersion(input.manifest.minVersion)
    : undefined;
  const platformRelease = input.manifest[input.platform];
  const currentRuntimeVersion = nonEmptyTrimmed(input.currentRuntimeVersion);
  const targetRuntimeVersion =
    platformRelease?.runtimeVersion ??
    input.manifest.platforms?.[input.platform]?.runtimeVersion ??
    input.manifest.runtimeVersion;

  if (parseSemver(currentVersion) === null) {
    return { status: "up-to-date", latestVersion };
  }

  const makeAvailable = (
    reason: MobileNativeUpdateReason,
    required: boolean,
  ): MobileNativeUpdateCheckResult => ({
    status: "update-available",
    reason,
    required,
    currentVersion,
    latestVersion,
    ...(minVersion !== undefined ? { minVersion } : {}),
    ...(currentRuntimeVersion !== undefined ? { currentRuntimeVersion } : {}),
    ...(targetRuntimeVersion !== undefined ? { targetRuntimeVersion } : {}),
    downloadUrl: platformRelease?.url ?? null,
    ...(platformRelease?.notes !== undefined ? { notes: platformRelease.notes } : {}),
  });

  if (minVersion !== undefined && compareSemverVersions(currentVersion, minVersion) < 0) {
    return makeAvailable("min-version", true);
  }

  const versionDiff = compareSemverVersions(currentVersion, latestVersion);
  if (versionDiff > 0) {
    return { status: "up-to-date", latestVersion };
  }

  if (
    currentRuntimeVersion !== undefined &&
    targetRuntimeVersion !== undefined &&
    currentRuntimeVersion !== targetRuntimeVersion
  ) {
    return makeAvailable("runtime-incompatible", false);
  }

  if (versionDiff < 0) {
    return makeAvailable("newer-version", false);
  }

  return { status: "up-to-date", latestVersion };
}

export async function fetchMobileNativeUpdate(input: {
  readonly manifestUrl: string;
  readonly platform: MobileNativePlatform;
  readonly currentVersion: string;
  readonly currentRuntimeVersion?: string | null | undefined;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<MobileNativeUpdateCheckResult | null> {
  const url = normalizeHttpUrl(input.manifestUrl);
  if (url === undefined) return null;
  const fetchFn = input.fetchFn ?? globalThis.fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (input.signal?.aborted) return null;
  input.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const raw: unknown = await response.json();
    const manifest = parseMobileNativeReleaseManifest(raw);
    if (manifest === null) return null;
    return evaluateMobileNativeUpdate({
      manifest,
      platform: input.platform,
      currentVersion: input.currentVersion,
      currentRuntimeVersion: input.currentRuntimeVersion,
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onParentAbort);
  }
}
