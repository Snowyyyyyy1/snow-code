import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { Children } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native", () => ({ View: Children }));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  // The testing entry renders the English source with no provider and no React.
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mFallback };
});
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label }: { label: string }) => <button>{label}</button>,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("./ConnectionTraceId", () => ({ ConnectionTraceId: () => null }));
vi.mock("@t3tools/client-runtime/connection", () => ({ connectionErrorText: () => null }));

import { EnvironmentConnectionNotice } from "./EnvironmentConnectionNotice";

const connection = (phase: EnvironmentConnectionPresentation["phase"]) =>
  ({ phase }) as EnvironmentConnectionPresentation;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const render = (phase: EnvironmentConnectionPresentation["phase"]) => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const show = (next: EnvironmentConnectionPresentation["phase"]) =>
    act(() =>
      root.render(
        <EnvironmentConnectionNotice
          environmentLabel="Mac mini"
          connection={connection(next)}
          resource="terminal"
          onRetry={() => {}}
        />,
      ),
    );
  show(phase);
  return { container, show, unmount: () => act(() => root.unmount()) };
};

it("waits two seconds before telling a reconnect, so a brief switch never flashes", () => {
  const notice = render("reconnecting");
  expect(notice.container.textContent).toBe("");
  act(() => vi.advanceTimersByTime(1_900));
  expect(notice.container.textContent).toBe("");
  act(() => vi.advanceTimersByTime(200));
  expect(notice.container.textContent).toContain("Reconnecting to");
  notice.unmount();
});

it("tells an offline device at once", () => {
  const notice = render("offline");
  expect(notice.container.textContent).toContain("You are offline");
  notice.unmount();
});
