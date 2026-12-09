import { describe, expect, it } from "vitest";
import { reviewDigest } from "#approve-chain/context/types";
import {
  applyNodeResult,
  captureStep,
  describeEffectiveNodes,
  mapCallReview,
  prepareStep,
  publishFinalResults,
  readyCallResults,
  MAX_NODE_DECISIONS,
  MAX_REASON_LENGTH,
  type CallDecisionEntry,
  type CallDecisionState,
  type Decision,
  type NodeIdentity,
  type StepState,
} from "#approve-chain/contracts";

const ARGS = { command: "example" };
const ARGS_DIGEST = reviewDigest(ARGS);
const HOST_REQUEST = { reason: "run once", elevation: { tier: "host" } } as const;

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

interface FixtureCall {
  readonly toolCallId: string;
  readonly hostExecutionRequest?: typeof HOST_REQUEST;
}

/** A prepared step state with `unknown` calls, one analysis unit per call. */
function prepareCalls(calls: readonly FixtureCall[] = [{ toolCallId: "call-1" }]): StepState {
  const captured = captureStep({
    stepKey: "step-1",
    sessionId: "session-1",
    sourceEntryId: "entry-1",
    manifestRevision: 1,
    complete: true,
    directCalls: calls.map((call) => ({
      toolCallId: call.toolCallId,
      toolName: "bash",
      arguments: ARGS,
      argumentsDigest: ARGS_DIGEST,
      ...(call.hostExecutionRequest === undefined
        ? {}
        : { hostExecutionRequest: call.hostExecutionRequest }),
    })),
  });
  if (!captured.ok) throw new Error(`capture failed: ${captured.reason}`);
  const prepared = prepareStep(captured.capture, captured.capture.directCalls.map((call) => ({
    toolCallId: call.toolCallId,
    unitId: `${call.toolCallId}:u0`,
    actionDigest: call.digest,
    reason: "analysis fragment",
  })));
  if (!prepared.ok) throw new Error(`prepare failed: ${prepared.reason}`);
  return prepared.state;
}

function decide(
  state: StepState,
  node: NodeIdentity,
  decisions: readonly { readonly toolCallId: string; readonly decision: Decision }[],
) {
  return applyNodeResult(state, {
    node,
    evaluatedRevision: state.revision,
    result: {
      decisions: decisions.map((entry): CallDecisionEntry =>
        entry.decision === "allow"
          ? { toolCallId: entry.toolCallId, decision: "allow" }
          : {
              toolCallId: entry.toolCallId,
              decision: entry.decision,
              reason: { code: "RULE_DENIED", detail: "test" },
            }),
    },
  });
}

const POLICY: NodeIdentity = { id: "builtin/policy", priority: null };
const USER: NodeIdentity = { id: "user/node", priority: 10 };

/* ------------------------------------------------------------------ */
/* node composition                                                    */
/* ------------------------------------------------------------------ */

