/** Compile one effective configuration and start its approval nodes. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getActiveAgentName } from "./active-agent";
import { notify } from "../ui/permission-ui";
import type {
  PermissionPublication,
  PublicationFactoryInput,
  PublicationFactoryPort,
} from "../pi/extension-ports";
import { isReviewDebugEnabled } from "../../review-debug";
import { compileJudgmentInputs } from "#config/judgment-inputs";
import type { ApprovalChainConfigSnapshot } from "#config/owner";
import { canonicalJson } from "#approve-chain/services/policy/project-rules/types";
import type { PolicyLoaderView } from "#config/policy-loader";
import { prepareModelNodes } from "../pi/model-review";
import type { SessionRegistry } from "./registry";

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

export function createPublicationFactory(sessions: SessionRegistry): PublicationFactoryPort {
  const intentRevision = createPolicyIntentRevision();

  return {
    changes: ctx => sessions.get(ctx).config.changes(getActiveAgentName(ctx)),
    prepareReload(ctx: ExtensionContext) {
      const runtime = sessions.get(ctx);
      let candidate;
      try {
        candidate = runtime.config.prepareReload(getActiveAgentName(ctx));
      } catch (error) {
        notify(ctx, error instanceof Error ? error.message : String(error), "warning");
        throw error;
      }
      runtime.reportConfig.report(candidate.configuration.issues);
      return candidate;
    },
    setMode(ctx, mode) {
      sessions.get(ctx).config.setMode(mode);
    },
    didReload(ctx: ExtensionContext) {
      const runtime = sessions.get(ctx);
      runtime.reportConfig.report();
      runtime.reportPolicy.report(getActiveAgentName(ctx) ?? "");
    },
    async publish(input: PublicationFactoryInput): Promise<PermissionPublication> {
      const runtime = sessions.get(input.ctx);
      const snapshot = input.configuration as ApprovalChainConfigSnapshot | undefined ??
        runtime.snapshot;
      if (snapshot.source === "invalid") throw new Error("approval configuration is invalid");
      const debugEnabled = isReviewDebugEnabled(snapshot.nodeConfig.nodes);
      sessions.audit.configure(runtime.id, debugEnabled);
      const agent = getActiveAgentName(input.ctx);
      const loadedPolicy = runtime.config.policy(agent, snapshot);
      const policy = input.mcpServerNames === undefined ? loadedPolicy
        : { ...loadedPolicy, mcpServerNames: input.mcpServerNames };
      const { permissions, manager } = runtime.bindPolicy(snapshot, agent, policy);
      const judgmentInputs = compileJudgmentInputs({
        configuration: snapshot.config,
        effectiveNodes: snapshot.nodeConfig.nodes,
        policy,
        ruleSource: manager,
        agent,
      });
      const modelNodes = prepareModelNodes(input, snapshot, sessions.audit, debugEnabled);
      let loaded;
      try {
        loaded = await runtime.nodeHost.loadSnapshot(snapshot, permissions);
      } catch (error) {
        modelNodes.dispose();
        throw error;
      }
      const { learningModel } = modelNodes;
      let disposed = false;
      return {
        nodes: [...loaded.bindings, ...modelNodes.nodes],
        judgmentInputs,
        mode: snapshot.config.mode,
        rulesRevision: snapshot.revision,
        intentRevision: intentRevision(runtime, policy),
        learningEnabled: snapshot.config.learning.enabled,
        ...(learningModel === undefined ? {} : { learningModel }),
        async dispose() {
          if (disposed) return;
          disposed = true;
          modelNodes.dispose();
          const warnings = await loaded.dispose();
          for (const warning of warnings) notify(runtime.ctx, warning.message);
        },
      };
    },
  };
}
