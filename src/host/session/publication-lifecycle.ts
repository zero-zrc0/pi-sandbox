import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AuditService } from "../../audit";
import type { PreparedPublicationConfiguration, PublicationFactoryPort, PublicationSession } from "../pi/extension-ports";
import type { McpConfigurationCandidate, SandboxPort } from "../review/call-review";
import { resolveOwner } from "./active-agent";
import { setHostSessionMode } from "./lifecycle";
import { effectiveMode, type SessionState, type PermissionMode, type PermissionPublication } from "./state";

export class ApprovalPublications {
  private readonly lifetimes = new WeakMap<PermissionPublication, AbortController>();

  constructor(
    private readonly factory: PublicationFactoryPort,
    private readonly audit: AuditService,
    private readonly sandbox?: SandboxPort,
  ) {}

  signal(publication: PermissionPublication) {
    return this.lifetimes.get(publication)?.signal;
  }

  refreshNeeded(ctx: ExtensionContext, session: SessionState) {
    const files = this.factory.changes?.(ctx);
    return files === "mcp" ? files : session.refresh ?? files;
  }

  async applyMode(session: SessionState, ctx: ExtensionContext, mode: PermissionMode | null) {
    this.factory.setMode?.(ctx, mode);
    setHostSessionMode(session, mode, this.audit.write);
    await this.sandbox?.configurationChanged?.(session.id);
  }

  async dispose(session: SessionState, publication: PermissionPublication, area: string): Promise<void> {
    this.lifetimes.get(publication)?.abort();
    try {
      await publication.dispose();
    } catch (error) {
      this.audit.error(session.id, area, error);
    }
  }

  ensure(
    ctx: ExtensionContext,
    session: SessionState,
    update?: {
      readonly refresh?: SessionState["refresh"];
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
      if (update?.refresh && this.factory.prepareReload !== undefined) {
        try {
          prepared = await this.factory.prepareReload(ctx, session.id);
        } catch (error) {
          this.audit.error(session.id, "publication-prepare", error);
          return session.publication;
        }
        if (prepared === undefined) {
          this.audit.error(session.id, "publication-prepare", "reload candidate is unavailable");
          return session.publication;
        }
      }
      let mcp: McpConfigurationCandidate | undefined;
      try {
        if (update && !update.drained) await this.sandbox?.drainSession?.(session.id);
        if (session.disposed) return undefined;
        mcp = this.sandbox?.prepareMcpConfiguration?.(ctx, refreshMcp);
      } catch (error) {
        this.audit.error(session.id, "publication-prepare", error);
        return session.publication;
      }
      if (prepared !== undefined && !prepared.commit()) {
        this.audit.error(session.id, "publication-commit", "reload candidate was superseded");
        return session.publication;
      }
      const previous = session.publication;
      const previousMode = effectiveMode(session);
      session.publication = undefined;
      if (previous !== undefined) await this.dispose(session, previous, "publication-restart");
      if (session.disposed) return undefined;
      let next: PermissionPublication;
      try {
        if (update?.refresh) await this.sandbox?.configurationChanged?.(session.id);
        next = await this.factory.publish({
          ctx,
          model: modelSnapshot,
          session: sessionPort,
          ...(mcp === undefined ? {} : { mcpServerNames: mcp.names }),
          ...(prepared === undefined ? {} : { configuration: prepared.configuration }),
        });
      } catch (error) {
        this.audit.error(session.id, "publication-startup", error);
        session.publicationBlocked = true;
        return undefined;
      }
      if (session.disposed) {
        await this.dispose(session, next, "publication-shutdown");
        return undefined;
      }
      mcp?.commit();
      this.lifetimes.set(next, new AbortController());
      session.publication = next;
      session.publicationBlocked = false;
      const mode = effectiveMode(session) ?? next.mode;
      if (previousMode === undefined || previousMode !== mode) {
        const revision = session.reminder.noteModeChange(mode);
        this.audit.write({ kind: "mode-reminder", sessionId: session.id, revision, mode, sent: false });
      }
      this.audit.write({ kind: "publication", sessionId: session.id, mode });
      if (update?.refresh) {
        try {
          this.factory.didReload?.(ctx, session.id);
        } catch (error) {
          this.audit.error(session.id, "publication-notify", error);
        }
      }
      if (refreshMcp) {
        try { await this.sandbox?.refreshMcp?.(ctx); }
        catch (error) {
          this.audit.error(session.id, "mcp-startup", error);
          session.publication = undefined;
          session.publicationBlocked = true;
          await this.dispose(session, next, "mcp-startup");
          return undefined;
        }
      }
      return next;
    });
    session.reload = task.then(() => undefined, () => undefined);
    return task;
  }
}
