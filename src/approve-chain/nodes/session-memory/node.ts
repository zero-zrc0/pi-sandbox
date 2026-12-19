import type { CallReviewEntry, Reason } from "#approve-chain/contracts";
import type { ChainNode, SessionReviewRequest, StepContext } from "#approve-chain/runtime/run-step-chain";
import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import type { PermissionMode } from "../../../contracts";
import { BUILTIN_SESSION_MEMORY_NODE } from "#approve-chain/nodes/ids";
import { callReviewRequest } from "#approve-chain/nodes/per-call-ports";

import { createPermissionRequestId } from "../../contracts/permission-request-id";
import type { AskSessionRecord } from "../../services/policy/ask-session-memory";
import type { SessionCommandGrants } from "../../services/policy/session-command-grants";
import { PATH_SESSION_TOOLS, SHELL_SESSION_TOOLS, sessionCommandUnits } from "../../services/policy/session-commands";
import type { ModelSessionMemory } from "./model-memory";

interface SessionReviewAudit {
  readonly kind: "session-decision";
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly decision: "allow" | "deny";
  readonly requestId: string;
}

export interface SessionMemory {
  readonly sessionId: string;
  readonly cwd: string;
  readonly askDecisions: {
    read(request: SessionReviewRequest): (AskSessionRecord & { readonly reason?: Reason }) | undefined;
  };
  readonly commandGrants: Pick<SessionCommandGrants, "size" | "matches">;
  readonly modelDecisions?: Pick<ModelSessionMemory, "read">;
  readonly modelScopes?: ReadonlyMap<string, string>;
  readonly elevationCallId?: string;
  readonly audit: (event: SessionReviewAudit) => void;
}

async function lookup(memory: SessionMemory, request: SessionReviewRequest): Promise<CallReviewEntry | undefined> {
  const remembered = PATH_SESSION_TOOLS.has(request.toolName)
    ? undefined
    : memory.askDecisions.read(request);
  if (remembered !== undefined) {
    memory.audit({
      kind: "session-decision",
      sessionId: memory.sessionId,
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      decision: remembered.decision,
      requestId: remembered.requestId,
    });
    return remembered.decision === "allow"
      ? { toolCallId: request.toolCallId, decision: "approve" }
      : {
          toolCallId: request.toolCallId,
          decision: "deny",
          reason: remembered.reason ?? { code: "HUMAN_DENIED", detail: "A previous decision denied this call." },
        };
  }
  if (
    request.toolCallId !== memory.elevationCallId &&
    memory.commandGrants.size > 0 &&
    SHELL_SESSION_TOOLS.has(request.toolName)
  ) {
    const command = request.arguments.command;
    if (typeof command === "string" && command.trim().length > 0) {
      const units = await sessionCommandUnits(command, memory.cwd);
      if (units !== undefined && memory.commandGrants.matches(command, units)) {
        memory.audit({
          kind: "session-decision",
          sessionId: memory.sessionId,
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          decision: "allow",
          requestId: createPermissionRequestId(),
        });
        return { toolCallId: request.toolCallId, decision: "approve" };
      }
    }
  }
  return undefined;
}

export interface SessionMemoryNodeOptions {
  readonly memory?: SessionMemory;
  readonly mode: PermissionMode;
}

/**
 * The fixed session-memory node. The host binds it right after the user nodes
 * and before the model reviewers, so a remembered denial reaches the call
 * before any model request is spent on it.
 */
export function createSessionMemoryNode(options: SessionMemoryNodeOptions): ChainNode {
  return createBuiltinApprovalNode(BUILTIN_SESSION_MEMORY_NODE, {
    evaluate: async (context: StepContext) => {
      const { memory, mode } = options;
      if (!memory || mode === "full-access") return { decisions: [] };
      const reviews: CallReviewEntry[] = [];
      for (const call of context.state.calls) {
        if (call.review !== undefined || call.decision === "deny") continue;
        try {
          let review = await lookup(memory, callReviewRequest(call));
          if (review === undefined) {
            const remembered = memory.modelDecisions?.read(call, {
              cwd: memory.cwd, mode, scope: memory.modelScopes?.get(call.toolCallId),
            });
            if (remembered !== undefined) {
              memory.audit({ kind: "session-decision", sessionId: memory.sessionId,
                toolCallId: call.toolCallId, toolName: call.toolName,
                decision: remembered.decision, requestId: remembered.requestId });
              review = remembered.decision === "allow"
                ? { toolCallId: call.toolCallId, decision: "approve" }
                : { toolCallId: call.toolCallId, decision: "deny", reason: remembered.reason ?? { code: "AUTO_REVIEW_DENIED" } };
            }
          }
          // A remembered approval cannot authorize an escalation.
          if (review && (review.decision === "deny" || call.decision === "ask")) reviews.push(review);
        } catch {
          // Unavailable memory leaves this call for the remaining reviewers.
        }
      }
      return { decisions: [], ...(reviews.length === 0 ? {} : { reviews }) };
    },
  });
}
