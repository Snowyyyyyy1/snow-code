import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { initializeGT } from "gt-react-native/testing";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vite-plus/test";

import zh from "../../i18n/translations/zh.json";

const harness = vi.hoisted(() => ({
  webview: null as null | {
    source: { uri: string };
    onShouldStartLoadWithRequest: (request: { url: string; isTopFrame?: boolean }) => boolean;
  },
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: Record<string, unknown>) => {
    harness.webview = props as never;
    return <div />;
  },
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/LoadingStrip", () => ({ LoadingStrip: () => null }));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../components/PdfPreview", () => ({ PdfPreview: () => null }));
vi.mock("./FilePreviewFeedback", () => ({ FilePreviewLoading: () => null }));
vi.mock("../../lib/backHandler", () => ({ useHardwareBack: () => {} }));
vi.mock("../../lib/pdfPreview", () => ({
  isPdfPreviewUri: (uri: string) => /\.pdf$/i.test(new URL(uri).pathname),
}));
vi.mock("../../lib/webViewDecelerationRate", () => ({ webViewDecelerationRate: 0.9 }));
vi.mock("../../components/ui/useBarInset", () => ({ useContentTopInset: () => 0 }));
vi.mock("../../native/hostKeyTransport", () => ({
  pinnedHostUrl: (url: string) => {
    if (url.includes("down.test")) throw new Error("forwarder unavailable");
    return url.startsWith("https://host.test/")
      ? url.replace("https://host.test/", "http://127.0.0.1:12345/token/")
      : url;
  },
}));

import { WorkspaceFileWebPreview } from "./WorkspaceFileWebPreview";

// The testing entry renders this catalog with no provider and no native module.
beforeAll(() => initializeGT({ defaultLocale: "en", locale: "zh", translations: { zh } }));
afterAll(() => initializeGT());

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

async function render(uri: string) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<WorkspaceFileWebPreview uri={uri} />);
  });
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  container?.remove();
  container = null;
  root = null;
  harness.webview = null;
});

it("loads the document through the pinning forwarder and rewrites pinned top-frame navigations", async () => {
  await render("https://host.test/file.html");
  expect(harness.webview?.source.uri).toBe("http://127.0.0.1:12345/token/file.html");
  const shouldStart = harness.webview!.onShouldStartLoadWithRequest;

  expect(shouldStart({ url: "https://unrelated.test/page", isTopFrame: true })).toBe(true);
  expect(shouldStart({ url: "http://127.0.0.1:12345/token/file.html", isTopFrame: true })).toBe(
    true,
  );

  await act(async () => {
    expect(shouldStart({ url: "https://host.test/linked.html", isTopFrame: true })).toBe(false);
  });
  expect(harness.webview?.source.uri).toBe("http://127.0.0.1:12345/token/linked.html");
});

it("blocks pinned subframe navigations without rewriting them", async () => {
  await render("https://host.test/file.html");
  const shouldStart = harness.webview!.onShouldStartLoadWithRequest;
  expect(shouldStart({ url: "https://host.test/frame.html", isTopFrame: false })).toBe(false);
  expect(harness.webview?.source.uri).toBe("http://127.0.0.1:12345/token/file.html");
});

it("shows an error instead of the WebView when the pinned route is down", async () => {
  await render("https://down.test/file.html");
  expect(harness.webview).toBeNull();
  expect(container?.textContent).toContain("到此环境的安全连接尚未就绪");
});
