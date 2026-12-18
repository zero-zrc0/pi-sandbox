import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { createControlledExecution, SandboxRuntimeManager } from "#sandbox/index";
import { registerBuiltinTools } from "#sandbox/adapters/pi/registration";
import type { AnyToolDefinition } from "#sandbox/adapters/pi/execution-adapter";
import type { SessionRegistry } from "../session/registry";
import { createBypassTool } from "./bypass";
import { registerCodemode } from "./codemode";

export function registerSessionTool(api: ExtensionAPI, sessions: SessionRegistry, tool: AnyToolDefinition) {
  api.registerTool({
    ...tool,
    execute: (...args: Parameters<AnyToolDefinition["execute"]>) => sessions.get(args[4]).executeTool(tool, ...args),
  });
}

export function registerTools(
  api: ExtensionAPI,
  sessions: SessionRegistry,
  execution: ReturnType<typeof createControlledExecution>,
  runtime: SandboxRuntimeManager,
) {
  registerBuiltinTools(execution);
  execution.registerMcp();
  registerCodemode(api, runtime, execution);
  const bypass = createBypassTool(api, sessions, execution);
  registerSessionTool(api, sessions, bypass.tool);
  return bypass;
}
