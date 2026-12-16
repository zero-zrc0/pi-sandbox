/**
 * Phase 12 host step runner.
 *
 * The chain runtime is an injected port: every fixture below is plain frozen
 * data and a fake clock, so the suite observes the runner's own semantics —
 * one chain run per step, one shared join per direct call, capacity, settled
 * retention, generation fencing, blocked endings, learning release and the
 * audit envelope. Expected values are worked examples, never recomputed from
 * the implementation.
 */
import { describe, expect, it } from "vitest";
import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import {
  STEP_RUNNER_LIMITS,
  createStepRunner,
  type StepBeginInput,
  type StepHandle,
  type StepOutcome,
  type StepRunner,
  type StepRunnerLearningPort,
  type StepRunnerOptions,
} from "#approve-chain/runtime/step-runner";
import type {
  BashProgramFactsView,
  FinalCallResult,
  StepInput,
  StepState,
  UnitPreparation,
} from "#approve-chain/contracts";
import type {
  ChainAuditEntry,
  ChainCallChange,
  ChainReviewChange,
  HumanApprover,
  NodeBinding,
  RunStepChainInput,
  RunStepChainResult,
} from "#approve-chain/runtime/run-step-chain";
import { ApprovalChain } from "#approve-chain/index";
import { prepareAnalyzedCalls } from "#approve-chain/contracts/prepare";
import { runStepChain } from "#approve-chain/runtime/run-step-chain";
import { recordStepAudit, withStepAudit, type ApprovalChainAuditEvent } from "#approve-chain/services/audit/audit";
import type {
  LearningFinalizeInput,
  ReviewerMode,
  ReviewerSessionFacts,
} from "#approve-chain/services/context/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CLOCK_START = 1_000_000;


interface TestClock {
  now(): number;
  advance(ms: number): void;
}

