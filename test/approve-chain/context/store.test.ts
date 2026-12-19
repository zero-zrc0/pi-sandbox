import { describe, expect, it } from "vitest";
import { createReviewerContextStore } from "#approve-chain/services/context/store";
import { type ReviewerSessionFacts, type ReviewView } from "#approve-chain/services/context/types";

function facts(): ReviewerSessionFacts {
  const view: ReviewView = {
    owner: "owner", sessionId: "session", leafId: "leaf", branchRootId: "root",
    historyVersion: 1, captureSeq: 1, degraded: false,
    authorization: [{ id: "user", sourceEntryId: "user", text: "please read" }],
    transcript: [
      { entryKey: "user", sourceEntryId: "user", kind: "user", content: "please read", edited: false },
      { entryKey: "assistant", sourceEntryId: "assistant", kind: "assistant", content: "reading", edited: false },
    ],
  };
  return { view, mode: "auto-review", revisions: { owner: 1, navigation: 0, authorization: 1, configuration: 0, intent: 0 } };
}

describe("review context selection", () => {
  it("retains the latest restriction before a large assistant message", () => {
    const initial = facts();
    const authorization = ["Push main", "old ".repeat(500), "Do not push"].map((text, index) =>
      ({ id: String(index), sourceEntryId: String(index), text }));
    const view: ReviewView = { ...initial.view, authorization, transcript: [
      ...authorization.map(entry => ({ entryKey: entry.id, sourceEntryId: entry.id,
        kind: "user" as const, content: entry.text, edited: false })),
      { entryKey: "output", kind: "assistant", content: "x".repeat(2370), edited: false },
    ] };
    const result = createReviewerContextStore().begin({ facts: { ...initial, view }, consumer: "a", budgetTokens: 1000 });
    if (!result.ok) throw new Error(result.reason);
    expect(result.selection.trimmed).toBe(true);
    expect(result.selection.authorization.at(-1)?.text).toBe("Do not push");
  });

  it("reuses the window for an unchanged snapshot and isolates consumers", () => {
    const store = createReviewerContextStore();
    const session = facts();
    const first = store.begin({ facts: session, consumer: "model-a" });
    const repeat = store.begin({ facts: session, consumer: "model-a" });
    const other = store.begin({ facts: session, consumer: "model-b" });
    expect(first.ok && repeat.ok && other.ok).toBe(true);
    if (!first.ok || !repeat.ok || !other.ok) throw new Error("projection failed");
    expect(first.selection.mode).toBe("full");
    expect(first.selection.update).toBe("full");
    expect(repeat.selection.update).toBe("reuse");
    expect(other.selection.update).toBe("full");
    expect(first.selection.evidence.map(entry => entry.text)).toEqual(["please read", "reading"]);
    expect(repeat.selection.evidence).toBe(first.selection.evidence);
    expect(other.selection).toEqual(first.selection);
    expect(Object.isFrozen(first.selection)).toBe(true);
    expect(Object.isFrozen(first.selection.evidence)).toBe(true);
  });

  it("appends only a continuous snapshot and does not let an old capture replace it", () => {
    const store = createReviewerContextStore();
    const initial = facts();
    const later: ReviewerSessionFacts = { ...initial, view: { ...initial.view, captureSeq: 2,
      previousCaptureSeq: 1,
      transcript: [...initial.view.transcript, { entryKey: "new", kind: "assistant", content: "done", edited: false }],
    } };
    const first = store.begin({ facts: initial, consumer: "a" });
    const append = store.begin({ facts: later, consumer: "a" });
    expect(first.ok && append.ok).toBe(true);
    if (!first.ok || !append.ok) throw new Error("projection failed");
    expect(append.selection.update).toBe("append");
    expect(append.selection.evidence[0]).toBe(first.selection.evidence[0]);
    store.begin({ facts: initial, consumer: "a" });
    const repeat = store.begin({ facts: later, consumer: "a" });
    expect(repeat.ok && repeat.selection.update).toBe("reuse");
    expect(repeat.ok && repeat.selection.evidence).toBe(append.selection.evidence);
  });

  it("trims at the high watermark while keeping call/result pairs together", () => {
    const store = createReviewerContextStore();
    const initial = facts();
    const view: ReviewView = { ...initial.view, transcript: [
      initial.view.transcript[0]!,
      { entryKey: "large", kind: "assistant", content: "x".repeat(1600), edited: false },
      { entryKey: "call", kind: "tool_call", content: { path: "file" }, edited: false,
        tool: { name: "read", callId: "c1", part: "call" } },
      { entryKey: "result", kind: "tool_result", content: "contents", edited: false,
        tool: { name: "read", callId: "c1", part: "result", isError: false } },
      { entryKey: "recent", kind: "assistant", content: "done", edited: false },
    ] };
    const result = store.begin({ facts: { ...initial, view }, consumer: "a", budgetTokens: 120 });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("projection failed");
    expect(result.selection.estimatedTokens).toBeLessThanOrEqual(78);
    expect(result.selection.historyOmitted).toBe(true);
    expect(result.selection.trimmed).toBe(true);
    const ids = result.selection.evidence.map(item => item.id);
    expect(ids.includes("call")).toBe(ids.includes("result"));
    expect(ids).not.toContain("large");
  });

  it("rebuilds the full projection when an append crosses the high watermark", () => {
    const store = createReviewerContextStore();
    const initial = facts();
    const first = store.begin({ facts: initial, consumer: "a", budgetTokens: 300 });
    const later: ReviewerSessionFacts = { ...initial, view: { ...initial.view, captureSeq: 2,
      previousCaptureSeq: 1,
      transcript: [...initial.view.transcript, { entryKey: "large", kind: "assistant", content: "x".repeat(1200), edited: false }],
    } };
    const result = store.begin({ facts: later, consumer: "a", budgetTokens: 300 });
    expect(first.ok && result.ok).toBe(true);
    if (!first.ok || !result.ok) throw new Error("projection failed");
    expect(result.selection.update).toBe("full");
    expect(result.selection.historyOmitted).toBe(true);
    expect(result.selection.estimatedTokens).toBeLessThanOrEqual(195);
    expect(result.selection.evidence[0]).not.toBe(first.selection.evidence[0]);
  });

  it("rebuilds when a snapshot does not preserve the previous history", () => {
    const store = createReviewerContextStore();
    const initial = facts();
    store.begin({ facts: initial, consumer: "a" });
    const changed: ReviewerSessionFacts = { ...initial, view: { ...initial.view, captureSeq: 2,
      previousCaptureSeq: 1,
      transcript: [{ ...initial.view.transcript[0]!, content: "changed" }, ...initial.view.transcript.slice(1)],
    } };
    const result = store.begin({ facts: changed, consumer: "a" });
    expect(result.ok && result.selection.update).toBe("full");
  });

  it("keeps a small tool pair when another concurrent result is too large", () => {
    const store = createReviewerContextStore();
    const initial = facts();
    const view: ReviewView = { ...initial.view, transcript: [
      initial.view.transcript[0]!,
      { entryKey: "call-large", kind: "tool_call", content: { path: "large.log" }, edited: false,
        tool: { name: "read", callId: "large", part: "call" } },
      { entryKey: "call-small", kind: "tool_call", content: { path: "small.txt" }, edited: false,
        tool: { name: "read", callId: "small", part: "call" } },
      { entryKey: "result-large", kind: "tool_result", content: "x".repeat(1200), edited: false,
        tool: { name: "read", callId: "large", part: "result", isError: false } },
      { entryKey: "result-small", kind: "tool_result", content: "ok", edited: false,
        tool: { name: "read", callId: "small", part: "result", isError: false } },
    ] };
    const result = store.begin({ facts: { ...initial, view }, consumer: "a", budgetTokens: 200 });
    if (!result.ok) throw new Error("projection failed");
    const ids = result.selection.evidence.map(item => item.id);
    expect(ids).toContain("call-small");
    expect(ids).toContain("result-small");
    expect(ids).not.toContain("call-large");
    expect(ids).not.toContain("result-large");
  });

  it("rebuilds for a different budget and marks omitted user messages", () => {
    const store = createReviewerContextStore();
    const initial = facts();
    const view: ReviewView = { ...initial.view,
      authorization: [{ id: "user", sourceEntryId: "user", text: "x".repeat(1000) }],
      transcript: [{ entryKey: "user", sourceEntryId: "user", kind: "user", content: "x".repeat(1000), edited: false }],
    };
    const large = store.begin({ facts: { ...initial, view }, consumer: "a", budgetTokens: 1000 });
    const small = store.begin({ facts: { ...initial, view }, consumer: "a", budgetTokens: 100 });
    if (!large.ok || !small.ok) throw new Error("projection failed");
    expect(large.selection.authorization).toHaveLength(1);
    expect(small.selection.authorization).toHaveLength(0);
    expect(small.selection.authorizationOmitted).toBe(true);
    expect(small.selection.update).toBe("full");
  });

  it("reads the supplied snapshot independently of earlier or later captures", () => {
    const store = createReviewerContextStore();
    const original = facts();
    const later: ReviewerSessionFacts = { ...original, view: { ...original.view, captureSeq: 2,
      transcript: [...original.view.transcript, { entryKey: "new", kind: "assistant", content: "done", edited: false }],
    } };
    const newer = store.begin({ facts: later, consumer: "a" });
    const older = store.begin({ facts: original, consumer: "a" });
    expect(newer.ok && newer.selection.evidence.map(entry => entry.text)).toEqual(["please read", "reading", "done"]);
    expect(older.ok && older.selection.evidence.map(entry => entry.text)).toEqual(["please read", "reading"]);
  });

  it("rejects cancellation, elapsed deadlines, invalid input and disposal", () => {
    const store = createReviewerContextStore({ now: () => 100 });
    const session = facts();
    const controller = new AbortController();
    controller.abort();
    expect(store.begin({ facts: session, consumer: "a", signal: controller.signal })).toEqual({ ok: false, reason: "cancelled" });
    expect(store.begin({ facts: session, consumer: "a", deadline: 100 })).toEqual({ ok: false, reason: "deadline" });
    expect(store.begin({ facts: session, consumer: " " })).toEqual({ ok: false, reason: "invalid-consumer" });
    expect(store.begin({ facts: { ...session, revisions: { ...session.revisions, owner: -1 } }, consumer: "a" }))
      .toEqual({ ok: false, reason: "invalid-revision" });
    store.dispose();
    expect(store.disposed).toBe(true);
    expect(store.begin({ facts: session, consumer: "a" })).toEqual({ ok: false, reason: "disposed" });
  });
});
