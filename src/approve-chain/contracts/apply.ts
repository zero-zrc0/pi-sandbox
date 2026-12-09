import { freezeJson, jsonDigest, type JsonValue } from "../../json";
import { MAX_NODE_ID_LENGTH } from "../nodes/effective-nodes";
import {
  BUILTIN_CLASSIFIER_APPROVER_NODE,
  BUILTIN_HUMAN_NODE,
  BUILTIN_LLM_APPROVER_NODE,
  BUILTIN_POLICY_NODE,
  BUILTIN_SESSION_MEMORY_NODE,
  isBuiltinModelNode,
} from "../nodes/ids";
import type { Reason } from "./decision-reasons";
import {
  STATES,
  canTransitionCall,
  callDenied,
  freezeTree,
  hasExactKeys,
  isDecision,
  isRecord,
  isSafeInteger,
  jsonBytes,
  nonEmptyString,
  upgradeForHostExecution,
  validatedReason,
} from "./shared";
import {
  MAX_NODE_DECISIONS,
  MAX_RESULT_BYTES,
  type ApplyNodeResultResult,
  type CallDecisionEntry,
  type CallReviewEntry,
  type CallReviewRequest,
  type CallState,
  type Decision,
  type MapCallReviewResult,
  type NodeIdentity,
  type NodeSubmission,
  type StepState,
} from "./types";

/* ------------------------------------------------------------------ */
/* Node results                                                        */
/* ------------------------------------------------------------------ */

function validNode(value: unknown): NodeIdentity | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ["id", "priority"])) return undefined;
  const id = nonEmptyString(value.id);
  if (!id || id.length > MAX_NODE_ID_LENGTH) return undefined;
  if (value.priority !== null && !isSafeInteger(value.priority)) return undefined;
  return freezeTree({ id, priority: value.priority as number | null });
}

const RESULT_KEYS = new Set(["decisions", "reviews"]);

/** Reviewers that may approve an escalated call. Session memory may only deny. */
const ESCALATION_APPROVER_IDS: ReadonlySet<string> = new Set([
  BUILTIN_HUMAN_NODE,
  BUILTIN_LLM_APPROVER_NODE,
  BUILTIN_CLASSIFIER_APPROVER_NODE,
]);

/** Nodes allowed to submit reviews at all; every other node decides only. */
const REVIEWER_NODE_IDS: ReadonlySet<string> = new Set([
  BUILTIN_SESSION_MEMORY_NODE,
  BUILTIN_HUMAN_NODE,
  BUILTIN_LLM_APPROVER_NODE,
  BUILTIN_CLASSIFIER_APPROVER_NODE,
]);

/** The node identity the runtime uses for its call-level fault fallback. */
const FAULT_NODE_ID = "runtime/node-fault";

/**
 * Which submissions a caller may commit. Every node goes through the same
 * validation; the scope only narrows who may submit builtin-team results.
 */
export type ApplyScope = "any" | "reviewer" | "policy";

/**
 * Validate one node submission before applying any of it. A malformed
 * submission leaves the input snapshot untouched; a valid submission advances
 * exactly one revision.
 */
export function applyNodeResult(
  state: StepState,
  submission: NodeSubmission,
  scope: ApplyScope = "any",
): ApplyNodeResultResult {
  return commitAs(state, submission, scope);
}

/** Whether this node may submit a builtin-team result in the given scope. */
function scopeAccepts(scope: ApplyScope, node: NodeIdentity): boolean {
  if (scope === "any") return true;
  if (scope === "reviewer") {
    return isBuiltinModelNode(node.id) && node.priority === null;
  }
  return (node.id === BUILTIN_POLICY_NODE || node.id === BUILTIN_SESSION_MEMORY_NODE) &&
    node.priority === null;
}

interface ProjectedDecision {
  readonly decision: Decision;
  /** The serialized reason, so a duplicate and a conflict compare in one step. */
  readonly reasonKey: string;
}