function createClock(start = CLOCK_START): TestClock {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function makeCall(toolCallId: string): Record<string, unknown> {
  return {
    toolCallId,
    toolName: "bash",
    arguments: { command: `run ${toolCallId}` },

  };
}

interface CaptureInput {
  stepKey?: string;
  sessionId?: string;
  toolCallIds?: readonly string[];
}

function makeCapture(input: CaptureInput = {}): StepInput {
  return {
    stepKey: input.stepKey ?? "step-1",
    sessionId: input.sessionId ?? "session-1",
    sourceEntryId: "entry-1",
    calls: (input.toolCallIds ?? ["call-1"]).map(makeCall),
  } as unknown as StepInput;
}

function makeUnits(toolCallIds: readonly string[]): StepBeginInput["callUnits"] {
  return new Map(toolCallIds.map(toolCallId => [toolCallId, [{
    unitId: `${toolCallId}:unit-1`,
    reason: "structure:analysis:whole-command",
  }]]));
}

const NODES: readonly NodeBinding[] = [
  {
    node: createBuiltinApprovalNode("builtin/test-node", { evaluate: () => ({ decisions: [] }) }),
    position: "front",
    priority: null,
  },
] as unknown as readonly NodeBinding[];

const BASH_PROGRAMS: Readonly<Record<string, BashProgramFactsView>> = Object.freeze({
  "call-1": Object.freeze({
    commandText: "git status",
    commands: Object.freeze([]),
    programCalls: Object.freeze([]),
    workingDirectory: "C:/workspace",
    pathRuleCandidates: Object.freeze([]),
    externalAccesses: Object.freeze([]),
    parsed: true,
    parseUnresolved: false,
  }) as unknown as BashProgramFactsView,
});

function makeFacts(owner = "owner-a"): ReviewerSessionFacts {
  return {
    view: {
      owner,
      sessionId: "session-1",
      historyVersion: 7,
      captureSeq: 2,
      leafId: "leaf-1",
      branchRootId: "root-1",
      transcript: [],
      authorization: [],
      degraded: false,
    },
    revisions: { owner: 1, navigation: 2, authorization: 3, projectRules: 4, intent: 5 },
    mode: "auto-review",
  } as unknown as ReviewerSessionFacts;
}

function makeState(toolCallIds: readonly string[]): StepState {
  return {
    stepKey: "step-1",
    sessionId: "session-1",
    sourceEntryId: "entry-1",

    revision: 1,
    calls: toolCallIds.map((toolCallId) => ({
      toolCallId,
      toolName: "bash",
      arguments: {},

        decision: "allow",
      source: "builtin/policy",
      history: [
        {
          revision: 1,
          nodeId: "structure-analysis",
          priority: null,
          decision: "unknown",
          reason: "structure:analysis:whole-command",
        },
        {
          revision: 2,
          nodeId: "builtin/policy",
          priority: null,
          decision: "allow",
        },
      ],
      units: [
        {
          unitId: `${toolCallId}:unit-1`,
          reason: "structure:analysis:whole-command",
        },
      ],
    })),
  } as unknown as StepState;
}

function makeFinalResult(
  toolCallId: string,
  decision: "allow" | "deny" | "escalate",
  overrides: Partial<FinalCallResult> = {},
): FinalCallResult {
  return {
    stepKey: "step-1",
    sessionId: "session-1",
    toolCallId,
    revision: 1,
    decision,
    reasons: [],
    ...overrides,
  } as unknown as FinalCallResult;
}

function chainOk(
  state: StepState,
  results: readonly FinalCallResult[],
  pendingToolCallIds: readonly string[] = [],
  status: "completed" | "pending" | "cancelled" = "completed",
): RunStepChainResult {
  return {
    ok: true,
    state,
    results,
    pendingToolCallIds,
    runs: [],
    faults: [],
    status,
  } as unknown as RunStepChainResult;
}

function chainFailed(reason: "invalid-input" | "prepare-failed" | "publish-failed" | "fault-fallback-failed"): RunStepChainResult {
  return { ok: false, reason };
}

interface ChainRun {
  readonly input: RunStepChainInput;
  resolve(result: RunStepChainResult): void;
  reject(error: unknown): void;
}

interface FakeChain {
  readonly runs: ChainRun[];
  readonly runChain: (input: RunStepChainInput) => Promise<RunStepChainResult>;
}

function createChain(): FakeChain {
  const runs: ChainRun[] = [];
  return {
    runs,
    runChain: (input) =>
      new Promise<RunStepChainResult>((resolve, reject) => {
        runs.push({ input, resolve, reject });
      }),
  };
}

/** A chain port whose body runs synchronously with the recorded input. */
function createInlineChain(
  handler: (input: RunStepChainInput) => Promise<RunStepChainResult>,
): FakeChain {
  const runs: ChainRun[] = [];
  return {
    runs,
    runChain: (input) => {
      runs.push({ input, resolve: () => undefined, reject: () => undefined });
      return handler(input);
    },
  };
}

interface FakeLearning {
  readonly port: StepRunnerLearningPort;
  readonly finalized: LearningFinalizeInput[];
  readonly discarded: string[];
  readonly disposeCount: () => number;
}

function createLearning(): FakeLearning {
  const finalized: LearningFinalizeInput[] = [];
  const discarded: string[] = [];
  let disposeCount = 0;
  return {
    port: {
      finalize: (input) => {
        finalized.push(input);
        return Promise.resolve({ ok: false as const, reason: "no-pending" });
      },
      discard: (toolCallId) => {
        discarded.push(toolCallId);
      },
      dispose: () => {
        disposeCount += 1;
      },
    },
    finalized,
    discarded,
    disposeCount: () => disposeCount,
  };
}

interface RunnerHarness {
  readonly runner: StepRunner;
  readonly clock: TestClock;
  readonly chain: FakeChain;
}

function makeRunner(
  options: {
    readonly clock?: TestClock;

    readonly learning?: StepRunnerLearningPort;
    readonly chain?: FakeChain;
  } = {},
): RunnerHarness {
  const clock = options.clock ?? createClock();
  const chain = options.chain ?? createChain();
  const runner = createStepRunner({
    runChain: chain.runChain,
    learning: options.learning,
  } satisfies StepRunnerOptions);
  return { runner, clock, chain };
}

const STEP_CWD = "/workspace/project";

function baseBeginInput(overrides: Partial<StepBeginInput> = {}): StepBeginInput {
  return {
    step: makeCapture(),
    callUnits: makeUnits(["call-1"]),
    nodes: NODES,

    cwd: STEP_CWD,
    mode: "auto-review",
    sessionFacts: makeFacts(),
    ...overrides,
  };
}

function beginOk(runner: StepRunner, overrides: Partial<StepBeginInput> = {}): StepHandle {
  const result = runner.begin(baseBeginInput(overrides));
  if (!result.ok) throw new Error(`expected begin to succeed, got ${result.reason}`);
  return result.handle;
}

function beginFailure(runner: StepRunner, overrides: Partial<StepBeginInput> = {}): string {
  const result = runner.begin(baseBeginInput(overrides));
  if (result.ok) throw new Error("expected begin to fail");
  return result.reason;
}

async function flushAsync(turns = 4): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

// ---------------------------------------------------------------------------
// Slice 1: frozen limits, first chain run and per-call join sharing
// ---------------------------------------------------------------------------

describe("createStepRunner: limits and first chain run", () => {
  it("publishes the frozen default host boundaries", () => {
    expect(STEP_RUNNER_LIMITS).toEqual({
      maxActiveSteps: 64,
      maxPendingCalls: 512,
    });
    expect(Object.isFrozen(STEP_RUNNER_LIMITS)).toBe(true);
  });

  it("starts one chain run with the step facts", () => {
    const { runner, clock, chain } = makeRunner();
    const capture = makeCapture();
    const units = makeUnits(["call-1"]);
    const external = new AbortController();

    const handle = beginOk(runner, {
      step: capture,
      callUnits: units,
      nodes: NODES,
      signal: external.signal,
    });

    expect(handle.stepKey).toBe("step-1");

    expect(chain.runs).toHaveLength(1);

    const input = chain.runs[0].input;
    expect(input.step.state).toMatchObject({ stepKey: capture.stepKey, sessionId: capture.sessionId });
    expect(input.step.state.calls[0]?.units).toEqual(units.get("call-1"));
    expect(input.nodes).toBe(NODES);

    expect(input.step.mode).toBe("auto-review");
    // The runtime never receives the caller's signal directly: the step links it.
    expect(input.step.signal).toBeDefined();
    expect(input.step.signal).not.toBe(external.signal);
    expect(input.step.signal?.aborted).toBe(false);

    expect(runner.state()).toEqual({ activeSteps: 1, pendingCalls: 1 });
    expect(runner.hasStep("step-1")).toBe(true);
    expect(runner.hasStep("step-2")).toBe(false);
    expect(handle.done).toBeInstanceOf(Promise);

    external.abort();
    expect(input.step.signal?.aborted).toBe(true);
  });



  it("starts one batch for concurrent tool calls and delivers each before chain completion", async () => {
    const { runner, chain } = makeRunner();
    const ids = ["call-1", "call-2"];
    const input = baseBeginInput({ step: makeCapture({ toolCallIds: ids }), callUnits: makeUnits(ids) });
    const approvals = new ApprovalChain({
      async prepare({ capture }) {
        const facts = prepareAnalyzedCalls(capture, input.callUnits);
        if (!facts.ok) throw new Error("invalid fixture");
        return { kind: "ready", value: { state: facts.state, nodes: input.nodes } };
      },
    });
    const ctx = {
      runner, cwd: STEP_CWD, verify: () => true, audit: () => {},
      capture: () => ({
        mode: input.mode, signal: new AbortController().signal,
        manifest: { ...input.step, directCalls: input.step.calls, revision: 1, complete: true },
        load: async (capture: StepInput) => ({
          input: { capture } as import("#approve-chain/services/node-loader/step-nodes").StepPreparationInput,
          sessionFacts: input.sessionFacts,
        }),
      }),
    };
    const invoke = (toolCallId: string) => approvals.runChain({
      sessionId: input.step.sessionId, toolCallId, toolName: "bash", input: { command: "run " + toolCallId },
    }, ctx);
    const first = invoke("call-1");
    const second = invoke("call-2");
    await Promise.resolve();
    await Promise.resolve();
    expect(chain.runs).toHaveLength(1);
    const run = chain.runs[0]!;
    const calls = run.input.step.calls!;
    const { state } = run.input.step;
    calls.get("call-1")!.settle(makeFinalResult("call-1", "allow"), state);
    expect(await first).toMatchObject({ decision: "allow" });
    expect(approvals.has(input.step.sessionId, "call-1")).toBe(false);
    expect(approvals.has(input.step.sessionId, "call-2")).toBe(true);
    calls.get("call-2")!.settle(makeFinalResult("call-2", "deny"), state);
    expect(await second).toMatchObject({ decision: "deny" });
    run.resolve(chainOk(state, []));
  });

  it("isolates identical call IDs and cancels a session during analysis", async () => {
    const approvals = new ApprovalChain({ prepare: () => { throw new Error("unexpected analysis"); } });
    const invoke = (sessionId: string) => approvals.runChain({
      sessionId, toolCallId: "shared", toolName: "bash", input: { command: "pwd" },
    }, {
      runner: makeRunner().runner, cwd: STEP_CWD, verify: () => true, audit: () => {},
      capture: () => ({
        mode: "auto-review", signal: new AbortController().signal,
        load: () => new Promise(() => {}),
      }),
    });
    const a = invoke("a");
    const b = invoke("b");
    expect(await invoke("a")).toMatchObject({ reason: "duplicate-call" });
    expect(approvals.cancel("a")).toEqual(["shared"]);
    expect(await a).toMatchObject({ decision: "blocked" });
    expect(approvals.has("b", "shared")).toBe(true);
    expect(approvals.cancel("b")).toEqual(["shared"]);
    expect(await b).toMatchObject({ decision: "blocked" });
    expect(approvals.has("b", "shared")).toBe(false);
  });

  it("delivers each direct call to only one concurrent join", async () => {
    const { runner, chain } = makeRunner();
    const capture = makeCapture({ toolCallIds: ["call-1", "call-2"] });
    const handle = beginOk(runner, { step: capture, callUnits: makeUnits(["call-1", "call-2"]) });

    const joins = [handle.join("call-1"), handle.join("call-1"), handle.join("call-2")];
    const results = [makeFinalResult("call-1", "allow"), makeFinalResult("call-2", "deny")];
    chain.runs[0].resolve(chainOk(makeState(["call-1", "call-2"]), results));
    expect(await Promise.all(joins)).toEqual([
      results[0],
      { decision: "blocked", reason: "duplicate-call" },
      results[1],
    ]);
  });
});

// ---------------------------------------------------------------------------
// Slice 2: begin validation and the generation fence
// ---------------------------------------------------------------------------

describe("createStepRunner: begin input validation", () => {
  it("blocks prepared call state if its arguments differ from the reserved call", async () => {
    const { runner, chain } = makeRunner();
    const input = baseBeginInput();
    const reservation = runner.prepare(input);
    if (!reservation.ok) throw new Error(reservation.reason);
    const preparedCall = makeState(["call-1"]).calls[0]!;
    reservation.handle.start({
      nodes: input.nodes,
      sessionFacts: input.sessionFacts,
      state: {
        stepKey: input.step.stepKey,
        sessionId: input.step.sessionId,
        sourceEntryId: input.step.sourceEntryId,
        revision: 1,
        calls: [{ ...preparedCall, decision: "unknown", arguments: { command: "changed" } }],
      },
    });
    const call = reservation.handle.calls[0]!;
    expect(await call.claim()).toEqual({ decision: "blocked", reason: "capture-mismatch" });
    expect(chain.runs).toHaveLength(0);
  });

  it("rejects malformed begin input with invalid-input and starts nothing", () => {
    const { runner, chain } = makeRunner();
    const base = makeCapture();
    const cases: readonly Partial<StepBeginInput>[] = [
      { step: { ...base, calls: [] } as unknown as StepInput },
      { step: { ...base, sourceEntryId: "" } as unknown as StepInput },
      {
        step: {
          ...base,
          calls: [{ ...makeCall("call-1"), toolCallId: "" }],
        } as unknown as StepInput,
      },
      {
        step: {
          ...base,
          calls: [makeCall("call-1"), makeCall("call-1")],
        } as unknown as StepInput,
      },
      { callUnits: undefined as unknown as StepBeginInput["callUnits"] },
      { nodes: {} as unknown as readonly NodeBinding[] },
      { mode: "unknown" as ReviewerMode },
      { sessionFacts: undefined as unknown as ReviewerSessionFacts },
    ];

    for (const overrides of cases) {
      expect(beginFailure(runner, overrides)).toBe("invalid-input");
    }
    expect(runner.state()).toEqual({ activeSteps: 0, pendingCalls: 0 });
    expect(chain.runs).toHaveLength(0);
  });




});

// ---------------------------------------------------------------------------
// Slice 3: same-step handle reuse and batch identity
// ---------------------------------------------------------------------------

describe("createStepRunner: same-step handle reuse and batch identity", () => {
  it("does not reuse an in-flight step from a different directory", () => {
    const { runner } = makeRunner();
    beginOk(runner);
    expect(beginFailure(runner, { cwd: "/elsewhere" })).toBe("capture-mismatch");
  });

  it("returns the existing handle for the same stepKey and session without rerunning the chain", () => {
    const { runner, chain } = makeRunner();
    const first = beginOk(runner);

    const second = runner.begin(baseBeginInput());
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("expected the existing handle");
    expect(second.handle).toBe(first);
    expect(chain.runs).toHaveLength(1);
    expect(runner.state()).toEqual({ activeSteps: 1, pendingCalls: 1 });
  });

  it("rejects a same-step begin from a different session", () => {
    const { runner, chain } = makeRunner();
    beginOk(runner);

    expect(beginFailure(runner, { step: makeCapture({ sessionId: "another-session" }) })).toBe(
      "capture-mismatch",
    );
    expect(chain.runs).toHaveLength(1);
    expect(runner.state()).toEqual({ activeSteps: 1, pendingCalls: 1 });
  });
});

// ---------------------------------------------------------------------------
// Slice 4: active step and pending call capacity
// ---------------------------------------------------------------------------

describe("createStepRunner: capacity", () => {
  it("rejects a new step while the active step limit is reached", async () => {
    const { runner, chain } = makeRunner();
    for (let index = 0; index < 64; index += 1) {
      beginOk(runner, {
        step: makeCapture({ stepKey: `step-${index}`, toolCallIds: [`call-${index}`] }),
        callUnits: makeUnits([`call-${index}`]),
      });
    }
    expect(
      beginFailure(runner, {
        step: makeCapture({ stepKey: "step-extra" }),
      }),
    ).toBe("capacity");
    expect(chain.runs).toHaveLength(64);

    chain.runs[0].resolve(chainOk(makeState(["call-0"]), [makeFinalResult("call-0", "allow")]));
    await flushAsync();
    expect(runner.state()).toEqual({ activeSteps: 63, pendingCalls: 63 });

    beginOk(runner, {
      step: makeCapture({ stepKey: "step-extra" }),
      callUnits: makeUnits(["call-1"]),
    });
    expect(chain.runs).toHaveLength(65);
  });

  it("rejects a begin whose direct calls would exceed the pending call limit", () => {
    const { runner, chain } = makeRunner();
    const calls = Array.from({ length: 512 }, (_, index) => `call-${index}`);
    beginOk(runner, {
      step: makeCapture({ toolCallIds: calls }),
      callUnits: makeUnits(calls),
    });
    expect(
      beginFailure(runner, {
        step: makeCapture({ stepKey: "step-2", toolCallIds: ["call-extra"] }),
        callUnits: makeUnits(["call-extra"]),
      }),
    ).toBe("capacity");
    expect(chain.runs).toHaveLength(1);

    chain.runs[0]!.input.step.calls!.get("call-0")!.settle(makeFinalResult("call-0", "allow"), makeState(calls));
    expect(runner.state().pendingCalls).toBe(511);
    beginOk(runner, {
      step: makeCapture({ stepKey: "step-2", toolCallIds: ["call-extra"] }),
      callUnits: makeUnits(["call-extra"]),
    });
    expect(chain.runs).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Slice 5: published chain results reach the per-call joins
// ---------------------------------------------------------------------------

describe("createStepRunner: published chain results", () => {
  it("delivers allow, deny and escalate results to their own joins", async () => {
    const { runner, chain } = makeRunner();
    const toolCallIds = ["call-1", "call-2", "call-3"];
    const handle = beginOk(runner, {
      step: makeCapture({ toolCallIds }),
      callUnits: makeUnits(toolCallIds),
    });
    const joins = toolCallIds.map((toolCallId) => handle.join(toolCallId));

    const state = makeState(toolCallIds);
    const results = [
      makeFinalResult("call-1", "allow"),
      makeFinalResult("call-2", "deny"),
      makeFinalResult("call-3", "escalate"),
    ];
    chain.runs[0].resolve(chainOk(state, results));

    const outcomes = await Promise.all(joins);
    expect(outcomes).toEqual([
      results[0],
      results[1],
      results[2],
    ]);

    const doneOutcomes = await handle.done;
    expect(doneOutcomes).toHaveLength(3);
    expect(doneOutcomes[0]).toBe(outcomes[0]);
    expect(doneOutcomes[1]).toBe(outcomes[1]);
    expect(doneOutcomes[2]).toBe(outcomes[2]);
  });

  it("delivers one call's allow before a sibling call and its human prompt finish", async () => {
    const order: string[] = [];
    let releaseSibling: (() => void) | undefined;
    const siblingGate = new Promise<void>((resolve) => {
      releaseSibling = resolve;
    });
    const chain = createInlineChain(async (input) => {
      const first = makeFinalResult("call-1", "allow");
      input.step.calls!.get("call-1")!.settle(first, makeState(["call-1", "call-2"]));
      await siblingGate;
      return chainOk(
        makeState(["call-1", "call-2"]),
        [first],
        ["call-2"],
        "pending",
      );
    });
    const { runner } = makeRunner({ chain });
    const toolCallIds = ["call-1", "call-2"];
    const handle = beginOk(runner, {
      step: makeCapture({ toolCallIds }),
      callUnits: makeUnits(toolCallIds),
      onFinal: (result) => {
        order.push(`onFinal:${result.toolCallId}`);
      },
    });
    const first = handle.join("call-1").then((outcome) => {
      order.push(`join:${outcome.decision === "blocked" ? outcome.reason : outcome.toolCallId}`);
      return outcome;
    });

    // The first call is delivered while the sibling gate is still closed.
    const firstOutcome = await first;
    expect(firstOutcome).toMatchObject({
      decision: "allow",
      toolCallId: "call-1",
    });
    expect(order).toEqual(["onFinal:call-1", "join:call-1"]);

    releaseSibling?.();
    const [secondOutcome] = await Promise.all([handle.join("call-2"), handle.done]);
    expect(secondOutcome).toEqual({
      decision: "blocked",
      reason: "approval-unavailable",
    });
  });

  it("retires the active step and prevents a result from being claimed twice", async () => {
    const { runner, chain } = makeRunner();
    const handle = beginOk(runner);
    const joinBeforeSettled = handle.join("call-1");

    const results = [makeFinalResult("call-1", "allow")];
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), results));

    expect(await joinBeforeSettled).toEqual(results[0]);
    expect(runner.state()).toEqual({ activeSteps: 0, pendingCalls: 0 });
    expect(runner.hasStep("step-1")).toBe(false);
    expect(await handle.join("call-1")).toEqual({ decision: "blocked", reason: "duplicate-call" });
    expect(await handle.join("call-missing")).toEqual({ decision: "blocked", reason: "unknown-call" });
  });

  it("orders the collected outcomes by the capture's direct calls, not by result order", async () => {
    const { runner, chain } = makeRunner();
    const toolCallIds = ["call-1", "call-2"];
    const handle = beginOk(runner, {
      step: makeCapture({ toolCallIds }),
      callUnits: makeUnits(toolCallIds),
    });
    const results = [makeFinalResult("call-2", "deny"), makeFinalResult("call-1", "allow")];

    chain.runs[0].resolve(chainOk(makeState(toolCallIds), results));

    const outcomes = await handle.done;
    expect(outcomes.map((outcome) => (outcome.decision === "blocked" ? outcome.reason : outcome.toolCallId)))
      .toEqual(["call-1", "call-2"]);
  });
});

// ---------------------------------------------------------------------------
// Slice 6: blocked endings
// ---------------------------------------------------------------------------

describe("createStepRunner: blocked endings", () => {
  it("blocks an unclaimed early result if the step is cancelled", async () => {
    const { runner, chain } = makeRunner();
    const controller = new AbortController();
    const handle = beginOk(runner, { signal: controller.signal });
    chain.runs[0]!.input.step.calls!.get("call-1")!.settle(makeFinalResult("call-1", "allow"), makeState(["call-1"]));
    controller.abort();
    expect(await handle.join("call-1")).toEqual({ decision: "blocked", reason: "aborted" });
  });

  it("blocks an unclaimed result if cancellation arrives after the chain completes", async () => {
    const { runner, chain } = makeRunner();
    const controller = new AbortController();
    const handle = beginOk(runner, { signal: controller.signal });
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), [makeFinalResult("call-1", "allow")]));
    await handle.done;
    controller.abort();
    expect(await handle.join("call-1")).toEqual({ decision: "blocked", reason: "aborted" });
  });

  it("blocks every pending call when the chain run reports failure", async () => {
    const { runner, chain } = makeRunner();
    const toolCallIds = ["call-1", "call-2"];
    const handle = beginOk(runner, {
      step: makeCapture({ toolCallIds }),
      callUnits: makeUnits(toolCallIds),
    });

    chain.runs[0].resolve(chainFailed("prepare-failed"));

    expect(await handle.join("call-1")).toEqual({ decision: "blocked", reason: "chain-failed" });
    expect(await handle.join("call-2")).toEqual({ decision: "blocked", reason: "chain-failed" });
    expect(runner.state()).toEqual({ activeSteps: 0, pendingCalls: 0 });
  });

  it("blocks every pending call when the chain run rejects", async () => {
    const { runner, chain } = makeRunner();
    const handle = beginOk(runner);

    chain.runs[0].reject(new Error("chain exploded"));

    expect(await handle.join("call-1")).toEqual({ decision: "blocked", reason: "chain-failed" });
    expect(await handle.done).toEqual([{ decision: "blocked", reason: "chain-failed" }]);
  });

  it("keeps published results and blocks the rest for cancelled and pending endings", async () => {
    for (const [status, expectedReason] of [
      ["cancelled", "chain-cancelled"],
      ["pending", "approval-unavailable"],
    ] as const) {
      const { runner, chain } = makeRunner();
      const toolCallIds = ["call-1", "call-2"];
      const handle = beginOk(runner, {
        step: makeCapture({ toolCallIds }),
        callUnits: makeUnits(toolCallIds),
      });
      const results = [makeFinalResult("call-1", "allow")];

      chain.runs[0].resolve(chainOk(makeState(toolCallIds), results, ["call-2"], status));

      expect(await handle.join("call-1")).toEqual(results[0]);
      expect(await handle.join("call-2")).toEqual({ decision: "blocked", reason: expectedReason });
      expect(runner.state()).toEqual({ activeSteps: 0, pendingCalls: 0 });
    }
  });

  it("blocks a completed call without a result with no-result", async () => {
    const { runner, chain } = makeRunner();
    const toolCallIds = ["call-1", "call-2"];
    const handle = beginOk(runner, {
      step: makeCapture({ toolCallIds }),
      callUnits: makeUnits(toolCallIds),
    });

    chain.runs[0].resolve(chainOk(makeState(toolCallIds), [makeFinalResult("call-1", "allow")]));

    expect(await handle.join("call-1")).toMatchObject({
      decision: "allow",
      toolCallId: "call-1",
    });
    expect(await handle.join("call-2")).toEqual({ decision: "blocked", reason: "no-result" });
    expect(runner.state()).toEqual({ activeSteps: 0, pendingCalls: 0 });
  });

  it("blocks pending calls when the caller's signal aborts and ignores the late chain result", async () => {
    const { runner, chain } = makeRunner();
    const toolCallIds = ["call-1", "call-2"];
    const external = new AbortController();
    const handle = beginOk(runner, {
      step: makeCapture({ toolCallIds }),
      callUnits: makeUnits(toolCallIds),
      signal: external.signal,
    });

    external.abort();
    expect(await handle.join("call-1")).toEqual({ decision: "blocked", reason: "aborted" });
    expect(await handle.join("call-2")).toEqual({ decision: "blocked", reason: "aborted" });
    expect(runner.state()).toEqual({ activeSteps: 0, pendingCalls: 0 });

    // A late allow from the still-running chain never reaches the joins.
    chain.runs[0].resolve(chainOk(makeState(toolCallIds), [makeFinalResult("call-1", "allow")]));
    await flushAsync();
    expect(await handle.join("call-1")).toEqual({ decision: "blocked", reason: "aborted" });
  });

  it("ends an already-aborted step without starting a chain run", async () => {
    const { runner, chain } = makeRunner();
    const external = new AbortController();
    external.abort();

    const handle = beginOk(runner, { signal: external.signal });

    expect(await handle.join("call-1")).toEqual({ decision: "blocked", reason: "aborted" });
    expect(chain.runs).toHaveLength(0);
    expect(runner.state()).toEqual({ activeSteps: 0, pendingCalls: 0 });
  });
});

