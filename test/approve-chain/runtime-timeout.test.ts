import { checkedStep } from "#approve-chain-test/step-fixture";
import { withCallAnalysis } from "#approve-chain/runtime/call-analysis";
import { prepareAnalyzedCalls } from "#approve-chain/contracts/prepare";
import { HumanApprovalNode } from "#approve-chain/nodes/human";
import type { HumanApprover, NodeBinding, Step } from "#approve-chain/runtime/run-step-chain";
import { describe, expect, it, vi } from "vitest";
import { runStepChain as executeChain, orderChainNodes } from "../../src/approve-chain/runtime/run-step-chain";
import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import { createStepCalls } from "#approve-chain/runtime/step-calls";
import { withStepAudit, type ApprovalChainAuditEvent } from "#approve-chain/services/audit/audit";
import { ApprovalNode } from "../../src/sdk";
function runStepChain({ human, nodes, units, capture, analyze, audit, ...input }: Omit<Step, "state"> & {
  capture: import("#approve-chain/contracts").StepInput;
  nodes: readonly NodeBinding[];
  human?: HumanApprover;
  analyze?: (call: Step["state"]["calls"][number]) => Step["state"]["calls"][number];
  audit?: { write(event: ApprovalChainAuditEvent): void };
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
  const state = analyze === undefined ? prepared.state : Object.freeze({ ...prepared.state, calls: Object.freeze(prepared.state.calls.map(analyze)) });
  return withStepAudit(audit?.write, () => executeChain({ step: { ...input, state }, nodes: human === undefined ? nodes : [
    ...nodes, { node: new HumanApprovalNode(human), position: "post", priority: null },
  ] }));
}


describe("reviewer timeout", () => {
  it("uses the fixed base execution method when a node overrides it", async () => {
    const args = { command: "example" };
    const capture = checkedStep({ stepKey: "fixed-entry", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true,
      directCalls: [{ toolCallId: "call", toolName: "bash", arguments: args}] });
    if (!capture.ok) throw new Error("valid call was rejected");
    class Node extends ApprovalNode {
      override execute(): never { throw new Error("override must not run"); }
      evaluate() { return { decisions: [{ toolCallId: "call", decision: "deny" as const, reason: { code: "RULE_DENIED" as const } }] }; }
    }
    const result = await runStepChain({ capture: capture.capture,
      units: [{ toolCallId: "call", unitId: "unit",  reason: "pending" }],
      nodes: [{ position: "user", priority: 1, node: new Node({ id: "test/node" }) }],
    });
    expect(result.ok && result.results).toMatchObject([{ toolCallId: "call", decision: "deny" }]);
  });

  it("preserves the configured timeout when ordering nodes", () => {
    const result = orderChainNodes([{
      position: "post",
      priority: null,
      timeoutMs: 5_000,
      node: createBuiltinApprovalNode("builtin/llm-approver", { evaluate: () => ({ decisions: [] }) }),
    }]);
    expect(result.ok && result.nodes[0]?.timeoutMs).toBe(5_000);
  });
});

describe("approval runtime faults", () => {
  it("continues to the next node after an external node times out", async (t) => {
    vi.useFakeTimers();
    t.onTestFinished(() => { vi.useRealTimers(); });
    const args = { command: "example" };
    const capture = checkedStep({ stepKey: "node-timeout", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true,
      directCalls: [{ toolCallId: "call", toolName: "bash", arguments: args}] });
    if (!capture.ok) throw new Error("valid call was rejected");
    let started!: () => void;
    const nodeStarted = new Promise<void>((resolve) => { started = resolve; });
    let nodeSignal: AbortSignal | undefined;
    let laterRan = false;
    const run = runStepChain({ capture: capture.capture,
      units: [{ toolCallId: "call", unitId: "unit",  reason: "pending" }],
      nodes: [
        { position: "user", priority: 1, timeoutMs: 1_000, node: createBuiltinApprovalNode("slow", {
          evaluate: (context) => { nodeSignal = context.signal; started(); return new Promise(() => {}); },
        }) },
        { position: "user", priority: 2, node: createBuiltinApprovalNode("after", {
          evaluate: () => { laterRan = true; return { decisions: [] }; },
        }) },
      ],
    });
    await nodeStarted;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await run).toMatchObject({ ok: true, pendingToolCallIds: ["call"], faults: [{ nodeId: "slow", reason: { code: "APPROVAL_TIMEOUT" } }] });
    expect(nodeSignal?.aborted).toBe(true);
    expect(laterRan).toBe(true);
  });

  it.for([false, true])("handles a large fault result for a call with elevation=%s", async (elevation) => {
    const args = { command: "example" };
    const capture = checkedStep({ stepKey: "large-fault", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true,
      directCalls: [{ toolCallId: "call", toolName: "bash", arguments: args,
        ...(elevation ? { hostExecutionRequest: { reason: "run once", elevation: { tier: "host" as const } } } : {}) }],
    });
    if (!capture.ok) throw new Error("valid call was rejected");
    const result = await runStepChain({ capture: capture.capture,
      units: Array.from({ length: 256 }, (_, index) => ({ toolCallId: "call", unitId: `unit-${index}`,
         reason: "pending" })),
      nodes: [{ position: "user", priority: 1, node: createBuiltinApprovalNode("fault", {
        evaluate: () => { throw new Error("failure".repeat(300)); },
      }) }],
    });
    if (elevation) expect(result).toMatchObject({ ok: true, results: [{ toolCallId: "call", decision: "deny" }] });
    else expect(result).toMatchObject({ ok: true, pendingToolCallIds: ["call"] });
  });

  it("accepts a node resubmitting the same decision without fault", async () => {
    const args = { command: "read" };
    const capture = checkedStep({ stepKey: "grant-step", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true,
      directCalls: [{ toolCallId: "call", toolName: "bash", arguments: args}] });
    if (!capture.ok) throw new Error("valid call was rejected");
    const allow = () => ({ decisions: [{ toolCallId: "call", decision: "allow" as const }] });
    const result = await runStepChain({ capture: capture.capture,
      units: [{ toolCallId: "call", unitId: "unit",  reason: "pending" }],
      nodes: [
        { position: "front", priority: null, node: createBuiltinApprovalNode("policy", { evaluate: allow }) },
        { position: "user", priority: 1, node: createBuiltinApprovalNode("grant", { evaluate: allow }) },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // There is no handler kind: a later node may restate the same decision, and
    // last-writer-wins adopts it without a fault.
    expect(result.faults).toEqual([]);
    expect(result.results).toMatchObject([{ toolCallId: "call", decision: "allow" }]);
  });

  it("keeps an elevation denial atomic when a fault batch crosses the unit limit", async () => {
    const args = { command: "example" };
    const capture = checkedStep({ stepKey: "fault-batch", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true,
      directCalls: [
        { toolCallId: "ordinary", toolName: "bash", arguments: args},
        { toolCallId: "elevation", toolName: "bash", arguments: args,
          hostExecutionRequest: { reason: "run once", elevation: { tier: "host" } } },
      ],
    });
    if (!capture.ok) throw new Error("valid batch was rejected");
    const units = capture.capture.calls.flatMap((call) =>
      Array.from({ length: call.toolCallId === "ordinary" ? 255 : 2 }, (_, index) => ({
        toolCallId: call.toolCallId, unitId: `${call.toolCallId}-${index}`,  reason: "pending",
      })));
    const result = await runStepChain({ capture: capture.capture, units,
      nodes: [{ position: "user", priority: 1, node: createBuiltinApprovalNode("fault", { evaluate: () => { throw new Error("failure"); } }) }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results).toMatchObject([{ toolCallId: "elevation", decision: "deny" }]);
    expect(result.pendingToolCallIds).toEqual(["ordinary"]);
  });

  it("limits a model failure to pending calls and continues with the next node", async () => {
    const calls = ["a", "b"].map((id) => {
      const args = { command: id };
      return { toolCallId: id, toolName: "bash", arguments: args};
    });
    const capture = checkedStep({ stepKey: "model-fault", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
    if (!capture.ok) throw new Error("valid batch was rejected");
    let nextRan = false;
    const result = await runStepChain({
      capture: capture.capture,
      units: capture.capture.calls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`,  reason: "pending" })),

      nodes: [
        { position: "front", priority: null, node: createBuiltinApprovalNode("policy", { evaluate: () => ({ decisions: [
          { toolCallId: "a", decision: "allow" as const },
          { toolCallId: "b", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } },
        ] }) }) },
        { position: "post", priority: null, node: createBuiltinApprovalNode("builtin/llm-approver", { evaluate: () => { throw new Error("model failed"); } }) },
        { position: "post", priority: null, node: createBuiltinApprovalNode("after-model", { evaluate: () => { nextRan = true; return { decisions: [] }; } }) },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(nextRan).toBe(true);
    expect(result.results.map((item) => [item.toolCallId, item.decision])).toEqual([["a", "allow"]]);
    expect(result.pendingToolCallIds).toEqual(["b"]);
  });

  it("rejects a reviewer submission against an already delivered sibling", async () => {
    const calls = ["a", "b"].map((id) => {
      const args = { command: id };
      return { toolCallId: id, toolName: "bash", arguments: args};
    });
    const capture = checkedStep({ stepKey: "sealed-sibling", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
    if (!capture.ok) throw new Error("valid batch was rejected");
    const preparedCalls = createStepCalls(capture.capture, { cwd: "/workspace",
      invalidReason: () => undefined, onProduced: () => undefined });
    const early = preparedCalls.get("a")!.call.claim();
    let seen: readonly string[] = [];
    const result = await runStepChain({ capture: capture.capture, calls: preparedCalls,
      units: capture.capture.calls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`,  reason: "pending" })),
      nodes: [
        { position: "front", priority: null, node: createBuiltinApprovalNode("policy", { evaluate: () => ({ decisions: [
          { toolCallId: "a", decision: "allow" as const },
          { toolCallId: "b", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } },
        ] }) }) },
        { position: "post", priority: null, node: createBuiltinApprovalNode("builtin/llm-approver", { evaluate: (context) => {
          seen = context.state.calls.map((call) => call.toolCallId);
          return { decisions: [{ toolCallId: "a", decision: "deny", reason: { code: "RULE_DENIED" } }] };
        } }) },
      ],
    });
    expect((await early).decision).toBe("allow");
    expect(seen).toEqual(["b"]);
    expect(result).toMatchObject({ ok: true, results: [{ toolCallId: "a", decision: "allow" }], pendingToolCallIds: ["b"],
      faults: [{ nodeId: "builtin/llm-approver", reason: { detail: expect.stringContaining("unknown-tool-call-id") } }] });
  });

  it("records a node fault as one structured approval error", async () => {
    const args = { command: "write" };
    const capture = checkedStep({
      stepKey: "fault-step",
      sessionId: "fault-session",
      sourceEntryId: "fault-entry",
      manifestRevision: 1,
      complete: true,
      directCalls: [{
        toolCallId: "fault-call",
        toolName: "bash",
        arguments: args,

      }],
    });
    if (!capture.ok) throw new Error("valid fault call was rejected");

    const result = await runStepChain({
      capture: capture.capture,
      units: [{
        toolCallId: "fault-call",
        unitId: "fault-unit",

        reason: "structure:unit:fault-call",
      }],

      nodes: [{
        position: "front",
        priority: null,
        node: createBuiltinApprovalNode("plugin/fault", {
          evaluate: () => { throw new Error("classifier transport closed"); },
        }),
      }],
    });

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.faults[0]?.reason).toEqual({
      code: "APPROVAL_ERROR",
      detail: "plugin/fault: classifier transport closed",
    });
    expect(result.state.calls[0]?.reason).toEqual(result.faults[0]?.reason);
  });
});

describe("step facts", () => {
  it("shares one immutable shell analysis and selected target with nodes and human review", async () => {
    const args = { command: "echo hello" };
    const capture = checkedStep({
      stepKey: "facts-step",
      sessionId: "facts-session",
      sourceEntryId: "facts-entry",
      manifestRevision: 1,
      complete: true,
      directCalls: [{ toolCallId: "facts-call", toolName: "bash", arguments: args}],
    });
    if (!capture.ok) throw new Error("valid facts call was rejected");
    const view = Object.freeze({ commandText: args.command, commands: [], programCalls: [], workingDirectory: "/workspace", pathRuleCandidates: [], externalAccesses: [], parsed: true, parseUnresolved: false });
    const observed: Step["state"]["calls"][number][] = [];
    const result = await runStepChain({
      capture: capture.capture,
      units: [{ toolCallId: "facts-call", unitId: "facts-unit",  reason: "pending" }],

      analyze: call => withCallAnalysis(call, { cwd: "/workspace", bashProgram: view, selectedFilePath: "/workspace/selected.txt" }),
      nodes: ["one", "two"].map((id, index) => ({
        position: "user" as const,
        priority: index,
        node: createBuiltinApprovalNode(id, { evaluate: context => {
          observed.push(context.state.calls[0]!);
          // The first node parks the call as a pending ask so the human stage
          // runs too; both nodes and the human still share the same facts.
          return index === 0
            ? { decisions: [{ toolCallId: "facts-call", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } }] }
            : { decisions: [] };
        } }),
      })),
      human: (request) => {
        observed.push(request.call);
        return { decision: "deny", reason: { code: "HUMAN_DENIED" } };
      },
    });
    expect(result.ok).toBe(true);
    expect(observed).toHaveLength(3);
    for (const item of observed) {
      expect(item.bashProgram).toBe(view);
      expect(item.shellAnalysis).toBe(observed[0]!.shellAnalysis);
      expect(item.selectedFilePath).toBe("/workspace/selected.txt");
      expect(Object.isFrozen(item.shellAnalysis)).toBe(true);
    }
  });
});

describe("approval audit", () => {
  it("records an accepted denial with step identity before delivering it while a sibling waits", async () => {
    const calls = ["a", "b"].map((id) => {
      const args = { command: id };
      return { toolCallId: id, toolName: "bash", arguments: args};
    });
    const capture = checkedStep({ stepKey: "audit-step", sessionId: "audit-session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
    if (!capture.ok) throw new Error("valid audit batch was rejected");
    const events: Array<Record<string, unknown>> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let delivered = false;
    const input = {
      capture: capture.capture,
      units: capture.capture.calls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`,  reason: "pending" })),

      nodes: [{ position: "front" as const, priority: null, node: createBuiltinApprovalNode("deny-node", { evaluate: () => ({ decisions: [
        { toolCallId: "a", decision: "deny" as const, reason: { code: "RULE_DENIED" as const } },
        { toolCallId: "b", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } },
      ] }) }) }],
      audit: { write: (event: Record<string, unknown>) => events.push(event) },
      calls: createStepCalls(capture.capture, { cwd: "/workspace",
        invalidReason: () => undefined, onProduced: () => undefined,
        onFinal: () => { events.push({ kind: "delivery" }); delivered = true; } }),
      human: async () => { await gate; return { decision: "deny" as const, reason: { code: "HUMAN_DENIED" as const } }; },
    };
    const run = runStepChain(input);
    for (let index = 0; index < 50 && !delivered; index += 1) await Promise.resolve();
    const accepted = events.findIndex((event) => event.kind === "call-change" &&
      (event.changes as Array<{ nodeId: string }>).some((change) => change.nodeId === "deny-node"));
    expect(accepted).toBeGreaterThanOrEqual(0);
    expect(accepted).toBeLessThan(events.findIndex((event) => event.kind === "delivery"));
    expect(events[accepted]).toMatchObject({ sessionId: "audit-session", stepKey: "audit-step" });
    release();
    expect((await run).ok).toBe(true);
  });
});

describe("per-call delivery", () => {
  it("delivers the first human response without waiting for the other prompt", async () => {
    const calls = ["a", "b"].map((id) => {
      const args = { command: id };
      return { toolCallId: id, toolName: "bash", arguments: args};
    });
    const capture = checkedStep({ stepKey: "human-step", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
    if (!capture.ok) throw new Error("valid batch was rejected");
    const responses = new Map<string, (value: { decision: "approve" | "deny"; reason?: { code: "HUMAN_DENIED" } }) => void>();
    const preparedCalls = createStepCalls(capture.capture, { cwd: "/workspace",
      invalidReason: () => undefined, onProduced: () => undefined });
    const first = preparedCalls.get("a")!.call.claim();
    let secondFinished = false;
    const second = preparedCalls.get("b")!.call.claim().then((outcome) => { secondFinished = true; return outcome; });
    const run = runStepChain({ capture: capture.capture,
      units: capture.capture.calls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`,  reason: "pending" })),

      nodes: [{ position: "front", priority: null, node: createBuiltinApprovalNode("policy", { evaluate: () => ({ decisions: [
        { toolCallId: "a", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } },
        { toolCallId: "b", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } },
      ] }) }) }],
      calls: preparedCalls,
      human: (request) => new Promise((resolve) => { responses.set(request.call.toolCallId, resolve); }),
    });
    for (let index = 0; index < 50 && responses.size < 2; index += 1) await Promise.resolve();
    expect(responses.size).toBe(2);
    responses.get("b")!({ decision: "approve" });
    for (let index = 0; index < 50 && !secondFinished; index += 1) await Promise.resolve();
    expect(secondFinished).toBe(true);
    expect((await second).decision).toBe("allow");
    responses.get("a")!({ decision: "deny", reason: { code: "HUMAN_DENIED" } });
    expect((await first).decision).toBe("deny");
    expect((await run).ok).toBe(true);
  });

  it("waits for a later restriction before delivering an allowed call", async () => {
    const calls = ["a", "b"].map((id) => {
      const args = { command: id };
      return { toolCallId: id, toolName: "bash", arguments: args};
    });
    const capture = checkedStep({ stepKey: "restriction-step", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
    if (!capture.ok) throw new Error("valid batch was rejected");
    let releaseRestriction!: () => void;
    let releaseModel!: () => void;
    const restrictionGate = new Promise<void>((resolve) => { releaseRestriction = resolve; });
    const modelGate = new Promise<void>((resolve) => { releaseModel = resolve; });
    let restrictionStarted = false;
    let modelStarted = false;
    const delivered: string[] = [];
    const run = runStepChain({
      capture: capture.capture,
      units: capture.capture.calls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`,  reason: "pending" })),

      nodes: [
        { position: "front", priority: null, node: createBuiltinApprovalNode("policy", { evaluate: () => ({ decisions: [
          { toolCallId: "a", decision: "allow" as const },
          { toolCallId: "b", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } },
        ] }) }) },
        { position: "user", priority: 1, node: createBuiltinApprovalNode("restriction", { evaluate: async () => {
          restrictionStarted = true;
          await restrictionGate;
          return { decisions: [{ toolCallId: "a", decision: "deny" as const, reason: { code: "RULE_DENIED" } }] };
        } }) },
        { position: "post", priority: null, node: createBuiltinApprovalNode("builtin/llm-approver", { evaluate: async () => {
          modelStarted = true;
          await modelGate;
          return { decisions: [] };
        } }) },
      ],
      calls: createStepCalls(capture.capture, { cwd: "/workspace",
        invalidReason: () => undefined, onProduced: () => undefined,
        onFinal: (result) => { delivered.push(`${result.toolCallId}:${result.decision}`); } }),
    });
    for (let index = 0; index < 50 && !restrictionStarted; index += 1) await Promise.resolve();
    expect(restrictionStarted).toBe(true);
    expect(delivered).toEqual([]);
    releaseRestriction();
    for (let index = 0; index < 50 && !modelStarted; index += 1) await Promise.resolve();
    expect(modelStarted).toBe(true);
    expect(delivered).toEqual(["a:deny"]);
    releaseModel();
    expect((await run).ok).toBe(true);
  });

  it("delivers an allowed call before a model reviewer finishes its pending sibling", async () => {
    const calls = ["a", "b"].map((id) => {
      const args = { command: id };
      return { toolCallId: id, toolName: "bash", arguments: args};
    });
    const capture = checkedStep({ stepKey: "early-step", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
    if (!capture.ok) throw new Error("valid batch was rejected");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let modelStarted = false;
    const delivered: string[] = [];
    const run = runStepChain({
      capture: capture.capture,
      units: capture.capture.calls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`,  reason: "pending" })),

      nodes: [
        { position: "front", priority: null, node: createBuiltinApprovalNode("policy", { evaluate: () => ({ decisions: [
          { toolCallId: "a", decision: "allow" as const },
          { toolCallId: "b", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } },
        ] }) }) },
        { position: "post", priority: null, node: createBuiltinApprovalNode("builtin/llm-approver", { evaluate: async () => { modelStarted = true; await gate; throw new Error("model failed"); } }) },
      ],
      calls: createStepCalls(capture.capture, { cwd: "/workspace",
        invalidReason: () => undefined, onProduced: () => undefined,
        onFinal: (result) => { delivered.push(`${result.toolCallId}:${result.decision}`); } }),
    });
    for (let index = 0; index < 50 && !modelStarted; index += 1) await Promise.resolve();
    expect(modelStarted).toBe(true);
    expect(delivered).toEqual(["a:allow"]);
    release();
    const result = await run;
    expect(result.ok && result.pendingToolCallIds).toEqual(["b"]);
  });
});

