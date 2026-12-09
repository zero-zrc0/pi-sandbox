import { describe, expect, it, vi } from "vitest";
import { reviewDigest } from "#approve-chain/context/types";
import { captureStep } from "#approve-chain/contracts";
import { orderChainNodes, runStepChain } from "../../src/approve-chain/step/run-step-chain";
import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import { StepDelivery } from "#approve-chain/step/step-delivery";
import { ApprovalNode } from "../../src/sdk";

describe("reviewer timeout", () => {
  it("uses the fixed base execution method when a node overrides it", async () => {
    const args = { command: "example" };
    const capture = captureStep({ stepKey: "fixed-entry", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true,
      directCalls: [{ toolCallId: "call", toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) }] });
    if (!capture.ok) throw new Error("valid call was rejected");
    class Node extends ApprovalNode {
      override execute(): never { throw new Error("override must not run"); }
      evaluate() { return { decisions: [{ toolCallId: "call", decision: "deny" as const, reason: { code: "RULE_DENIED" as const } }] }; }
    }
    const result = await runStepChain({ capture: capture.capture, generation: 1,
      units: [{ toolCallId: "call", unitId: "unit", actionDigest: capture.capture.directCalls[0]!.digest, reason: "pending" }],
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
    const capture = captureStep({ stepKey: "node-timeout", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true,
      directCalls: [{ toolCallId: "call", toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) }] });
    if (!capture.ok) throw new Error("valid call was rejected");
    let started!: () => void;
    const nodeStarted = new Promise<void>((resolve) => { started = resolve; });
    let nodeSignal: AbortSignal | undefined;
    let laterRan = false;
    const run = runStepChain({ capture: capture.capture, generation: 1,
      units: [{ toolCallId: "call", unitId: "unit", actionDigest: capture.capture.directCalls[0]!.digest, reason: "pending" }],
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
    const capture = captureStep({ stepKey: "large-fault", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true,
      directCalls: [{ toolCallId: "call", toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args),
        ...(elevation ? { hostExecutionRequest: { reason: "run once", elevation: { tier: "host" as const } } } : {}) }],
    });
    if (!capture.ok) throw new Error("valid call was rejected");
    const result = await runStepChain({ capture: capture.capture, generation: 1,
      units: Array.from({ length: 256 }, (_, index) => ({ toolCallId: "call", unitId: `unit-${index}`,
        actionDigest: capture.capture.directCalls[0]!.digest, reason: "pending" })),
      nodes: [{ position: "user", priority: 1, node: createBuiltinApprovalNode("fault", {
        evaluate: () => { throw new Error("failure".repeat(300)); },
      }) }],
    });
    if (elevation) expect(result).toMatchObject({ ok: true, results: [{ toolCallId: "call", decision: "deny" }] });
    else expect(result).toMatchObject({ ok: true, pendingToolCallIds: ["call"] });
  });

  it("accepts a node resubmitting the same decision without fault", async () => {
    const args = { command: "read" };
    const capture = captureStep({ stepKey: "grant-step", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true,
      directCalls: [{ toolCallId: "call", toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) }] });
    if (!capture.ok) throw new Error("valid call was rejected");
    const allow = () => ({ decisions: [{ toolCallId: "call", decision: "allow" as const }] });
    const result = await runStepChain({ capture: capture.capture, generation: 1,
      units: [{ toolCallId: "call", unitId: "unit", actionDigest: capture.capture.directCalls[0]!.digest, reason: "pending" }],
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
    const capture = captureStep({ stepKey: "fault-batch", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true,
      directCalls: [
        { toolCallId: "ordinary", toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) },
        { toolCallId: "elevation", toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args),
          hostExecutionRequest: { reason: "run once", elevation: { tier: "host" } } },
      ],
    });
    if (!capture.ok) throw new Error("valid batch was rejected");
    const units = capture.capture.directCalls.flatMap((call) =>
      Array.from({ length: call.toolCallId === "ordinary" ? 255 : 2 }, (_, index) => ({
        toolCallId: call.toolCallId, unitId: `${call.toolCallId}-${index}`, actionDigest: call.digest, reason: "pending",
      })));
    const result = await runStepChain({ capture: capture.capture, units, generation: 1,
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
      return { toolCallId: id, toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) };
    });
    const capture = captureStep({ stepKey: "model-fault", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
    if (!capture.ok) throw new Error("valid batch was rejected");
    let nextRan = false;
    const result = await runStepChain({
      capture: capture.capture,
      units: capture.capture.directCalls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`, actionDigest: call.digest, reason: "pending" })),
      generation: 1,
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
      return { toolCallId: id, toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) };
    });
    const capture = captureStep({ stepKey: "sealed-sibling", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
    if (!capture.ok) throw new Error("valid batch was rejected");
    const delivery = new StepDelivery({ capture: capture.capture, generation: 1, cwd: "/workspace", now: Date.now,
      invalidReason: () => undefined, onProduced: () => undefined });
    const early = delivery.join("a");
    let seen: readonly string[] = [];
    const result = await runStepChain({ capture: capture.capture, generation: 1, delivery,
      units: capture.capture.directCalls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`, actionDigest: call.digest, reason: "pending" })),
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
  it("shares immutable fact indexes and parsed references with nodes and human review", async () => {
    const args = { command: "echo hello" };
    const capture = captureStep({
      stepKey: "facts-step",
      sessionId: "facts-session",
      sourceEntryId: "facts-entry",
      manifestRevision: 1,
      complete: true,
      directCalls: [{ toolCallId: "facts-call", toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) }],
    });
    if (!capture.ok) throw new Error("valid facts call was rejected");
    const view = Object.freeze({ commandText: args.command, commands: [], programCalls: [], workingDirectory: "/workspace", pathRuleCandidates: [], externalAccesses: [], parsed: true, parseUnresolved: false });
    const observed: Array<{ bashPrograms?: unknown; selectedFilePaths?: unknown }> = [];
    const result = await runStepChain({
      capture: capture.capture,
      units: [{ toolCallId: "facts-call", unitId: "facts-unit", actionDigest: capture.capture.directCalls[0]!.digest, reason: "pending" }],
      generation: 1,
      bashPrograms: { "facts-call": view },
      selectedFilePaths: { "facts-call": "/workspace/selected.txt" },
      nodes: ["one", "two"].map((id, index) => ({
        position: "user" as const,
        priority: index,
        node: createBuiltinApprovalNode(id, { evaluate: (context: { bashPrograms?: unknown; selectedFilePaths?: unknown }) => {
          observed.push(context);
          // The first node parks the call as a pending ask so the human stage
          // runs too; both nodes and the human still share the same facts.
          return index === 0
            ? { decisions: [{ toolCallId: "facts-call", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } }] }
            : { decisions: [] };
        } }),
      })),
      human: (request) => {
        observed.push(request);
        return { decision: "deny", reason: { code: "HUMAN_DENIED" } };
      },
    });
    expect(result.ok).toBe(true);
    expect(observed).toHaveLength(3);
    for (const item of observed) {
      expect(item.bashPrograms).toBe(observed[0]!.bashPrograms);
      expect(item.selectedFilePaths).toBe(observed[0]!.selectedFilePaths);
      expect(Object.isFrozen(item.bashPrograms)).toBe(true);
      expect(Object.isFrozen(item.selectedFilePaths)).toBe(true);
    }
    expect((observed[0]!.bashPrograms as Record<string, unknown>)["facts-call"]).toBe(view);
  });
});

