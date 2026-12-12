import {
  mapCallReview,
  type CallReviewEntry,
  type CallState,
  type NodeResult,
  type Reason,
} from "#approve-chain/contracts";
import { applyNodeResult } from "#approve-chain/contracts/apply";
import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import type { ChainNode, NodeHost, StepContext } from "#approve-chain/step/run-step-chain";
import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import { BUILTIN_CLASSIFIER_APPROVER_NODE } from "#approve-chain/nodes/ids";
import { pendingCalls } from "#approve-chain/nodes/pending-calls";
import {
  decisionBudget,
  estimateJsonStringContentTokenQuarters,
  historySelectableEvidence,
  measureRequestTokens,
  measureRequestTokenQuarters,
  renderEvidence,
  selectBudgetedEvidence,
  selectBudgetedEvidenceByCost,
  type ApprovalEvidence,
  type ContextSelection,
  type ReviewerSessionFacts,
} from "#approve-chain/context";
import { classifyCustomJudge } from "#approve-chain/nodes/classifier-approver/custom";
import { prepareDecisionMaterial } from "#approve-chain/nodes/classifier-approver/material";
import { shellTargetReview } from "#approve-chain/services/tool-analysis/shell-target-review";
import type {
  DecisionApproverNodeDependencies,
  DecisionGuidanceSelection,
  DecisionNodeEvent,
} from "#approve-chain/nodes/classifier-approver/types";
import type { DecisionClassifierProfile } from "#approve-chain/nodes/classifier-approver/model";

/**
 * The classifier reviewer's stable node id. The id is a hard rename of the
 * former `builtin/decision-approver`; the old id is rejected, with no alias.
 */
export const CLASSIFIER_APPROVER_NODE_ID = BUILTIN_CLASSIFIER_APPROVER_NODE;

export interface ClassifierApproverNode extends ChainNode {
  dispose(): void;
}

interface DecisionOutcome {
  readonly verdict: "approve" | "deny" | "defer";
  readonly modelVerdict: "approve" | "deny" | "defer";
  readonly confidence: number;
  readonly reason?: string;
  readonly deferReason?: "model-verdict" | "low-confidence";
}

type ClassifyResult =
  | { readonly kind: "result"; readonly result: ClassifierResult }
  | { readonly kind: "error"; readonly reason: string }
  | { readonly kind: "cancelled"; readonly reason: string };

const VERDICT_QUESTION: ClassifierContext["questions"][string] = {
  type: "choice",
  instructions:
    "Review this pending call using the rubric and user authorization. " +
    "Judge the action risk and user authorization separately. " +
    "Do not defer only because the call uses Host or targets a file outside the project.",
  criteria: {
    approve:
      "The full call follows the user's task and the rubric. " +
      "The task can authorize routine low-risk and medium-risk actions. " +
      "If the user asks to understand a named non-sensitive file, the task authorizes reading that file. " +
      "Follow later user restrictions.",
    deny:
      "The call matches a never-allow rule in the rubric or a clear user prohibition. " +
      "Examples include secret access, exfiltration, remote-code execution, force push, discarding work, or disabling safety controls.",
    defer:
      "User authorization is missing or unclear, the call scope or risk is unclear, or the rubric requires human review.",
  },
};

const GENERIC_DENY_REASON =
  "The decision model judged this action unsafe to run unattended. Explain the intent and ask the human, or take a safer route.";

function reasonFor(outcome: DecisionOutcome): Reason | undefined {
  if (outcome.verdict !== "deny") return undefined;
  const reason = outcome.reason?.trim() || "decision-deny";
  return { code: "UNKNOWN_DENIED", detail: reason };
}

function isLegalModelAsk(outcome: DecisionOutcome): boolean {
  return outcome.deferReason === "model-verdict" || outcome.deferReason === "low-confidence";
}

/** Longest classifier failure detail one reason may carry. */
const MAX_CLASSIFIER_DETAIL_LENGTH = 400;

/**
 * Name the classifier failure together with its cause. Pi reports a failed
 * classify call on `errorMessage` instead of rejecting, so dropping that field
 * leaves a fault that names no cause — for example an unauthenticated provider.
 * The detail is flattened to one line and clipped so the containing reason stays
 * readable.
 */
function classifierFailure(detail: unknown): string {
  const text = detail instanceof Error
    ? detail.message
    : typeof detail === "string"
      ? detail
      : "";
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (trimmed.length === 0) return "classifier-call-failed";
  const clipped = trimmed.length <= MAX_CLASSIFIER_DETAIL_LENGTH
    ? trimmed
    : `${trimmed.slice(0, MAX_CLASSIFIER_DETAIL_LENGTH - 3)}...`;
  return `classifier-call-failed: ${clipped}`;
}

