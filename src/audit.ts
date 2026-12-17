import type { AuditEvent, AuditSinkPort } from "./audit-events";
import { createReviewDebugAuditObserver, writeReviewDebug, type ReviewDebugSink } from "./review-debug";
import { resolveDebugLogFile } from "#config/config-paths";

export interface AuditConfig {
  readonly agentDir: string;
  readonly output?: ReviewDebugSink;
  readonly observer?: AuditSinkPort;
}

export class AuditService {
  private readonly disabled = new Set<string>();
  private readonly notified = new Set<string>();
  private readonly sink: AuditSinkPort;
  private readonly output: ReviewDebugSink;
  onFailure?: (sessionId: string) => void;

  constructor(config: AuditConfig) {
    const file = resolveDebugLogFile(config.agentDir);
    this.output = config.output ?? { write: event => writeReviewDebug(event, file) };
    this.sink = config.observer ?? createReviewDebugAuditObserver(this.debug, id => !this.disabled.has(id));
  }

  configure(sessionId: string, enabled: boolean) {
    if (enabled) this.disabled.delete(sessionId);
    else this.disabled.add(sessionId);
  }

  dispose(sessionId: string) {
    this.disabled.delete(sessionId);
    this.notified.delete(sessionId);
    this.sink.disposeSession?.(sessionId);
  }

  private failed(id: string) {
    if (this.notified.has(id)) return;
    this.notified.add(id);
    try { this.onFailure?.(id); } catch { /* Notifications cannot affect approval. */ }
  }

  debug = (event: Record<string, unknown>) => {
    const id = String(event.sessionId);
    if (this.disabled.has(id)) return;
    try { this.output.write(event); } catch { this.failed(id); }
  };

  write = (event: AuditEvent) => {
    if (this.disabled.has(event.sessionId)) return;
    try { this.sink.write(event); } catch { this.failed(event.sessionId); }
  };

  error = (sessionId: string, area: string, error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    this.write({ kind: "error", sessionId, area, detail: detail.slice(0, 2_000) });
  };
}
