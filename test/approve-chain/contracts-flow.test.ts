/**
 * End-to-end approval contract flow through the original aggregate import.
 *
 * The contract implementation is split across `src/approve-chain/contracts/*`,
 * but every consumer (and this test) keeps importing `#approve-chain/contracts`.
 * The flow is one continuous object graph: the capture `captureStep` creates is
 * the only capture `prepareStep` accepts, the states `prepareStep` and
 * `applyNodeResult` create are the only states the summary and publish steps
 * accept. A clone that merely looks the same must still be rejected, which is
 * what proves capture/prepare/apply/publish share one `CAPTURES` and one
 * `STATES` instance instead of each module having its own.
 */
import { describe, expect, it } from "vitest";
import { reviewDigest } from "#approve-chain/context/types";
import {
  applyNodeResult,
  captureStep,
  mapCallReview,
  prepareStep,
  publishFinalResults,
  readyCallResults,
  type StepCapture,
  type StepState,
} from "#approve-chain/contracts";
// Imported directly on purpose: the aggregate must not re-export the internal
// identity sets, but this test observes them to prove the split files share
// these exact instances.
import { CAPTURES, STATES } from "../../src/approve-chain/contracts/shared";

function published(result: ReturnType<typeof publishFinalResults>) {
  if (!result.ok) throw new Error(`publish failed: ${result.reason}`);
  return result.results;
}

