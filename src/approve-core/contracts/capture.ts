import { freezeJson, jsonDigest, type JsonObject, type JsonValue } from "../../json";
import {
  CAPTURES,
  freezeTree,
  isRecord,
  isSafeInteger,
  nonEmptyString,
} from "./shared";
import type {
  CapturedDirectCall,
  CaptureStepResult,
  StepCaptureInput,
} from "./types";

/** Maximum direct calls accepted for one complete step. */
const MAX_STEP_CALLS = 1_024;

/**
 * Copy and validate the host's complete step manifest. Missing facts are
 * rejected rather than completed from a later hook or from another registry.
 */
export function captureStep(input: StepCaptureInput): CaptureStepResult {
  let data: JsonValue;
  try {
    data = freezeJson(input);
  } catch {
    return { ok: false, reason: "invalid-capture" };
  }
  if (!isRecord(data)) return { ok: false, reason: "invalid-capture" };

  const stepKey = nonEmptyString(data.stepKey);
  const sessionId = nonEmptyString(data.sessionId);
  const sourceEntryId = nonEmptyString(data.sourceEntryId);
  if (
    !stepKey ||
    !sessionId ||
    !sourceEntryId ||
    !isSafeInteger(data.manifestRevision) ||
    data.manifestRevision < 0
  ) {
    return { ok: false, reason: "invalid-capture" };
  }
  if (data.complete !== true) return { ok: false, reason: "incomplete-step" };
  if (!Array.isArray(data.directCalls)) return { ok: false, reason: "invalid-capture" };
  if (data.directCalls.length === 0) return { ok: false, reason: "empty-step" };
  if (data.directCalls.length > MAX_STEP_CALLS) {
    return { ok: false, reason: "call-limit-exceeded" };
  }

  const seen = new Set<string>();
  const directCalls: CapturedDirectCall[] = [];
  for (const candidate of data.directCalls) {
    if (!isRecord(candidate)) return { ok: false, reason: "missing-call-identity" };
    const toolCallId = nonEmptyString(candidate.toolCallId);
    const toolName = nonEmptyString(candidate.toolName);
    if (!toolCallId || !toolName) {
      return { ok: false, reason: "missing-call-identity" };
    }
    if (seen.has(toolCallId)) {
      return { ok: false, reason: "duplicate-tool-call-id" };
    }
    const parentToolCallId = candidate.parentToolCallId;
    const parent = nonEmptyString(parentToolCallId);
    if (parentToolCallId !== undefined && (!parent || parent === toolCallId)) {
      return { ok: false, reason: "invalid-call-facts" };
    }
    if (!isRecord(candidate.arguments)) {
      return { ok: false, reason: "invalid-arguments" };
    }
    const argumentsDigest = nonEmptyString(candidate.argumentsDigest);
    if (!argumentsDigest) {
      return { ok: false, reason: "missing-arguments-digest" };
    }
    if (!/^[0-9a-f]{64}$/.test(argumentsDigest)) {
      return { ok: false, reason: "arguments-digest-mismatch" };
    }
    const args = candidate.arguments as JsonObject;
    if (jsonDigest(args) !== argumentsDigest) {
      return { ok: false, reason: "arguments-digest-mismatch" };
    }

    const facts: Record<string, JsonValue> = {
      toolCallId,
      toolName,
      arguments: args,
      argumentsDigest,
    };
    if (isRecord(candidate.hostExecutionRequest)) {
      const reason = nonEmptyString(candidate.hostExecutionRequest.reason);
      if (!reason) return { ok: false, reason: "invalid-call-facts" };
      const elevation = candidate.hostExecutionRequest.elevation;
      if (elevation === undefined || !isRecord(elevation) ||
        (elevation.tier !== "default" && elevation.tier !== "host")) {
        return { ok: false, reason: "invalid-call-facts" };
      }
      if (candidate.hostExecutionRequest.toolDescription !== undefined &&
          typeof candidate.hostExecutionRequest.toolDescription !== "string") {
        return { ok: false, reason: "invalid-call-facts" };
      }
      if (candidate.hostExecutionRequest.originalArguments !== undefined &&
          !isRecord(candidate.hostExecutionRequest.originalArguments)) {
        return { ok: false, reason: "invalid-call-facts" };
      }
      const hostExecutionRequest: Record<string, JsonValue> = {
        reason,
        elevation: elevation as JsonValue,
      };
      for (const key of ["toolDescription", "originalArguments"] as const) {
        const value = candidate.hostExecutionRequest[key];
        if (value !== undefined) hostExecutionRequest[key] = value as JsonValue;
      }
      facts.hostExecutionRequest = hostExecutionRequest;
    } else if (candidate.hostExecutionRequest !== undefined) {
      return { ok: false, reason: "invalid-call-facts" };
    }
    if (parent !== undefined) {
      facts.parentToolCallId = parent;
    }
    seen.add(toolCallId);
    directCalls.push(freezeTree({
      ...facts,
      digest: jsonDigest(facts),
    }) as unknown as CapturedDirectCall);
  }

  const facts = {
    stepKey,
    sessionId,
    sourceEntryId,
    manifestRevision: data.manifestRevision,
    complete: true as const,
    directCalls,
  };
  const capture = freezeTree({ ...facts, digest: jsonDigest(facts) });
  CAPTURES.add(capture);
  return { ok: true, capture };
}