// ---------------------------------------------------------------------------
// Slice 7: settled retention, eviction and join identity checks
// ---------------------------------------------------------------------------

describe("createStepRunner: settled results", () => {
  it("keeps an undelivered result on its original handle while its step is open and delivers it once", async () => {
    const { runner, chain, clock } = makeRunner();
    const handle = beginOk(runner);
    const result = makeFinalResult("call-1", "allow");
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), [result]));
    await handle.done;

    clock.advance(61_000);
    expect(await handle.join("call-1")).toEqual(result);
    expect(await handle.join("call-1")).toEqual({ decision: "blocked", reason: "duplicate-call" });
  });

  it("blocks an unclaimed result once its step closes", async () => {
    const { runner, chain } = makeRunner();
    const handle = beginOk(runner);
    const result = makeFinalResult("call-1", "allow");
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), [result]));
    await handle.done;

    handle.cancel();
    expect(await handle.join("call-1")).toEqual({ decision: "blocked", reason: "aborted" });
  });

  it("keeps more than 512 finished results on their own handles", async () => {
    const { runner, chain } = makeRunner();
    const calls = Array.from({ length: 512 }, (_, index) => `call-${index}`);
    const first = beginOk(runner, { step: makeCapture({ toolCallIds: calls }), callUnits: makeUnits(calls) });
    const firstResults = calls.map((callId) => makeFinalResult(callId, "allow"));
    chain.runs[0].resolve(chainOk(makeState(calls), firstResults));
    await first.done;
    const second = beginOk(runner, {
      step: makeCapture({ stepKey: "step-2", toolCallIds: ["last"] }),
      callUnits: makeUnits(["last"]),
    });
    const last = makeFinalResult("last", "deny", { stepKey: "step-2" });
    chain.runs[1].resolve(chainOk(makeState(["last"]), [last]));
    await second.done;

    expect(await first.join("call-0")).toEqual(firstResults[0]);
    expect(await second.join("last")).toEqual(last);
  });
});

