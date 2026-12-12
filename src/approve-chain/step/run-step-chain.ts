import {
  MAX_REASON_LENGTH,
  applyNodeResult,
  mapCallReview,
  prepareStep,
  publishFinalResults,
  readyCallResults,
  type BashProgramFactsView,
  type CallDecisionState,
  type CallReviewEntry,
  type CallState,
  type CallSummary,
  type FinalCallResult,
  type Reason,
  type StepCapture,
  type StepState,
  type CallDecisionEntry,
  type UnitPreparation,
} from "../contracts";
import type { PermissionMode } from "../../contracts";
import { isReasonCode } from "../contracts/decision-reasons";
import type { PowerShellProgramFactsView } from "#approve-chain/services/tool-analysis/access-intent/powershell/analysis";
import type { ChainEffectiveBaseline } from "#approve-chain/contracts/execution-baseline";
import { createStepProgramFacts, type StepProgramFacts } from "./program-facts";
import { ApprovalNode, isApprovalNode } from "../nodes/approval-node";
import {
  BUILTIN_HUMAN_NODE,
  BUILTIN_POLICY_NODE,
  BUILTIN_SESSION_MEMORY_NODE,
  isBuiltinModelNode,
} from "../nodes/ids";
import type { StepDelivery } from "./step-delivery";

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
const DEFAULT_RESULT_TTL_MS = 60_000;

export type ChainNode = ApprovalNode;

export interface NodeBinding {
  readonly node: ChainNode;
  readonly position: ChainPosition;
  readonly priority: number | null;
  readonly timeoutMs?: number;
}

export interface StepContext extends StepProgramFacts {
  readonly capture: StepCapture;
  readonly state: StepState;
  readonly node: {
    readonly id: string;
    readonly position: ChainPosition;
    readonly priority: number | null;
  };
  readonly signal: AbortSignal;
  readonly deadlineAt: number | null;
  readonly targetCallIds?: readonly string[];
}

/**
 * One node end as the runtime observed it. The outcome covers every way an
 * actually started evaluate can end: an adopted result (applied/noop), an
 * invalid result or throw (fault), a node or step timeout, and a run that
 * stopped the node before it returned (cancelled). The reason is the runtime's
 * raw fault reason; the host applies the audit sanitization rules.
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

/**
 * The structural input summary recorded when the runtime actually starts one
 * node's evaluate. It carries only identity and revision facts.
 */
export interface ChainNodeStartEntry {
  readonly kind: "node-start";
  readonly nodeId: string;
  readonly position: ChainPosition;
  readonly priority: number | null;
  readonly revision: number;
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

export type StepAuditEvent = {
  readonly sessionId: string;
  readonly generation: number;
  readonly stepKey: string;
} & (
  | { readonly kind: "node"; readonly entry: ChainAuditEntry }
  | { readonly kind: "node-start"; readonly entry: ChainNodeStartEntry }
  | { readonly kind: "call-change"; readonly changes: readonly ChainCallChange[] }
  | { readonly kind: "review-change"; readonly changes: readonly ChainReviewChange[] }
);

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

export interface HumanRequest extends StepProgramFacts {
  readonly capture: StepCapture;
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

type HumanOutcome =
  | { readonly kind: "response"; readonly response: HumanResponse }
  | { readonly kind: "cancelled" }
  | { readonly kind: "deadline" };

export type ChainRunStatus = "completed" | "pending" | "cancelled" | "deadline";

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
  readonly capture: StepCapture;
  readonly units: readonly UnitPreparation[];
  readonly nodes: readonly NodeBinding[];
  readonly generation: number;
  readonly mode?: PermissionMode;
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number | null;
  readonly nodeTimeoutMs?: number;
  readonly resultTtlMs?: number;
  readonly now?: () => number;
  readonly human?: HumanApprover;
  /**
   * The host's scoped memory review; deny can reject an allow, approve resolves
   * asks. This is the host→chain seam: `runStepChain` does not read the field
   * itself, so it only reaches a chain implementation the host injects (and the
   * tests that stub one). The assembled session-memory node gets the same port
   * through its own options, once per call.
   */
  readonly sessionReviews?: SessionReviewPort;
  readonly delivery?: StepDelivery;
  readonly onAudit?: (event: StepAuditEvent) => void;
  /**
   * The host's per-call fact views for this step, keyed by
   * toolCallId. The same indexes are shared for the entire run.
   */
  readonly bashPrograms?: Readonly<Record<string, BashProgramFactsView>>;
  readonly powershellPrograms?: Readonly<Record<string, PowerShellProgramFactsView>>;
  readonly selectedFilePaths?: Readonly<Record<string, string>>;
  readonly selectedShellTargets?: Readonly<Record<string, string>>;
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


/**
 * Deliver one audit observation to the host. A failing observer must never
 * change the chain decision, so its errors are dropped here.
 */
function notifyObserver(notify: () => void): void {
  try {
    notify();
  } catch {
    // An audit observer must never change the chain decision.
  }
}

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
  const post = snapshots.filter((binding) => binding.position === "post");

