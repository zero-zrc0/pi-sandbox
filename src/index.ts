import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerPermissionCommand } from "./host/commands/permission-command";
import { createSessionManager } from "./host/session/manager";
import { SANDBOX_BYPASS_TOOL_NAME, createControlledExecution } from "#sandbox/index";
import type { ReviewDebugSink } from "./review-debug";

import { SessionRegistry } from "./host/session/registry";
import { createSandboxRuntime, SandboxLifecycle } from "./host/pi/sandbox-lifecycle";
import { createLearningPort } from "./host/project-rules/learning-port";
import { registerBypass } from "./host/pi/bypass";
import { registerCodemode } from "./host/pi/codemode";
import { installEvents, installSessionCleanup } from "./host/pi/events";

export interface PermissionExtensionOptions {
  readonly reviewDebugSink?: ReviewDebugSink;
}

export default function registerPermissionExtension(
  api: ExtensionAPI,
  options: PermissionExtensionOptions = {},
): void {
  const sessions = new SessionRegistry(api, { output: options.reviewDebugSink });
  const sandboxRuntime = createSandboxRuntime(sessions.agentDir);
  const execution = createControlledExecution({
    agentDir: sessions.agentDir,
    snapshot: sessions.snapshot,
    registrationPath: fileURLToPath(import.meta.url),
    runtime: sandboxRuntime,
  });
  const lifecycle = new SandboxLifecycle(api, sessions, sandboxRuntime, execution);
  const manager = createSessionManager(sessions, {
    learning: createLearningPort(sessions, execution),
    sandbox: { ...execution, prepareTurn: lifecycle.prepareTurn },
    bypassToolName: SANDBOX_BYPASS_TOOL_NAME,
  });

  installEvents(api, manager, { lifecycle, execution });
  execution.install(api, manager);
  registerCodemode(api, sandboxRuntime, execution);
  const bypass = registerBypass(api, sessions, execution, manager);
  registerPermissionCommand(api, { sessions, manager, bypass, sandboxRuntime, execution });
  installSessionCleanup(api, sessions, bypass);
}