describe("approval contract full flow", () => {
  it("keeps one capture and one state identity across capture → prepare → apply/review → ready → publish", () => {
    // ── 1. Capture ─────────────────────────────────────────────────────
    const allowArguments = { path: "./allow.txt" };
    const reviewArguments = { command: "printf review" };
    const captured = captureStep({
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
          argumentsDigest: reviewDigest(allowArguments),
        },
        {
          toolCallId: "call-review",
          toolName: "bash",
          arguments: reviewArguments,
          argumentsDigest: reviewDigest(reviewArguments),
        },
      ],
    });
    expect(captured.ok).toBe(true);
    if (!captured.ok) throw new Error(`capture failed: ${captured.reason}`);
    const capture: StepCapture = captured.capture;
    const allowCall = capture.directCalls[0]!;
    const reviewCall = capture.directCalls[1]!;
    expect(CAPTURES.has(capture)).toBe(true);

    const units = [
      {
        toolCallId: "call-allow",
        unitId: "unit-allow",
        actionDigest: allowCall.digest,
        reason: "read is structurally allowed",
      },
      {
        toolCallId: "call-review",
        unitId: "unit-review",
        actionDigest: reviewCall.digest,
        reason: "bash command requires review",
      },
    ];

    // A deep clone keeps the exact facts and digest but not the identity.
    const forgedCapture = structuredClone(capture);
    expect(forgedCapture.digest).toBe(capture.digest);
    expect(forgedCapture.directCalls[0]!.digest).toBe(allowCall.digest);
    expect(CAPTURES.has(forgedCapture)).toBe(false);
    expect(prepareStep(forgedCapture, units)).toEqual({ ok: false, reason: "invalid-capture" });

    // ── 2. Prepare ─────────────────────────────────────────────────────
    const prepared = prepareStep(capture, units);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error(`prepare failed: ${prepared.reason}`);
    const preparedState: StepState = prepared.state;
    expect(preparedState.captureDigest).toBe(capture.digest);
    expect(preparedState.revision).toBe(1);
    expect(preparedState.calls[0]!.digest).toBe(allowCall.digest);
    // Every call starts undecided; the analysis reason is initial metadata only.
    expect(preparedState.calls.every((call) => call.decision === "unknown")).toBe(true);
    expect(STATES.has(preparedState)).toBe(true);

    // The forged state has the same frozen facts and digest but is not ours.
    const forgedState = structuredClone(preparedState) as StepState;
    expect(forgedState.digest).toBe(preparedState.digest);
    expect(STATES.has(forgedState)).toBe(false);
    expect(readyCallResults(forgedState)).toEqual([]);
    expect(applyNodeResult(forgedState, {
      node: { id: "builtin/policy", priority: null },
      evaluatedRevision: preparedState.revision,
      result: { decisions: [{ toolCallId: "call-allow", decision: "allow" }] },
    })).toEqual({ ok: false, reason: "invalid-state" });
    expect(mapCallReview(forgedState, { id: "builtin/human", priority: null }, {
      toolCallId: "call-review",
      decision: "approve",
    })).toEqual({ ok: false, reason: "invalid-state" });
    expect(publishFinalResults(forgedState, {
      toolCallIds: ["call-allow"],
      generation: 9,
      nowMs: 1_700_000_000_000,
      ttlMs: 1_000,
    })).toEqual({ ok: false, reason: "invalid-state" });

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
    expect(STATES.has(ruledState)).toBe(true);
    // The original call facts travel unchanged through the split modules.
    expect(ruledState.calls.map((call) => [call.toolCallId, call.digest])).toEqual([
      ["call-allow", allowCall.digest],
      ["call-review", reviewCall.digest],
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
      generation: 9,
      nowMs: 1_700_000_000_000,
      ttlMs: 1_000,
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
    expect(STATES.has(reviewedState)).toBe(true);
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
    const nowMs = 1_700_000_000_000;
    const ttlMs = 30_000;
    const results = published(publishFinalResults(reviewedState, {
      toolCallIds: ["call-allow", "call-review"],
      generation: 9,
      nowMs,
      ttlMs,
    }));
    expect(results).toEqual([
      {
        stepKey: "step-flow",
        sessionId: "session-flow",
        toolCallId: "call-allow",
        revision: 3,
        generation: 9,
        decision: "allow",
        reasons: [{ decision: "allow", nodeId: "builtin/policy" }],
        publishedAt: nowMs,
        expiresAt: nowMs + ttlMs,
      },
      {
        stepKey: "step-flow",
        sessionId: "session-flow",
        toolCallId: "call-review",
        revision: 3,
        generation: 9,
        decision: "allow",
        reasons: [{
          decision: "ask",
          nodeId: "builtin/policy",
          reason: ruleReason,
          review: { decision: "approve", nodeId: "builtin/human" },
        }],
        publishedAt: nowMs,
        expiresAt: nowMs + ttlMs,
      },
    ]);
    for (const result of results) {
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.reasons)).toBe(true);
    }

    // The publication envelope is strict: positive ttl, safe expiry, known ids.
    expect(publishFinalResults(reviewedState, {
      toolCallIds: ["call-allow"],
      generation: 9,
      nowMs,
      ttlMs: 0,
    })).toEqual({ ok: false, reason: "invalid-lifecycle" });
    expect(publishFinalResults(reviewedState, {
      toolCallIds: ["call-allow"],
      generation: 9,
      nowMs: Number.MAX_SAFE_INTEGER,
      ttlMs: 1,
    })).toEqual({ ok: false, reason: "invalid-lifecycle" });
    expect(publishFinalResults(reviewedState, {
      toolCallIds: ["call-allow", "call-ghost"],
      generation: 9,
      nowMs,
      ttlMs,
    })).toEqual({ ok: false, reason: "unknown-tool-call-id" });

    // A perfect-looking clone of the final state is still not publishable.
    const forgedReviewedState = JSON.parse(JSON.stringify(reviewedState)) as StepState;
    expect(forgedReviewedState.digest).toBe(reviewedState.digest);
    expect(STATES.has(forgedReviewedState)).toBe(false);
    expect(publishFinalResults(forgedReviewedState, {
      toolCallIds: ["call-allow", "call-review"],
      generation: 9,
      nowMs,
      ttlMs,
    })).toEqual({ ok: false, reason: "invalid-state" });
    expect(readyCallResults(forgedReviewedState)).toEqual([]);
  });
});
