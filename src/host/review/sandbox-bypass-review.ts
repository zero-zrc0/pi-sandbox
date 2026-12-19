import { AuditService } from "../../audit";
import type { SessionState } from "../session/state";
import { auditDeny } from "./audit";
import { resolveApproval, type ReviewHost } from "./call-review";
import type { ExtensionToolContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { canonicalJson } from "../../canonical-json";
import { sentenceFor } from "#approve-chain/contracts/decision-reasons";
import type { ToolElevation } from "../../approve-chain";

export interface SandboxBypassReviewInput {
  readonly toolCallId: string;
  readonly targetToolName: string;
  readonly toolDescription?: string;
  readonly arguments: unknown;
  readonly originalArguments?: unknown;
  readonly selectedFileTarget?: { readonly requestedPath: string; readonly resolvedPath: string };
  readonly reason: string;
  readonly elevation: ToolElevation;
}

export type SandboxBypassReviewAnswer =
  | { readonly block: true; readonly reason: string }
  | undefined;

export async function reviewSandboxBypass(
  host: ReviewHost,
  session: SessionState | undefined,
  input: SandboxBypassReviewInput,
  ctx: ExtensionToolContext,
): Promise<SandboxBypassReviewAnswer> {
  const event = {
    type: "tool_call",
    toolCallId: input.toolCallId,
    toolName: input.targetToolName,
    input: input.arguments,
  } as unknown as ToolCallEvent;
  if (session === undefined) {
    const reason = sentenceFor("APPROVAL_CHANNEL_UNAVAILABLE");
    auditDeny(entry => AuditService.write(entry, host.audit), ctx, event, { reason, reasonCode: "APPROVAL_CHANNEL_UNAVAILABLE" });
    return { block: true, reason };
  }
  if (session.handledToolCallIds.has(input.toolCallId)) {
    const reason = sentenceFor("HOST_CHECK_FAILED");
    auditDeny(entry => AuditService.write(entry, host.audit), ctx, event, { reason, reasonCode: "HOST_CHECK_FAILED" });
    return { block: true, reason };
  }
  session.handledToolCallIds.add(input.toolCallId);
  const answer = await resolveApproval(host, session, ctx, event, {
    onShellTargetChanged: () => {
      try {
        host.pi.appendEntry("permission:elevation-check-failure", {
          sessionId: session.id,
          toolCallId: input.toolCallId,
          targetToolName: input.targetToolName,
          stage: "shell-target-revalidation",
          reason: "a parsed command path changed after approval",
        });
      } catch { /* Keep the denial if diagnostics fail. */ }
    },
    hostExecutionRequest: {
      reason: input.reason,
      elevation: input.elevation,
      ...(input.toolDescription === undefined ? {} : { toolDescription: input.toolDescription }),
      ...(canonicalJson(input.originalArguments ?? input.arguments) === canonicalJson(input.arguments)
        ? {}
        : { originalArguments: (input.originalArguments ?? input.arguments) as Record<string, unknown> }),
    },
    ...(input.selectedFileTarget === undefined ? {} : {
      selectedFileTargets: { [input.toolCallId]: input.selectedFileTarget },
    }),
  });
  if (answer !== undefined && !("kind" in answer && answer.kind === "host-execution")) {
    auditDeny(entry => AuditService.write(entry, host.audit), ctx, event, answer);
    return { block: true, reason: answer.reason };
  }
  return undefined;
}
