import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { modeReminderText } from "../session/mode-reminder";
import { currentBranch, disposeHostSession } from "../session/lifecycle";

import type { HostRuntime } from "./host-runtime";
import type { SessionManager } from "../session/manager";
import { onToolCall } from "./tool-call";
import { registerToolExecution } from "./tool-execution";

export function installEvents(api: ExtensionAPI, host: HostRuntime, sessionManager: SessionManager): void {
  const { options, chain, sessions, runningAgents, finishAgent, now, auditError } = host;
  const {
    ensureSession, disposePublication, ensurePublication, busy,
    publishForNewBatches, queueUpdate, invalidateHost, activate,
  } = sessionManager;

  host.bindApi(api);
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

  api.on("tool_call", (event, ctx) => onToolCall(host, sessionManager, event, ctx));
  registerToolExecution(api, host);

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
