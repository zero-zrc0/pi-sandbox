import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AuditEvent, AuditSinkPort } from "./audit-events";
import { createReviewDebugAuditObserver, writeReviewDebug, type ReviewDebugSink } from "./review-debug";
import { resolveDebugLogFile } from "#config/config-paths";

export interface AuditOptions {
  enabled?: boolean;
  readonly agentDir?: string;
  readonly output?: ReviewDebugSink;
  observer?: AuditSinkPort;
  readonly onFailure?: (sessionId: string) => void;
}

export class AuditService {
  private static failed(sessionId: string, options: AuditOptions) {
    try { options.onFailure?.(sessionId); } catch { /* Notifications cannot affect approval. */ }
  }

  static debug(event: Record<string, unknown>, options: AuditOptions = {}): void {
    if (options.enabled === false) return;
    try {
      if (options.output) options.output.write(event);
      else writeReviewDebug(event, resolveDebugLogFile(options.agentDir ?? getAgentDir()));
    } catch { this.failed(String(event.sessionId), options); }
  }

  static write(event: AuditEvent, options: AuditOptions = {}): void {
    if (options.enabled === false) return;
    try {
      const observer = options.observer ?? createReviewDebugAuditObserver(entry => this.debug(entry, options), () => true);
      observer.write(event);
    } catch { this.failed(event.sessionId, options); }
  }

  static error(sessionId: string, area: string, error: unknown, options: AuditOptions = {}): void {
    const detail = error instanceof Error ? error.message : String(error);
    this.write({ kind: "error", sessionId, area, detail: detail.slice(0, 2_000) }, options);
  }
}
