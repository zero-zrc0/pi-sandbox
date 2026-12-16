import type { ToolCallFacts, CallState, FinalCallResult, StepInput, StepState, UnitState } from "../contracts";
import type { ApproveResult, StepBlockedReason } from "./step-runner";

export interface Call extends ToolCallFacts {
  readonly sessionId: string;
  readonly units: readonly UnitState[];
  readonly shellAnalysis?: CallState["shellAnalysis"];
  readonly selectedFilePath?: string;
  readonly approvalState?: CallState;
  readonly approveCallResult: Promise<ApproveResult>;
  claim(options?: { readonly signal?: AbortSignal; readonly cwd?: string }): Promise<ApproveResult>;
}

export interface PreparedCall {
  readonly call: Call;
  adopt(state: CallState): void;
  settle(result: ApproveResult, state?: StepState): ApproveResult;
}

const EMPTY_UNITS: readonly UnitState[] = Object.freeze([]);

function blocked(reason: StepBlockedReason): ApproveResult {
  return Object.freeze({ decision: "blocked", reason });
}

/** Hold the one result and one claim belonging to each call in this batch. */
export function createStepCalls({ sessionId, stepKey, calls }: StepInput, input: {
  readonly cwd: string;
  readonly invalidReason: () => StepBlockedReason | undefined;
  readonly onProduced: () => void;
  readonly onFinal?: (result: FinalCallResult, state: StepState) => void;
}): ReadonlyMap<string, PreparedCall> {
  const records = new Map<string, PreparedCall>();
  for (const facts of calls) {
    let analyzed: CallState | undefined;
    let current: CallState | undefined;
    let resolve!: (result: ApproveResult) => void;
    const approveCallResult = new Promise<ApproveResult>(done => { resolve = done; });
    let outcome: ApproveResult | undefined;
    let claimed = false;

    const call: Call = Object.freeze({
      ...facts,
      sessionId,
      get units() { return analyzed?.units ?? EMPTY_UNITS; },
      get shellAnalysis() { return analyzed?.shellAnalysis; },
      get selectedFilePath() { return analyzed?.selectedFilePath; },
      get approvalState() { return current; },
      approveCallResult,
      async claim(options?: Parameters<Call["claim"]>[0]) {
        if (options?.cwd !== undefined && options.cwd !== input.cwd) return blocked("capture-mismatch");
        if (claimed) return blocked("duplicate-call");
        const signal = options?.signal;
        const before = input.invalidReason();
        if (before !== undefined) return blocked(before);
        if (signal?.aborted) return blocked("aborted");
        const result = signal === undefined ? await approveCallResult : await new Promise<ApproveResult>(done => {
          const onAbort = () => done(blocked("aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
          void approveCallResult.then(value => {
            signal.removeEventListener("abort", onAbort);
            done(value);
          });
        });
        if (signal?.aborted) return blocked("aborted");
        const after = input.invalidReason();
        if (after !== undefined) return blocked(after);
        if (claimed) return blocked("duplicate-call");
        claimed = true;
        return result;
      },
    });

    records.set(call.toolCallId, {
      call,
      adopt(state: CallState) {
        analyzed ??= state;
        current = state;
      },
      settle(result, state) {
        if (outcome !== undefined) return outcome;
        if (result.decision !== "blocked") {
          const invalid = input.invalidReason();
          if (invalid !== undefined) result = blocked(invalid);
          else if (result.toolCallId !== call.toolCallId || result.sessionId !== sessionId || result.stepKey !== stepKey) {
            result = blocked("capture-mismatch");
          }
        }
        outcome = result;
        input.onProduced();
        if (result.decision !== "blocked" && state !== undefined) {
          try { input.onFinal?.(result, state); } catch { /* Observers cannot change the result. */ }
        }
        resolve(result);
        return result;
      },
    });
  }
  return records;
}

export function adoptCallStates(calls: ReadonlyMap<string, PreparedCall> | undefined, state: StepState): void {
  if (calls === undefined) return;
  for (const call of state.calls) calls.get(call.toolCallId)?.adopt(call);
}
