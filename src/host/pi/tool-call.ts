import type { ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { AuditService } from "../../audit";
import { SANDBOX_BYPASS_TOOL_NAME } from "#sandbox/index";
import { formatPiSandboxError } from "../../error-format";
import type { SessionState, PermissionPublication } from "../session/state";
import { resolveApproval, type ReviewAnswer, type ReviewHost, type SandboxReviewInput } from "../review/call-review";
import { auditDeny } from "../review/audit";
import { blockedAnswer, toToolCallResult } from "../review/review-result";

export async function onToolCall(
  host: ReviewHost,
  session: SessionState,
  event: ToolCallEvent,
  ctx: ExtensionContext,
): Promise<ToolCallEventResult | undefined> {
  const { options, chain, audit } = host;
  const answer = await resolveToolCall(session.turn?.publication);
  if (answer !== undefined && "block" in answer) auditDeny(entry => AuditService.write(entry, audit), ctx, event, answer);
  const result = toToolCallResult(answer);
  return result?.block === true
    ? { ...result, reason: formatPiSandboxError(result.reason) }
    : result;

  async function resolveToolCall(publication?: PermissionPublication): Promise<ReviewAnswer> {
    if (session.disposed) return blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE");
    if (event.toolName === SANDBOX_BYPASS_TOOL_NAME) return undefined;
    const capturedCall = chain.has(session.id, event.toolCallId);
    if (publication === undefined && session.publication === undefined && !capturedCall) {
      await host.publications.ensure(ctx, session);
    }
    if (publication === undefined && session.publication === undefined && !capturedCall) {
      return blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE");
    }
    if (session.handledToolCallIds.has(event.toolCallId)) {
      return blockedAnswer("HOST_CHECK_FAILED");
    }
    session.handledToolCallIds.add(event.toolCallId);
    const review = (input?: SandboxReviewInput) => {
      const selectedFileTarget = typeof input?.requestedPath === "string" && typeof input.resolvedPath === "string"
        ? { requestedPath: input.requestedPath, resolvedPath: input.resolvedPath }
        : undefined;
      if (selectedFileTarget !== undefined) session.reviewPaths.set(event.toolCallId, selectedFileTarget);
      return resolveApproval(host, session, ctx, event, publication === undefined ? {} : { publication }).finally(() => {
        if (selectedFileTarget !== undefined && session.reviewPaths.get(event.toolCallId) === selectedFileTarget) {
          session.reviewPaths.delete(event.toolCallId);
        }
      });
    };
    try {
      if (options.sandbox !== undefined) {
        return await options.sandbox.guard(event, ctx, review);
      }
      return await review();
    } catch (error) {
      AuditService.error(session.id, "tool-call", error, audit);
      return blockedAnswer("APPROVAL_ERROR");
    }
  }
}