  return { ok: true, nodes: Object.freeze([...front, ...user, ...post]) };
}

const HUMAN_NODE = Object.freeze({ id: BUILTIN_HUMAN_NODE, priority: null });
const FAULT_NODE = Object.freeze({ id: "runtime/node-fault", priority: null });

function isModelReviewer(binding: NodeBinding): boolean {
  return isBuiltinModelNode(binding.node.id);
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

function validHumanResponse(value: unknown): HumanResponse | null {
  if (!value || typeof value !== "object") return null;
  const decision = (value as { decision?: unknown }).decision;
  const candidate = (value as { reason?: unknown }).reason;
  if (decision !== "approve" && decision !== "deny" && decision !== "cancel") {
    return null;
  }
  if (candidate === undefined) return { decision };
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return null;
  const reason = candidate as Record<string, unknown>;
  if (!isReasonCode(reason.code) || (reason.detail !== undefined && typeof reason.detail !== "string")) {
    return null;
  }
  return {
    decision,
    reason: {
      code: reason.code,
      ...(reason.detail === undefined ? {} : { detail: reason.detail }),
    },
  };
}

/**
 * Apply one human response to its call. Approve and deny are stored as reviews;
 * the call's rule decision is never rewritten by the human stage.
 */
function applyHumanResponse(
  state: StepState,
  toolCallId: string,
  response: HumanResponse,
):
  | {
      readonly ok: true;
      readonly state: StepState;
      readonly reviews: readonly ChainReviewChange[];
    }
  | { readonly ok: false; readonly reason: string } {
  if (response.decision === "approve") {
    const mapped = mapCallReview(state, HUMAN_NODE, {
      toolCallId,
      decision: "approve",
    });
    if (!mapped.ok) return { ok: false, reason: mapped.reason };
    const applied = applyNodeResult(state, mapped.submission);
    if (!applied.ok) return { ok: false, reason: applied.reason };
    return {
      ok: true,
      state: applied.state,
      reviews: reviewChanges(HUMAN_NODE.id, applied.appliedReviews ?? [], applied.state.revision),
    };
  }

  const call = state.calls.find((entry) => entry.toolCallId === toolCallId);
  if (!call) return { ok: false, reason: "unknown-tool-call-id" };
  const applied = applyNodeResult(state, {
    node: HUMAN_NODE,
    evaluatedRevision: state.revision,
    result: {
      decisions: [],
      reviews: [{
        toolCallId,
        decision: "deny" as const,
        reason: response.reason ?? { code: "HUMAN_DENIED" },
      }],
    },
  });
  if (!applied.ok) return { ok: false, reason: applied.reason };
  return {
    ok: true,
    state: applied.state,
    reviews: reviewChanges(HUMAN_NODE.id, applied.appliedReviews ?? [], applied.state.revision),
  };
}

type PreparedChainRun = {
  readonly ok: true;
  readonly capture: StepCapture;
  readonly state: StepState;
  readonly nodes: readonly NodeBinding[];
  readonly generation: number;
  readonly now: () => number;
  readonly resultTtlMs: number;
  readonly nodeTimeoutMs: number;
  readonly deadlineAt: number | null;
  readonly signal: AbortSignal;
  readonly facts: StepProgramFacts;
} | Extract<RunStepChainResult, { readonly ok: false }>;

function prepareChainRun(input: RunStepChainInput): PreparedChainRun {
  if (
    !input ||
    typeof input !== "object" ||
    !Number.isSafeInteger(input.generation) ||
    input.generation < 0
  ) {
    return { ok: false, reason: "invalid-input" };
  }

  const capture = input.capture;
  const generation = input.generation;

  const ordered = orderChainNodes(input.nodes);
  if (!ordered.ok) {
    return { ok: false, reason: "invalid-input", detail: ordered.reason };
  }

  const prepared = prepareStep(capture, input.units);
  if (!prepared.ok) {
    return { ok: false, reason: "prepare-failed", detail: prepared.reason };
  }

  const now = input.now ?? Date.now;
  const nowMs = now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    return { ok: false, reason: "invalid-input", detail: "now" };
  }

  const resultTtlMs = input.resultTtlMs ?? DEFAULT_RESULT_TTL_MS;
  if (!Number.isSafeInteger(resultTtlMs) || resultTtlMs <= 0) {
    return { ok: false, reason: "invalid-input", detail: "resultTtlMs" };
  }

  const nodeTimeoutMs = input.nodeTimeoutMs ?? DEFAULT_NODE_TIMEOUT_MS;
  if (!Number.isSafeInteger(nodeTimeoutMs) || nodeTimeoutMs <= 0) {
    return { ok: false, reason: "invalid-input", detail: "nodeTimeoutMs" };
  }

  const deadlineAt = input.deadlineAt ?? null;
  if (deadlineAt !== null && (!Number.isSafeInteger(deadlineAt) || deadlineAt < 0)) {
    return { ok: false, reason: "invalid-input", detail: "deadlineAt" };
  }

  const signal = input.signal ?? new AbortController().signal;
  return {
    ok: true, capture, state: prepared.state, nodes: ordered.nodes, generation,
    now, resultTtlMs, nodeTimeoutMs, deadlineAt, signal, facts: createStepProgramFacts(input),
  };
}

/** The summary decisions that still wait for a node or the human stage. */
function pendingSummaries(
  state: StepState,
  policyCompleted: boolean,
): readonly CallSummary[] {
  return readyCallResults(state).filter((summary) =>
    isPendingReview(summary) || (summary.decision === "unknown" && !policyCompleted));
}

function finishChainRun(
  state: StepState,
  results: readonly FinalCallResult[],
  runs: readonly NodeRunRecord[],
  faults: readonly ChainFault[],
  status: ChainRunStatus,
  policyCompleted: boolean,
): RunStepChainResult {
  return {
    ok: true,
    state,
    results,
    pendingToolCallIds: pendingSummaries(state, policyCompleted)
      .map((summary) => summary.toolCallId),
    runs,
    faults,
    status,
  };
}

type StepAuditIdentity = {
  readonly sessionId: string;
  readonly generation: number;
  readonly stepKey: string;
};

type StepAuditPayload =
  | { readonly kind: "node"; readonly entry: ChainAuditEntry }
  | { readonly kind: "node-start"; readonly entry: ChainNodeStartEntry }
  | { readonly kind: "call-change"; readonly changes: readonly ChainCallChange[] }
  | { readonly kind: "review-change"; readonly changes: readonly ChainReviewChange[] };

type PublishReadyResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "cancelled" | "deadline" | "publish-failed";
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
  private readonly capture: StepCapture;
  private readonly nodes: readonly NodeBinding[];
  private readonly generation: number;
  private readonly now: () => number;
  private readonly resultTtlMs: number;
  private readonly nodeTimeoutMs: number;
  private readonly deadlineAt: number | null;
  private readonly signal: AbortSignal;
  private readonly stepFacts: StepProgramFacts;
  private state: StepState;
  private readonly runs: NodeRunRecord[] = [];
  private readonly faults: ChainFault[] = [];
  private readonly readyResults: FinalCallResult[] = [];
  private readonly publishedIds = new Set<string>();
  // A chain without a policy node treats initial unknown decisions as resolved.
  private policyCompleted: boolean;

