/**
 * Single-step fact preparation.
 *
 * One preparation fixes its working directory, mode, publication and abort
 * signal at the start, then collects everything the chain run needs from that
 * one snapshot: the shared step analysis, the structure units, the optional Bash
 * and PowerShell fact views, the shell target reviews of the calls that ask for
 * host execution and the assembled node list. Structure analysis, both fact
 * collections, the assessment resolver and the front nodes all resolve against
 * that same directory, so a step can never mix two working directories.
 *
 * Every failure is a plain reason string; the caller decides which reasons are
 * fatal, keeps the audit line and owns the preparation's lifecycle.
 */
import type { StepInput, StepState } from "#approve-chain/contracts";
import type { ExecutionBaselinePort, NodeBinding, SessionReviewPort } from "#approve-chain/runtime/run-step-chain";
import type { ReviewerMode } from "#approve-chain/services/context/types";
import type { StepAnalysis } from "../tool-analysis/analysis-cache";
import { createSessionMemoryNode } from "#approve-chain/nodes/session-memory";
import type { PolicyNodeOptions, SandboxRunCapability } from "#approve-chain/nodes/policy";
import { createChainFrontBindings } from "#approve-chain/nodes/policy/bindings";
import { createDefaultAssessmentResolver } from "#approve-chain/nodes/policy/assessment";
import { normalizeToolTargets } from "#approve-chain/services/tool-analysis/access-intent/input-normalizer";
import type { JudgmentInputs } from "#config/judgment-inputs";
import { HumanApprovalNode } from "../../nodes/human";
import { AnalysisNode, type AnalysisPort } from "../../nodes/analysis/node";

/**
 * Step node order: builtin front nodes first, then the published
 * custom nodes in priority order (declaration order breaks ties), then the
 * model/post nodes. Positions and priorities come from the publication factory;
 * this function only fixes the deterministic order the chain runs in.
 */
export function orderPublishedNodes(nodes: readonly NodeBinding[]): readonly NodeBinding[] {
  const front: NodeBinding[] = [];
  const user: { readonly binding: NodeBinding; readonly index: number }[] = [];
  const post: NodeBinding[] = [];
  nodes.forEach((binding, index) => {
    if (binding.position === "front") front.push(binding);
    else if (binding.position === "user") user.push({ binding, index });
    else post.push(binding);
  });
  user.sort((left, right) => {
    const byPriority = (left.binding.priority ?? 0) - (right.binding.priority ?? 0);
    return byPriority === 0 ? left.index - right.index : byPriority;
  });
  return Object.freeze([...front, ...user.map((entry) => entry.binding), ...post]);
}

/** Everything one preparation hands to `runner.begin`. */
export interface PreparedStepFacts {
  readonly state: StepState;
  readonly nodes: readonly NodeBinding[];
}

export type StepPreparationResult =
  | { readonly kind: "ready"; readonly value: PreparedStepFacts }
  | { readonly kind: "failed"; readonly reason: string };

export interface StepPreparationInput {
  readonly human?: ConstructorParameters<typeof HumanApprovalNode>;
  readonly sessionId: string;
  readonly capture: StepInput;
  readonly publication: { readonly nodes: readonly NodeBinding[]; readonly judgmentInputs: JudgmentInputs };
  readonly mode: ReviewerMode;
  /** The step directory; every fact below resolves against it. */
  readonly cwd: string;
  /** Session workspace handed to the sandbox default run and the local paths. */
  readonly workspaceDir: string;
  /** Session temporary directory used by the shell policy `${tempDir}`. */
  readonly tempDir: string;
  readonly signal: AbortSignal;
  readonly selectedFileTargets?: Readonly<Record<string, { readonly requestedPath: string; readonly resolvedPath: string }>>;
  readonly sessionReviews?: SessionReviewPort;
  /** The execution layer's per-call file reach; absent when the host cannot confine. */
  readonly executionBaseline?: ExecutionBaselinePort;
  readonly projectRules?: PolicyNodeOptions["projectRules"];
  /** True once this preparation's own controller aborted. */
  readonly cancelled: () => boolean;
  /** False once a newer preparation or evidence revision superseded this one. */
  readonly isCurrent: () => boolean;
  /** False once the reviewer memory no longer matches the captured evidence. */
  readonly evidenceCurrent: () => boolean;
}

