import { expect, it } from "vitest";
import { applyNodeResult, captureStep, prepareStep } from "#approve-core/contracts";
import { reviewDigest } from "#approve-core/context/types";
import { analyzeStep } from "#approve-core/nodes/analysis";
import { createDecisionNode, createSessionFallbackNode } from "#approve-core/nodes/decision";
import { createBuiltinApprovalNode } from "#approve-core/approval-node";
import { runStepChain } from "#approve-core/runtime";

it("enforces read-only policy for a batch exceeding one node result", async () => {
  const cwd = process.cwd();
  const calls = [
    { toolCallId: "write", toolName: "write", arguments: { path: `${cwd}/out.txt`, content: "x" } },
    { toolCallId: "bash", toolName: "bash", arguments: { command: Array(256).fill("true").join("; ") } },
  ].map(call => ({ ...call, argumentsDigest: reviewDigest(call.arguments) }));
  const capture = captureStep({ stepKey: "policy-batch", sessionId: "s", sourceEntryId: "e", manifestRevision: 0, complete: true, directCalls: calls });
  if (!capture.ok) throw new Error("valid capture was rejected");
  const units = await analyzeStep(capture.capture, { cwd });
  expect(units).toHaveLength(257);
  const result = await runStepChain({ capture: capture.capture, units, generation: 1, mode: "read-only",
    nodes: [{ node: createDecisionNode({ mode: "read-only", rules: [], cwd }), position: "front", priority: null }],
    human: async () => ({ decision: "approve" }),
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.faults).toEqual([]);
  expect(result.results.map(entry => [entry.toolCallId, entry.decision])).toEqual([["write", "deny"], ["bash", "allow"]]);
  expect(result.results[0]?.reasons).toContainEqual(expect.objectContaining({ decision: "deny", nodeId: "builtin/decision" }));
});

it("retains a large policy result for one call without turning an assessment error into a denial", async () => {
  const args = { command: Array(256).fill("true").join("; ") };
  const capture = captureStep({ stepKey: "large-policy-result", sessionId: "s", sourceEntryId: "e", manifestRevision: 0, complete: true,
    directCalls: [{ toolCallId: "bash", toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) }] });
  if (!capture.ok) throw new Error("valid capture was rejected");
  const units = await analyzeStep(capture.capture, { cwd: process.cwd() });
  expect(units).toHaveLength(256);
  const result = await runStepChain({ capture: capture.capture, units, generation: 1,
    nodes: [{ node: createDecisionNode({ mode: "default", rules: [], resolveAssessment: () => { throw new Error("x".repeat(1500)); } }),
      position: "front", priority: null }],
    human: async () => ({ decision: "approve" }),
  });
  expect(result).toMatchObject({ ok: true, faults: [], results: [{ toolCallId: "bash", decision: "allow" }] });
});

it.for([
  { id: "builtin/decision", position: "front" as const },
  { id: "builtin/session-review", position: "post" as const },
])("does not let human approval bypass a failed $id", async ({ id, position }) => {
  const args = { path: "out.txt", content: "x" };
  const capture = captureStep({ stepKey: "policy-fault", sessionId: "s", sourceEntryId: "e", manifestRevision: 0, complete: true,
    directCalls: [{ toolCallId: "write", toolName: "write", arguments: args, argumentsDigest: reviewDigest(args) }] });
  if (!capture.ok) throw new Error("valid capture was rejected");
  let humanCalled = false;
  const result = await runStepChain({ capture: capture.capture, generation: 1,
    units: [{ toolCallId: "write", unitId: "unit", actionDigest: capture.capture.directCalls[0]!.digest, reason: "pending" }],
    nodes: [{ position, priority: null, node: createBuiltinApprovalNode(id, {
      evaluate: () => { throw new Error("policy failed"); },
    }) }],
    human: async () => { humanCalled = true; return { decision: "approve" }; },
  });
  expect(result).toMatchObject({ ok: true, results: [{ toolCallId: "write", decision: "deny" }] });
  expect(humanCalled).toBe(false);
});

