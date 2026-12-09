/**
 * `danger-intent` — the built-in danger families (v4 §3, priority 30).
 *
 * Detection is `nodes/policy/evaluation/danger.ts`; this link only translates a hit into the
 * channel's verdict:
 *
 * A risk deny short-circuits both normal and elevation calls. Permission
 * elevation cannot authorize an action that the risk policy forbids.
 *
 * A danger that the rule table reports as `ask` (a bulk delete under an `ask`
 * policy) is raised as an escalation ask as well: a destructive shape is not
 * something a model should approve on its own.
 */
import type { ApprovalContext } from "../facts";
import type { DangerHit } from "../danger";
import type { Handler } from "../run";
import type { HandlerResult } from "../verdict";

export const DANGER_INTENT_PRIORITY = 30;

/**
 * Hits arrive in the v3 §5 table order (`nodes/policy/evaluation/danger.ts`), so the first hit is
 * the most severe family the facts prove; the reason stays reproducible instead
 * of depending on the order the units were written.
 */
export function createDangerIntentHandler(): Handler {
  return Object.freeze({
    id: "builtin/danger-intent",
    priority: DANGER_INTENT_PRIORITY,
    evaluate: (context: ApprovalContext): HandlerResult => {
      const hits = context.unit.dangers ?? [];
      if (hits.length === 0) return { action: "pass" };
      return dangerOpinion(hits[0]);
    },
  });
}

function dangerOpinion(hit: DangerHit): HandlerResult {
  const reason = { code: "DANGER_DENIED" as const, detail: hit.reason };
  if (hit.action === "deny") {
    return { action: "deny", reason };
  }
  // A danger that only asks is an escalation: a destructive shape is not
  // something a plain approval should clear.
  return {
    action: "escalate",
    reason,
  };
}
