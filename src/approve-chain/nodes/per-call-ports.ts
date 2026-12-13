/**
 * The per-call host inputs the front nodes read.
 *
 * The policy node needs the execution layer's file reach; the session-memory
 * node needs the remembered human review. Two different facts, two different
 * callbacks: this module turns one `CallState` into the request both callbacks
 * take and owns the shared "no answer" rules — `full-access`, a missing port
 * and a throwing port all read as no input, and a missing input never decides
 * a call.
 */
import type { CallState } from "#approve-chain/contracts";
import type { ChainEffectiveBaseline } from "#approve-chain/contracts/execution-baseline";
import type {
  ExecutionBaselinePort,
  SessionReviewDecision,
  SessionReviewPort,
  SessionReviewRequest,
} from "#approve-chain/runtime/run-step-chain";
import type { PermissionMode } from "../../contracts";

export interface SessionMemoryReadOptions {
  readonly mode: PermissionMode;
  /** The host's memory port. Absent in `full-access`, where memory is disabled. */
  readonly sessionReviews?: SessionReviewPort;
}

export interface ExecutionBaselineReadOptions {
  readonly mode: PermissionMode;
  /** The execution layer's baseline port. Absent when the host cannot confine. */
  readonly executionBaseline?: ExecutionBaselinePort;
}

/** The request both per-call host callbacks take. */
export function callReviewRequest(call: CallState): SessionReviewRequest {
  return {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    ...(call.parentToolCallId === undefined ? {} : { parentToolCallId: call.parentToolCallId }),
    arguments: call.arguments,
  };
}

/** Read the remembered review once, if memory is available for this mode. */
export async function readSessionMemory(
  call: CallState,
  options: SessionMemoryReadOptions,
): Promise<SessionReviewDecision | undefined> {
  if (options.mode === "full-access") return undefined;
  const port = options.sessionReviews;
  if (port === undefined) return undefined;
  try {
    return await port(callReviewRequest(call));
  } catch {
    return undefined;
  }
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
