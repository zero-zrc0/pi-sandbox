import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { SessionRegistry } from "../session/registry";

export function registerToolExecution(
  api: ExtensionAPI,
  sessions: SessionRegistry,
): void {
  api.on("tool_execution_start", (event, ctx) => {
    const session = sessions.approval(ctx.sessionManager.getSessionId());
    if (session === undefined) return;
    sessions.audit.write({
      kind: "execution",
      sessionId: session.id,
      phase: "start",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      ...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
    });
  });
  api.on("tool_execution_end", (event, ctx) => {
    const session = sessions.approval(ctx.sessionManager.getSessionId());
    if (session === undefined) return;
    // Pi ends blocked calls before dispatching the next sibling, with no execution duration.
    if (event.parentToolCallId === undefined && event.isError && event.durationMs === undefined) {
      session.failedBeforeExecution.add(event.toolCallId);
    }
    sessions.audit.write({
      kind: "execution",
      sessionId: session.id,
      phase: "end",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      ...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
      isError: event.isError === true,
    });
  });
}
