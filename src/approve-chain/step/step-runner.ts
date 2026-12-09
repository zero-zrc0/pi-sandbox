/**
 * Step runner.
 *
 * One chain run per step, one join promise per direct call. The runner owns the
 * host-side lifecycle: begin validation, generation fencing, capacity, abort
 * linking, result publication into the per-call joins,
 * invalidation, deferred-learning release and the audit envelope around the
 * injected chain runtime.
 *
 * The chain runtime is an injected port, so this module never imports the
 * runtime/contracts implementation as a value: capture, units, nodes and
 * results are treated as plain frozen data and only their shared shapes are
 * imported as types.
 */
import type {
  ChainAuditEntry,
  ChainReviewChange,
  ChainRunStatus,
  ChainCallChange,
  HumanApprover,
  NodeBinding,
  RunStepChainInput,
  RunStepChainResult,
  SessionReviewPort,
  StepAuditEvent,
} from "#approve-chain/step/run-step-chain";
export type { StepAuditEvent } from "#approve-chain/step/run-step-chain";
import { StepDelivery } from "./step-delivery";
import type {
  BashProgramFactsView,
  FinalCallResult,
  StepCapture,
  StepState,
  UnitPreparation,
  Reason,
} from "#approve-chain/contracts";
import type { PowerShellProgramFactsView } from "#approve-chain/services/tool-analysis/access-intent/powershell/analysis";
import type {
  LearningFinalizeInput,
  ReviewerMode,
  ReviewerSessionFacts,
} from "#approve-chain/context/types";

/** Internal bounds for a session's running approval steps. */
export interface StepRunnerLimits {
  readonly nodeTimeoutMs: number;
  readonly resultTtlMs: number;
  readonly stepDeadlineMs: number;
  readonly maxActiveSteps: number;
  readonly maxPendingCalls: number;
}

/** Internal host boundaries. */
export const STEP_RUNNER_LIMITS: Readonly<StepRunnerLimits> = Object.freeze({
  nodeTimeoutMs: 30_000,
  resultTtlMs: 5 * 60_000,
  stepDeadlineMs: 5 * 60_000,
  maxActiveSteps: 64,
  maxPendingCalls: 512,
});

export type StepBlockedReason =
  | "aborted"
  | "disposed"
  | "deadline"
  | "invalid-input"
  | "generation-stale"
  | "capture-mismatch"
  | "unknown-step"
  | "unknown-call"
  | "chain-failed"
  | "chain-cancelled"
  | "chain-deadline"
  | "approval-unavailable"
  | "no-result"
  | "capacity"
  | "duplicate-step"
  | "duplicate-call"
  | "expired";

export type StepOutcome =
  | { readonly decision: "allow" | "deny" | "escalate"; readonly result: FinalCallResult }
  | { readonly decision: "blocked"; readonly reason: StepBlockedReason };

export interface StepBeginInput {
  readonly capture: StepCapture;
  readonly units: readonly UnitPreparation[];
  readonly nodes: readonly NodeBinding[];
  readonly generation: number;
  /**
   * The directory the step was prepared in. Every later join of the step, and
   * every retained result, answers only while the caller asks from it.
   */
  readonly cwd: string;
  readonly mode: ReviewerMode;
  readonly sessionFacts: ReviewerSessionFacts;
  readonly bashPrograms?: Readonly<Record<string, BashProgramFactsView>>;
  readonly powershellPrograms?: Readonly<Record<string, PowerShellProgramFactsView>>;
  readonly selectedFilePaths?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number | null;
  readonly human?: HumanApprover;
  /** The host session memory, checked as a scoped review for pending asks. */
  readonly sessionReviews?: SessionReviewPort;
  readonly onFinal?: (result: FinalCallResult, state: StepState) => void;
}

export type StepBeginOk = { readonly ok: true; readonly handle: StepHandle };
export type StepBeginFailure = {
  readonly ok: false;
  readonly reason:
    | "invalid-input"
    | "generation-stale"
    | "capture-mismatch"
    | "capacity"
    | "duplicate-step";
};
export type StepBeginResult = StepBeginOk | StepBeginFailure;

