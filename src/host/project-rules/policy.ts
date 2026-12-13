import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { StepCapture } from "#approve-chain/contracts";
import type { PolicyNodeOptions } from "#approve-chain/nodes/policy";
import type { ProjectRulesService, ProjectRulesSnapshot } from "#approve-chain/services/policy/project-rules/service";
import type { ExactAction, RuleExecutionContext } from "#approve-chain/services/policy/project-rules/types";
import { captureProjectRuleAction, captureProjectRuleTools } from "./action";

/** Capture rule, registration and execution facts once for the entire batch. */
export async function captureProjectRulePolicy(input: {
  readonly capture: StepCapture;
  readonly cwd: string;
  readonly tools: ReturnType<ExtensionAPI["getAllTools"]>;
  readonly execution: (toolCallId: string) => RuleExecutionContext;
  readonly service: Pick<ProjectRulesService, "capture">;
  readonly onAction?: (action: ExactAction) => void;
}): Promise<{ readonly policy: NonNullable<PolicyNodeOptions["projectRules"]>;
  readonly rulesRevision: number; readonly intentRevision: number; readonly snapshot: ProjectRulesSnapshot | undefined }> {
  const tools = captureProjectRuleTools(input.tools);
  const executions = new Map(input.capture.directCalls.map(call => [call.toolCallId, structuredClone(input.execution(call.toolCallId))]));
  const rules = await input.service.capture();
  return {
    rulesRevision: rules.revision,
    intentRevision: rules.intentRevision,
    snapshot: rules.snapshot(),
    policy: async ({ call, facts, step }) => {
      const execution = executions.get(call.toolCallId);
      if (execution === undefined) return "none";
      const action = captureProjectRuleAction({ call, facts, tool: tools.get(call.toolName), cwd: input.cwd, execution,
        selectedFilePath: step.selectedFilePaths?.[call.toolCallId], selectedShellTarget: step.selectedShellTargets?.[call.toolCallId] });
      if (action === undefined) {
        if (!["bash", "shell", "powershell", "read", "write", "edit", "grep", "find", "ls"].includes(call.toolName)) return "none";
        const unresolved = captureProjectRuleAction({ call, facts, tool: tools.get(call.toolName), cwd: input.cwd, execution,
          allowUnresolvedShell: true, allowUnresolvedFile: true });
        return unresolved !== undefined && rules.evaluate(unresolved).kind === "deny" ? "deny" : "none";
      }
      try { input.onAction?.(action); } catch { /* Learning is advisory. */ }
      const result = rules.evaluate(action);
      if (result.kind === "deny") return "deny";
      return result.kind === "allow" && result.remainingAskScopeIds.length === 0 ? "allow" : "none";
    },
  };
}
