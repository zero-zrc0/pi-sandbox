import { checkedStep } from "#approve-chain-test/step-fixture";
import { describe, expect, it } from "vitest";
import {
  applyNodeResult,
  mapCallReview,
  prepareStep,
  publishFinalResults,
  readyCallResults,
  type StepInput,
  type StepState,
} from "#approve-chain/contracts";
function published(result: ReturnType<typeof publishFinalResults>) {
  if (!result.ok) throw new Error(`publish failed: ${result.reason}`);
  return result.results;
}

describe("approval contract full flow", () => {
  it("preserves call facts through policy, review and publication", () => {
    // ── 1. Capture ─────────────────────────────────────────────────────
    const allowArguments = { path: "./allow.txt" };
    const reviewArguments = { command: "printf review" };
    const captured = checkedStep({
      stepKey: "step-flow",
      sessionId: "session-flow",
      sourceEntryId: "entry-flow",
      manifestRevision: 4,
      complete: true,
      directCalls: [
        {
          toolCallId: "call-allow",
          toolName: "read",
          arguments: allowArguments,

        },
        {
          toolCallId: "call-review",
          toolName: "bash",
          arguments: reviewArguments,

        },
      ],
    });
    expect(captured.ok).toBe(true);
    if (!captured.ok) throw new Error(`capture failed: ${captured.reason}`);
    const capture: StepInput = captured.capture;
    const allowCall = capture.calls[0]!;
    const reviewCall = capture.calls[1]!;

    const units = [
      {
        toolCallId: "call-allow",
        unitId: "unit-allow",

        reason: "read is structurally allowed",
      },
      {
        toolCallId: "call-review",
        unitId: "unit-review",

        reason: "bash command requires review",
      },
    ];

    // ── 2. Prepare ─────────────────────────────────────────────────────
    const prepared = prepareStep(capture, units);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error(`prepare failed: ${prepared.reason}`);
    const preparedState: StepState = prepared.state;
    expect(preparedState.revision).toBe(1);
    // Every call starts undecided; the analysis reason is initial metadata only.
    expect(preparedState.calls.every((call) => call.decision === "unknown")).toBe(true);

    // ── 3. Apply the policy node result ───────────────────────────────
    const ruleReason = { code: "RULE_DENIED" as const, detail: "rules:global:ask:bash:*" };
    const ruled = applyNodeResult(preparedState, {
      node: { id: "builtin/policy", priority: null },
      evaluatedRevision: preparedState.revision,
      result: {
        decisions: [
          { toolCallId: "call-allow", decision: "allow" },
          { toolCallId: "call-review", decision: "ask", reason: ruleReason },
        ],
      },
    });
    expect(ruled.ok).toBe(true);
    if (!ruled.ok) throw new Error(`apply failed: ${ruled.reason}`);
    const ruledState: StepState = ruled.state;
    expect(ruledState.revision).toBe(2);
    // The original call facts travel unchanged through the split modules.
    expect(ruledState.calls.map(call => [call.toolCallId, call.arguments])).toEqual([
      ["call-allow", allowCall.arguments], ["call-review", reviewCall.arguments],
    ]);
    expect(ruledState.calls.map((call) => call.decision)).toEqual(["allow", "ask"]);

    expect(readyCallResults(ruledState)).toEqual([
      {
        toolCallId: "call-allow",
        decision: "allow",
        reasons: [{ decision: "allow", nodeId: "builtin/policy" }],
      },
      {
        toolCallId: "call-review",
        decision: "ask",
        reasons: [{ decision: "ask", nodeId: "builtin/policy", reason: ruleReason }],
      },
    ]);

    // Publishing is refused while one call is still ask for this exact state.
    expect(publishFinalResults(ruledState, {
      toolCallIds: ["call-review"],

    })).toEqual({ ok: false, reason: "unresolved-ask" });

    // ── 4. Map and apply the call review ───────────────────────────────
    const mapped = mapCallReview(ruledState, { id: "builtin/human", priority: null }, {
      toolCallId: "call-review",
      decision: "approve",
    });
    expect(mapped.ok).toBe(true);
    if (!mapped.ok) throw new Error(`review mapping failed: ${mapped.reason}`);
    expect(mapped.submission.evaluatedRevision).toBe(ruledState.revision);
    expect(mapped.submission.result.decisions).toEqual([]);
    expect(mapped.submission.result.reviews).toEqual([
      { toolCallId: "call-review", decision: "approve" },
    ]);

    const reviewed = applyNodeResult(ruledState, mapped.submission);
    expect(reviewed.ok).toBe(true);
    if (!reviewed.ok) throw new Error(`review apply failed: ${reviewed.reason}`);
    const reviewedState: StepState = reviewed.state;
    expect(reviewedState.revision).toBe(3);
    // The review resolves the call without rewriting its rule decision.
    expect(reviewedState.calls[1]!.decision).toBe("ask");
    expect(reviewedState.calls[1]!.review).toEqual({
      revision: 3,
      nodeId: "builtin/human",
      decision: "approve",
    });
    expect(mapCallReview(reviewedState, { id: "builtin/human", priority: null }, {
      toolCallId: "call-review",
      decision: "approve",
    })).toEqual({ ok: false, reason: "call-already-reviewed" });

    // ── 5. Ready summaries ────────────────────────────────────────────
    const summaries = readyCallResults(reviewedState);
    expect(summaries.map((summary) => [summary.toolCallId, summary.decision])).toEqual([
      ["call-allow", "allow"],
      ["call-review", "allow"],
    ]);
    expect(summaries[1]).toEqual({
      toolCallId: "call-review",
      decision: "allow",
      reasons: [{
        decision: "ask",
        nodeId: "builtin/policy",
        reason: ruleReason,
        review: { decision: "approve", nodeId: "builtin/human" },
      }],
    });

    // ── 6. Publish final results ──────────────────────────────────────
    const results = published(publishFinalResults(reviewedState, {
      toolCallIds: ["call-allow", "call-review"],

    }));
    expect(results).toEqual([
      {
        stepKey: "step-flow",
        sessionId: "session-flow",
        toolCallId: "call-allow",
        revision: 3,

        decision: "allow",
        reasons: [{ decision: "allow", nodeId: "builtin/policy" }],
      },
      {
        stepKey: "step-flow",
        sessionId: "session-flow",
        toolCallId: "call-review",
        revision: 3,

        decision: "allow",
        reasons: [{
          decision: "ask",
          nodeId: "builtin/policy",
          reason: ruleReason,
          review: { decision: "approve", nodeId: "builtin/human" },
        }],
      },
    ]);
    for (const result of results) {
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.reasons)).toBe(true);
    }

    expect(publishFinalResults(reviewedState, {
      toolCallIds: ["call-allow", "call-ghost"],

    })).toEqual({ ok: false, reason: "unknown-tool-call-id" });

  });
});
