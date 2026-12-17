import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AuditEvent, ReviewerHostSessionLike, SessionOptions } from "../pi/extension-ports";
import type { SessionRegistry } from "./registry";
import { driveStepChain } from "#approve-chain/runtime/run-step-chain";
import { createAskSessionMemory } from "#approve-chain/services/policy/ask-session-memory";
import { createSessionCommandGrants } from "#approve-chain/services/policy/session-command-grants";
import { createReviewerContextStore } from "#approve-chain/services/context/store";
import { createReviewerSessionMemory } from "#approve-chain/services/context/session-memory";
import { HumanApprovalQueue } from "#approve-chain/nodes/human";
import { createModeReminder } from "./mode-reminder";
import type { HostSession, HostSessionState, HostState, PermissionPublication } from "./state";
import { effectiveMode } from "./state";
import { createStepRunner } from "#approve-chain/index";

function installHost(ctx: ExtensionContext): ReviewerHostSessionLike {
  const manager = ctx.sessionManager;
  return {
    getSessionId: () => manager.getSessionId(),
    getLeafId: () => manager.getLeafId(),
    getEntry: (id) => manager.getEntry(id),
    getBranch: (fromId) => manager.getBranch(fromId),
    getEntries: () => manager.getEntries(),
    buildSessionProjection: () => manager.buildSessionProjection(),
  };
}

export function currentBranch(session: HostSession): readonly SessionEntry[] {
  try {
    return session.ctx?.sessionManager.getBranch() ?? [];
  } catch {
    return [];
  }
}

export function createHostSession(
  ctx: ExtensionContext,
  sessions: SessionRegistry,
  options: Pick<SessionOptions, "memory" | "contextStore" | "clock" | "learning" | "runChain">,
): HostSession {
  const id = ctx.sessionManager.getSessionId();
  const now = options.clock ?? Date.now;
  const host = installHost(ctx);
  const memory = options.memory?.create({ host, now }) ?? createReviewerSessionMemory({ host, now });
  const context = options.contextStore?.create(now) ?? createReviewerContextStore({ now });
  const learning = options.learning?.create({ sessionId: id, now, ctx }) ?? { dispose: () => undefined };
  const session: HostSession = {
    id,
    memory,
    askDecisions: createAskSessionMemory(),
    commandGrants: createSessionCommandGrants(),
    context,
    learning,
    runner: createStepRunner({
      runChain: options.runChain ?? driveStepChain,
      audit: sessions.audit,
      ...(learning.stepRunner === undefined ? {} : { learning: learning.stepRunner }),
    }),
    humanQueue: new HumanApprovalQueue(),
    reminder: createModeReminder({
      api: {
        sendMessage: sessions.pi.sendMessage,
        appendEntry: sessions.pi.appendEntry,
        getBranch: () => currentBranch(session),
      },
      now,
    }),
    publication: undefined,
    publicationBlocked: false,
    modeOverride: undefined,
    reload: Promise.resolve(),
    reviewing: 0,
    reviewPaths: new Map(),
    handledToolCallIds: new Set(),
    failedBeforeExecution: new Set(),
    pinned: new Map(),
    ctx,
    disposed: false,
  };
  session.reminder.restore(currentBranch(session));
  return session;
}

export async function disposeHostSession(
  session: HostSession,
  input: {
    readonly auditError: (sessionId: string, area: string, error: unknown) => void;
    readonly disposePublication: (session: HostSession, publication: PermissionPublication, area: string) => void | Promise<void>;
  },
): Promise<void> {
  if (session.disposed) return;
  session.disposed = true;
  try {
    await session.reload;
  } catch {
    // A failed publication never blocks shutdown.
  }
  try {
    session.runner.dispose();
  } catch (error) {
    input.auditError(session.id, "runner-dispose", error);
  }
  try {
    session.context.dispose();
  } catch (error) {
    input.auditError(session.id, "context-dispose", error);
  }
  try {
    session.memory.dispose();
  } catch (error) {
    input.auditError(session.id, "memory-dispose", error);
  }
  session.commandGrants.clear();
  try {
    session.learning.dispose();
  } catch (error) {
    input.auditError(session.id, "learning-dispose", error);
  }
  const current = session.publication;
  session.publication = undefined;
  if (current !== undefined) await input.disposePublication(session, current, "publication-shutdown");
  session.pinned.clear();
}

export function hostState(sessions: Iterable<HostSession>): HostState {
  const states: HostSessionState[] = [...sessions].map((session) => {
    const counters = session.runner.state();
    return {
      sessionId: session.id,

      publication: session.publication === undefined ? "unavailable" : "ready",
      activeSteps: counters.activeSteps,
      pendingCalls: counters.pendingCalls,
      mode: effectiveMode(session),
    };
  });
  return { sessions: states };
}

export function setHostSessionMode(
  session: HostSession,
  mode: HostSession["modeOverride"] | null,
  audit: (event: AuditEvent) => void,
): void {
  if (session.disposed) return;
  const sessionId = session.id;
  const previous = effectiveMode(session);
  session.modeOverride = mode ?? undefined;
  const current = effectiveMode(session);
  if (current === undefined || previous === current) return;
  const revision = session.reminder.noteModeChange(current);
  audit({ kind: "mode-reminder", sessionId, revision, mode: current, sent: false });
}
