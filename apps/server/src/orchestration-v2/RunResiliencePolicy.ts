import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";

import { ZERO_PROGRESS_TIMEOUT_CODE } from "./ZeroProgressWatchdog.ts";

export const MAX_AUTO_RESUME_ATTEMPTS = 2;

export const AUTO_RESUME_CONTINUATION_PROMPT =
  "Continue the incomplete steps from where you left off without repeating completed work.";

const HARD_DENY_HTTP_STATUS = /\b(?:400|401|402|403|404|409|413|422)\b/u;
const RATE_LIMIT_HTTP_STATUS = /\b429\b/u;
const TRANSIENT_AUTO_RESUME_HTTP_STATUS = /\b(?:502|503|504|529)\b/u;
const RECOVERABLE_FAILOVER_HTTP_STATUS = /\b(?:429|500|502|503|504|520|521|522|523|524|529)\b/u;

const NON_RETRYABLE_CLIENT_PATTERNS = [
  /\b(?:unauthorized|forbidden|invalid[_ -]?api[_ -]?key|authentication[_ -]?error|permission[_ -]?denied)\b/iu,
  /\b(?:invalid[_ -]?request|bad[_ -]?request|malformed|schema validation|context[_ -]?length[_ -]?exceeded|request too large|payload too large)\b/iu,
  /\b(?:cancelled by user|canceled by user|stopped by user|user cancelled|user canceled|user interrupted)\b/iu,
];

const TRANSIENT_UPSTREAM_TEXT_PATTERNS = [
  /\b(?:bad gateway|service unavailable|gateway timeout|overloaded_error|overloaded)\b/iu,
];

const SSE_TRUNCATION_PATTERNS = [
  /provider event stream ended without a root terminal/iu,
  /provider event stream ended unexpectedly/iu,
  /event stream closed unexpectedly/iu,
  /\b(?:premature close|unexpected end of|incomplete chunked|econnreset|socket hang up|connection reset|stream ended unexpectedly|stream closed unexpectedly|sse.*(?:truncat|closed|ended|disconnect|abort))\b/iu,
];

const QUOTA_OR_RATE_LIMIT_PATTERNS = [
  /\b(?:rate[_ -]?limit|too many requests|quota|insufficient_quota|usage[_ -]?limit|credit balance|billing_hard_limit|capacity exhausted|overloaded_error|overloaded)\b/iu,
  /\b(?:internal[_ -]?server[_ -]?error|bad[_ -]?gateway|service[_ -]?unavailable|gateway[_ -]?timeout)\b/iu,
];

const PARTIAL_WORK_TOOL_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
]);

export function turnItemMarksPartialWork(item: OrchestrationV2TurnItem): boolean {
  if (PARTIAL_WORK_TOOL_TYPES.has(item.type)) return true;
  if (item.type === "assistant_message") return item.text.trim().length > 0;
  return false;
}

export type AutoResumeEligibility =
  | {
      readonly eligible: true;
      readonly reason: "watchdog_timeout" | "upstream_transient_http" | "sse_stream_truncated";
    }
  | {
      readonly eligible: false;
      readonly reason:
        | "not_failed"
        | "user_interrupted"
        | "missing_failure"
        | "attempt_limit_reached"
        | "non_retryable_error"
        | "rate_limited_or_quota"
        | "not_whitelisted";
    };

function failureDiagnosticText(failure: OrchestrationV2ProviderFailure): string {
  return [failure.code ?? "", failure.message].filter((part) => part.length > 0).join(" ");
}

