import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, extname, join } from "node:path";
import { homedir } from "node:os";
import type { AuditEvent, AuditSinkPort } from "./host/extension-ports";
import type { Reason } from "#approve-core/contracts";
import { BUILTIN_REVIEW_DEBUG_NODE } from "#approve-core/node-ids";

const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** Largest request/response payload kept verbatim; a larger one becomes a preview. */
const MAX_DEBUG_PAYLOAD_BYTES = 1024 * 1024;
const DEBUG_PAYLOAD_PREVIEW_CHARS = 4_000;

/** Largest tool-argument snapshot kept verbatim on a deny line. */
const MAX_ARGUMENT_BYTES = 16 * 1024;
const ARGUMENT_PREVIEW_CHARS = 2_000;

/** Longest reason detail one line keeps. */
const MAX_REASON_CHARS = 2_000;

/** Denied units kept only to name the deciding node on the deny line. */
const MAX_TRAILS = 512;
const MAX_TRAIL_UNITS = 32;

export interface ReviewDebugSink {
  write(event: Record<string, unknown>): void;
}

export function isReviewDebugEnabled(nodes: readonly { readonly id: string; readonly enabled: boolean }[]): boolean {
  return nodes.find((node) => node.id === BUILTIN_REVIEW_DEBUG_NODE)?.enabled ?? true;
}

export function createReviewDebugReporter(sink?: ReviewDebugSink): (event: Record<string, unknown>) => void {
  if (sink === undefined) return () => undefined;
  return (event) => {
    try {
      sink.write(event);
    } catch {
      return;
    }
  };
}

