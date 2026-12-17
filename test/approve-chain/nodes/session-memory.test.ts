import { checkedStep } from "#approve-chain-test/step-fixture";
import { describe, expect, it, vi } from "vitest";
import {
  applyNodeResult,
  prepareStep,
  readyCallResults,
  type CallDecisionEntry,
  type CallReviewEntry,
  type Decision,
  type NodeIdentity,
  type StepState,
} from "#approve-chain/contracts";
import { createSessionMemoryNode } from "#approve-chain/nodes/session-memory";
import type { SessionMemory } from "#approve-chain/nodes/session-memory";
import { BUILTIN_SESSION_MEMORY_NODE } from "#approve-chain/nodes/ids";

const ARGS = { command: "example" };

const POLICY: NodeIdentity = { id: "builtin/policy", priority: null };
const MEMORY: NodeIdentity = { id: BUILTIN_SESSION_MEMORY_NODE, priority: null };

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

interface FixtureCall {
  readonly toolCallId?: string;
  readonly parentToolCallId?: string;
}

/** A prepared step state with one `unknown` call. */
function prepare(call: FixtureCall = {}): StepState {
  const toolCallId = call.toolCallId ?? "call-1";
  const captured = checkedStep({
    stepKey: "step-1",
    sessionId: "session-1",
    sourceEntryId: "entry-1",
    manifestRevision: 1,
    complete: true,
    directCalls: [{
      toolCallId,
      toolName: "bash",
      arguments: ARGS,

      ...(call.parentToolCallId === undefined ? {} : { parentToolCallId: call.parentToolCallId }),
    }],
  });
  if (!captured.ok) throw new Error(`capture failed: ${captured.reason}`);
  const prepared = prepareStep(captured.capture, captured.capture.calls.map((entry) => ({
    toolCallId: entry.toolCallId,
    unitId: `${entry.toolCallId}:u0`,

    reason: "analysis fragment",
  })));
  if (!prepared.ok) throw new Error(`prepare failed: ${prepared.reason}`);
  return prepared.state;
}

/** Apply one rule decision as the policy node would, returning the new state. */
function withDecision(state: StepState, decision: Decision): StepState {
  const entry: CallDecisionEntry = decision === "allow"
    ? { toolCallId: "call-1", decision: "allow" }
    : { toolCallId: "call-1", decision, reason: { code: "RULE_DENIED", detail: "test" } };
  const applied = applyNodeResult(state, {
    node: POLICY,
    evaluatedRevision: state.revision,
    result: { decisions: [entry] },
  });
  if (!applied.ok) throw new Error(`apply failed: ${applied.reason}`);
  return applied.state;
}

interface MemoryRun {
  readonly decisions: readonly CallDecisionEntry[];
  readonly reviews: readonly CallReviewEntry[] | undefined;
  readonly state: StepState;
  readonly summary: ReturnType<typeof readyCallResults>[number] | undefined;
}

/** Run the session-memory node over `state` and apply whatever it submits. */
async function runMemory(
  state: StepState,
  options: {
    readonly mode?: "default" | "auto-review" | "read-only" | "full-access";
    readonly read?: SessionMemory["askDecisions"]["read"];
  } = {},
): Promise<MemoryRun> {
  const node = createSessionMemoryNode({
    mode: options.mode ?? "default",
    ...(options.read === undefined ? {} : { memory: {
      sessionId: "session-1", cwd: process.cwd(), audit: () => undefined,
      askDecisions: { read: options.read },
      commandGrants: { size: 0, matches: () => false },
    } }),
  });
  const result = await node.evaluate({ state } as never, {} as never);
  const applied = applyNodeResult(state, {
    node: MEMORY,
    evaluatedRevision: state.revision,
    result,
  });
  if (!applied.ok) throw new Error(`memory apply failed: ${applied.reason}`);
  return {
    decisions: result.decisions,
    reviews: result.reviews,
    state: applied.state,
    summary: readyCallResults(applied.state)[0],
  };
}

/* ------------------------------------------------------------------ */
/* session-memory node                                                 */
/* ------------------------------------------------------------------ */

