import type { CallState } from "#approve-chain/contracts";

export function hasCompleteShellAnalysis(call: CallState): boolean {
  if (call.toolName === "bash") {
    const view = call.bashProgram;
    return view !== undefined && view.commandText === call.arguments.command && view.parsed && !view.parseUnresolved;
  }
  if (call.toolName === "powershell") {
    const view = call.powerShellProgram;
    return view !== undefined && view.toolCallId === call.toolCallId && view.commandText === call.arguments.command &&
      view.result.ok && view.result.summary.completeness === "complete";
  }
  return false;
}