// ---------------------------------------------------------------------------
// Slice 7b: the step directory fences every join
// ---------------------------------------------------------------------------

describe("createStepRunner: step directory", () => {
  it("requires a step directory on begin", () => {
    const { runner, chain } = makeRunner();
    const input = baseBeginInput();
    const { cwd: _cwd, ...withoutCwd } = input;

    expect(runner.begin(withoutCwd as unknown as StepBeginInput)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(chain.runs).toHaveLength(0);
  });

  it("blocks a pending join that arrives from another directory", async () => {
    const { runner, chain } = makeRunner();
    const handle = beginOk(runner);

    expect(await handle.join("call-1", { cwd: "/elsewhere" })).toEqual({
      decision: "blocked",
      reason: "capture-mismatch",
    });

    const results = [makeFinalResult("call-1", "allow")];
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), results));
    expect(await handle.join("call-1", { cwd: STEP_CWD })).toEqual(results[0]);
  });

  it("never serves a retained result to another directory", async () => {
    const { runner, chain } = makeRunner();
    const handle = beginOk(runner);
    const results = [makeFinalResult("call-1", "allow")];
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), results));
    await handle.done;

    expect(await handle.join("call-1", { cwd: "/elsewhere" })).toEqual({
      decision: "blocked",
      reason: "capture-mismatch",
    });
    expect(await handle.join("call-1", { cwd: STEP_CWD })).toEqual(results[0]);
  });
});

