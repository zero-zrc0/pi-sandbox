import { analyzeBashProgramCalls } from "../nodes/policy/shell-policy";
import { shellTargetReview } from "../services/tool-analysis/shell-target-review";
import { freezeTree } from "../contracts/shared";
import type { ShellAnalysis } from "../services/policy/shell-policy/facts";
import type { BashProgramFactsView, CallState } from "../contracts";
import type { PowerShellProgramFactsView } from "../services/tool-analysis/access-intent/powershell/analysis";

/** Bind evidence and path identity to the call that produced them. */
export function withCallAnalysis(call: CallState, input: {
  readonly cwd: string;
  readonly bashProgram?: BashProgramFactsView;
  readonly powerShellProgram?: PowerShellProgramFactsView;
  readonly selectedFilePath?: string;
}): CallState {
  const { bashProgram, powerShellProgram, selectedFilePath } = input;
  const shellAnalysis = shellAnalysisFor(call, input.cwd, bashProgram, powerShellProgram);
  const targets = shellAnalysis?.targets;
  const selectedShellTarget = targets === undefined || targets.unknown || targets.targets.length === 0 ||
      targets.targets.some(target => target.actualPath === undefined || target.effect === "unknown")
    ? undefined
    : JSON.stringify(targets.targets.map(target => [target.requestedPath, target.actualPath, target.effect]).sort());
  return freezeTree({
    ...call,
    ...(bashProgram === undefined ? {} : { bashProgram }),
    ...(powerShellProgram === undefined ? {} : { powerShellProgram }),
    ...(shellAnalysis === undefined ? {} : { shellAnalysis: freezeTree(structuredClone(shellAnalysis)) }),
    ...(selectedFilePath === undefined ? {} : { selectedFilePath }),
    ...(selectedShellTarget === undefined ? {} : { selectedShellTarget }),
  });
}

function shellAnalysisFor(call: CallState, cwd: string, bashView?: BashProgramFactsView,
  powershellView?: PowerShellProgramFactsView): ShellAnalysis | undefined {
  const command = call.arguments.command;
  if (typeof command !== "string") return undefined;
  const targets = shellTargetReview({
    call,
    ...(bashView === undefined ? {} : { bashView }),
    ...(powershellView === undefined ? {} : { powershellView }),
  });
  if (targets === undefined) return undefined;
  if (call.toolName === "powershell") {
    const view = powershellView?.commandText === command && powershellView.toolCallId === call.toolCallId
      ? powershellView : undefined;
    return {
      shell: "powershell", command, cwd: view?.cwd ?? cwd, targets,
      completeness: view?.analysis.completeness ?? "failed",
      programInvocations: view?.analysis.programInvocations ?? [],
      operations: view?.analysis.operations ?? [],
    };
  }
  const view = bashView?.commandText === command ? bashView : undefined;
  const { invocations, operations, cwd: parsedCwd } = analyzeBashProgramCalls({ call, view });
  return {
    shell: "bash", command, cwd: parsedCwd || cwd, targets,
    completeness: view === undefined ? "failed" : view.parseUnresolved ? "uncertain" : view.parsed ? "complete" : "failed",
    programInvocations: invocations, operations,
  };
}
