import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PermissionExtension } from "../pi/extension-ports";
import { runtimeFor, type SessionRuntime } from "./runtime";
import { watchConfig } from "./watch-config";
import { unpublishPermissionsService } from "../../service";

export class SessionRegistry {
  readonly agentDir = getAgentDir();
  private readonly sessions = new Map<string, SessionRuntime>();
  private readonly watchers = new Map<string, () => void>();

  constructor(private readonly tools: Pick<ExtensionAPI, "getAllTools">) {}

  get runtimes(): ReadonlyMap<string, SessionRuntime> {
    return this.sessions;
  }

  get(ctx: ExtensionContext): SessionRuntime {
    return runtimeFor(this.sessions, ctx, this);
  }

  getAllTools = () => this.tools.getAllTools();

  snapshot = (ctx: ExtensionContext) =>
    this.get(ctx).owner.snapshot({ sessionId: ctx.sessionManager.getSessionId() });

  paths = (sessionId: string) => {
    const runtime = this.sessions.get(sessionId);
    if (!runtime) return undefined;
    const { workspaceDir, tempDir, normalizer, sessionRules } = runtime;
    return { workspaceDir, tempDir, pathSession: { workspaceDir, normalizer, sessionRules } };
  };

  watch(ctx: ExtensionContext, host: Pick<PermissionExtension, "reload">): void {
    const runtime = this.get(ctx);
    this.watchers.get(runtime.id)?.();
    this.watchers.set(runtime.id, watchConfig(runtime, this.agentDir, ctx.cwd, host));
  }

  dispose(id: string): boolean {
    const runtime = this.sessions.get(id);
    if (runtime === undefined || runtime.disposed) return false;
    runtime.disposed = true;
    this.watchers.get(id)?.();
    this.watchers.delete(id);
    unpublishPermissionsService(id);
    runtime.sessionRules.shutdown();
    this.sessions.delete(id);
    return true;
  }
}
