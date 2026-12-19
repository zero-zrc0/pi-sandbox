import { describe, expect, it } from "vitest";
import type { CallState } from "#approve-chain/contracts";
import type { SessionMemoryFinalizeInput, ReviewRevisions } from "#approve-chain/services/context/types";
import { ModelSessionMemory } from "#approve-chain/nodes/session-memory/model-memory";

const revisions: ReviewRevisions = { owner: 1, navigation: 1, authorization: 1, configuration: 1, intent: 1 };
const call = { toolCallId: "call-1", toolName: "write", arguments: { path: "a.txt", content: "hello" },
  decision: "ask", selectedFilePath: "/work/a.txt", units: [] } as unknown as CallState;
const input = { sessionId: "session-1", stepKey: "step-1", owner: "agent", revisions, cwd: "/work",
  mode: "auto-review" as const, scope: "scope-1", call, verdict: "allow" as const };
const finalized: SessionMemoryFinalizeInput = { sessionId: "session-1", stepKey: "step-1", owner: "agent",
  revisions, mode: "auto-review", calls: [{ toolCallId: call.toolCallId, toolName: call.toolName,
    arguments: call.arguments, decision: "allow" }] };
const lookup = { cwd: "/work", mode: "auto-review" as const, scope: "scope-1" };

describe("model session memory", () => {
  it("remembers only after the same final decision and matches the resolved target and execution scope", () => {
    const memory = new ModelSessionMemory();
    memory.stage(input);
    expect(memory.read(call, lookup)).toBeUndefined();
    memory.finalize(finalized);
    expect(memory.read(call, lookup)).toMatchObject({ decision: "allow" });
    expect(memory.read({ ...call, arguments: { ...call.arguments, content: "changed" } }, lookup)).toBeUndefined();
    expect(memory.read({ ...call, selectedFilePath: "/elsewhere/a.txt" }, lookup)).toBeUndefined();
    expect(memory.read(call, { ...lookup, scope: "different" })).toBeUndefined();
    expect(memory.read(call, { ...lookup, mode: "default" })).toBeUndefined();
  });

  it("discards a suggestion when the final verdict changes or its call is cancelled", () => {
    const memory = new ModelSessionMemory();
    memory.stage(input);
    memory.finalize({ ...finalized, calls: [{ ...finalized.calls[0]!, decision: "deny" }] });
    expect(memory.read(call, lookup)).toBeUndefined();
    memory.stage(input);
    memory.discard(call.toolCallId);
    memory.finalize(finalized);
    expect(memory.read(call, lookup)).toBeUndefined();
  });

  it("remembers a matching denial only within the owning session", () => {
    const memory = new ModelSessionMemory();
    const other = new ModelSessionMemory();
    memory.stage({ ...input, verdict: "deny", reason: "not suitable" });
    memory.finalize({ ...finalized, calls: [{ ...finalized.calls[0]!, decision: "deny" }] });
    expect(memory.read(call, lookup)).toMatchObject({ decision: "deny", reason: { code: "AUTO_REVIEW_DENIED" } });
    expect(other.read(call, lookup)).toBeUndefined();
  });

  it("remembers a completely analyzed shell call without file targets", () => {
    const memory = new ModelSessionMemory();
    const shell = { ...call, toolName: "bash", arguments: { command: "pwd" }, selectedFilePath: undefined,
      shellAnalysis: { shell: "bash", command: "pwd", cwd: "/work", completeness: "complete",
        targets: { targets: [], unknown: false }, programInvocations: [], operations: [] } } as unknown as CallState;
    memory.stage({ ...input, call: shell });
    memory.finalize({ ...finalized, calls: [{ ...finalized.calls[0]!, toolName: "bash", arguments: shell.arguments }] });
    expect(memory.read(shell, lookup)).toMatchObject({ decision: "allow" });
    expect(memory.read({ ...shell, shellAnalysis: { ...shell.shellAnalysis!, completeness: "uncertain" } }, lookup)).toBeUndefined();
  });

  it("does not remember elevation or unresolved file targets and clears state on disposal", () => {
    const memory = new ModelSessionMemory();
    memory.stage({ ...input, call: { ...call, decision: "escalate" } });
    memory.stage({ ...input, call: { ...call, selectedFilePath: undefined } });
    memory.finalize(finalized);
    expect(memory.read(call, lookup)).toBeUndefined();
    memory.stage(input);
    memory.finalize(finalized);
    memory.dispose();
    expect(memory.read(call, lookup)).toBeUndefined();
  });
});
