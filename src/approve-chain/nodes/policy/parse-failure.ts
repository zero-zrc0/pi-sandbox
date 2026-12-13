/**
 * Whether this call's shell parse is incomplete.
 *
 * Parse failure, partial parse and path-resolution failure are all treated as
 * parse failure: the policy node asks instead of trusting facts it could not
 * derive.
 */
import type { Reason } from "#approve-chain/contracts";
import type { CallState } from "#approve-chain/contracts";
import type { StepContext } from "#approve-chain/runtime/run-step-chain";
import type { PolicyNodeOptions } from "#approve-chain/nodes/policy";

const BASH_TOOL_NAMES: ReadonlySet<string> = new Set(["bash", "shell"]);

export async function parseFailureReason(
  call: CallState,
  context: StepContext,
  options: PolicyNodeOptions,
): Promise<Reason | undefined> {
  if (call.toolName === "powershell") {
    const view = context.powershellPrograms?.[call.toolCallId];
    if (view === undefined) {
      return { code: "UNKNOWN_DENIED", detail: "the PowerShell command could not be parsed" };
    }
    if (!view.result.ok) {
      return { code: "UNKNOWN_DENIED", detail: "the PowerShell command could not be parsed" };
    }
    if (view.result.summary.completeness !== "complete") {
      return { code: "UNKNOWN_DENIED", detail: "the PowerShell command was only partially parsed" };
    }
    return undefined;
  }
  if (!BASH_TOOL_NAMES.has(call.toolName)) return undefined;

  const view = context.bashPrograms?.[call.toolCallId];
  if (view !== undefined) {
    if (!view.parsed) {
      return { code: "UNKNOWN_DENIED", detail: "the shell command could not be parsed" };
    }
    if (view.parseUnresolved) {
      return { code: "UNKNOWN_DENIED", detail: "the shell command was only partially parsed" };
    }
    return undefined;
  }
  if (options.getBashProgram === undefined) return undefined;
  try {
    const program = await options.getBashProgram(call);
    if (program === undefined) return undefined;
    if (!program.parsed) {
      return { code: "UNKNOWN_DENIED", detail: "the shell command could not be parsed" };
    }
    if (program.parseUnresolved) {
      return { code: "UNKNOWN_DENIED", detail: "the shell command was only partially parsed" };
    }
  } catch {
    return { code: "UNKNOWN_DENIED", detail: "the shell command could not be parsed" };
  }
  return undefined;
}
