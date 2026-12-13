import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ReviewerDeferredLearning } from "#approve-chain/services/context/learning";
import type { DeferredLearningCommitInput, ReviewView } from "#approve-chain/services/context/types";
import { LearningIntentBarrier, type LearningBarrierOutcome } from "#approve-chain/services/policy/project-rules/barrier";
import { LearningCandidateCollector } from "#approve-chain/services/policy/project-rules/candidates";
import { ProjectRuleLearningService, type LearningCommitResult } from "#approve-chain/services/policy/project-rules/learning";
import { ProjectRulesService } from "#approve-chain/services/policy/project-rules/service";
import type { ProjectRulesStore } from "#approve-chain/services/policy/project-rules/storage";
import type { ExactAction, ProjectIdentity, RuleExecutionContext } from "#approve-chain/services/policy/project-rules/types";
import type { LlmProjectRulesSnapshot } from "#approve-chain/nodes/llm-approver/types";
import { freezeJson, type JsonObject } from "../../json";
import type { LearningPort, PermissionPublication } from "../extension-ports";
import { captureProjectRulePolicy } from "./policy";

export interface ProjectRuleLearningOptions {
  readonly identity: ProjectIdentity;
  readonly store: ProjectRulesStore;
  readonly tools: () => ReturnType<ExtensionAPI["getAllTools"]>;
  readonly execution: (ctx: ExtensionContext, toolCallId: string) => RuleExecutionContext;
  readonly judge: (ctx: ExtensionContext, publication: PermissionPublication) => string | undefined;
  /** A reconciliation is evidence only if this host-owned reviewer proves it. */
  readonly reconcile: (input: { readonly ctx: ExtensionContext; readonly view: ReviewView;
    readonly publication: PermissionPublication; readonly signal: AbortSignal; readonly rules: ProjectRulesService }) => Promise<LearningBarrierOutcome>;
}

/** Compose the per-session barrier, exact-rule service and deferred transaction. */
export function createProjectRuleLearning(options: ProjectRuleLearningOptions): LearningPort {
  return {
    create({ sessionId, now }) {
      let reconciliation: { ctx: ExtensionContext; view: ReviewView; publication: PermissionPublication } | undefined;
      const barrier: LearningIntentBarrier = new LearningIntentBarrier({ learningEnabled: () => true, maxLocalRuns: Number.MAX_SAFE_INTEGER,
        run: ({ signal }): Promise<LearningBarrierOutcome> => {
          if (reconciliation === undefined) throw new Error("rule reconciliation has no captured session view");
          return options.reconcile({ ...reconciliation, signal, rules });
        } });
      const collector = new LearningCandidateCollector();
      const rules: ProjectRulesService = new ProjectRulesService({ store: options.store, identity: options.identity, barrier, now: () => new Date(now()) });
      const transaction = new ProjectRuleLearningService({ store: options.store, service: rules, identity: options.identity,
        collector, barrier, now: () => new Date(now()), learningEnabled: () => true, mode: () => "auto-review" });
      const actions = new Map<string, { action: ExactAction; judge: string }>();
      const snapshots = new Map<string, { view: ReviewView; snapshot: LlmProjectRulesSnapshot; calls: Set<string> }>();
      const key = (step: string, call: string) => `${step}\0${call}`;
      const missingAction = (): LearningCommitResult => ({ kind: "failed", durable: false, category: "dependencies-unverified",
        reason: "missing-captured-action", currentIntentValid: false, rejections: [] });
      const commit = async (input: DeferredLearningCommitInput): Promise<LearningCommitResult> => {
        const captured = actions.get(key(input.stepKey, input.toolCallId));
        if (captured === undefined) return missingAction();
        const owner = input.view.owner;
        return transaction.commit({ identity: options.identity, owners: { owner, viewOwner: owner, revisionOwner: owner },
          mode: "auto-review", judge: captured.judge, session: sessionId,
          expectedRevision: input.revisions.projectRules, projectRulesRevision: input.revisions.projectRules,
          intentRevision: input.revisions.intent, viewHistoryRevision: input.view.historyVersion,
          viewCaptureRevision: input.view.captureSeq, dependenciesVerified: true,
          members: [{ requestId: input.toolCallId, action: captured.action, verdict: input.verdict }],
          authorization: input.view.authorization.map(entry => ({ id: entry.sourceEntryId, source: "user", text: entry.text })),
          signal: input.signal ?? new AbortController().signal, deadline: input.deadline ?? now() + 60_000,
          batchId: input.stepKey }, input.attemptId);
      };
      const learning = new ReviewerDeferredLearning({ collector, commit: { commit }, now });
      return {
        model: learning,
        stepRunner: {
          async finalize(input) {
            try { return await learning.finalize(input); }
            finally {
              for (const call of input.calls) actions.delete(key(input.stepKey, call.toolCallId));
              snapshots.delete(input.stepKey);
            }
          },
          discard(callId) {
            learning.discard(callId);
            for (const id of actions.keys()) if (id.endsWith(`\0${callId}`)) actions.delete(id);
            for (const [step, entry] of snapshots) {
              entry.calls.delete(callId);
              if (entry.calls.size === 0) snapshots.delete(step);
            }
          },
        },
        projectRules: {
          snapshot: ({ owner, view, revisions }) => {
            for (const entry of snapshots.values()) {
              if (owner === view.owner && entry.view.owner === owner && entry.view.captureSeq === view.captureSeq &&
                  entry.view.historyVersion === view.historyVersion && entry.snapshot.rulesRevision === revisions.projectRules &&
                  entry.snapshot.intentRevision === revisions.intent) return entry.snapshot;
            }
            return undefined;
          },
        },
        onUserInput: () => { barrier.recordUserInput(); },
        async policyForStep(input) {
          if (input.ctx.sessionManager.getSessionId() !== sessionId) throw new Error("rule session changed");
          if (!input.publication.learningEnabled) return { rulesRevision: input.publication.rulesRevision,
            intentRevision: input.publication.intentRevision };
          reconciliation = { ctx: input.ctx, view: input.view, publication: input.publication };
          const judge = options.judge(input.ctx, input.publication);
          const captured = await captureProjectRulePolicy({ capture: input.capture, cwd: input.ctx.cwd,
            tools: options.tools(), execution: callId => ({ ...options.execution(input.ctx, callId), mode: input.mode }), service: rules,
            onAction: action => {
              if (input.publication.learningEnabled && input.mode === "auto-review" && judge !== undefined) {
                actions.set(key(input.capture.stepKey, action.requestId), { action, judge });
              }
            } });
          let entry: { view: ReviewView; snapshot: LlmProjectRulesSnapshot; calls: Set<string> } | undefined;
          if (captured.snapshot !== undefined) {
            entry = { view: input.view, calls: new Set(input.capture.directCalls.map(call => call.toolCallId)),
              snapshot: Object.freeze({ rulesRevision: captured.snapshot.revision, intentRevision: captured.snapshot.intentRevision,
                rules: Object.freeze(captured.snapshot.rules.map(rule => Object.freeze({ ...rule, match: freezeJson(rule.match) as JsonObject }))) }) };
            snapshots.set(input.capture.stepKey, entry);
          }
          if (input.publication.learningEnabled && captured.rulesRevision > 0 && barrier.needsReconciliation()) barrier.begin();
          return { ...captured, dispose: () => {
            if (entry !== undefined && snapshots.get(input.capture.stepKey) === entry) snapshots.delete(input.capture.stepKey);
          } };
        },
        dispose() { actions.clear(); snapshots.clear(); learning.dispose(); transaction.dispose(); barrier.dispose(); },
      };
    },
  };
}