export interface StepHandle {
  readonly stepKey: string;
  readonly captureDigest: string;
  readonly generation: number;
  readonly done: Promise<readonly StepOutcome[]>;
  join(
    toolCallId: string,
    options?: { readonly signal?: AbortSignal; readonly cwd?: string },
  ): Promise<StepOutcome>;
}

export interface StepRunnerLearningPort {
  finalize(input: LearningFinalizeInput): unknown | Promise<unknown>;
  discard(toolCallId: string): void;
  dispose?(): void;
}

export interface StepRunnerOptions {
  readonly currentGeneration: () => number | undefined;
  readonly runChain: (input: RunStepChainInput) => Promise<RunStepChainResult>;
  readonly now?: () => number;
  readonly learning?: StepRunnerLearningPort;
  readonly onAudit?: (event: StepAuditEvent) => void;
}

export interface StepRunner {
  begin(input: StepBeginInput): StepBeginResult;
  /** Active steps only. */
  hasStep(stepKey: string): boolean;
  invalidate(): void;
  dispose(): void;
  state(): {
    readonly activeSteps: number;
    readonly pendingCalls: number;
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}


const REVIEWER_MODES: readonly ReviewerMode[] = [
  "read-only",
  "default",
  "auto-review",
  "full-access",
];

/** Structural capture check: the runner only relies on plain frozen data. */
function isCaptureLike(value: unknown): value is StepCapture {
  if (!isRecord(value)) return false;
  if (
    !nonEmptyString(value.stepKey) ||
    !nonEmptyString(value.sessionId) ||
    !nonEmptyString(value.sourceEntryId) ||
    !nonEmptyString(value.digest)
  ) {
    return false;
  }
  if (!Number.isSafeInteger(value.manifestRevision) || (value.manifestRevision as number) < 0) {
    return false;
  }
  if (value.complete !== true) return false;
  const directCalls = value.directCalls;
  if (!Array.isArray(directCalls) || directCalls.length === 0) return false;
  const seen = new Set<string>();
  for (const call of directCalls) {
    if (!isRecord(call) || !nonEmptyString(call.toolCallId)) return false;
    if (seen.has(call.toolCallId)) return false;
    seen.add(call.toolCallId);
  }
  return true;
}

function isValidBeginInput(input: StepBeginInput): boolean {
  if (!isRecord(input)) return false;
  if (!isCaptureLike(input.capture)) return false;
  if (!Array.isArray(input.units) || !Array.isArray(input.nodes)) return false;
  if (!Number.isSafeInteger(input.generation) || input.generation < 0) return false;
  if (!nonEmptyString(input.cwd)) return false;
  if (!REVIEWER_MODES.includes(input.mode)) return false;
  if (!isRecord(input.sessionFacts) || !isRecord(input.sessionFacts.view)) return false;
  const deadlineAt = input.deadlineAt;
  if (
    deadlineAt !== undefined &&
    deadlineAt !== null &&
    (!Number.isSafeInteger(deadlineAt) || deadlineAt < 0)
  ) {
    return false;
  }
  return true;
}

function blocked(reason: StepBlockedReason): StepOutcome {
  return Object.freeze({ decision: "blocked" as const, reason });
}

const AUDIT_OMISSION = "…";

/**
 * Host-side audit redaction: a reason may describe the structural category but
 * a Bash command fragment (after `command:` or a backtick-quoted command) never
 * reaches the audit sink.
 */
function sanitizeAuditText(reason: string): string {
  return reason
    .replace(/`[^`\n]*`/g, AUDIT_OMISSION)
    .replace(/(command\s*:)[^\n]*/gi, `$1 ${AUDIT_OMISSION}`)
    // The structure-analysis node embeds the analyzed Bash fragment after the
    // unit index; the audit keeps only the category.
    .replace(/^(structure:bash:\d+):[\s\S]*$/, `$1:${AUDIT_OMISSION}`);
}

export function sanitizeAuditReason(reason: Reason): Reason;
export function sanitizeAuditReason(reason: string | Reason): string | Reason;
export function sanitizeAuditReason(reason: string | Reason): string | Reason {
  if (typeof reason === "string") return sanitizeAuditText(reason);
  if (reason.detail === undefined) return reason;
  return Object.freeze({ ...reason, detail: sanitizeAuditText(reason.detail) });
}

function sanitizeNodeAudit(entry: ChainAuditEntry): ChainAuditEntry {
  if (entry.reason === undefined) return entry;
  return Object.freeze({ ...entry, reason: sanitizeAuditReason(entry.reason) });
}

function sanitizeCallChanges(changes: readonly ChainCallChange[]): readonly ChainCallChange[] {
  return Object.freeze(changes.map((change) =>
    Object.freeze({
      ...change,
      ...(change.reason === undefined ? {} : { reason: sanitizeAuditReason(change.reason) }),
    })));
}

function sanitizeReviewChanges(changes: readonly ChainReviewChange[]): readonly ChainReviewChange[] {
  return Object.freeze(changes.map((change) =>
    Object.freeze({
      ...change,
      ...(change.reason === undefined ? {} : { reason: sanitizeAuditReason(change.reason) }),
    })));
}

interface StepRecord {
  readonly stepKey: string;
  readonly captureDigest: string;
  readonly generation: number;
  readonly cwd: string;
  readonly capture: StepCapture;
  readonly sessionFacts: ReviewerSessionFacts;
  readonly mode: ReviewerMode;
  readonly signal: AbortSignal;
  readonly controller: AbortController;
  readonly deadlineAt: number | null;
  readonly callOrder: readonly string[];
  readonly delivery: StepDelivery;
  readonly done: Promise<readonly StepOutcome[]>;
  readonly resolveDone: (outcomes: readonly StepOutcome[]) => void;
  readonly handle: StepHandle;
  readonly externalCleanups: (() => void)[];
  readonly detachAbort: () => void;
  readonly lifetime: { abortReason: StepBlockedReason | undefined };
  ended: boolean;
}

export function createStepRunner(options: StepRunnerOptions): StepRunner {
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const limits = STEP_RUNNER_LIMITS;
  const learning = options.learning;
  const onAudit = typeof options.onAudit === "function" ? options.onAudit : undefined;

  const steps = new Map<string, StepRecord>();
  let pendingCalls = 0;
  let epoch = 0;
  let disposed = false;

  function notifyAudit(event: StepAuditEvent): void {
    if (onAudit === undefined) return;
    try {
      onAudit(event);
    } catch {
      // An audit sink must never change the chain decision.
    }
  }

  function currentGeneration(): number | undefined {
    try {
      return options.currentGeneration();
    } catch {
      return undefined;
    }
  }

  function readNow(): number {
    const value = now();
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  }

  function createStepRecord(input: StepBeginInput): StepRecord {
    const capture = input.capture;
    const controller = new AbortController();
    const deadlineAt = input.deadlineAt === undefined
      ? readNow() + limits.stepDeadlineMs
      : input.deadlineAt;

    const callOrder = capture.directCalls.map((call) => call.toolCallId);
    const stepEpoch = epoch;
    const generation = input.generation;
    const externalSignal = input.signal;
    const lifetime: StepRecord["lifetime"] = { abortReason: undefined };
    const delivery = new StepDelivery({
      capture,
      generation,
      cwd: input.cwd,
      now: readNow,
      invalidReason: () => {
        if (disposed) return "disposed";
        if (controller.signal.aborted || externalSignal?.aborted) return lifetime.abortReason ?? "aborted";
        if (epoch !== stepEpoch || currentGeneration() !== generation) return "generation-stale";
        return undefined;
      },
      onProduced: () => { pendingCalls -= 1; },
      ...(input.onFinal === undefined ? {} : { onFinal: input.onFinal }),
    });

    let resolveDone!: (outcomes: readonly StepOutcome[]) => void;
    const done = new Promise<readonly StepOutcome[]>((resolve) => {
      resolveDone = resolve;
    });

    const handle: StepHandle = {
      stepKey: capture.stepKey,
      captureDigest: capture.digest,
      generation: input.generation,
      done,
      join: (toolCallId, joinOptions) => delivery.join(toolCallId, joinOptions),
    };

    const externalCleanups: (() => void)[] = [];
    const record: StepRecord = {
      stepKey: capture.stepKey,
      captureDigest: capture.digest,
      generation: input.generation,
      cwd: input.cwd,
      capture,
      sessionFacts: input.sessionFacts,
      mode: input.mode,
      signal: controller.signal,
      controller,
      deadlineAt,
      callOrder,
      delivery,
      done,
      resolveDone,
      handle,
      externalCleanups,
      detachAbort: () => {
        for (const cleanup of externalCleanups) cleanup();
        externalCleanups.length = 0;
      },
      lifetime,
      ended: false,
    };

    // An aborted step stops delivering immediately, whatever the chain later reports.
    const onStepAbort = () => {
      if (record.ended) return;
      finishStep(record, blockAll(record, lifetime.abortReason ?? "aborted"), undefined);
    };
    controller.signal.addEventListener("abort", onStepAbort, { once: true });
    externalCleanups.push(() => controller.signal.removeEventListener("abort", onStepAbort));

    return record;
  }

  function blockAll(step: StepRecord, reason: StepBlockedReason): readonly StepOutcome[] {
    return step.callOrder.map(() => blocked(reason));
  }

  /**
   * Settle the deferred-learning candidates for one finished step: blocked and
   * non-allow calls are discarded immediately, a final allow is finalized after
   * the join delivery. A learning failure never changes the host decision.
   */
  function releaseLearning(
    step: StepRecord,
    outcomes: readonly StepOutcome[],
    finalState: StepState | undefined,
  ): void {
    const port = learning;
    if (port === undefined) return;

    const allowIds = new Set<string>();
    for (let index = 0; index < step.callOrder.length; index += 1) {
      const callId = step.callOrder[index];
      const outcome = outcomes[index];
      if (outcome === undefined) continue;
      if (outcome.decision === "allow") {
        allowIds.add(callId);
        continue;
      }
      try {
        port.discard(callId);
      } catch {
        // Releasing a candidate never changes the host decision.
      }
    }
    if (allowIds.size === 0 || finalState === undefined) return;

    const calls = finalState.calls
      .filter((call) => allowIds.has(call.toolCallId))
      .map((call) => Object.freeze({
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        ...(call.parentToolCallId === undefined ? {} : { parentToolCallId: call.parentToolCallId }),
        arguments: call.arguments,
        argumentsDigest: call.argumentsDigest,
        digest: call.digest,
        units: call.units,
        decision: "allow" as const,
      }));
    if (calls.length === 0) return;

    const input: LearningFinalizeInput = Object.freeze({
      stepKey: step.stepKey,
      sessionId: step.capture.sessionId,
      owner: step.sessionFacts.view.owner,
      calls,
      mode: step.mode,
      revisions: step.sessionFacts.revisions,
      signal: step.signal,
      deadline: step.deadlineAt,
    });
    queueMicrotask(() => queueMicrotask(() => {
      try {
        const returned = port.finalize(input);
        if (
          returned !== null &&
          returned !== undefined &&
          typeof (returned as PromiseLike<unknown>).then === "function"
        ) {
          void Promise.resolve(returned).catch(() => undefined);
        }
      } catch {
        // Deferred learning never changes a delivered decision.
      }
    }));
  }

  function finishStep(
    step: StepRecord,
    outcomes: readonly StepOutcome[],
    finalState: StepState | undefined,
  ): void {
    if (step.ended) return;
    step.ended = true;
    steps.delete(step.stepKey);
    step.detachAbort();
    const finalOutcomes = step.delivery.finish(outcomes, finalState);
    releaseLearning(step, finalOutcomes, finalState);
    step.resolveDone(finalOutcomes);
  }

  /** The blocked reason a chain ending leaves for calls it never published. */
  function endingReason(status: ChainRunStatus): StepBlockedReason {
    switch (status) {
      case "cancelled":
        return "chain-cancelled";
      case "deadline":
        return "chain-deadline";
      case "pending":
        return "approval-unavailable";
      default:
        return "no-result";
    }
  }

  function handleChainResult(step: StepRecord, result: RunStepChainResult): void {
    if (step.ended) return;
    // A step only publishes into the publication generation it was frozen for.
    if (currentGeneration() !== step.generation) {
      finishStep(step, blockAll(step, "generation-stale"), undefined);
      return;
    }
    if (!result.ok) {
      finishStep(step, blockAll(step, "chain-failed"), undefined);
      return;
    }
    const byId = new Map<string, FinalCallResult>();
    for (const finalResult of result.results) byId.set(finalResult.toolCallId, finalResult);
    const missingReason = endingReason(result.status);
    const outcomes = step.callOrder.map((callId): StepOutcome => {
      const finalResult = byId.get(callId);
      if (finalResult === undefined) return blocked(missingReason);
      return Object.freeze({ decision: finalResult.decision, result: finalResult });
    });
    finishStep(step, outcomes, result.state);
  }

  function begin(input: StepBeginInput): StepBeginResult {
    if (disposed) return { ok: false, reason: "invalid-input" };
    if (!isValidBeginInput(input)) return { ok: false, reason: "invalid-input" };
    if (currentGeneration() !== input.generation) {
      return { ok: false, reason: "generation-stale" };
    }

    const existing = steps.get(input.capture.stepKey);
    if (existing !== undefined) {
      if (existing.generation !== input.generation) return { ok: false, reason: "generation-stale" };
      return existing.captureDigest === input.capture.digest && existing.cwd === input.cwd
        ? { ok: true, handle: existing.handle }
        : { ok: false, reason: "capture-mismatch" };
    }
    // Capacity is decided before the chain starts: a rejected begin leaves no
    // pending call and no chain run behind.
    if (steps.size >= limits.maxActiveSteps) return { ok: false, reason: "capacity" };
    if (pendingCalls + input.capture.directCalls.length > limits.maxPendingCalls) {
      return { ok: false, reason: "capacity" };
    }

    const step = createStepRecord(input);
    steps.set(step.stepKey, step);
    pendingCalls += step.callOrder.length;

    const external = input.signal;
    if (external !== undefined) {
      if (external.aborted) {
        step.controller.abort();
      } else {
        const listener = () => {
          step.controller.abort();
        };
        external.addEventListener("abort", listener, { once: true });
        step.externalCleanups.push(() => external.removeEventListener("abort", listener));
      }
    }
    // Aborting before the chain starts ends the step without any chain work.
    if (step.ended) return { ok: true, handle: step.handle };

    const chainInput: RunStepChainInput = {
      capture: step.capture,
      units: input.units,
      nodes: input.nodes,
      generation: step.generation,
      mode: input.mode,
      signal: step.signal,
      deadlineAt: step.deadlineAt,
      nodeTimeoutMs: limits.nodeTimeoutMs,
      resultTtlMs: limits.resultTtlMs,
      now,
      human: input.human,
      ...(input.sessionReviews === undefined ? {} : { sessionReviews: input.sessionReviews }),
      bashPrograms: input.bashPrograms,
      powershellPrograms: input.powershellPrograms,
      selectedFilePaths: input.selectedFilePaths,
      onAudit: (event) => {
        if (event.kind === "node") notifyAudit({ ...event, entry: sanitizeNodeAudit(event.entry) });
        else if (event.kind === "call-change") notifyAudit({ ...event, changes: sanitizeCallChanges(event.changes) });
        else if (event.kind === "review-change") notifyAudit({ ...event, changes: sanitizeReviewChanges(event.changes) });
        else notifyAudit(event);
      },
      delivery: step.delivery,
    };
    let chain: Promise<RunStepChainResult>;
    try {
      chain = options.runChain(chainInput);
    } catch (error) {
      chain = Promise.reject(error);
    }
    chain.then(
      (result) => {
        handleChainResult(step, result);
      },
      () => {
        finishStep(step, blockAll(step, "chain-failed"), undefined);
      },
    );

    return { ok: true, handle: step.handle };
  }

  /** Force every active step into its blocked terminal state. */
  function tearDownActive(reason: StepBlockedReason): void {
    for (const step of [...steps.values()]) {
      step.lifetime.abortReason = reason;
      step.controller.abort();
    }
  }

  function invalidate(): void {
    epoch += 1;
    tearDownActive("aborted");
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    epoch += 1;
    tearDownActive("disposed");
    try {
      learning?.dispose?.();
    } catch {
      // Releasing deferred learning never changes a host decision.
    }
  }

  return {
    begin,
    hasStep: (stepKey) => typeof stepKey === "string" && steps.has(stepKey),
    invalidate,
    dispose,
    state: () => {
      return {
        activeSteps: steps.size,
        pendingCalls,
      };
    },
  };
}

