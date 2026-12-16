import {
  MAX_REASON_LENGTH,
  applyNodeResult,
  publishFinalResults,
  readyCallResults,
  type CallDecisionState,
  type CallReviewEntry,
  type CallState,
  type CallSummary,
  type FinalCallResult,
  type Reason,
  type StepState,
  type CallDecisionEntry,
} from "../contracts";
import type { PermissionMode } from "../../contracts";
import type { ChainEffectiveBaseline } from "#approve-chain/contracts/execution-baseline";
import { ApprovalNode, isApprovalNode, type ApprovalStepView } from "../nodes/approval-node";
import { HumanApprovalNode } from "../nodes/human";
import { recordStepAudit, type StepAuditEntry } from "../services/audit/audit";
import { adoptCallStates, type PreparedCall } from "./step-calls";
import {
  BUILTIN_HUMAN_NODE,
  BUILTIN_POLICY_NODE,
  BUILTIN_SESSION_MEMORY_NODE,
  isBuiltinModelNode,
} from "../nodes/ids";

/**
 * Chain runtime.
 *
 * The caller supplies a frozen step capture, the analysis units produced by
 * the analysis nodes, and runtime node bindings. The facade owns ordering,
 * propagation, node fault/timeout handling, human fallback, and final
 * publication. It does not analyze commands, load modules, host a Pi session,
 * or execute tools.
 *
 * Approval is per call: every node runs once per step (node-major), a node
 * returns at most one decision and one review per call, and there is no
 * chunking.
 */
export type ChainPosition = "front" | "user" | "post";

const MAX_CHAIN_NODES = 128;
const DEFAULT_NODE_TIMEOUT_MS = 30_000;

export type ChainNode = ApprovalNode<StepContext & ApprovalStepView>;

export interface NodeBinding {
  readonly node: ChainNode;
  readonly position: ChainPosition;
  readonly priority: number | null;
  readonly timeoutMs?: number;
}

export interface StepContext {
  readonly cwd?: string;
  readonly mode?: PermissionMode;
  readonly state: StepState;
  readonly node: {
    readonly id: string;
    readonly position: ChainPosition;
    readonly priority: number | null;
  };
  readonly signal: AbortSignal;
  readonly targetCallIds?: readonly string[];
}

/**
 * One node end as the runtime observed it. The outcome covers every way an
 * actually started evaluate can end: an adopted result (applied/noop), an
 * invalid result or throw (fault), a node timeout, and a run that
 * stopped the node before it returned (cancelled). The audit service sanitizes
 * the runtime's fault reason.
 */
export interface ChainAuditEntry {
  readonly kind: "node";
  readonly nodeId: string;
  readonly position: ChainPosition;
  readonly priority: number | null;
  readonly revisionBefore: number;
  readonly revisionAfter: number;
  readonly outcome: "applied" | "noop" | "fault" | "timeout" | "cancelled";
  readonly reason?: Reason;
}

/** One call decision the runtime formally adopted, from the accepted submission. */
export interface ChainCallChange {
  readonly toolCallId: string;
  readonly nodeId: string;
  readonly revision: number;
  readonly decision: CallDecisionState;
  readonly reason?: string | Reason;
}

/** One call review the runtime formally adopted, from the accepted submission. */
export interface ChainReviewChange {
  readonly toolCallId: string;
  readonly nodeId: string;
  readonly revision: number;
  readonly decision: "approve" | "deny";
  readonly reason?: Reason;
}

export interface NodeHost {
  readonly log: (entry: ChainAuditEntry) => void;
}

export interface NodeRunRecord {
  readonly nodeId: string;
  readonly position: ChainPosition;
  readonly priority: number | null;
  readonly revisionBefore: number;
  readonly revisionAfter: number;
  readonly outcome: "applied" | "noop" | "fault";
}

export interface ChainFault {
  readonly nodeId: string;
  readonly reason: Reason;
}

export interface HumanRequest {
  readonly call: CallState;
  readonly summary: CallSummary;
  readonly state: StepState;
  readonly mode?: PermissionMode;
  readonly signal: AbortSignal;
}

export interface HumanResponse {
  readonly decision: "approve" | "deny" | "cancel";
  readonly reason?: Reason;
}

