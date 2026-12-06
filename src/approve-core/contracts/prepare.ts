import { freezeJson, jsonDigest, type JsonValue } from "../../json";
import {
  CAPTURES,
  STATES,
  freezeTree,
  hasExactKeys,
  isRecord,
  nonEmptyString,
} from "./shared";
import {
  MAX_REASON_LENGTH,
  MAX_STEP_UNITS,
  MAX_UNITS_PER_CALL,
  type CallState,
  type PrepareStepResult,
  type StepCapture,
  type UnitPreparation,
} from "./types";

/**
 * Freeze the analysis result. Every call starts `unknown`; the units are
 * analysis metadata (the fragments the structure analysis found), never a
 * decision, a review or a history of their own. The analysis cannot decide a
 * call, rewrite the original call or create a new tool call.
 */
export function prepareStep(
  capture: StepCapture,
  units: readonly UnitPreparation[],
): PrepareStepResult {
  if (!CAPTURES.has(capture)) return { ok: false, reason: "invalid-capture" };

  let data: JsonValue;
  try {
    data = freezeJson(units);
  } catch {
    return { ok: false, reason: "invalid-unit" };
  }
  if (!Array.isArray(data)) return { ok: false, reason: "invalid-unit" };
  if (data.length === 0) return { ok: false, reason: "action-without-unit" };
  if (data.length > MAX_STEP_UNITS) return { ok: false, reason: "unit-limit-exceeded" };

  const callsById = new Map(capture.directCalls.map((call) => [call.toolCallId, call]));
  const seenUnits = new Set<string>();
  const grouped = new Map<string, UnitPreparation[]>();

  for (const candidate of data) {
    if (!isRecord(candidate)) return { ok: false, reason: "invalid-unit" };
    if (!hasExactKeys(candidate, ["toolCallId", "unitId", "actionDigest", "reason"])) {
      return { ok: false, reason: "invalid-unit" };
    }
    const toolCallId = nonEmptyString(candidate.toolCallId);
    const unitId = nonEmptyString(candidate.unitId);
    const actionDigest = nonEmptyString(candidate.actionDigest);
    const reason = nonEmptyString(candidate.reason);
    if (!toolCallId || !unitId || !actionDigest || !reason) {
      return { ok: false, reason: "invalid-unit" };
    }
    if (reason.length > MAX_REASON_LENGTH) return { ok: false, reason: "invalid-unit" };
    const call = callsById.get(toolCallId);
    if (!call) return { ok: false, reason: "unknown-tool-call-id" };
    if (actionDigest !== call.digest) {
      return { ok: false, reason: "unit-action-mismatch" };
    }
    if (seenUnits.has(unitId)) return { ok: false, reason: "duplicate-unit" };
    seenUnits.add(unitId);
    const list = grouped.get(toolCallId) ?? [];
    list.push(freezeTree({ toolCallId, unitId, actionDigest, reason }));
    grouped.set(toolCallId, list);
  }

  for (const call of capture.directCalls) {
    const callUnits = grouped.get(call.toolCallId);
    if (!callUnits || callUnits.length === 0) {
      return { ok: false, reason: "action-without-unit" };
    }
    if (callUnits.length > MAX_UNITS_PER_CALL) {
      return { ok: false, reason: "unit-limit-exceeded" };
    }
  }

  const calls: CallState[] = capture.directCalls.map((call) => {
    const callUnits = grouped.get(call.toolCallId)!;
    const unitStates = callUnits.map((unit) => freezeTree({
      unitId: unit.unitId,
      reason: unit.reason,
    }));
    // The call starts undecided. The analysis reason is kept as the initial
    // history description only; it is not a decision.
    const analysisReason = clipAnalysisReason(callUnits.map((unit) => unit.reason).join("; "));
    return freezeTree({
      toolCallId: call.toolCallId,
      ...(call.parentToolCallId === undefined
        ? {}
        : { parentToolCallId: call.parentToolCallId }),
      toolName: call.toolName,
      arguments: call.arguments,
      argumentsDigest: call.argumentsDigest,
      ...(call.hostExecutionRequest === undefined
        ? {}
        : { hostExecutionRequest: call.hostExecutionRequest }),
      digest: call.digest,
      decision: "unknown" as const,
      source: "structure-analysis",
      reason: analysisReason,
      history: [{
        revision: 1,
        nodeId: "structure-analysis",
        priority: null,
        decision: "unknown" as const,
        reason: analysisReason,
      }],
      units: unitStates,
    });
  });

  const facts = {
    stepKey: capture.stepKey,
    sessionId: capture.sessionId,
    sourceEntryId: capture.sourceEntryId,
    captureDigest: capture.digest,
    revision: 1,
    calls,
  };
  const state = freezeTree({ ...facts, digest: jsonDigest(facts) });
  STATES.add(state);
  return { ok: true, state };
}

/** Keep the initial analysis description bounded; it is display metadata. */
function clipAnalysisReason(reason: string): string {
  return reason.length > MAX_REASON_LENGTH
    ? `${reason.slice(0, MAX_REASON_LENGTH - 3)}...`
    : reason;
}
