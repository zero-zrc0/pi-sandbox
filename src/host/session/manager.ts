import { createPublicationFactory } from "./publication";
import type { ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { McpConfigurationCandidate } from "../review/call-review";
import { effectiveMode } from "./state";
import type { HostSession, PermissionMode, PermissionPublication } from "./state";
import { createHostSession, disposeHostSession, hostState, setHostSessionMode } from "./lifecycle";
import type { SessionOptions, HostState, PreparedPublicationConfiguration, PublicationSession } from "../pi/extension-ports";

import type { SessionRegistry } from "./registry";
import { ApprovalChain } from "#approve-chain/index";
import { createStepPreparation } from "#approve-chain/services/node-loader/step-nodes";
import { approvalText, resolveApprovalLanguage } from "../ui/approval-i18n";
import { reviewSandboxBypass, type SandboxBypassReviewInput } from "../review/sandbox-bypass-review";
import type { ReviewHost } from "../review/call-review";
import { blockedAnswer } from "../review/review-result";
import { resolveOwner } from "./active-agent";

export type SessionManager = ReturnType<typeof createSessionManager>;

export function createSessionManager(sessions: SessionRegistry, options: SessionOptions) {
  const publications = options.publications ?? createPublicationFactory(sessions);
  const now = options.clock ?? Date.now;
  const { pi } = sessions;
  const { write: audit, error: auditError } = sessions.audit;
  const chain = new ApprovalChain(createStepPreparation(sessions.audit));
  const review: ReviewHost = {
    pi, chain, audit: sessions.audit, text: approvalText[resolveApprovalLanguage()],
    options: { ...options, resources: options.resources ?? sessions.resources },
  };

  function ensureSession(ctx: ExtensionContext): HostSession | undefined {
    const id = ctx.sessionManager.getSessionId();
    const existing = sessions.approval(id);
    if (existing !== undefined) {
      existing.ctx = ctx;
      return existing.disposed ? undefined : existing;
    }
    const created = createHostSession(ctx, sessions, options);
    sessions.attach(created);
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
    update?: {
      readonly refresh?: HostSession["refresh"];
      readonly model?: ExtensionContext["model"];
      readonly drained?: boolean;
    },
  ): Promise<PermissionPublication | undefined> {
    const model = update?.model ?? ctx.model;
    const refreshMcp = update?.refresh === "mcp";
    const modelSnapshot = model === undefined ? undefined : { ...model };
    const task = session.reload.then(async (): Promise<PermissionPublication | undefined> => {
      if (session.disposed) return session.publication;
      if (!update && session.publicationBlocked) return undefined;
      if (!update && session.publication !== undefined) return session.publication;
      const sessionPort: PublicationSession = {
        sessionId: session.id,
        context: session.context,
        ...(session.learning.model === undefined ? {} : { learning: session.learning.model }),
        ...(session.learning.projectRules === undefined ? {} : { projectRules: session.learning.projectRules }),
        evidence: {
          get disposed() { return session.disposed; },
          get owner() { return resolveOwner(session); },
          memory: session.memory,
          pinned: session.pinned,
        },
      };
      let prepared: PreparedPublicationConfiguration | undefined;
      if (update?.refresh && publications.prepareReload !== undefined) {
        try {
          prepared = await publications.prepareReload(ctx, session.id);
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
        if (update && !update.drained) await options.sandbox?.drainSession?.(session.id);
        if (session.disposed) return undefined;
        mcp = options.sandbox?.prepareMcpConfiguration?.(ctx, refreshMcp);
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
        if (update?.refresh) await options.sandbox?.configurationChanged?.(session.id);
        next = await publications.publish({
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
      if (update?.refresh) {
        try {
          publications.didReload?.(ctx, session.id);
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
      session.reviewing > 0 || session.runner.state().activeSteps > 0;
  }

  function refreshNeeded(ctx: ExtensionContext, session: HostSession) {
    const files = publications.changes?.(ctx);
    return files === "mcp" ? files : session.refresh ?? files;
  }

  async function preparePermissions(ctx: ExtensionContext, session: HostSession, refresh: HostSession["refresh"]) {
    const model = session.selectedModel;
    const mode = session.selectedMode;
    delete session.refresh;
    delete session.selectedModel;
    delete session.selectedMode;

    if (refresh || model || mode !== undefined) {
      await options.sandbox?.drainSession?.(session.id);
      if (session.disposed) return;
      if (mode !== undefined) await applySessionMode(session, ctx, mode);
    }
    await ensurePublication(ctx, session, refresh || model ? { refresh, model, drained: true } : undefined);
  }

  function prepareStandalone(ctx: ExtensionContext, session: HostSession) {
    if (busy(session)) return session.turnTransition;
    const refresh = refreshNeeded(ctx, session);
    if (!refresh && !session.selectedModel && session.selectedMode === undefined) return;
    return activate(ctx, session, refresh, false);
  }

  async function applySessionMode(session: HostSession, ctx: ExtensionContext, mode: PermissionMode | null): Promise<void> {
    publications.setMode?.(ctx, mode);
    setHostSessionMode(session, mode, audit);
    await options.sandbox?.configurationChanged?.(session.id);
  }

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

  function bindTurn(session: HostSession) {
    if (session.disposed) return;
    session.turn = {
      mode: session.publication === undefined ? undefined : effectiveMode(session),
      publication: session.publication,
    };
  }

  function beginTurn(ctx: ExtensionContext, session: HostSession) {
    if (session.turnTransition) return session.turnTransition.then(() => bindTurn(session));
    return activate(ctx, session, refreshNeeded(ctx, session), true);
  }

  function activate(ctx: ExtensionContext, session: HostSession, refresh: HostSession["refresh"], forTurn: boolean): Promise<void> {
    const transition = Promise.resolve().then(async () => {
      try {
        await preparePermissions(ctx, session, refresh);
        if (session.publication !== undefined) await options.sandbox?.prepareTurn?.(ctx);
      } catch (error) {
        auditError(session.id, "runtime-startup", error);
        const previous = session.publication;
        session.publication = undefined;
        session.publicationBlocked = true;
        if (previous !== undefined) await disposePublication(session, previous, "runtime-startup");
      }
      if (forTurn) bindTurn(session);
    }).finally(() => {
      if (session.turnTransition === transition) delete session.turnTransition;
    });
    session.turnTransition = transition;
    return transition;
  }

  function state(): HostState {
    return hostState(sessions.approvals());
  }

  async function close(session: HostSession, reloading: boolean) {
    if (reloading) {
      if (session.agentRun) {
        session.refresh = "mcp";
        await session.agentRun.promise;
      }
      await options.sandbox?.drainSession?.(session.id);
    }
    chain.cancel(session.id);
    await disposeHostSession(session, { auditError, disposePublication });
  }

  function setSessionMode(sessionId: string, mode: PermissionMode | null): void {
    const session = sessions.approval(sessionId);
    if (session === undefined || session.ctx === undefined) return;
    if (busy(session)) {
      session.selectedMode = mode;
      return;
    }
    delete session.selectedMode;
    void applySessionMode(session, session.ctx, mode).catch(error => auditError(sessionId, "mode", error));
  }

  async function reload(ctx: ExtensionContext, refreshMcp = false) {
    const session = ensureSession(ctx);
    if (session === undefined) return false;
    if (busy(session)) {
      session.refresh = refreshMcp ? "mcp" : session.refresh ?? "permissions";
      return true;
    }
    const previous = session.publication;
    const refresh = refreshMcp || refreshNeeded(ctx, session) === "mcp" ? "mcp" : "permissions";
    delete session.refresh;
    const current = await ensurePublication(ctx, session, { refresh });
    return current !== undefined && current !== previous;
  }

  async function admitExecution(ctx: ExtensionContext) {
    const session = ensureSession(ctx);
    if (session === undefined) return () => undefined;
    const preparing = prepareStandalone(ctx, session);
    if (preparing) await preparing;
    session.reviewing += 1;
    if (session.turn === undefined) await session.reload;
    return () => { session.reviewing -= 1; };
  }

  const reviewSessions = { ensureSession, sessionUnavailableReason, ensurePublication, publicationLifetimes };
  return {
    ...reviewSessions, review, sessions, now, close,
    reviewSandboxBypass: (input: SandboxBypassReviewInput, ctx: ExtensionToolContext) =>
      reviewSandboxBypass(review, reviewSessions, input, ctx),
    busy, prepareStandalone, invalidateHost, beginTurn,
    reload, setSessionMode, admitExecution, state,
  };
}