export type HumanApprover = (
  request: HumanRequest,
) => HumanResponse | Promise<HumanResponse>;

/** Per-call input shared by the session memory and the execution baseline. */
export interface SessionReviewRequest {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly parentToolCallId?: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** One remembered human review of an equivalent call. */
export interface SessionReviewDecision {
  /** A remembered review resolves eligible asks without changing rule verdicts. */
  readonly decision?: "approve" | "deny";
  readonly reason?: Reason;
}

/**
 * The host's per-call session memory input. Returning `undefined` means there
 * is no matching review. A memory failure must not decide a call.
 */
export type SessionReviewPort = (
  request: SessionReviewRequest,
) => Promise<SessionReviewDecision | undefined>;

/**
 * The execution layer's file reach for one call in the effective mode. This is
 * not memory: the policy node reads it, the session-memory node reads reviews,
 * and neither reads the other's input. `undefined` means the host cannot
 * confine the call; when it can confine but cannot compute the baseline, it must
 * return an empty baseline so known file access remains fail closed.
 */
export type ExecutionBaselinePort = (
  request: SessionReviewRequest,
) => ChainEffectiveBaseline | undefined;

export type ChainRunStatus = "completed" | "pending" | "cancelled";

export type OrderChainNodesResult =
  | { readonly ok: true; readonly nodes: readonly NodeBinding[] }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid-nodes"
        | "node-limit-exceeded"
        | "invalid-node"
        | "duplicate-node-id"
        | "invalid-position"
        | "invalid-priority";
    };

export interface RunStepChainInput {
  readonly step: Step;
  readonly nodes: readonly NodeBinding[];
}

export interface Step {
  readonly cwd?: string;
  readonly state: StepState;
  readonly mode?: PermissionMode;
  readonly signal?: AbortSignal;
  readonly calls?: ReadonlyMap<string, PreparedCall>;
}

export type RunStepChainResult =
  | {
      readonly ok: true;
      readonly state: StepState;
      readonly results: readonly FinalCallResult[];
      readonly pendingToolCallIds: readonly string[];
      readonly runs: readonly NodeRunRecord[];
      readonly faults: readonly ChainFault[];
      readonly status: ChainRunStatus;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid-input"
        | "prepare-failed"
        | "publish-failed"
        | "fault-fallback-failed";
      readonly detail?: string;
    };


function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPosition(value: unknown): value is ChainPosition {
  return value === "front" || value === "user" || value === "post";
}

/**
 * Validate the runtime bindings and return the deterministic front, user and
 * post order. A user priority can never move a node outside the user section.
 */
export function orderChainNodes(
  nodes: readonly NodeBinding[],
): OrderChainNodesResult {
  if (!Array.isArray(nodes)) return { ok: false, reason: "invalid-nodes" };
  if (nodes.length > MAX_CHAIN_NODES) {
    return { ok: false, reason: "node-limit-exceeded" };
  }

  const seen = new Set<string>();
  for (const binding of nodes) {
    if (!binding || typeof binding !== "object") {
      return { ok: false, reason: "invalid-node" };
    }
    const node = binding.node;
    if (
      !isApprovalNode(node) ||
      !nonEmptyString(node.id) ||
      typeof node.evaluate !== "function"
    ) {
      return { ok: false, reason: "invalid-node" };
    }
    if (seen.has(node.id)) {
      return { ok: false, reason: "duplicate-node-id" };
    }
    seen.add(node.id);
    if (!isPosition(binding.position)) {
      return { ok: false, reason: "invalid-position" };
    }
    if (binding.position === "user") {
      if (!Number.isSafeInteger(binding.priority)) {
        return { ok: false, reason: "invalid-priority" };
      }
    } else if (binding.priority !== null) {
      return { ok: false, reason: "invalid-priority" };
    }
  }

  const snapshots: NodeBinding[] = nodes.map((binding) => Object.freeze({
    position: binding.position,
    priority: binding.priority,
    ...(binding.timeoutMs === undefined ? {} : { timeoutMs: binding.timeoutMs }),
    node: binding.node,
  }));

  const front = snapshots.filter((binding) => binding.position === "front");
  const user = snapshots
    .map((binding, index) => ({ binding, index }))
    .filter((entry) => entry.binding.position === "user")
    .sort((left, right) => {
      const priority = (left.binding.priority as number) - (right.binding.priority as number);
      return priority === 0 ? left.index - right.index : priority;
    })
    .map((entry) => entry.binding);
  const post = snapshots.filter((binding) => binding.position === "post" && !(binding.node instanceof HumanApprovalNode));
  const human = snapshots.find(binding => binding.node instanceof HumanApprovalNode);
  if (human !== undefined) {
    if (human.position !== "post") return { ok: false, reason: "invalid-position" };
    post.push(human);
  }

  return { ok: true, nodes: Object.freeze([...front, ...user, ...post]) };
}

