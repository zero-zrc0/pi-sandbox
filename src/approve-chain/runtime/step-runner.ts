import { prepareAnalyzedCalls } from "../contracts/prepare";
/**
 * Step runner.
 *
 * One chain run per step, one join promise per direct call. The runner owns the
 * host-side lifecycle: begin validation, capacity, abort
 * linking, per-call results, invalidation and session-memory finalization.
 *
 * The host validates the tool events before reserving a step. The runner
 * owns call settlement and passes the initialized state to the node chain.
 */
import type { ChainCompletion, ChainRunStatus, NodeBinding, RunStepChainInput, RunStepChainResult } from "#approve-chain/runtime/run-step-chain";
import { adoptCallStates, createStepCalls, type Call, type PreparedCall } from "./step-calls";
import type {
  FinalCallResult,
  StepIdentity,
  StepInput,
  StepState,
} from "#approve-chain/contracts";
import type {
  SessionMemoryFinalizeInput,
  ReviewerMode,
  ReviewerSessionFacts,
} from "#approve-chain/services/context/types";

/** Internal bounds for a session's running approval steps. */
export interface StepRunnerLimits {
  readonly maxActiveSteps: number;
  readonly maxPendingCalls: number;
}

/** Internal host boundaries. */
export const STEP_RUNNER_LIMITS: Readonly<StepRunnerLimits> = Object.freeze({
  maxActiveSteps: 64,
  maxPendingCalls: 512,
});

export type StepBlockedReason =
  | "aborted"
  | "disposed"
  | "invalid-input"
  | "capture-mismatch"
  | "unknown-step"
  | "unknown-call"
  | "chain-failed"
  | "chain-cancelled"
  | "approval-unavailable"
  | "no-result"
  | "capacity"
  | "duplicate-step"
  | "duplicate-call";

export type ApproveResult =
  | FinalCallResult
  | { readonly decision: "blocked"; readonly reason: StepBlockedReason };

export type StepOutcome = ApproveResult;

export interface StepBeginInput {
  readonly step: StepInput;
  readonly callUnits: Parameters<typeof prepareAnalyzedCalls>[1];
  readonly nodes: readonly NodeBinding[];
  /**
   * The directory the step was prepared in. Every later join of the step, and
   * every retained result, answers only while the caller asks from it.
   */
  readonly cwd: string;
  readonly mode: ReviewerMode;
  readonly sessionFacts: ReviewerSessionFacts;
  readonly signal?: AbortSignal;
  readonly onFinal?: (result: FinalCallResult, state: StepState) => void;
}

type StepPrepareInput = Pick<StepBeginInput, "step" | "cwd" | "mode" | "signal">;
type StepStartInput = Omit<StepBeginInput, keyof StepPrepareInput | "callUnits"> & { readonly state: StepState };

export interface PreparedApprovalStep extends StepHandle {
  start(input: StepStartInput): void;
}

export type StepBeginOk = { readonly ok: true; readonly handle: StepHandle };
export type StepBeginFailure = {
  readonly ok: false;
  readonly reason:
    | "invalid-input"
      | "capture-mismatch"
    | "capacity"
    | "duplicate-step";
};
export type StepBeginResult = StepBeginOk | StepBeginFailure;

export interface StepHandle extends StepIdentity {
  readonly done: Promise<readonly StepOutcome[]>;
  readonly signal: AbortSignal;
  readonly calls: readonly Call[];
  call(toolCallId: string): Call | undefined;
  cancel(reason?: StepBlockedReason): void;
  join(
    toolCallId: string,
    options?: { readonly signal?: AbortSignal; readonly cwd?: string },
  ): Promise<StepOutcome>;
}

export interface StepRunnerSessionMemoryPort {
  finalize(input: SessionMemoryFinalizeInput): unknown | Promise<unknown>;
  discard(toolCallId: string): void;
  dispose?(): void;
}

