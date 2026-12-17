import type { CallState } from "#approve-chain/contracts";
import type { ChainEffectiveBaseline } from "#approve-chain/contracts/execution-baseline";
import type {
  ExecutionBaselinePort,
  SessionReviewRequest,
} from "#approve-chain/runtime/run-step-chain";
import type { PermissionMode } from "../../contracts";

export interface ExecutionBaselineReadOptions {
  readonly mode: PermissionMode;
  /** The execution layer's baseline port. Absent when the host cannot confine. */
  readonly executionBaseline?: ExecutionBaselinePort;
}

/** The call identity shared by session memory and execution policy. */
export function callReviewRequest(call: CallState): SessionReviewRequest {
  return {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    ...(call.parentToolCallId === undefined ? {} : { parentToolCallId: call.parentToolCallId }),
    arguments: call.arguments,
  };
}

/**
 * Read the execution baseline once, if the host can confine this call.
 *
 * A throwing port is a host contract violation: `ExecutionBaselinePort` requires
 * an empty baseline when the host can confine but cannot compute the reach. It
 * reads as no input here, so the out-of-baseline check is skipped instead of
 * failing the call — the production port already maps its own failures to
 * `{ filesystem: [] }`.
 */
export function readEffectiveBaseline(
  call: CallState,
  options: ExecutionBaselineReadOptions,
): ChainEffectiveBaseline | undefined {
  if (options.mode === "full-access") return undefined;
  const port = options.executionBaseline;
  if (port === undefined) return undefined;
  try {
    return port(callReviewRequest(call));
  } catch {
    return undefined;
  }
}