  constructor(
    private readonly input: RunStepChainInput,
    prepared: PreparedChainRunSuccess,
  ) {
    this.capture = prepared.capture;
    this.state = prepared.state;
    this.nodes = prepared.nodes;
    this.generation = prepared.generation;
    this.now = prepared.now;
    this.resultTtlMs = prepared.resultTtlMs;
    this.nodeTimeoutMs = prepared.nodeTimeoutMs;
    this.deadlineAt = prepared.deadlineAt;
    this.signal = prepared.signal;
    this.stepFacts = prepared.facts;
    this.identity = {
      sessionId: this.capture.sessionId,
      generation: this.generation,
      stepKey: this.capture.stepKey,
    };
    this.host = { log: (entry) => this.audit({ kind: "node", entry }) };
    this.policyCompleted = !this.nodes.some(
      (binding) => binding.node.id === BUILTIN_POLICY_NODE,
    );
  }

  /** Run the ordered chain, handle human reviews, then publish all final calls. */
  async run(): Promise<RunStepChainResult> {
    this.recordInitialCallChanges();

    const nodeOutcome = await this.executeNodes();
    if (nodeOutcome !== undefined) return nodeOutcome;

    const initialPublish = this.publishInitialResults();
    if (initialPublish !== undefined) return initialPublish;

    const pending = pendingSummaries(this.state, this.policyCompleted);
    const humanOutcome = await this.confirmHuman(pending);
    if (humanOutcome !== undefined) return humanOutcome;

    if (this.signal.aborted) return this.stopped("cancelled");
    if (this.deadlineReached()) return this.stopped("deadline");

    const finalPublish = this.publishReady(this.state);
    const publishFailure = this.resultForPublishFailure(finalPublish);
    if (publishFailure !== undefined) return publishFailure;

    const remainingPending = pendingSummaries(this.state, this.policyCompleted);
    return finishChainRun(
      this.state,
      this.readyResults,
      this.runs,
      this.faults,
      remainingPending.length > 0 ? "pending" : "completed",
      this.policyCompleted,
    );
  }

