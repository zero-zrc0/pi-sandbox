import { readyCallResults, type NodeResult } from "../../contracts";
import { validatedReason } from "../../contracts/shared";
import type { HumanRequest, HumanResponse, StepContext } from "../../runtime/run-step-chain";
import { ApprovalNode } from "../approval-node";
import { BUILTIN_HUMAN_NODE } from "../ids";

import { sessionPathApproval, type PathSession } from "./path-approval";
import { applyHumanChoice, canRemember, isEscalationRequest } from "./selection";
import type { HumanChoice, SessionGrants, SessionPathApproval } from "./selection";

export interface HumanPromptTarget {
  readonly requestedPath: string;
  readonly resolvedPath: string;
}

export interface HumanPromptRequest extends HumanRequest {
  readonly selectedFileTarget?: HumanPromptTarget;
  readonly canRemember?: boolean;
  readonly scope?: string;
}

export interface HumanUI {
  select(request: HumanPromptRequest): HumanChoice | undefined | Promise<HumanChoice | undefined>;
}

interface HumanPromptAuditEvent {
  readonly kind: "human";
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly decision: "approve" | "deny" | "cancel";
  readonly escalation: boolean;
}

export interface HumanNodeOptions {
  readonly ui: HumanUI;
  readonly timeoutMs?: number;
  readonly queue?: HumanApprovalQueue;
  readonly session?: SessionGrants & {
    readonly id: string;
    readonly reviewPaths: ReadonlyMap<string, HumanPromptTarget>;
  };
  readonly cwd: string;
  readonly selectedFileTargets?: Readonly<Record<string, HumanPromptTarget>>;
  readonly paths?: PathSession;
  readonly audit?: (event: HumanPromptAuditEvent) => void;
}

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
  constructor(private readonly options: HumanNodeOptions) {
    super({ id: BUILTIN_HUMAN_NODE });
  }

  private async prompt(request: HumanRequest): Promise<HumanResponse> {
    const { ui, session, cwd, selectedFileTargets, paths, audit } = this.options;
    const { toolCallId, toolName, arguments: args } = request.call;
    const target = selectedFileTargets?.[toolCallId] ?? session?.reviewPaths.get(toolCallId);
    let path: SessionPathApproval | undefined;
    if (session && paths && args !== undefined) {
      try {
        path = sessionPathApproval(paths, {
          toolName, arguments: args, cwd,
          ...(target === undefined ? {} : { selectedFilePath: target.resolvedPath }),
        });
      } catch {
        // Without a known path scope only a single-call choice is available.
      }
    }
    let choice: HumanChoice | undefined;
    try {
      choice = await ui.select({
        ...request,
        ...(target === undefined ? {} : { selectedFileTarget: target }),
        canRemember: session !== undefined && canRemember(request, path),
        ...(path === undefined ? {} : { scope: path.scope }),
      });
    } catch {
      choice = "cancel";
    }
    const response = await applyHumanChoice(choice ?? "cancel", request, session, cwd, path);
    if (session) audit?.({
      kind: "human", sessionId: session.id, toolCallId, toolName: toolName?.trim() || "tool",
      decision: response.decision, escalation: isEscalationRequest(request),
    });
    return response;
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
          Promise.resolve().then(() => this.prompt({ ...request, signal: controller.signal })),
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
