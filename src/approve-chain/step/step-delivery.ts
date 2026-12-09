import type { FinalCallResult, StepCapture, StepState } from "../contracts";
import type { StepBlockedReason, StepOutcome } from "./step-runner";

interface CallDelivery {
  readonly promise: Promise<StepOutcome>;
  readonly resolve: (outcome: StepOutcome) => void;
  outcome?: StepOutcome;
  claimed: boolean;
}

function blocked(reason: StepBlockedReason): StepOutcome {
  return Object.freeze({ decision: "blocked", reason });
}

export class StepDelivery {
  private readonly calls = new Map<string, CallDelivery>();
  private ended = false;

  constructor(private readonly input: {
    readonly capture: StepCapture;
    readonly generation: number;
    readonly cwd: string;
    readonly now: () => number;
    readonly invalidReason: () => StepBlockedReason | undefined;
    readonly onProduced: () => void;
    readonly onFinal?: (result: FinalCallResult, state: StepState) => void;
  }) {
    for (const call of input.capture.directCalls) {
      let resolve!: (outcome: StepOutcome) => void;
      const promise = new Promise<StepOutcome>((done) => { resolve = done; });
      this.calls.set(call.toolCallId, { promise, resolve, claimed: false });
    }
  }

  async join(toolCallId: string, options?: { readonly signal?: AbortSignal; readonly cwd?: string }): Promise<StepOutcome> {
    if (typeof toolCallId !== "string" || toolCallId.trim().length === 0) return blocked("invalid-input");
    if (options?.cwd !== undefined && options.cwd !== this.input.cwd) return blocked("capture-mismatch");
    const call = this.calls.get(toolCallId);
    if (call === undefined) return blocked("unknown-call");
    if (call.claimed) return blocked("duplicate-call");
    const signal = options?.signal;
    if (signal?.aborted) return blocked("aborted");
    const outcome = signal === undefined ? await call.promise : await new Promise<StepOutcome>((resolve) => {
      let finished = false;
      const onAbort = () => {
        if (finished) return;
        finished = true;
        resolve(blocked("aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void call.promise.then((result) => {
        if (finished) return;
        finished = true;
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      });
    });
    if (signal?.aborted) return blocked("aborted");
    if (call.claimed) return blocked("duplicate-call");
    call.claimed = true;
    if (outcome.decision === "blocked") return outcome;
    const invalidReason = this.input.invalidReason();
    if (invalidReason !== undefined) return blocked(invalidReason);
    if (this.input.now() >= outcome.result.expiresAt) return blocked("expired");
    return outcome;
  }

  deliver(result: FinalCallResult, state: StepState): void {
    if (this.ended || this.input.invalidReason() !== undefined) return;
    if (result.sessionId !== this.input.capture.sessionId || result.stepKey !== this.input.capture.stepKey ||
        result.generation !== this.input.generation) return;
    this.produce(result.toolCallId, Object.freeze({ decision: result.decision, result }), state);
  }

  finish(outcomes: readonly StepOutcome[], state: StepState | undefined): readonly StepOutcome[] {
    if (this.ended) return this.input.capture.directCalls.map((call) => this.calls.get(call.toolCallId)?.outcome ?? blocked("no-result"));
    this.ended = true;
    return this.input.capture.directCalls.map((captured, index) => {
      const call = this.calls.get(captured.toolCallId)!;
      if (call.outcome !== undefined) return call.outcome;
      const outcome = outcomes[index] ?? blocked("no-result");
      this.produce(captured.toolCallId, outcome, state);
      return call.outcome!;
    });
  }

  private produce(toolCallId: string, outcome: StepOutcome, state: StepState | undefined): void {
    const call = this.calls.get(toolCallId);
    if (call === undefined || call.outcome !== undefined) return;
    if (outcome.decision !== "blocked" &&
        (outcome.result.toolCallId !== toolCallId || outcome.result.sessionId !== this.input.capture.sessionId ||
          outcome.result.stepKey !== this.input.capture.stepKey || outcome.result.generation !== this.input.generation)) {
      outcome = blocked("capture-mismatch");
    }
    call.outcome = outcome;
    this.input.onProduced();
    if (outcome.decision !== "blocked" && state !== undefined) {
      try { this.input.onFinal?.(outcome.result, state); } catch { /* The observer cannot change delivery. */ }
    }
    call.resolve(outcome);
  }
}
