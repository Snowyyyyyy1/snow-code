import {
  deriveNativeUpdateManifestUrl,
  fetchMobileNativeUpdate,
  type MobileNativePlatform,
  type MobileNativeUpdateCheckResult,
} from "@t3tools/shared/mobileNativeUpdate";
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { Atom } from "effect/reactivity";
import { AppState, Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";

export type NativeAppUpdateAvailable = Extract<
  MobileNativeUpdateCheckResult,
  { readonly status: "update-available" }
>;

const FOREGROUND_RECHECK_AFTER_MS = 15 * 60 * 1000;

export const nativeAppUpdateAtom = Atom.make<NativeAppUpdateAvailable | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:native-app-update"),
);

export const dismissedNativeUpdateVersionAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:dismissed-native-update-version"),
);

let inFlightCheck: Promise<MobileNativeUpdateCheckResult | null> | null = null;

function readConfiguredManifestUrl(): string | null {
  const extra = Constants.expoConfig?.extra as
    | {
        readonly nativeUpdateUrl?: string | null;
        readonly otaUrl?: string | null;
      }
    | undefined;
  return deriveNativeUpdateManifestUrl({
    nativeUpdateUrl: extra?.nativeUpdateUrl,
    otaUrl: extra?.otaUrl ?? Constants.expoConfig?.updates?.url ?? null,
  });
}

/** Reads the installed native binary's version (never overwritten by Expo OTA updates). */
export function readNativeAppVersion(): string {
  const nativeVersion = Application.nativeApplicationVersion?.trim();
  if (nativeVersion) return nativeVersion;
  return Constants.expoConfig?.version ?? "0.0.0";
}

export function readNativeRuntimeVersion(): string | null {
  const runtimeVersion = Updates.runtimeVersion?.trim();
  return runtimeVersion ? runtimeVersion : null;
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
    currentRuntimeVersion:
      options?.currentRuntimeVersion !== undefined
        ? options.currentRuntimeVersion
        : readNativeRuntimeVersion(),
    ...(options?.fetchFn ? { fetchFn: options.fetchFn } : {}),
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
  if (typeof __DEV__ !== "undefined" && __DEV__) return () => undefined;
  if (readConfiguredManifestUrl() === null) return () => undefined;

  void checkNativeAppUpdate();
  let backgroundedAtMs: number | null = null;
  const subscription = AppState.addEventListener("change", (state) => {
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
  return () => subscription.remove();
}