// ---------------------------------------------------------------------------
// Slice 8: audit envelope and reason sanitization
// ---------------------------------------------------------------------------

describe("step audit service", () => {
  const identity = { sessionId: "session-1", stepKey: "step-1" };
  function captureAudit() {
    const events: ApprovalChainAuditEvent[] = [];
    return { events, audit: { write: (event: Parameters<typeof recordStepAudit>[0]) => withStepAudit(e => events.push(e), () => recordStepAudit(event)) } };
  }
  const nodeEntry: ChainAuditEntry = {
    kind: "node",
    nodeId: "builtin/rules",
    position: "post",
    priority: null,
    revisionBefore: 1,
    revisionAfter: 2,
    outcome: "fault",
    reason: { code: "RULE_DENIED", detail: "rules:bash:deny command: rm -rf /tmp/x" },
  };
  const callChanges: readonly ChainCallChange[] = [
    {
      toolCallId: "call-1",
      nodeId: "builtin/rules",
      revision: 2,
      decision: "deny",
      reason: { code: "RULE_DENIED", detail: "rules:bash:deny `git push --force`" },
    },
  ];
  const reviewChanges: readonly ChainReviewChange[] = [
    {
      toolCallId: "call-1",
      nodeId: "builtin/human",
      revision: 3,
      decision: "deny",
      reason: { code: "HUMAN_DENIED", detail: "deny `git push --force`" },
    },
  ];

  it("records the step identity and omits embedded command fragments", () => {
    const { events, audit } = captureAudit();
    audit.write({ ...identity, kind: "node", entry: nodeEntry });
    audit.write({ ...identity, kind: "call-change", changes: callChanges });
    audit.write({ ...identity, kind: "review-change", changes: reviewChanges });

    expect(events).toEqual([
      {
        kind: "chain-node",
        ...identity,
        nodeId: "builtin/rules",
        outcome: "fault",
        reason: { code: "RULE_DENIED", detail: "rules:bash:deny command: …" },
      },
      {
        kind: "call-change",
        ...identity,
        changes: [{ ...callChanges[0], reason: { code: "RULE_DENIED", detail: "rules:bash:deny …" } }],
      },
      {
        kind: "review-change",
        ...identity,
        changes: [{ ...reviewChanges[0], reason: { code: "HUMAN_DENIED", detail: "deny …" } }],
      },
    ]);
  });

  it("leaves reasons without embedded commands untouched", () => {
    const { events, audit } = captureAudit();
    audit.write({ ...identity, kind: "node", entry: {
      kind: "node",
      nodeId: "builtin/mode",
      position: "post",
      priority: null,
      revisionBefore: 2,
      revisionAfter: 3,
      outcome: "noop",
      reason: { code: "MODE_ELEVATION_DENIED", detail: "network-needs-approval" },
    } });
    expect(events).toEqual([
      expect.objectContaining({
        kind: "chain-node",
        reason: { code: "MODE_ELEVATION_DENIED", detail: "network-needs-approval" },
      }),
    ]);
  });

  it("redacts the Bash fragment embedded by the structure-analysis reason format", () => {
    const { events, audit } = captureAudit();
    audit.write({ ...identity, kind: "node", entry: {
      kind: "node",
      nodeId: "builtin/structure-analysis",
      position: "front",
      priority: null,
      revisionBefore: 1,
      revisionAfter: 1,
      outcome: "fault",
      reason: { code: "APPROVAL_ERROR", detail: "structure:bash:2:rm -rf /tmp/secret" },
    } });
    expect(events).toEqual([
      expect.objectContaining({
        kind: "chain-node",
        reason: { code: "APPROVAL_ERROR", detail: "structure:bash:2:…" },
      }),
    ]);
  });

  it("keeps a throwing audit observer from changing the delivered outcome", async () => {
    const chain = createInlineChain(input => withStepAudit(() => {
      throw new Error("audit sink down");
    }, () => runStepChain(input)));
    const { runner } = makeRunner({ chain });
    const handle = beginOk(runner, {
      nodes: [{ position: "front", priority: null, node: createBuiltinApprovalNode("builtin/test-node", {
        evaluate: () => ({ decisions: [{ toolCallId: "call-1", decision: "allow" }] }),
      }) }],
    });
    expect(await handle.join("call-1")).toMatchObject({ decision: "allow", toolCallId: "call-1" });
    await handle.done;
    expect(runner.state()).toEqual({ activeSteps: 0, pendingCalls: 0 });
  });
});