  /** Attach stable run identity and send an audit event without affecting approval. */
  private audit(event: StepAuditPayload): void {
    notifyObserver(() => this.input.onAudit?.({ ...this.identity, ...event }));
  }

  /** Return the accumulated run state when cancellation or its deadline stops work. */
  private stopped(status: "cancelled" | "deadline"): RunStepChainResult {
    return finishChainRun(
      this.state,
      this.readyResults,
      this.runs,
      this.faults,
      status,
      this.policyCompleted,
    );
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
    const publishNow = this.now();
    if (this.deadlineAt !== null && publishNow >= this.deadlineAt) {
      return { ok: false, reason: "deadline" };
    }
    const published = publishFinalResults(publishState, {
      toolCallIds,
      generation: this.generation,
      nowMs: publishNow,
      ttlMs: this.resultTtlMs,
    });
    if (!published.ok) {
      return { ok: false, reason: "publish-failed", detail: published.reason };
    }
    for (const result of published.results) {
      this.publishedIds.add(result.toolCallId);
      this.readyResults.push(result);
      this.input.delivery?.deliver(result, publishState);
    }
    return { ok: true };
  }

  /** Convert publication cancellation, deadline, or failure to the run result. */
  private resultForPublishFailure(result: PublishReadyResult): RunStepChainResult | undefined {
    if (result.ok) return undefined;
    if (result.reason === "cancelled") return this.stopped("cancelled");
    if (result.reason === "deadline") return this.stopped("deadline");
    return { ok: false, reason: "publish-failed", detail: result.detail };
  }

