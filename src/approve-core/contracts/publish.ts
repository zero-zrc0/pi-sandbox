import { freezeJson, type JsonValue } from "../../json";
import {
  STATES,
  freezeTree,
  hasExactKeys,
  isRecord,
  isSafeInteger,
  nonEmptyString,
  summaryReason,
} from "./shared";
import type {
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
 */
export function readyCallResults(state: StepState): readonly CallSummary[] {
  if (!STATES.has(state)) return [];
  return freezeTree(state.calls.map((call) => {
    const denied = call.units.filter((unit) => unit.decision === "deny" || unit.review?.decision === "deny");
    if (denied.length > 0) {
      return {
        toolCallId: call.toolCallId,
        decision: "deny" as const,
        reasons: denied.map((unit) => unit.review?.decision === "deny"
          ? { ...summaryReason(unit), decision: "deny" as const }
          : summaryReason(unit)),
        pendingUnitIds: call.units
          .filter((unit) => unit.decision === "ask" && unit.review === undefined)
          .map((unit) => unit.unitId),
      };
    }
    const pending = call.units.filter((unit) => unit.decision === "ask" && unit.review === undefined);
    if (pending.length > 0) {
      return {
        toolCallId: call.toolCallId,
        decision: "ask" as const,
        askFor: call.askFor === "escalate" || pending.some((unit) => unit.askFor === "escalate")
          ? "escalate" as const
          : "allow" as const,
        reasons: pending.map(summaryReason),
        pendingUnitIds: pending.map((unit) => unit.unitId),
      };
    }
    const escalated = call.units.filter((unit) => unit.decision === "escalate");
    if (escalated.length > 0 || call.askFor === "escalate" || call.hostExecutionRequest !== undefined) {
      const reasons = escalated.length > 0
        ? escalated.map(summaryReason)
        : call.units.filter((unit) => unit.review?.decision === "approve").map(summaryReason);
      return {
        toolCallId: call.toolCallId,
        decision: "escalate" as const,
        reasons,
        pendingUnitIds: [],
      };
    }
    return {
      toolCallId: call.toolCallId,
      decision: "allow" as const,
      reasons: call.units.filter((unit) => unit.review?.decision === "approve").map(summaryReason),
      pendingUnitIds: [],
    };
  }));
}

/* ------------------------------------------------------------------ */
/* Final results                                                       */
/* ------------------------------------------------------------------ */

const PUBLISH_KEYS = ["toolCallIds", "generation", "nowMs", "ttlMs"] as const;

/** Publish resolved per-call results. A call that still has ask is not final. */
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
  const summaries = readyCallResults(state);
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
    const summary = summaries.find((entry) => entry.toolCallId === toolCallId);
    if (!summary) return { ok: false, reason: "unknown-tool-call-id" };
    if (summary.decision === "ask") {
      return { ok: false, reason: "unresolved-ask" };
    }
    const result = freezeTree({
      stepKey: state.stepKey,
      sessionId: state.sessionId,
      toolCallId,
      revision: state.revision,
      generation: data.generation,
      decision: summary.decision,
      reasons: summary.reasons,
      publishedAt: data.nowMs,
      expiresAt,
    });
    results.push(result);
  }
  return { ok: true, results };
}
