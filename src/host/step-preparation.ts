/**
 * Single-step fact preparation (specs/host-integration.md §2, §4).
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
import type { BashProgramFactsView, StepCapture, UnitPreparation } from "#approve-core/contracts";
import type { ExecutionBaselinePort, NodeBinding, SessionReviewPort } from "#approve-core/runtime";
import type { ReviewerMode, ShellTargetReview } from "#approve-core/context/types";
import type { PowerShellProgramFactsView } from "#approve-core/utils/access-intent/powershell/analysis";
import type { StepAnalysis } from "#approve-core/index";
import { createSessionMemoryNode } from "#approve-core/nodes/session-memory";
import type { SandboxRunCapability } from "#approve-core/nodes/policy";
import { createChainFrontBindings } from "#approve-core/nodes/policy/bindings";
import { createDefaultAssessmentResolver } from "#approve-core/nodes/assessment";
import { normalizeToolTargets } from "#approve-core/utils/access-intent/input-normalizer";
import { shellTargetReview } from "#approve-core/index";
import { collectStepBashFacts } from "#approve-core/nodes/analysis/bash-facts";
import { collectStepPowerShellFacts } from "#approve-core/nodes/analysis/powershell-facts";
import type { JudgmentInputs } from "#config/judgment-inputs";
import type { PermissionPublication } from "./session-state";
import type { AnalysisPort } from "./extension-ports";

/**
 * Host-side node order (§6.7): builtin front nodes first, then the published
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
  readonly units: readonly UnitPreparation[];
  readonly nodes: readonly NodeBinding[];
  readonly bashPrograms?: Readonly<Record<string, BashProgramFactsView>>;
  readonly powershellPrograms?: Readonly<Record<string, PowerShellProgramFactsView>>;
  /** Reviews of the calls that asked for host execution, keyed by call id. */
  readonly shellTargetReviews: ReadonlyMap<string, ShellTargetReview>;
}

export type StepPreparationResult =
  | { readonly kind: "ready"; readonly value: PreparedStepFacts }
  | { readonly kind: "failed"; readonly reason: string };

export interface StepPreparationInput {
  readonly sessionId: string;
  readonly capture: StepCapture;
  readonly publication: PermissionPublication;
  readonly mode: ReviewerMode;
  /** The step directory; every fact below resolves against it. */
  readonly cwd: string;
  /** Session workspace handed to the sandbox default run and the local paths. */
  readonly workspaceDir: string;
  /** Session temporary directory used by the shell policy `${tempDir}`. */
  readonly tempDir: string;
  readonly signal: AbortSignal;
  readonly sessionReviews?: SessionReviewPort;
  /** The execution layer's per-call file reach; absent when the host cannot confine. */
  readonly executionBaseline?: ExecutionBaselinePort;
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
    readonly generation: number;
    readonly workspaceRoot: string;
  }) => SandboxRunCapability | undefined;
  /** True when Pi registered `mcp` as an adapter tool for this session. */
  readonly mcpDiscovery: (capture: StepCapture) => boolean;
}

export interface StepPreparation {
  prepare(input: StepPreparationInput): Promise<StepPreparationResult>;
}

const SANDBOX_BULK_DELETE_ACTION = "ask" as const;

function assembleNodes(
  input: StepPreparationInput,
  judgment: JudgmentInputs,
  shared: StepAnalysis,
  mcpDiscovery: boolean,
  sandboxClaims?: StepPreparationDependencies["sandboxRun"],
): readonly NodeBinding[] {
  const ordered = orderPublishedNodes(input.publication.nodes);
  const userBindings = ordered.filter((binding) => binding.position === "user");
  const postBindings = ordered.filter((binding) => binding.position !== "user");
  const reviewCache = new Map<string, ReturnType<SessionReviewPort>>();
  const sessionReviews: SessionReviewPort | undefined = input.sessionReviews === undefined ? undefined : (request) => {
    const existing = reviewCache.get(request.toolCallId);
    if (existing !== undefined) return existing;
    const result = input.sessionReviews!(request);
    reviewCache.set(request.toolCallId, result);
    return result;
  };
  const mcpCandidates = new Map(input.capture.directCalls.map((call) => [call.toolCallId,
    normalizeToolTargets(call.toolName, call.arguments, { mcpConfigServers: judgment.mcpServerNames }).targets]));
  const mcpTargets = (call: { readonly toolCallId: string }) => mcpCandidates.get(call.toolCallId) ?? [];
  const sandboxRun = sandboxClaims?.({
    sessionId: input.capture.sessionId,
    generation: input.publication.generation,
    workspaceRoot: input.cwd,
  });
  const front = createChainFrontBindings({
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
      // The session workspace counts as a local path only while this generation
      // has the OS sandbox enabled.
      additionalLocalPaths: judgment.sandboxEnabled ? [input.workspaceDir] : [],
      enabledShellNodes: judgment.enabledShellNodes,
      executionFilesystem: judgment.executionFilesystem,
      getBashProgram: shared.bashPrograms,
      workspaceRoot: input.cwd,
      workspaceBulkDeleteAction: SANDBOX_BULK_DELETE_ACTION,
      ...(input.executionBaseline === undefined ? {} : { executionBaseline: input.executionBaseline }),
      ...(sandboxRun === undefined ? {} : { sandboxRun }),
    },
  });
  return Object.freeze([
    ...front,
    ...userBindings,
    {
      node: createSessionMemoryNode({
        mode: input.mode,
        ...(sessionReviews === undefined ? {} : { sessionReviews }),
      }),
      position: "post",
      priority: null,
    },
    ...postBindings,
  ]);
}

