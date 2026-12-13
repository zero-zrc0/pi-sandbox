import type { Api, AssistantMessage, Context, Message, Model } from "@earendil-works/pi-ai";
import {
  mapCallReview,
  type CallReviewEntry,
  type CallState,
  type NodeResult,
  type Reason,
} from "#approve-chain/contracts";
import { applyNodeResult } from "#approve-chain/contracts/apply";
import type { ChainNode, NodeHost, StepContext } from "#approve-chain/runtime/run-step-chain";
import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import { pendingCalls } from "#approve-chain/nodes/pending-calls";
import {
  checkProviderBudget,
  estimateJsonStringContentTokenQuarters,
  estimateTextTokenQuarters,
  estimateTextTokens,
  measureRequestTokenQuarters,
  projectCallMaterial,
  selectBudgetedEvidence,
  selectBudgetedEvidenceByCost,
  withSupplementaryEvidence,
  type ChainCallMaterial,
  type ContextSelection,
  type ReviewerSessionFacts,
  type SupplementaryEvidence,
} from "#approve-chain/services/context";
import {
  parseBatchVerdicts,
  renderMaterial,
  serializeMaterialEvidenceEntry,
  systemMessage,
  userMaterialMessage,
  type LlmVerdictItem,
} from "#approve-chain/nodes/llm-approver/protocol";
import {
  boundedInteger,
  captureModel,
  captureProfile,
  captureProjectRules,
} from "#approve-chain/nodes/llm-approver/profile";
import {
  awaitSignal,
  createKeyedQueue,
  createSettlementAdmission,
  linkSignals,
  trackSettlement,
} from "#approve-chain/nodes/llm-approver/runtime";
import type {
  LlmApproverNodeDependencies,
  LlmNodeEvent,
  LlmProjectRulesSnapshot,
  LlmReviewerProfile,
} from "#approve-chain/nodes/llm-approver/types";
import { shellTargetReview } from "#approve-chain/services/tool-analysis/shell-target-review";

export const LLM_APPROVER_NODE_ID = "builtin/llm-approver";

const DEFAULT_MAX_QUEUE_LENGTH = 8;
const DEFAULT_QUEUE_WAIT_MS = 30_000;
const DEFAULT_MAX_UNSETTLED_COMPLETIONS = 8;

export interface LlmApproverNode extends ChainNode {
  dispose(): void;
}

/**
 * Project one pending call into the reviewer material. The shared projection
 * copies the call-level state and the analysis units as facts; it never derives
 * a per-unit decision or a pending-unit list.
 */
function callMaterial(call: CallState, step: StepContext): ChainCallMaterial {
  const targetReview = shellTargetReview({
    call,
    ...(step.bashPrograms?.[call.toolCallId] === undefined ? {} : { bashView: step.bashPrograms[call.toolCallId] }),
    ...(step.powershellPrograms?.[call.toolCallId] === undefined ? {} : { powershellView: step.powershellPrograms[call.toolCallId] }),
  });
  return projectCallMaterial(call, targetReview);
}

function reasonFor(item: LlmVerdictItem): Reason | undefined {
  if (item.verdict !== "deny") return undefined;
  const detail = item.reason?.trim() || "the reviewer denied this call";
  return { code: "AUTO_REVIEW_DENIED", detail };
}

/** Facts every continuation round of one evaluation shares. */
interface RoundScope {
  readonly step: StepContext;
  readonly signal: AbortSignal;
  readonly facts: ReviewerSessionFacts;
  readonly calls: readonly CallState[];
  readonly profile: LlmReviewerProfile;
  readonly model: Model<Api>;
  readonly projectRules: LlmProjectRulesSnapshot | undefined;
  readonly consumer: string;
  readonly revision: number;
}

/** The request captured by the round's continuation-base selection. */
interface RoundRequest {
  readonly messages: readonly Message[];
  readonly outputTokens: number;
  readonly inputTokens: number;
  readonly historyOmitted: boolean;
  readonly supplementaryCount: number;
}

