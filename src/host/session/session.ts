import type {
  ExtensionContext, ExtensionToolContext, ToolCallEvent, ToolExecutionStartEvent, ToolExecutionEndEvent,
} from "@earendil-works/pi-coding-agent";
import { AuditService, type AuditOptions } from "../../audit";
import type { AuditSinkPort } from "../../audit-events";
import { createReviewDebugAuditObserver } from "../../review-debug";
import { ApprovalChain } from "#approve-chain/index";
import { createStepPreparation } from "#approve-chain/services/node-loader/step-nodes";
import type { Sandbox } from "#sandbox/index";
import type { AnyToolDefinition } from "#sandbox/adapters/pi/execution-adapter";
import { formatPiSandboxError } from "../../error-format";
import { unpublishPermissionsService } from "../../service";
import type { SessionOptions } from "../pi/extension-ports";
import { onToolCall } from "../pi/tool-call";
import { blockedAnswer, toToolCallResult } from "../review/review-result";
import type { ReviewHost } from "../review/call-review";
import { reviewSandboxBypass, type SandboxBypassReviewInput } from "../review/sandbox-bypass-review";
import { approvalText, resolveApprovalLanguage } from "../ui/approval-i18n";
import { getActiveAgentName } from "./active-agent";
import { createSessionState, currentBranch, disposeSessionState, sessionStatus } from "./lifecycle";
import { createPublicationFactory } from "./publication";
import { ApprovalPublications } from "./publication-lifecycle";
import { createSessionRuntime, type SessionRuntime } from "./runtime";
import { effectiveMode, type SessionState, type PermissionMode } from "./state";

export interface SessionDependencies extends SessionOptions, Pick<ReviewHost, "pi"> {
  readonly agentDir: string;
  readonly auditObserver?: AuditSinkPort;
}

export class Session {
  get id() { return this.state.id; }
  private get ctx() { return this.state.ctx; }
  private readonly state: SessionState;
  private readonly review: ReviewHost;
  private readonly publications: ApprovalPublications;
  readonly sandbox?: Sandbox;
  private resources?: SessionRuntime;
  private closing?: Promise<void>;

  constructor(ctx: ExtensionContext, private readonly options: SessionDependencies) {
    const { pi } = options;
    let notified = false;
    const audit: AuditOptions = {
      agentDir: options.agentDir,
      onFailure: () => {
        if (notified) return;
        notified = true;
        this.warnAuditFailure();
      },
    };
    audit.observer = options.auditObserver ?? createReviewDebugAuditObserver(
      event => AuditService.debug(event, audit), () => audit.enabled !== false,
    );
    this.state = createSessionState(ctx, { ...options, audit });
    this.sandbox = options.sandbox?.createSandbox?.(this.id, this.snapshot);
    this.publications = new ApprovalPublications(
      options.publications ?? createPublicationFactory(this.runtime, audit), audit, options.sandbox,
      () => this.sandbox?.updateConfig(this.snapshot),
    );
    this.review = {
      pi, audit, publications: this.publications,
      chain: new ApprovalChain(createStepPreparation({ error: (id, area, error) => AuditService.error(id, area, error, audit) })),
      text: approvalText[resolveApprovalLanguage()],
      options: {
        sandbox: options.sandbox, humanUI: options.humanUI, promptTimeoutMs: options.promptTimeoutMs,
        resources: options.resources ?? (() => {
          const { workspaceDir, tempDir, normalizer, sessionRules, analysis } = this.runtime;
          return { workspaceDir, tempDir, analysis, pathSession: { workspaceDir, normalizer, sessionRules } };
        }),
      },
    };
  }

  private get runtime() {
    return this.resources ??= createSessionRuntime(this.state, {
      agentDir: this.options.agentDir, getAllTools: this.options.pi.getAllTools,
    });
  }

  updateContext(ctx: ExtensionContext) {
    this.state.ctx = ctx;
  }

  warnAuditFailure() {
    this.ctx.ui?.notify(formatPiSandboxError("The audit log could not be written; approval results are unaffected."), "warning");
  }

  get snapshot() { return this.runtime.snapshot; }
  get turnMode() { return this.state.turn?.mode; }
  getStatus() { return sessionStatus(this.state); }
  getMode() { return effectiveMode(this.state); }

  saveChanges(...args: Parameters<SessionRuntime["config"]["saveChanges"]>) {
    return this.runtime.config.saveChanges(...args);
  }