describe("approval audit", () => {
  it("records an accepted denial with step identity before delivering it while a sibling waits", async () => {
    const calls = ["a", "b"].map((id) => {
      const args = { command: id };
      return { toolCallId: id, toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) };
    });
    const capture = captureStep({ stepKey: "audit-step", sessionId: "audit-session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
    if (!capture.ok) throw new Error("valid audit batch was rejected");
    const events: Array<Record<string, unknown>> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let delivered = false;
    const input = {
      capture: capture.capture,
      units: capture.capture.directCalls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`, actionDigest: call.digest, reason: "pending" })),
      generation: 3,
      nodes: [{ position: "front" as const, priority: null, node: createBuiltinApprovalNode("deny-node", { evaluate: () => ({ decisions: [
        { toolCallId: "a", decision: "deny" as const, reason: { code: "RULE_DENIED" as const } },
        { toolCallId: "b", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } },
      ] }) }) }],
      onAudit: (event: Record<string, unknown>) => events.push(event),
      delivery: new StepDelivery({ capture: capture.capture, generation: 3, cwd: "/workspace", now: Date.now,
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
    expect(events[accepted]).toMatchObject({ sessionId: "audit-session", stepKey: "audit-step", generation: 3, captureDigest: capture.capture.digest });
    release();
    expect((await run).ok).toBe(true);
  });
});

describe("per-call delivery", () => {
  it("delivers the first human response without waiting for the other prompt", async () => {
    const calls = ["a", "b"].map((id) => {
      const args = { command: id };
      return { toolCallId: id, toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) };
    });
    const capture = captureStep({ stepKey: "human-step", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
    if (!capture.ok) throw new Error("valid batch was rejected");
    const responses = new Map<string, (value: { decision: "approve" | "deny"; reason?: { code: "HUMAN_DENIED" } }) => void>();
    const delivery = new StepDelivery({ capture: capture.capture, generation: 1, cwd: "/workspace", now: Date.now,
      invalidReason: () => undefined, onProduced: () => undefined });
    const first = delivery.join("a");
    let secondFinished = false;
    const second = delivery.join("b").then((outcome) => { secondFinished = true; return outcome; });
    const run = runStepChain({ capture: capture.capture,
      units: capture.capture.directCalls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`, actionDigest: call.digest, reason: "pending" })),
      generation: 1,
      nodes: [{ position: "front", priority: null, node: createBuiltinApprovalNode("policy", { evaluate: () => ({ decisions: [
        { toolCallId: "a", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } },
        { toolCallId: "b", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } },
      ] }) }) }],
      delivery,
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
      return { toolCallId: id, toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) };
    });
    const capture = captureStep({ stepKey: "restriction-step", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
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
      units: capture.capture.directCalls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`, actionDigest: call.digest, reason: "pending" })),
      generation: 1,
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
      delivery: new StepDelivery({ capture: capture.capture, generation: 1, cwd: "/workspace", now: Date.now,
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
      return { toolCallId: id, toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) };
    });
    const capture = captureStep({ stepKey: "early-step", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
    if (!capture.ok) throw new Error("valid batch was rejected");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let modelStarted = false;
    const delivered: string[] = [];
    const run = runStepChain({
      capture: capture.capture,
      units: capture.capture.directCalls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`, actionDigest: call.digest, reason: "pending" })),
      generation: 1,
      nodes: [
        { position: "front", priority: null, node: createBuiltinApprovalNode("policy", { evaluate: () => ({ decisions: [
          { toolCallId: "a", decision: "allow" as const },
          { toolCallId: "b", decision: "ask" as const, reason: { code: "UNKNOWN_DENIED" as const, detail: "pending" } },
        ] }) }) },
        { position: "post", priority: null, node: createBuiltinApprovalNode("builtin/llm-approver", { evaluate: async () => { modelStarted = true; await gate; throw new Error("model failed"); } }) },
      ],
      delivery: new StepDelivery({ capture: capture.capture, generation: 1, cwd: "/workspace", now: Date.now,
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
      return { toolCallId: id, toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args) };
    });
    const capture = captureStep({ stepKey: "human-ending", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true, directCalls: calls });
    if (!capture.ok) throw new Error("valid batch was rejected");
    return {
      capture: capture.capture,
      units: capture.capture.directCalls.map((call) => ({ toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`, actionDigest: call.digest, reason: "pending" })),
      generation: 1,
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

  it.for(["cancelled", "deadline"] as const)("closes a waiting prompt on step %s", async (ending, t) => {
    vi.useFakeTimers();
    t.onTestFinished(() => { vi.useRealTimers(); });
    const controller = new AbortController();
    let started!: () => void;
    const promptStarted = new Promise<void>((resolve) => { started = resolve; });
    let promptSignal: AbortSignal | undefined;
    const result = runStepChain({ ...input(), signal: controller.signal,
      deadlineAt: Date.now() + 30_000,
      human: (request) => {
        promptSignal = request.signal;
        started();
        return new Promise(() => {});
      },
    });
    await promptStarted;
    if (ending === "cancelled") controller.abort();
    else await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toMatchObject({ ok: true, status: ending, pendingToolCallIds: ["b"],
      results: [{ toolCallId: "a", decision: "allow" }] });
    expect(promptSignal?.aborted).toBe(true);
  });
});