const HUMAN_NODE = Object.freeze({ id: BUILTIN_HUMAN_NODE, priority: null });
const FAULT_NODE = Object.freeze({ id: "runtime/node-fault", priority: null });

function isPendingReviewer(binding: NodeBinding): boolean {
  return isBuiltinModelNode(binding.node.id) || binding.node instanceof HumanApprovalNode;
}

/**
 * A call still waits for a reviewer while it is an unreviewed ask/escalate.
 *
 * `unknown` is deliberately absent: an unresolved call is not pending, because
 * the publisher resolves it (`publish.ts` `finalDecision` maps it to allow, or
 * to escalate when it carries a host-execution request).
 */
function isPendingReview(summary: CallSummary): boolean {
  return summary.decision === "ask" || summary.decision === "escalate";
}


function boundedReason(code: Reason["code"], detail: string): Reason {
  const clipped = detail.length > MAX_REASON_LENGTH
    ? `${detail.slice(0, MAX_REASON_LENGTH - 3)}...`
    : detail;
  return { code, detail: clipped };
}

/**
 * Map one adopted submission onto the audit call changes: exactly the applied
 * decisions of the submission plus the revision it produced.
 */
function callChanges(
  nodeId: string,
  applied: readonly CallDecisionEntry[],
  revision: number,
): ChainCallChange[] {
  return applied.map((decision) => ({
    toolCallId: decision.toolCallId,
    nodeId,
    revision,
    decision: decision.decision,
    ...(decision.reason === undefined ? {} : { reason: decision.reason }),
  }));
}

function reviewChanges(
  nodeId: string,
  applied: readonly CallReviewEntry[],
  revision: number,
): ChainReviewChange[] {
  return applied.map((review) => ({
    toolCallId: review.toolCallId,
    nodeId,
    revision,
    decision: review.decision,
    ...(review.reason === undefined ? {} : { reason: review.reason }),
  }));
}

/**
 * Apply the call-level fault fallback. The mapping stays fail closed and works
 * per call: a policy or session-memory fault, a call carrying a host-execution
 * request and an already escalated call become deny; every other target becomes
 * ask. All changes are one submission and one revision.
 */
function applyFaultFallback(
  state: StepState,
  reason: Reason,
  targets: ReadonlySet<string>,
  denyAll: boolean,
):
  | {
      readonly ok: true;
      readonly state: StepState;
      readonly changes: readonly ChainCallChange[];
    }
  | { readonly ok: false; readonly reason: string } {
  const decisions: CallDecisionEntry[] = state.calls
    .filter((call) => targets.has(call.toolCallId) && call.decision !== "deny" &&
      call.review?.decision !== "deny")
    .map((call) => ({
      toolCallId: call.toolCallId,
      decision: denyAll || call.hostExecutionRequest !== undefined || call.decision === "escalate"
        ? "deny" as const
        : "ask" as const,
      reason,
    }));
  if (decisions.length === 0) return { ok: true, state, changes: [] };

  const applied = applyNodeResult(state, {
    node: FAULT_NODE,
    evaluatedRevision: state.revision,
    result: { decisions },
  });
  if (!applied.ok) return { ok: false, reason: applied.reason };
  return {
    ok: true,
    state: applied.state,
    changes: callChanges(FAULT_NODE.id, applied.applied, applied.state.revision),
  };
}

type PreparedChainRun = {
  readonly ok: true;
  readonly state: StepState;
  readonly nodes: readonly NodeBinding[];
  readonly signal: AbortSignal;
} | Extract<RunStepChainResult, { readonly ok: false }>;

