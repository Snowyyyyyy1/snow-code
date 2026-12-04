/**
 * [INPUT]: react-native-webview and the pin-aware forwarder URL rewriting.
 * [OUTPUT]: Workspace document preview with pinned top-frame navigation confinement.
 * [POS]: Web preview surface for HTML and PDF documents under features/files.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";
import { SafeAreaView } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { FilePreviewLoading } from "./FilePreviewFeedback";
import { LoadingStrip } from "../../components/ui/LoadingStrip";
import { PdfPreview } from "../../components/PdfPreview";
import { ControlPill } from "../../components/ui/ControlPill";
import { useHardwareBack } from "../../lib/backHandler";
import { isPdfPreviewUri } from "../../lib/pdfPreview";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { pinnedHostUrl } from "../../native/hostKeyTransport";

/** Rewrite through the pinning forwarder, or null when the pinned route is down: fail closed. */
function rewritePinnedPreviewUrl(url: string): string | null {
  try {
    return pinnedHostUrl(url);
  } catch {
    return null;
  }
}

function PinnedRouteUnavailable(props: { readonly inset: number }) {
  const gt = useGT();
  return (
    <View
      className="flex-1 items-center justify-center bg-card px-6"
      style={{ paddingTop: props.inset }}
    >
      <Text className="text-center text-sm text-foreground-muted">
        {gt`The pinned connection to this environment is not ready yet. Reopen the environment to try again.`}
      </Text>
    </View>
  );
}

export function WorkspaceFileWebPreview(props: { readonly uri: string | null }) {
  const gt = useGT();
  if (props.uri === null) {
    return <FilePreviewLoading message={gt`Preparing preview...`} background="card" />;
  }
  return <DocumentWebPreview key={props.uri} uri={props.uri} />;
}

function DocumentWebPreview(props: { readonly uri: string }) {
  const headerInset = useContentTopInset();
  const gt = useGT();
  const [documentUri, setDocumentUri] = useState(props.uri);
  const [loadProgress, setLoadProgress] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [linkedPdf, setLinkedPdf] = useState<string | null>(null);

  useHardwareBack(linkedPdf !== null, () => {
    setLinkedPdf(null);
    return true;
  });

  if (isPdfPreviewUri(props.uri)) {
    const pdfUri = rewritePinnedPreviewUrl(props.uri);
    if (pdfUri === null) return <PinnedRouteUnavailable inset={headerInset} />;
    return (
      <View className="flex-1" style={{ paddingTop: headerInset }}>
        <PdfPreview uri={pdfUri} />
      </View>
    );
  }

  const sourceUri = rewritePinnedPreviewUrl(documentUri);

  return (
    <View className="relative flex-1 bg-card">
      {linkedPdf ? (
        <View className="flex-1" style={{ paddingTop: headerInset }}>
          <PdfPreview key={linkedPdf} uri={linkedPdf} />
          <SafeAreaView edges={["bottom"]} className="border-t border-border px-4 py-2">
            <ControlPill
              label={gt`Back to document`}
              variant="pill"
              onPress={() => setLinkedPdf(null)}
            />
          </SafeAreaView>
        </View>
      ) : null}
      <View className="flex-1" style={linkedPdf ? { display: "none" } : undefined}>
        {sourceUri === null ? (
          <PinnedRouteUnavailable inset={headerInset} />
        ) : (
          <WebView
            source={{ uri: sourceUri }}
            // react-native-webview defaults to "never", which starts the page under the header.
            contentInsetAdjustmentBehavior="automatic"
            decelerationRate={webViewDecelerationRate}
            originWhitelist={["*"]}
            allowsBackForwardNavigationGestures
            allowsFullscreenVideo
            allowsInlineMediaPlayback
            setSupportMultipleWindows={false}
            onShouldStartLoadWithRequest={(request) => {
              const rewritten = rewritePinnedPreviewUrl(request.url);
              if (rewritten === null) return false;
              if (request.isTopFrame !== false && isPdfPreviewUri(request.url)) {
                setLinkedPdf(rewritten);
                return false;
              }
              if (rewritten !== request.url) {
                // An absolute URL of the pinned host would load under system CA trust alone.
                // Top-frame navigations reload through the forwarder; subframes cannot be
                // rewritten here, so they are blocked rather than allowed to bypass the pin.
                if (request.isTopFrame !== false) setDocumentUri(request.url);
                return false;
              }
              return true;
            }}
            startInLoadingState
            onLoadProgress={(event) => {
              setLoadProgress(event.nativeEvent.progress);
            }}
            onLoadStart={() => {
              setLoadProgress(0.05);
              setLoadError(null);
            }}
            onLoadEnd={() => {
              setLoadProgress(0);
            }}
            onError={(event) => {
              setLoadProgress(0);
              setLoadError(event.nativeEvent.description || gt`The file could not be rendered.`);
            }}
            renderLoading={() => (
              <View className="absolute inset-0 items-center justify-center bg-card">
                <AppActivityIndicator />
              </View>
            )}
            style={{ flex: 1, backgroundColor: "transparent" }}
          />
        )}
        <View pointerEvents="box-none" className="absolute inset-x-0" style={{ top: headerInset }}>
          {loadProgress > 0 && loadProgress < 1 ? <LoadingStrip progress={loadProgress} /> : null}
          {loadError ? (
            <View className="border-b border-border bg-card px-4 py-2">
              <Text className="text-xs font-t3-bold text-foreground">
                <T>Preview failed</T>
              </Text>
              <Text className="mt-0.5 text-xs leading-snug text-foreground-muted">{loadError}</Text>
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
}
