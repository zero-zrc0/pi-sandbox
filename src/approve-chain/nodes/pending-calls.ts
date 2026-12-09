import type { CallState, StepState } from "#approve-chain/contracts";

/**
 * A call is denied when its rule decision is deny or a review denied it.
 * `contracts/shared.ts` owns the canonical helper, but it stays internal to the
 * contract modules, so the reviewer-local predicate is re-stated here.
 */
function callDenied(call: CallState): boolean {
  return call.decision === "deny" || call.review?.decision === "deny";
}

/**
 * The calls a reviewer still has to resolve: the call is not denied, carries no
 * review yet, and its current rule decision is `ask` or `escalate`.
 *
 * The predicate is call-level on purpose. An analysis unit is metadata and
 * never decides whether its call waits for a reviewer, and one call has exactly
 * one decision and at most one review.
 */
export function pendingCalls(state: StepState): readonly CallState[] {
  return state.calls.filter((call) =>
    !callDenied(call) &&
    call.review === undefined &&
    (call.decision === "ask" || call.decision === "escalate"));
}
