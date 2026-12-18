import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SANDBOX_BYPASS_TOOL_NAME, createControlledExecution } from "#sandbox/index";
import { AuditService } from "./audit";
import { registerPermissionCommand } from "./host/commands/permission-command";
import { createPiAdapter } from "./host/pi/adapter";
import { registerEvents } from "./host/pi/events";
import { createSandboxRuntime, SandboxLifecycle } from "./host/pi/sandbox-lifecycle";
import { registerSessionTool, registerTools } from "./host/pi/tools";
import { createLearningPort } from "./host/project-rules/learning-port";
import { SessionRegistry } from "./host/session/registry";
import type { ReviewDebugSink } from "./review-debug";

export interface PermissionExtensionOptions {
  readonly reviewDebugSink?: ReviewDebugSink;
}

export default function registerPermissionExtension(
  api: ExtensionAPI,
  options: PermissionExtensionOptions = {},
): void {
  const agentDir = getAgentDir();
  const pi = createPiAdapter(api);
  const sandboxRuntime = createSandboxRuntime(agentDir);
  const snapshot = (ctx: ExtensionContext) => {
    const session = sessions.find(ctx.sessionManager.getSessionId());
    if (!session) throw new Error("session-disposed");
    return session.snapshot;
  };
  const execution = createControlledExecution(api, {
    agentDir, snapshot, runtime: sandboxRuntime,
    registerTool: tool => registerSessionTool(api, sessions, tool),
  });
  const lifecycle = new SandboxLifecycle(api, snapshot, sandboxRuntime, execution);
  const sessions: SessionRegistry = new SessionRegistry({
    agentDir, pi, audit: new AuditService({ agentDir, output: options.reviewDebugSink }),
    learning: createLearningPort({ agentDir, getAllTools: pi.getAllTools }, execution),
    sandbox: { ...execution, prepareTurn: lifecycle.prepareTurn },
    bypassToolName: SANDBOX_BYPASS_TOOL_NAME,
    startSandbox: ctx => lifecycle.start(ctx),
    startExecution: execution.startSession,
    hasBinding: execution.hasBinding,
    closeSandbox: async id => {
      try { await execution.closeSession(id); }
      finally { bypass.clearSession(id); }
    },
  });

  registerEvents(api, sessions, execution);
  const bypass = registerTools(api, sessions, execution, sandboxRuntime);
  registerPermissionCommand(api, sessions, lifecycle);
}