function clipText(text: string, max = MAX_REASON_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/**
 * Flatten one reason into the two fields a log reader greps: the structural
 * code and the detail. A string reason carries the detail alone.
 */
function reasonFields(reason: string | Reason | undefined): Record<string, unknown> {
  if (reason === undefined) return {};
  if (typeof reason === "string") return { detail: clipText(reason) };
  return {
    code: reason.code,
    ...(reason.detail === undefined ? {} : { detail: clipText(reason.detail) }),
  };
}

interface UnitTrail {
  readonly unitId: string;
  readonly nodeId: string;
  readonly decision: string;
  readonly reason?: string | Reason;
}

interface CallTrail {
  readonly stepKey: string;
  readonly units: UnitTrail[];
}

function unitRecords(event: Extract<AuditEvent, { kind: "unit-change" }>): Record<string, unknown>[] {
  return event.changes.map((change) => ({
    event: "approval_chain",
    kind: "unit",
    sessionId: event.sessionId,
    generation: event.generation,
    stepKey: event.stepKey,
    captureDigest: event.captureDigest,
    toolCallId: change.toolCallId,
    unitId: change.unitId,
    nodeId: change.nodeId,
    decision: change.decision,
    ...reasonFields(change.reason),
  }));
}

function reviewRecords(event: Extract<AuditEvent, { kind: "review-change" }>): Record<string, unknown>[] {
  return event.changes.map((change) => ({
    event: "approval_chain",
    kind: "review",
    sessionId: event.sessionId,
    generation: event.generation,
    stepKey: event.stepKey,
    captureDigest: event.captureDigest,
    toolCallId: change.toolCallId,
    unitId: change.unitId,
    nodeId: change.nodeId,
    decision: change.decision,
    ...reasonFields(change.reason),
  }));
}

/**
 * One line that answers the whole question: which tool, with which arguments,
 * which node denied it and why. A block that never reached a chain node keeps
 * `source: "boundary"` and states the block code alone.
 */
function denyRecords(
  event: Extract<AuditEvent, { kind: "deny" }>,
  trail: CallTrail | undefined,
): Record<string, unknown>[] {
  const deniedUnits = trail === undefined ? [] : trail.units.filter((unit) => unit.decision === "deny");
  const nodeId = deniedUnits.at(-1)?.nodeId;
  return [{
    event: "deny",
    sessionId: event.sessionId,
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    source: deniedUnits.length === 0 ? "boundary" : "chain",
    ...(nodeId === undefined ? {} : { nodeId }),
    ...(trail === undefined ? {} : { stepKey: trail.stepKey }),
    ...reasonFields(event.reason),
    ...(deniedUnits.length === 0 ? {} : {
      reasons: deniedUnits.map((unit) => ({
        unitId: unit.unitId,
        nodeId: unit.nodeId,
        ...reasonFields(unit.reason),
      })),
    }),
    ...(event.arguments === undefined ? {} : {
      arguments: boundedValue(event.arguments, MAX_ARGUMENT_BYTES, ARGUMENT_PREVIEW_CHARS),
    }),
  }];
}

function auditRecords(event: AuditEvent, trail: CallTrail | undefined): Record<string, unknown>[] {
  switch (event.kind) {
    case "chain-node":
      return [{ event: "approval_chain", kind: event.kind, sessionId: event.sessionId,
        generation: event.generation, stepKey: event.stepKey, captureDigest: event.captureDigest, nodeId: event.nodeId, outcome: event.outcome,
        ...reasonFields(event.reason) }];
    case "step":
      return [{ event: "approval_chain", kind: event.kind, sessionId: event.sessionId,
        requestId: event.requestId, stepKey: event.stepKey, generation: event.generation,
        toolCallId: event.toolCallId, toolName: event.toolName, decision: event.decision,
        ...reasonFields(event.reason) }];
    case "human":
      return [{ event: "approval_chain", kind: event.kind, sessionId: event.sessionId,
        toolCallId: event.toolCallId, toolName: event.toolName, askFor: event.askFor,
        decision: event.decision, escalation: event.escalation }];
    case "publication":
      return [{ event: "approval_chain", kind: event.kind, sessionId: event.sessionId,
        generation: event.generation, mode: event.mode }];
    case "invalidate":
      return [{ event: "approval_chain", kind: event.kind, sessionId: event.sessionId, reason: event.reason }];
    case "execution":
      return [{ event: "approval_chain", kind: event.kind, sessionId: event.sessionId,
        phase: event.phase, toolCallId: event.toolCallId, toolName: event.toolName,
        ...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
        ...(event.isError === undefined ? {} : { isError: event.isError }) }];
    case "session-decision":
      return [{ event: "approval_chain", kind: event.kind, sessionId: event.sessionId,
        toolCallId: event.toolCallId, toolName: event.toolName, decision: event.decision,
        requestId: event.requestId }];
    case "unit-change":
      return unitRecords(event);
    case "review-change":
      return reviewRecords(event);
    case "deny":
      return denyRecords(event, trail);
    case "error":
      return [{ event: "approval_chain", kind: event.kind, sessionId: event.sessionId, area: event.area,
        detail: clipText(event.detail) }];
    default:
      return [];
  }
}

export function createReviewDebugAuditObserver(
  report: (event: Record<string, unknown>) => void,
  enabled: (sessionId: string) => boolean,
): AuditSinkPort {
  // Only the accepted unit decisions of a call still in flight; the deny line
  // consumes and drops the entry. A stale entry is bounded, never replayed.
  const trails = new Map<string, CallTrail>();
  const keyFor = (sessionId: string, toolCallId: string): string => JSON.stringify([sessionId, toolCallId]);

  function remember(
    sessionId: string,
    stepKey: string,
    change: { readonly toolCallId: string; readonly unitId: string; readonly nodeId: string;
      readonly decision: string; readonly reason?: string | Reason },
  ): void {
    const key = keyFor(sessionId, change.toolCallId);
    const previous = trails.get(key);
    const trail = previous?.stepKey === stepKey ? previous : { stepKey, units: [] as UnitTrail[] };
    if (change.decision === "deny") {
      if (trail.units.length === MAX_TRAIL_UNITS) trail.units.shift();
      trail.units.push({
        unitId: change.unitId,
        nodeId: change.nodeId,
        decision: change.decision,
        ...(change.reason === undefined ? {} : { reason: change.reason }),
      });
    }
    trails.set(key, trail);
    while (trails.size > MAX_TRAILS) {
      const oldest = trails.keys().next();
      if (oldest.done === true) break;
      trails.delete(oldest.value);
    }
  }

  return {
    write(event) {
      if (!enabled(event.sessionId)) return;
      // Unit decisions and call reviews both name the node behind a later deny.
      if (event.kind === "unit-change" || event.kind === "review-change") {
        for (const change of event.changes) remember(event.sessionId, event.stepKey, change);
      }
      const key = event.kind === "deny" || event.kind === "step"
        ? keyFor(event.sessionId, event.toolCallId)
        : undefined;
      if (event.kind === "step" && event.decision === "deny" && event.denials !== undefined) {
        trails.set(key!, {
          stepKey: event.stepKey,
          units: event.denials.slice(-MAX_TRAIL_UNITS).map((unit) => ({ ...unit, decision: "deny" })),
        });
      }
      const trail = event.kind === "deny" || event.kind === "step"
        ? trails.get(key!)
        : undefined;
      for (const record of auditRecords(event, trail)) report(record);
      if (event.kind === "deny") trails.delete(key!);
      else if (event.kind === "step" && event.decision !== "deny") trails.delete(key!);
    },
  };
}

/**
 * Keep one value valid JSON and bounded. A value that would be stored verbatim
 * is returned unchanged; an oversized one becomes a preview so the containing
 * line never degrades into `log-entry-too-large`.
 */
export function boundedValue(value: unknown, maxBytes: number, previewChars: number): unknown {
  let text: string;
  try {
    text = JSON.stringify(value) ?? "null";
  } catch {
    return { unserializable: true };
  }
  const bytes = Buffer.byteLength(text);
  if (bytes <= maxBytes) return value;
  return { truncated: true, bytes, preview: text.slice(0, previewChars) };
}

export function boundedDebugPayload(value: unknown): unknown {
  return boundedValue(value, MAX_DEBUG_PAYLOAD_BYTES, DEBUG_PAYLOAD_PREVIEW_CHARS);
}

/** Append one JSONL line. Hosts pass `paths.debugLogFile`; the argument defaults to the legacy location. */
export function writeReviewDebug(
  event: Record<string, unknown>,
  file = join(homedir(), ".pi", "agent", "pi-sandbox", "debug.txt"),
): void {
  let line = `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`;
  if (Buffer.byteLength(line) > MAX_LOG_BYTES) {
    line = `${JSON.stringify({ time: new Date().toISOString(), event: "log-entry-too-large" })}\n`;
  }
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true });
  if (existsSync(file) && statSync(file).size + Buffer.byteLength(line) > MAX_LOG_BYTES) {
    const extension = extname(file);
    renameSync(file, join(directory, `${basename(file, extension)}-${Date.now()}-${randomUUID()}${extension}`));
  }
  appendFileSync(file, line);
}
