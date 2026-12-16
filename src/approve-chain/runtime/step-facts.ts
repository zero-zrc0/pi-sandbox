import type { ToolElevationRequest } from "../contracts/elevation";
/** Select the host-verified batch from a Pi event and its assistant manifest. */
import { readStepInput, type StepInput, type StepInputDraft } from "#approve-chain/contracts";
import { canonicalJson } from "#approve-chain/services/policy/project-rules/types";
import type { ReviewManifestCall, ReviewStepManifest } from "#approve-chain/services/context/types";

/** Step key boundary of a per-call capture; the rest of the key is the call id. */
export const PER_CALL_STEP_KEY_PREFIX = "call:";

/** One host tool event as the host observed it. */
export interface StepFactsEvent {
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly parentToolCallId?: string;
  readonly hostExecutionRequest?: ToolElevationRequest;
}

export interface StepEventInput {
  readonly event: StepFactsEvent;
  readonly manifest?: ReviewStepManifest;
  readonly failedBeforeExecution?: ReadonlySet<string>;
  readonly registeredTools?: readonly string[];
  /**
   * Per-call port: true when the manifest call's frozen arguments differ
   * from the event only by a rewrite the host itself performed (the
   * temporary-path mapping). Certified disagreements fall back to a
   * per-call capture; everything else still fails closed.
   */
  readonly sanctionedArgumentRewrite?: (manifestCall: ReviewManifestCall) => boolean;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  try {
    return typeof JSON.stringify(value) === "string";
  } catch {
    return false;
  }
}

/** The event must carry a usable identity and a JSON object input. */
function validEvent(event: StepFactsEvent, registeredTools: readonly string[] | undefined): boolean {
  if (!nonEmptyString(event.sessionId)) return false;
  if (!nonEmptyString(event.toolCallId)) return false;
  if (!nonEmptyString(event.toolName)) return false;
  if (!isPlainJsonObject(event.input)) return false;
  if (event.parentToolCallId !== undefined) {
    if (!nonEmptyString(event.parentToolCallId) || event.parentToolCallId === event.toolCallId) {
      return false;
    }
  }
  return registeredTools === undefined || registeredTools.includes(event.toolName);
}

/** The manifest call this event covers, when the complete-manifest path applies. */
function directManifestCall(
  event: StepFactsEvent,
  manifest: ReviewStepManifest | undefined,
): ReviewManifestCall | undefined {
  if (event.parentToolCallId !== undefined) return undefined;
  if (manifest === undefined || !manifest.complete) return undefined;
  if (manifest.directCalls.length === 0) return undefined;
  return manifest.directCalls.find((call) => call.toolCallId === event.toolCallId);
}

function hostExecutionRequestOf(
  event: StepFactsEvent,
  toolCallId: string,
): { readonly hostExecutionRequest: ToolElevationRequest } | undefined {
  if (event.hostExecutionRequest === undefined || event.toolCallId !== toolCallId) return undefined;
  return { hostExecutionRequest: event.hostExecutionRequest };
}

function singleCallInput(event: StepFactsEvent, input: Record<string, unknown>): StepInputDraft {
  return {
    stepKey: `${PER_CALL_STEP_KEY_PREFIX}${event.toolCallId}`,
    sessionId: event.sessionId,
    sourceEntryId: event.toolCallId,
    calls: [
      {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        arguments: input,
        ...(event.parentToolCallId === undefined
          ? {}
          : { parentToolCallId: event.parentToolCallId }),
        ...(hostExecutionRequestOf(event, event.toolCallId) ?? {}),
      },
    ],
  };
}

/**
 * Build the manifest capture input, or `undefined` when the manifest and the
 * event disagree on any frozen identity.
 */
function manifestInputForEvent(
  event: StepFactsEvent,
  manifest: ReviewStepManifest,
  manifestCall: ReviewManifestCall,
  registeredTools: readonly string[] | undefined,
  failedBeforeExecution: ReadonlySet<string> | undefined,
): StepInputDraft | undefined {
  if (!Number.isSafeInteger(manifest.revision) || manifest.revision < 0) return undefined;
  if (manifestCall.toolName !== event.toolName) return undefined;
  if (canonicalJson(manifestCall.arguments) !== canonicalJson(event.input)) return undefined;
  const directCalls = manifest.directCalls.filter((call) =>
    call.toolCallId === event.toolCallId || !failedBeforeExecution?.has(call.toolCallId));
  if (registeredTools !== undefined && directCalls.some((call) => !registeredTools.includes(call.toolName))) {
    return undefined;
  }

  return {
    stepKey: manifest.stepKey,
    sessionId: event.sessionId,
    sourceEntryId: manifest.sourceEntryId,
    calls: directCalls.map((call) => ({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      arguments: call.arguments,
      ...(call.parentToolCallId === undefined
        ? {}
        : { parentToolCallId: call.parentToolCallId }),
      ...(hostExecutionRequestOf(event, call.toolCallId) ?? {}),
    })),
  };
}

/** Choose the verified call list before the runner allocates a Step. */
export function stepInputForEvent(input: StepEventInput): StepInput | undefined {
  const { event, manifest, failedBeforeExecution, registeredTools, sanctionedArgumentRewrite } = input;
  if (!validEvent(event, registeredTools)) return undefined;
  const args = event.input as Record<string, unknown>;
  try {
    const manifestCall = directManifestCall(event, manifest);
    if (manifestCall !== undefined && manifest !== undefined) {
      const manifestInput = manifestInputForEvent(event, manifest, manifestCall, registeredTools, failedBeforeExecution);
      if (manifestInput !== undefined) return readStepInput(manifestInput);
      if (manifestCall.toolName !== event.toolName || sanctionedArgumentRewrite?.(manifestCall) !== true) return undefined;
    }
    return readStepInput(singleCallInput(event, args));
  } catch {
    // Canonical argument checking can reject non-JSON event contents.
    return undefined;
  }
}
