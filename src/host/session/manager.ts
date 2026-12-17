import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { McpConfigurationCandidate } from "../review/call-review";
import { effectiveMode } from "./state";
import type { HostSession, PermissionMode, PermissionPublication } from "./state";
import { createHostSession, defaultContextStorePort, defaultMemoryPort, disposeHostSession, hostState, setHostSessionMode } from "./lifecycle";
import type { HostState, PreparedPublicationConfiguration, PublicationSession } from "../pi/extension-ports";

import type { HostRuntime } from "../pi/host-runtime";
import { blockedAnswer } from "../review/review-result";
import { resolveOwner } from "./active-agent";

export type SessionManager = ReturnType<typeof createSessionManager>;

export function createSessionManager(host: HostRuntime) {
  const { options, now, sessions, runningAgents, chain, runChain, audit, auditError, sendMessage, appendEntry } = host;
  const memoryPort = options.memory ?? defaultMemoryPort();
  const contextPort = options.contextStore ?? defaultContextStorePort();
  let disposed = false;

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
        evidence: {
          get disposed() { return session.disposed; },
          get owner() { return resolveOwner(session); },
          memory: session.memory,
          pinned: session.pinned,
        },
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

  async function reload(ctx: ExtensionContext, refreshMcp = false) {
    const session = ensureSession(ctx);
    if (session === undefined) return false;
    if (busy(session)) {
      queueUpdate(ctx, session, ctx.model, true, refreshMcp);
      return true;
    }
    const previous = session.publication;
    const current = await ensurePublication(ctx, session, true, false, ctx.model, false, refreshMcp);
    return current !== undefined && current !== previous;
  }

  async function admitExecution(ctx: ExtensionContext) {
    const session = ensureSession(ctx);
    if (session === undefined) return () => undefined;
    if (session.turnTransition !== undefined) await session.turnTransition;
    if (!busy(session) && (session.pendingUpdate !== undefined || session.nextMode !== undefined)) {
      await activate(ctx, session, false);
    }
    session.reviewing += 1;
    if (session.turn === undefined) await session.reload;
    return () => { session.reviewing -= 1; };
  }

  return {
    ensureSession, sessionUnavailableReason, ensurePublication, disposePublication, publicationLifetimes,
    busy, publishForNewBatches, queueUpdate, invalidateHost, activate,
    reload, setSessionMode, admitExecution, state, dispose,
  };
}