  async start() {
    if (this.closing) throw new Error("session-disposed");
    const ctx = this.ctx;
    if (this.sandbox) {
      this.runtime.reportConfig.report();
      this.runtime.reportPolicy.report(getActiveAgentName(ctx) ?? "");
      await this.sandbox.prepareRuntime(ctx, true);
    }
    await this.publications.ensure(ctx, this.state);
    if (!this.state.disposed) await this.sandbox?.start(ctx);
  }

  async changeMode(mode: PermissionMode | null) {
    if (this.closing) return;
    if (this.busy()) {
      this.state.selectedMode = mode;
      return;
    }
    delete this.state.selectedMode;
    await this.publications.applyMode(this.state, this.ctx, mode);
  }

  async selectModel(model: ExtensionContext["model"]) {
    if (this.busy()) {
      this.state.selectedModel = model;
      return;
    }
    delete this.state.selectedModel;
    await this.publications.ensure(this.ctx, this.state, { model });
  }

  async mcpChanged() {
    this.options.sandbox?.beginMcpChange?.(this.busy());
    await this.reload(true);
  }

  async reload(refreshMcp = false) {
    const session = this.state;
    if (session.disposed) return false;
    if (this.busy()) {
      session.refresh = refreshMcp ? "mcp" : session.refresh ?? "permissions";
      return true;
    }
    const previous = session.publication;
    const refresh = refreshMcp || this.publications.refreshNeeded(this.ctx, session) === "mcp" ? "mcp" : "permissions";
    delete session.refresh;
    const current = await this.publications.ensure(this.ctx, session, { refresh });
    return current !== undefined && current !== previous;
  }

  private busy(): boolean {
    const session = this.state;
    return session.turn !== undefined || session.turnTransition !== undefined ||
      session.reviewing > 0 || session.runner.state().activeSteps > 0;
  }

  private async preparePermissions(ctx: ExtensionContext, refresh: SessionState["refresh"]) {
    const session = this.state;
    const model = session.selectedModel;
    const mode = session.selectedMode;
    delete session.refresh;
    delete session.selectedModel;
    delete session.selectedMode;

    if (refresh || model || mode !== undefined) {
      await this.options.sandbox?.drainSession?.(session.id);
      if (session.disposed) return;
      if (mode !== undefined) await this.publications.applyMode(session, ctx, mode);
    }
    await this.publications.ensure(ctx, session, refresh || model ? { refresh, model, drained: true } : undefined);
  }

  private prepareStandalone(ctx: ExtensionContext) {
    const session = this.state;
    if (this.busy()) return session.turnTransition;
    const refresh = this.publications.refreshNeeded(ctx, session);
    if (!refresh && !session.selectedModel && session.selectedMode === undefined) return;
    return this.activate(ctx, refresh, false);
  }

  invalidate(reason: string): void {
    const session = this.state;
    this.review.chain.cancel(session.id);
    session.runner.invalidate();
    session.handledToolCallIds.clear();
    session.pinned.clear();
    try {
      this.options.sandbox?.invalidate?.(session.id);
    } catch (error) {
      AuditService.error(session.id, "sandbox-invalidate", error, this.review.audit);
    }
    AuditService.write({ kind: "invalidate", sessionId: session.id, reason }, this.review.audit);
  }

  private bindTurn() {
    const session = this.state;
    if (session.disposed) return;
    session.turn = {
      mode: session.publication === undefined ? undefined : effectiveMode(session),
      publication: session.publication,
    };
  }

  beginTurn() {
    const session = this.state;
    const ctx = this.ctx;
    if (session.turnTransition) return session.turnTransition.then(() => this.bindTurn());
    return this.activate(ctx, this.publications.refreshNeeded(ctx, session), true);
  }

  private activate(ctx: ExtensionContext, refresh: SessionState["refresh"], forTurn: boolean): Promise<void> {
    const session = this.state;
    const transition = Promise.resolve().then(async () => {
      try {
        await this.preparePermissions(ctx, refresh);
        if (session.publication !== undefined) await this.sandbox?.prepareTurn(ctx);
      } catch (error) {
        AuditService.error(session.id, "runtime-startup", error, this.review.audit);
        const previous = session.publication;
        session.publication = undefined;
        session.publicationBlocked = true;
        if (previous !== undefined) await this.publications.dispose(session, previous, "runtime-startup");
      }
      if (forTurn) this.bindTurn();
    }).finally(() => {
      if (session.turnTransition === transition) delete session.turnTransition;
    });
    session.turnTransition = transition;
    return transition;
  }

