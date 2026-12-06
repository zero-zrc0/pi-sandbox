/**
 * `session-memory` — the host's remembered approvals and denials (priority n/a,
 * post position).
 *
 * It only applies session memory. It never writes an ask, never invents a
 * reason and never resolves a call on its own:
 *
 * - memory approve and the call is a plain `ask` → an `approve` review;
 * - memory deny and the call is not denied yet → a `deny` review (an escalated
 *   call may be denied by memory);
 * - anything else → no review.
 *
 * Memory may not approve an escalated call: an escalation is approved by the
 * human, the LLM approver or the classifier approver.
 */
import type { CallReviewEntry, CallState } from "#approve-core/contracts";
import type { ChainNode, SessionReviewPort, StepContext } from "#approve-core/runtime";
import { createBuiltinApprovalNode } from "#approve-core/approval-node";
import type { PermissionMode } from "../../../contracts";
import { BUILTIN_SESSION_MEMORY_NODE } from "#approve-core/node-ids";

export interface SessionMemoryNodeOptions {
  readonly mode: PermissionMode;
  /** The host's memory port. Absent in `full-access`, where memory is disabled. */
  readonly sessionReviews?: SessionReviewPort;
}

/**
 * The fixed session-memory node. The host binds it right after the user nodes
 * and before the model reviewers, so a remembered denial reaches the call
 * before any model request is spent on it.
 */
export function createSessionMemoryNode(options: SessionMemoryNodeOptions): ChainNode {
  return createBuiltinApprovalNode(BUILTIN_SESSION_MEMORY_NODE, {
    evaluate: async (context: StepContext) => {
      const reviews: CallReviewEntry[] = [];
      for (const call of context.state.calls) {
        if (call.review !== undefined || call.decision === "deny") continue;
        const remembered = await rememberedForCall(call, options);
        if (remembered === undefined) continue;
        if (remembered.decision === "deny") {
          reviews.push({
            toolCallId: call.toolCallId,
            decision: "deny",
            reason: remembered.reason ?? { code: "HUMAN_DENIED" },
          });
          continue;
        }
        if (remembered.decision === "approve" && call.decision === "ask") {
          reviews.push({ toolCallId: call.toolCallId, decision: "approve" });
        }
      }
      return { decisions: [], ...(reviews.length === 0 ? {} : { reviews }) };
    },
  });
}

/**
 * The host's memory, read once per call. A memory failure never decides a call:
 * an exception or a missing answer is "no opinion".
 */
async function rememberedForCall(
  call: CallState,
  options: SessionMemoryNodeOptions,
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
