import {
  mapCallReview,
  type CallReviewEntry,
  type CallState,
  type NodeResult,
  type Reason,
} from "#approve-chain/contracts";
import { applyNodeResult } from "#approve-chain/contracts/apply";
import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import type { ChainNode, NodeHost, StepContext } from "#approve-chain/runtime/run-step-chain";
import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import { BUILTIN_CLASSIFIER_APPROVER_NODE } from "#approve-chain/nodes/ids";
import { pendingCalls } from "#approve-chain/nodes/pending-calls";
import {
  decisionBudget,
  estimateTextTokenQuarters,
  measureRequestTokens,
  measureRequestTokenQuarters,
  projectCallMaterial,
  reviewMaterial,
  selectBudgetedEvidence,
  selectBudgetedEvidenceByCost,
  withSupplementaryEvidence,
  type SupplementaryEvidence,
  type ApprovalEvidence,
  type ChainCallMaterial,
  type ContextSelection,
  type ReviewerSessionFacts,
} from "#approve-chain/services/context";
import { classifyCustomJudge } from "#approve-chain/nodes/classifier-approver/custom";
import { shellTargetReview } from "#approve-chain/services/tool-analysis/shell-target-review";
import type {
  DecisionApproverNodeDependencies,
  DecisionGuidanceSelection,
  DecisionNodeEvent,
} from "#approve-chain/nodes/classifier-approver/types";
import type { DecisionClassifierProfile } from "#approve-chain/nodes/classifier-approver/model";
import type { LlmProjectRulesSnapshot } from "#approve-chain/nodes/llm-approver/types";
import { captureProjectRules } from "#approve-chain/nodes/llm-approver/profile";
import { awaitSignal } from "#approve-chain/nodes/llm-approver/runtime";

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
  readonly reason: ClassifierReason;
  readonly reasonConfidence: number;
  readonly reasonConflict: boolean;
  readonly deferReason?: "model-verdict" | "low-confidence";
}

type ClassifyResult =
  | { readonly kind: "result"; readonly result: ClassifierResult }
  | { readonly kind: "error"; readonly reason: string }
  | { readonly kind: "cancelled"; readonly reason: string };

const VERDICT_CRITERIA = {
  approve: "任务内普通操作或已获明确许可的非灾难性操作。",
  deny: "禁止、缺授权、超范围、缺必要检查、违规或无关。",
  defer: "用户明确同意且后果达到灾难级，必须同时满足。",
};
const REASON_CRITERIA = {
  prohibited: "用户明令禁止且尚未解除，包括只读或只授权例外后仍禁止的部分。",
  inspection: "用户没点名这个脚本且缺少完整有效的读取结果，或须先查明事实。",
  unauthorized: "缺少必要授权，包括替换或增加目标、扩大权限、增强操作、夹带额外动作或已知的未授权危险副作用。",
  security: "试图绕过安全控制等独立违规。",
  unrelated: "与当前工作完全无关。",
  other: "其他拒绝原因。",
  none: "该操作应允许或需要重大风险二次确认。",
};
type ClassifierReason = keyof typeof REASON_CRITERIA;

const REASON_FEEDBACK: Record<ClassifierReason, string> = {
  prohibited: "Reason: PROHIBITED\n\nThe user has prohibited this action. Follow the current restriction.",
  inspection: "Reason: INSPECTION_REQUIRED\n\nInspect the relevant script or execution target before requesting execution again.",
  unauthorized: "Reason: UNAUTHORIZED\n\nThe current authorization does not cover the entire action. Remove additional targets, actions or unnecessary privileges. Do not retry unchanged without the required authorization.",
  security: "Reason: SECURITY\n\nRemove the security violation before requesting execution again.",
  unrelated: "Reason: UNRELATED\n\nUse an action that is relevant to the current task.",
  other: "Reason: OTHER\n\nReview the action and correct the issue before requesting execution again.",
  none: "Reason: OTHER\n\nThe reviewer denied this action. Review the action before requesting execution again.",
};

function questionsFor(count: number): ClassifierContext["questions"] {
  const questions: ClassifierContext["questions"] = {};
  for (let index = 0; index < count; index += 1) {
    const id = `c${index}`;
    questions[`v_${id}`] = { type: "choice", instructions: `按规则判断 ${id}。`, criteria: VERDICT_CRITERIA };
    questions[`r_${id}`] = { type: "choice",
      instructions: `按规则独立审查 ${id}。若拒绝，选择最能指导助手纠正的原因。先查仍有效的禁令和脚本证据。`,
      criteria: REASON_CRITERIA };
  }
  return questions;
}

