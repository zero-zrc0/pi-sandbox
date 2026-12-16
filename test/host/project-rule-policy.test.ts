import { checkedStep } from "#approve-chain-test/step-fixture";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type CallState } from "#approve-chain/contracts";
import type { ChainCallFacts } from "#approve-chain/nodes/policy/evaluation/facts";
import type { ProjectRulesEvaluation } from "#approve-chain/services/policy/project-rules/service";
import { captureProjectRulePolicy } from "../../src/host/project-rules/policy";

const tool = { name: "read", description: "Read", parameters: { type: "object" }, exposure: "direct",
  sourceInfo: { path: "builtin:read", source: "builtin", scope: "user", origin: "top-level" } } as ReturnType<ExtensionAPI["getAllTools"]>[number];
const call = { toolCallId: "one", toolName: "read", arguments: { path: "file.txt" } } as unknown as CallState;
const facts: ChainCallFacts = { toolCallId: "one", toolName: "read", units: [
  { unitId: "one:0", toolName: "read", access: [{ kind: "read", path: "file.txt" }] },
] };
const captured = checkedStep({ stepKey: "step", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0,
  complete: true, directCalls: [{ toolCallId: "one", toolName: "read", arguments: { path: "file.txt" } }] });
if (!captured.ok) throw new Error(captured.reason);

describe("batch project rule policy", () => {
  it("pins the tool and execution inputs before awaiting the rule snapshot", async () => {
    const mutable = { ...tool, sourceInfo: { ...tool.sourceInfo } };
    const execution = { platform: "darwin", sandbox: { enabled: true, backend: "seatbelt", configuration: {} } };
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const observe = vi.fn();
    const building = captureProjectRulePolicy({ capture: captured.capture, cwd: "/project", tools: [mutable],
      execution: () => execution, onAction: observe,
      service: { capture: async () => { await waiting; return { revision: 3, intentRevision: 4,
        evaluate: () => ({ kind: "none", revision: 3, intentRevision: 4, needsReviewRuleIds: [] }), snapshot: () => undefined }; } } });
    mutable.sourceInfo.path = "changed";
    execution.platform = "linux";
    release();
    const result = await building;
    expect(result).toMatchObject({ rulesRevision: 3, intentRevision: 4 });
    expect(await result.policy({ call: { ...call, selectedFilePath: "/project/file.txt" }, facts, step: {} as never })).toBe("none");
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ tool: expect.objectContaining({ origin: expect.stringContaining("builtin:read") }),
      execution: expect.objectContaining({ platform: "darwin" }) }));
  });

  it("only grants when every scope is covered and keeps learned denies", async () => {
    let decision: ProjectRulesEvaluation = { kind: "allow", revision: 1, intentRevision: 1, ruleIds: ["r"],
      coveredScopeIds: [], remainingAskScopeIds: ["one:0:0"], needsReviewRuleIds: [] };
    const result = await captureProjectRulePolicy({ capture: captured.capture, cwd: "/project", tools: [tool],
      execution: () => ({ platform: "linux", sandbox: { enabled: true, backend: "backend", configuration: {} } }),
      service: { capture: async () => ({ revision: 1, intentRevision: 1, evaluate: () => decision, snapshot: () => undefined }) } });
    const evaluate = () => result.policy({ call: { ...call, selectedFilePath: "/project/file.txt" }, facts, step: {} as never });
    expect(await evaluate()).toBe("none");
    decision = { ...decision, remainingAskScopeIds: [] };
    expect(await evaluate()).toBe("allow");
    decision = { kind: "deny", revision: 1, intentRevision: 1, ruleIds: ["d"], needsReviewRuleIds: [] };
    expect(await evaluate()).toBe("deny");
  });

  it("preserves an existing denial when a file target cannot be captured", async () => {
    const result = await captureProjectRulePolicy({ capture: captured.capture, cwd: "/project", tools: [tool],
      execution: () => ({ platform: "linux", sandbox: { enabled: true, backend: "backend", configuration: {} } }),
      service: { capture: async () => ({ revision: 1, intentRevision: 1,
        evaluate: () => ({ kind: "deny", revision: 1, intentRevision: 1, ruleIds: ["d"], needsReviewRuleIds: [] }),
        snapshot: () => undefined }) } });
    expect(await result.policy({ call, facts, step: {} as never })).toBe("deny");
  });
});