describe("human review endings", () => {
  function input() {
    const calls = ["a", "b"].map((id) => {
      const args = { command: id };
      return { toolCallId: id, toolName: "bash", arguments: args};
    });
    const capture = checkedStep({ stepKey: "human-ending", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
    if (!capture.ok) throw new Error("valid batch was rejected");
    return {
      capture: capture.capture,
      units: capture.capture.calls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`,  reason: "pending" })),

      nodes: [{ position: "front" as const, priority: null, node: createBuiltinApprovalNode("policy", {
        evaluate: () => ({ decisions: [
          { toolCallId: "a", decision: "allow" as const },
          { toolCallId: "b", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } },
        ] }),
      }) }],
    };
  }

  it("keeps a pending call when no human adapter is available", async () => {
    const result = await runStepChain(input());
    expect(result).toMatchObject({ ok: true, status: "pending", pendingToolCallIds: ["b"],
      results: [{ toolCallId: "a", decision: "allow" }] });
  });

  it("records a cancelled prompt as a denial", async () => {
    const result = await runStepChain({ ...input(), human: () => ({ decision: "cancel" }) });
    expect(result).toMatchObject({ ok: true, status: "completed", pendingToolCallIds: [],
      results: [{ toolCallId: "a", decision: "allow" }, { toolCallId: "b", decision: "deny" }] });
  });

  it("closes a waiting prompt when the step is cancelled", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const promptStarted = new Promise<void>((resolve) => { started = resolve; });
    let promptSignal: AbortSignal | undefined;
    const result = runStepChain({ ...input(), signal: controller.signal,
      human: (request) => {
        promptSignal = request.signal;
        started();
        return new Promise(() => {});
      },
    });
    await promptStarted;
    controller.abort();
    expect(await result).toMatchObject({ ok: true, status: "cancelled", pendingToolCallIds: ["b"],
      results: [{ toolCallId: "a", decision: "allow" }] });
    expect(promptSignal?.aborted).toBe(true);
  });
});
