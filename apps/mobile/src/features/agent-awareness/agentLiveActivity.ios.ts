import { addPushToStartTokenListener } from "expo-widgets";
import AgentActivity, { type AgentActivityProps } from "../../widgets/AgentActivity";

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
