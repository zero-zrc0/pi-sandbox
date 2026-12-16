import { checkedStep } from "#approve-chain-test/step-fixture";
import { describe, expect, it, vi } from "vitest";
import { readPowerShellFacts } from "#approve-chain/nodes/analysis/powershell-facts";
import type { PowerShellProgramProvider } from "#approve-chain/nodes/analysis";

describe("PowerShell fact projection", () => {
  it("collects the same cached parse and binds it to the captured call ID", async () => {
    const commandText = "__pi_missing_external__ status";
    const args = { command: commandText };
    const captured = checkedStep({
      stepKey: "step-1",
      sessionId: "session-1",
      sourceEntryId: "entry-1",
      manifestRevision: 1,
      complete: true,
      directCalls: [{
        toolCallId: "call-1",
        toolName: "powershell",
        arguments: args,

      }],
    });
    if (!captured.ok) throw new Error("valid PowerShell call was rejected");

    const result = {
      ok: true as const,
      summary: {
        engineIdentity: "windows-powershell/5.1",
        completeness: "complete" as const,
        parseErrors: [],
        units: [{ start: 0, end: commandText.length }],
        programCalls: [{
          start: 0,
          end: commandText.length,
          commandName: "__pi_missing_external__",
          arguments: ["status"],
          dynamic: false,
          dotSource: false,
        }],
        languageOperations: [],
        features: [],
        astNodeCount: 3,
        maxDepth: 2,
      },
    };
    const provider: PowerShellProgramProvider = vi.fn(async () => result);
    const view = await readPowerShellFacts(captured.capture.calls[0]!, provider, "C:/workspace");

    expect(provider).toHaveBeenCalledTimes(1);
    expect(view).toMatchObject({
      toolCallId: "call-1",
      commandText,
      cwd: "C:/workspace",
      result,
      analysis: {
        completeness: "uncertain",
        units: [{ text: commandText }],
        programInvocations: [{
          program: { status: "known", value: "__pi_missing_external__" },
          executable: { status: "unknown" },
          argv: { status: "known", value: ["status"] },
          cwd: { status: "known", value: "C:/workspace" },
        }],
      },
    });
    expect(Object.isFrozen(view)).toBe(true);
    expect(view?.result).toBe(result);
    expect(Object.isFrozen(result.summary.programCalls[0]!.arguments)).toBe(true);
    expect(() => result.summary.programCalls[0]!.arguments.push("extra")).toThrow();
    expect(Object.isFrozen(view?.analysis.programInvocations[0]?.argv)).toBe(true);
    const argv = view?.analysis.programInvocations[0]?.argv;
    if (argv?.status !== "known") throw new Error("expected known arguments");
    expect(Object.isFrozen(argv.value)).toBe(true);
  });
});
