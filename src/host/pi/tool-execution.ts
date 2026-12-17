import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { HostRuntime } from "./host-runtime";

export function registerToolExecution(
  api: ExtensionAPI,
  { sessions, audit }: Pick<HostRuntime, "sessions" | "audit">,
): void {
  api.on("tool_execution_start", (event, ctx) => {
    const session = sessions.get(ctx.sessionManager.getSessionId());
    if (session === undefined) return;
    audit({
      kind: "execution",
      sessionId: session.id,
      phase: "start",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      ...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
    });
  });
  api.on("tool_execution_end", (event, ctx) => {
    const session = sessions.get(ctx.sessionManager.getSessionId());
    if (session === undefined) return;
    // Pi ends blocked calls before dispatching the next sibling, with no execution duration.
    if (event.parentToolCallId === undefined && event.isError && event.durationMs === undefined) {
      session.failedBeforeExecution.add(event.toolCallId);
    }
    audit({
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
