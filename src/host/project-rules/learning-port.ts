import type { LearningPort, PermissionPublication } from "../pi/extension-ports";
import { createProjectRuleLearning } from "./learning";
import { reconcileProjectRules } from "./reconcile";
import { projectRulesLocation, resolvePiRoot, resolveProjectIdentity } from "#approve-chain/services/policy/project-rules/identity";
import { FileProjectRulesStore } from "#approve-chain/services/policy/project-rules/storage";
import type { createControlledExecution } from "#sandbox/index";

import type { SessionRegistry } from "../session/registry";

function learningJudge(_ctx: unknown, { learningModel }: PermissionPublication): string | undefined {
  return learningModel === undefined ? undefined : `${learningModel.provider}/${learningModel.id}`;
}

export function createLearningPort(
  { agentDir, getAllTools }: Pick<SessionRegistry, "agentDir" | "getAllTools">,
  execution: Pick<ReturnType<typeof createControlledExecution>, "snapshotForCall" | "sandboxCapability">,
): LearningPort {
  return {
    create(input) {
      const identity = resolveProjectIdentity({ cwd: input.ctx.cwd });
      if (identity === undefined) return { dispose: () => undefined };
      const location = projectRulesLocation(identity, resolvePiRoot({ agentDir }));
      const store = new FileProjectRulesStore({ ...location, identity });
      return createProjectRuleLearning({ identity, store, tools: getAllTools,
        execution: (ctx, toolCallId) => {
          const snapshot = execution.snapshotForCall(ctx, toolCallId);
          const enabled = snapshot.config.experimental.sandboxEnabled && snapshot.config.mode !== "full-access";
          const capability = execution.sandboxCapability(ctx.sessionManager.getSessionId(), toolCallId);
          return { platform: process.platform, sandbox: { enabled, backend: enabled ? capability.backend : "host",
            configuration: snapshot.config.execution } };
        },
        judge: learningJudge,
        reconcile: reconcileProjectRules,
      }).create(input);
    },
  };
}