  /** Publish initially resolved calls when a host delivery adapter is present. */
  private publishInitialResults(): RunStepChainResult | undefined {
    if (!this.input.delivery) return undefined;
    return this.resultForPublishFailure(this.publishReady(this.state));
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
  private async executeNodes(): Promise<RunStepChainResult | undefined> {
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
    if (this.deadlineReached()) return this.stopped("deadline");
    return undefined;
  }

  /** Execute one node, adopt its result or apply its call-level fault fallback. */
  private async executeNode(
    binding: NodeBinding,
    nodeIndex: number,
  ): Promise<RunStepChainResult | undefined> {
    const current = readyCallResults(this.state);
    const candidates = current.filter((summary) => summary.decision !== "deny" &&
      !this.publishedIds.has(summary.toolCallId) &&
      (!isModelReviewer(binding) || isPendingReview(summary)));
    const targets = new Set(candidates.map((summary) => summary.toolCallId));
    if (targets.size === 0) return undefined;

    const publishAfterNode = (): PublishReadyResult => this.publishReady(
      this.state,
      (summary) => summary.decision === "deny" ||
        this.nodes.slice(nodeIndex + 1).every(isModelReviewer),
    );
    if (this.signal.aborted) return this.stopped("cancelled");
    if (this.deadlineReached()) return this.stopped("deadline");

    const revisionBefore = this.state.revision;
    const bindingTimeout = Number.isSafeInteger(binding.timeoutMs) && binding.timeoutMs! > 0
      ? binding.timeoutMs! : this.nodeTimeoutMs;
    const remaining = this.deadlineAt === null
      ? bindingTimeout
      : Math.min(bindingTimeout, this.deadlineAt - this.now());
    if (remaining <= 0) return this.stopped("deadline");

    return this.runNodeEvaluation(binding, targets, revisionBefore, remaining, publishAfterNode);
  }

  /** Run one node under its timeout and translate cancellation, errors, and results. */
  private async runNodeEvaluation(
    binding: NodeBinding,
    targets: ReadonlySet<string>,
    revisionBefore: number,
    timeoutMs: number,
    publishAfterNode: () => PublishReadyResult,
  ): Promise<RunStepChainResult | undefined> {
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
      this.auditNodeStart(binding, revisionBefore);
      const evaluation = Promise.resolve().then(() => ApprovalNode.prototype.execute.call(
        binding.node,
        Object.freeze({
          capture: this.capture,
          state: this.state,
          node: {
            id: binding.node.id,
            position: binding.position,
            priority: binding.priority,
          },
          signal: nodeController.signal,
          deadlineAt: this.deadlineAt,
          targetCallIds: Object.freeze([...targets]),
          ...this.stepFacts,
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
      if (this.deadlineReached()) {
        this.recordNodeEnd(binding, revisionBefore, "timeout", {
          code: "APPROVAL_TIMEOUT",
          detail: "approval deadline reached",
        });
        return this.stopped("deadline");
      }
      faultDetail = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener("abort", onOuterAbort);
    }

    return this.applyNodeFault(binding, targets, revisionBefore, faultDetail, publishAfterNode);
  }

  /** Emit the start event immediately before the node's evaluate method begins. */
  private auditNodeStart(binding: NodeBinding, revision: number): void {
    this.audit({ kind: "node-start", entry: {
      kind: "node-start",
      nodeId: binding.node.id,
      position: binding.position,
      priority: binding.priority,
      revision,
    } });
  }

  /** Adopt an accepted node submission, record its changes, and publish eligible calls. */
  private adoptNodeResult(
    binding: NodeBinding,
    applied: AppliedNodeResult,
    revisionBefore: number,
    publishAfterNode: () => PublishReadyResult,
  ): RunStepChainResult | undefined {
    this.state = applied.state;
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
    this.runs.push(run);
    notifyObserver(() => this.host.log({ kind: "node", ...run }));
    return this.resultForPublishFailure(publishAfterNode());
  }

  /** Apply fail-closed decisions after a node error, then audit and publish them. */
  private applyNodeFault(
    binding: NodeBinding,
    targets: ReadonlySet<string>,
    revisionBefore: number,
    faultDetail: string | null,
    publishAfterNode: () => PublishReadyResult,
  ): RunStepChainResult | undefined {
    const timedOut = faultDetail === "timeout";
    const faultReason = boundedReason(
      timedOut ? "APPROVAL_TIMEOUT" : "APPROVAL_ERROR",
      `${binding.node.id}: ${faultDetail ?? "unknown failure"}`,
    );
    this.faults.push({ nodeId: binding.node.id, reason: faultReason });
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
    this.runs.push(run);
    // A timeout ends the evaluation without a result, so it has its own audit outcome.
    notifyObserver(() => this.host.log({
      kind: "node",
      ...run,
      outcome: timedOut ? "timeout" : "fault",
      reason: faultReason,
    }));
    return this.resultForPublishFailure(publishAfterNode());
  }

  /** Record the end of an evaluation stopped by cancellation or the step deadline. */
  private recordNodeEnd(
    binding: NodeBinding,
    revision: number,
    outcome: "cancelled" | "timeout",
    reason?: Reason,
  ): void {
    notifyObserver(() => this.host.log({
      kind: "node",
      nodeId: binding.node.id,
      position: binding.position,
      priority: binding.priority,
      revisionBefore: revision,
      revisionAfter: revision,
      outcome,
      ...(reason === undefined ? {} : { reason }),
    }));
  }

  /** Ask the injected human adapter to resolve each pending call concurrently. */
  private async confirmHuman(
    pending: readonly CallSummary[],
  ): Promise<RunStepChainResult | undefined> {
    const approver = this.input.human;
    if (pending.length === 0 || !approver) return undefined;

    const completions = new Map(
      pending.map((summary) => [this.requestHuman(summary, approver), summary] as const),
    );
    const remaining = new Set(completions.keys());
    while (remaining.size > 0) {
      const completion = await Promise.race(
        [...remaining].map(async (promise) => ({ promise, outcome: await promise })),
      );
      remaining.delete(completion.promise);
      const summary = completions.get(completion.promise);
      if (!summary) continue;
      const outcome = completion.outcome;
      if (outcome.kind === "cancelled") return this.stopped("cancelled");
      if (outcome.kind === "deadline") return this.stopped("deadline");

      if (this.signal.aborted) return this.stopped("cancelled");
      if (this.deadlineReached()) return this.stopped("deadline");

      const applied = applyHumanResponse(this.state, summary.toolCallId, outcome.response);
      if (!applied.ok) {
        this.faults.push({
          nodeId: HUMAN_NODE.id,
          reason: boundedReason("APPROVAL_ERROR", applied.reason),
        });
        break;
      }
      this.state = applied.state;
      // A review is audited only after its submission has been accepted.
      if (applied.reviews.length > 0) {
        this.audit({ kind: "review-change", changes: applied.reviews });
      }
      if (this.input.delivery) {
        const publishFailure = this.resultForPublishFailure(this.publishReady(this.state));
        if (publishFailure !== undefined) return publishFailure;
      }
    }
    return undefined;
  }

  /** Build one human request and enforce cancellation and the shared deadline around it. */
  private async requestHuman(
    pendingSummary: CallSummary,
    approver: HumanApprover,
  ): Promise<HumanOutcome> {
    if (this.signal.aborted) return { kind: "cancelled" };
    if (this.deadlineReached()) return { kind: "deadline" };

    const call = this.state.calls.find(
      (entry) => entry.toolCallId === pendingSummary.toolCallId,
    );
    if (!call) {
      return {
        kind: "response",
        response: { decision: "deny", reason: { code: "HOST_CHECK_FAILED", detail: "unknown-tool-call-id" } },
      };
    }

    const humanController = new AbortController();
    const onHumanAbort = () => humanController.abort(this.signal.reason);
    this.signal.addEventListener("abort", onHumanAbort, { once: true });
    const humanAborted = new Promise<never>((_, reject) => {
      const rejectAbort = () => reject(humanController.signal.reason ?? new Error("aborted"));
      if (humanController.signal.aborted) rejectAbort();
      else humanController.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    const humanRemaining = this.deadlineAt === null ? null : this.deadlineAt - this.now();
    if (humanRemaining !== null && humanRemaining <= 0) {
      this.signal.removeEventListener("abort", onHumanAbort);
      return { kind: "deadline" };
    }
    const humanTimer = humanRemaining === null
      ? null
      : setTimeout(
          () => humanController.abort(new Error("deadline")),
          humanRemaining,
        );
    const request: HumanRequest = Object.freeze({
      capture: this.capture,
      call,
      summary: pendingSummary,
      state: this.state,
      ...this.stepFacts,
      ...(this.input.mode === undefined ? {} : { mode: this.input.mode }),
      signal: humanController.signal,
    });

    let raw: HumanResponse;
    try {
      const response = Promise.resolve().then(() => approver(request));
      response.catch(() => undefined);
      raw = await Promise.race([response, humanAborted]);
    } catch {
      if (this.signal.aborted) return { kind: "cancelled" };
      if (this.deadlineReached()) return { kind: "deadline" };
      raw = { decision: "deny", reason: { code: "APPROVAL_ERROR", detail: "human adapter failed" } };
    } finally {
      if (humanTimer !== null) clearTimeout(humanTimer);
      this.signal.removeEventListener("abort", onHumanAbort);
    }

    if (this.signal.aborted) return { kind: "cancelled" };
    if (this.deadlineReached()) return { kind: "deadline" };
    return {
      kind: "response",
      response: validHumanResponse(raw) ?? {
        decision: "deny",
        reason: { code: "APPROVAL_ERROR", detail: "invalid human response" },
      },
    };
  }

  /** Check the shared run deadline using the injected clock. */
  private deadlineReached(): boolean {
    return this.deadlineAt !== null && this.now() >= this.deadlineAt;
  }
}

/**
 * Prepare one step, run its ordered approval chain, and publish final per-call
 * decisions through the configured delivery adapter.
 */
export async function runStepChain(input: RunStepChainInput): Promise<RunStepChainResult> {
  const prepared = prepareChainRun(input);
  if (!prepared.ok) return prepared;
  return new StepChainRunner(input, prepared).run();
}
