import { applyNodeResult, type ApplyNodeResultResult, type NodeResult, type CallState, type StepState } from "../contracts";
import type { ApplyScope } from "../contracts/apply";
import type { NodeHost, StepContext } from "../runtime/run-step-chain";
import type { ApprovalNodeContext } from "../../sdk";
import { callDenied } from "../contracts/shared";
import { BUILTIN_POLICY_NODE, BUILTIN_SESSION_MEMORY_NODE, isBuiltinModelNode } from "./ids";

/** The scoped, read-only approval state visible to a node. */
export type ApprovalCallView = Omit<CallState, "bashProgram" | "powerShellProgram">;

export interface ApprovalStepView extends Omit<StepState, "calls"> {
  readonly calls: readonly ApprovalCallView[];
  readonly cwd?: string;
  readonly mode?: StepContext["mode"];
  readonly signal: AbortSignal;
  readonly node: StepContext["node"];
}

export const APPROVAL_NODE_BRAND = Symbol.for("@sirzero/pi-sandbox/approval-node/v1");

/**
 * The one node base class. A node may write one decision per call and, when it
 * is a reviewer, one review per call; the contract validates the transition,
 * the reviewer whitelist and the limits. There is no handler kind: any node may
 * state allow, ask, escalate or deny.
 */
export abstract class ApprovalNode<Context extends StepContext | ApprovalStepView = ApprovalStepView> {
  readonly id: string;

  constructor(context: ApprovalNodeContext | { readonly id: string }) {
    this.id = context.id;
    Object.defineProperty(this, "id", { writable: false, configurable: false });
  }

  abstract evaluate(context: Context, host: NodeHost): NodeResult | Promise<NodeResult>;

  async execute(context: StepContext, host: NodeHost): Promise<ApplyNodeResultResult> {
    const targets = context.targetCallIds === undefined ? undefined : new Set(context.targetCallIds);
    const activeCalls = context.state.calls.filter((call) => !callDenied(call) && (targets === undefined || targets.has(call.toolCallId)));
    const scopedState = activeCalls.length === context.state.calls.length
      ? context.state
      : Object.freeze({ ...context.state, calls: Object.freeze(activeCalls) });
    const result = await this.evaluate(Object.freeze({ ...context, ...scopedState, state: scopedState }) as unknown as Context, host);
    if (targets !== undefined && (result?.decisions?.some((decision) => !targets.has(decision.toolCallId)) ||
      result?.reviews?.some((review) => !targets.has(review.toolCallId)))) {
      return { ok: false, reason: "unknown-tool-call-id" };
    }
    const scope: ApplyScope = (context.node.position === "front" && this.id === BUILTIN_POLICY_NODE) ||
        (context.node.position === "post" && this.id === BUILTIN_SESSION_MEMORY_NODE)
      ? "policy"
      : context.node.position === "post" && isBuiltinModelNode(this.id)
        ? "reviewer"
        : "any";
    return applyNodeResult(context.state, {
      node: { id: this.id, priority: context.node.priority },
      evaluatedRevision: context.state.revision,
      result,
    }, scope);
  }

  dispose?(): void | Promise<void>;
}

Object.defineProperty(ApprovalNode.prototype, APPROVAL_NODE_BRAND, { value: 1 });

export function isApprovalNode(value: unknown): value is ApprovalNode<StepContext & ApprovalStepView> {
  return typeof value === "object" && value !== null &&
    (value as { readonly [APPROVAL_NODE_BRAND]?: unknown })[APPROVAL_NODE_BRAND] === 1;
}

export interface BuiltinApprovalNode extends ApprovalNode<StepContext> {
  evaluate(context: StepContext, host: NodeHost): NodeResult | Promise<NodeResult>;
  dispose(): void;
}

export function createBuiltinApprovalNode(
  id: string,
  implementation: {
    evaluate(context: StepContext, host: NodeHost): NodeResult | Promise<NodeResult>;
    dispose?(): void;
  },
): BuiltinApprovalNode {
  return new class extends ApprovalNode<StepContext> {
    constructor() { super({ id }); }
    evaluate(context: StepContext, host: NodeHost) { return implementation.evaluate(context, host); }
    dispose() { implementation.dispose?.(); }
  }();
}
