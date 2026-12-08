import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    onRemoveEnvironmentPress: vi.fn(),
    onReconnectEnvironment: vi.fn(),
    onSetEnvironmentEnabled: vi.fn(),
    onSetEnvironmentPinned: vi.fn(),
    onUpdateEnvironment: vi.fn(),
    environment: {
      environmentId: "env-1" as EnvironmentId,
      environmentLabel: "Mac mini",
      displayUrl: "https://mini.relay.example.com",
      connectionState: "error" as const,
      connectionError: "Disconnected",
      connectionErrorTraceId: null,
      isEnabled: true,
      isPinned: false,
      isRelayManaged: false,
    },
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Platform: { OS: "ios" },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { readonly __kind?: string }) => {
    if (atom?.__kind === "sessionResult") return AsyncResult.initial();
    if (atom?.__kind === "updateState") return { status: "idle" };
    return null;
  },
  useAtom: () => [AsyncResult.initial(), vi.fn()],
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../../i18n/messages", () => ({ m: (value: unknown) => String(value) }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: vi.fn() } }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationAtom: () => ({}) },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => ({ __kind: "config" }),
    updateStateAtom: () => ({ __kind: "updateState" }),
    updateServer: {},
    updateProvider: {},
    refreshProviders: {},
  },
}));
vi.mock("../../state/session", () => ({
  environmentSession: {
    sessionStateValueAtom: () => ({ __kind: "session" }),
    sessionStateAtom: () => ({ __kind: "sessionResult" }),
  },
  useEnvironmentScope: () => false,
  readEnvironmentScope: () => false,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnections: () => ({
    connectedEnvironments: [mocks.environment],
    onRemoveEnvironmentPress: mocks.onRemoveEnvironmentPress,
    onReconnectEnvironment: mocks.onReconnectEnvironment,
    onSetEnvironmentEnabled: mocks.onSetEnvironmentEnabled,
    onSetEnvironmentPinned: mocks.onSetEnvironmentPinned,
    onUpdateEnvironment: mocks.onUpdateEnvironment,
  }),
}));
vi.mock("../connection/ConnectionEnvironmentRow", () => ({
  ConnectionEnvironmentRow: () => <div data-testid="connection-row" />,
}));
vi.mock("./EnvironmentRoutesSection", () => ({ EnvironmentRoutesSection: () => null }));
vi.mock("./OutdatedServerUpdateSection", () => ({ OutdatedServerUpdateSection: () => null }));
vi.mock("./environmentUpdateCheck", () => ({
  environmentReleaseCheckAtom: () => ({}),
  releaseCheckValue: () => null,
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("./components/SettingsSwitchRow", () => ({ SettingsSwitchRow: () => null }));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({
    label,
    tone,
    onPress,
  }: {
    label: string;
    tone?: string;
    onPress: () => void;
  }) => (
    <button type="button" data-tone={tone} onClick={onPress}>
      {label}
    </button>
  ),
}));

import { SettingsEnvironmentDetailRouteScreen } from "./SettingsEnvironmentDetailRouteScreen";

describe("SettingsEnvironmentDetailRouteScreen", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.onRemoveEnvironmentPress.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("renders a top-level destructive Remove environment action even while disconnected", () => {
    act(() =>
      root.render(
        <SettingsEnvironmentDetailRouteScreen
          route={{ params: { environmentId: EnvironmentId.make("env-1") } }}
        />,
      ),
    );

    const removeButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Remove environment",
    );
    expect(removeButton).toBeDefined();
    expect(removeButton?.dataset.tone).toBe("danger");

    act(() => {
      removeButton?.click();
    });
    expect(mocks.onRemoveEnvironmentPress).toHaveBeenCalledWith(EnvironmentId.make("env-1"));
  });
});
