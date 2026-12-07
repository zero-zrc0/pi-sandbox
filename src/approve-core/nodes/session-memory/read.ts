import type { CallState } from "#approve-core/contracts";
import type { SessionReviewPort } from "#approve-core/runtime";
import type { PermissionMode } from "../../../contracts";

export interface SessionMemoryReadOptions {
  readonly mode: PermissionMode;
  /** The host's memory port. Absent in `full-access`, where memory is disabled. */
  readonly sessionReviews?: SessionReviewPort;
}

/**
 * Read the host's per-call memory once.
 *
 * The policy node reads the `effectiveBaseline` from the same answer the
 * session-memory node uses for approve/deny; one port call, one place that
 * knows how `full-access` and a memory failure are handled. A broken memory is
 * "no opinion" and never decides a call.
 */
export async function readSessionMemory(
  call: CallState,
  options: SessionMemoryReadOptions,
): Promise<Awaited<ReturnType<SessionReviewPort>> | undefined> {
  if (options.mode === "full-access") return undefined;
  const port = options.sessionReviews;
  if (port === undefined) return undefined;
  try {
    return await port({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      ...(call.parentToolCallId === undefined ? {} : { parentToolCallId: call.parentToolCallId }),
      arguments: call.arguments,
    });
  } catch {
    return undefined;
  }
}