function commitAs(
  state: StepState,
  submission: NodeSubmission,
  scope: ApplyScope,
): ApplyNodeResultResult {
  if (!scopeAccepts(scope, submission.node)) return { ok: false, reason: "invalid-node" };
  if (!STATES.has(state)) return { ok: false, reason: "invalid-state" };

  let data: JsonValue;
  try {
    data = freezeJson(submission);
  } catch {
    return { ok: false, reason: "invalid-result" };
  }
  if (!isRecord(data) || !hasExactKeys(data, ["node", "evaluatedRevision", "result"])) {
    return { ok: false, reason: "invalid-result" };
  }
  const node = validNode(data.node);
  if (!node) return { ok: false, reason: "invalid-node" };
  if (!isSafeInteger(data.evaluatedRevision)) {
    return { ok: false, reason: "invalid-result" };
  }
  if (data.evaluatedRevision !== state.revision) {
    return { ok: false, reason: "stale-revision" };
  }
  if (!isRecord(data.result)) return { ok: false, reason: "invalid-result" };
  const resultKeys = Object.keys(data.result);
  if (
    resultKeys.length > RESULT_KEYS.size ||
    !Object.hasOwn(data.result, "decisions") ||
    !resultKeys.every((key) => RESULT_KEYS.has(key))
  ) {
    return { ok: false, reason: "invalid-result" };
  }
  const decisions = data.result.decisions;
  if (!Array.isArray(decisions)) return { ok: false, reason: "invalid-result" };
  if (decisions.length > MAX_NODE_DECISIONS) {
    return { ok: false, reason: "result-too-large" };
  }
  const reviewsValue = data.result.reviews;
  if (reviewsValue !== undefined && !Array.isArray(reviewsValue)) {
    return { ok: false, reason: "invalid-result" };
  }
  const reviews = (reviewsValue ?? []) as unknown[];
  if (reviews.length > MAX_NODE_DECISIONS) return { ok: false, reason: "result-too-large" };
  if (reviews.length > 0 && !REVIEWER_NODE_IDS.has(node.id)) {
    return { ok: false, reason: "invalid-review" };
  }

  const projected = new Map<string, ProjectedDecision>();
  const validated: CallDecisionEntry[] = [];
  for (const candidate of decisions) {
    if (!isRecord(candidate)) return { ok: false, reason: "invalid-decision" };
    const hasReason = Object.hasOwn(candidate, "reason");
    const keys = ["toolCallId", "decision", ...(hasReason ? ["reason"] : [])];
    if (!hasExactKeys(candidate, keys)) return { ok: false, reason: "invalid-decision" };
    const toolCallId = nonEmptyString(candidate.toolCallId);
    const decision = candidate.decision;
    const reason = hasReason ? validatedReason(candidate.reason) : undefined;
    if (!toolCallId || !isDecision(decision)) return { ok: false, reason: "invalid-decision" };
    if (hasReason && reason === undefined) return { ok: false, reason: "invalid-decision" };
    if (decision !== "allow" && reason === undefined) {
      return { ok: false, reason: "invalid-decision" };
    }
    const reasonKey = reason === undefined ? "" : JSON.stringify(reason);
    const call = state.calls.find((entry) => entry.toolCallId === toolCallId);
    if (!call) return { ok: false, reason: "unknown-tool-call-id" };
    if (callDenied(call)) return { ok: false, reason: "call-already-denied" };
    if (call.review !== undefined && node.id !== FAULT_NODE_ID) {
      return { ok: false, reason: "call-already-reviewed" };
    }
    if (projected.has(toolCallId)) {
      const previous = projected.get(toolCallId)!;
      return {
        ok: false,
        reason: previous.decision === decision && previous.reasonKey === reasonKey
          ? "duplicate-decision"
          : "conflicting-decision",
      };
    }
    // The host-execution request upgrades a plain ask: a call that must be
    // executed by the host never leaves the escalation band.
    const target = upgradeForHostExecution(call, decision);
    if (target !== call.decision && !canTransitionCall(call.decision, target)) {
      return { ok: false, reason: "invalid-transition" };
    }
    const entry = freezeTree({
      toolCallId,
      decision: target,
      ...(target === "allow"
        ? (reason === undefined ? {} : { reason })
        : { reason: reason as Reason }),
    }) as CallDecisionEntry;
    projected.set(toolCallId, { decision: target, reasonKey });
    validated.push(entry);
  }

  const validatedReviews: CallReviewEntry[] = [];
  const seenReviews = new Map<string, CallReviewEntry>();
  for (const candidate of reviews) {
    if (!isRecord(candidate)) return { ok: false, reason: "invalid-review" };
    const hasReason = Object.hasOwn(candidate, "reason");
    const keys = ["toolCallId", "decision", ...(hasReason ? ["reason"] : [])];
    if (!hasExactKeys(candidate, keys)) return { ok: false, reason: "invalid-review" };
    const toolCallId = nonEmptyString(candidate.toolCallId);
    const decision = candidate.decision;
    const reason = hasReason ? validatedReason(candidate.reason) : undefined;
    if (!toolCallId || (decision !== "approve" && decision !== "deny")) {
      return { ok: false, reason: "invalid-review" };
    }
    if (hasReason && reason === undefined) return { ok: false, reason: "invalid-review" };
    if (decision === "deny" && reason === undefined) {
      return { ok: false, reason: "invalid-review" };
    }
    const call = state.calls.find((entry) => entry.toolCallId === toolCallId);
    if (!call) return { ok: false, reason: "unknown-tool-call-id" };
    const batchDecision = projected.get(toolCallId)?.decision;
    if (callDenied(call) || batchDecision === "deny") {
      return { ok: false, reason: "call-already-denied" };
    }
    if (call.review !== undefined) return { ok: false, reason: "call-already-reviewed" };
    const pending = batchDecision ?? call.decision;
    if (decision === "approve" && pending !== "ask" && pending !== "escalate") {
      return { ok: false, reason: "call-not-pending-review" };
    }
    if (decision === "approve" && pending === "escalate" &&
        !ESCALATION_APPROVER_IDS.has(node.id)) {
      return { ok: false, reason: "invalid-review" };
    }
    const previous = seenReviews.get(toolCallId);
    if (previous !== undefined) {
      return {
        ok: false,
        reason: previous.decision === decision &&
          JSON.stringify(previous.reason) === JSON.stringify(reason)
          ? "duplicate-review"
          : "conflicting-review",
      };
    }
    const review = freezeTree({
      toolCallId,
      decision,
      ...(reason === undefined ? {} : { reason }),
    }) as CallReviewEntry;
    seenReviews.set(toolCallId, review);
    validatedReviews.push(review);
  }

  const normalizedResult = {
    decisions: validated,
    ...(reviewsValue === undefined ? {} : { reviews: validatedReviews }),
  };
  try {
    if (jsonBytes(normalizedResult as unknown as JsonValue) > MAX_RESULT_BYTES) {
      return { ok: false, reason: "result-too-large" };
    }
  } catch {
    return { ok: false, reason: "invalid-result" };
  }

  if (validated.length === 0 && validatedReviews.length === 0) {
    return { ok: true, state, applied: [] };
  }

  const decisionByCall = new Map(validated.map((entry) => [entry.toolCallId, entry]));
  const reviewByCall = new Map(validatedReviews.map((entry) => [entry.toolCallId, entry]));
  const revision = state.revision + 1;
  const calls = state.calls.map((call) => {
    const decision = decisionByCall.get(call.toolCallId);
    const review = reviewByCall.get(call.toolCallId);
    if (decision === undefined && review === undefined) return call;
    let next: CallState = call;
    if (decision !== undefined) {
      // A decision replaces the previous reason: an allow without a reason must
      // not inherit the reason of the state it overwrote.
      const base: CallState = decision.reason === undefined
        ? withoutReason(call)
        : freezeTree({ ...call, reason: decision.reason }) as CallState;
      next = freezeTree({
        ...base,
        decision: decision.decision,
        source: node.id,
        history: [
          ...call.history,
          {
            revision,
            nodeId: node.id,
            priority: node.priority,
            decision: decision.decision,
            ...(decision.reason === undefined ? {} : { reason: decision.reason }),
          },
        ],
      }) as CallState;
    }
    if (review !== undefined) {
      next = freezeTree({
        ...next,
        review: {
          revision,
          nodeId: node.id,
          decision: review.decision,
          ...(review.reason === undefined ? {} : { reason: review.reason }),
        },
      }) as CallState;
    }
    return next;
  });

  const facts = {
    stepKey: state.stepKey,
    sessionId: state.sessionId,
    sourceEntryId: state.sourceEntryId,
    captureDigest: state.captureDigest,
    revision,
    calls,
  };
  const next = freezeTree({ ...facts, digest: jsonDigest(facts) });
  STATES.add(next);
  return {
    ok: true,
    state: next,
    applied: validated,
    ...(validatedReviews.length === 0 ? {} : { appliedReviews: validatedReviews }),
  };
}