/**
 * One review round with its session selection, queue lease and request.
 */
interface ContinuationRound {
  readonly selection: ContextSelection;
  readonly queueRelease: () => void;
  readonly request: RoundRequest;
}

/**
 * Build the direct LLM approval node. It uses the chain's frozen state and the
 * shared reviewer context; there is no strategy resolver and no second action
 * capture. The judge answers with one JSON object as its message text, and the
 * batch is accepted only against the frozen pending calls. One legal
 * evaluation makes at most one judgement request whose history is selected
 * inside the full request budget; no plugin-generated summary request exists.
 */
export function createLlmApproverNode(
  deps: LlmApproverNodeDependencies,
): LlmApproverNode {
  const now = deps.now ?? Date.now;
  const estimateTokens = deps.estimateTokens ?? estimateTextTokens;
  const bounds = deps.bounds ?? {};
  const maxQueueLength = boundedInteger(
    bounds.maxQueueLength,
    DEFAULT_MAX_QUEUE_LENGTH,
    0,
    DEFAULT_MAX_QUEUE_LENGTH,
  );
  const queueWaitMs = boundedInteger(
    bounds.queueWaitMs,
    DEFAULT_QUEUE_WAIT_MS,
    1,
    DEFAULT_QUEUE_WAIT_MS,
  );
  const maxUnsettledCompletions = boundedInteger(
    bounds.maxUnsettledCompletions,
    DEFAULT_MAX_UNSETTLED_COMPLETIONS,
    1,
    32,
  );
  const queue = createKeyedQueue({
    now,
    maxQueueLength,
    defaultWaitMs: queueWaitMs,
  });
  const completionAdmission = createSettlementAdmission(maxUnsettledCompletions);
  const lifetime = new AbortController();
  let disposed = false;

  function event(value: LlmNodeEvent): void {
    try {
      deps.onEvent?.(value);
    } catch {
      // A broken audit observer never changes the verdict.
    }
  }

  function stopReason(signal: AbortSignal, deadline: number | null): string | undefined {
    if (disposed) return "disposed";
    if (signal.aborted) return "cancelled";
    if (deadline !== null && (!Number.isFinite(deadline) || now() >= deadline)) {
      return "deadline-exceeded";
    }
    return undefined;
  }

  function verifyFacts(
    facts: ReviewerSessionFacts,
    calls: readonly CallState[],
  ): void {
    if (typeof deps.verifyFacts !== "function") throw new Error("stale-input");
    let current = false;
    try {
      current = deps.verifyFacts({
        owner: facts.view.owner,
        mode: facts.mode,
        view: facts.view,
        revisions: facts.revisions,
        calls: calls.map((call) => ({
          toolCallId: call.toolCallId,
          call,
        })),
      }) === true;
    } catch {
      current = false;
    }
    if (!current) throw new Error("stale-input");
  }

  function budgetFor(profile: LlmReviewerProfile, messages: readonly Message[]) {
    return checkProviderBudget({
      // The verdict arrives as message text; no tool declarations occupy the
      // request window.
      context: { messages: [...messages] } as Context,
      outputTokens: profile.outputTokens,
      maxOutputTokens: profile.maxOutputTokens,
      contextWindowTokens: profile.contextWindowTokens,
      framingMarginTokens: profile.framingMarginTokens,
      estimateTokens,
    });
  }

  function messagesFor(profile: LlmReviewerProfile, material: string, timestamp: number,
    images: readonly import("@earendil-works/pi-ai").ImageContent[]): Message[] {
    return [systemMessage(profile.rubric, timestamp), userMaterialMessage(material, timestamp, images)];
  }

  function materialFor(input: {
    readonly selection: ContextSelection;
    readonly facts: ReviewerSessionFacts;
    readonly revision: number;
    readonly profile: LlmReviewerProfile;
    readonly projectRules: LlmProjectRulesSnapshot | undefined;
    readonly historyEvidence: ContextSelection["evidence"];
    readonly historyOmitted: boolean;
    readonly authorizationOmitted: boolean;
    readonly calls: readonly ChainCallMaterial[];
    readonly supplementaryEvidence: readonly SupplementaryEvidence[];
    readonly supplementaryOmitted: boolean;
    readonly imageSourceEntryIds?: readonly string[];
  }): string {
    return renderMaterial({
      owner: input.selection.owner,
      historyVersion: input.selection.historyVersion,
      captureSeq: input.selection.captureSeq,
      revision: input.revision,
      representation: input.selection.mode,
      mode: input.facts.mode,
      ...(input.facts.execution === undefined ? {} : { execution: input.facts.execution }),
      authorization: input.selection.authorization,
      ...(input.imageSourceEntryIds === undefined ? {} : { imageSourceEntryIds: input.imageSourceEntryIds }),
      guidance: input.profile.guidance,
      ...(input.projectRules === undefined ? {} : { projectRules: input.projectRules }),
      historyEvidence: input.historyEvidence,
      historyOmitted: input.historyOmitted || input.selection.historyOmitted,
      authorizationOmitted: input.authorizationOmitted,
      calls: input.calls,
      supplementaryEvidence: input.supplementaryEvidence,
      supplementaryOmitted: input.supplementaryOmitted,
    });
  }

  async function send(
    model: Model<Api>,
    context: Context,
    signal: AbortSignal,
    maxTokens: number,
    owner: string,
    key: string,
  ): Promise<AssistantMessage> {
    const release = completionAdmission.reserve(key);
    if (release === undefined) throw new Error("transport-capacity");
    let completion: Promise<AssistantMessage>;
    try {
      event({
        kind: "llm",
        nodeId: LLM_APPROVER_NODE_ID,
        owner,
        requests: 1,
        outcome: "sent",
      });
      completion = trackSettlement(
        deps.complete(model, context, { signal, maxTokens }),
        release,
        signal,
      );
    } catch {
      release();
      event({
        kind: "llm",
        nodeId: LLM_APPROVER_NODE_ID,
        owner,
        requests: 1,
        outcome: "failed",
      });
      throw new Error("llm-transport-error");
    }
    try {
      const reply = await awaitSignal(completion, signal);
      if (signal.aborted) throw new Error("cancelled");
      return reply;
    } catch {
      event({
        kind: "llm",
        nodeId: LLM_APPROVER_NODE_ID,
        owner,
        requests: 1,
        outcome: "failed",
      });
      throw new Error("llm-transport-error");
    }
  }

  /**
   * Enter one review round, take the consumer's queue slot and select history.
   * Everything acquired here is released again if entering fails.
   */
  async function enterRound(
    scope: RoundScope,
  ): Promise<ContinuationRound> {
    const begun = deps.context.begin({
      facts: scope.facts,
      consumer: scope.consumer,
      budgetTokens: Math.max(1, Math.floor(scope.profile.contextWindowTokens -
        Math.min(scope.profile.outputTokens, scope.profile.maxOutputTokens) - scope.profile.framingMarginTokens)),
      signal: scope.signal,
      ...(scope.step.deadlineAt === null ? {} : { deadline: scope.step.deadlineAt }),
    });
    if (!begun.ok) throw new Error(`context-${begun.reason}`);
    const selection = begun.selection;

    const queueDeadline = scope.step.deadlineAt ?? (now() + queueWaitMs);
    const acquired = await queue.acquire(scope.consumer, {
      signal: scope.signal,
      deadline: queueDeadline,
    });
    if (!acquired.ok) throw new Error(acquired.reason);
    try {
      const afterQueue = stopReason(scope.signal, scope.step.deadlineAt);
      if (afterQueue) throw new Error(afterQueue);

      const timestamp = now();
      const callMaterials = scope.calls.map(call => callMaterial(call, scope.step));
      const buildRequest = (
        historyEvidence: ContextSelection["evidence"],
        historyOmitted: boolean,
        supplementaryEvidence: readonly SupplementaryEvidence[] = [],
        supplementaryOmitted = true,
      ) => {
        const supportsImages = Array.isArray(scope.model.input) && scope.model.input.includes("image");
        const includedUsers = new Set(historyEvidence.filter(entry => entry.source === "user")
          .map(entry => entry.sourceEntryId));
        const authorization = selection.authorization.filter(entry => includedUsers.has(entry.sourceEntryId));
        const images = supportsImages ? authorization.flatMap(entry => entry.images ?? []) : [];
        const imageSourceEntryIds = supportsImages
          ? authorization.flatMap(entry => (entry.images ?? []).map(() => entry.sourceEntryId)) : [];
        const material = materialFor({
          selection: { ...selection, authorization },
          facts: scope.facts,
          revision: scope.revision,
          profile: scope.profile,
          projectRules: scope.projectRules,
          historyEvidence,
          historyOmitted,
          authorizationOmitted: selection.authorizationOmitted,
          calls: callMaterials,
          supplementaryEvidence,
          supplementaryOmitted,
          imageSourceEntryIds,
        });
        const messages = messagesFor(scope.profile, material, timestamp, images);
        const budget = budgetFor(scope.profile, messages);
        return { messages, budget, historyOmitted: historyOmitted || selection.historyOmitted || selection.authorizationOmitted,
          supplementaryCount: supplementaryEvidence.length };
      };

      const finish = (selected: ContextSelection["evidence"], omitted: boolean) => {
        if (!omitted && !selection.historyOmitted) return buildRequest(selected, false, [], false);
        return withSupplementaryEvidence({
          view: scope.facts.view, selected, calls: callMaterials,
          ...(scope.facts.execution?.cwd === undefined ? {} : { cwd: scope.facts.execution.cwd }),
        }, (reads, missing) => buildRequest(selected, omitted, reads, missing), request => request.budget.ok);
      };

      const asRoundRequest = (candidate: ReturnType<typeof buildRequest>): RoundRequest | undefined => {
        const { budget, ...request } = candidate;
        if (!budget.ok) return undefined;
        return { ...request, outputTokens: budget.outputTokens, inputTokens: budget.inputTokens };
      };

      const selectRequest = (): RoundRequest | undefined => {
        const evidence = selection.evidence;
        const fullRequest = finish(evidence, false);
        if (fullRequest.budget.ok) return asRoundRequest(fullRequest);

        const historyWasOmitted = evidence.length > 0;
        if (!buildRequest([], historyWasOmitted).budget.ok) return undefined;

        if (estimateTokens === estimateTextTokens && fullRequest.budget.reason === "context-window-exceeded") {
          const profile = scope.profile;
          const margin = typeof profile.framingMarginTokens === "number" &&
              Number.isFinite(profile.framingMarginTokens) && profile.framingMarginTokens >= 0
            ? profile.framingMarginTokens
            : 0;
          if ([profile.contextWindowTokens, profile.maxOutputTokens, profile.outputTokens].every((value) =>
            Number.isFinite(value) && value > 0)) {
            const inputLimit = profile.contextWindowTokens - Math.min(profile.outputTokens, profile.maxOutputTokens) - margin;
            const base = (omitted: boolean) => buildRequest([], omitted).messages;
            const baseMessages = { all: base(false), omitted: base(true) };
            const packed = selectBudgetedEvidenceByCost(evidence, {
              limitQuarterTokens: Math.floor(inputLimit) * 4,
              baseQuarterTokens: {
                all: measureRequestTokenQuarters({ messages: [...baseMessages.all] }),
                omitted: measureRequestTokenQuarters({ messages: [...baseMessages.omitted] }),
              },
              entryQuarterTokens: evidence.map((item) => estimateJsonStringContentTokenQuarters(
                serializeMaterialEvidenceEntry(item),
              )),
              separatorQuarterTokens: estimateTextTokenQuarters(","),
              emptyPlaceholderQuarterTokens: 0,
            }, true);
            if (packed !== undefined) {
              const request = asRoundRequest(finish(packed.evidence, packed.omitted));
              if (request !== undefined) return request;
            }
          }
        }

        const exact = selectBudgetedEvidence(evidence, (candidate, omitted) => {
          try {
            return buildRequest(candidate, omitted).budget.ok;
          } catch {
            return false;
          }
        }, true);
        if (exact === undefined) return undefined;
        return asRoundRequest(finish(exact.evidence, exact.omitted));
      };
      const selectedRequest = selectRequest();

      if (selectedRequest === undefined) throw new Error("llm-full-context-too-large");

      return {
        selection,
        queueRelease: acquired.release,
        request: selectedRequest,
      };
    } catch (error) {
      acquired.release();
      throw error;
    }
  }

  function acceptRoundLearning(scope: RoundScope, items: readonly LlmVerdictItem[]): void {
    if (deps.learning === undefined) return;
    for (const item of items) {
      const call = scope.calls.find((candidate) => candidate.toolCallId === item.toolCallId);
      if (call === undefined) continue;
      if (call.decision === "escalate" || call.hostExecutionRequest !== undefined) continue;
      const attemptId = deps.learning.beginAttempt();
      let staged = 0;
      if (item.learning !== undefined) {
        try {
          staged = deps.learning.stage(attemptId, item.toolCallId, item.learning);
        } catch {
          staged = 0;
        }
      }
      if (staged === 0) {
        deps.learning.discardAttempt(attemptId);
        continue;
      }
      try {
        deps.learning.accept({
          attemptId,
          stepKey: scope.step.capture.stepKey,
          sessionId: scope.step.capture.sessionId,
          call,
          view: scope.facts.view,
          revisions: scope.facts.revisions,
          mode: scope.facts.mode,
          verdict: item.verdict === "approve"
            ? "allow"
            : item.verdict === "defer"
              ? "ask"
              : "deny",
        });
      } catch {
        deps.learning.discardAttempt(attemptId);
      }
    }
  }

  /**
   * Run one review round, reconcile the batch and release the queue.
   */
  async function runRound(scope: RoundScope): Promise<NodeResult> {
    const round = await enterRound(scope);
    try {
      verifyFacts(scope.facts, scope.calls);
      const sendStop = stopReason(scope.signal, scope.step.deadlineAt);
      if (sendStop) throw new Error(sendStop);

      event({ kind: "llm-context", nodeId: LLM_APPROVER_NODE_ID, owner: scope.facts.view.owner,
        pendingCalls: scope.calls.length, budgetTokens: scope.profile.contextWindowTokens - round.request.outputTokens - scope.profile.framingMarginTokens,
        inputTokens: round.request.inputTokens, contextUpdate: round.selection.update, trimmed: round.selection.trimmed,
        historyOmitted: round.request.historyOmitted, supplementaryCount: round.request.supplementaryCount });

      const reply = await send(
        scope.model,
        { messages: [...round.request.messages] },
        scope.signal,
        round.request.outputTokens,
        scope.facts.view.owner,
        scope.consumer,
      );

      const afterSend = stopReason(scope.signal, scope.step.deadlineAt);
      if (afterSend) throw new Error(afterSend);
      verifyFacts(scope.facts, scope.calls);

      const expected = scope.calls.map((call) => ({
        toolCallId: call.toolCallId,
      }));
      const parsed = parseBatchVerdicts(reply, expected);
      if (!parsed.ok) throw new Error(parsed.reason);

      const node = { id: scope.step.node.id, priority: scope.step.node.priority };
      const reviews: CallReviewEntry[] = [];
      for (const item of parsed.items) {
        const call = scope.calls.find((candidate) => candidate.toolCallId === item.toolCallId);
        if (call === undefined) throw new Error("llm-unknown-item");
        const reviewInput = item.verdict === "deny"
          ? (() => {
              const reason = reasonFor(item);
              if (reason === undefined) throw new Error("deny-without-reason");
              return { toolCallId: item.toolCallId, decision: item.verdict, reason };
            })()
          : { toolCallId: item.toolCallId, decision: item.verdict };
        const mapped = mapCallReview(scope.step.state, node, reviewInput);
        if (!mapped.ok) throw new Error(mapped.reason);
        reviews.push(...(mapped.submission.result.reviews ?? []));
      }
      const result: NodeResult = { decisions: [], reviews };
      const preflight = applyNodeResult(scope.step.state, {
        node,
        evaluatedRevision: scope.step.state.revision,
        result,
      }, "reviewer");
      if (!preflight.ok) throw new Error(preflight.reason);

      for (const item of parsed.items) event({ kind: "llm-verdict", nodeId: LLM_APPROVER_NODE_ID,
        owner: scope.facts.view.owner, stepKey: scope.step.state.stepKey, toolCallId: item.toolCallId,
        verdict: item.verdict, ...(item.reason === undefined ? {} : { reason: item.reason }) });

      acceptRoundLearning(scope, parsed.items);

      return result;
    } finally {
      round.queueRelease();
    }
  }

  return createBuiltinApprovalNode(LLM_APPROVER_NODE_ID, {
    async evaluate(step: StepContext, _host: NodeHost): Promise<NodeResult> {
      const calls = pendingCalls(step.state);
      if (calls.length === 0) return { decisions: [] };
      const linked = linkSignals(step.signal, lifetime.signal);
      try {
        const initialStop = stopReason(linked.signal, step.deadlineAt);
        if (initialStop) throw new Error(initialStop);

        let facts: ReviewerSessionFacts | undefined;
        try {
          facts = await Promise.resolve(deps.resolveSession(step));
        } catch {
          facts = undefined;
        }
        if (facts === undefined) throw new Error("session-context-unavailable");
        if (facts.mode !== "auto-review") return { decisions: [] };

        const afterResolve = stopReason(linked.signal, step.deadlineAt);
        if (afterResolve) throw new Error(afterResolve);

        const profile = captureProfile(deps.resolveProfile({
          owner: facts.view.owner,
          mode: facts.mode,
          view: facts.view,
        }));
        if (profile === undefined) throw new Error("reviewer-profile-unavailable");
        const model = captureModel(deps.resolveModel(profile), profile);
        if (model === undefined) throw new Error("judge-unavailable");

        let projectRules: LlmProjectRulesSnapshot | undefined;
        if (deps.resolveProjectRules !== undefined) {
          let resolved: LlmProjectRulesSnapshot | undefined;
          try {
            resolved = await awaitSignal(
              Promise.resolve(deps.resolveProjectRules({
                owner: facts.view.owner,
                mode: facts.mode,
                view: facts.view,
                revisions: facts.revisions,
                ...(linked.signal === undefined ? {} : { signal: linked.signal }),
              })),
              linked.signal,
            );
          } catch {
            throw new Error("project-rules-unavailable");
          }
          projectRules = captureProjectRules(resolved);
          if (projectRules === undefined) throw new Error("project-rules-invalid");
          if (
            projectRules.rulesRevision !== facts.revisions.projectRules ||
            projectRules.intentRevision !== facts.revisions.intent
          ) {
            throw new Error("stale-input");
          }
        }

        const consumer = `${LLM_APPROVER_NODE_ID}\u0000${facts.view.sessionId}\u0000${facts.view.owner}`;

        return await runRound({
          step,
          signal: linked.signal,
          facts,
          calls,
          profile,
          model,
          projectRules,
          consumer,
          revision: step.state.revision,
        });
      } finally {
        linked.dispose();
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      lifetime.abort();
      queue.dispose();
    },
  });
}
