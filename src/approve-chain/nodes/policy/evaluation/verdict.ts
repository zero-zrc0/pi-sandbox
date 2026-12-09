/**
 * Verdict algebra of the approval responsibility chain (v4 §1).
 *
 * Every link of the chain states one opinion about one analysis unit: `pass`
 * (no opinion), `allow`, `ask`, `escalate` or `deny`. The runner composes those
 * opinions incrementally into a single {@link Verdict}; no link writes final
 * state.
 *
 * The composition is **last writer wins**: a later non-`pass` result replaces
 * the current verdict. There is no ask-sticky rule and no handler kind: the
 * order of the links alone expresses which opinion is stronger. Two properties
 * survive:
 *
 * - `deny` terminates the chain — the runner short-circuits it, so an already
 *   denied verdict is never revived.
 * - `escalate` is never downgraded to `ask`, and a later `allow` never resolves
 *   it: approving an escalation belongs to a reviewer or a user node, not to a
 *   rule grant inside the chain.
 *
 * `unknown` is the starting state ("no link has spoken yet"). A unit that ends
 * `unknown` is undecided; the policy node leaves such a call `unknown` and the
 * publisher maps it (`allow`, or `escalate` for a host-execution request).
 *
 * A link that throws or returns a malformed result is a fault, not an opinion:
 * the runner stops and the caller fails the step closed, so a broken plugin can
 * never widen access.
 */
import type { PermissionMode } from "../../../../contracts";
import type { Reason } from "../../../contracts";
import { isReasonCode } from "../../../contracts/decision-reasons";

/** What a link may state about one unit. `unknown` is the initial state only. */
export type Decision = "allow" | "ask" | "escalate" | "deny";

export type HandlerResult =
  | { readonly action: "pass" }
  | { readonly action: "allow"; readonly reason?: Reason }
  | { readonly action: "ask"; readonly reason: Reason }
  | { readonly action: "escalate"; readonly reason: Reason }
  | { readonly action: "deny"; readonly reason: Reason };

export type VerdictState = "unknown" | Decision;

export interface Verdict {
  readonly state: VerdictState;
  /** Machine-readable reason for ask, escalate and deny outcomes. */
  readonly reason?: Reason;
  /** The id of the link that produced the current state. */
  readonly source: string;
}

/** The chain's starting point: no link has spoken. */
export const NO_VERDICT: Verdict = Object.freeze({
  state: "unknown",
  source: "",
});

export function allowVerdict(source: string): Verdict {
  return Object.freeze({ state: "allow", source });
}

export function unknownVerdict(reason: Reason | undefined, source: string): Verdict {
  return Object.freeze({
    state: "unknown",
    ...(reason === undefined ? {} : { reason }),
    source,
  });
}

export function askVerdict(reason: Reason, source: string): Verdict {
  return Object.freeze({ state: "ask", reason, source });
}

export function escalateVerdict(reason: Reason, source: string): Verdict {
  return Object.freeze({ state: "escalate", reason, source });
}

export function denyVerdict(reason: Reason, source: string): Verdict {
  return Object.freeze({ state: "deny", reason, source });
}

/** Reviewers may assess any pending ask or escalation. */
export function isResolverEligible(verdict: Verdict): boolean {
  return verdict.state === "ask" || verdict.state === "escalate";
}

/**
 * Compose one link's result into the running verdict. The caller short-circuits
 * `deny` before this, so `current` never holds a deny here.
 */
export function composeVerdict(
  current: Verdict,
  result: HandlerResult,
  source: string,
): Verdict {
  if (current.state === "deny") return current;
  switch (result.action) {
    case "pass":
      return current;
    case "allow":
      // An allow opinion cannot resolve an escalation: an escalated call is
      // only approved by a reviewer or a user node, never by a rule grant.
      return current.state === "escalate" ? current : allowVerdict(source);
    case "ask":
      // No downgrade: an escalation stays an escalation until something
      // resolves it to allow or deny.
      return current.state === "escalate" ? current : askVerdict(result.reason, source);
    case "escalate":
      return escalateVerdict(result.reason, source);
    case "deny":
      return denyVerdict(result.reason, source);
    default:
      return current;
  }
}

const VERDICT_RANK: Readonly<Record<VerdictState, number>> = Object.freeze({
  deny: 4,
  escalate: 3,
  ask: 2,
  allow: 1,
  unknown: 0,
});

/**
 * Fold the unit verdicts of one call: `deny > escalate > ask > allow >
 * unknown`. Units are independent facts, so one unit always keeps the strongest
 * outcome of the call; this is deliberately stronger than the mutable
 * node-to-node override, where a later link may replace an earlier opinion.
 */
export function strongestVerdict(verdicts: readonly Verdict[]): Verdict {
  let strongest = NO_VERDICT;
  for (const verdict of verdicts) {
    if (VERDICT_RANK[verdict.state] > VERDICT_RANK[strongest.state]) strongest = verdict;
  }
  return strongest;
}

/** Runtime shape check for results that may come from a user handler. */
export function isHandlerResult(value: unknown): value is HandlerResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as {
    readonly action?: unknown;
    readonly reason?: unknown;
  };
  if (
    candidate.action !== "pass" &&
    candidate.action !== "allow" &&
    candidate.action !== "ask" &&
    candidate.action !== "escalate" &&
    candidate.action !== "deny"
  ) {
    return false;
  }
  if (candidate.action === "pass") {
    // A pass carries no opinion; extra fields would be silently dropped.
    return candidate.reason === undefined;
  }
  if (candidate.reason !== undefined && !isReason(candidate.reason)) return false;
  if (candidate.action !== "allow" && candidate.reason === undefined) return false;
  return true;
}

function isReason(value: unknown): value is Reason {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const hasDetail = Object.hasOwn(record, "detail");
  const keys = Object.keys(record);
  return keys.length === (hasDetail ? 2 : 1) &&
    isReasonCode(record.code) &&
    (!hasDetail || typeof record.detail === "string");
}

/** Re-exported for handlers that only need the mode type. */
export type { PermissionMode };