export function createStepPreparation(dependencies: StepPreparationDependencies): StepPreparation {
  async function prepare(input: StepPreparationInput): Promise<StepPreparationResult> {
    const fail = (reason: string): StepPreparationResult => ({ kind: "failed", reason });
    const judgment = input.publication.judgmentInputs;
    const analysis = dependencies.analysis;
    const at = { cwd: input.cwd, judgment, signal: input.signal };

    let shared: StepAnalysis;
    try {
      shared = analysis.stepAnalysis(input.capture, at);
    } catch (error) {
      if (input.cancelled()) return fail("evidence-changed");
      dependencies.auditError(input.sessionId, "analysis", error);
      return fail("analysis-failed");
    }

    let units: readonly UnitPreparation[];
    try {
      units = await analysis.analyze(input.capture, at);
    } catch (error) {
      if (input.cancelled()) return fail("evidence-changed");
      dependencies.auditError(input.sessionId, "analysis", error);
      return fail("analysis-failed");
    }
    if (!input.isCurrent()) return fail("evidence-changed");
    if (units.length === 0) return fail("analysis-failed");
    if (!input.evidenceCurrent()) return fail("evidence-changed");

    let bashPrograms: Readonly<Record<string, BashProgramFactsView>> | undefined;
    try {
      bashPrograms = await collectStepBashFacts({
        calls: input.capture.directCalls,
        provider: shared.bashPrograms,
      });
    } catch (error) {
      if (input.cancelled()) return fail("evidence-changed");
      dependencies.auditError(input.sessionId, "bash-facts", error);
      bashPrograms = undefined;
    }
    if (!input.isCurrent()) return fail("evidence-changed");

    let powershellPrograms: Readonly<Record<string, PowerShellProgramFactsView>> | undefined;
    try {
      powershellPrograms = await collectStepPowerShellFacts({
        calls: input.capture.directCalls,
        provider: shared.powershellPrograms,
        cwd: input.cwd,
      });
    } catch (error) {
      if (input.cancelled()) return fail("evidence-changed");
      dependencies.auditError(input.sessionId, "powershell-facts", error);
      powershellPrograms = undefined;
    }
    if (!input.isCurrent() || !input.evidenceCurrent()) return fail("evidence-changed");

    const shellTargetReviews = new Map<string, ShellTargetReview>();
    for (const call of input.capture.directCalls) {
      if (call.hostExecutionRequest === undefined) continue;
      const review = shellTargetReview({
        call,
        ...(bashPrograms?.[call.toolCallId] === undefined ? {} : { bashView: bashPrograms[call.toolCallId] }),
        ...(powershellPrograms?.[call.toolCallId] === undefined
          ? {}
          : { powershellView: powershellPrograms[call.toolCallId] }),
      });
      if (review !== undefined) shellTargetReviews.set(call.toolCallId, review);
    }

    return {
      kind: "ready",
      value: Object.freeze({
        units,
        nodes: assembleNodes(
          input,
          judgment,
          shared,
          dependencies.mcpDiscovery(input.capture),
          dependencies.sandboxRun,
        ),
        ...(bashPrograms === undefined ? {} : { bashPrograms }),
        ...(powershellPrograms === undefined ? {} : { powershellPrograms }),
        shellTargetReviews,
      }),
    };
  }

  return { prepare };
}