/* ------------------------------------------------------------------ */
/* Call-level model result mapping                                     */
/* ------------------------------------------------------------------ */

/**
 * Map one reviewer verdict onto its call. A review is stored separately from
 * the call's rule decision: approve resolves an ask or an escalate to allow,
 * deny rejects the call (including an escalated one), defer submits nothing.
 */
export function mapCallReview(  state: StepState,
  node: NodeIdentity,
  input: CallReviewRequest,
): MapCallReviewResult {
  if (!STATES.has(state)) return { ok: false, reason: "invalid-state" };
  let nodeData: JsonValue;
  try {
    nodeData = freezeJson(node);
  } catch {
    return { ok: false, reason: "invalid-node" };
  }
  const validatedNode = validNode(nodeData);
  if (!validatedNode || !REVIEWER_NODE_IDS.has(validatedNode.id)) {
    return { ok: false, reason: "invalid-node" };
  }

  let data: JsonValue;
  try {
    data = freezeJson(input);
  } catch {
    return { ok: false, reason: "invalid-decision" };
  }
  if (!isRecord(data)) {
    return { ok: false, reason: "invalid-decision" };
  }
  const hasReason = Object.hasOwn(data, "reason");
  const keys = ["toolCallId", "decision", ...(hasReason ? ["reason"] : [])];
  if (!hasExactKeys(data, keys)) return { ok: false, reason: "invalid-decision" };
  const toolCallId = nonEmptyString(data.toolCallId);
  const reason = hasReason ? validatedReason(data.reason) : undefined;
  const decision = data.decision;
  if (decision !== "approve" && decision !== "deny" && decision !== "defer") {
    return { ok: false, reason: "invalid-decision" };
  }
  if (!toolCallId || (hasReason && reason === undefined) ||
      (!hasReason && decision === "deny")) {
    return { ok: false, reason: "invalid-decision" };
  }
  const call = state.calls.find((entry) => entry.toolCallId === toolCallId);
  if (!call) return { ok: false, reason: "unknown-tool-call-id" };
  if (callDenied(call)) return { ok: false, reason: "call-already-denied" };
  if (call.review !== undefined) return { ok: false, reason: "call-already-reviewed" };
  if (decision === "approve" && call.decision !== "ask" && call.decision !== "escalate") {
    return { ok: false, reason: "call-not-pending-review" };
  }
  if (decision === "approve" && call.decision === "escalate" &&
      !ESCALATION_APPROVER_IDS.has(validatedNode.id)) {
    return { ok: false, reason: "invalid-decision" };
  }
  const reviews: CallReviewEntry[] = decision === "defer"
    ? []
    : [freezeTree({
        toolCallId,
        decision,
        ...(reason === undefined ? {} : { reason }),
      }) as CallReviewEntry];
  return {
    ok: true,
    submission: freezeTree({
      node: validatedNode,
      evaluatedRevision: state.revision,
      result: { decisions: [], reviews },
    }),
  };
}

/** Drop the previous decision reason without mutating the frozen call. */
function withoutReason(call: CallState): CallState {
  const { reason: _reason, ...rest } = call;
  return rest as CallState;
}
