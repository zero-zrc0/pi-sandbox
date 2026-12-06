/**
 * The one module that owns the capture/state identity sets and the small
 * helpers the contract modules share.
 *
 * `CAPTURES` is filled by `captureStep` and read by `prepareStep`; `STATES` is
 * filled by `prepareStep` and `applyNodeResult` and read by `applyNodeResult`,
 * `readyCallResults`, `mapCallReview` and `publishFinalResults`. Identity is
 * object identity, so every contract module must import these exact instances.
 * Do not create a second set, a registry class or a state service.
 */
import type { JsonValue } from "../../json";
import { isReasonCode, type Reason } from "../reasons";
import {
  MAX_REASON_LENGTH,
  type CallDecision,
  type CallReason,
  type CallState,
  type Decision,
  type UnitState,
} from "./types";

/** Capture objects created by `captureStep` in this process. */
export const CAPTURES = new WeakSet<object>();
/** Step-state objects created by `prepareStep`/`applyNodeResult` in this process. */
export const STATES = new WeakSet<object>();

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function isDecision(value: unknown): value is Decision {
  return value === "allow" || value === "ask" || value === "deny";
}

export function isCallDecision(value: unknown): value is CallDecision {
  return isDecision(value) || value === "escalate";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) =>
    Object.prototype.hasOwnProperty.call(value, key));
}

export function validatedReason(value: unknown): Reason | undefined {
  if (!isRecord(value)) return undefined;
  const hasDetail = Object.prototype.hasOwnProperty.call(value, "detail");
  if (!hasExactKeys(value, hasDetail ? ["code", "detail"] : ["code"])) return undefined;
  if (!isReasonCode(value.code) || (hasDetail && typeof value.detail !== "string")) {
    return undefined;
  }
  const detail = value.detail as string | undefined;
  const clippedDetail = detail !== undefined && detail.length > MAX_REASON_LENGTH
    ? `${detail.slice(0, MAX_REASON_LENGTH - 3)}...`
    : detail;
  return freezeTree({
    code: value.code,
    ...(clippedDetail === undefined ? {} : { detail: clippedDetail }),
  });
}

export function freezeTree<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}

export function jsonBytes(value: JsonValue): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export function summaryReason(unit: UnitState): CallReason {
  return freezeTree({
    unitId: unit.unitId,
    decision: unit.decision,
    ...(unit.decision === "deny" ? { nodeId: unit.source } : {}),
    ...(unit.askFor === undefined ? {} : { askFor: unit.askFor }),
    ...(unit.reason === undefined ? {} : { reason: unit.reason }),
    ...(unit.review === undefined ? {} : {
      review: {
        decision: unit.review.decision,
        nodeId: unit.review.nodeId,
        ...(unit.review.reason === undefined ? {} : { reason: unit.review.reason }),
      },
    }),
  });
}

export function callDenied(call: CallState): boolean {
  return call.units.some((unit) => unit.decision === "deny" || unit.review?.decision === "deny");
}

export function isInitialUnit(unit: UnitState): boolean {
  return unit.history.length === 1 && unit.history[0]?.nodeId === "structure-analysis";
}
