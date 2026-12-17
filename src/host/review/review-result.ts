import type { ToolElevationRequest } from "../../approve-chain";
import type { ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { sentenceFor } from "#approve-chain/contracts/decision-reasons";
import type { Reason, ReasonCode } from "#approve-chain/contracts";
import type { StepBlockedReason, StepOutcome } from "#approve-chain/index";
import type { ReviewAnswer } from "./call-review";

function blockedReason(code: ReasonCode, detail: string): Reason {
  return { code, detail };
}

export function reasonForBlockedOutcome(reason: StepBlockedReason): Reason {
  switch (reason) {
    case "approval-unavailable":
    case "disposed":
      return blockedReason("APPROVAL_CHANNEL_UNAVAILABLE", reason);
    case "invalid-input":
    case "capture-mismatch":
    case "unknown-step":
    case "unknown-call":
    case "duplicate-step":
      return blockedReason("HOST_CHECK_FAILED", reason);
    default:
      return blockedReason("APPROVAL_ERROR", reason);
  }
}

/**
 * Map one published step outcome onto the host answer.
 *
 * The host executes a tool by itself only for an approved elevation: a final
 * `allow` on a call that carries a host-execution request. Every unresolved
 * `escalate` is a block — an elevation request that no approver resolved
 * cannot cross the sandbox boundary, and an ordinary call may never receive
 * host execution in the first place.
 */
export function answerFor(
  outcome: StepOutcome | { readonly decision: "reason"; readonly reason: Reason },
  executionRequest?: ToolElevationRequest,
): ReviewAnswer {
  if (outcome.decision === "reason") {
    return blockedWithReason(outcome.reason);
  }
  if (outcome.decision === "blocked") {
    return blockedWithReason(reasonForBlockedOutcome(outcome.reason));
  }
  if (outcome.decision === "deny") {
    const reviewDenial = outcome.reasons.find((entry) => entry.review?.decision === "deny")?.review?.reason;
    const deniedReason = outcome.reasons.find((entry) => entry.decision === "deny")?.reason;
    const reason = reviewDenial ?? deniedReason;
    return typeof reason === "object" && reason !== null
      ? blockedWithReason(reason)
      : { block: true, reason: sentenceFor("UNKNOWN_DENIED") };
  }
  if (outcome.decision === "escalate") {
    return blockedAnswer(
      executionRequest === undefined ? "ORDINARY_HOST_FORBIDDEN" : "HOST_EXECUTION_UNAVAILABLE",
    );
  }
  return executionRequest === undefined
    ? undefined
    : { kind: "host-execution", reason: executionRequest.reason };
}

/** Keep the structured code beside the sentence so the deny audit can name it. */
function blockedWithReason(reason: Reason): { block: true; reason: string; reasonCode: Reason["code"]; reasonDetail?: string } {
  return {
    block: true,
    reason: reason.code === "AUTO_REVIEW_DENIED" && reason.detail
      ? `Auto-review denied.\n${reason.detail.startsWith("Reason:") ? reason.detail : `Reason: ${reason.detail}`}`
      : sentenceFor(reason.code),
    reasonCode: reason.code,
    ...(reason.detail === undefined || reason.detail.length === 0 ? {} : { reasonDetail: reason.detail }),
  };
}

export function blockedAnswer(code: Reason["code"], detail = ""): {
  block: true;
  reason: string;
  reasonCode: Reason["code"];
  reasonDetail?: string;
} {
  return blockedWithReason({ code, detail });
}

export function toToolCallResult(answer: ReviewAnswer): ToolCallEventResult | undefined {
  if (answer === undefined) return undefined;
  if ("kind" in answer && answer.kind === "host-execution") {
    return blockedAnswer("HOST_EXECUTION_UNAVAILABLE");
  }
  return { block: true, reason: answer.reason };
}
