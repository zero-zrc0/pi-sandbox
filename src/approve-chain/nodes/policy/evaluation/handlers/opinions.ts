/**
 * Adapters from an already-computed per-call opinion to a chain link.
 *
 * Three sources keep their existing evaluators but must stop writing final
 * decisions: the configured shell policy (`builtin/powershell` /
 * `builtin/external-command`), the tool assessment, and the mode's
 * `uncertain`/`unmatched` overrides. The policy node computes their opinions
 * once per call (that is where the facts live) and hands them to these thin
 * links, so the composition still happens in one place.
 *
 * A key of `"*"` means "every unit of the call"; anything else is a unitId.
 */
import type { ApprovalContext } from "../facts";
import type { Handler } from "../run";
import type { Decision, HandlerResult } from "../verdict";
import type { Reason } from "../../../../contracts";

export const SHELL_POLICY_RESTRICTION_PRIORITY = 25;
export const SHELL_POLICY_GRANT_PRIORITY = 26;
export const ASSESSMENT_RESTRICTION_PRIORITY = 27;
export const ASSESSMENT_GRANT_PRIORITY = 28;
export const MODE_OVERRIDE_PRIORITY = 5;

export interface UnitOpinion {
  /** A precomputed opinion; `escalate` is reserved for the chain links. */
  readonly decision: Exclude<Decision, "escalate">;
  readonly reason?: Reason;
  readonly unmatched?: boolean;
}

const EVERY_UNIT = "*";

function opinionFor(
  opinions: ReadonlyMap<string, UnitOpinion>,
  context: ApprovalContext,
): UnitOpinion | undefined {
  return opinions.get(context.unit.unitId) ?? opinions.get(EVERY_UNIT);
}

function resultOf(opinion: UnitOpinion, action: Decision): HandlerResult {
  if (action === "allow") return { action };
  const reason = opinion.reason ?? { code: "UNKNOWN_DENIED" as const };
  return action === "escalate"
    ? { action, reason }
    : { action: action as "ask" | "deny", reason };
}

interface OpinionHandlerOptions {
  readonly id: string;
  readonly priority: number;
  readonly opinions: ReadonlyMap<string, UnitOpinion>;
}

/**
 * Only the tightening half: `deny` stays a deny, `ask` stays an ask, `allow`
 * is somebody else's business.
 */
export function createOpinionRestrictionHandler(options: OpinionHandlerOptions): Handler {
  return Object.freeze({
    id: options.id,
    priority: options.priority,
    evaluate: (context: ApprovalContext): HandlerResult => {
      const opinion = opinionFor(options.opinions, context);
      if (opinion === undefined || opinion.decision === "allow") return { action: "pass" };
      return resultOf(opinion, opinion.decision);
    },
  });
}

/** Only the widening half: an `allow` opinion, nothing else. */
export function createOpinionGrantHandler(options: OpinionHandlerOptions): Handler {
  return Object.freeze({
    id: options.id,
    priority: options.priority,
    evaluate: (context: ApprovalContext): HandlerResult => {
      const opinion = opinionFor(options.opinions, context);
      if (opinion === undefined || opinion.decision !== "allow") return { action: "pass" };
      return resultOf(opinion, "allow");
    },
  });
}

/**
 * The mode's configured `uncertain`/`unmatched` override is a base attitude: it
 * replaces what `mode-base` said for that unit. A later link may still replace
 * it; `deny` short-circuits the chain.
 */
export function createModeOverrideHandler(options: {
  readonly priority?: number;
  readonly overrides: ReadonlyMap<string, UnitOpinion>;
}): Handler {
  return Object.freeze({
    id: "builtin/mode-override",
    priority: options.priority ?? MODE_OVERRIDE_PRIORITY,
    evaluate: (context: ApprovalContext): HandlerResult => {
      const override = opinionFor(options.overrides, context);
      if (override === undefined) return { action: "pass" };
      return resultOf(override, override.decision);
    },
  });
}