function prepareChainRun(input: Step, nodes: readonly NodeBinding[]): PreparedChainRun {
  if (!input || typeof input !== "object") return { ok: false, reason: "invalid-input" };

  const ordered = orderChainNodes(nodes);
  if (!ordered.ok) {
    return { ok: false, reason: "invalid-input", detail: ordered.reason };
  }

  const signal = input.signal ?? new AbortController().signal;
  return { ok: true, state: input.state, nodes: ordered.nodes, signal };
}

/** The summary decisions that still wait for a node or the human stage. */
function pendingSummaries(
  state: StepState,
  policyCompleted: boolean,
): readonly CallSummary[] {
  return readyCallResults(state).filter((summary) =>
    isPendingReview(summary) || (summary.decision === "unknown" && !policyCompleted));
}

export type ChainCompletion = Extract<RunStepChainResult, { ok: false }>
  | { readonly ok: true; readonly state: StepState; readonly status: ChainRunStatus };

interface ChainReport {
  results: FinalCallResult[];
  runs: NodeRunRecord[];
  faults: ChainFault[];
}

type StepAuditIdentity = {
  readonly sessionId: string;
  readonly stepKey: string;
};

type PublishReadyResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "cancelled" | "publish-failed";
      readonly detail?: string;
    };

type PreparedChainRunSuccess = Extract<PreparedChainRun, { readonly ok: true }>;
type AppliedNodeResult = Extract<
  Awaited<ReturnType<ApprovalNode["execute"]>>,
  { readonly ok: true }
>;

/**
 * Own the mutable state for one prepared run. Private methods keep the major
 * stages local while `runStepChain` remains the small validation facade.
 */
class StepChainRunner {
  private readonly identity: StepAuditIdentity;
  private readonly host: NodeHost;
  private readonly nodes: readonly NodeBinding[];
  private readonly signal: AbortSignal;
  private state: StepState;
  private readonly publishedIds = new Set<string>();
  // A chain without a policy node treats initial unknown decisions as resolved.
  private policyCompleted: boolean;

  constructor(
    private readonly input: Step,
    prepared: PreparedChainRunSuccess,
    private readonly report?: ChainReport,
  ) {
    this.state = prepared.state;
    adoptCallStates(input.calls, this.state);
    this.nodes = prepared.nodes;

    this.signal = prepared.signal;
    this.identity = {
      sessionId: this.state.sessionId,
      stepKey: this.state.stepKey,
    };
    this.host = { log: (entry) => this.audit({ kind: "node", entry }) };
    this.policyCompleted = !this.nodes.some(
      (binding) => binding.node.id === BUILTIN_POLICY_NODE,
    );
  }

  /** Run the ordered chain, handle human reviews, then publish all final calls. */
  async run(): Promise<ChainCompletion> {
    this.recordInitialCallChanges();

    const nodeOutcome = await this.executeNodes();
    if (nodeOutcome !== undefined) return nodeOutcome;

    if (this.signal.aborted) return this.stopped("cancelled");

    const finalPublish = this.publishReady(this.state);
    const publishFailure = this.resultForPublishFailure(finalPublish);
    if (publishFailure !== undefined) return publishFailure;
    if (this.signal.aborted) return this.stopped("cancelled");

    return { ok: true, state: this.state, status: this.pendingIds().length ? "pending" : "completed" };
  }

  pendingIds(): string[] {
    return pendingSummaries(this.state, this.policyCompleted).map(call => call.toolCallId);
  }

  private audit(event: StepAuditEntry): void {
    recordStepAudit({ ...this.identity, ...event });
  }

  /** Return the accumulated run state when cancellation stops work. */
  private stopped(status: "cancelled"): ChainCompletion {
    return { ok: true, state: this.state, status };
  }

