import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SandboxTools } from "#sandbox/index";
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
  sandbox: SandboxTools,
) {
  sandbox.setToolRegistrar(tool => registerSessionTool(api, sessions, tool));
  registerBuiltinTools(sandbox);
  sandbox.registerMcp();
  registerCodemode(api, sandbox);
  const bypass = createBypassTool(api, sessions, sandbox);
  registerSessionTool(api, sessions, bypass.tool);
}
