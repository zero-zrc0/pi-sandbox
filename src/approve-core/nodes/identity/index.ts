import {
  MAX_REASON_LENGTH,
  type CallState,
  type CapturedDirectCall,
  type StepCapture,
  type StepState,
  type CallDecisionEntry,
  type UnitState,
  type Reason,
} from "#approve-core/contracts";
import { isReasonCode } from "#approve-core/reasons";
import type { ChainNode, StepContext } from "#approve-core/runtime";
import { createBuiltinApprovalNode } from "#approve-core/approval-node";
import { BUILTIN_IDENTITY_NODE } from "#approve-core/node-ids";
import { jsonDigest } from "../../../json";

/**
 * Identity and integrity node.
 *
 * Identity is established from facts the runtime already froze, not from a second
 * mutable registry: the capture's step metadata and call digests, the current
 * state's re-computed digest, and each call's argument digest, decision history
 * and analysis units. If the step cannot be tied to the capture, or a call
 * cannot be tied to its original frozen call, the affected original call is
 * denied as a whole. A unit-level inconsistency also denies its whole call: a
 * unit is analysis metadata, never an independently executable action.
 */

export interface IdentityNodeOptions {
  /** Optional expected host facts; a mismatch denies the whole step. */
  readonly expected?: {
    readonly stepKey?: string;
    readonly sessionId?: string;
    readonly sourceEntryId?: string;
  };
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function validReason(value: unknown, required: boolean): value is string | Reason | undefined {
  if (value === undefined) return !required;
  if (typeof value === "string") return value.length > 0 && value.length <= MAX_REASON_LENGTH;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const reason = value as Record<string, unknown>;
  const hasDetail = Object.hasOwn(reason, "detail");
  const keys = Object.keys(reason);
  return keys.length === (hasDetail ? 2 : 1) &&
    isReasonCode(reason.code) &&
    (!hasDetail || (typeof reason.detail === "string" && reason.detail.length <= MAX_REASON_LENGTH));
}

function safeDigest(value: unknown): string | undefined {
  try {
    return jsonDigest(value);
  } catch {
    return undefined;
  }
}

const DECISION_STATES: ReadonlySet<string> = new Set(["unknown", "allow", "ask", "escalate", "deny"]);

function captureFacts(capture: StepCapture): Record<string, unknown> {
  return {
    stepKey: capture.stepKey,
    sessionId: capture.sessionId,
    sourceEntryId: capture.sourceEntryId,
    manifestRevision: capture.manifestRevision,
    complete: true,
    directCalls: capture.directCalls,
  };
}

function captureCallFacts(call: CapturedDirectCall): Record<string, unknown> {
  return {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    arguments: call.arguments,
    argumentsDigest: call.argumentsDigest,
    ...(call.hostExecutionRequest === undefined
      ? {}
      : { hostExecutionRequest: call.hostExecutionRequest }),
    ...(call.parentToolCallId === undefined
      ? {}
      : { parentToolCallId: call.parentToolCallId }),
  };
}

function stateFacts(state: StepState): Record<string, unknown> {
  return {
    stepKey: state.stepKey,
    sessionId: state.sessionId,
    sourceEntryId: state.sourceEntryId,
    captureDigest: state.captureDigest,
    revision: state.revision,
    calls: state.calls,
  };
}

/** A unit is analysis metadata: an id and the description the analysis wrote. */
function verifyUnit(unit: UnitState): readonly string[] {
  const issues: string[] = [];
  if (!nonEmpty(unit.unitId)) issues.push("unit-id");
  if (typeof unit.reason !== "string" || unit.reason.length === 0 ||
      unit.reason.length > MAX_REASON_LENGTH) {
    issues.push("unit-reason");
  }
  return issues;
}

function verifyCallHistory(call: CallState, revision: number): readonly string[] {
  const issues: string[] = [];
  if (!DECISION_STATES.has(call.decision)) issues.push("call-decision");
  if (!nonEmpty(call.source)) issues.push("call-source");
  if (!validReason(call.reason, call.decision !== "allow" && call.decision !== "unknown")) {
    issues.push("call-reason");
  }
  if (!Array.isArray(call.history) || call.history.length === 0) {
    issues.push("call-history");
    return issues;
  }
  const first = call.history[0];
  if (
    first.revision !== 1 ||
    first.nodeId !== "structure-analysis" ||
    first.decision !== "unknown" ||
    !validReason(first.reason, true)
  ) {
    issues.push("call-origin");
  }
  // The initial record is `unknown` by design and its legality is checked by
  // `call-origin` above; the "a node never writes unknown" rule only applies to
  // the records a node appended after the analysis start.
  for (let index = 1; index < call.history.length; index += 1) {
    const record = call.history[index]!;
    if (
      typeof record.revision !== "number" ||
      !Number.isSafeInteger(record.revision) ||
      record.revision < 1 ||
      record.revision > revision ||
      typeof record.nodeId !== "string" ||
      record.nodeId.length === 0 ||
      !DECISION_STATES.has(record.decision) ||
      record.decision === "unknown" ||
      !validReason(record.reason, record.decision !== "allow")
    ) {
      issues.push(`call-history-${index}`);
      break;
    }
    const previous = call.history[index - 1]!;
    if (record.revision < previous.revision) {
      issues.push("call-history-order");
      break;
    }
  }
  const last = call.history.at(-1);
  if (last && (last.decision !== call.decision || last.nodeId !== call.source)) {
    issues.push("call-current-state");
  }
  if (call.review !== undefined) {
    const review = call.review;
    if (
      (review.decision !== "approve" && review.decision !== "deny") ||
      !nonEmpty(review.nodeId) ||
      typeof review.revision !== "number" ||
      review.revision > revision ||
      !validReason(review.reason, review.decision === "deny")
    ) {
      issues.push("call-review");
    }
  }
  return issues;
}

function verifyCall(
  captureCall: CapturedDirectCall | undefined,
  call: CallState,
  revision: number,
): readonly string[] {
  if (!captureCall) return ["call-missing-from-capture"];
  const issues: string[] = [];
  if (call.toolCallId !== captureCall.toolCallId) issues.push("call-id");
  if (call.toolName !== captureCall.toolName) issues.push("call-tool");
  if (call.parentToolCallId !== captureCall.parentToolCallId) issues.push("call-parent");
  if (call.argumentsDigest !== captureCall.argumentsDigest) issues.push("call-arguments-digest");
  if (safeDigest(call.arguments) !== call.argumentsDigest) issues.push("call-arguments-frozen");
  if (call.digest !== captureCall.digest) issues.push("call-digest");
  if (safeDigest(captureCallFacts(call)) !== call.digest) issues.push("call-digest-frozen");
  if ((call.hostExecutionRequest === undefined) !== (captureCall.hostExecutionRequest === undefined)) {
    issues.push("call-host-execution");
  }
  if (call.hostExecutionRequest !== undefined && call.decision === "ask") {
    // The contract upgrades a host-execution ask to escalate; seeing an ask
    // means somebody bypassed the call state machine.
    issues.push("call-host-execution-ask");
  }
  if (!Array.isArray(call.units) || call.units.length === 0) {
    issues.push("call-without-unit");
    return issues;
  }
  const seenUnits = new Set<string>();
  for (const unit of call.units) {
    if (seenUnits.has(unit.unitId)) {
      issues.push(`unit:${unit.unitId || "<empty>"}:unit-duplicate`);
      break;
    }
    seenUnits.add(unit.unitId);
    const unitIssues = verifyUnit(unit);
    if (unitIssues.length > 0) {
      issues.push(`unit:${unit.unitId || "<empty>"}:${unitIssues[0]}`);
      break;
    }
  }
  issues.push(...verifyCallHistory(call, revision));
  return issues;
}

interface IdentityAnalysis {
  readonly stepIssues: readonly string[];
  readonly callIssues: ReadonlyMap<string, readonly string[]>;
}

function analyzeIdentity(capture: StepCapture, state: StepState): IdentityAnalysis {
  const stepIssues: string[] = [];
  const callIssues = new Map<string, readonly string[]>();

  if (safeDigest(captureFacts(capture)) !== capture.digest) {
    stepIssues.push("capture-digest");
  }
  for (const directCall of capture.directCalls) {
    if (safeDigest(captureCallFacts(directCall)) !== directCall.digest) {
      stepIssues.push(`capture-call:${directCall.toolCallId}`);
    }
  }

  if (
    state.stepKey !== capture.stepKey ||
    state.sessionId !== capture.sessionId ||
    state.sourceEntryId !== capture.sourceEntryId ||
    state.captureDigest !== capture.digest
  ) {
    stepIssues.push("metadata");
  }
  if (!Number.isSafeInteger(state.revision) || state.revision < 1) {
    stepIssues.push("revision");
  }
  if (safeDigest(stateFacts(state)) !== state.digest) {
    stepIssues.push("state-digest");
  }

  const capturedById = new Map(
    capture.directCalls.map((call) => [call.toolCallId, call]),
  );
  const stateIds = new Set<string>();
  for (const call of state.calls) {
    if (!nonEmpty(call.toolCallId) || stateIds.has(call.toolCallId)) {
      stepIssues.push("call-set");
      continue;
    }
    stateIds.add(call.toolCallId);
  }
  if (
    state.calls.length !== capture.directCalls.length ||
    capture.directCalls.some((call) => !stateIds.has(call.toolCallId))
  ) {
    stepIssues.push("call-set");
  }

  const unitOwners = new Map<string, string[]>();
  for (const call of state.calls) {
    for (const unit of call.units) {
      const owners = unitOwners.get(unit.unitId) ?? [];
      owners.push(call.toolCallId);
      unitOwners.set(unit.unitId, owners);
    }
  }
  const sharedUnitsByCall = new Map<string, string[]>();
  for (const [unitId, owners] of unitOwners) {
    if (owners.length <= 1) continue;
    for (const owner of owners) {
      const shared = sharedUnitsByCall.get(owner) ?? [];
      shared.push(unitId);
      sharedUnitsByCall.set(owner, shared);
    }
  }

  for (const call of state.calls) {
    const issues = [...verifyCall(capturedById.get(call.toolCallId), call, state.revision)];
    for (const unitId of sharedUnitsByCall.get(call.toolCallId) ?? []) {
      issues.push(`unit-shared:${unitId}`);
    }
    if (issues.length > 0) callIssues.set(call.toolCallId, issues);
  }

  return { stepIssues, callIssues };
}

/**
 * Human-readable identity issues for one capture/state pair. An empty array
 * means every call and unit can be tied to the frozen capture.
 */
export function verifyStepIdentity(
  capture: StepCapture,
  state: StepState,
): readonly string[] {
  const analysis = analyzeIdentity(capture, state);
  const issues = new Set<string>(analysis.stepIssues);
  for (const [callId, callIssues] of analysis.callIssues) {
    for (const issue of callIssues) issues.add(`${callId}:${issue}`);
  }
  return Object.freeze([...issues]);
}

function denyCall(call: CallState, detail: string): readonly CallDecisionEntry[] {
  if (call.decision === "deny") return [];
  return [Object.freeze({
    toolCallId: call.toolCallId,
    decision: "deny" as const,
    reason: { code: "HOST_CHECK_FAILED" as const, detail },
  })];
}

/**
 * The fixed front identity node. It never returns allow: either the snapshot is
 * consistent (no decision), or the affected original calls are denied whole.
 */
export function createIdentityNode(options: IdentityNodeOptions = {}): ChainNode {
  return createBuiltinApprovalNode(BUILTIN_IDENTITY_NODE, {
    evaluate: (context: StepContext) => {
      const { capture, state } = context;
      const expected = options.expected;
      const expectedIssue = expected && (
        (expected.stepKey !== undefined && expected.stepKey !== capture.stepKey) ||
        (expected.sessionId !== undefined && expected.sessionId !== capture.sessionId) ||
        (expected.sourceEntryId !== undefined &&
          expected.sourceEntryId !== capture.sourceEntryId)
      );
      if (expectedIssue) {
        return {
          decisions: state.calls.flatMap((call) =>
            denyCall(call, "host expectation did not match the frozen step")),
        };
      }

      const analysis = analyzeIdentity(capture, state);
      if (analysis.stepIssues.length > 0) {
        const reason = analysis.stepIssues.join(", ");
        return {
          decisions: state.calls.flatMap((call) => denyCall(call, reason)),
        };
      }

      const decisions: CallDecisionEntry[] = [];
      for (const call of state.calls) {
        const issues = analysis.callIssues.get(call.toolCallId);
        if (!issues || issues.length === 0) continue;
        const unitIssue = issues.some((issue) => issue.startsWith("unit"));
        decisions.push(...denyCall(
          call,
          `${unitIssue ? "unit" : "call"} ${call.toolCallId}: ${issues.join(", ")}`,
        ));
      }
      return { decisions };
    },
  });
}
