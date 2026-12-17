import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import type { StepContext } from "#approve-chain/runtime/run-step-chain";
import { assembleModelNodes, captureModelRegistry, type ApproverConfig } from "../review/model-nodes";
import { notify } from "../ui/permission-ui";
import { reviewerThinking } from "../review/reviewer-thinking";
import { createLlmApproverNode } from "#approve-chain/nodes/llm-approver";
import { createClassifierApproverNode } from "#approve-chain/nodes/classifier-approver";
import { boundedDebugPayload } from "../../review-debug";
import type { ApprovalChainConfigSnapshot } from "#config/owner";
import type { AuditService } from "../../audit";
import type { PublicationFactoryInput } from "./extension-ports";

function modelApprover(config: ApprovalChainConfigSnapshot["config"]["approver"]): ApproverConfig {
  const judge = config.judge;
  return {
    provider: config.provider,
    modelId: config.model,
    instructions: config.instructions,
    timeoutMs: config.timeoutMs,
    decisionContextAcquisition: config.decisionContextAcquisition,
    ...(judge === undefined
      ? {}
      : judge.type === "custom"
        ? {
            judge: {
              kind: "custom" as const,
              url: judge.url,
              modelId: judge.model,
              apiKey: judge.apiKey,
              ...(judge.sendModel === undefined ? {} : { sendModel: judge.sendModel }),
              timeoutMs: judge.timeoutMs,
              contextBudgetTokens: judge.contextBudgetTokens,
              allowConfidenceThreshold: judge.allowThreshold,
              denyConfidenceThreshold: judge.denyThreshold,
            },
          }
        : judge.type === "pi-classifier"
          ? {
              judge: {
                kind: "pi-classifier" as const,
                provider: judge.provider,
                modelId: judge.model,
                timeoutMs: judge.timeoutMs,
                contextBudgetTokens: judge.contextBudgetTokens,
                allowConfidenceThreshold: judge.allowThreshold,
                denyConfidenceThreshold: judge.denyThreshold,
              },
            }
          : {
              judge: {
                kind: "pi-model" as const,
                provider: judge.provider,
                modelId: judge.model,
                timeoutMs: judge.timeoutMs,
              },
            }),
  };
}

