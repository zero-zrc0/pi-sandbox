import { checkedStep } from "#approve-chain-test/step-fixture";
import { prepareAnalyzedCalls } from "#approve-chain/contracts/prepare";
import { HumanApprovalNode, type HumanUI } from "#approve-chain/nodes/human";
import type { NodeBinding, Step } from "#approve-chain/runtime/run-step-chain";
import { describe, expect, it } from "vitest";
import { runStepChain as executeChain } from "#approve-chain/runtime/run-step-chain";
import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import { BUILTIN_POLICY_NODE, BUILTIN_SESSION_MEMORY_NODE } from "#approve-chain/nodes/ids";
function runStepChain({ human, nodes, units, capture, ...input }: Omit<Step, "state"> & {
  capture: import("#approve-chain/contracts").StepInput;
  nodes: readonly NodeBinding[];
  human?: HumanUI["select"];
  units: readonly { toolCallId: string; unitId: string; reason: string }[];
}) {
  const callUnits = new Map<string, { unitId: string; reason: string }[]>();
  for (const { toolCallId, ...unit } of units) {
    const list = callUnits.get(toolCallId) ?? [];
    list.push(unit);
    callUnits.set(toolCallId, list);
  }
  const prepared = prepareAnalyzedCalls(capture, callUnits);
  if (!prepared.ok) return Promise.resolve({ ok: false as const, reason: "prepare-failed" as const, detail: prepared.reason });
  const state = prepared.state;
  return executeChain({ step: { ...input, state }, nodes: human === undefined ? nodes : [
    ...nodes, { node: new HumanApprovalNode({ ui: { select: human }, cwd: process.cwd() }), position: "post", priority: null },
  ] });
}


/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

/** A capture plus one analysis unit per call, ready for `runApprovalChain`. */
function stepInput(callCount: number) {
  const calls = Array.from({ length: callCount }, (_, index) => {
    const args = { command: `echo ${index}` };
    return {
      toolCallId: `call-${index}`,
      toolName: "bash",
      arguments: args,

    };
  });
  const captured = checkedStep({
    stepKey: "step",
    sessionId: "session",
    sourceEntryId: "entry",
    manifestRevision: 0,
    complete: true,
    directCalls: calls,
  });
  if (!captured.ok) throw new Error(`capture failed: ${captured.reason}`);
  const units = captured.capture.calls.map((call) => ({
    toolCallId: call.toolCallId,
    unitId: `${call.toolCallId}:u0`,

    reason: "analysis fragment",
  }));
  return { capture: captured.capture, units };
}

/* ------------------------------------------------------------------ */
/* one node, one pass, no chunking                                     */
/* ------------------------------------------------------------------ */

describe("call-level runtime", () => {
  it("runs each node once for every call in the step", async () => {
    // 300 calls exceed the old 256-unit node-result batch; a chunked runtime
    // would invoke the node twice, a call-level runtime exactly once.
    const { capture, units } = stepInput(300);
    let invocations = 0;
    let seenTargets = 0;
    const result = await runStepChain({
      capture,
      units,

      nodes: [{
        position: "user",
        priority: 1,
        node: createBuiltinApprovalNode("user/observer", {
          evaluate: (context) => {
            invocations += 1;
            seenTargets = context.targetCallIds?.length ?? 0;
            return { decisions: [] };
          },
        }),
      }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(invocations).toBe(1);
    expect(seenTargets).toBe(300);
    expect(result.faults).toEqual([]);
    expect(result.results).toHaveLength(300);
    expect(result.results.every((entry) => entry.decision === "allow")).toBe(true);
  });

  it("accepts the initial unknown history record written by prepare (identity regression)", async () => {
    // prepareStep writes {revision:1, nodeId:"structure-analysis", decision:"unknown"}.
    // The identity node used to run the "a node never writes unknown" rule over
    // that origin record and denied every call with HOST_CHECK_FAILED.
    const { capture, units } = stepInput(2);
    const result = await runStepChain({
      capture,
      units,

      nodes: [
        {
          position: "front",
          priority: null,
          node: createBuiltinApprovalNode(BUILTIN_POLICY_NODE, {
            evaluate: () => ({
              decisions: capture.calls.map((call) => ({
                toolCallId: call.toolCallId,
                decision: "allow" as const,
              })),
            }),
          }),
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.faults).toEqual([]);
    expect(result.results.map((entry) => entry.decision)).toEqual(["allow", "allow"]);
  });

  it("maps an undecided call to allow and keeps only ask pending", async () => {
    const { capture, units } = stepInput(3);
    const [a, b, c] = capture.calls.map((call) => call.toolCallId);
    const result = await runStepChain({
      capture,
      units,

      nodes: [{
        position: "front",
        priority: null,
        node: createBuiltinApprovalNode(BUILTIN_POLICY_NODE, {
          evaluate: () => ({
            decisions: [
              { toolCallId: a!, decision: "allow" },
              { toolCallId: b!, decision: "ask", reason: { code: "UNKNOWN_DENIED", detail: "test" } },
              // c is left undecided: it stays unknown and the publisher maps it.
            ],
          }),
        }),
      }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results.map((entry) => [entry.toolCallId, entry.decision]))
      .toEqual([[a, "allow"], [c, "allow"]]);
    expect(result.pendingToolCallIds).toEqual([b]);
  });

  it("denies every call when the policy node faults", async () => {
    const { capture, units } = stepInput(2);
    let humanCalled = false;
    const result = await runStepChain({
      capture,
      units,

      nodes: [{
        position: "front",
        priority: null,
        node: createBuiltinApprovalNode(BUILTIN_POLICY_NODE, {
          evaluate: () => {
            throw new Error("policy failed");
          },
        }),
      }],
      human: async () => {
        humanCalled = true;
        return "approve" as const;
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // A policy fault fails closed to deny, so no call reaches the human stage.
    expect(result.results.map((entry) => entry.decision)).toEqual(["deny", "deny"]);
    expect(result.faults).toHaveLength(1);
    expect(humanCalled).toBe(false);
  });

  it("denies every call when the session-memory node faults", async () => {
    const { capture, units } = stepInput(1);
    const result = await runStepChain({
      capture,
      units,

      nodes: [{
        position: "post",
        priority: null,
        node: createBuiltinApprovalNode(BUILTIN_SESSION_MEMORY_NODE, {
          evaluate: () => {
            throw new Error("memory failed");
          },
        }),
      }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results.map((entry) => entry.decision)).toEqual(["deny"]);
    expect(result.faults).toHaveLength(1);
  });
});