export function classifyAutoResumeFailure(input: {
  readonly status: OrchestrationV2Run["status"];
  readonly failure: OrchestrationV2ProviderFailure | null;
  readonly watchdogTimedOut: boolean;
  readonly userInterrupted: boolean;
  readonly priorAttempts: number;
  readonly maxAttempts?: number;
}): AutoResumeEligibility {
  if (input.userInterrupted) {
    return { eligible: false, reason: "user_interrupted" };
  }
  if (input.status !== "failed") {
    return { eligible: false, reason: "not_failed" };
  }
  const maxAttempts = input.maxAttempts ?? MAX_AUTO_RESUME_ATTEMPTS;
  if (input.priorAttempts >= maxAttempts) {
    return { eligible: false, reason: "attempt_limit_reached" };
  }
  if (input.watchdogTimedOut || input.failure?.code === ZERO_PROGRESS_TIMEOUT_CODE) {
    return { eligible: true, reason: "watchdog_timeout" };
  }
  if (input.failure === null) {
    return { eligible: false, reason: "missing_failure" };
  }
  const { failure } = input;
  const text = failureDiagnosticText(failure);
  if (
    failure.class === "permission_error" ||
    failure.class === "validation_error" ||
    HARD_DENY_HTTP_STATUS.test(text) ||
    NON_RETRYABLE_CLIENT_PATTERNS.some((pattern) => pattern.test(text))
  ) {
    return { eligible: false, reason: "non_retryable_error" };
  }
  if (failure.class === "usage_limit" || RATE_LIMIT_HTTP_STATUS.test(text)) {
    return { eligible: false, reason: "rate_limited_or_quota" };
  }
  if (
    TRANSIENT_AUTO_RESUME_HTTP_STATUS.test(text) ||
    TRANSIENT_UPSTREAM_TEXT_PATTERNS.some((pattern) => pattern.test(text))
  ) {
    return { eligible: true, reason: "upstream_transient_http" };
  }
  if (
    failure.code === "sse_truncated" ||
    failure.code === "stream_truncated" ||
    SSE_TRUNCATION_PATTERNS.some((pattern) => pattern.test(text))
  ) {
    return { eligible: true, reason: "sse_stream_truncated" };
  }
  return { eligible: false, reason: "not_whitelisted" };
}

export type ModelChainFailoverEligibility =
  | {
      readonly eligible: true;
      readonly reason: "rate_limit" | "overloaded" | "upstream_5xx" | "quota_exhausted";
    }
  | {
      readonly eligible: false;
      readonly reason:
        | "not_failed"
        | "user_interrupted"
        | "missing_failure"
        | "non_recoverable_error"
        | "not_failover_failure";
    };

export function classifyModelChainFailoverFailure(input: {
  readonly status: OrchestrationV2Run["status"];
  readonly failure: OrchestrationV2ProviderFailure | null;
  readonly userInterrupted: boolean;
}): ModelChainFailoverEligibility {
  if (input.userInterrupted) {
    return { eligible: false, reason: "user_interrupted" };
  }
  if (input.status !== "failed") {
    return { eligible: false, reason: "not_failed" };
  }
  if (input.failure === null) {
    return { eligible: false, reason: "missing_failure" };
  }
  const { failure } = input;
  const text = failureDiagnosticText(failure);
  if (
    failure.class === "permission_error" ||
    failure.class === "validation_error" ||
    HARD_DENY_HTTP_STATUS.test(text) ||
    NON_RETRYABLE_CLIENT_PATTERNS.some((pattern) => pattern.test(text))
  ) {
    return { eligible: false, reason: "non_recoverable_error" };
  }
  if (
    failure.class === "usage_limit" ||
    /\b(?:quota|insufficient_quota|usage[_ -]?limit|credit balance|billing_hard_limit)\b/iu.test(
      text,
    )
  ) {
    return { eligible: true, reason: "quota_exhausted" };
  }
  if (
    RATE_LIMIT_HTTP_STATUS.test(text) ||
    /\b(?:rate[_ -]?limit|too many requests)\b/iu.test(text)
  ) {
    return { eligible: true, reason: "rate_limit" };
  }
  if (/\b529\b/u.test(text) || /\b(?:overloaded_error|overloaded)\b/iu.test(text)) {
    return { eligible: true, reason: "overloaded" };
  }
  if (
    RECOVERABLE_FAILOVER_HTTP_STATUS.test(text) ||
    QUOTA_OR_RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(text))
  ) {
    return { eligible: true, reason: "upstream_5xx" };
  }
  return { eligible: false, reason: "not_failover_failure" };
}

/** Never replays the original user prompt once any assistant output or tool call occurred. */
export function buildAutoResumePrompt(input: {
  readonly hasPartialOutputOrToolCalls: boolean;
}): string {
  return input.hasPartialOutputOrToolCalls
    ? AUTO_RESUME_CONTINUATION_PROMPT
    : "Continue where you left off.";
}
