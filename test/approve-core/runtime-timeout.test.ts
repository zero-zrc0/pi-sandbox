import { describe, expect, it } from "vitest";
import { reviewDigest } from "#approve-core/context/types";
import { captureStep } from "#approve-core/contracts";
import { orderChainNodes, runStepChain } from "../../src/approve-core/runtime";

describe("reviewer timeout", () => {
  it("preserves the configured timeout when ordering nodes", () => {
    const result = orderChainNodes([{
      position: "post",
      priority: null,
      timeoutMs: 5_000,
      node: { apiVersion: "1", id: "builtin/llm-approver", evaluate: () => ({ decisions: [] }) },
    }]);
    expect(result.ok && result.nodes[0]?.timeoutMs).toBe(5_000);
  });
});

describe("approval runtime faults", () => {
  it("records a node fault as one structured approval error", async () => {
    const args = { command: "write" };
    const capture = captureStep({
      stepKey: "fault-step",
      sessionId: "fault-session",
      sourceEntryId: "fault-entry",
      manifestRevision: 1,
      complete: true,
      directCalls: [{
        toolCallId: "fault-call",
        toolName: "bash",
        arguments: args,
        argumentsDigest: reviewDigest(args),
      }],
    });
    if (!capture.ok) throw new Error("valid fault call was rejected");

    const result = await runStepChain({
      capture: capture.capture,
      units: [{
        toolCallId: "fault-call",
        unitId: "fault-unit",
        actionDigest: capture.capture.directCalls[0]!.digest,
        reason: "structure:unit:fault-call",
      }],
      generation: 1,
      nodes: [{
        position: "front",
        priority: null,
        node: {
          apiVersion: "1",
          id: "plugin/fault",
          evaluate: () => { throw new Error("classifier transport closed"); },
        },
      }],
    });

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.faults[0]?.reason).toEqual({
      code: "APPROVAL_ERROR",
      detail: "plugin/fault: classifier transport closed",
    });
    expect(result.state.calls[0]?.units[0]?.reason).toEqual(result.faults[0]?.reason);
  });
});
