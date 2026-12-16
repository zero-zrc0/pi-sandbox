import type { Call } from "./step-calls";
import { stepInputForEvent, type StepEventInput, type StepFactsEvent } from "./step-facts";
import { STEP_RUNNER_LIMITS, type StepRunner, type StepHandle, type StepOutcome, type PreparedApprovalStep } from "./step-runner";
import type { StepPreparation, StepPreparationInput } from "../services/node-loader/step-nodes";
import type { ReviewerMode, ReviewerSessionFacts } from "../services/context/types";

export interface BatchFacts {
  readonly input: StepPreparationInput;
  readonly sessionFacts: ReviewerSessionFacts;
  readonly abandon?: () => void;
}

export interface BatchContext extends Omit<StepEventInput, "event"> {
  readonly mode: ReviewerMode;
  readonly signal: AbortSignal;
  readonly onError?: (error: unknown) => void;
  readonly load: (step: StepHandle) => Promise<BatchFacts | undefined>;
}

interface CallContext {
  readonly cwd: string;
  readonly runner: StepRunner;
  readonly capture: () => BatchContext | undefined;
  readonly verify: (call: Call) => boolean;
  readonly audit: (step: StepHandle, outcome: StepOutcome) => void;
}

interface Entry {
  readonly call: Call;
  readonly step: StepHandle;
  readonly cwd: string;
  consumed: boolean;
  ready: boolean;
}

const key = (sessionId: string, id: string) => JSON.stringify([sessionId, id]);
const mismatch = { decision: "blocked", reason: "capture-mismatch" } as const;
const unavailable = { decision: "blocked", reason: "approval-unavailable" } as const;

export class ApprovalChain {
  private readonly calls = new Map<string, Entry>();

  constructor(private readonly loader: StepPreparation) {}

  has(sessionId: string, id: string): boolean {
    return this.calls.has(key(sessionId, id));
  }

  async runChain(event: StepFactsEvent, ctx: CallContext): Promise<StepOutcome> {
    const id = key(event.sessionId, event.toolCallId);
    const entry = this.calls.get(id) ?? this.reserve(event, ctx);
    if ("decision" in entry) return entry;
    if (entry.consumed) return { decision: "blocked", reason: "duplicate-call" };
    entry.consumed = true;
    try {
      if (ctx.cwd !== entry.cwd) return mismatch;
      const outcome = await entry.call.claim({ cwd: ctx.cwd });
      if (!entry.ready) return mismatch;
      if ((outcome.decision === "allow" || outcome.decision === "escalate") && !ctx.verify(entry.call)) return mismatch;
      try { ctx.audit(entry.step, outcome); } catch { /* Auditing cannot change approval. */ }
      return outcome;
    } finally {
      if (this.calls.get(id) === entry) this.calls.delete(id);
    }
  }

  private reserve(event: StepFactsEvent, ctx: CallContext): Entry | typeof mismatch | typeof unavailable {
    const batch = ctx.capture();
    if (!batch) return unavailable;
    const step = stepInputForEvent({ ...batch, event });
    const original = step?.calls.find(call => call.toolCallId === event.toolCallId);
    if (!step || !original || original.parentToolCallId !== event.parentToolCallId) return mismatch;
    const { sessionId, toolCallId } = event;
    let count = 0;
    for (const entry of this.calls.values()) {
      if (entry.call.sessionId === sessionId) count++;
    }
    if (count + step.calls.length > STEP_RUNNER_LIMITS.maxPendingCalls ||
        step.calls.some(call => this.has(sessionId, call.toolCallId))) return unavailable;
    const reserved = ctx.runner.prepare({ step, cwd: ctx.cwd, mode: batch.mode, signal: batch.signal });
    if (!reserved.ok) return unavailable;
    const { handle } = reserved;
    let current: Entry | undefined;
    const entries = handle.calls.map(call => {
      const entry: Entry = { step: handle, call, cwd: ctx.cwd, consumed: false, ready: false };
      if (call.toolCallId === toolCallId) current = entry;
      this.calls.set(key(sessionId, call.toolCallId), entry);
      return entry;
    });
    // Publish every sibling before starting asynchronous analysis.
    if (!handle.signal.aborted) {
      void this.execute(batch, handle, entries);
    }
    return current ?? mismatch;
  }

  private async execute(batch: BatchContext, step: PreparedApprovalStep, entries: Entry[]) {
    let facts: BatchFacts | undefined;
    let started = false;
    try {
      facts = await batch.load(step);
      if (!facts || step.signal.aborted) return;
      const result = await this.loader.prepare(facts.input);
      if (result.kind === "failed" || step.signal.aborted) return;
      for (const entry of entries) entry.ready = true;
      step.start({ ...result.value, sessionFacts: facts.sessionFacts });
      started = true;
    } catch (error) {
      try { batch.onError?.(error); } catch { /* Auditing is advisory. */ }
    } finally {
      if (!started) {
        step.cancel("chain-failed");
        try { facts?.abandon?.(); } catch { /* Learning is advisory. */ }
      }
    }
  }

  cancel(sessionId: string, sourceEntryId?: string): string[] {
    const removed: string[] = [];
    for (const [id, entry] of this.calls) {
      if (entry.call.sessionId !== sessionId ||
          (sourceEntryId !== undefined && entry.step.sourceEntryId !== sourceEntryId)) continue;
      this.calls.delete(id);
      removed.push(entry.call.toolCallId);
      entry.step.cancel();
    }
    return removed;
  }
}
