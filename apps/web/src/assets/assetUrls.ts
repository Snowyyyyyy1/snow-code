import { useEffect, useState } from "react";
import { useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import {
  type AssetUrlState as RuntimeAssetUrlState,
  assetUrlStateFromResult,
  blockedAssetUrlState,
  EMPTY_ASSET_URL_ATOM,
  makeRevisionedAssetUrlFamily,
  resolveAssetUrl,
} from "@t3tools/client-runtime/state/assets";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { e2eeBlobCache, isE2eeAssetUrl } from "~/lib/e2eeBlobCache";
import { assetEnvironment } from "~/state/assets";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { usePreparedConnection } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

export { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";

export type AssetUrlState = RuntimeAssetUrlState & { readonly waiting?: boolean };

const revisionedAssetUrl = makeRevisionedAssetUrlFamily(assetEnvironment.createUrl);

function shouldResolveE2eeBlob(resource: AssetResource | null): boolean {
  if (resource === null) return false;
  if ("disposition" in resource && resource.disposition === "attachment") return false;
  if (
    resource._tag === "attachment" &&
    resource.mimeType?.split(";", 1)[0]?.trim().toLowerCase() === "text/html"
  ) {
    return false;
  }
  return true;
}

function useResolvedE2eeBlobUrl(
  url: string | null,
  enabled: boolean,
):
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Success"; readonly url: string }
  | { readonly _tag: "Failure" } {
  const needsBlob = enabled && url !== null && isE2eeAssetUrl(url);
  const [resolved, setResolved] = useState<{
    readonly sourceUrl: string;
    readonly state:
      | { readonly _tag: "Success"; readonly url: string }
      | { readonly _tag: "Failure" };
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches and decrypts E2EE asset bytes into a revocable blob URL
  useEffect(() => {
    if (!needsBlob || url === null) return;
    const controller = new AbortController();
    let release: (() => void) | undefined;
    void e2eeBlobCache
      .acquire(url, { signal: controller.signal })
      .then((handle) => {
        if (controller.signal.aborted) {
          handle.release();
          return;
        }
        release = handle.release;
        setResolved({ sourceUrl: url, state: { _tag: "Success", url: handle.url } });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setResolved({ sourceUrl: url, state: { _tag: "Failure" } });
        }
      });
    return () => {
      controller.abort();
      release?.();
    };
  }, [needsBlob, url]);

  if (!needsBlob || url === null) return { _tag: "Idle" };
  if (resolved?.sourceUrl === url) return resolved.state;
  return { _tag: "Loading" };
}

/**
 * Marks an asset URL with a file or workspace revision, so two mints that sign the same URL still
 * reload. A decrypted blob: URL is left alone: a query names no blob, and each revision already
 * decrypts to a new one.
 */
export function withAssetRevision(
  url: string,
  kind: "file" | "workspace",
  revision: string | null | undefined,
): string {
  if (revision == null || url.startsWith("blob:")) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${kind}-revision=${encodeURIComponent(revision)}`;
}

/**
 * A signed asset URL a page element can load: itself on a plain connection, a decrypted blob
 * URL behind an end-to-end encrypted relay, and null until that blob is ready.
 */
export function useLoadableAssetUrl(url: string | null): string | null {
  const resolved = useResolvedE2eeBlobUrl(url, true);
  if (resolved._tag === "Idle") return url;
  return resolved._tag === "Success" ? resolved.url : null;
}

/**
 * Pass `revision` for a workspace file whose bytes can change under the same
 * path; each new revision gets a freshly minted URL.
 */
export function useAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
): AssetUrlState {
  const blocked = blockedAssetUrlState(
    resource,
    useFilesystemReadAccess(environmentId, useMessages()),
  );
  const preparedConnection = usePreparedConnection(environmentId);
  const result = useAtomValue(
    blocked !== null || environmentId === null || resource === null
      ? EMPTY_ASSET_URL_ATOM
      : revision === undefined
        ? assetEnvironment.createUrl({ environmentId, input: { resource } })
        : revisionedAssetUrl({ environmentId, input: { resource }, revision }),
  );
  const baseState: AssetUrlState = blocked ?? {
    ...assetUrlStateFromResult(
      result,
      preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null,
    ),
    ...(result.waiting ? { waiting: true } : {}),
  };
  const resolvedBlob = useResolvedE2eeBlobUrl(
    baseState._tag === "Success" ? baseState.url : null,
    shouldResolveE2eeBlob(resource),
  );
  if (baseState._tag !== "Success" || resolvedBlob._tag === "Idle") return baseState;
  if (resolvedBlob._tag === "Success") {
    return { ...baseState, url: resolvedBlob.url };
  }
  if (resolvedBlob._tag === "Failure") {
    return { _tag: "Failure" };
  }
  return { _tag: "Loading" };
}

export function useAssetUrlRefresh(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): () => Promise<string | null> {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const refresh = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  return async () => {
    if (environmentId === null || resource === null || httpBaseUrl === null) return null;
    const result = await refresh({ environmentId, input: { resource } });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
  };
}

export function useAssetUrls(
  environmentId: EnvironmentId,
  resources: ReadonlyArray<AssetResource>,
): ReadonlyArray<string | null> {
  const preparedConnection = usePreparedConnection(environmentId);
  const { canReadFiles } = useFilesystemReadAccess(environmentId);
  const allowedResources = canReadFiles
    ? resources
    : resources.filter((resource) => !isFileResource(resource));
  const results = useAtomValue(
    assetEnvironment.createUrls({
      environmentId,
      resources: allowedResources,
    }),
  );
  const urls: Array<string | null> = [];
  let resultIndex = 0;
  for (const resource of resources) {
    if (preparedConnection._tag === "None" || (!canReadFiles && isFileResource(resource))) {
      urls.push(null);
      continue;
    }
    const result = results[resultIndex];
    resultIndex += 1;
    urls.push(
      result && AsyncResult.isSuccess(result)
        ? resolveAssetUrl(preparedConnection.value.httpBaseUrl, result.value.relativeUrl)
        : null,
    );
  }
  const e2eeTargets = urls
    .map((url, index) =>
      url !== null && shouldResolveE2eeBlob(resources[index] ?? null) && isE2eeAssetUrl(url)
        ? url
        : null,
    )
    .filter((url): url is string => url !== null);
  const e2eeTargetsKey = e2eeTargets.join("\n");
  const [resolvedMap, setResolvedMap] = useState<ReadonlyMap<string, string | null>>(
    () => new Map(),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches and decrypts E2EE asset URLs into revocable blob URLs
  useEffect(() => {
    if (e2eeTargetsKey.length === 0) return;
    const uniqueUrls = [...new Set(e2eeTargetsKey.split("\n"))];
    const controller = new AbortController();
    const releases: Array<() => void> = [];
    void Promise.all(
      uniqueUrls.map(async (url) => {
        try {
          const handle = await e2eeBlobCache.acquire(url, { signal: controller.signal });
          if (controller.signal.aborted) {
            handle.release();
            return [url, null] as const;
          }
          releases.push(handle.release);
          return [url, handle.url] as const;
        } catch {
          return [url, null] as const;
        }
      }),
    ).then((entries) => {
      if (!controller.signal.aborted) {
        setResolvedMap(new Map(entries));
      }
    });
    return () => {
      controller.abort();
      for (const release of releases) release();
    };
  }, [e2eeTargetsKey]);
  if (e2eeTargetsKey.length === 0) return urls;
  return urls.map((url, index) => {
    if (url === null || !shouldResolveE2eeBlob(resources[index] ?? null) || !isE2eeAssetUrl(url)) {
      return url;
    }
    return resolvedMap.get(url) ?? null;
  });
}

function isFileResource(resource: AssetResource): boolean {
  return (
    resource._tag === "workspace-file" ||
    resource._tag === "media-file" ||
    resource._tag === "draft-workspace-file" ||
    (resource._tag === "native-app-icon" && resource.app._tag === "app-path")
  );
}
