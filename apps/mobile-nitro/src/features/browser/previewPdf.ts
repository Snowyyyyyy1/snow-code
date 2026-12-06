import { previewPdfAssetUrl } from "@t3tools/shared/preview";

import { pinnedHostUrlOrNull } from "../../platform/hostKeyTransport.ts";

/**
 * The environment's PDF asset behind a browser tab, as the WebView may load it. A pinned host goes
 * through its loopback forwarder; without a live one the PDF is not shown, never loaded unpinned.
 */
export function pinnedPreviewPdfUrl(rawUrl: string, httpBaseUrl: string | null): string | null {
  const url = previewPdfAssetUrl(rawUrl, httpBaseUrl);
  return url === null ? null : pinnedHostUrlOrNull(url);
}
