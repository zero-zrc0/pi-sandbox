/**
 * Publication factory.
 *
 * One reload publishes one generation: it compiles the judgment inputs and the
 * node list from the same configuration candidate, then hands the host a frozen
 * publication. The approval side reads every judgment field from that object, so
 * a failed reload keeps serving the previous generation instead of falling back
 * to a live configuration.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getActiveAgentName } from "./active-agent";
import { assembleModelNodes, captureModelRegistry, type ApproverConfig } from "./model-nodes";
import { notify } from "./permission-ui";
import { reviewerThinking } from "./reviewer-thinking";
import type { SessionRuntime } from "./session/runtime";
import type {
  PermissionPublication,
  PublicationFactoryInput,
  PublicationFactoryPort,
} from "./extension-ports";
import type { PreparedApprovalNodePublication } from "#approve-chain/services/node-loader/manager";
import { createLlmApproverNode } from "#approve-chain/nodes/llm-approver";
import { createClassifierApproverNode } from "#approve-chain/nodes/classifier-approver";
import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import { isReviewDebugEnabled } from "../review-debug";
import { boundedDebugPayload } from "../review-debug";
import { compileJudgmentInputs } from "#config/judgment-inputs";
import type { ApprovalChainConfigOwner, ApprovalChainConfigSnapshot } from "#config/owner";
import { canonicalJson } from "#approve-chain/services/policy/project-rules/types";
import type { PolicyLoaderView } from "#config/policy-loader";


export interface PublicationFactoryDeps {
  /** The session runtime of this context, created on first use. */
  readonly resolveRuntime: (ctx: ExtensionContext) => SessionRuntime;
  readonly agentDir: string;
  readonly reviewDebug: (event: Record<string, unknown>) => void;
  readonly isReviewDebugEnabledForSession: (sessionId: string) => boolean;
}

/** Assign a new revision when the effective policy for a session changes. */
export function createPolicyIntentRevision(): (runtime: object, view: PolicyLoaderView) => number {
  const revisions = new WeakMap<object, { readonly policy: string; readonly revision: number }>();
  return (runtime, view) => {
    const policy = canonicalJson({ scopes: view.scopes, mcpServerNames: view.mcpServerNames });
    const previous = revisions.get(runtime);
    if (previous?.policy === policy) return previous.revision;
    const revision = (previous?.revision ?? 0) + 1;
    revisions.set(runtime, { policy, revision });
    return revision;
  };
}

