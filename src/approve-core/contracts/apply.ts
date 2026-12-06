import { freezeJson, jsonDigest, type JsonValue } from "../../json";
import { MAX_NODE_ID_LENGTH } from "../effective-nodes";
import { BUILTIN_DECISION_NODE, BUILTIN_SESSION_REVIEW_NODE, isBuiltinModelNode } from "../node-ids";
import {
  STATES,
  callDenied,
  freezeTree,
  hasExactKeys,
  isInitialUnit,
  isCallDecision,
  isRecord,
  isSafeInteger,
  jsonBytes,
  nonEmptyString,
  validatedReason,
} from "./shared";
import {
  MAX_NODE_DECISIONS,
  MAX_RESULT_BYTES,
  MAX_STEP_UNITS,
  MAX_UNITS_PER_CALL,
  type ApplyFailure,
  type AskTarget,
  type ApplyNodeResultResult,
  type CallReviewInput,
  type MapCallReviewResult,
  type NodeIdentity,
  type NodeSubmission,
  type StepState,
  type UnitDecision,
  type UnitReview,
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
const MAX_BUILTIN_RESULT_BYTES = MAX_RESULT_BYTES * Math.ceil(MAX_STEP_UNITS / MAX_NODE_DECISIONS);
const MAX_BUILTIN_REVIEW_BYTES = MAX_RESULT_BYTES * MAX_UNITS_PER_CALL + MAX_BUILTIN_RESULT_BYTES;
const ESCALATION_APPROVER_IDS = new Set([
  "builtin/human",
  "builtin/llm-approver",
  "builtin/decision-approver",
]);
const REVIEWER_NODE_IDS = new Set([
  "builtin/decision",
  BUILTIN_SESSION_REVIEW_NODE,
  "builtin/human",
  "builtin/llm-approver",
  "builtin/decision-approver",
]);

/**
 * Validate one node batch before applying any of it. A malformed batch leaves
 * the input snapshot untouched; a valid batch advances exactly one revision.
 */
export function applyNodeResult(
  state: StepState,
  submission: NodeSubmission,
): ApplyNodeResultResult {
  return applyNodeResultWithLimits(state, submission, MAX_NODE_DECISIONS, MAX_RESULT_BYTES);
}

export function applyBuiltinReviewerResult(
  state: StepState,
  submission: NodeSubmission,
): ApplyNodeResultResult {
  if (!isBuiltinModelNode(submission.node.id) || submission.node.priority !== null) {
    return { ok: false, reason: "invalid-node" };
  }
  return applyNodeResultWithLimits(state, submission, MAX_STEP_UNITS, MAX_BUILTIN_REVIEW_BYTES);
}

export function applyBuiltinPolicyResult(
  state: StepState,
  submission: NodeSubmission,
): ApplyNodeResultResult {
  if ((submission.node.id !== BUILTIN_DECISION_NODE && submission.node.id !== BUILTIN_SESSION_REVIEW_NODE) ||
      submission.node.priority !== null) return { ok: false, reason: "invalid-node" };
  return applyNodeResultWithLimits(state, submission, MAX_NODE_DECISIONS, MAX_BUILTIN_RESULT_BYTES);
}

function applyNodeResultWithLimits(
  state: StepState,
  submission: NodeSubmission,
  maxDecisions: number,
  maxBytes: number,
): ApplyNodeResultResult {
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
  if (decisions.length > maxDecisions) {
    return { ok: false, reason: "result-too-large" };
  }
  const reviewsValue = data.result.reviews;
  if (reviewsValue !== undefined && !Array.isArray(reviewsValue)) {
    return { ok: false, reason: "invalid-result" };
  }
  const reviews = (reviewsValue ?? []) as unknown[];
  if (reviews.length > maxDecisions) return { ok: false, reason: "result-too-large" };
  if (reviews.length > 0 && !REVIEWER_NODE_IDS.has(node.id)) {
    return { ok: false, reason: "invalid-review" };
  }

  const validated: UnitDecision[] = [];
  const seen = new Map<string, UnitDecision>();
  for (const candidate of decisions) {
    if (!isRecord(candidate)) {
      return { ok: false, reason: "invalid-decision" };
    }
    const hasAskFor = Object.hasOwn(candidate, "askFor");
    const hasReason = Object.hasOwn(candidate, "reason");
    const keys = ["toolCallId", "unitId", "decision", ...(hasAskFor ? ["askFor"] : []), ...(hasReason ? ["reason"] : [])];
    if (!hasExactKeys(candidate, keys)) return { ok: false, reason: "invalid-decision" };
    const toolCallId = nonEmptyString(candidate.toolCallId);
    const unitId = nonEmptyString(candidate.unitId);
    const decision = candidate.decision;
    const askFor = candidate.askFor;
    const reason = hasReason ? validatedReason(candidate.reason) : undefined;
    if (!isCallDecision(decision)) {
      return { ok: false, reason: "invalid-decision" };
    }
    if (!toolCallId || !unitId ||
        (hasReason && reason === undefined) || (!hasReason && decision !== "allow")) {
      return { ok: false, reason: "invalid-decision" };
    }
    if (decision !== "allow" && reason === undefined) {
      return { ok: false, reason: "invalid-decision" };
    }
    if (askFor !== undefined && (decision !== "ask" || (askFor !== "allow" && askFor !== "escalate"))) {
      return { ok: false, reason: "invalid-decision" };
    }
    if (decision === "escalate" && !ESCALATION_APPROVER_IDS.has(node.id)) {
      return { ok: false, reason: "invalid-decision" };
    }
    const call = state.calls.find((entry) => entry.toolCallId === toolCallId);
    if (!call) return { ok: false, reason: "unknown-tool-call-id" };
    if (callDenied(call)) return { ok: false, reason: "call-already-denied" };
    const unit = call.units.find((entry) => entry.unitId === unitId);
    if (!unit) {
      const elsewhere = state.calls.some((otherCall) =>
        otherCall.units.some((otherUnit) => otherUnit.unitId === unitId));
      return { ok: false, reason: elsewhere ? "cross-call-identity" : "unknown-unit" };
    }
    if (decision === "allow" && unit.decision === "ask" && !isInitialUnit(unit)) {
      return { ok: false, reason: "ask-cannot-be-allowed" };
    }
    if (unit.review !== undefined && node.id !== "runtime/node-fault") {
      return { ok: false, reason: "unit-already-reviewed" };
    }
    if (
      decision === "allow" &&
      (unit.askFor === "escalate" || call.askFor === "escalate") &&
      !ESCALATION_APPROVER_IDS.has(node.id)
    ) {
      return { ok: false, reason: "invalid-decision" };
    }
    const key = JSON.stringify([toolCallId, unitId]);
    const previous = seen.get(key);
    if (previous) {
      return {
        ok: false,
        reason: previous.decision === decision && previous.askFor === askFor &&
          JSON.stringify(previous.reason) === JSON.stringify(reason)
          ? "duplicate-decision"
          : "conflicting-decision",
      };
    }
    const identity = {
      toolCallId,
      unitId,
      ...(askFor === undefined ? {} : { askFor: askFor as AskTarget }),
    };
    let validatedDecision: UnitDecision;
    if (decision === "allow") {
      validatedDecision = freezeTree({ ...identity, decision, ...(reason === undefined ? {} : { reason }) });
    } else {
      if (reason === undefined) return { ok: false, reason: "invalid-decision" };
      validatedDecision = freezeTree({ ...identity, decision, reason });
    }
    seen.set(key, validatedDecision);
    validated.push(validatedDecision);
  }

  const validatedReviews: UnitReview[] = [];
  const seenReviews = new Map<string, UnitReview>();
  for (const candidate of reviews) {
    if (!isRecord(candidate)) {
      return { ok: false, reason: "invalid-review" };
    }
    const hasReason = Object.hasOwn(candidate, "reason");
    const keys = ["toolCallId", "unitId", "decision", ...(hasReason ? ["reason"] : [])];
    if (!hasExactKeys(candidate, keys)) return { ok: false, reason: "invalid-review" };
    const toolCallId = nonEmptyString(candidate.toolCallId);
    const unitId = nonEmptyString(candidate.unitId);
    const decision = candidate.decision;
    const reason = hasReason ? validatedReason(candidate.reason) : undefined;
    if (hasReason && reason === undefined) return { ok: false, reason: "invalid-decision" };
    if (!toolCallId || !unitId || (decision !== "approve" && decision !== "deny") ||
        (!hasReason && decision !== "approve")) {
      return { ok: false, reason: "invalid-review" };
    }
    const call = state.calls.find((entry) => entry.toolCallId === toolCallId);
    if (!call) return { ok: false, reason: "unknown-tool-call-id" };
    const decisionsByUnit = new Map(validated
      .filter((entry) => entry.toolCallId === toolCallId)
      .map((entry) => [entry.unitId, entry.decision]));
    const callDeniedByBatch = call.units.some((unit) =>
      decisionsByUnit.get(unit.unitId) === "deny" ||
      unit.decision === "deny" ||
      unit.review?.decision === "deny");
    if (callDenied(call) || callDeniedByBatch) return { ok: false, reason: "call-already-denied" };
    const unit = call.units.find((entry) => entry.unitId === unitId);
    if (!unit) {
      const elsewhere = state.calls.some((otherCall) =>
        otherCall.units.some((otherUnit) => otherUnit.unitId === unitId));
      return { ok: false, reason: elsewhere ? "cross-call-identity" : "unknown-unit" };
    }
    const projectedDecision = decisionsByUnit.get(unitId) ?? unit.decision;
    if (unit.review !== undefined ||
        (decision === "approve" && projectedDecision !== "ask") ||
        (decision === "deny" && projectedDecision !== "ask" && projectedDecision !== "allow")) {
      return { ok: false, reason: "unit-not-pending-review" };
    }
    const projectedAskFor = validated.find((entry) =>
      entry.toolCallId === toolCallId && entry.unitId === unitId)?.askFor ?? unit.askFor ?? call.askFor;
    if (decision === "approve" && projectedAskFor === "escalate" &&
        !ESCALATION_APPROVER_IDS.has(node.id)) {
      return { ok: false, reason: "invalid-review" };
    }
    const key = JSON.stringify([toolCallId, unitId]);
    const previous = seenReviews.get(key);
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
      unitId,
      decision,
      ...(reason === undefined ? {} : { reason }),
    }) as UnitReview;
    seenReviews.set(key, review);
    validatedReviews.push(review);
  }
  const reviewDecisionsByCall = new Map<string, Set<UnitReview["decision"]>>();
  for (const review of validatedReviews) {
    const decisionsForCall = reviewDecisionsByCall.get(review.toolCallId) ?? new Set();
    decisionsForCall.add(review.decision);
    reviewDecisionsByCall.set(review.toolCallId, decisionsForCall);
  }
  if ([...reviewDecisionsByCall.values()].some((decisionsForCall) => decisionsForCall.size > 1)) {
    return { ok: false, reason: "invalid-review" };
  }

  const normalizedResult = {
    decisions: validated,
    ...(reviewsValue === undefined ? {} : { reviews: validatedReviews }),
  };
  try {
    if (jsonBytes(normalizedResult as unknown as JsonValue) > maxBytes) {
      return { ok: false, reason: "result-too-large" };
    }
  } catch {
    return { ok: false, reason: "invalid-result" };
  }

  if (validated.length === 0 && validatedReviews.length === 0) {
    return { ok: true, state, applied: [] };
  }

  const byCall = new Map<string, UnitDecision[]>();
  for (const decision of validated) {
    const list = byCall.get(decision.toolCallId) ?? [];
    list.push(decision);
    byCall.set(decision.toolCallId, list);
  }

  const revision = state.revision + 1;
  const calls = state.calls.map((call) => {
    const callDecisions = byCall.get(call.toolCallId);
    if (!callDecisions) return call;
    const decisionsByUnit = new Map(callDecisions.map((entry) => [entry.unitId, entry]));
    const units = call.units.map((unit) => {
      const decision = decisionsByUnit.get(unit.unitId);
      if (!decision) return unit;
      const askFor = decision.askFor ?? (call.askFor === "escalate" ? "escalate" : undefined);
      return freezeTree({
        unitId: unit.unitId,
        decision: decision.decision,
        ...(decision.decision === "ask" && askFor !== undefined ? { askFor } : {}),
        ...(decision.reason === undefined ? {} : { reason: decision.reason }),
        source: node.id,
        history: [
          ...unit.history,
          {
            revision,
            nodeId: node.id,
            priority: node.priority,
            decision: decision.decision,
            ...(decision.decision === "ask" && askFor !== undefined ? { askFor } : {}),
            ...(decision.reason === undefined ? {} : { reason: decision.reason }),
          },
        ],
      });
    });
    const askFor = call.askFor === "escalate" || callDecisions.some((entry) =>
      entry.decision === "ask" && entry.askFor === "escalate")
      ? "escalate" as const
      : call.askFor;
    return freezeTree({ ...call, ...(askFor === undefined ? {} : { askFor }), units });
  });

  const reviewsByCall = new Map<string, UnitReview[]>();
  for (const review of validatedReviews) {
    const list = reviewsByCall.get(review.toolCallId) ?? [];
    list.push(review);
    reviewsByCall.set(review.toolCallId, list);
  }
  const reviewedCalls = calls.map((call) => {
    const callReviews = reviewsByCall.get(call.toolCallId);
    if (callReviews === undefined) return call;
    const reviewsByUnit = new Map(callReviews.map((review) => [review.unitId, review]));
    const units = call.units.map((unit) => {
      const review = reviewsByUnit.get(unit.unitId);
      if (review === undefined) return unit;
      return freezeTree({
        ...unit,
        review: {
          revision,
          nodeId: node.id,
          decision: review.decision,
          ...(review.reason === undefined ? {} : { reason: review.reason }),
        },
      });
    });
    return freezeTree({ ...call, units });
  });

  const facts = {
    stepKey: state.stepKey,
    sessionId: state.sessionId,
    sourceEntryId: state.sourceEntryId,
    captureDigest: state.captureDigest,
    revision,
    calls: reviewedCalls,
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
 * Map one reviewer verdict onto the units that are still ask for this exact
 * call. The review is stored separately from each unit's rule result.
 */
export function mapCallReview(
  state: StepState,
  node: NodeIdentity,
  input: CallReviewInput,
): MapCallReviewResult {
  if (!STATES.has(state)) return { ok: false, reason: "invalid-state" };
  let nodeData: JsonValue;
  try {
    nodeData = freezeJson(node);
  } catch {
    return { ok: false, reason: "invalid-node" };
  }
  const validatedNode = validNode(nodeData);
  if (!validatedNode) return { ok: false, reason: "invalid-node" };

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
  if (decision === "deny" && reason === undefined) {
    return { ok: false, reason: "invalid-decision" };
  }
  const call = state.calls.find((entry) => entry.toolCallId === toolCallId);
  if (!call) return { ok: false, reason: "unknown-tool-call-id" };
  if (callDenied(call)) return { ok: false, reason: "call-already-denied" };
  const pending = call.units.filter((unit) => unit.decision === "ask" && unit.review === undefined);
  if (pending.length === 0) return { ok: false, reason: "no-pending-unit" };

  if (decision === "approve" &&
      (call.askFor === "escalate" || pending.some((unit) => unit.askFor === "escalate")) &&
      !ESCALATION_APPROVER_IDS.has(validatedNode.id)) {
    return { ok: false, reason: "invalid-decision" };
  }
  let reviews: UnitReview[];
  if (decision === "defer") {
    reviews = [];
  } else if (decision === "approve") {
    reviews = pending.map((unit) => freezeTree({ toolCallId, unitId: unit.unitId, decision }));
  } else {
    if (reason === undefined) return { ok: false, reason: "invalid-decision" };
    reviews = pending.map((unit) => freezeTree({ toolCallId, unitId: unit.unitId, decision, reason }));
  }
  return {
    ok: true,
    submission: freezeTree({
      node: validatedNode,
      evaluatedRevision: state.revision,
      result: { decisions: [], reviews },
    }),
  };
}
