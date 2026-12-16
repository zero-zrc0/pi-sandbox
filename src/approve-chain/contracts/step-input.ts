import { freezeJson, type JsonObject, type JsonValue } from "../../json";
import {
  freezeTree,
  isRecord,
  nonEmptyString,
} from "./shared";
import type {
  ToolCallFacts,
  StepInput,
  StepInputDraft,
} from "./types";

/** Maximum direct calls accepted for one complete step. */
const MAX_STEP_CALLS = 1_024;

/**
 * Validate and freeze the tool list selected by the host.
 */
export class InvalidStepInput extends Error {}

export function readStepInput(input: StepInputDraft): StepInput {
  let data: JsonValue;
  try {
    data = freezeJson(input);
  } catch {
    throw new InvalidStepInput("invalid-step");
  }
  if (!isRecord(data)) throw new InvalidStepInput("invalid-step");

  const stepKey = nonEmptyString(data.stepKey);
  const sessionId = nonEmptyString(data.sessionId);
  const sourceEntryId = nonEmptyString(data.sourceEntryId);
  if (!stepKey || !sessionId || !sourceEntryId) throw new InvalidStepInput("invalid-step");
  if (!Array.isArray(data.calls)) throw new InvalidStepInput("invalid-step");
  if (data.calls.length === 0) throw new InvalidStepInput("empty-step");
  if (data.calls.length > MAX_STEP_CALLS) {
    throw new InvalidStepInput("call-limit-exceeded");
  }

  const seen = new Set<string>();
  const calls: ToolCallFacts[] = [];
  for (const candidate of data.calls) {
    if (!isRecord(candidate)) throw new InvalidStepInput("missing-call-identity");
    const toolCallId = nonEmptyString(candidate.toolCallId);
    const toolName = nonEmptyString(candidate.toolName);
    if (!toolCallId || !toolName) {
      throw new InvalidStepInput("missing-call-identity");
    }
    if (seen.has(toolCallId)) {
      throw new InvalidStepInput("duplicate-tool-call-id");
    }
    const parentToolCallId = candidate.parentToolCallId;
    const parent = nonEmptyString(parentToolCallId);
    if (parentToolCallId !== undefined && (!parent || parent === toolCallId)) {
      throw new InvalidStepInput("invalid-call-facts");
    }
    if (!isRecord(candidate.arguments)) {
      throw new InvalidStepInput("invalid-arguments");
    }
    const args = candidate.arguments as JsonObject;

    const facts: Record<string, JsonValue> = {
      toolCallId,
      toolName,
      arguments: args,
    };
    if (isRecord(candidate.hostExecutionRequest)) {
      const reason = nonEmptyString(candidate.hostExecutionRequest.reason);
      if (!reason) throw new InvalidStepInput("invalid-call-facts");
      const elevation = candidate.hostExecutionRequest.elevation;
      if (elevation === undefined || !isRecord(elevation) ||
        (elevation.tier !== "default" && elevation.tier !== "host")) {
        throw new InvalidStepInput("invalid-call-facts");
      }
      if (candidate.hostExecutionRequest.toolDescription !== undefined &&
          typeof candidate.hostExecutionRequest.toolDescription !== "string") {
        throw new InvalidStepInput("invalid-call-facts");
      }
      if (candidate.hostExecutionRequest.originalArguments !== undefined &&
          !isRecord(candidate.hostExecutionRequest.originalArguments)) {
        throw new InvalidStepInput("invalid-call-facts");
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
      throw new InvalidStepInput("invalid-call-facts");
    }
    if (parent !== undefined) {
      facts.parentToolCallId = parent;
    }
    seen.add(toolCallId);
    calls.push(freezeTree(facts) as unknown as ToolCallFacts);
  }

  return freezeTree({ stepKey, sessionId, sourceEntryId, calls });
}
