import type { ReactNode } from "react";
import { act, useImperativeHandle } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface CapturedWebViewProps {
  source?: { uri?: string; html?: string; baseUrl?: string };
  onShouldStartLoadWithRequest?: (request: { url: string; isTopFrame?: boolean }) => boolean;
  onLoadEnd?: () => void;
}

const harness = vi.hoisted(() => ({
  e2eeFetch: vi.fn<typeof globalThis.fetch>(),
  isE2eeOrigin: vi.fn<(url: string) => boolean>(() => false),
  injectJavaScript: vi.fn<(script: string) => void>(),
  lastWebViewProps: null as CapturedWebViewProps | null,
  appearance: {
    themeId: "default",
    themeAppearance: "dark" as const,
    themeVariables: { "--background": "#111111", "--foreground": "#ffffff" },
    systemColorsActive: false,
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Platform: { OS: "ios" },
    Pressable: ({ children }: { children?: ReactNode }) => <button>{children}</button>,
    View,
  };
});
vi.mock("react-native-webview", () => ({
  WebView: (
    props: CapturedWebViewProps & {
      ref?: React.Ref<{ injectJavaScript: (script: string) => void }>;
    },
  ) => {
    harness.lastWebViewProps = props;
    useImperativeHandle(props.ref, () => ({
      injectJavaScript: harness.injectJavaScript,
    }));
    return <div data-testid="webview" />;
  },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  return { ...gt, useGT: () => gt.mFallback };
});
vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <div data-testid="spinner" />,
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: () => null,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/FilePreviewModal", () => ({
  FilePreviewModal: () => null,
}));
vi.mock("../../lib/e2eeFetch", () => ({
  e2eeFetch: harness.e2eeFetch,
  isE2eeOrigin: harness.isE2eeOrigin,
}));
vi.mock("../../native/useOpenPullRequest", () => ({
  useOpenPullRequest: () => vi.fn(),
}));
vi.mock("../../state/assets", () => ({
  useAssetUrlState: () => ({ _tag: "Loading" }),
  useRefreshAssetUrl: () => async () => null,
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => harness.appearance,
}));

import { HtmlRenderWebView } from "./HtmlRenderWebView";

async function renderView(element: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  return {
    container,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

beforeEach(() => {
  harness.e2eeFetch.mockReset();
  harness.isE2eeOrigin.mockReset().mockReturnValue(false);
  harness.injectJavaScript.mockReset();
  harness.lastWebViewProps = null;
});

describe("HtmlRenderWebView E2EE support", () => {
  it("loads E2EE HTML via e2eeFetch into source.html, allows about:blank, and posts theme onLoadEnd", async () => {
    const uri = "https://e2ee.example.test/api/assets/render.html?token=abc";
    harness.isE2eeOrigin.mockReturnValue(true);
    harness.e2eeFetch.mockResolvedValue(
      new Response("<html><body><h1>Chart</h1></body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    );

    const view = await renderView(<HtmlRenderWebView uri={uri} title="Chart" nested />);
    try {
      expect(harness.e2eeFetch).toHaveBeenCalledTimes(1);
      expect(harness.e2eeFetch).toHaveBeenCalledWith(
        uri,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      const props = harness.lastWebViewProps;
      expect(props).not.toBeNull();
      expect(props?.source?.html).toBe("<html><body><h1>Chart</h1></body></html>");
      expect(props?.source?.baseUrl).toMatch(
        /^https:\/\/e2ee\.example\.test\/api\/assets\/render\.html\?token=abc#/,
      );
      expect(props?.source?.uri).toBeUndefined();

      expect(props?.onShouldStartLoadWithRequest?.({ url: "about:blank", isTopFrame: true })).toBe(
        true,
      );
      expect(props?.onShouldStartLoadWithRequest?.({ url: `${uri}#hash`, isTopFrame: true })).toBe(
        true,
      );
      expect(
        props?.onShouldStartLoadWithRequest?.({
          url: "https://evil.example.test/",
          isTopFrame: true,
        }),
      ).toBe(false);

      await act(async () => {
        props?.onLoadEnd?.();
      });
      expect(harness.injectJavaScript).toHaveBeenCalledTimes(1);
      expect(harness.injectJavaScript.mock.calls[0]?.[0]).toContain("window.postMessage(");
    } finally {
      await view.unmount();
    }
  });

  it("reports onLoadError when e2eeFetch returns a non-OK response", async () => {
    const uri = "https://e2ee.example.test/api/assets/missing.html";
    harness.isE2eeOrigin.mockReturnValue(true);
    harness.e2eeFetch.mockResolvedValue(new Response("not found", { status: 404 }));
    const onLoadError = vi.fn();

    const view = await renderView(
      <HtmlRenderWebView uri={uri} title="Missing" nested onLoadError={onLoadError} />,
    );
    try {
      expect(onLoadError).toHaveBeenCalledTimes(1);
      expect(harness.lastWebViewProps).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it("uses source.uri directly without e2eeFetch for non-E2EE origins", async () => {
    const uri = "https://plain.example.test/api/assets/render.html";
    harness.isE2eeOrigin.mockReturnValue(false);

    const view = await renderView(<HtmlRenderWebView uri={uri} title="Plain" nested />);
    try {
      expect(harness.e2eeFetch).not.toHaveBeenCalled();
      expect(harness.lastWebViewProps?.source?.uri).toMatch(
        /^https:\/\/plain\.example\.test\/api\/assets\/render\.html#/,
      );
      expect(harness.lastWebViewProps?.source?.html).toBeUndefined();
    } finally {
      await view.unmount();
    }
  });
});