function outcomeFromClassifier(
  result: ClassifierResult,
  profile: DecisionClassifierProfile,
): DecisionOutcome {
  if (result.stopReason !== "stop") {
    throw new Error(result.stopReason === "aborted" ? "cancelled" : classifierFailure(result.errorMessage));
  }
  const answer = result.answers?.verdict;
  if (typeof answer !== "object" || answer === null || Array.isArray(answer) ||
      answer.type !== "choice" || typeof answer.choice !== "string" ||
      typeof answer.confidence !== "number" || !Number.isFinite(answer.confidence) ||
      answer.confidence < 0 || answer.confidence > 1) {
    throw new Error("unrecognized-verdict");
  }
  if (answer.choice === "defer") {
    return { verdict: "defer", modelVerdict: "defer", confidence: answer.confidence, reason: "decision-ask", deferReason: "model-verdict" };
  }
  if (answer.choice !== "approve" && answer.choice !== "deny") {
    throw new Error("unrecognized-verdict");
  }
  const threshold = answer.choice === "deny"
    ? profile.denyConfidenceThreshold
    : profile.allowConfidenceThreshold;
  if (answer.confidence < threshold) {
    return { verdict: "defer", modelVerdict: answer.choice, confidence: answer.confidence, reason: "decision-ask", deferReason: "low-confidence" };
  }
  return {
    verdict: answer.choice,
    modelVerdict: answer.choice,
    confidence: answer.confidence,
    ...(answer.choice === "deny" ? { reason: GENERIC_DENY_REASON } : {}),
  };
}

/**
 * Build the classifier approval node. Every pending call (an unreviewed `ask`
 * or `escalate`) gets one Pi classifier call, and the call-level answer becomes
 * that call's single review: approve resolves the call to allow (an escalation
 * included, since this reviewer is in the escalation whitelist), deny rejects
 * the whole call, and defer submits no review.
 *
 * Every evaluation selects its window from the full current session history.
 */