// ---------------------------------------------------------------------------
// Slice 9: the onFinal observer runs before the join is delivered
// ---------------------------------------------------------------------------

describe("createStepRunner: onFinal observer", () => {
  it("runs onFinal before the join promise resolves with the final state", async () => {
    const order: string[] = [];
    const observed: { result?: FinalCallResult; state?: StepState } = {};
    const { runner, chain } = makeRunner();
    const handle = beginOk(runner, {
      onFinal: (result, state) => {
        order.push("final");
        observed.result = result;
        observed.state = state;
      },
    });
    const join = handle.join("call-1").then((outcome) => {
      order.push("join");
      return outcome;
    });

    const state = makeState(["call-1"]);
    const results = [makeFinalResult("call-1", "allow")];
    chain.runs[0].resolve(chainOk(state, results));

    const outcome = await join;
    expect(order).toEqual(["final", "join"]);
    expect(observed.result).toBe(results[0]);
    expect(observed.state).toBe(state);
    expect(outcome).toEqual(results[0]);
  });

  it("never calls onFinal for a blocked outcome", async () => {
    const seen: FinalCallResult[] = [];
    const { runner, chain } = makeRunner();
    const handle = beginOk(runner, { onFinal: (result) => seen.push(result) });

    chain.runs[0].resolve(chainFailed("invalid-input"));

    expect(await handle.join("call-1")).toEqual({ decision: "blocked", reason: "chain-failed" });
    expect(seen).toHaveLength(0);
  });

  it("keeps a throwing onFinal from changing the delivered outcome", async () => {
    const { runner, chain } = makeRunner();
    const handle = beginOk(runner, {
      onFinal: () => {
        throw new Error("final observer down");
      },
    });
    const results = [makeFinalResult("call-1", "deny")];
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), results));

    expect(await handle.join("call-1")).toEqual(results[0]);
    expect(runner.state()).toEqual({ activeSteps: 0, pendingCalls: 0 });
  });
});

