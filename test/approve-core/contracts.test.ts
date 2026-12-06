import { describe, expect, it } from "vitest";
import { reviewDigest } from "#approve-core/context/types";
import {
  applyNodeResult,
  captureStep,
  describeEffectiveNodes,
  MAX_RESULT_BYTES,
  MAX_REASON_LENGTH,
  mapCallReview,
  prepareStep,
  readyCallResults,
} from "#approve-core/contracts";

describe("contracts node-composition compatibility", () => {
  it("keeps the established import path for effective node composition", () => {
    const result = describeEffectiveNodes();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.configuration.nodes.some((node) => node.id === "builtin/decision")).toBe(true);
  });
});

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

describe("review decisions", () => {
  it("does not let a grant or session review authorize an initial host elevation", () => {
    const args = { command: "example" };
    const captured = captureStep({ stepKey: "host-step", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true,
      directCalls: [{ toolCallId: "host-call", toolName: "bash", arguments: args, argumentsDigest: reviewDigest(args),
        hostExecutionRequest: { reason: "run once", elevation: { tier: "host" } } }],
    });
    if (!captured.ok) throw new Error("valid elevation was rejected");
    const prepared = prepareStep(captured.capture, [{ toolCallId: "host-call", unitId: "host-unit", actionDigest: captured.capture.directCalls[0]!.digest, reason: "pending" }]);
    if (!prepared.ok) throw new Error("valid elevation unit was rejected");
    expect(applyNodeResult(prepared.state, {
      node: { id: "user/grant", priority: 1 }, evaluatedRevision: prepared.state.revision,
      result: { decisions: [{ toolCallId: "host-call", unitId: "host-unit", decision: "allow" }] },
    })).toEqual({ ok: false, reason: "invalid-decision" });
    expect(applyNodeResult(prepared.state, {
      node: { id: "builtin/session-review", priority: null }, evaluatedRevision: prepared.state.revision,
      result: { decisions: [], reviews: [{ toolCallId: "host-call", unitId: "host-unit", decision: "approve" }] },
    })).toEqual({ ok: false, reason: "invalid-review" });
  });

  it("keeps the rule ask and records approval as a separate exact-call resolution", () => {
    const args = { path: "./report.txt" };
    const captured = captureStep({
      stepKey: "step-review",
      sessionId: "session-review",
      sourceEntryId: "entry-review",
      manifestRevision: 1,
      complete: true,
      directCalls: [{
        toolCallId: "call-review",
        toolName: "write",
        arguments: args,
        argumentsDigest: reviewDigest(args),
      }],
    });
    expect(captured.ok).toBe(true);
    if (!captured.ok) throw new Error("valid review call was rejected");

    const prepared = prepareStep(captured.capture, [{
      toolCallId: "call-review",
      unitId: "unit-review",
      actionDigest: captured.capture.directCalls[0]!.digest,
      reason: "write target requires review",
    }]);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error("valid review unit was rejected");

    const ruled = applyNodeResult(prepared.state, {
      node: { id: "builtin/decision", priority: 0 },
      evaluatedRevision: prepared.state.revision,
      result: {
        decisions: [{
          toolCallId: "call-review",
          unitId: "unit-review",
          decision: "ask",
          reason: { code: "RULE_DENIED", detail: "rules:global:ask:write:*" },
        }],
      },
    });
    expect(ruled.ok).toBe(true);
    if (!ruled.ok) throw new Error("rule ask was rejected");

    const overwritten = applyNodeResult(ruled.state, {
      node: { id: "plugin/ordinary-allow", priority: 80 },
      evaluatedRevision: ruled.state.revision,
      result: {
        decisions: [{
          toolCallId: "call-review",
          unitId: "unit-review",
          decision: "allow",
        }],
      },
    });
    expect(overwritten).toEqual({ ok: false, reason: "ask-cannot-be-allowed" });
    expect(readyCallResults(ruled.state)[0]?.decision).toBe("ask");

    const mapped = mapCallReview(ruled.state, { id: "builtin/human", priority: null }, {
      toolCallId: "call-review",
      decision: "approve",
    });
    expect(mapped.ok).toBe(true);
    if (!mapped.ok) throw new Error("review approval was rejected");
    expect(mapped.submission.result.decisions).toEqual([]);
    expect(mapped.submission.result.reviews).toEqual([{
      toolCallId: "call-review",
      unitId: "unit-review",
      decision: "approve",
    }]);

    const reviewed = applyNodeResult(ruled.state, mapped.submission);
    expect(reviewed.ok).toBe(true);
    if (!reviewed.ok) throw new Error("review approval was rejected");
    expect(reviewed.state.calls[0]!.units[0]!.decision).toBe("ask");
    expect(readyCallResults(reviewed.state)[0]!.decision).toBe("allow");

    const denied = mapCallReview(ruled.state, { id: "builtin/decision-approver", priority: null }, {
      toolCallId: "call-review",
      decision: "deny",
      reason: { code: "HUMAN_DENIED", detail: "reviewer denied exact call" },
    });
    expect(denied.ok).toBe(true);
    if (!denied.ok) throw new Error("review denial was rejected");
    const deniedState = applyNodeResult(ruled.state, denied.submission);
    expect(deniedState.ok).toBe(true);
    if (!deniedState.ok) throw new Error("review denial was rejected");
    expect(deniedState.state.calls[0]!.units[0]!.decision).toBe("ask");
    expect(readyCallResults(deniedState.state)[0]!.decision).toBe("deny");
    expect(mapCallReview(deniedState.state, { id: "builtin/human", priority: null }, {
      toolCallId: "call-review",
      decision: "approve",
    })).toEqual({ ok: false, reason: "call-already-denied" });
  });
});

