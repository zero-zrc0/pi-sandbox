import type { ChainEffectiveBaseline } from "#approve-chain/contracts/execution-baseline";
import type { ToolElevationRequest } from "../approve-chain";
import { approvalText, resolveApprovalLanguage, type ApprovalText } from "./approval-i18n";
﻿/**
 * Pi host integration.
 *
 * This module owns one extension instance: it opens a session record per Pi
 * session, keeps that session's reviewer memory, reviewer context store,
 * step runner, mode reminder and runtime, and answers every Pi
 * `tool_call` through the frozen approval chain. Everything external is
 * injected — the config publication factory, the analysis and chain ports, the
 * model registry, the sandbox guard, the human selector and the audit sink — so
 * the host can be driven by the Pi event surface alone and the migrated core
 * (which needs the later wiring phase to load) is never imported as a value.
 *
 * Failure policy: an unavailable config, an ambiguous step, a changed evidence
 * snapshot or a chain/host error always blocks the call. Only a final host
 * allow lets the call through; audit, learning and observer failures never
 * change a decision that was already reached.
 */
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { formatPiSandboxError } from "../error-format";
import { sentenceFor } from "#approve-chain/contracts/decision-reasons";
import type {
  Reason,
  ReasonCode,
} from "#approve-chain/contracts";
import { isMcpAdapterTool } from "#approve-chain/services/tool-analysis/access-intent/mcp-targets";
import type {
  ExecutionBaselinePort,
  HumanApprover,
  StepContext,
} from "#approve-chain/runtime/run-step-chain";
import type { LlmApproverNodeDependencies } from "#approve-chain/nodes/llm-approver/types";
import type {
  ReviewerSessionFacts,
} from "#approve-chain/services/context";
import { modeReminderText } from "./mode-reminder";
import { getActiveAgentName } from "./active-agent";
import {
  createHumanApprover,
  type HumanPromptTarget,
} from "./human-approval";
export { PATH_SESSION_TOOLS } from "./session-commands";
export { humanPromptFacts } from "./human-approval";
import { createStepPreparation } from "#approve-chain/services/node-loader/step-nodes";
import type { BatchFacts } from "#approve-chain/runtime/approval-chain";
import type { StepBlockedReason, StepOutcome } from "#approve-chain/index";
import { driveStepChain } from "#approve-chain/runtime/run-step-chain";
import { sanitizeAuditReason, withStepAudit } from "#approve-chain/services/audit/audit";
import { ApprovalChain } from "#approve-chain/index";
import type { McpConfigurationCandidate } from "./call-review";
import { effectiveMode } from "./session/state";
import type {
  HostSession,
  PermissionMode,
  PermissionPublication,
  PinnedPublication,
} from "./session/state";
import {
  createHostSession,
  currentBranch,
  defaultContextStorePort,
  defaultMemoryPort,
  disposeHostSession,
  hostState,
  setHostSessionMode,
} from "./session/lifecycle";
import { createCallReviewResolver } from "./call-review";
import type { LoadBatchInput, ReviewAnswer, SandboxReviewInput } from "./call-review";
import { createSandboxBypassReviewer } from "./sandbox-bypass-review";
import type {
  RunChainPort,
  AuditEvent,
  AuditSinkPort,
  HostState,
  PermissionExtension,
  PermissionExtensionOptions,
  PreparedPublicationConfiguration,
  PublicationSession,
} from "./extension-ports";
export * from "./extension-ports";

// ---------------------------------------------------------------------------
// Constants and small helpers
// ---------------------------------------------------------------------------

const DEFAULT_OWNER = "default";
const DEFAULT_PROMPT_TIMEOUT_MS = 5 * 60_000;
const MAX_AUDIT_REASON = 2_000;

const CANCEL_OPTION = "Cancel - do not approve";
const APPROVE_OPTION = "Approve this call once";
const DENY_OPTION = "Deny this call";

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

function isToolCallResult(value: unknown): value is ToolCallEventResult {
  return typeof value === "object" && value !== null;
}

function blockedReason(code: ReasonCode, detail: string): Reason {
  return { code, detail };
}

function reasonForBlockedOutcome(reason: StepBlockedReason): Reason {
  switch (reason) {
    case "approval-unavailable":
    case "disposed":
      return blockedReason("APPROVAL_CHANNEL_UNAVAILABLE", reason);
    case "invalid-input":
    case "capture-mismatch":
    case "unknown-step":
    case "unknown-call":
    case "duplicate-step":
      return blockedReason("HOST_CHECK_FAILED", reason);
    default:
      return blockedReason("APPROVAL_ERROR", reason);
  }
}

// Extension
// ---------------------------------------------------------------------------