// ---------------------------------------------------------------------------
// Slice 10: publication changes do not invalidate pinned batches
// ---------------------------------------------------------------------------

describe("createStepRunner: pinned publication", () => {
  it("delivers a pinned batch even if the current publication changes", async () => {
    const { runner, chain } = makeRunner();
    const onFinalSeen: FinalCallResult[] = [];
    const old = beginOk(runner, { onFinal: result => onFinalSeen.push(result) });
    const next = beginOk(runner, {
      step: makeCapture({ stepKey: "step-2", toolCallIds: ["call-2"] }),
      callUnits: makeUnits(["call-2"]),
    });
    const oldResult = makeFinalResult("call-1", "allow");
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), [oldResult]));
    expect(await old.join("call-1")).toEqual(oldResult);
    expect(onFinalSeen).toEqual([oldResult]);


    next.done.catch(() => undefined);
    runner.dispose();
  });
});

// ---------------------------------------------------------------------------
// Slice 11: invalidate and dispose
// ---------------------------------------------------------------------------

describe("createStepRunner: invalidate and dispose", () => {
  it("blocks active calls and clears settled results on invalidate", async () => {
    const { runner, chain } = makeRunner();
    const first = beginOk(runner);
    const firstResults = [makeFinalResult("call-1", "allow")];
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), firstResults));
    await first.done;

    const second = beginOk(runner, {
      step: makeCapture({ stepKey: "step-2", toolCallIds: ["call-2"] }),
      callUnits: makeUnits(["call-2"]),
    });
    const secondJoin = second.join("call-2");

    runner.invalidate();

    expect(await secondJoin).toEqual({ decision: "blocked", reason: "aborted" });
    expect(runner.state()).toEqual({ activeSteps: 0, pendingCalls: 0 });
    expect(runner.hasStep("step-2")).toBe(false);
    expect(await first.join("call-1")).toEqual({ decision: "blocked", reason: "aborted" });

    // The still-running chain cannot satisfy a join after invalidation.
    chain.runs[1].resolve(chainOk(makeState(["call-2"]), [makeFinalResult("call-2", "allow")]));
    await flushAsync();
    expect(await second.join("call-2")).toEqual({ decision: "blocked", reason: "aborted" });
  });

  it("disposes idempotently, blocks active calls as disposed and releases learning once", async () => {
    const learning = createLearning();
    const { runner, chain } = makeRunner({ learning: learning.port });
    const handle = beginOk(runner);
    const join = handle.join("call-1");

    runner.dispose();
    runner.dispose();

    expect(await join).toEqual({ decision: "blocked", reason: "disposed" });
    expect(runner.state()).toEqual({ activeSteps: 0, pendingCalls: 0 });
    expect(learning.disposeCount()).toBe(1);
    expect(beginFailure(runner)).toBe("invalid-input");

    // A chain result arriving after dispose is ignored; the step facts are gone.
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), [makeFinalResult("call-1", "allow")]));
    await flushAsync();
    expect(await handle.join("call-1")).toEqual({ decision: "blocked", reason: "disposed" });
  });
});

