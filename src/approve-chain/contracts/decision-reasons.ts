const REASON_SENTENCES = {
  MODE_READ_ONLY_DENIED: "Read-only mode denied this call.",
  MODE_ELEVATION_DENIED: "Mode policy denied this elevation.",
  RULE_DENIED: "Danger denied.",
  DANGER_DENIED: "Danger denied.",
  SENSITIVE_PATH_DENIED: "Sensitive path denied.",
  SANDBOX_DENIED_OUTSIDE: "Sandbox denied: outside project. Try to use request_tool_elevation.",
  SANDBOX_DENIED: "Sandbox denied: this call is outside the sandbox scope.",
  HOST_CHECK_FAILED: "Host check failed.",
  HUMAN_DENIED: "Human denied.",
  AUTO_REVIEW_DENIED: "Auto-review denied.",
  APPROVAL_CHANNEL_UNAVAILABLE: "Approval channel unavailable.",
  APPROVAL_ERROR: "The approval check failed.",
  APPROVAL_TIMEOUT: "Waiting for approval timed out.",
  UNKNOWN_DENIED: "Unknown reason denied.",
  HOST_EXECUTION_UNAVAILABLE: "Host execution is not available for this call.",
  ORDINARY_HOST_FORBIDDEN: "This call cannot run with host permissions. Try to use request_tool_elevation.",
} as const;

export type ReasonCode = keyof typeof REASON_SENTENCES;

export interface Reason {
  readonly code: ReasonCode;
  readonly detail?: string;
}

export function isReasonCode(value: unknown): value is ReasonCode {
  return typeof value === "string" && Object.hasOwn(REASON_SENTENCES, value);
}

export function sentenceFor(code: ReasonCode): string {
  return REASON_SENTENCES[code];
}
