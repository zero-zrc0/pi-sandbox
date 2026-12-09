import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type {
  AuditEvent,
  ContextStorePort,
  LearningPort,
  MemoryPort,
  ReviewerHostSessionLike,
  RunChainPort,
} from "./extension-ports";
import { createAskSessionMemory } from "#approve-chain/policy/ask-session-memory";
import { createSessionCommandGrants } from "#approve-chain/policy/session-command-grants";
import { createReviewerContextStore } from "#approve-chain/context/store";
import { createReviewerSessionMemory } from "#approve-chain/context/session-memory";
import { createModeReminder } from "./mode-reminder";
import type { HostSession, HostSessionState, HostState, PermissionPublication } from "./session-state";
import { effectiveMode } from "./session-state";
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
  readonly audit: (event: AuditEvent) => void;
  readonly sendMessage: Parameters<typeof createModeReminder>[0]["api"]["sendMessage"];
  readonly appendEntry: Parameters<typeof createModeReminder>[0]["api"]["appendEntry"];
}): HostSession {
  const { ctx, memoryPort, contextPort, learning: learningPort, now, runChain, audit, sendMessage, appendEntry } = input;
  const id = ctx.sessionManager.getSessionId();
  const memory = memoryPort.create({ host: installHost(ctx), now });
  const context = contextPort.create(now);
  const learning = learningPort?.create({ sessionId: id, now }) ?? { dispose: () => undefined };
  const session: HostSession = {
    id,
    memory,
    askDecisions: createAskSessionMemory(),
    commandGrants: createSessionCommandGrants(),
    context,
    learning,
    runner: createStepRunner({
      currentGeneration: () => session.publication?.generation,
      runChain,
      now,
      ...(learning.stepRunner === undefined ? {} : { learning: learning.stepRunner }),
      onAudit: (event) => {
        if (event.kind === "node") {
          audit({
            kind: "chain-node",
            sessionId: session.id,
            generation: event.generation,
            stepKey: event.stepKey,
            captureDigest: event.captureDigest,
            nodeId: event.entry.nodeId,
            outcome: event.entry.outcome,
            ...(event.entry.reason === undefined ? {} : { reason: event.entry.reason }),
          });
        } else if (event.kind === "call-change") {
          audit({
            kind: "call-change",
            sessionId: session.id,
            generation: event.generation,
            stepKey: event.stepKey,
            captureDigest: event.captureDigest,
            changes: event.changes.map((change) => ({
              toolCallId: change.toolCallId,
              nodeId: change.nodeId,
              revision: change.revision,
              decision: change.decision,
              ...(change.reason === undefined ? {} : { reason: change.reason }),
            })),
          });
        } else if (event.kind === "review-change") {
          audit({
            kind: "review-change",
            sessionId: session.id,
            generation: event.generation,
            stepKey: event.stepKey,
            captureDigest: event.captureDigest,
            changes: event.changes.map((change) => ({
              toolCallId: change.toolCallId,
              nodeId: change.nodeId,
              revision: change.revision,
              decision: change.decision,
              ...(change.reason === undefined ? {} : { reason: change.reason }),
            })),
          });
        }
      },
    }),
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
    generation: 0,
    invalidationRevision: 0,
    currentRefs: 0,
    reload: Promise.resolve(),
    retired: new Map(),
    prepared: new Map(),
    preparing: new Map(),
    preparedByCall: new Map(),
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
    readonly disposePublication: (session: HostSession, publication: PermissionPublication, area: string) => void;
  },
): Promise<void> {
  if (session.disposed) return;
  session.disposed = true;
  session.invalidationRevision += 1;
  for (const preparing of session.preparing.values()) preparing.cancel("session-disposed");
  session.preparing.clear();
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
  if (current !== undefined) {
    const refs = session.currentRefs;
    session.currentRefs = 0;
    if (refs === 0) input.disposePublication(session, current, "publication-shutdown");
    else session.retired.set(current.generation, { publication: current, refs });
  }
  for (const [generation, entry] of [...session.retired]) {
    if (entry.refs !== 0) continue;
    session.retired.delete(generation);
    input.disposePublication(session, entry.publication, "publication-shutdown");
  }
  session.prepared.clear();
  session.preparedByCall.clear();
  session.pinned.clear();
  input.sessions.delete(session.id);
}

export function hostState(sessions: ReadonlyMap<string, HostSession>): HostState {
  const states: HostSessionState[] = [...sessions.values()].map((session) => {
    const counters = session.runner.state();
    return {
      sessionId: session.id,
      generation: session.generation,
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
