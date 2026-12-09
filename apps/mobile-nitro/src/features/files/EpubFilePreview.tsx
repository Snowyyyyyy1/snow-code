import { epubPreviewUrl } from "@t3tools/shared/filePreview";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { e2eeFetch, isE2eeOrigin } from "../../connection/e2eeFetch.ts";
import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { useTheme } from "../../ui/theme.ts";
import { WebView } from "../../ui/WebView.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";

/** apps/mobile's EpubFilePreview: renders the server's EPUB reader page inside WebView. */
export function EpubFilePreview(props: { readonly url: string | null; readonly name: string }) {
  const theme = useTheme();
  const m = useMessages();
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const readerUrl = props.url ? epubPreviewUrl(props.url, props.name) : null;
  const isE2ee = readerUrl !== null && isE2eeOrigin(readerUrl);
  const [e2eeHtml, setE2eeHtml] = useState<{
    readonly url: string;
    readonly html: string;
  } | null>(null);

  useEffect(() => {
    if (!isE2ee || readerUrl === null) return;
    const controller = new AbortController();
    void (async () => {
      const response = await e2eeFetch(readerUrl, { signal: controller.signal });
      if (!response.ok) throw new Error(`EPUB preview failed (${response.status}).`);
      const html = await response.text();
      if (!controller.signal.aborted) {
        setE2eeHtml({ url: readerUrl, html });
      }
    })().catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [isE2ee, readerUrl]);

  if (props.url === null) {
    return (
      <View layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12 }}>
        <ActivityIndicator />
        <Text fontSize={14} color={theme.muted}>
          {m(msg("Loading file..."))}
        </Text>
      </View>
    );
  }

  if (readerUrl === null || failed) {
    return (
      <ListMessage
        icon="book"
        title={m(msg("No preview for this file"))}
        detail={m(msg("The file could not be rendered."))}
      />
    );
  }

  const page = readerUrl.split("#", 1)[0] ?? readerUrl;
  const resolvedHtml = isE2ee && e2eeHtml?.url === readerUrl ? e2eeHtml.html : null;
  const source = isE2ee
    ? resolvedHtml === null
      ? null
      : { html: resolvedHtml, baseURL: readerUrl }
    : { url: readerUrl };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {source !== null ? (
        <WebView
          key={readerUrl}
          source={source}
          allowedURLs={["about:blank", "about:srcdoc", page]}
          opensLinksExternally
          injectedScript='window.ReactNativeWebView.postMessage(document.getElementById("t3-epub-preview") ? "ready" : "unavailable");'
          onMessage={(data) => {
            if (data === "unavailable") setFailed(true);
            else if (data === "ready") setLoading(false);
          }}
          onLoadEnd={() => setLoading(false)}
          onLoadError={() => setFailed(true)}
          layout={{ flex: 1 }}
        />
      ) : null}
      {loading ? (
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
          }}
          style={{ background: theme.screen }}
        >
          <ActivityIndicator />
          <Text fontSize={14} color={theme.muted}>
            {m(msg("Loading file..."))}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