export interface StepRunnerOptions {
  readonly audit?: RunStepChainInput["audit"];
  readonly runChain: (input: RunStepChainInput) => Promise<ChainCompletion | RunStepChainResult>;
  readonly sessionMemory?: StepRunnerSessionMemoryPort;
}

export interface StepRunner {
  /** Reserve each call's result promise before analysis starts. */
  prepare(input: StepPrepareInput): { readonly ok: true; readonly handle: PreparedApprovalStep } | StepBeginFailure;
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

/** Validate the batch identifiers before reserving result slots. */
function validStepInput(value: unknown): value is StepInput {
  if (!isRecord(value)) return false;
  if (
    !nonEmptyString(value.stepKey) ||
    !nonEmptyString(value.sessionId) ||
    !nonEmptyString(value.sourceEntryId)
  ) {
    return false;
  }
  const directCalls = value.calls;
  if (!Array.isArray(directCalls) || directCalls.length === 0) return false;
  const seen = new Set<string>();
  for (const call of directCalls) {
    if (!isRecord(call) || !nonEmptyString(call.toolCallId)) return false;
    if (seen.has(call.toolCallId)) return false;
    seen.add(call.toolCallId);
  }
  return true;
}

function isValidPrepareInput(input: StepPrepareInput): boolean {
  if (!isRecord(input)) return false;
  if (!validStepInput(input.step)) return false;
  if (!nonEmptyString(input.cwd)) return false;
  if (!REVIEWER_MODES.includes(input.mode)) return false;
  return true;
}

function blocked(reason: StepBlockedReason): StepOutcome {
  return Object.freeze({ decision: "blocked" as const, reason });
}

interface StepRecord {
  readonly stepKey: string;
  readonly cwd: string;
  sessionFacts?: ReviewerSessionFacts;
  onFinal?: StepBeginInput["onFinal"];
  readonly mode: ReviewerMode;
  readonly signal: AbortSignal;
  readonly controller: AbortController;
  readonly calls: ReadonlyMap<string, PreparedCall>;
  readonly done: Promise<readonly StepOutcome[]>;
  readonly resolveDone: (outcomes: readonly StepOutcome[]) => void;
  readonly handle: PreparedApprovalStep;
  readonly externalCleanups: (() => void)[];
  readonly detachAbort: () => void;
  readonly lifetime: { abortReason: StepBlockedReason | undefined };
  ended: boolean;
}

export function createStepRunner(options: StepRunnerOptions): StepRunner {
  const limits = STEP_RUNNER_LIMITS;
  const sessionMemory = options.sessionMemory;

  const active = new Set<StepRecord>();
  const findActive = (key: string) => {
    for (const step of active) if (step.stepKey === key) return step;
    return undefined;
  };
  let pendingCalls = 0;
  let epoch = 0;
  let disposed = false;

  function createStepRecord(input: StepPrepareInput): StepRecord {
    const source = input.step;
    const controller = new AbortController();
    const stepEpoch = epoch;
    const externalSignal = input.signal;
    const signal = externalSignal === undefined ? controller.signal : AbortSignal.any([controller.signal, externalSignal]);
    const lifetime: StepRecord["lifetime"] = { abortReason: undefined };
    const calls = createStepCalls(source, {
      cwd: input.cwd,
      invalidReason: () => {
        if (disposed) return "disposed";
        if (controller.signal.aborted || externalSignal?.aborted) return lifetime.abortReason ?? "aborted";
        if (epoch !== stepEpoch) return "aborted";
        return undefined;
      },
      onProduced: () => { pendingCalls -= 1; },
      onFinal: (result, state) => record.onFinal?.(result, state),
    });

    let resolveDone!: (outcomes: readonly StepOutcome[]) => void;
    const done = new Promise<readonly StepOutcome[]>((resolve) => {
      resolveDone = resolve;
    });

    let started = false;
    const handle: PreparedApprovalStep = {
      stepKey: source.stepKey,
      sourceEntryId: source.sourceEntryId,
      sessionId: source.sessionId,

      done,
      signal,
      calls: Object.freeze(Array.from(calls.values(), ({ call }) => call)),
      call: (toolCallId) => calls.get(toolCallId)?.call,
      start(facts) {
        if (started || record.ended) return;
        started = true;
        run(record, facts);
      },
      cancel(reason = "aborted") {
        if (controller.signal.aborted) return;
        lifetime.abortReason = reason;
        controller.abort();
      },
      join: (toolCallId, joinOptions) => {
        if (!nonEmptyString(toolCallId)) return Promise.resolve(blocked("invalid-input"));
        return calls.get(toolCallId)?.call.claim(joinOptions) ?? Promise.resolve(blocked("unknown-call"));
      },
    };

    const externalCleanups: (() => void)[] = [];
    const record: StepRecord = {
      stepKey: source.stepKey,

      cwd: input.cwd,
      mode: input.mode,
      signal,
      controller,
      calls,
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
    return step.handle.calls.map(() => blocked(reason));
  }

  /**
   * Settle the session-memory suggestions for one finished step: blocked and
   * unresolved calls are discarded immediately, final verdicts are finalized after
   * the join delivery. A memory failure never changes the host decision.
   */
  function releaseSessionMemory(
    step: StepRecord,
    outcomes: readonly StepOutcome[],
    finalState: StepState | undefined,
  ): void {
    const port = sessionMemory;
    if (port === undefined) return;

    const finalDecisions = new Map<string, "allow" | "deny">();
    for (let index = 0; index < step.handle.calls.length; index += 1) {
      const callId = step.handle.calls[index]!.toolCallId;
      const outcome = outcomes[index];
      if (outcome === undefined) continue;
      if (outcome.decision === "allow" || outcome.decision === "deny") {
        finalDecisions.set(callId, outcome.decision);
        continue;
      }
      try {
        port.discard(callId);
      } catch {
        // Releasing a candidate never changes the host decision.
      }
    }
    if (finalDecisions.size === 0 || finalState === undefined || step.sessionFacts === undefined || step.signal.aborted) return;

    const calls = finalState.calls
      .filter((call) => finalDecisions.has(call.toolCallId))
      .map((call) => Object.freeze({
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        ...(call.parentToolCallId === undefined ? {} : { parentToolCallId: call.parentToolCallId }),
        arguments: call.arguments,
        decision: finalDecisions.get(call.toolCallId)!,
      }));
    if (calls.length === 0) return;

    const input: SessionMemoryFinalizeInput = Object.freeze({
      stepKey: step.stepKey,
      sessionId: step.handle.sessionId,
      owner: step.sessionFacts.view.owner,
      calls,
      mode: step.mode,
      revisions: step.sessionFacts.revisions,
      signal: step.signal,
    });
    queueMicrotask(() => queueMicrotask(() => {
      if (disposed || step.signal.aborted) return;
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
        // Session memory never changes a delivered decision.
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
    active.delete(step);
    step.detachAbort();
    const finalOutcomes = Array.from(step.calls.values(), (call, index) =>
      call.settle(outcomes[index] ?? blocked("no-result"), finalState));
    releaseSessionMemory(step, finalOutcomes, finalState);
    step.resolveDone(finalOutcomes);
  }

  /** The blocked reason a chain ending leaves for calls it never published. */
  function endingReason(status: ChainRunStatus): StepBlockedReason {
    switch (status) {
      case "cancelled":
        return "chain-cancelled";
      case "pending":
        return "approval-unavailable";
      default:
        return "no-result";
    }
  }

  function handleChainResult(step: StepRecord, result: ChainCompletion | RunStepChainResult): void {
    if (step.ended) return;
    if (!result.ok) {
      finishStep(step, blockAll(step, "chain-failed"), undefined);
      return;
    }
    adoptCallStates(step.calls, result.state);
    if (!("results" in result)) {
      finishStep(step, blockAll(step, endingReason(result.status)), result.state);
      return;
    }
    const byId = new Map<string, FinalCallResult>();
    for (const finalResult of result.results) byId.set(finalResult.toolCallId, finalResult);
    const missingReason = endingReason(result.status);
    const outcomes = step.handle.calls.map(({ toolCallId }): StepOutcome => {
      const finalResult = byId.get(toolCallId);
      if (finalResult === undefined) return blocked(missingReason);
      return finalResult;
    });
    finishStep(step, outcomes, result.state);
  }

  function prepare(input: StepPrepareInput): ReturnType<StepRunner["prepare"]> {
    if (disposed || !isValidPrepareInput(input)) return { ok: false, reason: "invalid-input" };
    if (findActive(input.step.stepKey)) return { ok: false, reason: "duplicate-step" };
    // Capacity is decided before the chain starts: a rejected begin leaves no
    // pending call and no chain run behind.
    if (active.size >= limits.maxActiveSteps) return { ok: false, reason: "capacity" };
    if (pendingCalls + input.step.calls.length > limits.maxPendingCalls) {
      return { ok: false, reason: "capacity" };
    }

    const step = createStepRecord(input);
    active.add(step);
    pendingCalls += step.handle.calls.length;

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
    return { ok: true, handle: step.handle };
  }

  function begin(input: StepBeginInput): StepBeginResult {
    if (disposed || !isValidPrepareInput(input) ||
        !(input.callUnits instanceof Map) || !Array.isArray(input.nodes) ||
        !isRecord(input.sessionFacts) || !isRecord(input.sessionFacts.view)) {
      return { ok: false, reason: "invalid-input" };
    }
    const existing = findActive(input.step.stepKey);
    if (existing !== undefined) {
      return existing.handle.sessionId === input.step.sessionId && existing.cwd === input.cwd
        ? { ok: true, handle: existing.handle }
        : { ok: false, reason: "capture-mismatch" };
    }
    const prepared = prepare(input);
    if (prepared.ok) {
      const facts = prepareAnalyzedCalls(input.step, input.callUnits);
      if (facts.ok) prepared.handle.start({ ...input, state: facts.state });
      else prepared.handle.cancel("chain-failed");
    }
    return prepared;
  }

  function run(step: StepRecord, input: StepStartInput): void {
    const { state } = input;
    const { handle } = step;
    if (state.stepKey !== handle.stepKey || state.sessionId !== handle.sessionId ||
        state.sourceEntryId !== handle.sourceEntryId || state.revision !== 1 || state.calls.length !== handle.calls.length ||
        state.calls.some((call, index) => {
          const original = handle.calls[index];
          return original === undefined || call.toolCallId !== original.toolCallId ||
            call.toolName !== original.toolName || call.parentToolCallId !== original.parentToolCallId ||
            call.arguments !== original.arguments || call.hostExecutionRequest !== original.hostExecutionRequest ||
            call.decision !== "unknown" || call.review !== undefined;
        })) {
      finishStep(step, blockAll(step, "capture-mismatch"), undefined);
      return;
    }
    step.sessionFacts = input.sessionFacts;
    adoptCallStates(step.calls, input.state);
    if (input.onFinal !== undefined) step.onFinal = input.onFinal;
    const chainInput: RunStepChainInput = {
      audit: options.audit,
      nodes: input.nodes,
      step: {
        cwd: step.cwd,
        state: input.state,
        mode: step.mode,
        signal: step.signal,
        calls: step.calls,
      },
    };
    let chain: Promise<ChainCompletion | RunStepChainResult>;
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

  }

  /** Force every active step into its blocked terminal state. */
  function tearDownActive(reason: StepBlockedReason): void {
    for (const step of [...active]) {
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
      sessionMemory?.dispose?.();
    } catch {
      // Releasing session memory never changes a host decision.
    }
  }

  return {
    begin,
    prepare,
    hasStep: (stepKey) => typeof stepKey === "string" && findActive(stepKey) !== undefined,
    invalidate,
    dispose,
    state: () => {
      return {
        activeSteps: active.size,
        pendingCalls,
      };
    },
  };
}