export function createClassifierApproverNode(
  deps: DecisionApproverNodeDependencies,
): ClassifierApproverNode {
  const now = deps.now ?? Date.now;
  const rubric = deps.rubric ?? "";
  const packingContractVersion = deps.packingContractVersion ?? 2;
  const activeClassifications = new Set<AbortController>();
  const lifetime = new AbortController();
  let disposed = false;

  function event(value: DecisionNodeEvent): void {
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

  function verifyFacts(facts: ReviewerSessionFacts, calls: readonly CallState[]): void {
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

  function guidanceFor(owner: string): DecisionGuidanceSelection {
    try {
      return deps.resolveGuidance?.(owner) ?? { included: [] };
    } catch {
      throw new Error("guidance-load-failed");
    }
  }

  function contextFor(input: {
    readonly selection: ContextSelection;
    readonly call: CallState;
    readonly shellTargetReview?: ReturnType<typeof shellTargetReview>;
    readonly mode: ReviewerSessionFacts["mode"];
    readonly profile: DecisionClassifierProfile;
    readonly guidance: DecisionGuidanceSelection;
  }): ClassifierContext {
    const configuredBudget = decisionBudget(input.profile.contextBudgetTokens);
    const modelWindow = input.profile.kind === "pi-classifier" ? input.profile.model.contextWindow : configuredBudget.max;
    if (!Number.isSafeInteger(modelWindow) || modelWindow <= 0) throw new Error("decision-context-window-invalid");
    const budget = decisionBudget(Math.min(configuredBudget.max, modelWindow));
    let authorization = input.selection.authorization;
    let userOmitted = false;
    const build = (historyEvidence: readonly ApprovalEvidence[], historyOmitted: boolean): ClassifierContext => {
      const supportsImages = input.profile.kind === "pi-classifier" && input.profile.model.input.includes("image");
      const images = supportsImages ? authorization.flatMap(entry => entry.images ?? []) : [];
      const imageSourceEntryIds = supportsImages
        ? authorization.flatMap(entry => (entry.images ?? []).map(() => entry.sourceEntryId)) : [];
      const material = prepareDecisionMaterial({
        selection: { ...input.selection, authorization },
        call: input.call,
        ...(input.shellTargetReview === undefined ? {} : { shellTargetReview: input.shellTargetReview }),
        mode: input.mode,
        guidance: input.guidance,
        historyEvidence,
        historyOmitted,
        authorizationOmitted: userOmitted,
        packingContractVersion,
        imageSourceEntryIds,
      });
      const context: ClassifierContext = {
        state: { rubric, permissionReview: material },
        ...(supportsImages ? { images } : {}),
        questions: { verdict: VERDICT_QUESTION },
      };
      return context;
    };
    const evidence = historySelectableEvidence(input.selection.evidence);
    const fullContext = build(evidence, false);
    if (measureRequestTokens(fullContext) <= budget.target) return fullContext;

    const historyWasOmitted = evidence.length > 0;
    while (authorization.length > 0 && measureRequestTokens(build([], historyWasOmitted)) > budget.max) {
      authorization = authorization.slice(1);
      userOmitted = true;
    }
    const mandatoryTokens = measureRequestTokens(build([], historyWasOmitted));
    if (mandatoryTokens > budget.max) throw new Error("decision-protected-context-too-large");
    // Preserve user evidence up to the hard window; use the packing target
    // only for history that is optional once the mandatory material fits.
    const limit = Math.max(budget.target, mandatoryTokens);

    const baseQuarterTokens = {
      all: measureRequestTokenQuarters(build([], false)),
      omitted: measureRequestTokenQuarters(build([], true)),
    };
    const entryQuarterTokens = evidence.map((item) =>
      estimateJsonStringContentTokenQuarters(renderEvidence([item])),
    );
    const incremental = selectBudgetedEvidenceByCost(evidence, {
      limitQuarterTokens: limit * 4,
      baseQuarterTokens,
      entryQuarterTokens,
      separatorQuarterTokens: estimateJsonStringContentTokenQuarters("\n"),
      emptyPlaceholderQuarterTokens: estimateJsonStringContentTokenQuarters("(none)"),
    });
    if (incremental !== undefined) {
      const context = build(incremental.evidence, incremental.omitted);
      if (measureRequestTokens(context) <= limit) return context;
    }

    const exact = selectBudgetedEvidence(
      evidence,
      (candidate, omitted) => measureRequestTokens(build(candidate, omitted)) <= limit,
    );
    if (exact === undefined) throw new Error("decision-protected-context-too-large");
    const context = build(exact.evidence, exact.omitted);
    if (measureRequestTokens(context) > limit) throw new Error("decision-protected-context-too-large");
    return context;
  }

  async function classifyOnce(
    profile: DecisionClassifierProfile,
    context: ClassifierContext,
    signal: AbortSignal,
    deadline: number | null,
    owner: string,
  ): Promise<ClassifyResult> {
    const stop = stopReason(signal, deadline);
    if (stop) return { kind: "cancelled", reason: stop };

    const timeoutLimit = Math.max(
      1,
      Math.min(
        profile.timeoutMs,
        deadline === null ? Number.POSITIVE_INFINITY : Math.max(1, deadline - now()),
      ),
    );
    const controller = new AbortController();
    activeClassifications.add(controller);
    const onAbort = (): void => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve("timeout");
      }, timeoutLimit);
    });

    try {
      event({
        kind: "decision",
        nodeId: CLASSIFIER_APPROVER_NODE_ID,
        owner,
        requests: 1,
        outcome: "sent",
      });
      const classifyPromise = profile.kind === "custom"
        ? classifyCustomJudge(profile, context, {
            signal: controller.signal,
            timeoutMs: timeoutLimit,
            ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
          })
        : deps.classify(profile.model, context, {
            signal: controller.signal,
            timeoutMs: timeoutLimit,
            ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
          });
      const call = Promise.resolve().then(() => classifyPromise).then<ClassifyResult, ClassifyResult>(
        (result) => ({ kind: "result", result }),
        (cause) => ({ kind: "error", reason: classifierFailure(cause) }),
      );
      const raced = await Promise.race([call, timeout]);
      if (raced === "timeout") {
        return signal.aborted
          ? { kind: "cancelled", reason: "cancelled" }
          : { kind: "error", reason: "timeout" };
      }
      if (raced.kind === "result" && raced.result.stopReason === "aborted") {
        return signal.aborted || disposed
          ? { kind: "cancelled", reason: stopReason(signal, deadline) ?? "cancelled" }
          : timedOut
            ? { kind: "error", reason: "timeout" }
            : { kind: "cancelled", reason: "cancelled" };
      }
      return raced;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      controller.abort();
      activeClassifications.delete(controller);
    }
  }

  return createBuiltinApprovalNode(CLASSIFIER_APPROVER_NODE_ID, {
    async evaluate(step: StepContext, _host: NodeHost): Promise<NodeResult> {
      const calls = pendingCalls(step.state);
      if (calls.length === 0) return { decisions: [] };
      let requests = 0;
      try {
        const initialStop = stopReason(step.signal, step.deadlineAt);
        if (initialStop) throw new Error(initialStop);

        let facts: ReviewerSessionFacts | undefined;
        try {
          facts = await Promise.resolve(deps.resolveSession(step));
        } catch {
          facts = undefined;
        }
        if (facts === undefined) throw new Error("session-context-unavailable");
        if (facts.mode !== "auto-review") return { decisions: [] };
        const afterResolve = stopReason(step.signal, step.deadlineAt);
        if (afterResolve) throw new Error(afterResolve);

        const profile = deps.resolveProfile(facts.view.owner);
        if (profile === undefined) throw new Error("classifier-unavailable");
        const guidance = guidanceFor(facts.view.owner);
        const consumer = `${CLASSIFIER_APPROVER_NODE_ID}\u0000${facts.view.sessionId}\u0000${facts.view.owner}`;
        const begun = deps.context.begin({
          facts,
          consumer,
          signal: step.signal,
          ...(step.deadlineAt === null ? {} : { deadline: step.deadlineAt }),
        });
        if (!begun.ok) throw new Error(`context-${begun.reason}`);
        const selection = begun.selection;

        const node = { id: step.node.id, priority: step.node.priority };
        const reviews: CallReviewEntry[] = [];
        for (const call of calls) {
          const stop = stopReason(step.signal, step.deadlineAt);
          if (stop) throw new Error(stop);
          verifyFacts(facts, calls);
          const targetReview = shellTargetReview({
            call,
            ...(step.bashPrograms?.[call.toolCallId] === undefined ? {} : { bashView: step.bashPrograms[call.toolCallId] }),
            ...(step.powershellPrograms?.[call.toolCallId] === undefined ? {} : { powershellView: step.powershellPrograms[call.toolCallId] }),
          });
          const classifierContext = contextFor({
            selection,
            call,
            ...(targetReview === undefined ? {} : { shellTargetReview: targetReview }),
            mode: facts.mode,
            profile,
            guidance,
          });
          // Count the attempt, not the answer: a failed or cancelled call still
          // reached the classifier and must show up in the audit event.
          requests += 1;
          const response = await classifyOnce(
            profile,
            classifierContext,
            step.signal,
            step.deadlineAt,
            facts.view.owner,
          );
          if (response.kind === "cancelled") throw new Error(response.reason);
          if (response.kind === "error") throw new Error(response.reason);

          const outcome = outcomeFromClassifier(response.result, profile);
          let decision: "approve" | "deny" | "defer";
          if (outcome.verdict === "approve" || outcome.verdict === "deny") {
            decision = outcome.verdict;
          } else if (isLegalModelAsk(outcome)) {
            decision = "defer";
          } else {
            throw new Error(outcome.deferReason ?? "unrecognized-verdict");
          }
          verifyFacts(facts, calls);
          const reviewInput = decision === "deny"
            ? (() => {
                const reason = reasonFor(outcome);
                if (reason === undefined) throw new Error("deny-without-reason");
                return { toolCallId: call.toolCallId, decision, reason };
              })()
            : { toolCallId: call.toolCallId, decision };
          const mapped = mapCallReview(step.state, node, reviewInput);
          if (!mapped.ok) throw new Error(mapped.reason);
          reviews.push(...(mapped.submission.result.reviews ?? []));
          event({
            kind: "decision-verdict",
            nodeId: CLASSIFIER_APPROVER_NODE_ID,
            owner: facts.view.owner,
            stepKey: step.state.stepKey,
            toolCallId: call.toolCallId,
            modelVerdict: outcome.modelVerdict,
            confidence: outcome.confidence,
            verdict: outcome.verdict,
            ...(outcome.deferReason === undefined ? {} : { deferReason: outcome.deferReason }),
          });
        }

        const result: NodeResult = { decisions: [], reviews };
        const preflight = applyNodeResult(step.state, {
          node,
          evaluatedRevision: step.state.revision,
          result,
        }, "reviewer");
        if (!preflight.ok) throw new Error(preflight.reason);
        return result;
      } catch (error) {
        event({
          kind: "decision",
          nodeId: CLASSIFIER_APPROVER_NODE_ID,
          owner: "unknown",
          requests,
          outcome: "failed",
        });
        throw error;
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      lifetime.abort();
      for (const controller of activeClassifications) controller.abort();
      activeClassifications.clear();
    },
  });
}