it("keeps a remembered denial when session review spans more than one node result", async () => {
  const cwd = process.cwd();
  const calls = [
    { toolCallId: "write", toolName: "write", arguments: { path: `${cwd}/out.txt`, content: "x" } },
    { toolCallId: "bash", toolName: "bash", arguments: { command: Array(256).fill("true").join("; ") } },
  ].map(call => ({ ...call, argumentsDigest: reviewDigest(call.arguments) }));
  const capture = captureStep({ stepKey: "session-batch", sessionId: "s", sourceEntryId: "e", manifestRevision: 0, complete: true, directCalls: calls });
  if (!capture.ok) throw new Error("valid capture was rejected");
  const units = await analyzeStep(capture.capture, { cwd });
  const result = await runStepChain({ capture: capture.capture, units, generation: 1,
    nodes: [{ position: "post", priority: null, node: createSessionFallbackNode({ mode: "default",
      sessionReviews: async request => request.toolCallId === "write" ? { decision: "deny" } : undefined }) }],
    human: async () => ({ decision: "approve" }),
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.faults).toEqual([]);
  expect(result.results.map(entry => [entry.toolCallId, entry.decision])).toEqual([["write", "deny"], ["bash", "allow"]]);
});

it("adopts more than 256 unit reviews from one model invocation without widening the user-node limit", async () => {
  const calls = ["a", "b"].map(toolCallId => {
    const args = { command: toolCallId };
    return { toolCallId, toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) };
  });
  const capture = captureStep({ stepKey: "model-batch", sessionId: "s", sourceEntryId: "e", manifestRevision: 0, complete: true, directCalls: calls });
  if (!capture.ok) throw new Error("valid capture was rejected");
  const units = capture.capture.directCalls.flatMap(call => Array.from({ length: call.toolCallId === "a" ? 1 : 256 }, (_, index) => ({
    toolCallId: call.toolCallId, unitId: `${call.toolCallId}-${index}`, actionDigest: call.digest, reason: "pending",
  })));
  const prepared = prepareStep(capture.capture, units);
  if (!prepared.ok) throw new Error("valid step was rejected");
  expect(applyNodeResult(prepared.state, { node: { id: "user/check", priority: 1 }, evaluatedRevision: prepared.state.revision,
    result: { decisions: units.map(unit => ({ toolCallId: unit.toolCallId, unitId: unit.unitId, decision: "allow" })) } }))
    .toMatchObject({ ok: false, reason: "result-too-large" });
  let invocations = 0;
  const result = await runStepChain({ capture: capture.capture, units, generation: 1,
    nodes: [{ position: "post", priority: null, node: createBuiltinApprovalNode("builtin/llm-approver", {
      evaluate: context => {
        invocations += 1;
        return { decisions: [], reviews: context.state.calls.flatMap(call => call.units.map(unit => ({
          toolCallId: call.toolCallId, unitId: unit.unitId, decision: "approve" as const,
        }))) };
      },
    }) }],
  });
  expect(invocations).toBe(1);
  expect(result).toMatchObject({ ok: true, faults: [], results: [{ toolCallId: "a", decision: "allow" }, { toolCallId: "b", decision: "allow" }] });
});

it("accepts bounded model reasons copied across every unit of a full step", async () => {
  const calls = Array.from({ length: 16 }, (_, index) => {
    const args = { path: `file-${index}`, content: "x" };
    return { toolCallId: `call-${index}`, toolName: "write", arguments: args, argumentsDigest: reviewDigest(args) };
  });
  const capture = captureStep({ stepKey: "large-review-reasons", sessionId: "s", sourceEntryId: "e", manifestRevision: 0,
    complete: true, directCalls: calls });
  if (!capture.ok) throw new Error("valid capture was rejected");
  const units = capture.capture.directCalls.flatMap(call => Array.from({ length: 256 }, (_, index) => ({
    toolCallId: call.toolCallId, unitId: `${call.toolCallId}-${index}`, actionDigest: call.digest, reason: "pending",
  })));
  const result = await runStepChain({ capture: capture.capture, units, generation: 1,
    nodes: [{ position: "post", priority: null, node: createBuiltinApprovalNode("builtin/llm-approver", {
      evaluate: context => ({ decisions: [], reviews: context.state.calls.flatMap(call => call.units.map(unit => ({
        toolCallId: call.toolCallId, unitId: unit.unitId, decision: "deny" as const,
        reason: { code: "RULE_DENIED" as const, detail: "x".repeat(1100) },
      }))) }),
    }) }],
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.faults).toEqual([]);
  expect(result.results).toHaveLength(16);
  expect(result.results.every(entry => entry.decision === "deny")).toBe(true);
});
