import type { LiveActivity } from "expo-widgets";
import type { AgentActivityProps } from "../../widgets/AgentActivity";

export function dismissEndedAgentLiveActivities(): void {}

export function getAgentLiveActivities(): Array<LiveActivity<AgentActivityProps>> {
  return [];
}

export function startAgentLiveActivity(
  _props: AgentActivityProps,
  _staleDate?: Date,
): LiveActivity<AgentActivityProps> | null {
  return null;
}

export interface AgentLiveActivityDirectReporterConfig {
  readonly url: string;
  readonly bearerToken: string;
  readonly deviceId: string;
  readonly bundleId: string;
  readonly apsEnvironment: "sandbox" | "production";
}

export function configureAgentLiveActivityDirectReporter(
  _config: AgentLiveActivityDirectReporterConfig,
): void {}

export function clearAgentLiveActivityDirectReporter(): void {}

export function addAgentLiveActivityPushToStartTokenListener(
  _listener: (token: string) => void,
): () => void {
  return () => {};
}
