import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type {
  AuditEvent,
  ContextStorePort,
  LearningPort,
  MemoryPort,
  ReviewerHostSessionLike,
  RunChainPort,
} from "../pi/extension-ports";
import { createAskSessionMemory } from "#approve-chain/services/policy/ask-session-memory";
import { createSessionCommandGrants } from "#approve-chain/services/policy/session-command-grants";
import { createReviewerContextStore } from "#approve-chain/services/context/store";
import { createReviewerSessionMemory } from "#approve-chain/services/context/session-memory";
import { HumanApprovalQueue } from "#approve-chain/nodes/human";
import { createModeReminder } from "./mode-reminder";
import type { HostSession, HostSessionState, HostState, PermissionPublication } from "./state";
import { effectiveMode } from "./state";
import { createStepRunner } from "#approve-chain/index";

export function defaultMemoryPort(): MemoryPort {
  return { create: ({ host, now }) => createReviewerSessionMemory({ host, now }) };
}

export function defaultContextStorePort(): ContextStorePort {
  return { create: (now) => createReviewerContextStore({ now }) };
}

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

export function createHostSession(input: {
  readonly ctx: ExtensionContext;
  readonly memoryPort: MemoryPort;
  readonly contextPort: ContextStorePort;
  readonly learning?: LearningPort;
  readonly now: () => number;
  readonly runChain: RunChainPort;
  readonly sendMessage: Parameters<typeof createModeReminder>[0]["api"]["sendMessage"];
  readonly appendEntry: Parameters<typeof createModeReminder>[0]["api"]["appendEntry"];
}): HostSession {
  const { ctx, memoryPort, contextPort, learning: learningPort, now, runChain, sendMessage, appendEntry } = input;
  const id = ctx.sessionManager.getSessionId();
  const memory = memoryPort.create({ host: installHost(ctx), now });
  const context = contextPort.create(now);
  const learning = learningPort?.create({ sessionId: id, now, ctx }) ?? { dispose: () => undefined };
  const session: HostSession = {
    id,
    memory,
    askDecisions: createAskSessionMemory(),
    commandGrants: createSessionCommandGrants(),
    context,
    learning,
    runner: createStepRunner({
      runChain,
      ...(learning.stepRunner === undefined ? {} : { learning: learning.stepRunner }),
    }),
    humanQueue: new HumanApprovalQueue(),
    reminder: createModeReminder({
      api: {
        sendMessage,
        appendEntry,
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
    readonly sessions: Map<string, HostSession>;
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
  input.sessions.delete(session.id);
}

export function hostState(sessions: ReadonlyMap<string, HostSession>): HostState {
  const states: HostSessionState[] = [...sessions.values()].map((session) => {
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
  sessions: ReadonlyMap<string, HostSession>,
  sessionId: string,
  mode: HostSession["modeOverride"] | null,
  audit: (event: AuditEvent) => void,
): void {
  const session = sessions.get(sessionId);
  if (session === undefined || session.disposed) return;
  const previous = effectiveMode(session);
  session.modeOverride = mode ?? undefined;
  const current = effectiveMode(session);
  if (current === undefined || previous === current) return;
  const revision = session.reminder.noteModeChange(current);
  audit({ kind: "mode-reminder", sessionId, revision, mode: current, sent: false });
}
