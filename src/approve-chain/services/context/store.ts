import { measureRequestTokens, selectBudgetedEvidenceByCost } from "./budget";
import { projectFullEvidence } from "./projection";
import {
  REVIEW_BUDGET_LIMITS,
  type ApprovalEvidence,
  type AuthorizationEvidence,
  type ContextSelection,
  type ReviewerContextStore,
  type ReviewRevisions,
  type ReviewView,
} from "./types";

export interface ReviewerContextStoreOptions {
  readonly now?: () => number;
}

interface WindowItem {
  readonly evidence: ApprovalEvidence;
  readonly cost: number;
  readonly position: number;
}

interface Window {
  readonly view: ReviewView;
  readonly selection: ContextSelection;
  readonly items: readonly WindowItem[];
  readonly authorizations: Map<string, AuthorizationEvidence>;
  readonly calls: Map<string, WindowItem | null>;
  readonly retainedCallIds: Set<string>;
  readonly nextPosition: number;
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
    nonNegativeInteger(value.configuration) && nonNegativeInteger(value.intent);
}

function authorizationMap(view: ReviewView): Map<string, AuthorizationEvidence> {
  return new Map(view.authorization.map(entry => [entry.id, Object.freeze({
    sourceEntryId: entry.sourceEntryId,
    text: entry.text,
    ...(entry.images === undefined ? {} : { images: entry.images }),
  })]));
}

function itemFor(evidence: ApprovalEvidence, position: number, authorizations: ReadonlyMap<string, AuthorizationEvidence>): WindowItem {
  const images = authorizations.get(evidence.id)?.images;
  return { evidence, position, cost: measureRequestTokens({ evidence, ...(images === undefined ? {} : { images }) }) };
}

function registerCalls(index: Map<string, WindowItem | null>, items: readonly WindowItem[]): void {
  for (const item of items) {
    const { toolCallId, toolPart } = item.evidence;
    if (toolCallId === undefined || toolPart !== "call") continue;
    index.set(toolCallId, index.has(toolCallId) ? null : item);
  }
}

function pendingCallKeys(view: ReviewView, projectedView: ReviewView): Set<string> {
  if (view.manifest === undefined) return new Set();
  const directIds = new Set(view.manifest.directCalls.map(call => call.toolCallId));
  const results = new Map<string, number>();
  projectedView.transcript.forEach((entry, index) => {
    if (entry.tool?.part === "result" && entry.tool.callId !== undefined) results.set(entry.tool.callId, index);
  });
  return new Set(projectedView.transcript.flatMap((entry, index) => {
    const id = entry.tool?.callId;
    return entry.kind === "tool_call" && entry.sourceEntryId === view.manifest?.sourceEntryId &&
      id !== undefined && directIds.has(id) && (results.get(id) ?? -1) <= index ? [entry.entryKey] : [];
  }));
}

function trim(items: readonly WindowItem[], target: number): WindowItem[] {
  const packed = selectBudgetedEvidenceByCost(items.map(item => item.evidence), {
    limitQuarterTokens: target * 4,
    baseQuarterTokens: { all: 0, omitted: 0 },
    entryQuarterTokens: items.map(item => item.cost * 4),
    separatorQuarterTokens: 0,
    emptyPlaceholderQuarterTokens: 0,
  }, true);
  const kept = new Set(packed?.evidence);
  return items.filter(item => kept.has(item.evidence));
}

