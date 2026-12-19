import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  CodemodeRuntimeSupervisor,
  collectSensitivePaths,
  createCodemodeHostToolExecutor,
  createManagedCodemodeExtension,
  createPiCodemodeRuntimeFactory,
  type SandboxTools,
} from "#sandbox/index";

export function registerCodemode(
  api: ExtensionAPI,
  sandbox: Pick<SandboxTools, "readyRuntime" | "renderReason" | "snapshotForCall" | "registerManagedTool">,
) {
  const codemodeSupervisor = new CodemodeRuntimeSupervisor({
    createRuntime: createPiCodemodeRuntimeFactory(sandbox.readyRuntime, sandbox.renderReason),
  });
  const codemodeToolInfo = (name: string) => api.getAllTools().find((tool) => tool.name === name);
  const codemodeExecutor = createCodemodeHostToolExecutor({
    supervisor: codemodeSupervisor,
    resolveBackend(ctx, toolCallId) {
      const { config } = sandbox.snapshotForCall(ctx, toolCallId);
      if (config.mode === "full-access") return "full-access";
      if (!config.experimental.sandboxEnabled) throw new Error("sandbox-unavailable: OS sandbox is disabled");
      return "restricted";
    },
    resolveSensitivePaths(ctx, toolCallId) {
      const { config } = sandbox.snapshotForCall(ctx, toolCallId);
      return collectSensitivePaths({
        agentDirectory: getAgentDir(),
        cwd: ctx.cwd,
        denyPaths: config.execution.denyPaths,
      });
    },
    getToolInfo: codemodeToolInfo,
    appendEntry: (customType, data) => api.appendEntry(customType, data),
    modelsEnabled: true,
  });
  createManagedCodemodeExtension({
    execute: codemodeExecutor,
    registerTool: (tool) => sandbox.registerManagedTool(tool, {
      cancelSession: codemodeExecutor.cancelSession,
    }),
  })(api);
}
