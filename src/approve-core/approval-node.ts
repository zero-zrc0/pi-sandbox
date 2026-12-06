import { applyNodeResult, type ApplyNodeResultResult, type NodeResult } from "./contracts";
import { applyBuiltinPolicyResult, applyBuiltinReviewerResult } from "./contracts/apply";
import type { NodeHost, StepContext } from "./runtime";
import type { ApprovalNodeContext } from "../sdk";
import { callDenied, STATES } from "./contracts/shared";
import { jsonDigest } from "../json";
import { BUILTIN_POLICY_NODE, BUILTIN_SESSION_MEMORY_NODE, isBuiltinModelNode } from "./node-ids";

export const APPROVAL_NODE_BRAND = Symbol.for("@sirzero/pi-sandbox/approval-node/v1");

/**
 * The one node base class. A node may write one decision per call and, when it
 * is a reviewer, one review per call; the contract validates the transition,
 * the reviewer whitelist and the limits. There is no handler kind: any node may
 * state allow, ask, escalate or deny.
 */
export abstract class ApprovalNode {
  readonly id: string;

  constructor(context: ApprovalNodeContext | { readonly id: string }) {
    this.id = context.id;
    Object.defineProperty(this, "id", { writable: false, configurable: false });
  }

  abstract evaluate(context: StepContext, host: NodeHost): NodeResult | Promise<NodeResult>;

  async execute(context: StepContext, host: NodeHost): Promise<ApplyNodeResultResult> {
    const targets = context.targetCallIds === undefined ? undefined : new Set(context.targetCallIds);
    const activeCalls = context.state.calls.filter((call) => !callDenied(call) && (targets === undefined || targets.has(call.toolCallId)));
    const scopedState = activeCalls.length === context.state.calls.length ? context.state : (() => {
      const { digest: _digest, ...facts } = context.state;
      const scopedFacts = { ...facts, calls: Object.freeze(activeCalls) };
      const state = Object.freeze({ ...scopedFacts, digest: jsonDigest(scopedFacts) });
      STATES.add(state);
      return state;
    })();
    const result = await this.evaluate(Object.freeze({ ...context, state: scopedState }), host);
    if (targets !== undefined && (result?.decisions?.some((decision) => !targets.has(decision.toolCallId)) ||
      result?.reviews?.some((review) => !targets.has(review.toolCallId)))) {
      return { ok: false, reason: "unknown-tool-call-id" };
    }
    const apply = (context.node.position === "front" && this.id === BUILTIN_POLICY_NODE) ||
        (context.node.position === "post" && this.id === BUILTIN_SESSION_MEMORY_NODE)
      ? applyBuiltinPolicyResult
      : context.node.position === "post" && isBuiltinModelNode(this.id)
        ? applyBuiltinReviewerResult
        : applyNodeResult;
    return apply(context.state, {
      node: { id: this.id, priority: context.node.priority },
      evaluatedRevision: context.state.revision,
      result,
    });
  }

  dispose?(): void | Promise<void>;
}

Object.defineProperty(ApprovalNode.prototype, APPROVAL_NODE_BRAND, { value: 1 });

export function isApprovalNode(value: unknown): value is ApprovalNode {
  return typeof value === "object" && value !== null &&
    (value as { readonly [APPROVAL_NODE_BRAND]?: unknown })[APPROVAL_NODE_BRAND] === 1;
}

export function createBuiltinApprovalNode(
  id: string,
  implementation: {
    evaluate(context: StepContext, host: NodeHost): NodeResult | Promise<NodeResult>;
    dispose?(): void;
  },
): ApprovalNode & { dispose(): void } {
  return new class extends ApprovalNode {
    constructor() { super({ id }); }
    evaluate(context: StepContext, host: NodeHost) { return implementation.evaluate(context, host); }
    dispose() { implementation.dispose?.(); }
  }();
}
