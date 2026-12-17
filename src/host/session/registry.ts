import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSessionRuntime, type SessionRuntime } from "./runtime";
import { unpublishPermissionsService } from "../../service";

import type { HostSession } from "./state";
import { createPiAdapter } from "../pi/adapter";
import { AuditService, type AuditConfig } from "../../audit";

interface Session {
  runtime?: SessionRuntime;
  approval?: HostSession;
}

export class SessionRegistry {
  readonly agentDir = getAgentDir();
  readonly audit: AuditService;
  readonly pi: ReturnType<typeof createPiAdapter>;
  private readonly sessions = new Map<string, Session>();

  constructor(api: ExtensionAPI, config: Omit<AuditConfig, "agentDir"> = {}) {
    this.pi = createPiAdapter(api);
    this.audit = new AuditService({ agentDir: this.agentDir, ...config });
  }

  private entry(id: string): Session {
    let session = this.sessions.get(id);
    if (!session) {
      session = {};
      this.sessions.set(id, session);
    }
    return session;
  }

  get(ctx: ExtensionContext): SessionRuntime {
    const entry = this.entry(ctx.sessionManager.getSessionId());
    const runtime = entry.runtime ??= createSessionRuntime(ctx, this);
    runtime.ctx = ctx;
    return runtime;
  }

  runtime(id: string) { return this.sessions.get(id)?.runtime; }
  approval(id: string) { return this.sessions.get(id)?.approval; }

  attach(session: HostSession) { this.entry(session.id).approval = session; }

  *approvals() {
    for (const entry of this.sessions.values()) if (entry.approval && !entry.approval.disposed) yield entry.approval;
  }

  getAllTools = () => this.pi.getAllTools();

  snapshot = (ctx: ExtensionContext) => this.get(ctx).snapshot;

  resources = (sessionId: string) => {
    const runtime = this.runtime(sessionId);
    if (!runtime) return undefined;
    const { workspaceDir, tempDir, normalizer, sessionRules } = runtime;
    return { workspaceDir, tempDir, analysis: runtime.analysis, pathSession: { workspaceDir, normalizer, sessionRules } };
  };

  dispose(id: string): boolean {
    const entry = this.sessions.get(id);
    if (!entry) return false;
    this.sessions.delete(id);
    this.audit.dispose(id);
    if (entry.runtime) {
      entry.runtime.disposed = true;
      unpublishPermissionsService(id);
      entry.runtime.analysis.dispose();
      entry.runtime.sessionRules.shutdown();
    }
    return true;
  }
}