  /** Publish calls that are resolved at this point and deliver each result once. */
  private publishReady(
    publishState: StepState,
    eligible: (summary: CallSummary) => boolean = () => true,
  ): PublishReadyResult {
    const toolCallIds = readyCallResults(publishState)
      .filter((summary) => !isPendingReview(summary) &&
        !(summary.decision === "unknown" && !this.policyCompleted) &&
        !this.publishedIds.has(summary.toolCallId) && eligible(summary))
      .map((summary) => summary.toolCallId);
    if (toolCallIds.length === 0) return { ok: true };
    if (this.signal.aborted) return { ok: false, reason: "cancelled" };
    const published = publishFinalResults(publishState, { toolCallIds });
    if (!published.ok) {
      return { ok: false, reason: "publish-failed", detail: published.reason };
    }
    for (const result of published.results) {
      this.publishedIds.add(result.toolCallId);
      this.report?.results.push(result);
      this.input.calls?.get(result.toolCallId)?.settle(result, publishState);
    }
    return { ok: true };
  }

  /** Convert publication cancellation, deadline, or failure to the run result. */
  private resultForPublishFailure(result: PublishReadyResult): ChainCompletion | undefined {
    if (result.ok) return undefined;
    if (result.reason === "cancelled") return this.stopped("cancelled");
    return { ok: false, reason: "publish-failed", detail: result.detail };
  }

  /** Audit the analysis-produced initial decisions before any approval node runs. */
  private recordInitialCallChanges(): void {
    const changes: ChainCallChange[] = this.state.calls.map((call) => ({
      toolCallId: call.toolCallId,
      nodeId: "structure-analysis",
      revision: this.state.revision,
      decision: call.decision,
      ...(call.reason === undefined ? {} : { reason: call.reason }),
    }));
    if (changes.length > 0) this.audit({ kind: "call-change", changes });
  }

  /** Walk nodes in order, stopping when every call is denied or the run stops. */
  private async executeNodes(): Promise<ChainCompletion | undefined> {
    for (let nodeIndex = 0; nodeIndex < this.nodes.length; nodeIndex += 1) {
      const binding = this.nodes[nodeIndex]!;
      const current = readyCallResults(this.state);
      if (current.length > 0 && current.every((summary) => summary.decision === "deny")) {
        break;
      }
      const outcome = await this.executeNode(binding, nodeIndex);
      if (outcome !== undefined) return outcome;
    }

    if (this.signal.aborted) return this.stopped("cancelled");
    return undefined;
  }

  /** Execute one node, adopt its result or apply its call-level fault fallback. */
  private async executeNode(
    binding: NodeBinding,
    nodeIndex: number,
  ): Promise<ChainCompletion | undefined> {
    if (binding.node instanceof HumanApprovalNode) {
      const before = this.state.revision;
      const pending = pendingSummaries(this.state, this.policyCompleted).filter(summary => isPendingReview(summary));
      if (pending.length === 0) return undefined;
      const node = binding.node;
      const outcome = await this.runHumanNode(node, pending);
      if (outcome !== undefined) {
        if (this.signal.aborted) this.recordNodeEnd(binding, before, "cancelled");
        return outcome;
      }
      const run: NodeRunRecord = {
        nodeId: node.id, position: binding.position, priority: binding.priority,
        revisionBefore: before, revisionAfter: this.state.revision,
        outcome: before === this.state.revision ? "noop" : "applied",
      };
      this.report?.runs.push(run);
      this.host.log({ kind: "node", ...run });
      return outcome;
    }
    const current = readyCallResults(this.state);
    const candidates = current.filter((summary) => summary.decision !== "deny" &&
      !this.publishedIds.has(summary.toolCallId) &&
      (!isPendingReviewer(binding) || isPendingReview(summary)));
    const targets = new Set(candidates.map((summary) => summary.toolCallId));
    if (targets.size === 0) return undefined;

    const publishAfterNode = (): PublishReadyResult => this.publishReady(
      this.state,
      (summary) => summary.decision === "deny" ||
        this.nodes.slice(nodeIndex + 1).every(isPendingReviewer),
    );
    if (this.signal.aborted) return this.stopped("cancelled");

    const revisionBefore = this.state.revision;
    const bindingTimeout = Number.isSafeInteger(binding.timeoutMs) && binding.timeoutMs! > 0
      ? binding.timeoutMs! : DEFAULT_NODE_TIMEOUT_MS;
    return this.runNodeEvaluation(binding, targets, revisionBefore, bindingTimeout, publishAfterNode);
  }