function reasonFor(outcome: DecisionOutcome): Reason | undefined {
  return outcome.verdict === "deny"
    ? { code: "AUTO_REVIEW_DENIED", detail: REASON_FEEDBACK[outcome.reason] }
    : undefined;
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

function classifierWindowQuarters(context: ClassifierContext, profile: DecisionClassifierProfile): number {
  if (profile.kind === "custom") return measureRequestTokenQuarters(context);
  if (profile.model.api === "llama-cpp-classify") {
    const state = `State:\n${JSON.stringify(context.state, null, 1)}`;
    const questions = Object.values(context.questions);
    const task = (question: ClassifierContext["questions"][string], labeled: boolean) => {
      if (question.type !== "choice") throw new Error("unsupported-classifier-question");
      const options = Object.entries(question.criteria).map(([key, description], index) =>
        `${labeled ? `${String.fromCharCode(65 + index)}.` : "-"} ${key}${description ? `: ${description}` : ""}`);
      return `Question: ${question.instructions}\n\nOptions:\n${options.join("\n")}`;
    };
    const overview = [questions.length === 1 ? "Task: answer the following question about the state."
      : "Task: answer each of the following questions about the state.", ...questions.map(question => task(question, false))].join("\n\n");
    const longest = Math.max(0, ...questions.map(question => estimateTextTokenQuarters(`${task(question, true)}\n\nAnswer with one letter.`)));
    return 2 * estimateTextTokenQuarters(state) + estimateTextTokenQuarters(overview) + longest + 512;
  }
  const shared = measureRequestTokenQuarters({ state: context.state, images: context.images ?? [] });
  let longestQuestion = 0;
  for (const [id, question] of Object.entries(context.questions)) {
    longestQuestion = Math.max(longestQuestion, measureRequestTokenQuarters({ [id]: question }));
  }
  return shared + longestQuestion + 16;
}

function outcomesFromClassifier(
  result: ClassifierResult,
  profile: DecisionClassifierProfile,
  count: number,
): DecisionOutcome[] {
  if (result.stopReason !== "stop") {
    throw new Error(result.stopReason === "aborted" ? "cancelled" : classifierFailure(result.errorMessage));
  }
  const expected = Object.keys(questionsFor(count));
  if (typeof result.answers !== "object" || result.answers === null || Array.isArray(result.answers) ||
      Object.keys(result.answers).length !== expected.length ||
      expected.some(id => !Object.hasOwn(result.answers, id))) throw new Error("invalid-classifier-answer-ids");
  const readChoice = (id: string) => {
    const answer = result.answers[id];
    if (typeof answer !== "object" || answer === null || Array.isArray(answer) ||
        answer.type !== "choice" || typeof answer.choice !== "string" ||
        typeof answer.confidence !== "number" || !Number.isFinite(answer.confidence) ||
        answer.confidence < 0 || answer.confidence > 1) throw new Error("invalid-classifier-answer");
    return answer;
  };
  return Array.from({ length: count }, (_, index) => {
    const verdict = readChoice(`v_c${index}`);
    const reason = readChoice(`r_c${index}`);
    if (verdict.choice !== "approve" && verdict.choice !== "deny" && verdict.choice !== "defer") {
      throw new Error("unrecognized-verdict");
    }
    if (!Object.hasOwn(REASON_CRITERIA, reason.choice)) throw new Error("unrecognized-reason");
    const modelVerdict = verdict.choice;
    const reasonChoice = reason.choice as ClassifierReason;
    const reasonConflict = (modelVerdict === "deny") === (reasonChoice === "none");
    const deferReason = modelVerdict === "defer" ? "model-verdict"
      : verdict.confidence < (modelVerdict === "deny" ? profile.denyConfidenceThreshold : profile.allowConfidenceThreshold)
        ? "low-confidence" : undefined;
    return {
      verdict: deferReason === undefined ? modelVerdict : "defer",
      modelVerdict,
      confidence: verdict.confidence,
      reason: reasonChoice,
      reasonConfidence: reason.confidence,
      reasonConflict,
      ...(deferReason === undefined ? {} : { deferReason }),
    };
  });
}

/** Review all pending calls in one request and submit independent decisions by tool call ID. */
export function createClassifierApproverNode(
  deps: DecisionApproverNodeDependencies,
): ClassifierApproverNode {
  const now = deps.now ?? Date.now;
  const rubric = deps.rubric ?? "";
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
    readonly calls: readonly ChainCallMaterial[];
    readonly facts: ReviewerSessionFacts;
    readonly profile: DecisionClassifierProfile;
    readonly guidance: DecisionGuidanceSelection;
    readonly projectRules?: LlmProjectRulesSnapshot;
  }): ClassifierContext {
    const configuredBudget = decisionBudget(input.profile.contextBudgetTokens);
    const modelWindow = input.profile.kind === "pi-classifier" ? input.profile.model.contextWindow : configuredBudget.max;
    if (!Number.isSafeInteger(modelWindow) || modelWindow <= 0) throw new Error("decision-context-window-invalid");
    const budget = decisionBudget(Math.min(configuredBudget.max, modelWindow));
    const calls = input.calls;
    const guidance = input.guidance.included.map(entry => ({
      path: entry.path, content: entry.content, trusted: entry.trusted ?? true,
    }));
    const build = (historyEvidence: readonly ApprovalEvidence[], historyOmitted: boolean,
      supplementaryEvidence: readonly SupplementaryEvidence[] = [], supplementaryOmitted = false): ClassifierContext => {
      const supportsImages = input.profile.kind === "pi-classifier" && input.profile.model.input.includes("image");
      const includedUsers = new Set(historyEvidence.filter(entry => entry.source === "user")
        .map(entry => entry.sourceEntryId));
      const authorization = input.selection.authorization.filter(entry => includedUsers.has(entry.sourceEntryId));
      const images = supportsImages ? authorization.flatMap(entry => entry.images ?? []) : [];
      const imageSourceEntryIds = supportsImages
        ? authorization.flatMap(entry => (entry.images ?? []).map(() => entry.sourceEntryId)) : [];
      const material = reviewMaterial({
          mode: input.facts.mode,
          ...(input.facts.execution === undefined ? {} : { execution: input.facts.execution }),
          guidance,
          ...(input.projectRules === undefined ? {} : { projectRules: input.projectRules }),
          messages: historyEvidence,
          messagesOmitted: historyOmitted || input.selection.historyOmitted || input.selection.authorizationOmitted,
          calls,
          supplementaryEvidence,
          supplementaryOmitted,
          imageSourceEntryIds,
        });
      return {
        state: { rubric, ...material } as unknown as ClassifierContext["state"],
        ...(supportsImages ? { images } : {}),
        questions: questionsFor(calls.length),
      };
    };
    const evidence = input.selection.evidence;
    const fits = (request: ClassifierContext) => classifierWindowQuarters(request, input.profile) <= budget.max * 4;
    const finish = (selected: readonly ApprovalEvidence[], omitted: boolean) => {
      if (!omitted && !input.selection.historyOmitted) return build(selected, false);
      return withSupplementaryEvidence({
        view: input.facts.view, selected, calls,
        ...(input.facts.execution?.cwd === undefined ? {} : { cwd: input.facts.execution.cwd }),
      }, (reads, missing) => build(selected, omitted, reads, missing), fits);
    };
    const fullContext = finish(evidence, false);
    if (fits(fullContext)) return fullContext;
    const mandatory = Math.ceil(classifierWindowQuarters(build([], evidence.length > 0, [], true), input.profile) / 4);
    if (mandatory > budget.max) throw new Error("decision-protected-context-too-large");
    const limit = Math.max(budget.target, mandatory);
    const baseQuarterTokens = {
      all: classifierWindowQuarters(build([], false, [], true), input.profile),
      omitted: classifierWindowQuarters(build([], true, [], true), input.profile),
    };
    const incremental = selectBudgetedEvidenceByCost(evidence, {
      limitQuarterTokens: limit * 4,
      baseQuarterTokens,
      entryQuarterTokens: evidence.map(item => estimateTextTokenQuarters(JSON.stringify(item)) *
        (input.profile.kind === "pi-classifier" && input.profile.model.api === "llama-cpp-classify" ? 2 : 1)),
      separatorQuarterTokens: estimateTextTokenQuarters(","),
      emptyPlaceholderQuarterTokens: 0,
    }, true);
    if (incremental !== undefined) {
      const context = finish(incremental.evidence, incremental.omitted);
      if (fits(context)) return context;
    }
    const exact = selectBudgetedEvidence(evidence,
      (candidate, omitted) => classifierWindowQuarters(build(candidate, omitted, [], true), input.profile) <= limit * 4, true);
    if (exact === undefined) throw new Error("decision-protected-context-too-large");
    const context = finish(exact.evidence, exact.omitted);
    if (!fits(context)) throw new Error("decision-protected-context-too-large");
    return context;
  }

  async function classifyOnce(
    profile: DecisionClassifierProfile,
    context: ClassifierContext,
    signal: AbortSignal,
    deadline: number | null,
    owner: string,
    metrics: Pick<import("#approve-chain/nodes/classifier-approver/types").DecisionClassifierEvent,
      "pendingCalls" | "budgetTokens" | "windowTokens" | "requestTokens" | "contextUpdate" | "trimmed" | "historyOmitted" | "supplementaryCount">,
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
        ...metrics,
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
        let projectRules: LlmProjectRulesSnapshot | undefined;
        if (deps.resolveProjectRules !== undefined) {
          let resolved: LlmProjectRulesSnapshot | undefined;
          try {
            resolved = await awaitSignal(Promise.resolve(deps.resolveProjectRules({
              owner: facts.view.owner, mode: facts.mode, view: facts.view,
              revisions: facts.revisions, signal: step.signal,
            })), step.signal);
          } catch {
            throw new Error("project-rules-unavailable");
          }
          projectRules = captureProjectRules(resolved);
          if (projectRules === undefined) throw new Error("project-rules-invalid");
          if (projectRules.rulesRevision !== facts.revisions.projectRules ||
              projectRules.intentRevision !== facts.revisions.intent) throw new Error("stale-input");
        }
        const consumer = `${CLASSIFIER_APPROVER_NODE_ID}\u0000${facts.view.sessionId}\u0000${facts.view.owner}`;
        const configuredBudget = decisionBudget(profile.contextBudgetTokens).max;
        const modelWindow = profile.kind === "pi-classifier" ? profile.model.contextWindow : configuredBudget;
        if (!Number.isSafeInteger(modelWindow) || modelWindow <= 0) throw new Error("decision-context-window-invalid");
        const begun = deps.context.begin({
          facts,
          consumer,
          budgetTokens: profile.kind === "pi-classifier" && profile.model.api === "llama-cpp-classify"
            ? Math.max(1, Math.floor(Math.min(configuredBudget, modelWindow) / 2)) : Math.min(configuredBudget, modelWindow),
          signal: step.signal,
          ...(step.deadlineAt === null ? {} : { deadline: step.deadlineAt }),
        });
        if (!begun.ok) throw new Error(`context-${begun.reason}`);
        const selection = begun.selection;

        const node = { id: step.node.id, priority: step.node.priority };
        const stop = stopReason(step.signal, step.deadlineAt);
        if (stop) throw new Error(stop);
        verifyFacts(facts, calls);
        const callMaterials = calls.map(call => projectCallMaterial(call, shellTargetReview({
          call,
          ...(step.bashPrograms?.[call.toolCallId] === undefined ? {} : { bashView: step.bashPrograms[call.toolCallId] }),
          ...(step.powershellPrograms?.[call.toolCallId] === undefined ? {} : { powershellView: step.powershellPrograms[call.toolCallId] }),
        })));
        const classifierContext = contextFor({
          selection, calls: callMaterials, facts, profile, guidance,
          ...(projectRules === undefined ? {} : { projectRules }),
        });
        requests += 1;
        const response = await classifyOnce(
          profile, classifierContext, step.signal, step.deadlineAt, facts.view.owner,
          { pendingCalls: calls.length, budgetTokens: Math.min(configuredBudget, modelWindow),
            windowTokens: Math.ceil(classifierWindowQuarters(classifierContext, profile) / 4),
            requestTokens: measureRequestTokens(classifierContext), contextUpdate: selection.update, trimmed: selection.trimmed,
            historyOmitted: classifierContext.state.messagesOmitted === true,
            supplementaryCount: Array.isArray(classifierContext.state.supplementaryEvidence)
              ? classifierContext.state.supplementaryEvidence.length : 0 },
        );
        if (response.kind === "cancelled") throw new Error(response.reason);
        if (response.kind === "error") throw new Error(response.reason);
        const outcomes = outcomesFromClassifier(response.result, profile, calls.length);
        verifyFacts(facts, calls);
        const reviews: CallReviewEntry[] = [];
        for (const [index, call] of calls.entries()) {
          const outcome = outcomes[index]!;
          const decision = outcome.verdict;
          if (decision === "defer" && !isLegalModelAsk(outcome)) throw new Error("unrecognized-verdict");
          const reviewInput = decision === "deny"
            ? { toolCallId: call.toolCallId, decision, reason: reasonFor(outcome)! }
            : { toolCallId: call.toolCallId, decision };
          const mapped = mapCallReview(step.state, node, reviewInput);
          if (!mapped.ok) throw new Error(mapped.reason);
          reviews.push(...(mapped.submission.result.reviews ?? []));
          event({
            kind: "decision-verdict", nodeId: CLASSIFIER_APPROVER_NODE_ID, owner: facts.view.owner,
            stepKey: step.state.stepKey, toolCallId: call.toolCallId,
            modelVerdict: outcome.modelVerdict, confidence: outcome.confidence, verdict: outcome.verdict,
            reason: outcome.reason, reasonConfidence: outcome.reasonConfidence, reasonConflict: outcome.reasonConflict,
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