export interface StepPreparationDependencies {
  readonly analysis: AnalysisPort;
  readonly auditError: (sessionId: string, area: string, error: unknown) => void;
  /** C2 claims of the execution layer; absent when it cannot confine the step. */
  readonly sandboxRun?: (input: {
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly toolCallId?: string;
  }) => SandboxRunCapability | undefined;
  /** True when Pi registered `mcp` as an adapter tool for this session. */
  readonly mcpDiscovery: (capture: StepInput) => boolean;
}

export interface StepPreparation {
  prepare(input: StepPreparationInput): Promise<StepPreparationResult>;
}

const SANDBOX_BULK_DELETE_ACTION = "ask" as const;

function assembleNodes(
  analysis: AnalysisNode,
  input: StepPreparationInput,
  judgment: JudgmentInputs,
  shared: StepAnalysis,
  mcpDiscovery: boolean,
  sandboxClaims?: StepPreparationDependencies["sandboxRun"],
): readonly NodeBinding[] {
  const ordered = orderPublishedNodes(input.publication.nodes);
  const userBindings = ordered.filter((binding) => binding.position === "user");
  const postBindings = ordered.filter((binding) => binding.position !== "user");
  const mcpCandidates = new Map(input.capture.calls.map((call) => [call.toolCallId,
    normalizeToolTargets(call.toolName, call.arguments, { mcpConfigServers: judgment.mcpServerNames }).targets]));
  const mcpTargets = (call: { readonly toolCallId: string }) => mcpCandidates.get(call.toolCallId) ?? [];
  const sandboxRun = sandboxClaims?.({
    sessionId: input.capture.sessionId,
    workspaceRoot: input.cwd,
    ...(input.capture.calls[0] === undefined ? {} : { toolCallId: input.capture.calls[0].toolCallId }),
  });
  const front = createChainFrontBindings({
    analysis,
    policy: {
      mode: input.mode,
      cwd: input.cwd,
      rules: judgment.rules,
      evaluator: shared.evaluator,
      mcpTargets,
      mcpDiscovery,
      resolveAssessment: createDefaultAssessmentResolver({
        rules: judgment.rules,
        evaluator: shared.evaluator,
        mcpTargets,
        cwd: input.cwd,
        getBashProgram: shared.bashPrograms,
      }),
      shellPolicy: judgment.shellPolicy,
      shellPathVariables: { workspace: input.cwd, tempDir: input.tempDir },
      // The session workspace counts as a local path only while this runtime
      // has the OS sandbox enabled.
      additionalLocalPaths: judgment.sandboxEnabled ? [input.workspaceDir] : [],
      enabledShellNodes: judgment.enabledShellNodes,
      executionFilesystem: judgment.executionFilesystem,
      getBashProgram: shared.bashPrograms,
      workspaceRoot: input.cwd,
      workspaceBulkDeleteAction: SANDBOX_BULK_DELETE_ACTION,
      ...(input.executionBaseline === undefined ? {} : { executionBaseline: input.executionBaseline }),
      ...(sandboxRun === undefined ? {} : { sandboxRun }),
      ...(input.projectRules === undefined ? {} : { projectRules: input.projectRules }),
    },
  });
  return Object.freeze([
    ...front,
    ...userBindings,
    {
      node: createSessionMemoryNode({
        mode: input.mode,
        ...(input.sessionReviews === undefined ? {} : { sessionReviews: input.sessionReviews }),
      }),
      position: "post",
      priority: null,
    },
    ...postBindings,
    ...(input.human ? [{
      node: new HumanApprovalNode(...input.human),
      position: "post" as const,
      priority: null,
    }] : []),
  ]);
}

export function createStepPreparation(dependencies: StepPreparationDependencies): StepPreparation {
  async function prepare(input: StepPreparationInput): Promise<StepPreparationResult> {
    const analysis = new AnalysisNode();
    const result = await analysis.analyze(input, dependencies);
    if (result.kind === "failed") return result;
    return {
      kind: "ready",
      value: Object.freeze({
        state: result.state,
        nodes: assembleNodes(
          analysis,
          input,
          input.publication.judgmentInputs,
          result.shared,
          dependencies.mcpDiscovery(input.capture),
          dependencies.sandboxRun,
        ),
      }),
    };
  }

  return { prepare };
}