// ---------------------------------------------------------------------------
// Slice 12: a step may only be started once per capture identity
// ---------------------------------------------------------------------------

describe("createStepRunner: duplicate step", () => {
  it("allows a completed step to release capacity while its handle retains results", async () => {
    const { runner, chain } = makeRunner();
    const first = beginOk(runner);
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), [makeFinalResult("call-1", "allow")]));
    await first.done;

    beginOk(runner, { step: makeCapture() });
    expect(chain.runs).toHaveLength(2);
    expect(await first.join("call-1")).toMatchObject({ decision: "allow" });
  });
});

// ---------------------------------------------------------------------------
// Slice 13: deferred learning release
// ---------------------------------------------------------------------------

describe("createStepRunner: deferred learning", () => {
  it("finalizes allowed and denied calls after the join was delivered", async () => {
    const order: string[] = [];
    const finalized: LearningFinalizeInput[] = [];
    const dropped: string[] = [];
    const learning: StepRunnerLearningPort = {
      finalize: (input) => {
        order.push("finalize");
        finalized.push(input);
        return Promise.resolve({ ok: true });
      },
      discard: (toolCallId) => {
        dropped.push(toolCallId);
      },
    };
    const { runner, chain } = makeRunner({ learning });
    const facts = makeFacts("owner-a");
    const toolCallIds = ["call-1", "call-2"];
    const handle = beginOk(runner, {
      step: makeCapture({ toolCallIds }),
      callUnits: makeUnits(toolCallIds),
      sessionFacts: facts,
    });
    const join = handle.join("call-1").then((outcome) => {
      order.push("join");
      return outcome;
    });

    const state = makeState(toolCallIds);
    const results = [makeFinalResult("call-1", "allow"), makeFinalResult("call-2", "deny")];
    chain.runs[0].resolve(chainOk(state, results));
    await join;
    await flushAsync();

    expect(order).toEqual(["join", "finalize"]);
    expect(dropped).toEqual([]);
    expect(finalized).toHaveLength(1);
    expect(finalized[0]).toEqual({
      stepKey: "step-1",
      sessionId: "session-1",
      owner: "owner-a",
      calls: [
        {
          toolCallId: "call-1",
          toolName: "bash",
          arguments: {},

          units: state.calls[0].units,
          decision: "allow",
        },
        {
          toolCallId: "call-2",
          toolName: "bash",
          arguments: {},
          units: state.calls[1].units,
          decision: "deny",
        },
      ],
      mode: "auto-review",
      revisions: facts.revisions,
      signal: chain.runs[0].input.step.signal,
      deadline: null,
    });
  });

  it("discards blocked calls and never finalizes when no call ended allow", async () => {
    const learning = createLearning();
    const { runner, chain } = makeRunner({ learning: learning.port });
    const toolCallIds = ["call-1", "call-2"];
    const handle = beginOk(runner, {
      step: makeCapture({ toolCallIds }),
      callUnits: makeUnits(toolCallIds),
    });

    chain.runs[0].resolve(chainOk(makeState(toolCallIds), [], toolCallIds, "cancelled"));
    await handle.done;
    await flushAsync();

    expect(learning.finalized).toHaveLength(0);
    expect(learning.discarded).toEqual(["call-1", "call-2"]);
  });

  it("keeps a throwing or rejecting finalize from changing the delivered outcome", async () => {
    const throwing: StepRunnerLearningPort = {
      finalize: () => {
        throw new Error("finalize threw");
      },
      discard: () => undefined,
    };
    const { runner, chain } = makeRunner({ learning: throwing });
    const handle = beginOk(runner);
    const join = handle.join("call-1");
    const results = [makeFinalResult("call-1", "allow")];
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), results));

    expect(await join).toEqual(results[0]);
    await flushAsync();
    expect(runner.state()).toEqual({ activeSteps: 0, pendingCalls: 0 });

    const rejecting: StepRunnerLearningPort = {
      finalize: () => Promise.reject(new Error("commit down")),
      discard: () => undefined,
    };
    const { runner: rejectingRunner, chain: rejectingChain } = makeRunner({ learning: rejecting });
    const rejectingHandle = beginOk(rejectingRunner);
    const rejectingJoin = rejectingHandle.join("call-1");
    rejectingChain.runs[0].resolve(
      chainOk(makeState(["call-1"]), [makeFinalResult("call-1", "allow")]),
    );

    expect(await rejectingJoin).toMatchObject({
      decision: "allow",
      toolCallId: "call-1",
    });
    await flushAsync();
  });
});

// ---------------------------------------------------------------------------
// Slice 14: join cancellation and invalid join input
// ---------------------------------------------------------------------------

describe("createStepRunner: join boundaries", () => {
  it("cancels only the joining caller when its own signal aborts", async () => {
    const { runner, chain } = makeRunner();
    const handle = beginOk(runner);
    const caller = new AbortController();
    const signalJoin = handle.join("call-1", { signal: caller.signal });

    caller.abort();
    expect(await signalJoin).toEqual({ decision: "blocked", reason: "aborted" });

    const results = [makeFinalResult("call-1", "allow")];
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), results));
    // The step still delivers its own result to a caller that did not abort.
    expect(await handle.join("call-1")).toEqual(results[0]);
    expect(runner.state()).toEqual({ activeSteps: 0, pendingCalls: 0 });
  });

  it("answers an already aborted join signal with a blocked aborted outcome", async () => {
    const { runner, chain } = makeRunner();
    const handle = beginOk(runner);
    const caller = new AbortController();
    caller.abort();

    expect(await handle.join("call-1", { signal: caller.signal })).toEqual({
      decision: "blocked",
      reason: "aborted",
    });
    const results = [makeFinalResult("call-1", "allow")];
    chain.runs[0].resolve(chainOk(makeState(["call-1"]), results));
    expect(await handle.join("call-1")).toEqual(results[0]);
  });

  it("rejects an empty tool call id with invalid-input", async () => {
    const { runner } = makeRunner();
    const handle = beginOk(runner);
    expect(await handle.join("")).toEqual({ decision: "blocked", reason: "invalid-input" });
  });
});

