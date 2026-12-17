import type { ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { formatPiSandboxError } from "../../error-format";
import type { PermissionPublication } from "../session/state";
import { resolveApproval, type ReviewAnswer, type ReviewHost, type ReviewSessions, type SandboxReviewInput } from "../review/call-review";
import { auditDeny } from "../review/audit";
import { blockedAnswer, toToolCallResult } from "../review/review-result";
import type { SessionManager } from "../session/manager";

export async function onToolCall(
  host: ReviewHost,
  sessionManager: ReviewSessions & Pick<SessionManager, "ensureSession" | "sessionUnavailableReason" | "prepareStandalone">,
  event: ToolCallEvent,
  ctx: ExtensionContext,
): Promise<ToolCallEventResult | undefined> {
  const { options, chain, audit } = host;
  const { ensureSession, sessionUnavailableReason, ensurePublication, prepareStandalone } = sessionManager;

  const session = ensureSession(ctx);
  if (session === undefined) return { block: true, reason: sessionUnavailableReason(ctx) };
  const captured = chain.has(session.id, event.toolCallId);
  const preparing = captured ? session.turnTransition : prepareStandalone(ctx, session);
  if (preparing) await preparing;
  session.reviewing += 1;
  try {
    if (!captured && session.turn === undefined) await session.reload;
    const answer = await resolveToolCall(session.turn?.publication);
    if (answer !== undefined && "block" in answer) auditDeny(audit.write, ctx, event, answer);
    const result = toToolCallResult(answer);
    return result?.block === true
      ? { ...result, reason: formatPiSandboxError(result.reason) }
      : result;
  } finally {
    session.reviewing -= 1;
  }

  async function resolveToolCall(publication?: PermissionPublication): Promise<ReviewAnswer> {
    const session = ensureSession(ctx);
    if (session === undefined) return blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE");
    if (options.bypassToolName !== undefined && event.toolName === options.bypassToolName) return undefined;
    const capturedCall = chain.has(session.id, event.toolCallId);
    if (publication === undefined && session.publication === undefined && !capturedCall) {
      await ensurePublication(ctx, session);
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
      return resolveApproval(host, sessionManager, session, ctx, event, publication === undefined ? {} : { publication }).finally(() => {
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
      audit.error(session.id, "tool-call", error);
      return blockedAnswer("APPROVAL_ERROR");
    }
  }
}