  endTurn(entryId?: string) {
    const session = this.state;
    session.failedBeforeExecution.clear();
    const turn = session.turn;
    delete session.turn;
    for (const id of this.review.chain.cancel(session.id, turn === undefined ? entryId : undefined)) {
      session.handledToolCallIds.add(id);
    }
  }

  agentStart() { this.state.agentRun ??= Promise.withResolvers<void>(); }

  agentEnd() {
    const running = this.state.agentRun;
    delete this.state.agentRun;
    if (running) setImmediate(running.resolve);
    this.endTurn();
    this.state.reminder.agentEnd(currentBranch(this.state));
  }

  userInput(text: string) {
    try { this.state.memory.noteUserInput(text); } catch { /* Capture fails closed. */ }
    this.invalidate("user-input");
  }

  historyChanged(reason: "session-tree" | "session-compact") {
    try {
      if (reason === "session-tree") this.state.memory.noteNavigation();
      else this.state.memory.requestHistoryRebuild();
    } catch { /* Capture fails closed. */ }
    this.invalidate(reason);
  }

  private async admitExecution(ctx: ExtensionContext, captured = false) {
    const session = this.state;
    if (session.disposed || (this.closing && !session.agentRun && !captured)) return;
    const preparing = captured ? session.turnTransition : this.prepareStandalone(ctx);
    if (preparing) await preparing;
    if (session.disposed) return;
    session.reviewing += 1;
    const release = () => { session.reviewing -= 1; };
    try {
      if (!captured && session.turn === undefined) await session.reload;
      if (!session.disposed) return release;
    } catch (error) {
      release();
      throw error;
    }
    release();
  }

  async reviewToolCall(event: ToolCallEvent) {
    const ctx = this.ctx;
    const release = await this.admitExecution(ctx, this.review.chain.has(this.id, event.toolCallId));
    if (!release) return toToolCallResult(blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE"));
    try {
      return await onToolCall(this.review, this.state, event, ctx);
    } finally {
      release();
    }
  }

  reviewBypass(input: SandboxBypassReviewInput, ctx: ExtensionToolContext) {
    return reviewSandboxBypass(this.review, this.state.disposed ? undefined : this.state, input, ctx);
  }

  async executeTool(tool: Pick<AnyToolDefinition, "execute">, ...args: Parameters<AnyToolDefinition["execute"]>) {
    // A captured call must use its existing binding, even while a reload waits for it to finish.
    if (this.sandbox?.hasBinding(args[0])) return tool.execute(...args);
    const release = await this.admitExecution(args[4]);
    if (!release) throw new Error("session-disposed");
    try {
      if (this.sandbox?.hasBinding(args[0])) throw new Error("tool execution is already bound");
      return await tool.execute(...args);
    } finally {
      release();
    }
  }

  recordExecution(event: ToolExecutionStartEvent | ToolExecutionEndEvent) {
    const ended = event.type === "tool_execution_end";
    if (ended && event.parentToolCallId === undefined && event.isError && event.durationMs === undefined) {
      this.state.failedBeforeExecution.add(event.toolCallId);
    }
    AuditService.write({
      kind: "execution", sessionId: this.id, toolCallId: event.toolCallId, toolName: event.toolName,
      ...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
      ...(ended ? { phase: "end", isError: event.isError === true } : { phase: "start" }),
    }, this.review.audit);
  }

  close(reason: string) {
    return this.closing ??= this.shutdown(reason);
  }

  private async shutdown(reason: string) {
    const session = this.state;
    try {
      if (reason === "reload") {
        if (session.agentRun) {
          session.refresh = "mcp";
          await session.agentRun.promise;
        }
        await this.options.sandbox?.drainSession?.(this.id);
      }
      this.review.chain.cancel(this.id);
      await disposeSessionState(session, {
        auditError: (id, area, error) => AuditService.error(id, area, error, this.review.audit),
        disposePublication: (target, publication, area) => this.publications.dispose(target, publication, area),
      });
    } finally {
      try {
        await this.sandbox?.close();
      } finally {
        this.review.audit.observer?.disposeSession?.(this.id);
        if (this.resources) {
          unpublishPermissionsService(this.id);
          this.resources.analysis.dispose();
          this.resources.sessionRules.shutdown();
        }
      }
    }
  }
}
