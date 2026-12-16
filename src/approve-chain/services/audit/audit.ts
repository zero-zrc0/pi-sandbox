/**
 * Approval chain audit log.
 *
 * The log records structural facts only: which node ran, which calls changed,
 * which original call became final, which human prompt was shown and which
 * model request was actually sent. It never stores original argument bodies,
 * reviewer transcripts or credentials. Events are bounded in memory; an
 * optional sink receives the same sanitized event objects.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChainAuditEntry, ChainCallChange, ChainReviewChange } from "#approve-chain/runtime/run-step-chain";
import type { CallDecisionState, FinalCallResult, Reason } from "#approve-chain/contracts";

export type StepAuditEntry =
  | { readonly kind: "node"; readonly entry: ChainAuditEntry }
  | { readonly kind: "call-change"; readonly changes: readonly ChainCallChange[] }
  | { readonly kind: "review-change"; readonly changes: readonly ChainReviewChange[] };

type StepAuditIdentity = {
  readonly sessionId: string;
  readonly stepKey: string;
};

type StepAuditEvent = StepAuditIdentity & StepAuditEntry;

export type ApprovalChainAuditEvent = Extract<StepAuditEvent, { kind: "call-change" | "review-change" }>
  | (StepAuditIdentity & {
      readonly kind: "chain-node";
      readonly nodeId: string;
      readonly outcome: ChainAuditEntry["outcome"];
      readonly reason?: Reason;
    });

type AuditWriter = (event: ApprovalChainAuditEvent) => void;
const writers = new AsyncLocalStorage<AuditWriter | undefined>();

export function withStepAudit<T>(writer: AuditWriter | undefined, work: () => T): T {
  return writers.run(writer, work);
}

const AUDIT_OMISSION = "…";

function sanitizeAuditText(reason: string): string {
  return reason
    .replace(/`[^`\n]*`/g, AUDIT_OMISSION)
    .replace(/(command\s*:)[^\n]*/gi, `$1 ${AUDIT_OMISSION}`)
    .replace(/^(structure:bash:\d+):[\s\S]*$/, `$1:${AUDIT_OMISSION}`);
}

export function sanitizeAuditReason(reason: Reason): Reason;
export function sanitizeAuditReason(reason: string | Reason): string | Reason;
export function sanitizeAuditReason(reason: string | Reason): string | Reason {
  if (typeof reason === "string") return sanitizeAuditText(reason);
  if (reason.detail === undefined) return reason;
  return Object.freeze({ ...reason, detail: sanitizeAuditText(reason.detail) });
}

function sanitizeChanges<Event extends Extract<StepAuditEvent, { kind: "call-change" | "review-change" }>>(
  event: Event,
): Event {
  return {
    ...event,
    changes: Object.freeze(event.changes.map((change) => Object.freeze({
      ...change,
      ...(change.reason === undefined ? {} : { reason: sanitizeAuditReason(change.reason) }),
    }))),
  };
}

export function recordStepAudit(event: StepAuditEvent): void {
  const sink = writers.getStore();
  if (sink === undefined) return;
  try {
    if (event.kind === "node") {
      const { nodeId, outcome, reason } = event.entry;
      sink({
        kind: "chain-node",
        sessionId: event.sessionId,
        stepKey: event.stepKey,
        nodeId,
        outcome,
        ...(reason === undefined ? {} : { reason: sanitizeAuditReason(reason) }),
      });
    } else {
      sink(sanitizeChanges(event));
    }
  } catch {
    // Audit failures never change an approval decision.
  }
}

export type ApprovalAuditEvent =
  | {
      readonly kind: "node-start";
      readonly at: number;
      readonly stepKey: string;
      readonly nodeId: string;
      readonly position: ChainAuditEntry["position"];
      readonly priority: number | null;
      readonly revision: number;
    }
  | {
      readonly kind: "node";
      readonly at: number;
      readonly stepKey: string;
      readonly nodeId: string;
      readonly position: ChainAuditEntry["position"];
      readonly priority: number | null;
      readonly revisionBefore: number;
      readonly revisionAfter: number;
      readonly outcome: ChainAuditEntry["outcome"];
      /** Sanitized fault reason; present only when the node ended in a fault. */
      readonly reason?: string;
    }
  | {
      /** One accepted call decision, from the revision it produced. */
      readonly kind: "call-change";
      readonly at: number;
      readonly stepKey: string;
      readonly toolCallId: string;
      readonly nodeId: string;
      readonly revision: number;
      readonly decision: CallDecisionState;
      readonly reason?: string;
    }
  | {
      /** One accepted call review, from the revision it produced. */
      readonly kind: "review-change";
      readonly at: number;
      readonly stepKey: string;
      readonly toolCallId: string;
      readonly nodeId: string;
      readonly revision: number;
      readonly decision: "approve" | "deny";
      readonly reason?: string;
    }
  | {
      readonly kind: "call";
      readonly at: number;
      readonly stepKey: string;
      readonly toolCallId: string;
      readonly decision: FinalCallResult["decision"];
      readonly revision: number;
      readonly reasons: readonly string[];
    }
  | {
      readonly kind: "human";
      readonly at: number;
      readonly stepKey: string;
      readonly toolCallId: string;
      readonly phase: "prompt" | "response" | "unavailable";
      readonly decision?: "approve" | "deny" | "cancel";
      /** True when the prompt asked about an unresolved host-execution escalation. */
      readonly escalation: boolean;
      readonly reason?: string;
    }
  | {
      readonly kind: "model";
      readonly at: number;
      readonly stepKey: string;
      readonly nodeId: string;
      readonly owner: string;
      readonly requests: number;
      readonly outcome: "sent" | "failed";
    }
  | {
      readonly kind: "execution";
      readonly at: number;
      readonly stepKey: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly phase: "start" | "end";
      readonly isError?: boolean;
    }
  | {
      readonly kind: "lifecycle";
      readonly at: number;
      readonly action: "publish" | "reload" | "invalidate" | "dispose";
      readonly detail?: string;
    };

export interface ApprovalAuditLog {
  record(event: ApprovalAuditEvent): void;
  snapshot(): readonly ApprovalAuditEvent[];
  size(): number;
  dispose(): void;
}

export interface ApprovalAuditLogOptions {
  readonly now?: () => number;
  readonly maxEvents?: number;
  readonly sink?: (event: ApprovalAuditEvent) => void;
}

const DEFAULT_MAX_EVENTS = 4_096;

export function createApprovalAuditLog(
  options: ApprovalAuditLogOptions = {},
): ApprovalAuditLog {
  const now = options.now ?? Date.now;
  const maxEvents = Number.isSafeInteger(options.maxEvents) && options.maxEvents! > 0
    ? options.maxEvents!
    : DEFAULT_MAX_EVENTS;
  const events: ApprovalAuditEvent[] = [];
  let disposed = false;

  function record(event: ApprovalAuditEvent): void {
    if (disposed) return;
    const stamped = Object.freeze({ ...event, at: now() }) as ApprovalAuditEvent;
    events.push(stamped);
    if (events.length > maxEvents) events.shift();
    if (options.sink !== undefined) {
      try {
        options.sink(stamped);
      } catch {
        // A broken audit sink never changes an approval decision.
      }
    }
  }

  return {
    record,
    snapshot: () => Object.freeze([...events]),
    size: () => events.length,
    dispose: () => {
      disposed = true;
      events.length = 0;
    },
  };
}
