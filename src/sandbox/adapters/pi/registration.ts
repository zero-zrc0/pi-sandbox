import {
  createBashToolDefinition, createPowerShellToolDefinition, createReadToolDefinition,
  createWriteToolDefinition, createEditToolDefinition, createGrepToolDefinition,
  createFindToolDefinition, createLsToolDefinition, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { createControlledExecution } from "./controlled-execution";

type Execution = ReturnType<typeof createControlledExecution>;

const factories = [createBashToolDefinition, createPowerShellToolDefinition, createReadToolDefinition,
  createWriteToolDefinition, createEditToolDefinition, createGrepToolDefinition,
  createFindToolDefinition, createLsToolDefinition];

export function registerBuiltinTools(execution: Execution) {
  for (const factory of factories) execution.registerBuiltin(factory(process.cwd()));
}

export function registerExecutionEvents(api: ExtensionAPI, execution: Execution) {
  api.on("tool_execution_end", (event, ctx) => execution.releaseCall(ctx.sessionManager.getSessionId(), event.toolCallId));
  api.on("turn_end", (event, ctx) => execution.releaseCalls(ctx.sessionManager.getSessionId(), event.messageEntryId));
  api.on("agent_end", (_, ctx) => execution.releaseCalls(ctx.sessionManager.getSessionId()));
  api.on("session_before_switch", (_, ctx) => execution.cancelManagedSession(ctx.sessionManager.getSessionId()));
  api.on("session_before_fork", (_, ctx) => execution.cancelManagedSession(ctx.sessionManager.getSessionId()));
  api.on("mcp_servers_change", (_, ctx) => execution.mcpChanged(ctx.sessionManager.getSessionId()));
}
