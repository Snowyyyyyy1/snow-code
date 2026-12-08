import {
  deriveNativeUpdateManifestUrl,
  fetchMobileNativeUpdate,
  type MobileNativePlatform,
  type MobileNativeUpdateCheckResult,
} from "@t3tools/shared/mobileNativeUpdate";
import { Atom } from "effect/reactivity";
import { Platform } from "nitro-ui-core";

import { NATIVE_UPDATE_URL } from "../../cloud/config.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { platformFetch } from "../../platform/globals.ts";
import { t3Platform } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";

export type NativeAppUpdateAvailable = Extract<
  MobileNativeUpdateCheckResult,
  { readonly status: "update-available" }
>;

const FOREGROUND_RECHECK_AFTER_MS = 15 * 60 * 1000;

export const nativeAppUpdateAtom = Atom.make<NativeAppUpdateAvailable | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:native-app-update"),
);

export const dismissedNativeUpdateVersionAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:dismissed-native-update-version"),
);

let inFlightCheck: Promise<MobileNativeUpdateCheckResult | null> | null = null;

function readEnvVar(name: string): string | undefined {
  const proc = (
    globalThis as { readonly process?: { readonly env?: Record<string, string | undefined> } }
  ).process;
  return proc?.env?.[name];
}

function readConfiguredManifestUrl(): string | null {
  return deriveNativeUpdateManifestUrl({
    nativeUpdateUrl: readEnvVar("T3CODE_MOBILE_NATIVE_UPDATE_URL") ?? NATIVE_UPDATE_URL,
    otaUrl: readEnvVar("T3CODE_MOBILE_OTA_URL") ?? null,
  });
}

/** Reads the installed native binary version from the native host, independent of JS updates. */
export function readNativeAppVersion(): string {
  const build = t3Platform().getAppBuild();
  if (build.version.trim().length > 0) return build.version.trim();
  const full = t3Platform().appVersion().trim();
  return full.length > 0 ? full : "0.0.0";
}

export function dismissNativeAppUpdate(version: string): void {
  appAtomRegistry.set(dismissedNativeUpdateVersionAtom, version);
}

export async function checkNativeAppUpdate(options?: {
  readonly manifestUrl?: string | null;
  readonly platform?: MobileNativePlatform;
  readonly currentVersion?: string;
  readonly currentRuntimeVersion?: string | null;
  readonly fetchFn?: typeof globalThis.fetch;
}): Promise<MobileNativeUpdateCheckResult | null> {
  const platform =
    options?.platform ?? (Platform.OS === "ios" || Platform.OS === "android" ? Platform.OS : null);
  if (platform === null) return null;

  const manifestUrl =
    options?.manifestUrl !== undefined ? options.manifestUrl : readConfiguredManifestUrl();
  if (!manifestUrl) return null;

  if (inFlightCheck !== null) return inFlightCheck;

  const task = fetchMobileNativeUpdate({
    manifestUrl,
    platform,
    currentVersion: options?.currentVersion ?? readNativeAppVersion(),
    ...(options?.currentRuntimeVersion !== undefined
      ? { currentRuntimeVersion: options.currentRuntimeVersion }
      : {}),
    fetchFn: options?.fetchFn ?? platformFetch,
  })
    .then((result) => {
      if (result === null) return null;
      if (result.status === "update-available") {
        appAtomRegistry.set(nativeAppUpdateAtom, result);
      } else {
        appAtomRegistry.set(nativeAppUpdateAtom, null);
      }
      return result;
    })
    .finally(() => {
      if (inFlightCheck === task) inFlightCheck = null;
    });

  inFlightCheck = task;
  return task;
}

export function installNativeAppUpdateChecks(): () => void {
  if (readConfiguredManifestUrl() === null) return () => undefined;

  void checkNativeAppUpdate();
  let backgroundedAtMs: number | null = null;
  return onAppStateChange((state) => {
    if (state === "background") {
      backgroundedAtMs = Date.now();
      return;
    }
    if (state !== "active") return;
    const elapsed = backgroundedAtMs === null ? 0 : Date.now() - backgroundedAtMs;
    backgroundedAtMs = null;
    if (elapsed >= FOREGROUND_RECHECK_AFTER_MS) {
      void checkNativeAppUpdate();
    }
  });
}
