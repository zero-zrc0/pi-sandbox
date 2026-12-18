import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { Reason } from "#approve-chain/contracts";
import type { StepOutcome } from "#approve-chain/index";
import { sanitizeAuditReason } from "#approve-chain/services/audit/audit";
import type { SessionState } from "../session/state";
import type { AuditEvent } from "../pi/extension-ports";

import { reasonForBlockedOutcome } from "./review-result";

export function auditStep(
  audit: (event: AuditEvent) => void,
  session: SessionState,
  requestId: string,
  prepared: { readonly stepKey: string },
  event: ToolCallEvent,
  outcome: StepOutcome,
): void {
  const denials = outcome.decision === "deny" ? outcome.reasons.flatMap((reason) => {
    const review = reason.review?.decision === "deny" ? reason.review : undefined;
    const nodeId = review?.nodeId ?? reason.nodeId;
    const detail = review?.reason ?? reason.reason;
    return nodeId === undefined ? [] : [{ nodeId,
      ...(detail === undefined ? {} : { reason: sanitizeAuditReason(detail) }) }];
  }) : [];
  audit({
    kind: "step",
    sessionId: session.id,
    requestId,
    stepKey: prepared.stepKey,

    toolCallId: event.toolCallId,
    toolName: event.toolName,
    decision: outcome.decision,
    ...(denials.length === 0 ? {} : { denials }),
    ...(outcome.decision === "blocked" ? { reason: reasonForBlockedOutcome(outcome.reason) } : {}),
  });
}

/**
 * One deny audit line per blocked tool call, whether a chain node denied it or
 * the host/sandbox boundary blocked it. The deciding node is attached by the
 * debug observer from the accepted unit decisions of the same call.
 */
export function auditDeny(
  audit: (event: AuditEvent) => void,
  ctx: ExtensionContext,
  event: ToolCallEvent,
  answer: { readonly reason: string; readonly reasonCode?: Reason["code"]; readonly reasonDetail?: string },
): void {
  audit({
    kind: "deny",
    sessionId: ctx.sessionManager.getSessionId(),
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    arguments: event.input,
    ...(answer.reasonCode === undefined ? {} : {
      reason: sanitizeAuditReason({
        code: answer.reasonCode,
        ...(answer.reasonDetail === undefined ? {} : { detail: answer.reasonDetail }),
      }),
    }),
  });
}
