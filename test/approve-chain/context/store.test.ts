import { describe, expect, it } from "vitest";
import { createReviewerContextStore } from "#approve-chain/context/store";
import { type ReviewerSessionFacts, type ReviewView } from "#approve-chain/context/types";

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
  return { view, mode: "auto-review", revisions: { owner: 1, navigation: 0, authorization: 1, projectRules: 0, intent: 0 } };
}

describe("review context selection", () => {
  it("projects the full shared session for every consumer and every request", () => {
    const store = createReviewerContextStore();
    const session = facts();
    const first = store.begin({ facts: session, consumer: "model-a" });
    const repeat = store.begin({ facts: session, consumer: "model-a" });
    const other = store.begin({ facts: session, consumer: "model-b" });
    expect(first.ok && repeat.ok && other.ok).toBe(true);
    if (!first.ok || !repeat.ok || !other.ok) throw new Error("projection failed");
    expect(first.selection.mode).toBe("full");
    expect(first.selection.evidence.map(entry => entry.text)).toEqual(["please read", "reading"]);
    expect(repeat.selection).toEqual(first.selection);
    expect(other.selection).toEqual(first.selection);
    expect(Object.isFrozen(first.selection)).toBe(true);
    expect(Object.isFrozen(first.selection.evidence)).toBe(true);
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
