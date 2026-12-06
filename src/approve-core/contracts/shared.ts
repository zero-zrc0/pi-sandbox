/**
 * The one module that owns the capture/state identity sets and the small
 * helpers the contract modules share.
 *
 * `CAPTURES` is filled by `captureStep` and read by `prepareStep`; `STATES` is
 * filled by `prepareStep` and `applyNodeResult` and read by `applyNodeResult`,
 * `readyCallResults`, `mapCallReview` and `publishFinalResults`. Identity is
 * object identity, so every contract module must import these exact instances.
 * Do not create a second set, a registry class or a state service.
 */
import type { JsonValue } from "../../json";
import { isReasonCode, type Reason } from "../reasons";
import {
  MAX_REASON_LENGTH,
  type CallDecisionEntry,
  type CallDecisionState,
  type CallReason,
  type CallState,
  type Decision,
  type ReviewDecision,
} from "./types";

/** Capture objects created by `captureStep` in this process. */
export const CAPTURES = new WeakSet<object>();
/** Step-state objects created by `prepareStep`/`applyNodeResult` in this process. */
export const STATES = new WeakSet<object>();

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/** A decision a node may write; `unknown` is not one of them. */
export function isDecision(value: unknown): value is Decision {
  return value === "allow" || value === "ask" || value === "escalate" || value === "deny";
}

export function isCallDecisionState(value: unknown): value is CallDecisionState {
  return value === "unknown" || isDecision(value);
}

export function isCallDecisionEntry(value: unknown): value is CallDecisionEntry {
  return isRecord(value) && isDecision(value.decision) &&
    typeof value.toolCallId === "string";
}

export function isReviewDecision(value: unknown): value is ReviewDecision {
  return value === "approve" || value === "deny" || value === "defer";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) =>
    Object.prototype.hasOwnProperty.call(value, key));
}

export function validatedReason(value: unknown): Reason | undefined {
  if (!isRecord(value)) return undefined;
  const hasDetail = Object.prototype.hasOwnProperty.call(value, "detail");
  if (!hasExactKeys(value, hasDetail ? ["code", "detail"] : ["code"])) return undefined;
  if (!isReasonCode(value.code) || (hasDetail && typeof value.detail !== "string")) {
    return undefined;
  }
  const detail = value.detail as string | undefined;
  const clippedDetail = detail !== undefined && detail.length > MAX_REASON_LENGTH
    ? `${detail.slice(0, MAX_REASON_LENGTH - 3)}...`
    : detail;
  return freezeTree({
    code: value.code,
    ...(clippedDetail === undefined ? {} : { detail: clippedDetail }),
  });
}

export function freezeTree<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}

export function jsonBytes(value: JsonValue): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/**
 * The call decision state machine. `unknown` is the initial state only, `deny`
 * is terminal, and `escalate` never downgrades to `ask`.
 */
const TRANSITIONS: Readonly<Record<CallDecisionState, readonly CallDecisionState[]>> = Object.freeze({
  unknown: Object.freeze(["allow", "ask", "escalate", "deny"] as const),
  allow: Object.freeze(["ask", "escalate", "deny"] as const),
  ask: Object.freeze(["allow", "escalate", "deny"] as const),
  escalate: Object.freeze(["allow", "deny"] as const),
  deny: Object.freeze([] as const),
});

/** Whether one adopted decision may replace the call's current state. */
export function canTransitionCall(
  from: CallDecisionState,
  to: CallDecisionState,
): boolean {
  return (TRANSITIONS[from] as readonly CallDecisionState[]).includes(to);
}

/**
 * The host-execution upgrade: a call carrying a one-time execution request can
 * never stop at a plain ask, because the request itself is the escalation.
 */
export function upgradeForHostExecution(
  call: CallState,
  decision: Decision,
): Decision {
  return decision === "ask" && call.hostExecutionRequest !== undefined ? "escalate" : decision;
}

/**
 * The decision the call would resolve to if it were published now: an adopted
 * review overrides the rule decision, otherwise the rule decision stands.
 */
export function effectiveCallDecision(call: CallState): CallDecisionState {
  if (call.review !== undefined) {
    return call.review.decision === "approve" ? "allow" : "deny";
  }
  return call.decision;
}

/** A call is denied when its rule decision is deny or a review denied it. */
export function callDenied(call: CallState): boolean {
  return call.decision === "deny" || call.review?.decision === "deny";
}

/** A call still waits for a reviewer while it is an unreviewed ask/escalate. */
export function callPendingReview(call: CallState): boolean {
  return call.review === undefined && (call.decision === "ask" || call.decision === "escalate");
}

/** The call-level reason list of the current frozen state, for summaries. */
export function summaryReasons(call: CallState): readonly CallReason[] {
  const current = {
    decision: call.decision,
    ...(call.source.length === 0 ? {} : { nodeId: call.source }),
    ...(call.reason === undefined ? {} : { reason: call.reason }),
    ...(call.review === undefined ? {} : {
      review: {
        decision: call.review.decision,
        nodeId: call.review.nodeId,
        ...(call.review.reason === undefined ? {} : { reason: call.review.reason }),
      },
    }),
  };
  return Object.freeze([freezeTree(current)]);
}

/** True for the initial call history record `prepareStep` writes. */
export function isInitialCall(call: CallState): boolean {
  return call.history.length === 1 && call.history[0]?.nodeId === "structure-analysis";
}