  /** Run one node under its timeout and translate cancellation, errors, and results. */
  private async runNodeEvaluation(
    binding: NodeBinding,
    targets: ReadonlySet<string>,
    revisionBefore: number,
    timeoutMs: number,
    publishAfterNode: () => PublishReadyResult,
  ): Promise<ChainCompletion | undefined> {
    const nodeController = new AbortController();
    const onOuterAbort = () => nodeController.abort(this.signal.reason);
    this.signal.addEventListener("abort", onOuterAbort, { once: true });
    const aborted = new Promise<never>((_, reject) => {
      const rejectAbort = () => reject(nodeController.signal.reason ?? new Error("aborted"));
      if (nodeController.signal.aborted) rejectAbort();
      else nodeController.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    const timer = setTimeout(
      () => nodeController.abort(new Error("timeout")),
      timeoutMs,
    );
    let faultDetail: string | null = null;

    try {
      const evaluation = Promise.resolve().then(() => ApprovalNode.prototype.execute.call(
        binding.node,
        Object.freeze({
          state: this.state,
          ...(this.input.cwd === undefined ? {} : { cwd: this.input.cwd }),
          ...(this.input.mode === undefined ? {} : { mode: this.input.mode }),
          node: {
            id: binding.node.id,
            position: binding.position,
            priority: binding.priority,
          },
          signal: nodeController.signal,
          targetCallIds: Object.freeze([...targets]),

        }),
        this.host,
      ));
      evaluation.catch(() => undefined);
      const applied = await Promise.race([evaluation, aborted]);
      if (applied.ok) {
        const publishFailure = this.adoptNodeResult(binding, applied, revisionBefore, publishAfterNode);
        if (publishFailure !== undefined) return publishFailure;
        return undefined;
      }
      faultDetail = applied.reason;
    } catch (error) {
      if (this.signal.aborted) {
        // A started evaluation stopped by its caller is recorded as cancelled.
        this.recordNodeEnd(binding, revisionBefore, "cancelled");
        return this.stopped("cancelled");
      }
      faultDetail = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener("abort", onOuterAbort);
    }

    return this.applyNodeFault(binding, targets, revisionBefore, faultDetail, publishAfterNode);
  }

  /** Adopt an accepted node submission, record its changes, and publish eligible calls. */
  private adoptNodeResult(
    binding: NodeBinding,
    applied: AppliedNodeResult,
    revisionBefore: number,
    publishAfterNode: () => PublishReadyResult,
  ): ChainCompletion | undefined {
    this.state = applied.state;
    adoptCallStates(this.input.calls, this.state);
    if (binding.node.id === BUILTIN_POLICY_NODE) this.policyCompleted = true;
    if (applied.applied.length > 0) {
      this.audit({
        kind: "call-change",
        changes: callChanges(binding.node.id, applied.applied, this.state.revision),
      });
    }
    if ((applied.appliedReviews?.length ?? 0) > 0) {
      this.audit({
        kind: "review-change",
        changes: reviewChanges(binding.node.id, applied.appliedReviews ?? [], this.state.revision),
      });
    }
    const run: NodeRunRecord = {
      nodeId: binding.node.id,
      position: binding.position,
      priority: binding.priority,
      revisionBefore,
      revisionAfter: this.state.revision,
      outcome: applied.applied.length > 0 || (applied.appliedReviews?.length ?? 0) > 0
        ? "applied"
        : "noop",
    };
    this.report?.runs.push(run);
    this.host.log({ kind: "node", ...run });
    return this.resultForPublishFailure(publishAfterNode());
  }

  /** Apply fail-closed decisions after a node error, then audit and publish them. */
  private applyNodeFault(
    binding: NodeBinding,
    targets: ReadonlySet<string>,
    revisionBefore: number,
    faultDetail: string | null,
    publishAfterNode: () => PublishReadyResult,
  ): ChainCompletion | undefined {
    const timedOut = faultDetail === "timeout";
    const faultReason = boundedReason(
      timedOut ? "APPROVAL_TIMEOUT" : "APPROVAL_ERROR",
      `${binding.node.id}: ${faultDetail ?? "unknown failure"}`,
    );
    this.report?.faults.push({ nodeId: binding.node.id, reason: faultReason });
    const denyOnFault = binding.node.id === BUILTIN_POLICY_NODE ||
      binding.node.id === BUILTIN_SESSION_MEMORY_NODE;
    const fallback = applyFaultFallback(this.state, faultReason, targets, denyOnFault);
    if (!fallback.ok) {
      return {
        ok: false,
        reason: "fault-fallback-failed",
        detail: fallback.reason,
      };
    }
    this.state = fallback.state;
    adoptCallStates(this.input.calls, this.state);
    if (binding.node.id === BUILTIN_POLICY_NODE) this.policyCompleted = true;
    if (fallback.changes.length > 0) {
      this.audit({ kind: "call-change", changes: fallback.changes });
    }
    const run: NodeRunRecord = {
      nodeId: binding.node.id,
      position: binding.position,
      priority: binding.priority,
      revisionBefore,
      revisionAfter: this.state.revision,
      outcome: "fault",
    };
    this.report?.runs.push(run);
    // A timeout ends the evaluation without a result, so it has its own audit outcome.
    this.host.log({
      kind: "node",
      ...run,
      outcome: timedOut ? "timeout" : "fault",
      reason: faultReason,
    });
    return this.resultForPublishFailure(publishAfterNode());
  }

  /** Record the end of an evaluation stopped by cancellation. */
  private recordNodeEnd(
    binding: NodeBinding,
    revision: number,
    outcome: "cancelled" | "timeout",
    reason?: Reason,
  ): void {
    this.host.log({
      kind: "node",
      nodeId: binding.node.id,
      position: binding.position,
      priority: binding.priority,
      revisionBefore: revision,
      revisionAfter: revision,
      outcome,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  /** Commit each response against the current state of its original call. */
  private async runHumanNode(
    node: HumanApprovalNode,
    pending: readonly CallSummary[],
  ): Promise<ChainCompletion | undefined> {
    const snapshot = this.state;
    const outcomes = await Promise.all(pending.map(async summary => {
      const toolCallId = summary.toolCallId;
      const result = await node.evaluate({

        state: snapshot,
        ...(this.input.cwd === undefined ? {} : { cwd: this.input.cwd }),
        node: { ...HUMAN_NODE, position: "post" },
        signal: this.signal,
        ...(this.input.mode === undefined ? {} : { mode: this.input.mode }),
        targetCallIds: [toolCallId],
      });
      if (this.signal.aborted ||
          !readyCallResults(this.state).some(call => call.toolCallId === toolCallId && isPendingReview(call))) return;
      if (result.decisions.length !== 0 || result.reviews?.length !== 1 || result.reviews[0]?.toolCallId !== toolCallId) {
        this.report?.faults.push({ nodeId: node.id, reason: { code: "APPROVAL_ERROR", detail: "invalid human submission scope" } });
        return;
      }
      const applied = applyNodeResult(this.state, {
        node: HUMAN_NODE, evaluatedRevision: this.state.revision, result,
      });
      if (!applied.ok) {
        this.report?.faults.push({ nodeId: node.id, reason: boundedReason("APPROVAL_ERROR", applied.reason) });
        return;
      }
      this.state = applied.state;
      adoptCallStates(this.input.calls, this.state);
      this.audit({ kind: "review-change", changes: reviewChanges(node.id, applied.appliedReviews ?? [], this.state.revision) });
      return this.resultForPublishFailure(this.publishReady(this.state));
    }));
    if (this.signal.aborted) return this.stopped("cancelled");
    return outcomes.find(outcome => outcome !== undefined);
  }

}

/**
 * Run the ordered approval chain and settle each call as its decision becomes final.
 */
export async function driveStepChain(input: RunStepChainInput): Promise<ChainCompletion> {
  const prepared = prepareChainRun(input.step, input.nodes);
  if (!prepared.ok) return prepared;
  return new StepChainRunner(input.step, prepared).run();
}

/** Standalone diagnostics for callers without live call promises. */
export async function runStepChain(input: RunStepChainInput): Promise<RunStepChainResult> {
  const prepared = prepareChainRun(input.step, input.nodes);
  if (!prepared.ok) return prepared;
  const report: ChainReport = { results: [], runs: [], faults: [] };
  const runner = new StepChainRunner(input.step, prepared, report);
  const result = await runner.run();
  return result.ok ? { ...result, ...report, pendingToolCallIds: runner.pendingIds() } : result;
}