describe("contracts node-composition compatibility", () => {
  it("keeps the established import path for effective node composition", () => {
    const result = describeEffectiveNodes();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.configuration.nodes.some((node) => node.id === "builtin/policy")).toBe(true);
    expect(result.configuration.nodes.some((node) => node.id === "builtin/decision")).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* step capture JSON identity                                          */
/* ------------------------------------------------------------------ */

describe("step capture JSON identity", () => {
  it("keeps captured facts stable when JSON object keys arrive in a different order", () => {
    const firstArguments = { nested: { z: 1, a: 2 }, name: "n" };
    const secondArguments = { name: "n", nested: { a: 2, z: 1 } };
    const argumentsDigest = reviewDigest(firstArguments);
    const capture = (args: typeof firstArguments) => captureStep({
      stepKey: "step-1",
      sessionId: "session-1",
      sourceEntryId: "entry-1",
      manifestRevision: 1,
      complete: true,
      directCalls: [{
        toolCallId: "call-1",
        toolName: "read",
        arguments: args,
        argumentsDigest,
      }],
    });

    const first = capture(firstArguments);
    const second = capture(secondArguments);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error("valid step facts were rejected");

    expect(first.capture.digest).toBe(second.capture.digest);
    expect(Object.isFrozen(first.capture.directCalls[0]!.arguments.nested)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* decision state machine                                             */
/* ------------------------------------------------------------------ */

describe("call decision state machine", () => {
  const TRANSITIONS: readonly (readonly [CallDecisionState, Decision])[] = [
    ["unknown", "allow"],
    ["unknown", "ask"],
    ["unknown", "escalate"],
    ["unknown", "deny"],
    ["allow", "ask"],
    ["allow", "escalate"],
    ["allow", "deny"],
    ["ask", "allow"],
    ["ask", "escalate"],
    ["ask", "deny"],
    ["escalate", "allow"],
    ["escalate", "deny"],
    ["allow", "allow"],
    ["ask", "ask"],
    ["escalate", "escalate"],
  ];

  it.each(TRANSITIONS)("applies %s -> %s", (from, to) => {
    const state = prepareCalls();
    let current = state;
    if (from !== "unknown") {
      const first = decide(current, POLICY, [{ toolCallId: "call-1", decision: from }]);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      current = first.state;
    }
    const second = decide(current, USER, [{ toolCallId: "call-1", decision: to }]);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.state.calls[0]!.decision).toBe(to);
    expect(second.state.calls[0]!.source).toBe(USER.id);
  });

  it("rejects an escalate downgrade to ask", () => {
    const state = prepareCalls();
    const escalated = decide(state, POLICY, [{ toolCallId: "call-1", decision: "escalate" }]);
    expect(escalated.ok).toBe(true);
    if (!escalated.ok) return;
    expect(decide(escalated.state, USER, [{ toolCallId: "call-1", decision: "ask" }]))
      .toEqual({ ok: false, reason: "invalid-transition" });
  });

  it("keeps deny terminal", () => {
    const state = prepareCalls();
    const denied = decide(state, POLICY, [{ toolCallId: "call-1", decision: "deny" }]);
    expect(denied.ok).toBe(true);
    if (!denied.ok) return;
    for (const decision of ["allow", "ask", "escalate", "deny"] as const) {
      expect(decide(denied.state, USER, [{ toolCallId: "call-1", decision }]))
        .toEqual({ ok: false, reason: "call-already-denied" });
    }
    expect(mapCallReview(denied.state, { id: "builtin/human", priority: null }, {
      toolCallId: "call-1",
      decision: "approve",
    })).toEqual({ ok: false, reason: "call-already-denied" });
  });

  it("never lets a node write the initial unknown state back", () => {
    const state = prepareCalls();
    const result = applyNodeResult(state, JSON.parse(JSON.stringify({
      node: POLICY,
      evaluatedRevision: state.revision,
      result: { decisions: [{ toolCallId: "call-1", decision: "unknown" }] },
    })));

    expect(result).toEqual({ ok: false, reason: "invalid-decision" });
  });

  it("rejects a stale evaluated revision", () => {
    const state = prepareCalls();
    const applied = decide(state, POLICY, [{ toolCallId: "call-1", decision: "ask" }]);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;

    expect(applyNodeResult(applied.state, {
      node: USER,
      evaluatedRevision: state.revision,
      result: { decisions: [{ toolCallId: "call-1", decision: "allow" }] },
    })).toEqual({ ok: false, reason: "stale-revision" });
  });

  it("rejects a decision entry that carries a unit id", () => {
    const state = prepareCalls();
    const result = applyNodeResult(state, JSON.parse(JSON.stringify({
      node: POLICY,
      evaluatedRevision: state.revision,
      result: {
        decisions: [{ toolCallId: "call-1", unitId: "call-1:u0", decision: "ask", reason: { code: "RULE_DENIED" } }],
      },
    })));

    expect(result).toEqual({ ok: false, reason: "invalid-decision" });
  });

  it("rejects two decisions for one call in one submission", () => {
    const state = prepareCalls();
    const result = decide(state, POLICY, [
      { toolCallId: "call-1", decision: "ask" },
      { toolCallId: "call-1", decision: "allow" },
    ]);

    expect(result).toEqual({ ok: false, reason: "conflicting-decision" });
  });
});

/* ------------------------------------------------------------------ */
/* host execution                                                     */
/* ------------------------------------------------------------------ */

describe("host execution calls", () => {
  it("auto-upgrades an ask to escalate on apply", () => {
    const state = prepareCalls([{ toolCallId: "host-call", hostExecutionRequest: HOST_REQUEST }]);
    const applied = decide(state, POLICY, [{ toolCallId: "host-call", decision: "ask" }]);

    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.applied[0]?.decision).toBe("escalate");
    expect(applied.state.calls[0]!.decision).toBe("escalate");
  });

  it("keeps a plain ask on a call without an execution request", () => {
    const state = prepareCalls();
    const applied = decide(state, POLICY, [{ toolCallId: "call-1", decision: "ask" }]);

    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.state.calls[0]!.decision).toBe("ask");
  });

  it("publishes an unknown host-execution call as escalate and any other unknown as allow", () => {
    const state = prepareCalls([
      { toolCallId: "host-call", hostExecutionRequest: HOST_REQUEST },
      { toolCallId: "plain-call" },
    ]);

    const published = publishFinalResults(state, {
      toolCallIds: ["host-call", "plain-call"],
      generation: 1,
      nowMs: 1_700_000_000_000,
      ttlMs: 60_000,
    });

    expect(published.ok).toBe(true);
    if (!published.ok) return;
    expect(published.results.map((result) => result.decision)).toEqual(["escalate", "allow"]);
    expect(published.results[1]!.reasons).toEqual([]);
  });

  it("refuses to publish an unresolved ask", () => {
    const state = prepareCalls();
    const asked = decide(state, POLICY, [{ toolCallId: "call-1", decision: "ask" }]);
    expect(asked.ok).toBe(true);
    if (!asked.ok) return;

    expect(publishFinalResults(asked.state, {
      toolCallIds: ["call-1"],
      generation: 1,
      nowMs: 1_700_000_000_000,
      ttlMs: 60_000,
    })).toEqual({ ok: false, reason: "unresolved-ask" });
  });
});

/* ------------------------------------------------------------------ */
/* reviews                                                            */
/* ------------------------------------------------------------------ */

describe("call reviews", () => {
  it("records a review approval as the exact-call resolution of a rule ask", () => {
    const state = prepareCalls();
    const asked = decide(state, POLICY, [{ toolCallId: "call-1", decision: "ask" }]);
    expect(asked.ok).toBe(true);
    if (!asked.ok) return;
    expect(readyCallResults(asked.state)[0]?.decision).toBe("ask");

    const mapped = mapCallReview(asked.state, { id: "builtin/human", priority: null }, {
      toolCallId: "call-1",
      decision: "approve",
    });
    expect(mapped.ok).toBe(true);
    if (!mapped.ok) throw new Error("review approval was rejected");
    expect(mapped.submission.result.decisions).toEqual([]);
    expect(mapped.submission.result.reviews).toEqual([{
      toolCallId: "call-1",
      decision: "approve",
    }]);

    const reviewed = applyNodeResult(asked.state, mapped.submission);
    expect(reviewed.ok).toBe(true);
    if (!reviewed.ok) throw new Error("review approval was rejected");
    expect(reviewed.state.calls[0]!.decision).toBe("ask");
    expect(reviewed.state.calls[0]!.review?.decision).toBe("approve");
    expect(readyCallResults(reviewed.state)[0]!.decision).toBe("allow");

    expect(mapCallReview(reviewed.state, { id: "builtin/human", priority: null }, {
      toolCallId: "call-1",
      decision: "approve",
    })).toEqual({ ok: false, reason: "call-already-reviewed" });
  });

  it("keeps the rule decision when a review denies", () => {
    const state = prepareCalls();
    const asked = decide(state, POLICY, [{ toolCallId: "call-1", decision: "ask" }]);
    expect(asked.ok).toBe(true);
    if (!asked.ok) return;

    const mapped = mapCallReview(asked.state, { id: "builtin/classifier-approver", priority: null }, {
      toolCallId: "call-1",
      decision: "deny",
      reason: { code: "HUMAN_DENIED", detail: "reviewer denied the exact call" },
    });
    expect(mapped.ok).toBe(true);
    if (!mapped.ok) throw new Error("review denial was rejected");

    const denied = applyNodeResult(asked.state, mapped.submission);
    expect(denied.ok).toBe(true);
    if (!denied.ok) throw new Error("review denial was rejected");
    expect(denied.state.calls[0]!.decision).toBe("ask");
    expect(readyCallResults(denied.state)[0]!.decision).toBe("deny");
    expect(mapCallReview(denied.state, { id: "builtin/human", priority: null }, {
      toolCallId: "call-1",
      decision: "approve",
    })).toEqual({ ok: false, reason: "call-already-denied" });
  });

  it("lets every escalation approver resolve an escalated call", () => {
    for (const reviewer of ["builtin/human", "builtin/llm-approver", "builtin/classifier-approver"]) {
      const state = prepareCalls();
      const escalated = decide(state, POLICY, [{ toolCallId: "call-1", decision: "escalate" }]);
      expect(escalated.ok).toBe(true);
      if (!escalated.ok) return;

      const mapped = mapCallReview(escalated.state, { id: reviewer, priority: null }, {
        toolCallId: "call-1",
        decision: "approve",
      });
      expect(mapped.ok).toBe(true);
      if (!mapped.ok) throw new Error(`${reviewer} could not approve the escalation`);
      const resolved = applyNodeResult(escalated.state, mapped.submission);
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(`${reviewer} approval was rejected`);
      expect(readyCallResults(resolved.state)[0]!.decision).toBe("allow");
    }
  });

  it("never lets session memory approve an escalation but lets it deny one", () => {
    const state = prepareCalls();
    const escalated = decide(state, POLICY, [{ toolCallId: "call-1", decision: "escalate" }]);
    expect(escalated.ok).toBe(true);
    if (!escalated.ok) return;

    expect(mapCallReview(escalated.state, { id: "builtin/session-memory", priority: null }, {
      toolCallId: "call-1",
      decision: "approve",
    })).toEqual({ ok: false, reason: "invalid-decision" });
    expect(applyNodeResult(escalated.state, {
      node: { id: "builtin/session-memory", priority: null },
      evaluatedRevision: escalated.state.revision,
      result: { decisions: [], reviews: [{ toolCallId: "call-1", decision: "approve" }] },
    })).toEqual({ ok: false, reason: "invalid-review" });

    const denied = mapCallReview(escalated.state, { id: "builtin/session-memory", priority: null }, {
      toolCallId: "call-1",
      decision: "deny",
      reason: { code: "RULE_DENIED", detail: "remembered denial" },
    });
    expect(denied.ok).toBe(true);
    if (!denied.ok) throw new Error("session-memory denial was rejected");
    const applied = applyNodeResult(escalated.state, denied.submission);
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error("session-memory denial was rejected");
    expect(readyCallResults(applied.state)[0]!.decision).toBe("deny");
  });

  it("refuses a review on a call that is not pending", () => {
    const state = prepareCalls();
    const allowed = decide(state, POLICY, [{ toolCallId: "call-1", decision: "allow" }]);
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;

    expect(mapCallReview(allowed.state, { id: "builtin/human", priority: null }, {
      toolCallId: "call-1",
      decision: "approve",
    })).toEqual({ ok: false, reason: "call-not-pending-review" });
  });

  it("refuses reviews from nodes outside the reviewer whitelist", () => {
    const state = prepareCalls();
    const asked = decide(state, POLICY, [{ toolCallId: "call-1", decision: "ask" }]);
    expect(asked.ok).toBe(true);
    if (!asked.ok) return;

    expect(applyNodeResult(asked.state, {
      node: { id: "user/node", priority: 10 },
      evaluatedRevision: asked.state.revision,
      result: { decisions: [], reviews: [{ toolCallId: "call-1", decision: "approve" }] },
    })).toEqual({ ok: false, reason: "invalid-review" });
    expect(mapCallReview(asked.state, { id: "builtin/policy", priority: null }, {
      toolCallId: "call-1",
      decision: "approve",
    })).toEqual({ ok: false, reason: "invalid-node" });
  });

  it("treats a deferred review as no submission", () => {
    const state = prepareCalls();
    const asked = decide(state, POLICY, [{ toolCallId: "call-1", decision: "ask" }]);
    expect(asked.ok).toBe(true);
    if (!asked.ok) return;

    const mapped = mapCallReview(asked.state, { id: "builtin/llm-approver", priority: null }, {
      toolCallId: "call-1",
      decision: "defer",
    });
    expect(mapped.ok).toBe(true);
    if (!mapped.ok) throw new Error("defer was rejected");
    expect(mapped.submission.result.reviews).toEqual([]);
    expect(readyCallResults(asked.state)[0]!.decision).toBe("ask");
  });
});

/* ------------------------------------------------------------------ */
/* structured decision reasons                                        */
/* ------------------------------------------------------------------ */

describe("structured decision reasons", () => {
  it("rejects reason codes outside the approved set", () => {
    const state = prepareCalls();
    const result = applyNodeResult(state, JSON.parse(JSON.stringify({
      node: POLICY,
      evaluatedRevision: state.revision,
      result: { decisions: [{
        toolCallId: "call-1",
        decision: "deny",
        reason: { code: "FUTURE_CODE", detail: "unknown" },
      }] },
    })));

    expect(result).toEqual({ ok: false, reason: "invalid-decision" });
  });

  it("requires a reason for a denied call", () => {
    const state = prepareCalls();
    const result = applyNodeResult(state, JSON.parse(JSON.stringify({
      node: POLICY,
      evaluatedRevision: state.revision,
      result: { decisions: [{ toolCallId: "call-1", decision: "deny" }] },
    })));

    expect(result).toEqual({ ok: false, reason: "invalid-decision" });
  });

  it("requires a reason for a denied review", () => {
    const state = prepareCalls();
    const result = applyNodeResult(state, JSON.parse(JSON.stringify({
      node: { id: "builtin/human", priority: null },
      evaluatedRevision: state.revision,
      result: { decisions: [], reviews: [{ toolCallId: "call-1", decision: "deny" }] },
    })));

    expect(result).toEqual({ ok: false, reason: "invalid-review" });
  });

  it("clips long audit detail and records a truncation marker", () => {
    const state = prepareCalls();
    const result = applyNodeResult(state, JSON.parse(JSON.stringify({
      node: POLICY,
      evaluatedRevision: state.revision,
      result: { decisions: [{
        toolCallId: "call-1",
        decision: "deny",
        reason: { code: "RULE_DENIED", detail: "x".repeat(MAX_REASON_LENGTH + 10) },
      }] },
    })));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied[0]?.reason?.detail).toHaveLength(MAX_REASON_LENGTH);
    expect(result.applied[0]?.reason?.detail?.endsWith("...")).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* limits                                                             */
/* ------------------------------------------------------------------ */

describe("call-level limits", () => {
  it("fails capture before the chain when a step carries more than 1024 calls", () => {
    const directCalls = Array.from({ length: MAX_NODE_DECISIONS + 1 }, (_, index) => ({
      toolCallId: `call-${index}`,
      toolName: "bash",
      arguments: ARGS,
      argumentsDigest: ARGS_DIGEST,
    }));

    expect(captureStep({
      stepKey: "step-big",
      sessionId: "session-big",
      sourceEntryId: "entry-big",
      manifestRevision: 1,
      complete: true,
      directCalls,
    })).toEqual({ ok: false, reason: "call-limit-exceeded" });
  });

  it("rejects a node submission with more than 1024 decisions", () => {
    const state = prepareCalls();
    const decisions = Array.from({ length: MAX_NODE_DECISIONS + 1 }, () => ({
      toolCallId: "call-1",
      decision: "allow" as const,
    }));

    expect(applyNodeResult(state, {
      node: POLICY,
      evaluatedRevision: state.revision,
      result: { decisions },
    })).toEqual({ ok: false, reason: "result-too-large" });
  });

  it("accepts one decision per call for all 1024 calls of a step", () => {
    const state = prepareCalls(
      Array.from({ length: MAX_NODE_DECISIONS }, (_, index) => ({ toolCallId: `call-${index}` })),
    );
    const result = decide(state, POLICY, state.calls.map((call) => ({
      toolCallId: call.toolCallId,
      decision: "allow",
    } as const)));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toHaveLength(MAX_NODE_DECISIONS);
    expect(result.state.calls.every((call) => call.decision === "allow")).toBe(true);
  });
});
