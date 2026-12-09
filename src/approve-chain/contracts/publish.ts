import { freezeJson, type JsonValue } from "../../json";
import {
  STATES,
  effectiveCallDecision,
  freezeTree,
  hasExactKeys,
  isRecord,
  isSafeInteger,
  nonEmptyString,
  summaryReasons,
  unresolvedCallOutcome,
} from "./shared";
import type {
  CallReason,
  CallState,
  CallSummary,
  FinalCallResult,
  PublishFinalResultsResult,
  StepState,
} from "./types";

/* ------------------------------------------------------------------ */
/* Whole-call summary                                                  */
/* ------------------------------------------------------------------ */

/**
 * Pure summary of the current frozen state. Readiness is owned by the runtime:
 * a call may be published only after every applicable node has completed.
 *
 * The summary applies an adopted review, so a reviewed call already reads as
 * its resolved decision, while an unreviewed `ask`/`escalate` stays visible as
 * a pending review.
 */
export function readyCallResults(state: StepState): readonly CallSummary[] {
  if (!STATES.has(state)) return [];
  return freezeTree(state.calls.map((call) => ({
    toolCallId: call.toolCallId,
    decision: effectiveCallDecision(call),
    reasons: summaryReasons(call),
  })));
}

/* ------------------------------------------------------------------ */
/* Final results                                                       */
/* ------------------------------------------------------------------ */

const PUBLISH_KEYS = ["toolCallIds", "generation", "nowMs", "ttlMs"] as const;

/**
 * Publish resolved per-call results. A call that still waits for a reviewer is
 * not final; an `unknown` call is mapped here and only here: a call carrying a
 * host-execution request becomes `escalate`, everything else becomes `allow`.
 */
export function publishFinalResults(
  state: StepState,
  input: {
    readonly toolCallIds: readonly string[];
    readonly generation: number;
    readonly nowMs: number;
    readonly ttlMs: number;
  },
): PublishFinalResultsResult {
  if (!STATES.has(state)) return { ok: false, reason: "invalid-state" };

  let data: JsonValue;
  try {
    data = freezeJson(input);
  } catch {
    return { ok: false, reason: "invalid-lifecycle" };
  }
  if (!isRecord(data) || !hasExactKeys(data, PUBLISH_KEYS)) {
    return { ok: false, reason: "invalid-lifecycle" };
  }
  if (
    !isSafeInteger(data.generation) ||
    data.generation < 0 ||
    !isSafeInteger(data.nowMs) ||
    data.nowMs < 0 ||
    !isSafeInteger(data.ttlMs) ||
    data.ttlMs <= 0
  ) {
    return { ok: false, reason: "invalid-lifecycle" };
  }
  const expiresAt = data.nowMs + data.ttlMs;
  if (!isSafeInteger(expiresAt)) {
    return { ok: false, reason: "invalid-lifecycle" };
  }
  if (!Array.isArray(data.toolCallIds)) {
    return { ok: false, reason: "invalid-lifecycle" };
  }

  const seen = new Set<string>();
  const summaries = new Map(readyCallResults(state).map((summary) => [summary.toolCallId, summary]));
  const results: FinalCallResult[] = [];
  for (const candidate of data.toolCallIds) {
    const toolCallId = nonEmptyString(candidate);
    if (!toolCallId) return { ok: false, reason: "invalid-lifecycle" };
    if (seen.has(toolCallId)) {
      return { ok: false, reason: "duplicate-tool-call-id" };
    }
    seen.add(toolCallId);
    const call = state.calls.find((entry) => entry.toolCallId === toolCallId);
    if (!call) return { ok: false, reason: "unknown-tool-call-id" };
    const summary = summaries.get(toolCallId);
    if (!summary) return { ok: false, reason: "unknown-tool-call-id" };
    const decision = finalDecision(call, summary);
    if (decision === undefined) return { ok: false, reason: "unresolved-ask" };
    const reasons = summary.decision === "unknown"
      ? Object.freeze([] as CallReason[])
      : summary.reasons;
    const result = freezeTree({
      stepKey: state.stepKey,
      sessionId: state.sessionId,
      toolCallId,
      revision: state.revision,
      generation: data.generation,
      decision,
      reasons,
      publishedAt: data.nowMs,
      expiresAt,
    });
    results.push(result);
  }
  return { ok: true, results };
}

/**
 * The final result of one resolved summary. `undefined` means the call still
 * waits for a reviewer: a plain `ask` never becomes a final result.
 *
 * An `unknown` call is not pending: it carries no unresolved request for a
 * reviewer, so this is the one place that maps it to a publishable decision.
 */
function finalDecision(
  call: CallState,
  summary: CallSummary,
): FinalResultDecision | undefined {
  switch (summary.decision) {
    case "deny":
      return "deny";
    case "allow":
      return "allow";
    case "escalate":
      return "escalate";
    case "ask":
      return undefined;
    case "unknown":
      return unresolvedCallOutcome(call);
  }
}

type FinalResultDecision = FinalCallResult["decision"];
