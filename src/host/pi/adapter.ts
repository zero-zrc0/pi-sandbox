import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isMcpAdapterTool } from "#approve-chain/services/tool-analysis/access-intent/mcp-targets";

export function createPiAdapter(pi: ExtensionAPI) {
  function sendMessage(
    message: { readonly customType: string; readonly content: string; readonly display: boolean },
    opts?: { readonly triggerTurn?: boolean; readonly deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void {
    try {
      pi.sendMessage(message, opts);
    } catch {
      // A reminder is informational; its failure never changes a decision.
    }
  }

  function appendEntry(customType: string, data?: unknown): void {
    try {
      pi.appendEntry(customType, data);
    } catch {
      // Persisted reminder state is best effort.
    }
  }

  function safeToolNames(): readonly string[] | undefined {
    try {
      return (pi.getAllTools() ?? []).map((tool) => tool.name);
    } catch {
      return undefined;
    }
  }

  /** True when Pi registered `mcp` as an adapter tool for this session. */
  function mcpAdapterToolRegistered(): boolean {
    try {
      return isMcpAdapterTool(pi.getAllTools().find((tool) => tool.name === "mcp"));
    } catch {
      return false;
    }
  }

  return { getAllTools: () => pi.getAllTools(), sendMessage, appendEntry, safeToolNames, mcpAdapterToolRegistered };
}
