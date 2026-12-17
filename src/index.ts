import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAnalysisPort } from "./host/review/analysis-port";
import { registerPermissionCommand } from "./host/commands/permission-command";
import { createPermissionExtension } from "./host/pi/index";
import { createPublicationFactory } from "./host/session/publication";
import { createAnalysisCache } from "#approve-chain/index";
import { SANDBOX_BYPASS_TOOL_NAME, createControlledExecution } from "#sandbox/index";
import type { ReviewDebugSink } from "./review-debug";

import { SessionRegistry } from "./host/session/registry";
import { createSandboxRuntime, SandboxLifecycle } from "./host/pi/sandbox-lifecycle";
import { createSessionDebug } from "./host/review/debug";
import { createLearningPort } from "./host/project-rules/learning-port";
import { registerBypass } from "./host/pi/bypass";
import { registerCodemode } from "./host/pi/codemode";
import { installSessionEvents, installSessionCleanup } from "./host/pi/session-events";

export interface PermissionExtensionOptions {
  readonly reviewDebugSink?: ReviewDebugSink;
}

//注册入口
export default function registerPermissionExtension(
  api: ExtensionAPI,
  options: PermissionExtensionOptions = {},
): void {
  const sessions = new SessionRegistry(api);
  const debug = createSessionDebug(sessions, options.reviewDebugSink);
  const analysisCache = createAnalysisCache();
  const sandboxRuntime = createSandboxRuntime(sessions.agentDir);
  const execution = createControlledExecution({
    agentDir: sessions.agentDir,
    snapshot: sessions.snapshot,
    registrationPath: fileURLToPath(import.meta.url),
    runtime: sandboxRuntime,
  });
  const lifecycle = new SandboxLifecycle(api, sessions, sandboxRuntime, execution);
  const host = createPermissionExtension({
    publications: createPublicationFactory({
      sessions,
      agentDir: sessions.agentDir,
      reviewDebug: debug.reviewDebug,
      isReviewDebugEnabledForSession: debug.isReviewDebugEnabledForSession,
    }),
    analysis: createAnalysisPort({ runtimes: sessions.runtimes, cache: analysisCache }),
    learning: createLearningPort(sessions, execution),
    sessionPaths: sessions.paths,
    audit: debug.audit,
    sandboxRun: lifecycle.capability,
    sandbox: { ...execution, prepareTurn: lifecycle.prepareTurn },
    bypassToolName: SANDBOX_BYPASS_TOOL_NAME,
  });

  installSessionEvents(api, sessions, host, lifecycle, execution, analysisCache);
  execution.install(api, host);
  registerCodemode(api, sandboxRuntime, execution);
  const bypass = registerBypass(api, sessions, execution, host);
  registerPermissionCommand(api, { sessions, host, bypass, sandboxRuntime, execution });
  installSessionCleanup(api, sessions, bypass);
}