export function createPublicationFactory(deps: PublicationFactoryDeps): PublicationFactoryPort {
  const runtimeFor = (ctx: ExtensionContext): SessionRuntime => deps.resolveRuntime(ctx);
  const intentRevision = createPolicyIntentRevision();
function modelApprover(config: ReturnType<ApprovalChainConfigOwner["snapshot"]>["config"]["approver"]): ApproverConfig {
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
  const reviewDebug = deps.reviewDebug;

  const publications: PublicationFactoryPort = {
    prepareReload(ctx: ExtensionContext, sessionId: string) {
      const candidate = runtimeFor(ctx).owner.prepareReload({ sessionId });
      return { configuration: candidate.snapshot, commit: () => candidate.commit() };
    },
    didReload(ctx: ExtensionContext) {
      const runtime = runtimeFor(ctx);
      runtime.reportConfig.report();
      runtime.reportPolicy.report(getActiveAgentName(ctx) ?? "");
    },
    async publish(input: PublicationFactoryInput): Promise<PermissionPublication> {
      const runtime = runtimeFor(input.ctx);
      const snapshot = input.configuration as ApprovalChainConfigSnapshot | undefined ??
        runtime.owner.snapshot({ sessionId: runtime.id });
      if (snapshot.source === "invalid") throw new Error("approval configuration is invalid");
      const debugEnabled = isReviewDebugEnabled(snapshot.nodeConfig.nodes);
      const agent = getActiveAgentName(input.ctx);
      const policy = runtime.policyLoader.load(agent);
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
        generation: input.generation,
        effectiveNodes: snapshot.nodeConfig.nodes,
        approver: modelApprover(snapshot.config.approver),
        registry: modelRegistry,
        context: input.session.context,
        resolveSession: input.session.resolveSession,
        verifyFacts: input.session.verifyFacts,
        ...(snapshot.config.learning.enabled && input.session.learning !== undefined ? { learning: input.session.learning } : {}),
        ...(snapshot.config.learning.enabled && input.session.projectRules !== undefined ? { projectRules: input.session.projectRules } : {}),
        complete: async (model, context, options) => {
          const reasoning = reviewerThinking(model);
          const startedAt = new Date().toISOString();
          const started = Date.now();
          if (debugEnabled) reviewDebug({ event: "review_request", sessionId: runtime.id,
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
          if (debugEnabled) reviewDebug({ event: "model_usage", sessionId: runtime.id,
            provider: model.provider, model: model.id, thinking: reasoning ?? "off", usage,
            cacheHitRate: inputTokens > 0 ? usage.cacheRead / inputTokens : null });
          if (debugEnabled) reviewDebug({ event: "review_response", sessionId: runtime.id,
            node: "builtin/llm-approver", kind: "completion",
            provider: model.provider, modelId: model.id, startedAt,
            endedAt: new Date().toISOString(), durationMs: Date.now() - started,
            stopReason: reply.stopReason, response: boundedDebugPayload(reply) });
          return reply;
        },
        classify: async (model, context, options) => {
          const startedAt = new Date().toISOString();
          const started = Date.now();
          if (debugEnabled) reviewDebug({ event: "review_request", sessionId: runtime.id,
            node: "builtin/classifier-approver", kind: "classifier",
            provider: model.provider, modelId: model.id, startedAt,
            request: boundedDebugPayload({
              provider: model.provider,
              modelId: model.id,
              context,
            }) });
          const result = await input.ctx.modelRegistry.classify(model, context, options);
          if (debugEnabled) reviewDebug({ event: "review_response", sessionId: runtime.id,
            node: "builtin/classifier-approver", kind: "classifier",
            provider: model.provider, modelId: model.id, startedAt,
            endedAt: new Date().toISOString(), durationMs: Date.now() - started,
            stopReason: result.stopReason, response: boundedDebugPayload(result) });
          return result;
        },
        onEvent: (event) => {
          if (!debugEnabled) return;
          if (event.kind === "decision") {
            reviewDebug({ event: "decision_request", sessionId: runtime.id, generation: event.generation,
              requests: event.requests, outcome: event.outcome, pendingCalls: event.pendingCalls,
              budgetTokens: event.budgetTokens, windowTokens: event.windowTokens, requestTokens: event.requestTokens,
              contextUpdate: event.contextUpdate, trimmed: event.trimmed, historyOmitted: event.historyOmitted,
              supplementaryCount: event.supplementaryCount });
            return;
          }
          if (event.kind === "llm-context") {
            reviewDebug({ event: "llm_context", sessionId: runtime.id, generation: event.generation,
              pendingCalls: event.pendingCalls, budgetTokens: event.budgetTokens, inputTokens: event.inputTokens,
              contextUpdate: event.contextUpdate, trimmed: event.trimmed, historyOmitted: event.historyOmitted,
              supplementaryCount: event.supplementaryCount });
            return;
          }
          if (event.kind === "llm-verdict") {
            reviewDebug({ event: "llm_verdict", sessionId: runtime.id, generation: event.generation,
              step: event.stepKey, toolCallId: event.toolCallId, verdict: event.verdict,
              ...(event.reason === undefined ? {} : { reason: event.reason }) });
            return;
          }
          if (event.kind !== "decision-verdict") return;
          reviewDebug({ event: "decision_verdict", sessionId: runtime.id, generation: event.generation,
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
      let nodeCandidate: PreparedApprovalNodePublication;
      try {
        nodeCandidate = await runtime.nodeHost.prepare({
          plan: {
            effectiveNodes: snapshot.nodeConfig.nodes,
            nodeConfig: snapshot.nodeConfig,
            globalConfigDir: snapshot.paths.globalConfigDir,
            projectConfigDir: snapshot.paths.projectConfigDir,
            projectTrusted: snapshot.projectTrusted,
          },
          permissions: runtime.permissions,
        });
      } catch (error) {
        modelNodes.dispose();
        throw error;
      }
      const loaded = nodeCandidate.publication;
      // Nodes and judgment inputs come from the same candidate, so one published
      // generation answers every later step from this one snapshot.
      let judgmentInputs: ReturnType<typeof compileJudgmentInputs>;
      try {
        judgmentInputs = compileJudgmentInputs({
          configuration: snapshot.config,
          effectiveNodes: loaded.effectiveNodes,
          policy,
          ruleSource: runtime.manager,
          agent,
        });
      } catch (error) {
        modelNodes.dispose();
        await nodeCandidate.dispose();
        throw error;
      }
      let disposed = false;
      let committed = false;
      return {
        generation: input.generation,
        nodes: [...loaded.bindings, ...modelNodes.nodes.map((binding) => {
          const node = binding.node;
          return { ...binding, timeoutMs: snapshot.config.approver.judge?.timeoutMs ?? snapshot.config.approver.timeoutMs,
            node: createBuiltinApprovalNode(node.id, { evaluate: async (step: Parameters<typeof node.evaluate>[0], host: Parameters<typeof node.evaluate>[1]) => {
            const started = Date.now();
            const timeoutMs = snapshot.config.approver.judge?.timeoutMs ?? snapshot.config.approver.timeoutMs;
            const controller = new AbortController();
            const signal = AbortSignal.any([step.signal, controller.signal]);
            let timer: ReturnType<typeof setTimeout> | undefined;
            let timedOut = false;
            if (debugEnabled) reviewDebug({ event: "review_start", sessionId: runtime.id,
              node: node.id, step: step.capture.stepKey, timeoutMs });
            try {
              const timeout = new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  timedOut = true;
                  // Cancel the outstanding completion instead of letting it
                  // run to completion after the review was abandoned.
                  controller.abort();
                  reject(new Error("reviewer-timeout"));
                }, timeoutMs);
              });
              const result = await Promise.race([node.evaluate({ ...step, signal }, host), timeout]);
              if (debugEnabled) reviewDebug({ event: "review_end", sessionId: runtime.id,
                node: node.id, step: step.capture.stepKey, durationMs: Date.now() - started,
                decisionCount: result.decisions.length, reviewCount: result.reviews?.length ?? 0 });
              return result;
            } catch (error) {
              // The chain enforces the same budget on the node signal, so its
              // abort can reject the node before the timer above fires; name
              // the timeout in both cases so the log states why it failed.
              const chainTimeout = step.signal.aborted &&
                step.signal.reason instanceof Error && step.signal.reason.message === "timeout";
              const failure = timedOut || chainTimeout ? new Error("reviewer-timeout") : error;
              if (debugEnabled) reviewDebug({ event: "review_error", sessionId: runtime.id,
                node: node.id, step: step.capture.stepKey, durationMs: Date.now() - started,
                errorName: failure instanceof Error ? failure.name : "unknown",
                errorMessage: failure instanceof Error ? failure.message.slice(0, 1_000) : String(failure).slice(0, 1_000) });
              throw failure;
            } finally {
              if (timer !== undefined) clearTimeout(timer);
            }
          } }) };
        })],
        judgmentInputs,
        mode: snapshot.config.mode,
        rulesRevision: snapshot.revision,
        intentRevision: intentRevision(runtime, policy),
        learningEnabled: snapshot.config.learning.enabled,
        ...(learningModel === undefined ? {} : { learningModel }),
        commit() {
          committed = nodeCandidate.commit();
          return committed;
        },
        async dispose() {
          if (disposed) return;
          disposed = true;
          modelNodes.dispose();
          const warnings = committed
            ? await runtime.nodeHost.retire(loaded.generation)
            : await nodeCandidate.dispose();
          for (const warning of warnings) notify(runtime.ctx, warning.message);
        },
      };
    },
  };


  return publications;
}
