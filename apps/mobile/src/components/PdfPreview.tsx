import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";

import { FilePreviewLoading, FilePreviewNotice } from "../features/files/FilePreviewFeedback";
import { webViewDecelerationRate } from "../lib/webViewDecelerationRate";
import { useResolvedE2eeAssetUri } from "../state/assets";

export interface PdfPreviewProps {
  readonly uri: string;
  /** Mints a fresh URL for Retry, since a reconnect can move the environment to a new address. */
  readonly refreshUri?: () => Promise<string | null>;
}

export function PdfPreview(props: PdfPreviewProps) {
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  const resolved = useResolvedE2eeAssetUri(props.uri);
  const displayError = error ?? (resolved.error ? gt`The PDF could not be loaded.` : null);
  if (resolved.loading) {
    return <FilePreviewLoading message={gt`Loading PDF...`} background="card" />;
  }
  if (!resolved.uri) {
    return (
      <View className="flex-1 bg-card">
        <FilePreviewNotice title={gt`Could not load PDF`}>
          {displayError ?? gt`The PDF could not be loaded.`}
        </FilePreviewNotice>
      </View>
    );
  }
  const isLocalFile = resolved.uri.startsWith("file://");
  return (
    <View className="flex-1 bg-card">
      {displayError ? (
        <FilePreviewNotice title={gt`Could not load PDF`}>{displayError}</FilePreviewNotice>
      ) : null}
      <WebView
        source={{ uri: resolved.uri }}
        originWhitelist={["*"]}
        allowFileAccess={isLocalFile}
        allowingReadAccessToURL={isLocalFile ? resolved.uri.replace(/\/[^/]*$/, "/") : undefined}
        automaticallyAdjustContentInsets={false}
        decelerationRate={webViewDecelerationRate}
        contentInsetAdjustmentBehavior="never"
        startInLoadingState
        onError={(event) =>
          setError(event.nativeEvent.description || gt`The PDF could not be loaded.`)
        }
        onHttpError={(event) =>
          setError(gt`The server returned HTTP ${{ statusCode: event.nativeEvent.statusCode }}.`)
        }
        renderLoading={() => <FilePreviewLoading message={gt`Loading PDF...`} background="card" />}
        style={{ flex: 1, backgroundColor: "transparent" }}
      />
    </View>
  );
}
