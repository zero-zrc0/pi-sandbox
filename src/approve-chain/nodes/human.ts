import type { NodeResult } from "../contracts";
import { validatedReason } from "../contracts/shared";
import { readyCallResults } from "../contracts";
import type { HumanApprover, HumanRequest, HumanResponse, StepContext } from "../runtime/run-step-chain";
import { ApprovalNode } from "./approval-node";
import { BUILTIN_HUMAN_NODE } from "./ids";

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

export class HumanApprovalQueue {
  private tail: Promise<void> = Promise.resolve();

  ask(ask: () => Promise<HumanResponse>): Promise<HumanResponse> {
    const answer = this.tail.then(ask);
    this.tail = answer.then(() => undefined, () => undefined);
    return answer;
  }
}

export class HumanApprovalNode extends ApprovalNode<StepContext> {
  constructor(
    private readonly approve: HumanApprover,
    private readonly options: { readonly timeoutMs?: number; readonly queue?: HumanApprovalQueue } = {},
  ) {
    super({ id: BUILTIN_HUMAN_NODE });
  }

  async review(request: HumanRequest): Promise<HumanResponse> {
    const ask = async (): Promise<HumanResponse> => {
      if (request.signal.aborted) return { decision: "cancel" };
      const controller = new AbortController();
      const abort = () => controller.abort(request.signal.reason);
      request.signal.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      let onCancel!: () => void;
      const cancelled = new Promise<HumanResponse>(resolve => {
        onCancel = () => resolve({ decision: "cancel" });
        controller.signal.addEventListener("abort", onCancel, { once: true });
      });
      try {
        const response = await Promise.race([
          cancelled,
          Promise.resolve().then(() => this.approve({ ...request, signal: controller.signal })),
        ]);
        return controller.signal.aborted ? { decision: "cancel" } : response;
      } finally {
        clearTimeout(timer);
        request.signal.removeEventListener("abort", abort);
        controller.signal.removeEventListener("abort", onCancel);
      }
    };
    if (this.options.queue === undefined) return ask();
    if (request.signal.aborted) return { decision: "cancel" };
    let abort!: () => void;
    const cancelled = new Promise<HumanResponse>(resolve => {
      abort = () => resolve({ decision: "cancel" });
      request.signal.addEventListener("abort", abort, { once: true });
    });
    try { return await Promise.race([this.options.queue.ask(ask), cancelled]); }
    finally { request.signal.removeEventListener("abort", abort); }
  }

  async evaluate(context: StepContext): Promise<NodeResult> {
    const toolCallId = context.targetCallIds?.[0];
    if (toolCallId === undefined || context.targetCallIds?.length !== 1) return { decisions: [] };
    const summary = readyCallResults(context.state).find(item =>
      item.toolCallId === toolCallId && (item.decision === "ask" || item.decision === "escalate"));
    const call = context.state.calls.find(item => item.toolCallId === toolCallId);
    if (summary === undefined || call === undefined) return { decisions: [] };
    let answer: HumanResponse;
    try {
      answer = await this.review({ ...context, summary, call });
    } catch {
      answer = { decision: "deny", reason: { code: "APPROVAL_ERROR", detail: "human adapter failed" } };
    }
    if (context.signal.aborted) return { decisions: [] };
    const reason = answer?.reason === undefined ? undefined : validatedReason(answer.reason);
    if (answer?.decision === "approve" && (answer.reason === undefined || reason !== undefined)) {
      return { decisions: [], reviews: [{ toolCallId, decision: "approve" }] };
    }
    const denial = (answer?.decision === "deny" || answer?.decision === "cancel") &&
      (answer.reason === undefined || reason !== undefined)
      ? reason ?? { code: "HUMAN_DENIED" as const }
      : { code: "APPROVAL_ERROR" as const, detail: "invalid human response" };
    return { decisions: [], reviews: [{ toolCallId, decision: "deny", reason: denial }] };
  }
}
