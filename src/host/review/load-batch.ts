import { AuditService } from "../../audit";
import type { AuditEvent } from "../../audit-events";
import type { SandboxRunCapability } from "#approve-chain/nodes/policy";
import type { ChainEffectiveBaseline } from "#approve-chain/contracts/execution-baseline";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExecutionBaselinePort } from "#approve-chain/runtime/run-step-chain";
import type { ReviewerSessionFacts } from "#approve-chain/services/context";
import { PiHumanUI } from "../ui/human-approval";
import type { BatchFacts } from "#approve-chain/runtime/approval-chain";
import type { SessionState } from "../session/state";
import type { LoadBatchInput, ReviewHost } from "./call-review";

import { pinReviewFacts } from "#approve-chain/services/context/review-evidence";
import { resolveOwner } from "../session/active-agent";
import { canonicalJson } from "../../canonical-json";

export async function loadBatch(
  { options, audit: auditOptions, text, pi }: ReviewHost,
  session: SessionState,
  ctx: ExtensionContext,
  preparing: LoadBatchInput,
): Promise<BatchFacts | undefined> {
  const audit = (event: AuditEvent) => AuditService.write(event, auditOptions);
  const { approval, request, event } = preparing;
  const { signal } = approval;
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
    const resources = options.resources(session.id);
    if (resources === undefined) return;
    // Reuse exactly the per-call reach read by policy, without querying the live sandbox again.
    const baselines = new Map<string, ChainEffectiveBaseline>();
    const readBaseline = preparing.executionBaseline;
    const executionBaseline: ExecutionBaselinePort = request => {
      const baseline = readBaseline?.(request);
      if (baseline) baselines.set(request.toolCallId, baseline);
      return baseline;
    };
    const sandboxCapabilities = new Map<string, SandboxRunCapability>();
    for (const { toolCallId } of approval.calls) {
      const capability = options.sandbox?.sandboxCapability?.(session.id, toolCallId);
      if (capability?.available && capability.planRevision !== undefined) {
        sandboxCapabilities.set(toolCallId, {
          ...capability, planRevision: capability.planRevision, sessionId: session.id, workspaceRoot: preparing.cwd,
        });
      }
    }
    const memoryScopes = new Map<string, string>();
    try {
      const tools = pi.getAllTools();
      for (const call of approval.calls) {
        const matches = tools.filter(tool => tool.name === call.toolName);
        if (matches.length !== 1 || !matches[0]?.sourceInfo?.path) continue;
        const tool = matches[0];
        memoryScopes.set(call.toolCallId, canonicalJson({
          tool: { name: tool.name, description: tool.description, parameters: tool.parameters,
            sourceInfo: tool.sourceInfo, exposure: tool.exposure,
            namespace: tool.namespace, annotations: tool.annotations, promptGuidelines: tool.promptGuidelines,
            reachesTools: typeof tool.reachesTools === "function" ? Function.prototype.toString.call(tool.reachesTools) : tool.reachesTools },
          capability: options.sandbox?.sandboxCapability?.(session.id, call.toolCallId),
          configuration: preparing.publication.configurationRevision,
          intentRevision: preparing.publication.intentRevision,
          owner: preparing.owner,
        }));
      }
    } catch { /* Missing registry information cannot establish an exact match. */ }
    const input: BatchFacts["input"] = {
      sandboxCapabilities,
      analysis: resources.analysis,
      mcpDiscovery: approval.calls.some(call => call.toolName === "mcp") && pi.mcpAdapterToolRegistered(),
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
        ...(resources.pathSession === undefined ? {} : { paths: resources.pathSession }),
        ...(options.promptTimeoutMs === undefined ? {} : { timeoutMs: options.promptTimeoutMs }),
        ...(options.humanUI === undefined ? { queue: session.humanQueue } : {}),
      },
      sessionMemory: {
        sessionId: session.id,
        cwd: ctx.cwd,
        askDecisions: session.askDecisions,
        commandGrants: session.commandGrants,
        modelDecisions: session.modelMemory,
        modelScopes: memoryScopes,
        audit,
        ...(request.hostExecutionRequest === undefined ? {} : { elevationCallId: event.toolCallId }),
      },
      sessionId: session.id,
      capture: approval,
      publication: preparing.publication,
      mode: preparing.mode,
      cwd: preparing.cwd,
      workspaceDir: resources.workspaceDir,
      ...(selectedFileTargets === undefined ? {} : { selectedFileTargets }),
      tempDir: resources.tempDir,
      signal,
      ...(readBaseline === undefined ? {} : { executionBaseline }),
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
        configuration: preparing.publication.configurationRevision,
        intent: preparing.publication.intentRevision,
      },
      mode: preparing.mode,
      sessionMemoryScopes: memoryScopes,
      execution: { cwd: preparing.cwd, workspace: resources.workspaceDir, baselines },
    };
    pinReviewFacts(session.pinned, approval, preparing.owner, sessionFacts);
    return { input, sessionFacts };
  } catch (error) {
    AuditService.error(session.id, "preparation", error, auditOptions);
  }
}
