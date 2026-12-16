import { analyzePowerShellParse, type PowerShellProgramFactsView } from "#approve-chain/services/tool-analysis/access-intent/powershell/analysis";
import type {
  PowerShellProgramProvider,
  PowerShellProgramRequest,
} from "#approve-chain/nodes/analysis";

function freezeFacts<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) freezeFacts(child, seen);
  return Object.freeze(value);
}

export async function readPowerShellFacts(call: PowerShellProgramRequest, provider: PowerShellProgramProvider,
  cwd: string): Promise<PowerShellProgramFactsView | undefined> {
  try {
    const result = await provider(call);
    const commandText = call.arguments.command;
    if (result === undefined || typeof commandText !== "string") return undefined;
    return freezeFacts({
      toolCallId: call.toolCallId,
      commandText,
      cwd,
      result,
      analysis: analyzePowerShellParse({ call, commandText, cwd, result }),
    });
  } catch {
    return undefined;
  }
}