describe("session-memory node: approvals", () => {
  it("resolves a remembered ask to allow without touching the rule decision", async () => {
    const state = withDecision(prepare(), "ask");
    const run = await runMemory(state, { read: () => ({ requestId: "remembered", decision: "allow" }) });

    // The rule decision is never stamped or rewritten; only a review is added.
    expect(run.decisions).toEqual([]);
    expect(run.state.calls[0]?.decision).toBe("ask");
    expect(run.state.calls[0]?.review).toMatchObject({ decision: "approve", nodeId: "builtin/session-memory" });
    expect(run.summary?.decision).toBe("allow");
  });

  it("does not approve an escalated call with memory", async () => {
    const state = withDecision(prepare(), "escalate");
    const run = await runMemory(state, { read: () => ({ requestId: "remembered", decision: "allow" }) });

    expect(run.reviews).toBeUndefined();
    expect(run.state.calls[0]?.review).toBeUndefined();
    expect(run.summary?.decision).toBe("escalate");
  });

  it("submits only reviews, never decisions", async () => {
    const state = withDecision(prepare(), "ask");
    const run = await runMemory(state, { read: () => ({ requestId: "remembered", decision: "deny", reason: { code: "HUMAN_DENIED" } }) });
    expect(run.decisions).toEqual([]);
  });
});

describe("session-memory node: denials", () => {
  it("denies an ask call from memory", async () => {
    const state = withDecision(prepare(), "ask");
    const run = await runMemory(state, { read: () => ({ requestId: "remembered", decision: "deny" }) });

    expect(run.state.calls[0]?.review).toMatchObject({ decision: "deny", nodeId: "builtin/session-memory" });
    // A memory deny without a reason defaults to HUMAN_DENIED.
    expect(run.state.calls[0]?.review?.reason).toEqual({ code: "HUMAN_DENIED", detail: "A previous decision denied this call." });
    expect(run.summary?.decision).toBe("deny");
  });

  it("denies an escalated call from memory", async () => {
    const state = withDecision(prepare(), "escalate");
    const run = await runMemory(state, { read: () => ({ requestId: "remembered", decision: "deny" }) });

    // Memory may deny an escalation even though it may not approve one.
    expect(run.state.calls[0]?.review?.decision).toBe("deny");
    expect(run.summary?.decision).toBe("deny");
  });

  it("keeps a memory-supplied denial reason", async () => {
    const state = withDecision(prepare(), "ask");
    const run = await runMemory(state, {
      read: () => ({ requestId: "remembered", decision: "deny", reason: { code: "RULE_DENIED", detail: "remembered" } }),
    });
    expect(run.state.calls[0]?.review?.reason).toEqual({ code: "RULE_DENIED", detail: "remembered" });
  });
});

describe("session-memory node: disabled and absent memory", () => {
  it("consults nothing in full-access", async () => {
    const state = withDecision(prepare(), "ask");
    const port = vi.fn(() => ({ requestId: "remembered", decision: "allow" as const }));
    const run = await runMemory(state, { mode: "full-access", read: port });

    expect(port).not.toHaveBeenCalled();
    expect(run.reviews).toBeUndefined();
    expect(run.summary?.decision).toBe("ask");
  });

  it("treats a missing port as no opinion", async () => {
    const state = withDecision(prepare(), "ask");
    const run = await runMemory(state);
    expect(run.reviews).toBeUndefined();
    expect(run.summary?.decision).toBe("ask");
  });

  it("treats a failing memory as no opinion", async () => {
    const state = withDecision(prepare(), "ask");
    const run = await runMemory(state, {
      read: () => {
        throw new Error("memory-unavailable");
      },
    });
    expect(run.reviews).toBeUndefined();
    expect(run.summary?.decision).toBe("ask");
  });
});

describe("session-memory node: call eligibility", () => {
  it("skips a call that already carries a review", async () => {
    let state = withDecision(prepare(), "ask");
    // An existing review makes the call ineligible, even for a denial.
    const reviewed = applyNodeResult(state, {
      node: { id: "builtin/human", priority: null },
      evaluatedRevision: state.revision,
      result: { decisions: [], reviews: [{ toolCallId: "call-1", decision: "approve" as const }] },
    });
    if (!reviewed.ok) throw new Error(`seed review failed: ${reviewed.reason}`);
    state = reviewed.state;
    const port = vi.fn(() => ({ requestId: "remembered", decision: "deny" as const }));
    const run = await runMemory(state, { read: port });

    expect(port).not.toHaveBeenCalled();
    expect(run.reviews).toBeUndefined();
  });

  it("skips an already denied call", async () => {
    const state = withDecision(prepare(), "deny");
    const port = vi.fn(() => ({ requestId: "remembered", decision: "allow" as const }));
    const run = await runMemory(state, { read: port });

    expect(port).not.toHaveBeenCalled();
    expect(run.reviews).toBeUndefined();
    expect(run.summary?.decision).toBe("deny");
  });

  it("passes the parent call id through the memory request", async () => {
    const state = withDecision(prepare({ parentToolCallId: "codemode-outer" }), "ask");
    const port = vi.fn(() => ({ requestId: "remembered", decision: "allow" as const }));
    await runMemory(state, { read: port });
    expect(port).toHaveBeenCalledWith(expect.objectContaining({ parentToolCallId: "codemode-outer" }));
  });
});