describe("structured decision reasons", () => {
  function preparedState() {
    const args = { path: "./report.txt" };
    const captured = captureStep({
      stepKey: "step-reason",
      sessionId: "session-reason",
      sourceEntryId: "entry-reason",
      manifestRevision: 1,
      complete: true,
      directCalls: [{
        toolCallId: "call-reason",
        toolName: "write",
        arguments: args,
        argumentsDigest: reviewDigest(args),
      }],
    });
    if (!captured.ok) throw new Error("valid reason call was rejected");
    const prepared = prepareStep(captured.capture, [{
      toolCallId: "call-reason",
      unitId: "unit-reason",
      actionDigest: captured.capture.directCalls[0]!.digest,
      reason: "write target requires review",
    }]);
    if (!prepared.ok) throw new Error("valid reason unit was rejected");
    return prepared.state;
  }

  it("rejects the removed node protocol for publishing Bash facts", () => {
    const result = applyNodeResult(preparedState(), JSON.parse(JSON.stringify({
      node: { id: "plugin/ordinary", priority: 0 },
      evaluatedRevision: 1,
      result: { decisions: [], bashProgramFacts: [] },
    })));

    expect(result).toEqual({ ok: false, reason: "invalid-result" });
  });

  it("rejects reason codes outside the approved set", () => {
    const result = applyNodeResult(preparedState(), JSON.parse(JSON.stringify({
      node: { id: "builtin/decision", priority: 0 },
      evaluatedRevision: 1,
      result: { decisions: [{
        toolCallId: "call-reason",
        unitId: "unit-reason",
        decision: "deny",
        reason: { code: "FUTURE_CODE", detail: "unknown" },
      }] },
    })));

    expect(result).toEqual({ ok: false, reason: "invalid-decision" });
  });

  it("requires a reason for a denied unit", () => {
    const result = applyNodeResult(preparedState(), {
      node: { id: "builtin/decision", priority: 0 },
      evaluatedRevision: 1,
      result: { decisions: [{
        toolCallId: "call-reason",
        unitId: "unit-reason",
        decision: "deny",
      } as never] },
    });

    expect(result).toEqual({ ok: false, reason: "invalid-decision" });
  });

  it("requires a reason for a denied review", () => {
    const result = applyNodeResult(preparedState(), {
      node: { id: "builtin/human", priority: 0 },
      evaluatedRevision: 1,
      result: { decisions: [], reviews: [{
        toolCallId: "call-reason",
        unitId: "unit-reason",
        decision: "deny",
      } as never] },
    });

    expect(result).toEqual({ ok: false, reason: "invalid-review" });
  });

  it("clips long audit detail and records a truncation marker", () => {
    const result = applyNodeResult(preparedState(), JSON.parse(JSON.stringify({
      node: { id: "builtin/decision", priority: 0 },
      evaluatedRevision: 1,
      result: { decisions: [{
        toolCallId: "call-reason",
        unitId: "unit-reason",
        decision: "deny",
        reason: { code: "RULE_DENIED", detail: "x".repeat(MAX_RESULT_BYTES + 10) },
      }] },
    })));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied[0]?.reason?.detail).toHaveLength(MAX_REASON_LENGTH);
    expect(result.applied[0]?.reason?.detail?.endsWith("...")).toBe(true);
  });
});
