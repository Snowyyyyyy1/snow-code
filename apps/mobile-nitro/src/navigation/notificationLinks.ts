import { type AppLink, parseAppLink } from "./appLinks.ts";

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asObject(value: unknown): Readonly<Record<string, unknown>> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Readonly<Record<string, unknown>>;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Readonly<Record<string, unknown>>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function resolveFromPayload(record: Readonly<Record<string, unknown>>): AppLink | null {
  const deepLink =
    nonEmptyString(record.deepLink) ??
    nonEmptyString(record.deep_link) ??
    nonEmptyString(record.alert_path) ??
    nonEmptyString(record.activity_path);
  if (deepLink !== null && !/[?#]/.test(deepLink)) {
    const link = parseAppLink(deepLink);
    if (link?.kind === "thread") return link;
  }
  const environmentId =
    nonEmptyString(record.environmentId) ?? nonEmptyString(record.environment_id);
  const threadId = nonEmptyString(record.threadId) ?? nonEmptyString(record.thread_id);
  if (environmentId !== null && threadId !== null) {
    return { kind: "thread", environmentId, threadId };
  }
  return null;
}

/**
 * The thread a tapped notification opens, from the relay's `{ environmentId, threadId, deepLink }`
 * body (iOS `T3AppEvents` and Android `T3AndroidNotificationBridge`). Only thread links are followed.
 */
export function notificationLinkFromBody(body: string): AppLink | null {
  const data = asObject(body);
  if (data === null) return null;
  const direct = resolveFromPayload(data);
  if (direct !== null) return direct;
  const nestedBody = asObject(data.body);
  if (nestedBody !== null) {
    const fromBody = resolveFromPayload(nestedBody);
    if (fromBody !== null) return fromBody;
  }
  const nestedData = asObject(data.data);
  if (nestedData !== null) {
    const fromData = resolveFromPayload(nestedData);
    if (fromData !== null) return fromData;
  }
  return null;
}
