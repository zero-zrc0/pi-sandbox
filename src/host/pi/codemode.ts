import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  CodemodeRuntimeSupervisor,
  collectSensitivePaths,
  createCodemodeHostToolExecutor,
  createManagedCodemodeExtension,
  createPiCodemodeRuntimeFactory,
  type createControlledExecution,
  type SandboxRuntimeManager,
} from "#sandbox/index";

export function registerCodemode(
  api: ExtensionAPI,
  sandboxRuntime: Pick<SandboxRuntimeManager, "state">,
  execution: Pick<ReturnType<typeof createControlledExecution>, "renderReason" | "snapshotForCall" | "registerManagedTool">,
) {
  const codemodeSupervisor = new CodemodeRuntimeSupervisor({
    createRuntime: createPiCodemodeRuntimeFactory(() => {
      const state = sandboxRuntime.state();
      return state.status === "ready" ? state.runtime : undefined;
    }, execution.renderReason),
  });
  const codemodeToolInfo = (name: string) => api.getAllTools().find((tool) => tool.name === name);
  const codemodeExecutor = createCodemodeHostToolExecutor({
    supervisor: codemodeSupervisor,
    resolveBackend(ctx, toolCallId) {
      const { config } = execution.snapshotForCall(ctx, toolCallId);
      return config.mode === "full-access" ? "full-access" : "restricted";
    },
    resolveSensitivePaths(ctx, toolCallId) {
      const { config } = execution.snapshotForCall(ctx, toolCallId);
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
    registerTool: (tool) => execution.registerManagedTool(tool, {
      cancelSession: codemodeExecutor.cancelSession,
    }),
  })(api);
}