export function createReviewerContextStore(options?: ReviewerContextStoreOptions): ReviewerContextStore {
  const clock = options?.now ?? Date.now;
  const windows = new Map<string, Window>();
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
      const rawView = facts.view;
      if (!nonEmptyString(rawView.owner)) return { ok: false, reason: "invalid-owner" };
      if (!nonEmptyString(rawView.sessionId) || !nonNegativeInteger(rawView.historyVersion) ||
          !nonNegativeInteger(rawView.captureSeq) || !Array.isArray(rawView.transcript) ||
          !Array.isArray(rawView.authorization)) return { ok: false, reason: "invalid-view" };
      if (!validRevisions(facts.revisions)) return { ok: false, reason: "invalid-revision" };
      const budget = input.budgetTokens ?? REVIEW_BUDGET_LIMITS.decisionDefaultTokens;
      if (!Number.isSafeInteger(budget) || budget <= 0) return { ok: false, reason: "invalid-budget" };
      const view = rawView as unknown as ReviewView;
      const key = JSON.stringify([input.consumer, view.owner, view.sessionId, budget]);
      const previous = windows.get(key);
      if (previous?.view === view) {
        return { ok: true, selection: Object.freeze({ ...previous.selection, update: "reuse", trimmed: false }) };
      }
      try {
        let append = previous !== undefined && view.historyVersion === previous.view.historyVersion &&
          view.previousCaptureSeq === previous.view.captureSeq && view.captureSeq > previous.view.captureSeq &&
          view.branchRootId === previous.view.branchRootId &&
          view.transcript.length >= previous.view.transcript.length &&
          view.authorization.length >= previous.view.authorization.length &&
          (previous.view.transcript.length === 0 ||
            (view.transcript[0] === previous.view.transcript[0] &&
              view.transcript[previous.view.transcript.length - 1] === previous.view.transcript[previous.view.transcript.length - 1])) &&
          (previous.view.authorization.length === 0 ||
            (view.authorization[0] === previous.view.authorization[0] &&
              view.authorization[previous.view.authorization.length - 1] === previous.view.authorization[previous.view.authorization.length - 1]));
        let projectedView = append ? {
          ...view,
          transcript: view.transcript.slice(previous!.view.transcript.length),
          authorization: view.authorization.slice(previous!.view.authorization.length),
        } : view;
        let projection = projectFullEvidence(projectedView);
        let pendingKeys = pendingCallKeys(view, projectedView);
        const addedAuthorizations = authorizationMap(projectedView);
        if (append) {
          const allAdded = projection.evidence.map((entry, i) => itemFor(entry, previous!.nextPosition + i, addedAuthorizations));
          const added = allAdded.filter(item => !pendingKeys.has(item.evidence.id));
          const newCalls = new Set(added.filter(item => item.evidence.toolPart === "call")
            .map(item => item.evidence.toolCallId));
          const needsRestoration = added.some(item => item.evidence.toolPart === "result" &&
            item.evidence.toolCallId !== undefined && !newCalls.has(item.evidence.toolCallId) &&
            !previous!.retainedCallIds.has(item.evidence.toolCallId) && !!previous!.calls.get(item.evidence.toolCallId));
          const cost = previous!.selection.estimatedTokens + added.reduce((sum, item) => sum + item.cost, 0);
          if (!needsRestoration && cost <= Math.floor(budget * REVIEW_BUDGET_LIMITS.decisionTriggerRatio)) {
            const selection: ContextSelection = Object.freeze({
              ...previous!.selection,
              historyVersion: view.historyVersion,
              captureSeq: view.captureSeq,
              update: "append",
              trimmed: false,
              estimatedTokens: cost,
              authorization: Object.freeze([...previous!.selection.authorization, ...projection.authorization]),
              evidence: Object.freeze([...previous!.selection.evidence, ...added.map(item => item.evidence)]),
            });
            for (const [id, entry] of addedAuthorizations) previous!.authorizations.set(id, entry);
            registerCalls(previous!.calls, allAdded);
            for (const id of newCalls) if (id !== undefined) previous!.retainedCallIds.add(id);
            windows.set(key, { ...previous!, view, selection, items: [...previous!.items, ...added],
              nextPosition: previous!.nextPosition + allAdded.length });
            return { ok: true, selection };
          }
        }
        let authorizations = append ? new Map(previous!.authorizations) : new Map<string, AuthorizationEvidence>();
        for (const [id, entry] of addedAuthorizations) authorizations.set(id, entry);
        let start = append ? previous!.nextPosition : 0;
        let allAdded = projection.evidence.map((entry, i) => itemFor(entry, start + i, authorizations));
        let added = allAdded.filter(item => !pendingKeys.has(item.evidence.id));
        let calls = append ? previous!.calls : new Map<string, WindowItem | null>();
        let items = append ? [...previous!.items, ...added] : [...added];
        if (append) {
          const present = new Set(items.filter(item => item.evidence.toolPart === "call").map(item => item.evidence.toolCallId));
          for (const item of added) {
            const id = item.evidence.toolCallId;
            if (item.evidence.toolPart !== "result" || id === undefined || present.has(id)) continue;
            const call = calls.get(id);
            if (call) { items.push(call); present.add(id); }
          }
          items.sort((a, b) => a.position - b.position);
        }
        const threshold = Math.floor(budget * REVIEW_BUDGET_LIMITS.decisionTriggerRatio);
        let initialCost = items.reduce((sum, item) => sum + item.cost, 0);
        if (append && initialCost > threshold) {
          append = false;
          projectedView = view;
          projection = projectFullEvidence(projectedView);
          pendingKeys = pendingCallKeys(view, projectedView);
          authorizations = authorizationMap(projectedView);
          start = 0;
          allAdded = projection.evidence.map((entry, i) => itemFor(entry, i, authorizations));
          added = allAdded.filter(item => !pendingKeys.has(item.evidence.id));
          calls = new Map<string, WindowItem | null>();
          items = [...added];
          initialCost = items.reduce((sum, item) => sum + item.cost, 0);
        }
        const pruned = initialCost > threshold;
        const kept = pruned ? trim(items, Math.floor(budget * REVIEW_BUDGET_LIMITS.decisionPackingRatio)) : items;
        const retainedIds = new Set(kept.map(item => item.evidence.id));
        const selectedAuthorization = [...authorizations].filter(([id]) => retainedIds.has(id)).map(([, entry]) => entry);
        const selection: ContextSelection = Object.freeze({
          owner: view.owner,
          historyVersion: view.historyVersion,
          captureSeq: view.captureSeq,
          mode: "full",
          update: append && !pruned ? "append" : "full",
          estimatedTokens: kept.reduce((sum, item) => sum + item.cost, 0),
          trimmed: pruned,
          historyOmitted: (append && previous!.selection.historyOmitted) || kept.length < items.length,
          authorizationOmitted: (append && previous!.selection.authorizationOmitted) || selectedAuthorization.length < authorizations.size,
          authorization: Object.freeze(selectedAuthorization),
          evidence: Object.freeze(kept.map(item => item.evidence)),
        });
        if (previous === undefined || view.captureSeq > previous.view.captureSeq) {
          registerCalls(calls, allAdded);
          const keptAuthorizations = new Map([...authorizations].filter(([id]) => retainedIds.has(id)));
          const retainedCallIds = new Set(kept.filter(item => item.evidence.toolPart === "call" &&
            item.evidence.toolCallId !== undefined).map(item => item.evidence.toolCallId!));
          windows.set(key, { view, selection, items: kept, authorizations: keptAuthorizations,
            calls, retainedCallIds, nextPosition: start + allAdded.length });
        }
        return { ok: true, selection };
      } catch {
        return { ok: false, reason: "projection-failed" };
      }
    },
    dispose() { disposed = true; windows.clear(); },
  };
}
