import type { ExtensionToolContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { canonicalJson } from "#approve-chain/services/policy/project-rules/types";
import { sentenceFor, type Reason } from "#approve-chain/contracts/decision-reasons";
import type { ToolElevation } from "../approve-chain";
import type { CallReviewOptions, ReviewAnswer } from "./call-review";
import type { HostSession } from "./session/state";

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

export function createSandboxBypassReviewer(dependencies: {
  readonly ensureSession: (ctx: ExtensionToolContext) => HostSession | undefined;
  readonly sessionUnavailableReason: (ctx: ExtensionToolContext) => string;
  readonly resolveApproval: (
    session: HostSession,
    ctx: ExtensionToolContext,
    event: ToolCallEvent,
    input: CallReviewOptions,
  ) => Promise<ReviewAnswer>;
  readonly appendEntry: (customType: string, data: unknown) => void;
  /** Records one blocked elevation on the same deny line as a blocked tool call. */
  readonly auditDeny: (ctx: ExtensionToolContext, event: ToolCallEvent, answer: {
    readonly reason: string;
    readonly reasonCode?: Reason["code"];
    readonly reasonDetail?: string;
  }) => void;
}): (input: SandboxBypassReviewInput, ctx: ExtensionToolContext) => Promise<SandboxBypassReviewAnswer> {
  return async (input, ctx) => {
    const session = dependencies.ensureSession(ctx);
    const event = {
      type: "tool_call",
      toolCallId: input.toolCallId,
      toolName: input.targetToolName,
      input: input.arguments,
    } as unknown as ToolCallEvent;
    if (session === undefined) {
      const reason = dependencies.sessionUnavailableReason(ctx);
      dependencies.auditDeny(ctx, event, { reason, reasonCode: "APPROVAL_CHANNEL_UNAVAILABLE" });
      return { block: true, reason };
    }
    if (session.handledToolCallIds.has(input.toolCallId)) {
      const reason = sentenceFor("HOST_CHECK_FAILED");
      dependencies.auditDeny(ctx, event, { reason, reasonCode: "HOST_CHECK_FAILED" });
      return { block: true, reason };
    }
    session.handledToolCallIds.add(input.toolCallId);
    const answer = await dependencies.resolveApproval(session, ctx, event, {
      onShellTargetChanged: () => {
        try {
          dependencies.appendEntry("permission:elevation-check-failure", {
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
      dependencies.auditDeny(ctx, event, answer);
      return { block: true, reason: answer.reason };
    }
    return undefined;
  };
}
