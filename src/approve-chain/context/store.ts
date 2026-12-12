/** Project a complete captured session for each review request. */
import { projectFullEvidence } from "./projection";
import type { ReviewerContextStore, ReviewRevisions, ReviewView } from "./types";

export interface ReviewerContextStoreOptions {
  readonly now?: () => number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validRevisions(value: unknown): value is ReviewRevisions {
  return isObject(value) && nonNegativeInteger(value.owner) &&
    nonNegativeInteger(value.navigation) && nonNegativeInteger(value.authorization) &&
    nonNegativeInteger(value.projectRules) && nonNegativeInteger(value.intent);
}

export function createReviewerContextStore(options?: ReviewerContextStoreOptions): ReviewerContextStore {
  const clock = options?.now ?? Date.now;
  let disposed = false;
  return {
    get disposed() { return disposed; },
    begin(input) {
      if (disposed) return { ok: false, reason: "disposed" };
      if (input?.signal?.aborted) return { ok: false, reason: "cancelled" };
      const deadline = input?.deadline;
      if (deadline !== undefined && deadline !== null && (!Number.isFinite(deadline) || clock() >= deadline)) {
        return { ok: false, reason: "deadline" };
      }
      if (!nonEmptyString(input?.consumer)) return { ok: false, reason: "invalid-consumer" };
      const facts: unknown = input?.facts;
      if (!isObject(facts) || !isObject(facts.view)) return { ok: false, reason: "invalid-view" };
      const view = facts.view;
      if (!nonEmptyString(view.owner)) return { ok: false, reason: "invalid-owner" };
      if (!nonNegativeInteger(view.historyVersion) || !nonNegativeInteger(view.captureSeq) ||
          !Array.isArray(view.transcript) || !Array.isArray(view.authorization)) {
        return { ok: false, reason: "invalid-view" };
      }
      if (!validRevisions(facts.revisions)) return { ok: false, reason: "invalid-revision" };
      try {
        const projection = projectFullEvidence(view as unknown as ReviewView);
        return { ok: true, selection: Object.freeze({
          owner: view.owner,
          historyVersion: view.historyVersion,
          captureSeq: view.captureSeq,
          mode: "full" as const,
          authorization: projection.authorization,
          evidence: projection.evidence,
        }) };
      } catch {
        return { ok: false, reason: "projection-failed" };
      }
    },
    dispose() { disposed = true; },
  };
}