export function createPermissionExtension(options: PermissionExtensionOptions): PermissionExtension {
  const text = approvalText[resolveApprovalLanguage()];
  const now = options.clock ?? Date.now;
  const promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
  const memoryPort = options.memory ?? defaultMemoryPort();
  const contextPort = options.contextStore ?? defaultContextStorePort();
  const stepPreparation = createStepPreparation({
    analysis: options.analysis,
    auditError,
    ...(options.sandboxRun === undefined ? {} : { sandboxRun: options.sandboxRun }),
    mcpDiscovery: (capture) => capture.calls.some((call) => call.toolName === "mcp") &&
      mcpAdapterToolRegistered(),
  });
  const chain = new ApprovalChain(stepPreparation);
  const auditSink = options.audit;
  const runChain: RunChainPort = input => withStepAudit(audit, () => (options.runChain ?? driveStepChain)(input));
  const sessions = new Map<string, HostSession>();
  const runningAgents = new Map<string, { readonly done: Promise<void>; readonly finish: () => void }>();

  const finishAgent = (id: string): void => {
    const running = runningAgents.get(id);
    runningAgents.delete(id);
    if (running !== undefined) setImmediate(running.finish);
  };
  const auditNotified = new Set<string>();
  let pi: ExtensionAPI | undefined;
  let disposed = false;

  function audit(event: AuditEvent): void {
    if (auditSink === undefined) return;
    try {
      auditSink.write(event);
    } catch {
      // A failed audit write is reported at most once per session and must
      // never change an approval result.
      if (auditNotified.has(event.sessionId)) return;
      auditNotified.add(event.sessionId);
      const session = sessions.get(event.sessionId);
      try {
        session?.ctx?.ui?.notify(
          formatPiSandboxError("The audit log could not be written; approval results are unaffected."),
          "warning",
        );
      } catch {
        // Notifying is best effort too.
      }
    }
  }

  function auditError(sessionId: string, area: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    audit({ kind: "error", sessionId, area, detail: detail.slice(0, MAX_AUDIT_REASON) });
  }

  function sendMessage(
    message: { readonly customType: string; readonly content: string; readonly display: boolean },
    opts?: { readonly triggerTurn?: boolean; readonly deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void {
    try {
      pi?.sendMessage(message, opts);
    } catch {
      // A reminder is informational; its failure never changes a decision.
    }
  }

  function appendEntry(customType: string, data?: unknown): void {
    try {
      pi?.appendEntry(customType, data);
    } catch {
      // Persisted reminder state is best effort.
    }
  }

  function ensureSession(ctx: ExtensionContext): HostSession | undefined {
    if (disposed) return undefined;
    const id = ctx.sessionManager.getSessionId();
    const existing = sessions.get(id);
    if (existing !== undefined) {
      existing.ctx = ctx;
      return existing.disposed ? undefined : existing;
    }
    const created = createHostSession({
      ctx,
      memoryPort,
      contextPort,
      ...(options.learning === undefined ? {} : { learning: options.learning }),
      now,
      runChain,
      sendMessage,
      appendEntry,
    });
    sessions.set(id, created);
    return created;
  }

  function sessionUnavailableReason(_ctx: ExtensionContext): string {
    return blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE").reason;
  }

  // -------------------------------------------------------------------------
  // Publication lifecycle (§5)
  // -------------------------------------------------------------------------

  const publicationLifetimes = new WeakMap<PermissionPublication, AbortController>();

  async function disposePublication(session: HostSession, publication: PermissionPublication, area: string): Promise<void> {
    publicationLifetimes.get(publication)?.abort();
    try {
      await publication.dispose();
    } catch (error) {
      auditError(session.id, area, error);
    }
  }

  function ensurePublication(
    ctx: ExtensionContext,
    session: HostSession,
    force: boolean,
    modelOnly = false,
    model = ctx.model,
    drained = false,
    refreshMcp = false,
    staged?: HostSession["pendingUpdate"],
  ): Promise<PermissionPublication | undefined> {
    const modelSnapshot = model === undefined ? undefined : { ...model };
    const task = session.reload.then(async (): Promise<PermissionPublication | undefined> => {
      if (session.disposed) return session.publication;
      if (!force && session.publicationBlocked) return undefined;
      if (!force && session.publication !== undefined) return session.publication;
      const sessionPort: PublicationSession = {
        sessionId: session.id,
        context: session.context,
        ...(session.learning.model === undefined ? {} : { learning: session.learning.model }),
        ...(session.learning.projectRules === undefined ? {} : { projectRules: session.learning.projectRules }),
        resolveSession: (step: StepContext) => resolveSessionFor(session, step),
        verifyFacts: (input) => verifyFactsFor(session, input),
      };
      let prepared: PreparedPublicationConfiguration | undefined;
      if (force && !modelOnly && options.publications.prepareReload !== undefined) {
        try {
          prepared = staged?.configuration === undefined
            ? await options.publications.prepareReload(ctx, session.id)
            : await staged.configuration;
        } catch (error) {
          auditError(session.id, "publication-prepare", error);
          return session.publication;
        }
        if (prepared === undefined) {
          auditError(session.id, "publication-prepare", "reload candidate is unavailable");
          return session.publication;
        }
      }
      let mcp: McpConfigurationCandidate | undefined;
      try {
        if (force && !drained) await options.sandbox?.drainSession?.(session.id);
        if (session.disposed) return undefined;
        mcp = staged?.mcp ?? options.sandbox?.prepareMcpConfiguration?.(ctx, refreshMcp);
      } catch (error) {
        auditError(session.id, "publication-prepare", error);
        return session.publication;
      }
      if (prepared !== undefined && !prepared.commit()) {
        auditError(session.id, "publication-commit", "reload candidate was superseded");
        return session.publication;
      }
      const previous = session.publication;
      const previousMode = effectiveMode(session);
      session.publication = undefined;
      if (previous !== undefined) await disposePublication(session, previous, "publication-restart");
      if (session.disposed) return undefined;
      let next: PermissionPublication;
      try {
        if (force && !modelOnly) await options.sandbox?.configurationChanged?.(session.id);
        next = await options.publications.publish({
          ctx,
          model: modelSnapshot,
          session: sessionPort,
          ...(mcp === undefined ? {} : { mcpServerNames: mcp.names }),
          ...(prepared === undefined ? {} : { configuration: prepared.configuration }),
        });
      } catch (error) {
        auditError(session.id, "publication-startup", error);
        session.publicationBlocked = true;
        return undefined;
      }
      if (session.disposed) {
        await disposePublication(session, next, "publication-shutdown");
        return undefined;
      }
      mcp?.commit();
      publicationLifetimes.set(next, new AbortController());
      session.publication = next;
      session.publicationBlocked = false;
      const mode = effectiveMode(session) ?? next.mode;
      if (previousMode === undefined || previousMode !== mode) {
        const revision = session.reminder.noteModeChange(mode);
        audit({ kind: "mode-reminder", sessionId: session.id, revision, mode, sent: false });
      }
      audit({ kind: "publication", sessionId: session.id, mode });
      if (force && !modelOnly) {
        try {
          options.publications.didReload?.(ctx, session.id);
        } catch (error) {
          auditError(session.id, "publication-notify", error);
        }
      }
      if (refreshMcp) {
        try { await options.sandbox?.refreshMcp?.(ctx); }
        catch (error) {
          auditError(session.id, "mcp-startup", error);
          session.publication = undefined;
          session.publicationBlocked = true;
          await disposePublication(session, next, "mcp-startup");
          return undefined;
        }
      }
      return next;
    });
    session.reload = task.then(() => undefined, () => undefined);
    return task;
  }

  function busy(session: HostSession): boolean {
    return session.turn !== undefined || session.turnTransition !== undefined ||
      runningAgents.has(session.id) || session.reviewing > 0 || session.runner.state().activeSteps > 0;
  }

  async function publishForNewBatches(ctx: ExtensionContext, session: HostSession, modelOnly = false, model = ctx.model): Promise<void> {
    await ensurePublication(ctx, session, true, modelOnly, model);
  }

  function queueUpdate(ctx: ExtensionContext, session: HostSession, model: ExtensionContext["model"], reload: boolean, refreshMcp = false): void {
    const pending = session.pendingUpdate;
    let configuration = pending?.configuration;
    let mcp = pending?.mcp;
    if (reload && options.publications.prepareReload !== undefined) {
      configuration = (async () => {
        try { return await options.publications.prepareReload?.(ctx, session.id); }
        catch (error) {
          auditError(session.id, "publication-prepare", error);
          return undefined;
        }
      })();
    }
    if (refreshMcp) {
      try { mcp = options.sandbox?.prepareMcpConfiguration?.(ctx, true); }
      catch (error) { auditError(session.id, "mcp-configuration", error); }
    }
    session.pendingUpdate = {
      reload: reload || pending?.reload === true,
      refreshMcp: refreshMcp || pending?.refreshMcp === true,
      model,
      ...(configuration === undefined ? {} : { configuration }),
      ...(mcp === undefined ? {} : { mcp }),
    };
  }

  async function applyPendingUpdate(ctx: ExtensionContext, session: HostSession): Promise<void> {
    // turn_end handlers finish in registration order. This runs at the next
    // turn_start, after controlled execution has released undispatched siblings.
    if (session.pendingUpdate === undefined && session.nextMode === undefined) return;
    await options.sandbox?.drainSession?.(session.id);
    const pending = session.pendingUpdate;
    delete session.pendingUpdate;
    const mode = session.nextMode;
    delete session.nextMode;
    if (pending !== undefined) {
      await ensurePublication(ctx, session, true, !pending.reload, pending.model, true, pending.refreshMcp, pending);
    }
    if (mode !== undefined) await applySessionMode(session, ctx, mode);
  }

  async function applySessionMode(session: HostSession, ctx: ExtensionContext, mode: PermissionMode | null): Promise<void> {
    options.publications.setMode?.(ctx, mode);
    setHostSessionMode(sessions, session.id, mode, audit);
    await options.sandbox?.configurationChanged?.(session.id);
  }

  // -------------------------------------------------------------------------
  // Session facts for the reviewer nodes (§6.6, §7)
  // -------------------------------------------------------------------------

  function resolveOwner(session: HostSession): string {
    const ctx = session.ctx;
    if (ctx === undefined) return DEFAULT_OWNER;
    const name = getActiveAgentName(ctx);
    return nonEmpty(name) ?? DEFAULT_OWNER;
  }

  function resolveSessionFor(session: HostSession, step: StepContext): ReviewerSessionFacts | undefined {
    if (session.disposed) return undefined;
    const pin = session.pinned.get(step.state.stepKey);
    if (pin === undefined) return undefined;
    const owner = resolveOwner(session);
    if (owner !== pin.owner) return undefined;
    return session.memory.isCurrent(owner, pin.sessionFacts.view, pin.sessionFacts.revisions)
      ? pin.sessionFacts : undefined;
  }

  function verifyFactsFor(
    session: HostSession,
    input: Parameters<NonNullable<LlmApproverNodeDependencies["verifyFacts"]>>[0],
  ): boolean {
    if (session.disposed) return false;
    const owner = resolveOwner(session);
    if (input.owner !== owner) return false;
    const pins = [...session.pinned.values()].filter((pin) =>
      pin.mode === input.mode &&
      pin.sessionFacts.revisions.projectRules === input.revisions.projectRules &&
      pin.sessionFacts.revisions.intent === input.revisions.intent &&
      pin.sessionFacts.view.captureSeq === input.view.captureSeq &&
      pin.sessionFacts.view.historyVersion === input.view.historyVersion &&
      session.memory.isCurrent(owner, pin.sessionFacts.view, input.revisions));
    if (pins.length === 0) return false;
    for (const call of input.calls) {
      if (call.call.toolCallId !== call.toolCallId) return false;
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Human fallback (§9)
  // -------------------------------------------------------------------------

  function makeHuman(ctx: ExtensionContext, session: HostSession, selectedFileTargets?: Readonly<Record<string, HumanPromptTarget>>): HumanApprover {
    return createHumanApprover({
      ctx,
      session,
      ...(selectedFileTargets === undefined ? {} : { selectedFileTargets }),
      options: {
        ...(options.human === undefined ? {} : { human: options.human }),
        ...(options.selectHuman === undefined ? {} : { selectHuman: options.selectHuman }),
        ...(options.sessionPathApproval === undefined ? {} : { sessionPathApproval: options.sessionPathApproval }),
      },
      text,
      audit,
    });
  }
  // Outcome mapping (§6 result mapping)
  // -------------------------------------------------------------------------

  /**
   * Map one published step outcome onto the host answer.
   *
   * The host executes a tool by itself only for an approved elevation: a final
   * `allow` on a call that carries a host-execution request. Every unresolved
   * `escalate` is a block — an elevation request that no approver resolved
   * cannot cross the sandbox boundary, and an ordinary call may never receive
   * host execution in the first place.
   */
  function answerFor(
    outcome: StepOutcome | { readonly decision: "reason"; readonly reason: Reason },
    executionRequest?: ToolElevationRequest,
  ): ReviewAnswer {
    if (outcome.decision === "reason") {
      return blockedWithReason(outcome.reason);
    }
    if (outcome.decision === "blocked") {
      return blockedWithReason(reasonForBlockedOutcome(outcome.reason));
    }
    if (outcome.decision === "deny") {
      const reviewDenial = outcome.reasons.find((entry) => entry.review?.decision === "deny")?.review?.reason;
      const deniedReason = outcome.reasons.find((entry) => entry.decision === "deny")?.reason;
      const reason = reviewDenial ?? deniedReason;
      return typeof reason === "object" && reason !== null
        ? blockedWithReason(reason)
        : { block: true, reason: sentenceFor("UNKNOWN_DENIED") };
    }
    if (outcome.decision === "escalate") {
      return blockedAnswer(
        executionRequest === undefined ? "ORDINARY_HOST_FORBIDDEN" : "HOST_EXECUTION_UNAVAILABLE",
      );
    }
    return executionRequest === undefined
      ? undefined
      : { kind: "host-execution", reason: executionRequest.reason };
  }

  /** Keep the structured code beside the sentence so the deny audit can name it. */
  function blockedWithReason(reason: Reason): { block: true; reason: string; reasonCode: Reason["code"]; reasonDetail?: string } {
    return {
      block: true,
      reason: reason.code === "AUTO_REVIEW_DENIED" && reason.detail
        ? `Auto-review denied.\n${reason.detail.startsWith("Reason:") ? reason.detail : `Reason: ${reason.detail}`}`
        : sentenceFor(reason.code),
      reasonCode: reason.code,
      ...(reason.detail === undefined || reason.detail.length === 0 ? {} : { reasonDetail: reason.detail }),
    };
  }

  function blockedAnswer(code: Reason["code"], detail = ""): {
    block: true;
    reason: string;
    reasonCode: Reason["code"];
    reasonDetail?: string;
  } {
    return blockedWithReason({ code, detail });
  }

  // -------------------------------------------------------------------------
  // Tool call processing (§6)
  // -------------------------------------------------------------------------

  function invalidateHost(session: HostSession, reason: string): void {
    chain.cancel(session.id);
    session.runner.invalidate();
    session.handledToolCallIds.clear();
    session.pinned.clear();
    try {
      options.sandbox?.invalidate?.(session.id);
    } catch (error) {
      auditError(session.id, "sandbox-invalidate", error);
    }
    audit({ kind: "invalidate", sessionId: session.id, reason });
  }

  async function loadBatch(session: HostSession, ctx: ExtensionContext, preparing: LoadBatchInput): Promise<BatchFacts | undefined> {
    const { approval, admit } = preparing;
    const { signal, stepKey } = approval;
    let transferred = false;
    let abandonProjectRules: (() => void) | undefined;
    try {
      if (signal.aborted) return;
      const { selectedFileTargets, release } = admit(approval);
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
        human: [makeHuman(ctx, session, selectedFileTargets), {
          timeoutMs: promptTimeoutMs,
          ...(options.selectHuman === undefined && options.human === undefined ? { queue: session.humanQueue } : {}),
        }],
        sessionId: session.id,
        capture: approval,
        publication: preparing.publication,
        mode: preparing.mode,
        cwd: preparing.cwd,
        workspaceDir: paths.workspaceDir,
        ...(selectedFileTargets === undefined ? {} : { selectedFileTargets }),
        tempDir: paths.tempDir,
        signal,
        ...(preparing.sessionReviews === undefined ? {} : { sessionReviews: preparing.sessionReviews }),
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
      const pin = {
        publication: preparing.publication,
        owner: preparing.owner,
        mode: preparing.mode,
        sessionFacts,
      };
      session.pinned.set(stepKey, pin);
      void approval.done.then(() => {
        if (session.pinned.get(stepKey) === pin) session.pinned.delete(stepKey);
      });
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

  const resolveApproval = createCallReviewResolver({
    options,
    blockedAnswer,
    ensurePublication,
    audit,
    resolveOwner,
    safeToolNames,
    chain,
    auditError,
    loadBatch,
    signalFor: (publication, ctx) => AbortSignal.any([ctx.signal, publicationLifetimes.get(publication)?.signal]
      .filter((signal): signal is AbortSignal => signal !== undefined)),
    auditStep,
    answerFor,
  });
  function safeToolNames(): readonly string[] | undefined {
    if (pi === undefined) return undefined;
    try {
      return (pi.getAllTools() ?? []).map((tool) => tool.name);
    } catch {
      return undefined;
    }
  }

  /** True when Pi registered `mcp` as an adapter tool for this session. */
  function mcpAdapterToolRegistered(): boolean {
    if (pi === undefined) return false;
    try {
      return isMcpAdapterTool(pi.getAllTools().find((tool) => tool.name === "mcp"));
    } catch {
      return false;
    }
  }

  function auditStep(
    session: HostSession,
    requestId: string,
    prepared: { readonly stepKey: string },
    event: ToolCallEvent,
    outcome: StepOutcome,
  ): void {
    const denials = outcome.decision === "deny" ? outcome.reasons.flatMap((reason) => {
      const review = reason.review?.decision === "deny" ? reason.review : undefined;
      const nodeId = review?.nodeId ?? reason.nodeId;
      const detail = review?.reason ?? reason.reason;
      return nodeId === undefined ? [] : [{ nodeId,
        ...(detail === undefined ? {} : { reason: sanitizeAuditReason(detail) }) }];
    }) : [];
    audit({
      kind: "step",
      sessionId: session.id,
      requestId,
      stepKey: prepared.stepKey,

      toolCallId: event.toolCallId,
      toolName: event.toolName,
      decision: outcome.decision,
      ...(denials.length === 0 ? {} : { denials }),
      ...(outcome.decision === "blocked" ? { reason: reasonForBlockedOutcome(outcome.reason) } : {}),
    });
  }

  function toToolCallResult(answer: ReviewAnswer): ToolCallEventResult | undefined {
    if (answer === undefined) return undefined;
    if ("kind" in answer && answer.kind === "host-execution") {
      return blockedAnswer("HOST_EXECUTION_UNAVAILABLE");
    }
    return { block: true, reason: answer.reason };
  }

  /**
   * One deny audit line per blocked tool call, whether a chain node denied it or
   * the host/sandbox boundary blocked it. The deciding node is attached by the
   * debug observer from the accepted unit decisions of the same call.
   */
  function auditDeny(
    ctx: ExtensionContext,
    event: ToolCallEvent,
    answer: { readonly reason: string; readonly reasonCode?: Reason["code"]; readonly reasonDetail?: string },
  ): void {
    audit({
      kind: "deny",
      sessionId: ctx.sessionManager.getSessionId(),
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      arguments: event.input,
      ...(answer.reasonCode === undefined ? {} : {
        reason: sanitizeAuditReason({
          code: answer.reasonCode,
          ...(answer.reasonDetail === undefined ? {} : { detail: answer.reasonDetail }),
        }),
      }),
    });
  }

  async function handleToolCall(event: ToolCallEvent, ctx: ExtensionContext, publication?: PermissionPublication): Promise<ToolCallEventResult | undefined> {
    const answer = await resolveToolCall(event, ctx, publication);
    if (answer !== undefined && "block" in answer) auditDeny(ctx, event, answer);
    return toToolCallResult(answer);
  }

  async function resolveToolCall(event: ToolCallEvent, ctx: ExtensionContext, publication?: PermissionPublication): Promise<ReviewAnswer> {
    if (options.bypassToolName !== undefined && event.toolName === options.bypassToolName) {
      const session = ensureSession(ctx);
      if (session === undefined) return blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE");
      return undefined;
    }
    const session = ensureSession(ctx);
    if (session === undefined) return blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE");
    const capturedCall = chain.has(session.id, event.toolCallId);
    if (publication === undefined && session.publication === undefined && !capturedCall) {
      await ensurePublication(ctx, session, false);
    }
    if (publication === undefined && session.publication === undefined && !capturedCall) {
      return blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE");
    }
    if (session.handledToolCallIds.has(event.toolCallId)) {
      return blockedAnswer("HOST_CHECK_FAILED");
    }
    session.handledToolCallIds.add(event.toolCallId);
    const review = (input?: SandboxReviewInput) => {
      const selectedFileTarget = typeof input?.requestedPath === "string" && typeof input.resolvedPath === "string"
        ? { requestedPath: input.requestedPath, resolvedPath: input.resolvedPath }
        : undefined;
      if (selectedFileTarget !== undefined) session.reviewPaths.set(event.toolCallId, selectedFileTarget);
      return resolveApproval(session, ctx, event, publication === undefined ? {} : { publication }).finally(() => {
        if (selectedFileTarget !== undefined && session.reviewPaths.get(event.toolCallId) === selectedFileTarget) {
          session.reviewPaths.delete(event.toolCallId);
        }
      });
    };
    try {
      if (options.sandbox !== undefined) {
        return await options.sandbox.guard(event, ctx, review);
      }
      return await review();
    } catch (error) {
      auditError(session.id, "tool-call", error);
      return blockedAnswer("APPROVAL_ERROR");
    }
  }

  // -------------------------------------------------------------------------
  // Sandbox bypass channel (§6)
  // -------------------------------------------------------------------------

  const reviewBypass = createSandboxBypassReviewer({
    ensureSession,
    sessionUnavailableReason,
    auditDeny,
    resolveApproval,
    appendEntry,
  });
  // Pi event wiring (§7)
  // -------------------------------------------------------------------------

  function activate(ctx: ExtensionContext, session: HostSession, bindTurn: boolean): Promise<void> {
    if (session.turnTransition !== undefined) {
      if (!bindTurn) return session.turnTransition;
      return session.turnTransition.then(() => {
        if (!session.disposed && session.turn === undefined) {
          session.turn = {
            mode: session.publication === undefined ? undefined : effectiveMode(session),
            publication: session.publication,
          };
        }
      });
    }
    const transition = Promise.resolve().then(async () => {
      try {
        await applyPendingUpdate(ctx, session);
        await ensurePublication(ctx, session, false);
        if (session.publication !== undefined) await options.sandbox?.prepareTurn?.(ctx);
      } catch (error) {
        auditError(session.id, "runtime-startup", error);
        const previous = session.publication;
        session.publication = undefined;
        session.publicationBlocked = true;
        if (previous !== undefined) await disposePublication(session, previous, "runtime-startup");
      }
      if (bindTurn && !session.disposed) {
        session.turn = {
          mode: session.publication === undefined ? undefined : effectiveMode(session),
          publication: session.publication,
        };
      }
    }).finally(() => {
      if (session.turnTransition === transition) delete session.turnTransition;
    });
    session.turnTransition = transition;
    return transition;
  }

  function install(api: ExtensionAPI): void {
    pi = api;
    api.on("session_start", async (_event, ctx) => {
      const session = ensureSession(ctx);
      if (session === undefined) return;
      await ensurePublication(ctx, session, false);
    });
    api.on("turn_start", async (_event, ctx) => {
      const session = ensureSession(ctx);
      if (session !== undefined) await activate(ctx, session, true);
    });
    api.on("context_with_system", (event, ctx) => {
      const session = sessions.get(ctx.sessionManager.getSessionId());
      const mode = session?.turn?.mode;
      if (session === undefined || mode === undefined) return;
      const messages = [...event.messages];
      const first = messages[0];
      if (first?.role === "system") {
        messages[0] = { ...first, sections: { ...first.sections, "pi-sandbox-mode": modeReminderText(mode) } };
      } else {
        messages.unshift({ role: "system", content: modeReminderText(mode), timestamp: now() });
      }
      return { messages };
    });
    api.on("tool_call", async (event, ctx) => {
      const session = ensureSession(ctx);
      if (session === undefined) return { block: true, reason: sessionUnavailableReason(ctx) };
      if (session.turnTransition !== undefined) await session.turnTransition;
      const captured = chain.has(session.id, event.toolCallId);
      if (!captured && !busy(session) && (session.pendingUpdate !== undefined || session.nextMode !== undefined)) {
        await activate(ctx, session, false);
      }
      session.reviewing += 1;
      try {
        if (!captured && session.turn === undefined) await session.reload;
        const result = await handleToolCall(event, ctx, session.turn?.publication);
        return result?.block === true
          ? { ...result, reason: formatPiSandboxError(result.reason) }
          : result;
      } finally {
        session.reviewing -= 1;
      }
    });
    api.on("tool_execution_start", (event, ctx) => {
      const session = sessions.get(ctx.sessionManager.getSessionId());
      if (session === undefined) return;
      audit({
        kind: "execution",
        sessionId: session.id,
        phase: "start",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        ...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
      });
    });
    api.on("tool_execution_end", (event, ctx) => {
      const session = sessions.get(ctx.sessionManager.getSessionId());
      if (session === undefined) return;
      // Pi ends blocked calls before dispatching the next sibling, with no execution duration.
      if (event.parentToolCallId === undefined && event.isError && event.durationMs === undefined) {
        session.failedBeforeExecution.add(event.toolCallId);
      }
      audit({
        kind: "execution",
        sessionId: session.id,
        phase: "end",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        ...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
        isError: event.isError === true,
      });
    });
    api.on("input", (event, ctx) => {
      const session = ensureSession(ctx);
      if (session === undefined) return;
      if (event.source !== "extension") {
        if (event.streamingBehavior === undefined) {
          try { session.learning.onUserInput?.(); } catch { /* Learning is advisory. */ }
          try {
            session.memory.noteUserInput(event.text);
          } catch {
            // The memory failure only makes later captures fail closed.
          }
          invalidateHost(session, "user-input");
        }

      }
    });
    api.on("before_agent_start", async (_event, ctx) => {
      const session = ensureSession(ctx);
      if (session === undefined) return;
      invalidateHost(session, "before-agent-start");
      // "Best effort": only load a publication when there is none. External
      // config changes arrive through resources_discover; a reload here would
      // create a new generation before every agent run.
      await ensurePublication(ctx, session, session.publication === undefined && !session.publicationBlocked);
    });
    api.on("agent_start", (_event, ctx) => {
      const id = ctx.sessionManager.getSessionId();
      if (runningAgents.has(id)) return;
      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      runningAgents.set(id, { done, finish });
    });
    api.on("resources_discover", async (event, ctx) => {
      if (event.reason !== "reload") return;
      const session = ensureSession(ctx);
      if (session === undefined) return;
      if (busy(session)) {
        queueUpdate(ctx, session, ctx.model, true, true);
        return;
      }
      await ensurePublication(ctx, session, true, false, ctx.model, false, true);
    });
    api.on("model_select", async (event, ctx) => {
      const session = sessions.get(ctx.sessionManager.getSessionId());
      if (session === undefined) return;
      if (busy(session)) {
        queueUpdate(ctx, session, event.model, false);
        return;
      }
      await publishForNewBatches(ctx, session, true, event.model);
    });
    api.on("mcp_servers_change", async (_event, ctx) => {
      const session = sessions.get(ctx.sessionManager.getSessionId());
      if (session === undefined) return;
      const deferred = busy(session);
      options.sandbox?.beginMcpChange?.(deferred);
      if (deferred) {
        queueUpdate(ctx, session, ctx.model, true, true);
        return;
      }
      await ensurePublication(ctx, session, true, false, ctx.model, false, true);
    });
    api.on("session_tree", (_event, ctx) => {
      const session = sessions.get(ctx.sessionManager.getSessionId());
      if (session === undefined) return;
      try {
        session.memory.noteNavigation();
      } catch {
        // A later capture fails closed on its own.
      }
      invalidateHost(session, "session-tree");
    });
    api.on("session_compact", (_event, ctx) => {
      const session = sessions.get(ctx.sessionManager.getSessionId());
      if (session === undefined) return;
      try {
        session.memory.requestHistoryRebuild();
      } catch {
        // A later capture fails closed on its own.
      }
      invalidateHost(session, "session-compact");
    });
    api.on("turn_end", (event, ctx) => {
      const id = ctx.sessionManager.getSessionId();
      const session = sessions.get(id);
      if (session === undefined) return;
      session.failedBeforeExecution.clear();
      const turn = session.turn;
      delete session.turn;
      for (const id of chain.cancel(session.id, turn === undefined ? event.messageEntryId : undefined)) {
        session.handledToolCallIds.add(id);
      }
    });
    api.on("agent_end", (_event, ctx) => {
      const id = ctx.sessionManager.getSessionId();
      finishAgent(id);
      const session = sessions.get(id);
      if (session === undefined) return;
      session.failedBeforeExecution.clear();
      delete session.turn;
      for (const id of chain.cancel(session.id)) session.handledToolCallIds.add(id);
      session.reminder.agentEnd(currentBranch(session));
    });
    api.on("session_shutdown", async (event, ctx) => {
      const session = sessions.get(ctx.sessionManager.getSessionId());
      if (session === undefined) return;
      // Pi invalidates the old extension context after this event. Keep it alive
      // until its captured calls finish, then let reload install the new one.
      if (event.reason === "reload") {
        const running = runningAgents.get(session.id);
        if (running !== undefined) {
          queueUpdate(ctx, session, ctx.model, true, true);
          await running.done;
        }
        await options.sandbox?.drainSession?.(session.id);
      }
      chain.cancel(session.id);
      await disposeHostSession(session, { sessions, auditError, disposePublication });
    });
  }

  function state(): HostState {
    return hostState(sessions);
  }
  async function dispose(): Promise<void> {
    disposed = true;
    for (const session of [...sessions.values()]) {
      chain.cancel(session.id);
      await disposeHostSession(session, { sessions, auditError, disposePublication });
    }
  }

  function setSessionMode(sessionId: string, mode: PermissionMode | null): void {
    const session = sessions.get(sessionId);
    if (session === undefined || session.ctx === undefined) return;
    if (busy(session)) session.nextMode = mode;
    else void applySessionMode(session, session.ctx, mode).catch(error => auditError(sessionId, "mode", error));
  }

  return {
    install,
    async reload(ctx, refreshMcp = false) {
      const session = ensureSession(ctx);
      if (session === undefined) return false;
      if (busy(session)) {
        queueUpdate(ctx, session, ctx.model, true, refreshMcp);
        return true;
      }
      const previous = session.publication;
      const current = await ensurePublication(ctx, session, true, false, ctx.model, false, refreshMcp);
      return current !== undefined && current !== previous;
    },
    setSessionMode,
    async admitExecution(ctx) {
      const session = ensureSession(ctx);
      if (session === undefined) return () => undefined;
      if (session.turnTransition !== undefined) await session.turnTransition;
      if (!busy(session) && (session.pendingUpdate !== undefined || session.nextMode !== undefined)) {
        await activate(ctx, session, false);
      }
      session.reviewing += 1;
      if (session.turn === undefined) await session.reload;
      return () => { session.reviewing -= 1; };
    },
    reviewSandboxBypass: reviewBypass,
    state,
    dispose,
  };
}

/** Render the hidden mode reminder text for hosts that only need the wording. */
export { modeReminderText };

