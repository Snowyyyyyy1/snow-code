import { requireOptionalNativeModule } from "expo";
import { addPushToStartTokenListener } from "expo-widgets";
import AgentActivity, { type AgentActivityProps } from "../../widgets/AgentActivity";
import type { AgentLiveActivityDirectReporterConfig } from "./agentLiveActivity";

interface ExpoWidgetsDirectReporterNative {
  readonly configureDirectPushReporter?: (config: AgentLiveActivityDirectReporterConfig) => void;
  readonly clearDirectPushReporter?: () => void;
}

const expoWidgetsNative =
  requireOptionalNativeModule<ExpoWidgetsDirectReporterNative>("ExpoWidgets");

export function configureAgentLiveActivityDirectReporter(
  config: AgentLiveActivityDirectReporterConfig,
): void {
  try {
    expoWidgetsNative?.configureDirectPushReporter?.(config);
  } catch {
    // Older binaries without native background reporting keep working via JS sync.
  }
}

export function clearAgentLiveActivityDirectReporter(): void {
  try {
    expoWidgetsNative?.clearDirectPushReporter?.();
  } catch {
    // Best-effort cleanup on older binaries.
  }
}

export function dismissEndedAgentLiveActivities() {
  AgentActivity.dismissEnded();
}

export function getAgentLiveActivities() {
  return AgentActivity.getInstances();
}

export function startAgentLiveActivity(props: AgentActivityProps, staleDate?: Date) {
  return AgentActivity.start(props, undefined, staleDate);
}

export function addAgentLiveActivityPushToStartTokenListener(
  listener: (token: string) => void,
): () => void {
  const subscription = addPushToStartTokenListener((event) => {
    const token = event.activityPushToStartToken?.trim();
    if (token) listener(token);
  });
  return () => {
    subscription.remove();
  };
}
