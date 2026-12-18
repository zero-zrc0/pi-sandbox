import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Session, type SessionDependencies } from "./session";

export class SessionRegistry {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly dependencies: SessionDependencies) {
    dependencies.audit.onFailure = id => this.find(id)?.warnAuditFailure();
  }

  get(ctx: ExtensionContext): Session {
    const id = ctx.sessionManager.getSessionId();
    let session = this.sessions.get(id);
    if (!session) {
      session = new Session(ctx, this.dependencies);
      this.sessions.set(id, session);
    } else {
      session.updateContext(ctx);
    }
    return session;
  }

  find(id: string) { return this.sessions.get(id); }

  values() { return this.sessions.values(); }

  async close(id: string, reason: string): Promise<void> {
    const session = this.find(id);
    if (!session) return;
    try {
      await session.close(reason);
    } finally {
      if (this.find(id) === session) this.sessions.delete(id);
    }
  }
}