export function prepareModelNodes(input: PublicationFactoryInput, snapshot: ApprovalChainConfigSnapshot, audit: AuditService, debugEnabled: boolean) {
  const { sessionId } = input.session;
  const reviewDebug = audit.debug;
  const configuredJudge = snapshot.config.approver.judge;
  const modelPair = configuredJudge?.type === "pi-model" && configuredJudge.provider && configuredJudge.model
    ? { provider: configuredJudge.provider, id: configuredJudge.model }
    : snapshot.config.approver.provider && snapshot.config.approver.model
      ? { provider: snapshot.config.approver.provider, id: snapshot.config.approver.model }
      : input.model === undefined ? undefined : { provider: input.model.provider, id: input.model.id };
  const classifierPair = configuredJudge?.type === "pi-classifier"
    ? { provider: configuredJudge.provider, modelId: configuredJudge.model } : undefined;
  const modelRegistry = captureModelRegistry({
    find: (provider, modelId) => input.ctx.modelRegistry.find(provider, modelId),
    findClassifier: (provider, modelId) => input.ctx.modelRegistry.findOfType("classifier", provider, modelId),
  }, modelPair === undefined ? undefined : { provider: modelPair.provider, modelId: modelPair.id }, classifierPair);
  const learningModel = !snapshot.config.learning.enabled || modelPair === undefined
    ? undefined : modelRegistry.find(modelPair.provider, modelPair.id);
  const modelNodes = assembleModelNodes({

    effectiveNodes: snapshot.nodeConfig.nodes,
    approver: modelApprover(snapshot.config.approver),
    registry: modelRegistry,
    context: input.session.context,
    evidence: input.session.evidence,
    ...(snapshot.config.learning.enabled && input.session.learning !== undefined ? { learning: input.session.learning } : {}),
    ...(snapshot.config.learning.enabled && input.session.projectRules !== undefined ? { projectRules: input.session.projectRules } : {}),
    complete: async (model, context, options) => {
      const reasoning = reviewerThinking(model);
      const startedAt = new Date().toISOString();
      const started = Date.now();
      if (debugEnabled) reviewDebug({ event: "review_request", sessionId,
        node: "builtin/llm-approver", kind: "completion",
        provider: model.provider, modelId: model.id, thinking: reasoning ?? "off",
        startedAt, request: boundedDebugPayload({
          provider: model.provider,
          modelId: model.id,
          thinking: reasoning ?? "off",
          ...(options?.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
          context,
        }) });
      const reply = await input.ctx.modelRegistry.streamSimple(model, context, {
        ...options,
        ...(reasoning === undefined ? {} : { reasoning }),
      }).result();
      const usage = reply.usage;
      const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
      if (debugEnabled) reviewDebug({ event: "model_usage", sessionId,
        provider: model.provider, model: model.id, thinking: reasoning ?? "off", usage,
        cacheHitRate: inputTokens > 0 ? usage.cacheRead / inputTokens : null });
      if (debugEnabled) reviewDebug({ event: "review_response", sessionId,
        node: "builtin/llm-approver", kind: "completion",
        provider: model.provider, modelId: model.id, startedAt,
        endedAt: new Date().toISOString(), durationMs: Date.now() - started,
        stopReason: reply.stopReason, response: boundedDebugPayload(reply) });
      return reply;
    },
    classify: async (model, context, options) => {
      const startedAt = new Date().toISOString();
      const started = Date.now();
      if (debugEnabled) reviewDebug({ event: "review_request", sessionId,
        node: "builtin/classifier-approver", kind: "classifier",
        provider: model.provider, modelId: model.id, startedAt,
        request: boundedDebugPayload({
          provider: model.provider,
          modelId: model.id,
          context,
        }) });
      const result = await input.ctx.modelRegistry.classify(model, context, options);
      if (debugEnabled) reviewDebug({ event: "review_response", sessionId,
        node: "builtin/classifier-approver", kind: "classifier",
        provider: model.provider, modelId: model.id, startedAt,
        endedAt: new Date().toISOString(), durationMs: Date.now() - started,
        stopReason: result.stopReason, response: boundedDebugPayload(result) });
      return result;
    },
    onEvent: (event) => {
      if (!debugEnabled) return;
      if (event.kind === "decision") {
        reviewDebug({ event: "decision_request", sessionId,
          requests: event.requests, outcome: event.outcome, pendingCalls: event.pendingCalls,
          budgetTokens: event.budgetTokens, windowTokens: event.windowTokens, requestTokens: event.requestTokens,
          contextUpdate: event.contextUpdate, trimmed: event.trimmed, historyOmitted: event.historyOmitted,
          supplementaryCount: event.supplementaryCount });
        return;
      }
      if (event.kind === "llm-context") {
        reviewDebug({ event: "llm_context", sessionId,
          pendingCalls: event.pendingCalls, budgetTokens: event.budgetTokens, inputTokens: event.inputTokens,
          contextUpdate: event.contextUpdate, trimmed: event.trimmed, historyOmitted: event.historyOmitted,
          supplementaryCount: event.supplementaryCount });
        return;
      }
      if (event.kind === "llm-verdict") {
        reviewDebug({ event: "llm_verdict", sessionId,
          step: event.stepKey, toolCallId: event.toolCallId, verdict: event.verdict,
          ...(event.reason === undefined ? {} : { reason: event.reason }) });
        return;
      }
      if (event.kind !== "decision-verdict") return;
      reviewDebug({ event: "decision_verdict", sessionId,
        step: event.stepKey, toolCallId: event.toolCallId, modelVerdict: event.modelVerdict,
        confidence: event.confidence, verdict: event.verdict, reason: event.reason,
        reasonConfidence: event.reasonConfidence, reasonConflict: event.reasonConflict,
        ...(event.deferReason === undefined ? {} : { deferReason: event.deferReason }) });
    },
    now: Date.now,
    createLlmNode: createLlmApproverNode,
    createClassifierNode: createClassifierApproverNode,
    ...(input.model === undefined
      ? {}
      : { currentModel: { provider: input.model.provider, modelId: input.model.id } }),
  });
  // A classifier judge is authenticated per request, and Pi reports a
  // missing credential as a failed classifier result instead of rejecting.
  // Without this check the misconfiguration would only surface as an opaque
  // fault on every automatic review.
  const judge = snapshot.config.approver.judge;
  if (judge?.type === "pi-classifier") {
    let configured = true;
    try {
      configured = input.ctx.modelRegistry.getProviderAuthStatus(judge.provider).configured;
    } catch {
      configured = true;
    }
    if (!configured) {
      notify(input.ctx, `The decision judge ${judge.provider}/${judge.model} has no configured credentials, so every automatic review fails. Run \`pi auth login ${judge.provider}\`, or choose a judge whose provider is authenticated.`, "warning");
    }
  }
  const timeoutMs = snapshot.config.approver.judge?.timeoutMs ?? snapshot.config.approver.timeoutMs;
  const nodes = modelNodes.nodes.map(binding => {
    const { node } = binding;
    const wrapped = createBuiltinApprovalNode(node.id, {
      evaluate: async (step: StepContext, host: Parameters<typeof node.evaluate>[1]) => {
        const started = Date.now();
        if (debugEnabled) reviewDebug({ event: "review_start", sessionId,
          node: node.id, step: step.state.stepKey, timeoutMs });
        try {
          const result = await node.evaluate({ ...step, ...step.state }, host);
          if (debugEnabled) reviewDebug({ event: "review_end", sessionId,
            node: node.id, step: step.state.stepKey, durationMs: Date.now() - started,
            decisionCount: result.decisions.length, reviewCount: result.reviews?.length ?? 0 });
          return result;
        } catch (error) {
          // The chain enforces the same budget on the node signal, so its
          // abort can reject the node before the timer above fires; name
          // the timeout in both cases so the log states why it failed.
          const chainTimeout = step.signal.aborted &&
            step.signal.reason instanceof Error && step.signal.reason.message === "timeout";
          const failure = chainTimeout ? new Error("reviewer-timeout") : error;
          if (debugEnabled) reviewDebug({ event: "review_error", sessionId,
            node: node.id, step: step.state.stepKey, durationMs: Date.now() - started,
            errorName: failure instanceof Error ? failure.name : "unknown",
            errorMessage: failure instanceof Error ? failure.message.slice(0, 1_000) : String(failure).slice(0, 1_000) });
          throw failure;
        }
      },
    });
    return { ...binding, timeoutMs, node: wrapped };
  });
  return { nodes, learningModel, dispose: () => modelNodes.dispose() };
}
