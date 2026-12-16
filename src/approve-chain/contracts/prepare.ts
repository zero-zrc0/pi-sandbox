import { freezeJson, type JsonValue } from "../../json";
import {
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
  type StepInput,
  type UnitPreparation,
  type UnitState,
} from "./types";

/**
 * Freeze the analysis result. Every call starts `unknown`; the units are
 * analysis metadata (the fragments the structure analysis found), never a
 * decision, a review or a history of their own. The analysis cannot decide a
 * call, rewrite the original call or create a new tool call.
 */
export function prepareStep(
  capture: StepInput,
  units: readonly UnitPreparation[],
): PrepareStepResult {

  let data: JsonValue;
  try {
    data = freezeJson(units);
  } catch {
    return { ok: false, reason: "invalid-unit" };
  }
  if (!Array.isArray(data)) return { ok: false, reason: "invalid-unit" };
  if (data.length === 0) return { ok: false, reason: "action-without-unit" };
  if (data.length > MAX_STEP_UNITS) return { ok: false, reason: "unit-limit-exceeded" };

  const callsById = new Map(capture.calls.map((call) => [call.toolCallId, call]));
  const grouped = new Map<string, UnitState[]>();

  for (const candidate of data) {
    if (!isRecord(candidate)) return { ok: false, reason: "invalid-unit" };
    if (!hasExactKeys(candidate, ["toolCallId", "unitId", "reason"])) {
      return { ok: false, reason: "invalid-unit" };
    }
    const toolCallId = nonEmptyString(candidate.toolCallId);
    const unitId = nonEmptyString(candidate.unitId);
    const reason = nonEmptyString(candidate.reason);
    if (!toolCallId || !unitId || !reason) {
      return { ok: false, reason: "invalid-unit" };
    }
    if (reason.length > MAX_REASON_LENGTH) return { ok: false, reason: "invalid-unit" };
    const call = callsById.get(toolCallId);
    if (!call) return { ok: false, reason: "unknown-tool-call-id" };
    const list = grouped.get(toolCallId) ?? [];
    list.push(freezeTree({ unitId, reason }));
    grouped.set(toolCallId, list);
  }

  return prepareAnalyzedCalls(capture, grouped);
}

/** Initialize approval state from units belonging to each analyzed call. */
export function prepareAnalyzedCalls(
  capture: StepInput,
  units: ReadonlyMap<string, readonly UnitState[]>,
): PrepareStepResult {
  let count = 0;
  for (const call of capture.calls) {
    const callUnits = units.get(call.toolCallId);
    if (callUnits === undefined || callUnits.length === 0) return { ok: false, reason: "action-without-unit" };
    count += callUnits.length;
    if (callUnits.length > MAX_UNITS_PER_CALL || count > MAX_STEP_UNITS) return { ok: false, reason: "unit-limit-exceeded" };
    const ids = new Set<string>();
    for (const unit of callUnits) {
      if (!nonEmptyString(unit.unitId) || !nonEmptyString(unit.reason) || unit.reason.length > MAX_REASON_LENGTH) {
        return { ok: false, reason: "invalid-unit" };
      }
      if (ids.has(unit.unitId)) return { ok: false, reason: "duplicate-unit" };
      ids.add(unit.unitId);
    }
  }

  const calls: CallState[] = capture.calls.map((call) => {
    const unitStates = units.get(call.toolCallId)!.map(({ unitId, reason }) => freezeTree({ unitId, reason }));
    // The call starts undecided. The analysis reason is kept as the initial
    // history description only; it is not a decision.
    const analysisReason = clipAnalysisReason(unitStates.map((unit) => unit.reason).join("; "));
    return freezeTree({
      toolCallId: call.toolCallId,
      ...(call.parentToolCallId === undefined
        ? {}
        : { parentToolCallId: call.parentToolCallId }),
      toolName: call.toolName,
      arguments: call.arguments,
      ...(call.hostExecutionRequest === undefined
        ? {}
        : { hostExecutionRequest: call.hostExecutionRequest }),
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
    revision: 1,
    calls,
  };
  const state = freezeTree(facts);
  return { ok: true, state };
}

/** Keep the initial analysis description bounded; it is display metadata. */
function clipAnalysisReason(reason: string): string {
  return reason.length > MAX_REASON_LENGTH
    ? `${reason.slice(0, MAX_REASON_LENGTH - 3)}...`
    : reason;
}
