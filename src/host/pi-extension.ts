import type { ToolElevationRequest } from "../approve-chain";
import { approvalText, resolveApprovalLanguage, type ApprovalText } from "./approval-i18n";
﻿/**
 * Pi host integration.
 *
 * This module owns one extension instance: it opens a session record per Pi
 * session, keeps that session's reviewer memory, reviewer context store,
 * step runner, mode reminder and publication generation, and answers every Pi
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
  StepCapture,
  Reason,
  ReasonCode,
} from "#approve-chain/contracts";
import { isMcpAdapterTool } from "#approve-chain/services/tool-analysis/access-intent/mcp-targets";
import type {
  ExecutionBaselinePort,
  HumanApprover,
  SessionReviewPort,
  StepContext,
} from "#approve-chain/step/run-step-chain";
import type { LlmApproverNodeDependencies } from "#approve-chain/nodes/llm-approver/types";
import type {
  ReviewerSessionFacts,
  ReviewCaptureResult,
  ReviewToolEvent,
} from "#approve-chain/context";
import { modeReminderText } from "./mode-reminder";
import { getActiveAgentName } from "./active-agent";
import type { ShellTargetReview } from "#approve-chain/context/types";
import {
  createHumanApprover,
  type HumanPromptTarget,
} from "./human-approval";
export { PATH_SESSION_TOOLS } from "./session-commands";
export { humanPromptFacts } from "./human-approval";
import { createStepFacts } from "./step-facts";
import { createStepPreparation } from "./step-preparation";
import { ApprovalNodeLoadError } from "#approve-chain/services/node-loader/loader";
import type { StepBlockedReason, StepOutcome } from "#approve-chain/index";
import { sanitizeAuditReason } from "#approve-chain/step/step-runner";
import { effectiveMode, releasePreparedCall } from "./session-state";
import type {
  HostSession,
  PermissionMode,
  PermissionPublication,
  PreparingStep,
  PreparationResult,
  PreparedStep,
  PinnedPublication,
} from "./session-state";
import {
  createHostSession,
  currentBranch,
  defaultContextStorePort,
  defaultMemoryPort,
  disposeHostSession,
  hostState,
  setHostSessionMode,
} from "./session-lifecycle";
import { createCallReviewResolver } from "./call-review";
import type { ReviewAnswer, SandboxReviewInput } from "./call-review";
import { createSandboxBypassReviewer } from "./sandbox-bypass-review";
import type {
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

function toolResultText(result: unknown): { readonly text: string; readonly isError: boolean } {
  const record = typeof result === "object" && result !== null ? result as Record<string, unknown> : {};
  const content = record.content;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text"
        ? String((part as { text?: unknown }).text ?? "")
        : ""))
      .filter((part) => part.length > 0)
      .join("\n");
  }
  if (text === "") {
    try {
      text = JSON.stringify(record.isError === true ? { isError: true } : summaryOfObject(record));
    } catch {
      text = "";
    }
  }
  return { text: text.slice(0, 4_096), isError: record.isError === true };
}

function summaryOfObject(record: Record<string, unknown>): unknown {
  const keys = Object.keys(record).slice(0, 16);
  return Object.fromEntries(keys.map((key) => [key, typeof record[key] === "string" ? record[key] : "…"]));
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
    case "deadline":
    case "chain-deadline":
      return blockedReason("APPROVAL_TIMEOUT", reason);
    case "approval-unavailable":
    case "disposed":
      return blockedReason("APPROVAL_CHANNEL_UNAVAILABLE", reason);
    case "invalid-input":
    case "generation-stale":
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
  const stepFacts = createStepFacts({ capture: options.captureStep });
  const stepPreparation = createStepPreparation({
    analysis: options.analysis,
    auditError,
    ...(options.sandboxRun === undefined ? {} : { sandboxRun: options.sandboxRun }),
    mcpDiscovery: (capture) => capture.directCalls.some((call) => call.toolName === "mcp") &&
      mcpAdapterToolRegistered(),
  });
  const auditSink = options.audit;
  const sessions = new Map<string, HostSession>();
  const shellTargetReviews = new Map<string, Map<string, ShellTargetReview>>();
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
      runChain: options.runChain,
      audit,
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

  function disposePublication(session: HostSession, publication: PermissionPublication, area: string): void {
    try {
      const result = publication.dispose();
      if (result instanceof Promise) void result.catch((error) => auditError(session.id, area, error));
    } catch (error) {
      auditError(session.id, area, error);
    }
  }

  function retire(session: HostSession, publication: PermissionPublication): void {
    // Move the live references of the old current publication into the retired
    // table: the new publication starts with no references, so a later retire
    // can never inherit them and leak the old generation.
    const refs = session.currentRefs;
    session.currentRefs = 0;
    if (refs === 0) {
      disposePublication(session, publication, "publication-retire");
      return;
    }
    session.retired.set(publication.generation, { publication, refs });
  }

  function acquirePublication(session: HostSession, publication: PermissionPublication): boolean {
    if (session.disposed) return false;
    if (session.publication === publication) {
      session.currentRefs += 1;
      return true;
    }
    const entry = session.retired.get(publication.generation);
    if (entry === undefined) return false;
    session.retired.set(publication.generation, { publication, refs: entry.refs + 1 });
    return true;
  }

  function releasePublication(session: HostSession, publication: PermissionPublication): void {
    if (session.publication === publication) {
      session.currentRefs = Math.max(0, session.currentRefs - 1);
      return;
    }
    const entry = session.retired.get(publication.generation);
    if (entry === undefined) return;
    const refs = entry.refs - 1;
    if (refs > 0) {
      session.retired.set(publication.generation, { publication, refs });
      return;
    }
    session.retired.delete(publication.generation);
    disposePublication(session, publication, "publication-release");
  }

  function ensurePublication(
    ctx: ExtensionContext,
    session: HostSession,
    force: boolean,
  ): Promise<PermissionPublication | undefined> {
    const task = session.reload.then(async (): Promise<PermissionPublication | undefined> => {
      if (session.disposed) return session.publication;
      if (!force && session.publicationBlocked) return undefined;
      if (!force && session.publication !== undefined) return session.publication;
      const generation = session.generation + 1;
      const sessionPort: PublicationSession = {
        sessionId: session.id,
        context: session.context,
        ...(session.learning.model === undefined ? {} : { learning: session.learning.model }),
        resolveSession: (step: StepContext) => resolveSessionFor(session, step),
        verifyFacts: (input) => verifyFactsFor(session, input),
      };
      let prepared: PreparedPublicationConfiguration | undefined;
      if (force && options.publications.prepareReload !== undefined) {
        try {
          prepared = await options.publications.prepareReload(ctx, session.id);
        } catch (error) {
          auditError(session.id, "publication-prepare", error);
          return session.publication;
        }
        if (prepared === undefined) {
          auditError(session.id, "publication-prepare", "reload candidate is unavailable");
          return session.publication;
        }
      }
      let next: PermissionPublication;
      try {
        next = await options.publications.publish({
          generation,
          previous: session.publication,
          ctx,
          session: sessionPort,
          ...(prepared === undefined ? {} : { configuration: prepared.configuration }),
        });
      } catch (error) {
        auditError(session.id, "publication", error);
        if (error instanceof ApprovalNodeLoadError) {
          const previous = session.publication;
          if (previous !== undefined) retire(session, previous);
          session.publication = undefined;
          session.generation = generation;
          session.publicationBlocked = true;
          invalidateHost(session, "approval-node-load-failed");
        }
        return session.publication;
      }
      if (session.disposed) {
        disposePublication(session, next, "publication-shutdown");
        return session.publication;
      }
      if (!Number.isSafeInteger(next.generation) || next.generation !== generation) {
        auditError(session.id, "publication", "publication returned an unexpected generation");
        disposePublication(session, next, "publication-invalid");
        return session.publication;
      }
      if (prepared !== undefined && !prepared.commit()) {
        auditError(session.id, "publication-commit", "reload candidate was superseded");
        disposePublication(session, next, "publication-superseded");
        return session.publication;
      }
      if (next.commit !== undefined && !next.commit()) {
        auditError(session.id, "publication-commit", "publication candidate was superseded");
        disposePublication(session, next, "publication-superseded");
        return session.publication;
      }
      const previous = session.publication;
      const previousMode = effectiveMode(session);
      // Retire first: it moves the old live references aside and resets the
      // current count, so the new publication starts unreferenced.
      if (previous !== undefined) retire(session, previous);
      session.publication = next;
      session.publicationBlocked = false;
      session.generation = generation;
      const mode = effectiveMode(session) ?? next.mode;
      if (previousMode === undefined || previousMode !== mode) {
        const revision = session.reminder.noteModeChange(mode);
        audit({ kind: "mode-reminder", sessionId: session.id, revision, mode, sent: false });
      }
      audit({ kind: "publication", sessionId: session.id, generation, mode });
      if (force) {
        try {
          options.sandbox?.configurationChanged?.(session.id);
        } catch (error) {
          auditError(session.id, "sandbox-configuration", error);
        }
        try {
          options.publications.didReload?.(ctx, session.id);
        } catch (error) {
          auditError(session.id, "publication-notify", error);
        }
      }
      return next;
    });
    session.reload = task.then(() => undefined, () => undefined);
    return task;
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
      pin.publication.rulesRevision === input.revisions.projectRules &&
      pin.publication.intentRevision === input.revisions.intent &&
      pin.sessionFacts.view.captureSeq === input.view.captureSeq &&
      pin.sessionFacts.view.historyVersion === input.view.historyVersion &&
      session.memory.isCurrent(owner, pin.sessionFacts.view, input.revisions));
    if (pins.length === 0) return false;
    for (const call of input.calls) {
      if (call.call.digest !== call.actionDigest) return false;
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
        promptTimeoutMs,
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
      const reviewDenial = outcome.result.reasons.find((entry) => entry.review?.decision === "deny")?.review?.reason;
      const deniedReason = outcome.result.reasons.find((entry) => entry.decision === "deny")?.reason;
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
      reason: sentenceFor(reason.code),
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

  function recordToolEvent(session: HostSession, event: ReviewToolEvent): void {
    try {
      session.memory.recordToolEvent(event);
    } catch {
      // The memory is a reviewer aid; a failure never changes the decision.
    }
  }

  function invalidateHost(session: HostSession, reason: string): void {
    session.invalidationRevision += 1;
    for (const preparing of session.preparing.values()) {
      preparing.cancel("evidence-changed");
    }
    session.runner.invalidate();
    session.prepared.clear();
    session.preparing.clear();
    session.preparedByCall.clear();
    session.handledToolCallIds.clear();
    session.pinned.clear();
    try {
      options.sandbox?.invalidate?.(session.id);
    } catch (error) {
      auditError(session.id, "sandbox-invalidate", error);
    }
    audit({ kind: "invalidate", sessionId: session.id, reason });
  }

  function preparationIsCurrent(session: HostSession, preparing: PreparingStep): boolean {
    return !session.disposed && !preparing.controller.signal.aborted &&
      session.invalidationRevision === preparing.invalidationRevision &&
      resolveOwner(session) === preparing.owner &&
      session.preparing.get(preparing.stepKey) === preparing;
  }

  function startPreparation(
    session: HostSession,
    ctx: ExtensionContext,
    input: {
      readonly capture: StepCapture;
      readonly captured: Extract<ReviewCaptureResult, { readonly ok: true }>;
      readonly owner: string;
      readonly mode: PermissionMode;
      readonly publication: PermissionPublication;
      readonly selectedFileTargets?: Readonly<Record<string, HumanPromptTarget>>;
      /** The session memory link; absent on non-approval paths. */
      readonly sessionReviews?: SessionReviewPort;
      /** The execution layer's per-call baseline; absent when the host cannot confine. */
      readonly executionBaseline?: ExecutionBaselinePort;
    },
  ): PreparingStep {
    let resolveWork!: (result: PreparationResult) => void;
    let resolveCancelled!: (result: PreparationResult) => void;
    const work = new Promise<PreparationResult>((resolve) => { resolveWork = resolve; });
    const cancelled = new Promise<PreparationResult>((resolve) => { resolveCancelled = resolve; });
    const controller = new AbortController();
    let cancelledOnce = false;
    let preparing!: PreparingStep;
    preparing = {
      stepKey: input.capture.stepKey,
      captureDigest: input.capture.digest,
      capture: input.capture,
      generation: input.publication.generation,
      cwd: ctx.cwd,
      invalidationRevision: session.invalidationRevision,
      owner: input.owner,
      mode: input.mode,
      publication: input.publication,
      captured: input.captured,
      ...(input.selectedFileTargets === undefined ? {} : { selectedFileTargets: input.selectedFileTargets }),
      ...(input.sessionReviews === undefined ? {} : { sessionReviews: input.sessionReviews }),
      ...(input.executionBaseline === undefined ? {} : { executionBaseline: input.executionBaseline }),
      controller,
      promise: Promise.race([work, cancelled]),
      cancel(reason) {
        if (cancelledOnce) return;
        cancelledOnce = true;
        controller.abort();
        resolveCancelled({ kind: "failed", reason });
        if (session.preparing.get(preparing.stepKey) === preparing) {
          session.preparing.delete(preparing.stepKey);
        }
      },
    };
    session.preparing.set(preparing.stepKey, preparing);
    if (!acquirePublication(session, preparing.publication)) {
      resolveWork({ kind: "failed", reason: "generation-stale" });
      session.preparing.delete(preparing.stepKey);
      return preparing;
    }
    void performPreparation(session, ctx, preparing).then(resolveWork, (error: unknown) => {
      auditError(session.id, "preparation", error);
      resolveWork({ kind: "failed", reason: "chain-failed" });
    });
    return preparing;
  }

  async function performPreparation(
    session: HostSession,
    ctx: ExtensionContext,
    preparing: PreparingStep,
  ): Promise<PreparationResult> {
    let transferred = false;
    let pin: PinnedPublication | undefined;
    const fail = (reason: string): PreparationResult => ({ kind: "failed", reason });
    try {
      const signal = ctx.signal === undefined
        ? preparing.controller.signal
        : AbortSignal.any([ctx.signal, preparing.controller.signal]);
      const paths = options.sessionPaths(session.id);
      if (paths === undefined) return fail("approval-unavailable");
      const facts = await stepPreparation.prepare({
        sessionId: session.id,
        capture: preparing.capture,
        publication: preparing.publication,
        mode: preparing.mode,
        cwd: preparing.cwd,
        workspaceDir: paths.workspaceDir,
        tempDir: paths.tempDir,
        signal,
        ...(preparing.sessionReviews === undefined ? {} : { sessionReviews: preparing.sessionReviews }),
        ...(preparing.executionBaseline === undefined
          ? {}
          : { executionBaseline: preparing.executionBaseline }),
        cancelled: () => preparing.controller.signal.aborted,
        isCurrent: () => preparationIsCurrent(session, preparing),
        evidenceCurrent: () =>
          session.memory.isCurrent(preparing.owner, preparing.captured.view, preparing.captured.revisions),
      });
      if (facts.kind === "failed") return fail(facts.reason);
      const preparedFacts = facts.value;

      if (preparedFacts.shellTargetReviews.size > 0) {
        const sessionShellReviews = shellTargetReviews.get(session.id) ?? new Map<string, ShellTargetReview>();
        for (const [callId, review] of preparedFacts.shellTargetReviews) {
          sessionShellReviews.set(callId, review);
        }
        shellTargetReviews.set(session.id, sessionShellReviews);
      }

      const sessionFacts: ReviewerSessionFacts = {
        view: preparing.captured.view,
        revisions: {
          ...preparing.captured.revisions,
          projectRules: preparing.publication.rulesRevision,
          intent: preparing.publication.intentRevision,
        },
        mode: preparing.mode,
      };
      pin = {
        publication: preparing.publication,
        generation: preparing.generation,
        owner: preparing.owner,
        mode: preparing.mode,
        sessionFacts,
      };
      session.pinned.set(preparing.stepKey, pin);
      let begun;
      try {
        begun = session.runner.begin({
          capture: preparing.capture,
          units: preparedFacts.units,
          nodes: preparedFacts.nodes,
          generation: preparing.generation,
          mode: preparing.mode,
          cwd: preparing.cwd,
          sessionFacts,
          ...(preparedFacts.bashPrograms === undefined ? {} : { bashPrograms: preparedFacts.bashPrograms }),
          ...(preparedFacts.powershellPrograms === undefined
            ? {}
            : { powershellPrograms: preparedFacts.powershellPrograms }),
          ...(preparing.selectedFileTargets === undefined ? {} : { selectedFilePaths: Object.fromEntries(
            Object.entries(preparing.selectedFileTargets).map(([id, target]) => [id, target.resolvedPath]),
          ) }),
          signal,
          human: makeHuman(ctx, session, preparing.selectedFileTargets),
          ...(preparing.sessionReviews === undefined
            ? {}
            : { sessionReviews: preparing.sessionReviews }),
        });
      } catch (error) {
        auditError(session.id, "begin", error);
        return fail("chain-failed");
      }
      if (!begun.ok) return fail(begun.reason);

      const prepared: PreparedStep = {
        stepKey: preparing.stepKey,
        captureDigest: preparing.captureDigest,
        capture: preparing.capture,
        generation: preparing.generation,
        cwd: preparing.cwd,
        handle: begun.handle,
        calls: preparing.capture.directCalls.map((call) => call.toolCallId),
      };
      session.prepared.set(preparing.stepKey, prepared);
      for (const call of prepared.calls) session.preparedByCall.set(call, prepared);
      if (session.preparing.get(preparing.stepKey) === preparing) {
        session.preparing.delete(preparing.stepKey);
      }
      transferred = true;
      void begun.handle.done
        .then(() => undefined, () => undefined)
        .then(() => {
          if (session.pinned.get(prepared.stepKey) === pin) session.pinned.delete(prepared.stepKey);
          releasePublication(session, preparing.publication);
        });
      return { kind: "prepared", value: prepared };
    } finally {
      if (!transferred) {
        if (pin !== undefined && session.pinned.get(preparing.stepKey) === pin) {
          session.pinned.delete(preparing.stepKey);
        }
        releasePublication(session, preparing.publication);
      }
      if (session.preparing.get(preparing.stepKey) === preparing) {
        session.preparing.delete(preparing.stepKey);
      }
    }
  }

  const resolveApproval = createCallReviewResolver({
    options,
    stepFacts,
    blockedAnswer,
    ensurePublication,
    audit,
    recordToolEvent,
    resolveOwner,
    safeToolNames,
    startPreparation,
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
    prepared: Pick<PreparedStep, "stepKey" | "captureDigest" | "generation">,
    event: ToolCallEvent,
    outcome: StepOutcome,
  ): void {
    const denials = outcome.decision === "deny" ? outcome.result.reasons.flatMap((reason) => {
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
      captureDigest: prepared.captureDigest,
      generation: prepared.generation,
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

  async function handleToolCall(event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> {
    const answer = await resolveToolCall(event, ctx);
    if (answer !== undefined && "block" in answer) auditDeny(ctx, event, answer);
    return toToolCallResult(answer);
  }

  async function resolveToolCall(event: ToolCallEvent, ctx: ExtensionContext): Promise<ReviewAnswer> {
    if (options.bypassToolName !== undefined && event.toolName === options.bypassToolName) {
      const session = ensureSession(ctx);
      if (session === undefined) return blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE");
      const owner = resolveOwner(session);
      if (!session.memory.initialized) {
        const initialized = session.memory.capture(owner);
        if (!initialized.ok) {
          return blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE");
        }
      }
      const parentToolCallId = nonEmpty((event as { parentToolCallId?: unknown }).parentToolCallId);
      recordToolEvent(session, {
        kind: "call",
        sessionId: session.id,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input,
        ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
      });
      return undefined;
    }
    const session = ensureSession(ctx);
    if (session === undefined) return blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE");
    if (session.publication === undefined) {
      await ensurePublication(ctx, session, false);
    }
    if (session.publication === undefined) {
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
      return resolveApproval(session, ctx, event, {}).finally(() => {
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

  const reviewSandboxBypass = createSandboxBypassReviewer({
    ensureSession,
    sessionUnavailableReason,
    auditDeny,
    resolveApproval,
    getShellTargetReview: (sessionId, toolCallId) => shellTargetReviews.get(sessionId)?.get(toolCallId),
    clearShellTargetReview: (sessionId, toolCallId) => {
      const pendingReviews = shellTargetReviews.get(sessionId);
      pendingReviews?.delete(toolCallId);
      if (pendingReviews?.size === 0) shellTargetReviews.delete(sessionId);
    },
    appendEntry,
  });
  // Pi event wiring (§7)
  // -------------------------------------------------------------------------

  function install(api: ExtensionAPI): void {
    pi = api;
    api.on("session_start", async (_event, ctx) => {
      const session = ensureSession(ctx);
      if (session === undefined) return;
      await ensurePublication(ctx, session, false);
    });
    api.on("tool_call", async (event, ctx) => {
      const result = await handleToolCall(event, ctx);
      return result?.block === true
        ? { ...result, reason: formatPiSandboxError(result.reason) }
        : result;
    });
    api.on("tool_execution_start", (event, ctx) => {
      const session = sessions.get(ctx.sessionManager.getSessionId());
      if (session === undefined) return;
      recordToolEvent(session, {
        kind: "call",
        sessionId: session.id,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.args,
        ...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
      });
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
      const result = toolResultText(event.result);
      recordToolEvent(session, {
        kind: "result",
        sessionId: session.id,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        text: result.text,
        isError: event.isError === true || result.isError,
      });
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
          try {
            session.memory.noteUserInput(event.text);
          } catch {
            // The memory failure only makes later captures fail closed.
          }
          invalidateHost(session, "user-input");
        }
        const mode = effectiveMode(session) ?? "default";
        const state = session.reminder.handleInput({
          mode,
          source: event.source,
          ...(event.streamingBehavior === undefined ? {} : { streamingBehavior: event.streamingBehavior }),
        });
        audit({
          kind: "mode-reminder",
          sessionId: session.id,
          revision: session.reminder.state().revision,
          mode,
          sent: state,
        });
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
    api.on("resources_discover", async (event, ctx) => {
      if (event.reason !== "reload") return;
      const session = ensureSession(ctx);
      if (session === undefined) return;
      await ensurePublication(ctx, session, true);
    });
    api.on("mcp_servers_change", (_event, ctx) => {
      const session = sessions.get(ctx.sessionManager.getSessionId());
      if (session === undefined) return;
      invalidateHost(session, "mcp-servers-change");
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
      const session = sessions.get(ctx.sessionManager.getSessionId());
      if (session === undefined) return;
      session.failedBeforeExecution.clear();
      for (const prepared of session.prepared.values()) {
        if (prepared.capture.sourceEntryId !== event.messageEntryId) continue;
        for (const callId of prepared.calls) {
          if (session.preparedByCall.get(callId) !== prepared) continue;
          session.handledToolCallIds.add(callId);
          releasePreparedCall(session, prepared, callId);
        }
      }
    });
    api.on("agent_end", (_event, ctx) => {
      const session = sessions.get(ctx.sessionManager.getSessionId());
      if (session === undefined) return;
      session.failedBeforeExecution.clear();
      for (const prepared of session.prepared.values()) {
        for (const callId of prepared.calls) {
          if (session.preparedByCall.get(callId) !== prepared) continue;
          session.handledToolCallIds.add(callId);
          releasePreparedCall(session, prepared, callId);
        }
      }
      session.reminder.agentEnd(currentBranch(session));
    });
    api.on("session_shutdown", async (_event, ctx) => {
      const session = sessions.get(ctx.sessionManager.getSessionId());
      if (session === undefined) return;
      await disposeHostSession(session, { sessions, auditError, disposePublication });
    });
  }

  function state(): HostState {
    return hostState(sessions);
  }
  async function dispose(): Promise<void> {
    disposed = true;
    for (const session of [...sessions.values()]) await disposeHostSession(session, { sessions, auditError, disposePublication });
  }

  function setSessionMode(sessionId: string, mode: PermissionMode | null): void {
    setHostSessionMode(sessions, sessionId, mode, audit);
  }

  return {
    install,
    async reload(ctx) {
      const session = ensureSession(ctx);
      if (session === undefined) return false;
      const previous = session.publication;
      const current = await ensurePublication(ctx, session, true);
      return current !== undefined && current !== previous;
    },
    setSessionMode,
    reviewSandboxBypass,
    state,
    dispose,
  };
}

/** Render the hidden mode reminder text for hosts that only need the wording. */
export { modeReminderText };

