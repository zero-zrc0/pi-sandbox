import type { ChainEffectiveBaseline } from "#approve-chain/contracts/execution-baseline";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExecutionBaselinePort } from "#approve-chain/runtime/run-step-chain";
import type { ReviewerSessionFacts } from "#approve-chain/services/context";
import { PiHumanUI } from "../ui/human-approval";
import type { BatchFacts } from "#approve-chain/runtime/approval-chain";
import type { HostSession } from "../session/state";
import type { LoadBatchInput, ReviewHost } from "./call-review";

import { pinReviewFacts } from "#approve-chain/services/context/review-evidence";
import { resolveOwner } from "../session/active-agent";

export async function loadBatch(
  { options, audit, auditError, text }: Pick<ReviewHost, "options" | "audit" | "auditError" | "text">,
  session: HostSession,
  ctx: ExtensionContext,
  preparing: LoadBatchInput,
): Promise<BatchFacts | undefined> {
  const { approval, request, event } = preparing;
  const { signal } = approval;
  let transferred = false;
  let abandonProjectRules: (() => void) | undefined;
  try {
    if (signal.aborted) return;
    const release = options.sandbox?.bindBatch?.(event, approval, ctx);
    let selectedFileTargets;
    try {
      selectedFileTargets = request.selectedFileTargets ?? (request.hostExecutionRequest === undefined
        ? options.sandbox?.selectFileTargets?.(approval.calls, ctx)
        : undefined);
    } catch (error) {
      release?.();
      throw error;
    }
    if (release !== undefined) {
      if (signal.aborted) release();
      else signal.addEventListener("abort", release, { once: true });
    }
    const paths = options.sessionPaths(session.id);
    if (paths === undefined) return;
    const projectRules = await session.learning.policyForStep?.({ ctx, capture: approval,
      publication: preparing.publication, mode: preparing.mode, view: preparing.captured.view });
    abandonProjectRules = projectRules?.dispose;
    // Reuse exactly the per-call reach read by policy, without querying the live sandbox again.
    const baselines = new Map<string, ChainEffectiveBaseline>();
    const readBaseline = preparing.executionBaseline;
    const executionBaseline: ExecutionBaselinePort = request => {
      const baseline = readBaseline?.(request);
      if (baseline) baselines.set(request.toolCallId, baseline);
      return baseline;
    };
    const input: BatchFacts["input"] = {
      human: {
        ui: options.humanUI ?? new PiHumanUI(ctx, text),
        cwd: ctx.cwd,
        session: {
          id: session.id,
          reviewPaths: session.reviewPaths,
          askDecisions: session.askDecisions,
          commandGrants: session.commandGrants,
        },
        audit,
        ...(selectedFileTargets === undefined ? {} : { selectedFileTargets }),
        ...(paths.pathSession === undefined ? {} : { paths: paths.pathSession }),
        ...(options.promptTimeoutMs === undefined ? {} : { timeoutMs: options.promptTimeoutMs }),
        ...(options.humanUI === undefined ? { queue: session.humanQueue } : {}),
      },
      sessionMemory: {
        sessionId: session.id,
        cwd: ctx.cwd,
        askDecisions: session.askDecisions,
        commandGrants: session.commandGrants,
        audit,
        ...(request.hostExecutionRequest === undefined ? {} : { elevationCallId: event.toolCallId }),
      },
      sessionId: session.id,
      capture: approval,
      publication: preparing.publication,
      mode: preparing.mode,
      cwd: preparing.cwd,
      workspaceDir: paths.workspaceDir,
      ...(selectedFileTargets === undefined ? {} : { selectedFileTargets }),
      tempDir: paths.tempDir,
      signal,
      ...(readBaseline === undefined ? {} : { executionBaseline }),
      ...(projectRules?.policy === undefined ? {} : { projectRules: projectRules.policy }),
      cancelled: () => approval.signal.aborted,
      isCurrent: () => !session.disposed && !signal.aborted && resolveOwner(session) === preparing.owner,
      evidenceCurrent: () =>
        session.memory.isCurrent(preparing.owner, preparing.captured.view, preparing.captured.revisions),
    };
    if (signal.aborted) return;

    const sessionFacts: ReviewerSessionFacts = {
      view: preparing.captured.view,
      revisions: {
        ...preparing.captured.revisions,
        projectRules: projectRules?.rulesRevision ?? preparing.publication.rulesRevision,
        intent: projectRules?.intentRevision ?? preparing.publication.intentRevision,
      },
      mode: preparing.mode,
      execution: { cwd: preparing.cwd, workspace: paths.workspaceDir, baselines },
    };
    pinReviewFacts(session.pinned, approval, preparing.owner, sessionFacts);
    transferred = true;
    return { input, sessionFacts, abandon: abandonProjectRules };
  } catch (error) {
    auditError(session.id, "preparation", error);
  } finally {
    if (!transferred) {
      try { abandonProjectRules?.(); } catch { /* Learning cleanup is advisory. */ }
    }
  }
}
