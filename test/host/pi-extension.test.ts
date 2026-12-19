import type { SessionDependencies } from "../../src/host/session/session";
import { createPiAdapter } from "../../src/host/pi/adapter";
import { SANDBOX_BYPASS_TOOL_NAME } from "#sandbox/index";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { SessionRegistry } from "../../src/host/session/registry";
import { registerEvents } from "../../src/host/pi/events";
import { HumanApprovalNode } from "#approve-chain/nodes/human";
/**
 * Phase 12 host integration.
 *
 * The tests drive the extension through its injected ports and the Pi host
 * event surface only: a fake host API records handler registrations, fake
 * publications/analysis/chain ports model deferred work, and an in-memory
 * reviewer session reader keeps evidence snapshots explicit. Every expected
 * outcome is a worked example from the spec; blocked means the call is denied.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  SessionEntry,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import {
  type SessionOptions,
  humanPromptFacts,
  type AnalysisPort,
  type AuditEvent,
  type AuditSinkPort,
  type ContextStorePort,
  type MemoryPort,
  type PermissionPublication,
  type PublicationFactoryInput,
  type PublicationFactoryPort,
  type RunChainPort,
  type SandboxPort,
  type PathSession,
} from "../../src/host/pi/index";
import { orderPublishedNodes } from "#approve-chain/services/node-loader/step-nodes";
import type { JudgmentInputs } from "#config/judgment-inputs";
import type { BashProgramProvider } from "#approve-chain/nodes/analysis";
import { createRuleEvaluator } from "#approve-chain/services/policy/rule";
import { PathNormalizer } from "#approve-chain/services/path/path-normalizer";
import { pathFlavorForPlatform } from "#approve-chain/services/path/path-flavor";
import type { AnalysisStepInput } from "../../src/host/pi/extension-ports";
import type {
  EffectiveNodeConfiguration,
  FinalCallResult,
  StepInput,
  UnitPreparation,
  Reason,
} from "#approve-chain/contracts";
import type { NodeBinding, RunStepChainInput, RunStepChainResult } from "#approve-chain/runtime/run-step-chain";
import { ApprovalNodeLoadError } from "#approve-chain/services/node-loader/loader";
import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import { ApprovalNode, type ApprovalNodeLoadPlan } from "../../src/sdk";
import type {
  ReviewerContextStore,
  ReviewerSessionMemory,
  ReviewView,
} from "#approve-chain/services/context";
import { createReviewerSessionMemory } from "#approve-chain/services/context/session-memory";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CWD = "E:\\work\\project";
const SESSION_ID = "session-1";
const OWNER = "default";

function fakeSandbox() {
  return {
    prepareRuntime: vi.fn(async () => {}), start: vi.fn(async () => {}), prepareTurn: vi.fn(async () => {}),
    updateConfig: vi.fn(), hasBinding: (_call: string) => false, close: vi.fn(async () => {}),
  };
}

function createSessions(
  api: Parameters<typeof createPiAdapter>[0],
  options: Omit<SessionDependencies, "pi" | "agentDir">,
) {
  const agentDir = getAgentDir();
  const deps = { agentDir, pi: createPiAdapter(api), ...options };
  return new SessionRegistry(deps);
}

function makeSession(): { readonly id: string; readonly entries: SessionEntry[] } {
  return { id: SESSION_ID, entries: [] };
}

function makeContext(
  session: { readonly id: string },
  overrides: Partial<ExtensionContext> = {},
): ExtensionContext {
  return {
    cwd: CWD,
    mode: "tui",
    hasUI: true,
    signal: undefined,
    sessionManager: {
      getSessionId: () => session.id,
      getCwd: () => CWD,
      getLeafId: () => null,
      getLeafEntry: () => undefined,
      getEntry: () => undefined,
      getBranch: () => [],
      getEntries: () => [],
      buildSessionProjection: () => ({ entries: [], messages: [], thinkingLevel: "off", model: null }),
    },
    ui: {
      select: async () => undefined,
      confirm: async () => false,
      input: async () => undefined,
      notify: () => undefined,
      setStatus: () => undefined,
      setWidget: () => undefined,
      custom: async () => undefined,
    },
    getSystemPrompt: () => "",
    isIdle: () => true,
    isProjectTrusted: () => false,
    modelRegistry: {},
    model: undefined,
    scopedModels: [],
    abort: () => undefined,
    hasPendingMessages: () => false,
    shutdown: () => undefined,
    getContextUsage: () => undefined,
    compact: () => undefined,
    ...overrides,
  } as unknown as ExtensionContext;
}

interface FakeMemory {
  readonly memory: ReviewerSessionMemory;
  readonly revisions: { owner: number; navigation: number; authorization: number };
  setManifest(manifest: ReviewView["manifest"]): void;
  bumpAuthorization(): void;
}

function makeFakeMemory(): FakeMemory {
  const revisions = { owner: 1, navigation: 1, authorization: 1 };
  let captureSeq = 1;
  let manifest: ReviewView["manifest"];
  const view = (owner: string): ReviewView => ({
    owner,
    sessionId: SESSION_ID,
    historyVersion: 1,
    captureSeq,
    leafId: "",
    branchRootId: "",
    ...(manifest === undefined ? {} : { manifest }),
    transcript: [],
    authorization: [],
    degraded: true,
  });
  const memory = {
    initialized: true,
    disposed: false,
    degraded: true,
    state: () => ({
      initialized: true,
      disposed: false,
      degraded: true,
      failure: undefined,
      view: view(OWNER),
      historyVersion: 1,
      captureSeq,
    }),
    capture: (owner: string) => ({ ok: true as const, view: view(owner), revisions: { ...revisions } }),
    isCurrent: (_owner: string, _view: ReviewView, captured: typeof revisions) =>
      captured.owner === revisions.owner && captured.navigation === revisions.navigation && captured.authorization === revisions.authorization,
    noteUserInput: () => {
      revisions.authorization += 1;
    },
    noteNavigation: () => {
      revisions.navigation += 1;
    },
    requestHistoryRebuild: () => {
      revisions.navigation += 1;
    },
    dispose: () => undefined,
  } as unknown as ReviewerSessionMemory;
  return {
    memory,
    revisions,
    setManifest: (value) => {
      manifest = value;
    },
    bumpAuthorization: () => {
      revisions.authorization += 1;
    },
  };
}

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface FakeApi {
  readonly api: ExtensionAPI;
  handlers(event: string): readonly Handler[];
  appendEntries(): readonly { customType: string; data: unknown }[];
  messages(): readonly { customType: string; content: string; display: boolean; deliverAs?: string }[];
  fire(event: string, payload: unknown, ctx: ExtensionContext): Promise<unknown>;
}

function makeApi(tools: readonly { name: string }[] = [], registryFailure = false): FakeApi {
  const registered = new Map<string, Handler[]>();
  const entries: { customType: string; data: unknown }[] = [];
  const messages: { customType: string; content: string; display: boolean; deliverAs?: string }[] = [];
  const api = {
    on(event: string, handler: Handler) {
      const list = registered.get(event) ?? [];
      list.push(handler);
      registered.set(event, list);
      return () => undefined;
    },
    getAllTools: () => {
      if (registryFailure) throw new Error("tool registry unavailable");
      return tools;
    },
    getActiveTools: () => tools.map((tool) => tool.name),
    setActiveTools: () => undefined,
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ customType, data });
    },
    sendMessage: (
      message: { customType: string; content: string; display: boolean },
      opts?: { deliverAs?: "steer" | "followUp" | "nextTurn" },
    ) => {
      messages.push({
        customType: message.customType,
        content: message.content,
        display: message.display,
        ...(opts?.deliverAs === undefined ? {} : { deliverAs: opts.deliverAs }),
      });
    },
    sendUserMessage: () => undefined,
  } as unknown as ExtensionAPI;
  return {
    api,
    handlers: (event) => registered.get(event) ?? [],
    appendEntries: () => entries,
    messages: () => messages,
    async fire(event, payload, ctx) {
      let result: unknown;
      for (const handler of registered.get(event) ?? []) result = await handler(payload, ctx);
      return result;
    },
  };
}

function makeUnits(capture: StepInput): UnitPreparation[] {
  return capture.calls.map((call) => ({
    toolCallId: call.toolCallId,
    unitId: `${call.toolCallId}:whole`,

    reason: "review this call",
  }));
}

interface FakeChain {
  readonly calls: RunStepChainInput[];
  readonly port: RunChainPort;
  resolve(value: RunStepChainResult): void;
}

function makeChain(onInput?: (input: RunStepChainInput) => void): FakeChain {
  const calls: RunStepChainInput[] = [];
  const resolvers: ((value: RunStepChainResult) => void)[] = [];
  return {
    calls,
    port: async (input) => {
      calls.push(input);
      onInput?.(input);
      return new Promise<RunStepChainResult>((resolve) => {
        resolvers.push(resolve);
      });
    },
    resolve: (value) => resolvers.shift()?.(value),
  };
}

function makeResult(
  capture: StepInput,
  toolCallId: string,
  decision: "allow" | "deny" | "escalate",
  _generation: number,
  reason?: Reason,
): FinalCallResult {
  const deniedReason = reason ?? {
    code: decision === "escalate" ? "MODE_ELEVATION_DENIED" as const : "UNKNOWN_DENIED" as const,
    detail: "worked-example reason",
  };
  return {
    stepKey: capture.stepKey,
    sessionId: capture.sessionId,
    toolCallId,
    revision: 2,
    decision,
    reasons: decision === "allow" ? [] : [{ decision, reason: deniedReason }],
  } as unknown as FinalCallResult;
}

function chainState(
  capture: StepInput,
  decisions: readonly { toolCallId: string; decision: "allow" | "deny" | "escalate" | "ask" }[],
): unknown {
  return {
    stepKey: capture.stepKey,
    sessionId: capture.sessionId,
    sourceEntryId: capture.sourceEntryId,

    revision: 2,
    calls: capture.calls.map((call) => {
      const decision = decisions.find((entry) => entry.toolCallId === call.toolCallId)?.decision ?? "ask";
      return {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        arguments: call.arguments,

        decision,
        source: decision === "ask" ? "structure-analysis" : "builtin/policy",
        reason: "worked-example call",
        history: [],
        units: [{ unitId: `${call.toolCallId}:whole`, reason: "worked-example unit" }],
      };
    }),
  };
}

function chainResult(
  capture: StepInput,
  toolCallId: string,
  decision: "allow" | "deny" | "escalate",
  generation: number,
  reason?: Reason,
): RunStepChainResult {
  return {
    ok: true,
    state: chainState(capture, [{ toolCallId, decision }]) as never,
    results: [makeResult(capture, toolCallId, decision, generation, reason)],
    pendingToolCallIds: [],
    runs: [],
    faults: [],
    status: "completed",
  } as unknown as RunStepChainResult;
}

function chainResults(
  capture: StepInput,
  decisions: readonly { toolCallId: string; decision: "allow" | "deny" | "escalate"; reason?: Reason }[],
  generation: number,
): RunStepChainResult {
  return {
    ok: true,
    state: chainState(capture, decisions) as never,
    results: decisions.map((entry) => makeResult(capture, entry.toolCallId, entry.decision, generation, entry.reason)),
    pendingToolCallIds: [],
    runs: [],
    faults: [],
    status: "completed",
  } as unknown as RunStepChainResult;
}

function manifestOf(calls: readonly { readonly toolCallId: string; readonly command: string }[]) {
  return {
    stepKey: "step-entry-1",
    sourceEntryId: "entry-1",
    revision: 0,
    complete: true,
    directCalls: calls.map((call) => ({
      toolCallId: call.toolCallId,
      toolName: "bash",
      arguments: { command: call.command },

    })),
  };
}

function makeJudgmentInputs(overrides: Partial<JudgmentInputs> = {}): JudgmentInputs {
  return Object.freeze({
    rules: Object.freeze([]),
    defaultRule: Object.freeze({
      surface: "*",
      pattern: "*",
      action: "ask",
      origin: "builtin",
      layer: "default",
    }),
    commandEffects: Object.freeze({ project: Object.freeze({}) }),
    shellAnalysis: undefined,
    piInfrastructureReadPaths: Object.freeze([]),
    shellPolicy: undefined,
    executionFilesystem: undefined,
    enabledShellNodes: Object.freeze([]),
    mcpServerNames: Object.freeze([]),
    sandboxEnabled: false,
    ...overrides,
  }) as JudgmentInputs;
}

function makePublication(
  mode: PermissionPublication["mode"] = "default",
  nodes: readonly NodeBinding[] = [],
): PermissionPublication {
  return {
    nodes,
    judgmentInputs: makeJudgmentInputs(),
    mode,
    configurationRevision: 7,
    intentRevision: 9,
    dispose: () => undefined,
  };
}

interface PublicationsHarness {
  readonly port: PublicationFactoryPort;
  readonly inputs: PublicationFactoryInput[];
  readonly disposed: number[];
}

function makePublications(
  modes: readonly PermissionPublication["mode"][] = ["default"],
  nodes: readonly NodeBinding[] = [],
): PublicationsHarness {
  const inputs: PublicationFactoryInput[] = [];
  const disposed: number[] = [];
  let index = 0;
  return {
    inputs,
    disposed,
    port: {
      async publish(input) {
        inputs.push(input);
        const mode = modes[Math.min(index, modes.length - 1)]!;
        const publicationId = ++index;
        return {
          ...makePublication(mode, nodes),
          dispose: () => { disposed.push(publicationId); },
        };
      },
    },
  };
}

const FAKE_EVALUATOR = createRuleEvaluator([], pathFlavorForPlatform(process.platform));

/** The session directories every extension instance is assembled with. */
function fakeSessionPaths() {
  return { workspaceDir: "/sessions/session-1", tempDir: "/sessions/session-1/tmp" };
}

function makeStepAnalysis(bashPrograms: BashProgramProvider = async () => undefined) {
  return {
    evaluator: FAKE_EVALUATOR,
    bashPrograms,
    powershellPrograms: async () => undefined,
  };
}

function makeAnalysis(
  onAnalyze?: (capture: StepInput) => void,
  bashPrograms?: BashProgramProvider,
): AnalysisPort & { readonly calls: StepInput[]; readonly inputs: AnalysisStepInput[] } {
  const calls: StepInput[] = [];
  const inputs: AnalysisStepInput[] = [];
  return {
    calls,
    inputs,
    async analyze(capture, input) {
      calls.push(capture);
      inputs.push(input);
      onAnalyze?.(capture);
      return new Map(makeUnits(capture).map(({ toolCallId, unitId, reason }) => [toolCallId, [{ unitId, reason }]]));
    },
    stepAnalysis() {
      return makeStepAnalysis(bashPrograms);
    },
  };
}

const contextStore: ContextStorePort = {
  create: () => ({
    disposed: false,
    begin: () => ({ ok: false as const, reason: "disposed" as const }),
    commit: () => ({ ok: false as const, reason: "disposed" as const }),
    invalidate: () => undefined,
    state: () => [],
    dispose: () => undefined,
  }) as unknown as ReviewerContextStore,
};

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 200; index += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error(`timed out waiting for ${label}`);
}
interface Harness {
  readonly extension: SessionRegistry;
  readonly api: FakeApi;
  readonly chain: FakeChain;
  readonly publications: PublicationsHarness;
  readonly analysis: AnalysisPort & { readonly calls: StepInput[]; readonly inputs: AnalysisStepInput[] };
  readonly audit: AuditEvent[];
  readonly memory: FakeMemory;
  readonly memoryInstance: ReviewerSessionMemory;
  readonly ctx: ExtensionContext;
  fire(event: string, payload: unknown): Promise<unknown>;
  toolCall(toolCallId?: string, toolName?: string, input?: Record<string, unknown>): Promise<{ block?: boolean; reason?: string; kind?: string } | undefined>;
}

function nodeBinding(
  id: string,
  position: "front" | "user" | "post",
  priority: number | null,
): NodeBinding {
  return {
    node: createBuiltinApprovalNode(id, { evaluate: () => ({ decisions: [] }) }),
    position,
    priority,
  } as unknown as NodeBinding;
}

async function harness(options: {
  readonly modes?: readonly PermissionPublication["mode"][];
  readonly humanUI?: SessionOptions["humanUI"];
  readonly tools?: readonly { name: string }[];
  readonly onAnalyze?: (capture: StepInput) => void;
  readonly publications?: PublicationFactoryPort;
  readonly sandbox?: SandboxPort;
  readonly nodes?: readonly NodeBinding[];
  readonly auditSink?: AuditSinkPort;
  readonly uiNotify?: () => void;
  readonly toolRegistryFailure?: boolean;
  readonly onChainInput?: (input: RunStepChainInput) => void;
  readonly bashPrograms?: BashProgramProvider;
  readonly runChain?: RunChainPort | null;
  readonly useRealMemory?: boolean;
  readonly pathSession?: PathSession;
} = {}): Promise<Harness> {
  const session = makeSession();
  const ctx = makeContext(session);
  if (options.uiNotify !== undefined) {
    (ctx.ui as unknown as { notify: () => void }).notify = () => options.uiNotify?.();
  }
  const memory = makeFakeMemory();
  const memoryInstance = options.useRealMemory === true
    ? createReviewerSessionMemory({ host: ctx.sessionManager }) : memory.memory;
  const analysis = makeAnalysis(options.onAnalyze, options.bashPrograms);
  const publications = makePublications(options.modes ?? ["default"], options.nodes ?? []);
  const chain = makeChain(options.onChainInput);
  const audit: AuditEvent[] = [];
  const api = makeApi(options.tools ?? [{ name: "bash" }, { name: "write" }], options.toolRegistryFailure === true);
  const auditObserver: AuditSinkPort = {
    write: (event) => {
      audit.push(event);
      options.auditSink?.write(event);
    },
  };
  const extension = createSessions(api.api, {
    auditObserver,
    resources: () => ({ analysis, ...fakeSessionPaths(), ...(options.pathSession && { pathSession: options.pathSession }) }),
    publications: options.publications ?? publications.port,
    runChain: options.runChain === null ? undefined : options.runChain ?? chain.port,
    memory: { create: () => memoryInstance } satisfies MemoryPort,
    ...(options.humanUI === undefined ? {} : { humanUI: options.humanUI }),
    contextStore,
    ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
  });
  registerEvents(api.api, extension);
  await api.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return {
    extension,
    api,
    chain,
    publications,
    analysis,
    audit,
    memory,
    memoryInstance,
    ctx,
    fire: (event, payload) => api.fire(event, payload, ctx),
    async toolCall(toolCallId = "call-1", toolName = "bash", input = { command: "ls" }) {
      const event = { type: "tool_call", toolCallId, toolName, input } as unknown as ToolCallEvent;
      return (await api.fire("tool_call", event, ctx)) as
        | { block?: boolean; reason?: string; kind?: string }
        | undefined;
    },
  };
}

describe("SessionRegistry", () => {
  it("writes session audit events to the default log", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-session-audit-"));
    const sessions = new SessionRegistry({
      agentDir,
      pi: createPiAdapter(makeApi().api),
      publications: { publish: async () => makePublication() },
    });
    try {
      const session = sessions.get(makeContext(makeSession()));
      session.recordExecution({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: {} });
      const record = JSON.parse(readFileSync(join(agentDir, "logs", "debug.jsonl"), "utf8"));
      expect(record).toMatchObject({
        event: "approval_chain", kind: "execution", sessionId: SESSION_ID,
        phase: "start", toolCallId: "call-1", toolName: "bash",
      });
      await sessions.close(session.id, "quit");
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("reuses one session per ID and isolates pending modes and shutdown", async () => {
    const api = makeApi();
    const first = fakeSandbox();
    const sessions = createSessions(api.api, {
      sandbox: {
        guard: async (_event, _ctx, review) => review(),
        createSandbox: id => id === SESSION_ID ? first : fakeSandbox(),
      },
      publications: { publish: async () => makePublication() },
    });
    registerEvents(api.api, sessions);
    const ctx = makeContext(makeSession());
    const a = sessions.get(ctx);
    const b = sessions.get(makeContext({ id: "another-session" }));
    expect(sessions.get(makeContext(makeSession()))).toBe(a);
    expect([...sessions.values()]).toEqual([a, b]);
    await Promise.all([a.start(), b.start()]);
    await a.beginTurn();
    await a.changeMode("read-only");
    expect(a.getMode()).toBe("default");
    a.endTurn("first");
    await a.beginTurn();
    expect(a.getMode()).toBe("read-only");
    expect(b.getMode()).toBe("default");

    await Promise.all([sessions.close(a.id, "quit"), sessions.close(a.id, "quit")]);
    expect(first.close).toHaveBeenCalledTimes(1);
    await api.fire("turn_end", { type: "turn_end", messageEntryId: "late" }, ctx);
    await api.fire("agent_end", { type: "agent_end" }, ctx);
    expect(sessions.find(a.id)).toBeUndefined();
    expect([...sessions.values()]).toEqual([b]);
    await sessions.close(b.id, "quit");
  });

  it("drains captured calls during reload and blocks new reviews once the agent stops", async () => {
    const drain = Promise.withResolvers<void>();
    const draining = Promise.withResolvers<void>();
    const sessions = createSessions(makeApi().api, {
      publications: { publish: async () => makePublication() },
      sandbox: {
        guard: async (_event, _ctx, review) => review(),
        createSandbox: () => ({ ...fakeSandbox(), hasBinding: call => call === "captured" }),
        drainSession: () => { draining.resolve(); return drain.promise; },
      },
    });
    const ctx = makeContext(makeSession());
    const session = sessions.get(ctx);
    await session.start();
    session.agentStart();
    await session.beginTurn();
    const closing = sessions.close(session.id, "reload");
    const tool = { execute: vi.fn(async () => ({ content: [], details: {} })) };
    await session.executeTool(tool, "running", {}, undefined, undefined, ctx as ExtensionToolContext);
    session.agentEnd();
    await draining.promise;
    await session.executeTool(tool, "captured", {}, undefined, undefined, ctx as ExtensionToolContext);
    expect(tool.execute).toHaveBeenCalledTimes(2);
    expect(await session.reviewToolCall({ type: "tool_call", toolName: "read", toolCallId: "late",
      input: { path: "file" } } as ToolCallEvent)).toMatchObject({ block: true });
    drain.resolve();
    await closing;
    expect(sessions.find(session.id)).toBeUndefined();
  });

  it("keeps the mode stable during an unbound tool and releases it on failure", async () => {
    const h = await harness();
    const session = h.extension.get(h.ctx);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<never>();
    const result = session.executeTool({
      execute: async () => {
        started.resolve();
        return finish.promise;
      },
    }, "standalone", {}, undefined, undefined, h.ctx as ExtensionToolContext);
    await started.promise;
    await session.changeMode("read-only");
    expect(session.getMode()).toBe("default");
    finish.reject(new Error("failed tool"));
    await expect(result).rejects.toThrow("failed tool");
    await session.changeMode("full-access");
    expect(session.getMode()).toBe("full-access");
    await h.extension.close(session.id, "quit");
  });
});

// ---------------------------------------------------------------------------
// §5 publication lifecycle
// ---------------------------------------------------------------------------

describe("host publication lifecycle (§5)", () => {
  it("keeps an initial node load failure blocked until an explicit successful reload", async () => {
    let fail = true;
    const port: PublicationFactoryPort = {
      async publish(input) {
        if (fail) throw new ApprovalNodeLoadError({ code: "module-load-failed", id: "user/bad", path: "bad.js", message: "bad.js user/bad" });
        return makePublication();
      },
    };
    const h = await harness({ publications: port });
    expect(h.extension.find(SESSION_ID)?.getStatus()?.publication).toBe("unavailable");
    fail = false;
    expect(await h.toolCall("initial-load-failed")).toMatchObject({ block: true });
    expect(h.chain.calls).toHaveLength(0);
    await h.fire("resources_discover", { type: "resources_discover", cwd: CWD, reason: "reload" });
    expect(h.extension.find(SESSION_ID)?.getStatus()?.publication).toBe("ready");
  });

  it("blocks the session after a node reload fails until a valid reload succeeds", async () => {
    let fail = false;
    const port: PublicationFactoryPort = {
      async publish(input) {
        if (fail) throw new ApprovalNodeLoadError({ code: "module-shape", id: "user/bad", path: "bad.js", message: "bad.js user/bad" });
        return makePublication();
      },
    };
    const h = await harness({ publications: port });
    fail = true;
    await h.fire("resources_discover", { type: "resources_discover", cwd: CWD, reason: "reload" });
    expect(h.extension.find(SESSION_ID)?.getStatus()?.publication).toBe("unavailable");
    expect(await h.toolCall("node-load-failed")).toMatchObject({ block: true });
    expect(h.chain.calls).toHaveLength(0);
    fail = false;
    await h.fire("resources_discover", { type: "resources_discover", cwd: CWD, reason: "reload" });
    expect(h.extension.find(SESSION_ID)?.getStatus()?.publication).toBe("ready");
  });

  it("finishes the current turn before a startup failure blocks the next turn", async () => {
    let fail = false;
    const h = await harness({ publications: {
      async publish() {
        if (fail) throw new Error("node startup failed");
        return makePublication();
      },
    } });
    await h.fire("turn_start", { type: "turn_start" });
    const old = h.toolCall("before-failed-reload");
    await waitFor(() => h.chain.calls.length === 1, "old batch");
    fail = true;
    await h.fire("resources_discover", { type: "resources_discover", cwd: CWD, reason: "reload" });
    expect(h.extension.find(SESSION_ID)?.getStatus()?.publication).toBe("ready");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "before-failed-reload", "allow", 1));
    expect(await old).toBeUndefined();
    await h.fire("turn_end", { type: "turn_end", messageEntryId: "entry-1" });
    await h.fire("turn_start", { type: "turn_start" });
    expect(await h.toolCall("after-failed-reload")).toMatchObject({ block: true });
  });

  it("lets a sibling join its original preparation after a node reload fails", async () => {
    let fail = false;
    const port: PublicationFactoryPort = {
      async publish(input) {
        if (fail) throw new ApprovalNodeLoadError({ code: "module-shape", id: "user/bad", path: "bad.js", message: "bad node" });
        return makePublication();
      },
    };
    const h = await harness({ publications: port, tools: [{ name: "bash" }] });
    h.memory.setManifest(manifestOf([{ toolCallId: "old-a", command: "ls" }, { toolCallId: "old-b", command: "pwd" }]));
    const analyze = h.analysis.analyze.bind(h.analysis);
    let release!: () => void;
    h.analysis.analyze = async (capture, input) => {
      await new Promise<void>(resolve => { release = resolve; });
      return analyze(capture, input);
    };
    const first = h.toolCall("old-a", "bash", { command: "ls" });
    await waitFor(() => release !== undefined, "old batch preparation");
    fail = true;
    await h.fire("resources_discover", { type: "resources_discover", cwd: CWD, reason: "reload" });
    const sibling = h.toolCall("old-b", "bash", { command: "pwd" });
    release();
    await waitFor(() => h.chain.calls.length === 1, "old batch chain");
    h.chain.resolve(chainResults(h.chain.calls[0]!.step.state, [
      { toolCallId: "old-a", decision: "allow" }, { toolCallId: "old-b", decision: "allow" },
    ], 1));
    expect(await first).toBeUndefined();
    expect(await sibling).toBeUndefined();
  });

  it("starts one runtime on session_start and audits it", async () => {
    const h = await harness();
    expect(h.publications.inputs).toHaveLength(1);
    expect(h.extension.find(SESSION_ID)?.getStatus()?.publication).toBe("ready");
    expect(h.audit.some((event) => event.kind === "publication" )).toBe(true);
  });

  it("applies a session mode to future steps", async () => {
    const chainInputs: RunStepChainInput[] = [];
    const h = await harness({ onChainInput: (input) => chainInputs.push(input) });

    await h.extension.get(h.ctx).changeMode("read-only");
    const call = h.toolCall("call-session-mode");
    await waitFor(() => h.chain.calls.length === 1, "session-mode chain run");

    expect(h.extension.find(SESSION_ID)?.getStatus()?.mode).toBe("read-only");
    expect(h.publications.inputs).toHaveLength(1);
    expect(chainInputs[0]?.step.mode).toBe("read-only");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-session-mode", "allow", 1));
    expect(await call).toBeUndefined();
  });

  it("checks once per turn, reuses unchanged nodes and refreshes standalone executions", async () => {
    const publications = makePublications(["default", "read-only"]);
    const changes = vi.fn<NonNullable<PublicationFactoryPort["changes"]>>(() => undefined);
    const h = await harness({ publications: { ...publications.port, changes } });
    const execute = () => h.extension.get(h.ctx).executeTool(
      { execute: async () => ({ content: [], details: {} }) },
      "standalone", {}, undefined, undefined, h.ctx as ExtensionToolContext,
    );
    for (const id of ["one", "two"]) {
      await h.fire("turn_start", { type: "turn_start" });
      await execute();
      await h.fire("turn_end", { type: "turn_end", messageEntryId: id });
    }
    expect(changes).toHaveBeenCalledTimes(2);
    expect(publications.inputs).toHaveLength(1);
    expect(publications.disposed).toEqual([]);

    changes.mockReturnValueOnce("permissions");
    await execute();
    expect(publications.disposed).toEqual([1]);
    expect(h.extension.find(SESSION_ID)?.getStatus()?.mode).toBe("read-only");
  });

  it("binds mode before the request and applies the latest selection at the next turn", async () => {
    const configurationChanged = vi.fn();
    const h = await harness({ sandbox: { guard: async (_event, _ctx, review) => review(), configurationChanged } });
    await h.fire("turn_start", { type: "turn_start" });
    await h.extension.get(h.ctx).changeMode("read-only");
    for (const id of ["model-B", "model-C"]) {
      await h.fire("model_select", { type: "model_select", model: { provider: "test", id }, source: "set" });
    }
    const request = () => h.fire("context_with_system", { type: "context_with_system", messages: [] });
    expect(await request()).toMatchObject({ messages: [{ content: expect.stringContaining("default mode") }] });
    const previous = h.toolCall("old-mode");
    await waitFor(() => h.chain.calls.length === 1, "old-mode batch");
    expect(h.chain.calls[0]?.step.mode).toBe("default");
    expect(h.publications.inputs).toHaveLength(1);
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "old-mode", "allow", 1));
    expect(await previous).toBeUndefined();
    await h.fire("turn_end", { type: "turn_end", messageEntryId: "entry-1" });
    await h.fire("turn_start", { type: "turn_start" });
    expect(h.publications.inputs).toHaveLength(2);
    expect(h.publications.inputs[1]?.model?.id).toBe("model-C");
    expect(await request()).toMatchObject({ messages: [{ content: expect.stringContaining("read-only mode") }] });
    const next = h.toolCall("new-mode");
    await waitFor(() => h.chain.calls.length === 2, "new-mode batch");
    expect(h.chain.calls[1]?.step.mode).toBe("read-only");
    h.chain.resolve(chainResult(h.chain.calls[1]!.step.state, "new-mode", "deny", 1));
    expect(await next).toMatchObject({ block: true });
  });



  it.each(["model_select", "resources_discover"])("waits for %s publication before starting the next batch", async event => {
    let attempts = 0;
    let release!: () => void;
    const port: PublicationFactoryPort = {
      async publish(input) {
        if (++attempts === 2) await new Promise<void>(resolve => { release = resolve; });
        return makePublication();
      },
    };
    const h = await harness({ publications: port });
    const changing = h.fire(event, event === "model_select"
      ? { type: event, model: { provider: "new", id: "model" }, source: "set" }
      : { type: event, cwd: CWD, reason: "reload" });
    await waitFor(() => release !== undefined, "model publication");
    const call = h.toolCall("model-publication-wait");
    await Promise.resolve();
    expect(h.chain.calls).toHaveLength(0);
    release();
    await changing;
    await waitFor(() => h.chain.calls.length === 1, "new model batch");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "model-publication-wait", "allow", 2));
    expect(await call).toBeUndefined();
  });





  it("passes the committed configuration to the new runtime after closing the old one", async () => {
    const events: string[] = [];
    const h = await harness({ publications: {
      prepareReload: () => ({
        configuration: "new",
        commit() { events.push("commit"); return true; },
      }),
      async publish(input) {
        const name = input.configuration ?? "initial";
        events.push(`load:${name}`);
        return { ...makePublication(), dispose: () => { events.push(`close:${name}`); } };
      },
    } });
    expect(await h.extension.get(h.ctx).reload()).toBe(true);
    expect(events).toEqual(["load:initial", "commit", "close:initial", "load:new"]);
  });

  it("keeps serving the current runtime if configuration preflight fails", async () => {
    let loads = 0;
    let disposals = 0;
    const h = await harness({ publications: {
      prepareReload: () => { throw new Error("incompatible configuration"); },
      async publish() {
        loads += 1;
        return { ...makePublication(), dispose: () => { disposals += 1; } };
      },
    } });
    expect(await h.extension.get(h.ctx).reload()).toBe(false);
    expect(h.extension.find(SESSION_ID)?.getStatus()?.publication).toBe("ready");
    expect(loads).toBe(1);
    expect(disposals).toBe(0);
  });

  it("never installs a publication that resolves after shutdown and releases it", async () => {
    const session = makeSession();
    const ctx = makeContext(session);
    const disposed: number[] = [];
    let release: (() => void) | undefined;
    const port: PublicationFactoryPort = {
      publish: (input) =>
        new Promise<PermissionPublication>((resolve) => {
          release = () => resolve({
            ...makePublication(),
            dispose: () => { disposed.push(1); },
          });
        }),
    };
    const api = makeApi();
    const extension = createSessions(api.api, {
      resources: () => ({ ...fakeSessionPaths(), analysis: makeAnalysis() }),
      publications: port,
      runChain: makeChain().port,
      memory: { create: () => makeFakeMemory().memory },
      contextStore,
    });
    registerEvents(api.api, extension);
    const starting = api.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    await waitFor(() => release !== undefined, "deferred publication start");
    const shutdown = api.fire("session_shutdown", { type: "session_shutdown", reason: "new" }, ctx);
    release?.();
    await Promise.all([starting, shutdown]);
    expect([...extension.values()]).toHaveLength(0);
    expect(disposed).toEqual([1]);
  });


});

// ---------------------------------------------------------------------------
// §6 tool call processing
// ---------------------------------------------------------------------------

describe("host tool call processing (§6)", () => {
  it("leaves an oversized batch unbound when approval capacity rejects it", async () => {
    const bindBatch = vi.fn();
    const h = await harness({ tools: [{ name: "bash" }], sandbox: {
      guard: async (_event, _ctx, review) => review(),
      bindBatch,
    } });
    h.memory.setManifest(manifestOf(Array.from({ length: 513 }, (_, index) => ({
      toolCallId: `call-${index}`, command: "pwd",
    }))));
    expect(await h.toolCall("call-0", "bash", { command: "pwd" })).toMatchObject({ block: true });
    expect(bindBatch).not.toHaveBeenCalled();
    expect(h.extension.find(SESSION_ID)?.getStatus()).toMatchObject({ activeSteps: 0, pendingCalls: 0 });
  });


  it("applies read-only restrictions before an external node sees the remaining batch", async () => {
    const { runStepChain } = await import("#approve-chain/runtime/run-step-chain");
    const observed: string[][] = [];
    const userNode: NodeBinding = {
      node: createBuiltinApprovalNode("user/restriction", { evaluate: (step) => {
        observed.push(step.state.calls.map((call) => call.toolCallId));
        return { decisions: [] };
      } }),
      position: "user", priority: 1,
    };
    const h = await harness({ modes: ["read-only"], tools: [{ name: "read" }, { name: "write" }], nodes: [userNode], runChain: runStepChain });
    const write = { path: `${CWD}\\out.txt`, content: "data" };
    const read = { path: `${CWD}\\in.txt` };
    h.memory.setManifest({ stepKey: "policy-step", sourceEntryId: "policy-entry", revision: 0, complete: true,
      directCalls: [
        { toolCallId: "write", toolName: "write", arguments: write },
        { toolCallId: "read", toolName: "read", arguments: read },
      ],
    });
    expect(await h.toolCall("write", "write", write)).toMatchObject({ block: true });
    expect(await h.toolCall("read", "read", read)).toBeUndefined();
    expect(observed).toEqual([["read"]]);
  });

  it("lets a user node allow a call the policy left undecided", async () => {
    const { runStepChain } = await import("#approve-chain/runtime/run-step-chain");
    const grant: NodeBinding = {
      node: createBuiltinApprovalNode("user/grant", { evaluate: (step) => ({
        decisions: step.state.calls.map((call) => ({
          toolCallId: call.toolCallId, decision: "allow" as const,
        })),
      }) }),
      position: "user", priority: 1,
    };
    const h = await harness({ nodes: [grant], tools: [{ name: "bash" }], runChain: runStepChain });
    expect(await h.toolCall("grant-call", "bash", { command: "unknown-command" })).toBeUndefined();
  });

  it("computes the sandbox baseline for every call in a captured batch", async () => {
    const { runStepChain } = await import("#approve-chain/runtime/run-step-chain");
    const seen: string[] = [];
    const h = await harness({ tools: [{ name: "read" }], runChain: runStepChain,
      sandbox: {
        guard: async (_event, _ctx, review) => review(),
        effectiveBaseline: (event) => {
          seen.push(event.toolCallId);
          return { filesystem: [{ path: CWD, access: "read", granularity: "directory" }] };
        },
      },
    });
    const first = { path: `${CWD}\\a.txt` };
    const second = { path: `${CWD}\\b.txt` };
    h.memory.setManifest({ stepKey: "baselines", sourceEntryId: "baseline-entry", revision: 0, complete: true,
      directCalls: [
        { toolCallId: "a", toolName: "read", arguments: first },
        { toolCallId: "b", toolName: "read", arguments: second },
      ],
    });
    await h.toolCall("a", "read", first);
    expect(seen).toEqual(["a", "b"]);
  });

  it("blocks every call when no publication is available", async () => {
    const session = makeSession();
    const ctx = makeContext(session);
    const api = makeApi();
    const extension = createSessions(api.api, {
      resources: () => ({ ...fakeSessionPaths(), analysis: makeAnalysis() }),
      publications: { publish: async () => { throw new Error("no config"); } },
      runChain: makeChain().port,
      memory: { create: () => makeFakeMemory().memory },
      contextStore,
    });
    registerEvents(api.api, extension);
    await api.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    const answer = await api.fire("tool_call", { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: { command: "ls" } } as unknown as ToolCallEvent, ctx);
    expect(answer).toEqual({ block: true, reason: "Approval channel unavailable." });
  });

  it("passes an allow result through and blocks a deny with the aggregated reasons", async () => {
    const allowed = await harness();
    const allowCall = allowed.toolCall("call-1");
    await waitFor(() => allowed.chain.calls.length === 1, "allow chain run");
    allowed.chain.resolve(chainResult(allowed.chain.calls[0]!.step.state, "call-1", "allow", 1));
    expect(await allowCall).toBeUndefined();

    const denied = await harness();
    const denyCall = denied.toolCall("call-2");
    await waitFor(() => denied.chain.calls.length === 1, "deny chain run");
    denied.chain.resolve(chainResult(denied.chain.calls[0]!.step.state, "call-2", "deny", 1));
    const answer = await denyCall;
    expect(answer?.block).toBe(true);
    expect(answer?.reason).toBe("Unknown reason denied.");
  });

  it("maps an escalation result to a block when no sandbox channel exists", async () => {
    const h = await harness();
    const call = h.toolCall("call-3");
    await waitFor(() => h.chain.calls.length === 1, "escalation chain run");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-3", "escalate", 1));
    expect(await call).toMatchObject({
      block: true,
      reason: "This call cannot run with host permissions. Try to use request_tool_elevation.",
    });
  });

  it("blocks an unresolved danger escalation instead of treating it as a sandbox review", async () => {
    // The old `sandboxReview` special case let a DANGER_DENIED ask/escalate
    // through; an escalation now stays unresolved until a reviewer approves it.
    const h = await harness();
    const call = h.toolCall("danger-call", "bash", { command: "rm -rf build" });
    await waitFor(() => h.chain.calls.length === 1, "danger escalation chain run");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "danger-call", "escalate", 1,
      { code: "DANGER_DENIED", detail: "workspace-bulk-delete needs-confirmation recursive-delete" }));
    expect(await call).toEqual({
      block: true,
      reason: "This call cannot run with host permissions. Try to use request_tool_elevation.",
    });
  });

  it("blocks instead of mixing evidence when the session changes during analysis", async () => {
    let h!: Harness;
    h = await harness({ onAnalyze: () => h.memory.bumpAuthorization() });
    const answer = await h.toolCall("call-4");
    expect(answer).toEqual({ block: true, reason: "Host check failed." });
    expect(h.chain.calls).toHaveLength(0);
  });

  it("uses one captured session view throughout an approval", async () => {
    const h = await harness();
    const capture = vi.spyOn(h.memory.memory, "capture");
    const call = h.toolCall("single-snapshot");
    await waitFor(() => h.chain.calls.length === 1, "single snapshot chain");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "single-snapshot", "allow", 1));
    expect(await call).toBeUndefined();
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("audits nested execution without adding transient events to session history", async () => {
    const h = await harness({ useRealMemory: true });
    await h.fire("tool_execution_start", { type: "tool_execution_start", toolCallId: "inner", parentToolCallId: "outer", toolName: "write", args: { path: "note.txt", content: "value" } });
    await h.fire("tool_execution_end", { type: "tool_execution_end", toolCallId: "inner", parentToolCallId: "outer", toolName: "write", isError: false, result: { content: [{ type: "text", text: "written" }] } });
    const call = h.toolCall("next");
    await waitFor(() => h.chain.calls.length === 1, "next approval");
    expect(h.memoryInstance.state().view?.transcript).toEqual([]);
    expect(h.audit.filter(event => event.kind === "execution")).toMatchObject([
      { phase: "start", toolCallId: "inner", parentToolCallId: "outer" },
      { phase: "end", toolCallId: "inner", parentToolCallId: "outer", isError: false },
    ]);
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "next", "allow", 1));
    expect(await call).toBeUndefined();
  });

  it("shares analysis and one step run between concurrent calls of a complete manifest", async () => {
    const h = await harness({ tools: [{ name: "bash" }] });
    h.memory.setManifest({
      stepKey: "step-entry-1",
      sourceEntryId: "entry-1",
      revision: 0,
      complete: true,
      directCalls: [
        { toolCallId: "call-a", toolName: "bash", arguments: { command: "ls" } },
        { toolCallId: "call-b", toolName: "bash", arguments: { command: "pwd" } },
      ],
    });
    const analyze = h.analysis.analyze.bind(h.analysis);
    const releases: (() => void)[] = [];
    let analysisCount = 0;
    let providerCount = 0;
    h.analysis.analyze = async (capture, input) => {
      analysisCount += 1;
      await new Promise<void>((resolve) => releases.push(resolve));
      return analyze(capture, input);
    };
    const stepAnalysis = h.analysis.stepAnalysis.bind(h.analysis);
    h.analysis.stepAnalysis = (capture, input) => {
      providerCount += 1;
      return stepAnalysis(capture, input);
    };
    const first = h.toolCall("call-a", "bash", { command: "ls" });
    await waitFor(() => releases.length === 1, "first manifest analysis");
    const second = h.toolCall("call-b", "bash", { command: "pwd" });
    expect(analysisCount).toBe(1);
    expect(h.chain.calls).toHaveLength(0);
    releases[0]!();
    await waitFor(() => h.chain.calls.length === 1, "manifest chain run");
    expect(h.analysis.calls).toHaveLength(1);
    expect(providerCount).toBe(1);
    await Promise.resolve();
    h.chain.resolve(chainResults(h.chain.calls[0]!.step.state, [
      { toolCallId: "call-a", decision: "allow" },
      { toolCallId: "call-b", decision: "deny", reason: { code: "UNKNOWN_DENIED", detail: "second call denied" } },
    ], 1));
    expect(await first).toBeUndefined();
    const secondAnswer = await second;
    expect(secondAnswer?.block).toBe(true);
    expect(secondAnswer?.reason).toBe("Unknown reason denied.");
    expect(h.chain.calls).toHaveLength(1);
  });

  it("binds judgment inputs at the turn boundary and retains them after a preflight failure", async () => {
    const firstInputs = makeJudgmentInputs({ mcpServerNames: Object.freeze(["alpha"]) });
    const secondInputs = makeJudgmentInputs({ mcpServerNames: Object.freeze(["beta"]) });
    let fail = false;
    let publicationCount = 0;
    const port: PublicationFactoryPort = {
      prepareReload() {
        if (fail) throw new Error("reload failed");
        return { configuration: null, commit: () => true };
      },
      async publish() {
        return {
          ...makePublication(),
          judgmentInputs: ++publicationCount >= 2 ? secondInputs : firstInputs,
        };
      },
    };
    const h = await harness({ publications: port });

    await h.fire("turn_start", { type: "turn_start" });
    const first = h.toolCall("call-1");
    await waitFor(() => h.chain.calls.length === 1, "first chain run");
    expect(h.analysis.inputs[0]?.judgment).toBe(firstInputs);

    await h.fire("resources_discover", { type: "resources_discover", cwd: CWD, reason: "reload" });
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-1", "allow", 1));
    expect(await first).toBeUndefined();
    await h.fire("turn_end", { type: "turn_end", messageEntryId: "entry-1" });
    await h.fire("turn_start", { type: "turn_start" });
    const second = h.toolCall("call-2");
    await waitFor(() => h.chain.calls.length === 2, "second chain run");
    expect(h.analysis.inputs.at(-1)?.judgment).toBe(secondInputs);
    h.chain.resolve(chainResult(h.chain.calls[1]!.step.state, "call-2", "allow", 2));
    expect(await second).toBeUndefined();

    await h.fire("turn_end", { type: "turn_end", messageEntryId: "entry-2" });
    fail = true;
    await h.fire("resources_discover", { type: "resources_discover", cwd: CWD, reason: "reload" });
    await h.fire("turn_start", { type: "turn_start" });
    const third = h.toolCall("call-3");
    await waitFor(() => h.chain.calls.length === 3, "third chain run");
    h.chain.resolve(chainResult(h.chain.calls[2]!.step.state, "call-3", "allow", 2));
    expect(await third).toBeUndefined();
    expect(h.analysis.inputs.at(-1)?.judgment).toBe(secondInputs);
  });

  it("blocks a prepared step whose call arrives from another directory", async () => {
    const h = await harness();
    h.memory.setManifest(manifestOf([
      { toolCallId: "call-a", command: "ls" },
      { toolCallId: "call-b", command: "pwd" },
    ]));
    const first = h.toolCall("call-a", "bash", { command: "ls" });
    await waitFor(() => h.chain.calls.length === 1, "shared step chain run");

    const elsewhere = makeContext(
      { id: h.ctx.sessionManager.getSessionId() },
      { cwd: join(CWD, "elsewhere") },
    );
    const moved = await h.api.fire("tool_call", {
      type: "tool_call",
      toolCallId: "call-b",
      toolName: "bash",
      input: { command: "pwd" },
    }, elsewhere);
    expect(moved).toEqual({ block: true, reason: "Host check failed." });

    h.chain.resolve(chainResults(h.chain.calls[0]!.step.state, [
      { toolCallId: "call-a", decision: "allow" },
      { toolCallId: "call-b", decision: "allow" },
    ], 1));
    expect(await first).toBeUndefined();
  });

  it("blocks a step that is still preparing when the call arrives from another directory", async () => {
    const h = await harness();
    h.memory.setManifest(manifestOf([
      { toolCallId: "call-a", command: "ls" },
      { toolCallId: "call-b", command: "pwd" },
    ]));
    const analyze = h.analysis.analyze.bind(h.analysis);
    const releases: (() => void)[] = [];
    h.analysis.analyze = async (capture, input) => {
      await new Promise<void>((resolve) => releases.push(resolve));
      return analyze(capture, input);
    };

    const first = h.toolCall("call-a", "bash", { command: "ls" });
    await waitFor(() => releases.length === 1, "manifest preparation");
    const elsewhere = makeContext(
      { id: h.ctx.sessionManager.getSessionId() },
      { cwd: join(CWD, "elsewhere") },
    );
    const moved = await h.api.fire("tool_call", {
      type: "tool_call",
      toolCallId: "call-b",
      toolName: "bash",
      input: { command: "pwd" },
    }, elsewhere);
    expect(moved).toEqual({ block: true, reason: "Host check failed." });

    releases[0]!();
    await waitFor(() => h.chain.calls.length === 1, "manifest chain run");
    h.chain.resolve(chainResults(h.chain.calls[0]!.step.state, [
      { toolCallId: "call-a", decision: "allow" },
      { toolCallId: "call-b", decision: "allow" },
    ], 1));
    expect(await first).toBeUndefined();
  });

  it("keeps shared preparation open until its turn completes", async () => {
    const h = await harness({ tools: [{ name: "bash" }] });
    h.memory.setManifest({
      stepKey: "step-reload-preparing",
      sourceEntryId: "entry-reload-preparing",
      revision: 0,
      complete: true,
      directCalls: [
        { toolCallId: "call-a", toolName: "bash", arguments: { command: "ls" } },
        { toolCallId: "call-b", toolName: "bash", arguments: { command: "pwd" } },
      ],
    });
    const analyze = h.analysis.analyze.bind(h.analysis);
    let release!: () => void;
    let analysisCount = 0;
    h.analysis.analyze = async (capture, input) => {
      analysisCount += 1;
      await new Promise<void>((resolve) => { release = resolve; });
      return analyze(capture, input);
    };
    await h.fire("turn_start", { type: "turn_start" });
    const first = h.toolCall("call-a", "bash", { command: "ls" });
    await waitFor(() => release !== undefined, "deferred preparation");
    const second = h.toolCall("call-b", "bash", { command: "pwd" });
    expect(analysisCount).toBe(1);

    await h.fire("resources_discover", { type: "resources_discover", cwd: CWD, reason: "reload" });
    expect(h.publications.disposed).toEqual([]);
    release();
    await waitFor(() => h.chain.calls.length === 1, "pinned preparation chain");
    h.chain.resolve(chainResults(h.chain.calls[0]!.step.state, [
      { toolCallId: "call-a", decision: "allow" },
      { toolCallId: "call-b", decision: "allow" },
    ], 1));
    expect(await first).toBeUndefined();
    expect(await second).toBeUndefined();
    expect(h.publications.disposed).toEqual([]);
    await h.fire("turn_end", { type: "turn_end", messageEntryId: "entry-reload-preparing" });
    await h.fire("turn_start", { type: "turn_start" });
    expect(h.publications.disposed).toEqual([1]);
    expect(h.chain.calls).toHaveLength(1);
  });

  it("cancels waiters and keeps a replacement preparation when old analysis finishes late", async () => {
    const h = await harness({ tools: [{ name: "bash" }] });
    h.memory.setManifest({
      stepKey: "step-retry-preparing",
      sourceEntryId: "entry-retry-preparing",
      revision: 0,
      complete: true,
      directCalls: [
        { toolCallId: "call-a", toolName: "bash", arguments: { command: "ls" } },
        { toolCallId: "call-b", toolName: "bash", arguments: { command: "pwd" } },
        { toolCallId: "call-c", toolName: "bash", arguments: { command: "git status" } },
      ],
    });
    const analyze = h.analysis.analyze.bind(h.analysis);
    const releases: (() => void)[] = [];
    const signals: AbortSignal[] = [];
    h.analysis.analyze = async (capture, input) => {
      signals.push(input.signal!);
      await new Promise<void>((resolve) => releases.push(resolve));
      return analyze(capture, input);
    };
    const first = h.toolCall("call-a", "bash", { command: "ls" });
    await waitFor(() => releases.length === 1, "first retry preparation");
    await h.fire("input", { type: "input", text: "new task", source: "interactive" });
    expect(signals[0]?.aborted).toBe(true);
    expect(await first).toEqual({ block: true, reason: "Host check failed." });

    const retry = h.toolCall("call-a", "bash", { command: "ls" });
    await waitFor(() => releases.length === 2, "replacement preparation");
    releases[0]!();
    await Promise.resolve();
    const sibling = h.toolCall("call-b", "bash", { command: "pwd" });
    expect(releases).toHaveLength(2);
    releases[1]!();
    await waitFor(() => h.chain.calls.length === 1, "replacement chain run");
    h.chain.resolve(chainResults(h.chain.calls[0]!.step.state, [
      { toolCallId: "call-a", decision: "allow" },
      { toolCallId: "call-b", decision: "allow" },
      { toolCallId: "call-c", decision: "deny" },
    ], 1));
    expect(await retry).toBeUndefined();
    expect(await sibling).toBeUndefined();
    expect(h.analysis.calls).toHaveLength(2);
    expect(h.chain.calls).toHaveLength(1);
  });

  it("uses each settled manifest call outcome and blocks a repeated call id", async () => {
    const h = await harness({ tools: [{ name: "write" }] });
    const firstInput = { path: "E:/AGENT/pi-test-file.txt", content: "ok" };
    const secondInput = { path: "C:/Users/86152/AppData/Local/Temp/pi-test-file-external.txt", content: "ok" };
    h.memory.setManifest({
      stepKey: "step-sequential",
      sourceEntryId: "entry-sequential",
      revision: 0,
      complete: true,
      directCalls: [
        { toolCallId: "call-first", toolName: "write", arguments: firstInput },
        { toolCallId: "call-second", toolName: "write", arguments: secondInput },
      ],
    });

    const first = h.toolCall("call-first", "write", firstInput);
    await waitFor(() => h.chain.calls.length === 1, "sequential manifest chain run");
    await waitFor(() => h.analysis.calls[0]?.calls.length === 2, "complete manifest analysis");
    h.chain.resolve(chainResults(h.chain.calls[0]!.step.state, [
      { toolCallId: "call-first", decision: "allow" },
      { toolCallId: "call-second", decision: "deny", reason: { code: "MODE_ELEVATION_DENIED", detail: "outside write denied" } },
    ], 1));
    expect(await first).toBeUndefined();

    const second = await h.toolCall("call-second", "write", secondInput);
    expect(second?.reason).toBe("Mode policy denied this elevation.");
    expect(h.chain.calls).toHaveLength(1);

    expect(await h.toolCall("call-first", "write", firstInput)).toEqual({
      block: true,
      reason: "Host check failed.",
    });
    expect(h.chain.calls).toHaveLength(1);
  });

  it("delivers a late sibling from its original step after the manifest changes", async () => {
    const h = await harness({ tools: [{ name: "bash" }] });
    h.memory.setManifest(manifestOf([
      { toolCallId: "call-a", command: "ls" },
      { toolCallId: "call-b", command: "pwd" },
    ]));
    const first = h.toolCall("call-a", "bash", { command: "ls" });
    await waitFor(() => h.chain.calls.length === 1, "initial batch");
    const results = chainResults(h.chain.calls[0]!.step.state, [
      { toolCallId: "call-a", decision: "allow" },
      { toolCallId: "call-b", decision: "deny", reason: { code: "UNKNOWN_DENIED" } },
    ], 1);
    if (!results.ok) throw new Error("expected a successful chain result");
    h.chain.resolve({ ...results, results: results.results.map((result) => result.toolCallId === "call-b"
      ? { ...result, reasons: result.reasons.map((reason) => ({ ...reason, nodeId: "builtin/policy" })) }
      : result) });
    expect(await first).toBeUndefined();
    h.memory.setManifest(undefined);
    let completed = false;
    const second = h.toolCall("call-b", "bash", { command: "pwd" }).then((answer) => {
      completed = true;
      return answer;
    });
    await waitFor(() => completed || h.chain.calls.length > 1, "late sibling delivery");
    expect(h.chain.calls).toHaveLength(1);
    expect(await second).toMatchObject({ block: true });
    expect(h.audit).toContainEqual(expect.objectContaining({
      kind: "step", toolCallId: "call-b", decision: "deny",
      denials: [expect.objectContaining({ nodeId: "builtin/policy" })],
    }));
  });

  it.each(["builtin/classifier-approver", "builtin/llm-approver"] as const)(
    "delivers the actionable denial reason from %s to the agent", async (nodeId) => {
      const h = await harness({ tools: [{ name: "bash" }] });
      const call = h.toolCall("auto-denied", "bash", { command: "pwd" });
      await waitFor(() => h.chain.calls.length === 1, "automatic review result");
      const result = chainResult(h.chain.calls[0]!.step.state, "auto-denied", "deny", 1);
      if (!result.ok) throw new Error("expected a successful chain result");
      const reason = { code: "AUTO_REVIEW_DENIED" as const,
        detail: "Reason: INSPECTION_REQUIRED\n\nInspect the relevant script before trying again." };
      h.chain.resolve({ ...result, results: result.results.map(entry => ({ ...entry, reasons: [{
        decision: "deny" as const, review: { decision: "deny" as const, nodeId, reason },
      }] })) });
      expect(await call).toEqual({ block: true,
        reason: "Auto-review denied.\nReason: INSPECTION_REQUIRED\n\nInspect the relevant script before trying again." });
    },
  );

  it.for(["rule", "review"] as const)("redacts $0 denial reasons in host audit events", async (kind) => {
    const h = await harness({ tools: [{ name: "bash" }] });
    const call = h.toolCall("call-redacted", "bash", { command: "pwd" });
    await waitFor(() => h.chain.calls.length === 1, "denied chain run");
    const result = chainResult(h.chain.calls[0]!.step.state, "call-redacted", "deny", 1);
    if (!result.ok) throw new Error("expected a successful chain result");
    const reason = { code: "RULE_DENIED" as const, detail: "command: secret-value" };
    h.chain.resolve({ ...result, results: result.results.map((entry) => ({ ...entry, reasons: [{
      decision: "deny" as const,
      ...(kind === "rule" ? { nodeId: "builtin/policy", reason }
        : { review: { decision: "deny" as const, nodeId: "builtin/llm-approver", reason } }),
    }] })) });
    expect(await call).toMatchObject({ block: true });
    const step = h.audit.find((event) => event.kind === "step" && event.toolCallId === "call-redacted");
    const deny = h.audit.find((event) => event.kind === "deny" && event.toolCallId === "call-redacted");
    expect(step).toMatchObject({ denials: [{ reason: { code: "RULE_DENIED", detail: "command: …" } }] });
    expect(deny).toMatchObject({ reason: { code: "RULE_DENIED", detail: "command: …" } });
    expect(JSON.stringify([step, deny])).not.toContain("secret-value");
  });

  it("preserves a late sibling’s denial after a sanctioned rewrite", async () => {
    const h = await harness({ tools: [{ name: "bash" }], sandbox: {
      guard: async (_event, _ctx, review) => review(),
      sanctionedArgumentRewrite: (_name, original, current) =>
        (original as { command?: string }).command === "pwd" && (current as { command?: string }).command === "pwd rewritten",
    } });
    h.memory.setManifest(manifestOf([
      { toolCallId: "call-a", command: "ls" }, { toolCallId: "call-b", command: "pwd" },
    ]));
    const first = h.toolCall("call-a", "bash", { command: "ls" });
    await waitFor(() => h.chain.calls.length === 1, "original batch");
    h.chain.resolve(chainResults(h.chain.calls[0]!.step.state, [
      { toolCallId: "call-a", decision: "allow" }, { toolCallId: "call-b", decision: "deny" },
    ], 1));
    expect(await first).toBeUndefined();
    const second = await h.toolCall("call-b", "bash", { command: "pwd rewritten" });
    expect(second).toMatchObject({ block: true });
    expect(h.chain.calls).toHaveLength(1);
  });

  it("discards an undispatched sibling when its source turn ends", async () => {
    const h = await harness({ tools: [{ name: "bash" }] });
    h.memory.setManifest(manifestOf([
      { toolCallId: "call-a", command: "ls" },
      { toolCallId: "call-b", command: "pwd" },
    ]));
    const first = h.toolCall("call-a", "bash", { command: "ls" });
    await waitFor(() => h.chain.calls.length === 1, "initial batch");
    h.chain.resolve(chainResults(h.chain.calls[0]!.step.state, [
      { toolCallId: "call-a", decision: "allow" },
      { toolCallId: "call-b", decision: "allow" },
    ], 1));
    expect(await first).toBeUndefined();
    await h.fire("turn_end", { type: "turn_end", messageEntryId: "unrelated-entry" });
    await h.fire("turn_end", { type: "turn_end", messageEntryId: "entry-1" });
    expect(await h.toolCall("call-b", "bash", { command: "pwd" })).toMatchObject({ block: true });
    expect(h.chain.calls).toHaveLength(1);
  });

  it("rejects a late sibling whose input differs from the approved input", async () => {
    const h = await harness();
    h.memory.setManifest({
      stepKey: "step-changed",
      sourceEntryId: "entry-changed",
      revision: 0,
      complete: true,
      directCalls: [
        { toolCallId: "call-a", toolName: "bash", arguments: { command: "ls" } },
        { toolCallId: "call-b", toolName: "bash", arguments: { command: "pwd" } },
      ],
    });
    const first = h.toolCall("call-a", "bash", { command: "ls" });
    await waitFor(() => h.chain.calls.length === 1, "pending chain");
    const changed = h.toolCall("call-b", "bash", { command: "changed" });
    const renamed = h.toolCall("call-b", "write", { command: "pwd" });
    const nested = h.fire("tool_call", { type: "tool_call", toolCallId: "call-b", toolName: "bash", input: { command: "pwd" }, parentToolCallId: "parent" });
    h.chain.resolve(chainResults(h.chain.calls[0]!.step.state, [
      { toolCallId: "call-a", decision: "allow" },
      { toolCallId: "call-b", decision: "allow" },
    ], 1));
    expect(await changed).toEqual({ block: true, reason: "Host check failed." });
    expect(await renamed).toEqual({ block: true, reason: "Host check failed." });
    expect(await nested).toEqual({ block: true, reason: "Host check failed." });
    expect(await first).toBeUndefined();
  });

  it("rejects a step invalidated while bash facts are collecting", async () => {
    let release!: () => void;
    let started = false;
    const h = await harness({ bashPrograms: async () => {
      started = true;
      await new Promise<void>((resolve) => { release = resolve; });
      return undefined;
    } });
    const call = h.toolCall("call-delayed");
    await waitFor(() => started, "bash facts");
    await h.fire("session_tree", { type: "session_tree", newLeafId: "other", oldLeafId: null });
    release();
    let settled = false;
    void call.then(() => { settled = true; });
    await waitFor(() => settled || h.chain.calls.length > 0, "invalidated result or chain");
    if (h.chain.calls.length > 0) h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-delayed", "allow", 1));
    expect(await call).toEqual({ block: true, reason: "Host check failed." });
    expect(h.chain.calls).toHaveLength(0);
  });

  it("keeps a pending approval when Pi queues a follow-up input", async () => {
    const h = await harness();
    const call = h.toolCall("call-queued-input");
    await waitFor(() => h.chain.calls.length === 1, "queued-input chain run");

    await h.fire("input", {
      type: "input",
      text: "apply this after the current turn",
      source: "interactive",
      streamingBehavior: "followUp",
    });
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-queued-input", "allow", 1));

    expect(await call).toBeUndefined();
    expect(h.chain.calls).toHaveLength(1);
  });

  it("asks the injected human selector and maps no selection to a cancel", async () => {
    const h = await harness();
    const call = h.toolCall("call-5");
    await waitFor(() => h.chain.calls.length === 1, "human chain run");
    const humanNode = h.chain.calls[0]?.nodes.find(binding => binding.node instanceof HumanApprovalNode)?.node;
    const human = humanNode instanceof HumanApprovalNode ? humanNode.review.bind(humanNode) : undefined;
    expect(human).toBeTypeOf("function");
    const response = await human!({
      call: {
        toolCallId: "call-5",
        toolName: "bash",
        arguments: { command: "ls" },

        units: [],
      } as never,
      summary: { toolCallId: "call-5", decision: "ask", reasons: [] } as never,
      state: {} as never,
      signal: new AbortController().signal,
    });
    expect(response.decision).toBe("cancel");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-5", "allow", 1));
    expect(await call).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// §6 sandbox bypass channel
// ---------------------------------------------------------------------------

describe("host sandbox bypass channel (§6)", () => {
  it("rejects a repeated host execution request while its first approval is pending", async () => {
    const h = await harness();
    const request = {
      toolCallId: "call-bypass-changed",
      targetToolName: "write",
      arguments: { path: "a.txt", content: "x" },
      reason: "first",
      elevation: { tier: "host" as const },
    };
    const first = h.extension.get(h.ctx).reviewBypass(request, h.ctx as never);
    await waitFor(() => h.chain.calls.length === 1, "bypass chain run");
    const changed = h.extension.get(h.ctx).reviewBypass({ ...request, reason: "second" }, h.ctx as never);
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, request.toolCallId, "allow", 1));
    expect(await changed).toEqual({ block: true, reason: "Host check failed." });
    expect(await first).toBeUndefined();
  });

  it("reviews a reused host execution request after a new agent run begins", async () => {
    const h = await harness();
    const request = {
      toolCallId: "reused-call",
      targetToolName: "write",
      arguments: { path: "a.txt", content: "x" },
      reason: "write the file",
      elevation: { tier: "host" as const },
    };
    const first = h.extension.get(h.ctx).reviewBypass(request, h.ctx as never);
    await waitFor(() => h.chain.calls.length === 1, "first bypass review");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, request.toolCallId, "allow", 1));
    expect(await first).toBeUndefined();

    await h.fire("before_agent_start", { type: "before_agent_start" });
    const second = h.extension.get(h.ctx).reviewBypass(request, h.ctx as never);
    await waitFor(() => h.chain.calls.length === 2, "fresh bypass review");
    h.chain.resolve(chainResult(h.chain.calls[1]!.step.state, request.toolCallId, "deny", 1));
    expect(await second).toMatchObject({ block: true });
  });

  it("answers an approved elevation in the dedicated bypass channel with a host-execution result", async () => {
    const h = await harness();
    const answerPromise = h.extension.get(h.ctx).reviewBypass(
      {
        toolCallId: "call-6",
        targetToolName: "write",
        arguments: { path: "a.txt", content: "x" },
        reason: "need host access",
        elevation: { tier: "host" },
      },
      h.ctx as never,
    );
    await waitFor(() => h.chain.calls.length === 1, "bypass chain run");
    // An approved elevation is a final `allow` on a call that carries the
    // host-execution request; `escalate` would still be unresolved.
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-6", "allow", 1));
    const answer = await answerPromise;
    expect(answer).toBeUndefined();
  });

  it("blocks an unresolved escalation in the dedicated bypass channel", async () => {
    const h = await harness();
    const answerPromise = h.extension.get(h.ctx).reviewBypass(
      {
        toolCallId: "call-6u",
        targetToolName: "write",
        arguments: { path: "a.txt", content: "x" },
        reason: "need host access",
        elevation: { tier: "host" },
      },
      h.ctx as never,
    );
    await waitFor(() => h.chain.calls.length === 1, "unresolved elevation chain run");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-6u", "escalate", 1,
      { code: "MODE_ELEVATION_DENIED", detail: "need host access" }));
    expect(await answerPromise).toEqual({
      block: true,
      reason: "Host execution is not available for this call.",
    });
  });

  it("refuses a bypass elevation when the approval chain denies it", async () => {
    const h = await harness();
    const answerPromise = h.extension.get(h.ctx).reviewBypass(
      {
        toolCallId: "call-6d",
        targetToolName: "write",
        arguments: { path: "a.txt", content: "x" },
        reason: "need host access",
        elevation: { tier: "host" },
      },
      h.ctx as never,
    );
    await waitFor(() => h.chain.calls.length === 1, "bypass deny chain run");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-6d", "deny", 1,
      { code: "HUMAN_DENIED", detail: "denied by the reviewer" }));
    const answer = await answerPromise;
    expect(answer).toEqual({ block: true, reason: "Human denied." });
  });

  it("audits a bypass denial with the target tool, its arguments and the reason", async () => {
    const h = await harness();
    const answerPromise = h.extension.get(h.ctx).reviewBypass(
      {
        toolCallId: "call-6a",
        targetToolName: "write",
        arguments: { path: "a.txt", content: "x" },
        reason: "need host access",
        elevation: { tier: "host" },
      },
      h.ctx as never,
    );
    await waitFor(() => h.chain.calls.length === 1, "bypass deny audit chain run");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-6a", "deny", 1,
      { code: "HUMAN_DENIED", detail: "denied by the reviewer" }));
    expect(await answerPromise).toEqual({ block: true, reason: "Human denied." });

    expect(h.audit.find((event) => event.kind === "deny")).toEqual({
      kind: "deny",
      sessionId: SESSION_ID,
      toolCallId: "call-6a",
      toolName: "write",
      arguments: { path: "a.txt", content: "x" },
      reason: { code: "HUMAN_DENIED", detail: "denied by the reviewer" },
    });
  });

  it("shows classifier faults as the fixed approval error sentence", async () => {
    const { runStepChain } = await import("#approve-chain/runtime/run-step-chain");
    const binding = nodeBinding("builtin/classifier-approver", "post", null);
    const faultingBinding: NodeBinding = {
      ...binding,
      node: createBuiltinApprovalNode(binding.node.id, {
        evaluate: () => { throw new Error("Provider is not configured"); },
      }),
    };
    const h = await harness({
      modes: ["read-only"],
      nodes: [faultingBinding],

      runChain: input => runStepChain(input),
    });

    const answer = await h.extension.get(h.ctx).reviewBypass({
      toolCallId: "classifier-fault",
      targetToolName: "write",
      arguments: { path: "notes.txt", content: "safe" },
      reason: "save output",
      elevation: { tier: "host" },
    }, h.ctx as never);

    expect(answer).toEqual({ block: true, reason: "The approval check failed." });
  });
});

// ---------------------------------------------------------------------------
// §6 sandbox guard channel
// ---------------------------------------------------------------------------

describe("host sandbox guard channel (§6)", () => {
  it("leaves the bypass tool to its dedicated review channel", async () => {
    let guarded = 0;
    const h = await harness({
      sandbox: {
        guard: async () => {
          guarded += 1;
          return undefined;
        },
      },
    });

    expect(await h.toolCall("call-bypass", SANDBOX_BYPASS_TOOL_NAME, {})).toBeUndefined();
    expect(guarded).toBe(0);
    expect(h.chain.calls).toHaveLength(0);
  });

  it("routes the approval review through the injected sandbox guard", async () => {
    const seen: string[] = [];
    const h = await harness({
      sandbox: {
        guard: async (event, _ctx, review) => {
          seen.push(event.toolCallId);
          return review();
        },
      },
    });
    const call = h.toolCall("call-g");
    await waitFor(() => h.chain.calls.length === 1, "guard chain run");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-g", "allow", 1));
    expect(await call).toBeUndefined();
    expect(seen).toEqual(["call-g"]);
  });

  it("honours a sandbox guard block without running the approval chain", async () => {
    const h = await harness({
      sandbox: { guard: async () => ({ block: true, reason: "sandbox:unmanaged-tool" }) },
    });
    expect(await h.toolCall("call-h")).toEqual({ block: true, reason: expect.stringContaining("sandbox:unmanaged-tool") });
    expect(h.chain.calls).toHaveLength(0);
  });

  it("notifies the sandbox host about invalidation and configuration reloads", async () => {
    const invalidated: string[] = [];
    const changed: string[] = [];
    const h = await harness({
      sandbox: {
        guard: async (_event, _ctx, review) => review(),
        invalidate: (sessionId) => invalidated.push(sessionId),
        configurationChanged: (sessionId) => { changed.push(sessionId); },
      },
    });
    await h.fire("input", { type: "input", text: "switch task", source: "interactive" });
    await h.fire("resources_discover", { type: "resources_discover", cwd: CWD, reason: "reload" });
    expect(invalidated).toEqual([SESSION_ID]);
    expect(changed).toEqual([SESSION_ID]);
  });
});

// ---------------------------------------------------------------------------
// §7 session events
// ---------------------------------------------------------------------------

describe("host session events (§7)", () => {
  it("invalidates approval on user input and adds the mode reminder to the request", async () => {
    const h = await harness();
    h.memory.setManifest(manifestOf([
      { toolCallId: "call-7", command: "ls" }, { toolCallId: "call-late", command: "pwd" },
    ]));
    const first = h.toolCall("call-7", "bash", { command: "ls" });
    await waitFor(() => h.chain.calls.length === 1, "settle chain run");
    h.chain.resolve(chainResults(h.chain.calls[0]!.step.state, [
      { toolCallId: "call-7", decision: "allow" }, { toolCallId: "call-late", decision: "allow" },
    ], 1));
    expect(await first).toBeUndefined();

    await h.fire("input", { type: "input", text: "use the other file", source: "interactive" });
    h.memory.setManifest(undefined);
    let completed = false;
    const late = h.toolCall("call-late", "bash", { command: "pwd" }).then(result => { completed = true; return result; });
    await waitFor(() => completed || h.chain.calls.length === 2, "fresh review after user input");
    expect(h.chain.calls).toHaveLength(2);
    h.chain.resolve(chainResult(h.chain.calls[1]!.step.state, "call-late", "deny", 1, { code: "RULE_DENIED" }));
    expect(await late).toMatchObject({ block: true });
    await h.fire("turn_start", { type: "turn_start", turnIndex: 0 });
    expect(await h.fire("context_with_system", { type: "context_with_system", messages: [] }))
      .toMatchObject({ messages: [{ role: "system", content: expect.stringContaining("default mode") }] });
    expect(h.api.messages()).toHaveLength(0);
  });

  it("never sends a mode reminder for extension input", async () => {
    const h = await harness();
    await h.fire("input", { type: "input", text: "extension note", source: "extension" });
    expect(h.api.messages()).toHaveLength(0);
  });

  it("invalidates history on compaction and navigation, then publishes MCP changes", async () => {
    const h = await harness();
    await h.fire("session_compact", { type: "session_compact", compactionEntry: {}, fromExtension: false, reason: "manual", willRetry: false });
    await h.fire("session_tree", { type: "session_tree", newLeafId: "leaf-2", oldLeafId: null });
    await h.fire("mcp_servers_change", { type: "mcp_servers_change", servers: [] });
    const invalidations = h.audit.filter((event) => event.kind === "invalidate");
    expect(invalidations).toHaveLength(2);
    expect(h.publications.inputs).toHaveLength(2);
    expect(h.memory.revisions.navigation).toBeGreaterThan(1);
  });

  it("keeps an in-flight approval when MCP servers change", async () => {
    const h = await harness();
    const old = h.toolCall("old-call");
    await waitFor(() => h.chain.calls.length === 1, "old MCP-change batch");
    await h.fire("mcp_servers_change", { type: "mcp_servers_change", servers: [] });
    const next = h.toolCall("new-call");
    await waitFor(() => h.chain.calls.length === 2, "new MCP-change batch");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "old-call", "allow", 1));
    expect(await old).toBeUndefined();
    h.chain.resolve(chainResult(h.chain.calls[1]!.step.state, "new-call", "allow", 2));
    expect(await next).toBeUndefined();
  });

  it("disposes session resources and the current publication on shutdown", async () => {
    const h = await harness();
    await h.fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
    expect([...h.extension.values()]).toHaveLength(0);
    expect(h.publications.disposed).toEqual([1]);
  });
});

// ---------------------------------------------------------------------------
// §9 default human selector facts
// ---------------------------------------------------------------------------

describe("default human selector facts (§9)", () => {
  it("keeps a human-approved recursive deletion in the sandbox", async () => {
    const h = await harness({
      sandbox: { guard: async (_event, _ctx, review) => review({ ask: true }) },
      // The danger ask was escalated, and the human approval resolved it to a
      // final allow: the command runs inside the sandbox, never as host execution.
      runChain: async input => chainResult(input.step.state, input.step.state.calls[0]!.toolCallId,
        "allow", 1),
    });
    expect(await h.toolCall("delete-build", "bash", { command: "rm -rf build" })).toBeUndefined();
  });
  function request(escalation: boolean) {
    return {
      call: { toolCallId: "call-9", toolName: "write", arguments: { path: "a.txt", content: "secret" } } as never,
      summary: {
        toolCallId: "call-9",
        decision: escalation ? "escalate" : "ask",
        reasons: [{
          decision: escalation ? "escalate" : "ask",
          reason: escalation
            ? { code: "DANGER_DENIED", detail: "sandbox blocked the write" }
            : { code: "SENSITIVE_PATH_DENIED", detail: "write outside workspace" },
        }],
      } as never,
      state: {} as never,
      signal: new AbortController().signal,
    };
  }

  it("shows the escalation, tool and final arguments without rendering policy reasons", () => {
    const facts = humanPromptFacts(request(true));
    expect(facts.escalation).toBe(true);
    expect(facts.title).not.toContain("Sandbox denied: outside project.");
    expect(facts.title).toContain("write");
    expect(facts.title).toContain("a.txt");
  });

  it("does not disguise a normal request as an escalation", () => {
    const facts = humanPromptFacts(request(false));
    expect(facts.escalation).toBe(false);
    expect(facts.title.toLowerCase()).not.toContain("host execution");
    expect(facts.title.toLowerCase()).not.toContain("escalat");
  });
  it("shows the requested and resolved paths for a manually reviewed file call", () => {
    const requestedPath = "$TMPDIR/notes.txt";
    const resolvedPath = "C:/session/tmp/notes.txt";
    const facts = humanPromptFacts(Object.assign(request(false), {
      selectedFileTarget: { requestedPath, resolvedPath },
    }));
    expect(facts.targetPaths).toHaveLength(2);
    expect(facts.targetPaths[0]).toContain(requestedPath);
    expect(facts.targetPaths[1]).toContain(resolvedPath);
  });

  it("shows only the requested path when resolution leaves it unchanged", () => {
    const path = "C:/session/tmp/notes.txt";
    const facts = humanPromptFacts(Object.assign(request(false), {
      selectedFileTarget: { requestedPath: path, resolvedPath: path },
    }));
    expect(facts.targetPaths).toHaveLength(1);
    expect(facts.targetPaths[0]).toContain(path);
  });

  it("shows tool description, reason, actual file arguments, and the original path for elevation", () => {
    const requestedPath = "alias/result.txt";
    const actualPath = "C:/actual/result.txt";
    const requestWithElevation = Object.assign(request(true), {
      call: {
        toolCallId: "call-9",
        toolName: "write",
        arguments: { path: actualPath, content: "secret" },
        hostExecutionRequest: {
          reason: "write the requested output",
          elevation: { tier: "host" },
          toolDescription: "Write supplied text to a file.",
          originalArguments: { path: requestedPath, content: "secret" },
        },
      },
      selectedFileTarget: { requestedPath, resolvedPath: actualPath },
    });

    const facts = humanPromptFacts(requestWithElevation);
    expect(facts.title).toContain("Write supplied text to a file.");
    expect(facts.title).toContain("write the requested output");
    expect(facts.title).toContain(requestedPath);
    expect(facts.title).toContain(actualPath);
    expect(facts.title).toContain("Original arguments");
  });
});
// Spec-conformance fixes (retired generations, learning seam, audit, ordering)
// ---------------------------------------------------------------------------

describe("host spec-conformance fixes", () => {
  it("waits for execution drain before closing approval and starting the next turn", async () => {
    let release!: () => void;
    const h = await harness({ sandbox: {
      guard: async (_event, _ctx, review) => review(),
      drainSession: async () => { await new Promise<void>(resolve => { release ??= resolve; }); },
    } });
    await h.fire("turn_start", { type: "turn_start" });
    await h.fire("resources_discover", { type: "resources_discover", cwd: CWD, reason: "reload" });
    await h.fire("turn_end", { type: "turn_end", messageEntryId: "entry-1" });
    const next = h.fire("turn_start", { type: "turn_start" });
    await waitFor(() => release !== undefined, "execution drain");
    expect(h.publications.disposed).toEqual([]);
    expect(h.publications.inputs).toHaveLength(1);
    release();
    await next;
    expect(h.publications.disposed).toEqual([1]);
    expect(h.publications.inputs).toHaveLength(2);
  });

  it("audits accepted call decisions with the step identity", async () => {
    const h = await harness({
      runChain: null,
      nodes: [{ position: "user", priority: 1, node: createBuiltinApprovalNode("user/audit", {
        evaluate: () => ({ decisions: [{ toolCallId: "call-unit", decision: "allow" }] }),
      }) }],
    });
    expect(await h.toolCall("call-unit", "bash", { command: "unknown-command" })).toBeUndefined();
    const callAudit = h.audit.find((event) => event.kind === "call-change" &&
      event.changes.some((change) => change.nodeId === "user/audit"));
    expect(callAudit).toEqual(expect.objectContaining({
      sessionId: SESSION_ID,
      stepKey: "call:call-unit",
      changes: [
        expect.objectContaining({
          toolCallId: "call-unit",
          nodeId: "user/audit",
          revision: expect.any(Number),
          decision: "allow",
        }),
      ],
    }));
  });

  it("audits one deny line naming the tool, its arguments and the blocking reason", async () => {
    const h = await harness();
    const call = h.toolCall("call-denied", "bash", { command: "cat /etc/hosts" });
    await waitFor(() => h.chain.calls.length === 1, "deny chain run");
    h.chain.resolve(chainResult(
      h.chain.calls[0]!.step.state,
      "call-denied",
      "deny",
      1,
      { code: "SENSITIVE_PATH_DENIED", detail: "/etc/hosts" },
    ));

    expect(await call).toMatchObject({ block: true });
    expect(h.audit.find((event) => event.kind === "deny")).toEqual({
      kind: "deny",
      sessionId: SESSION_ID,
      toolCallId: "call-denied",
      toolName: "bash",
      arguments: { command: "cat /etc/hosts" },
      reason: { code: "SENSITIVE_PATH_DENIED", detail: "/etc/hosts" },
    });
  });

  it("warns at most once per session when the audit sink fails and keeps decisions", async () => {
    let notifications = 0;
    const h = await harness({
      uiNotify: () => {
        notifications += 1;
      },
      auditSink: {
        write: () => {
          throw new Error("audit log is read-only");
        },
      },
    });
    await h.fire("input", { type: "input", text: "first", source: "interactive" });
    await h.fire("input", { type: "input", text: "second", source: "interactive" });
    expect(notifications).toBe(1);

    const call = h.toolCall("call-audit");
    await waitFor(() => h.chain.calls.length === 1, "audit failure chain run");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-audit", "allow", 1));
    expect(await call).toBeUndefined();
  });

  it("invalidates prior results before an agent run without forcing a new publication", async () => {
    const h = await harness();
    h.memory.setManifest(manifestOf([
      { toolCallId: "call-agent", command: "ls" }, { toolCallId: "call-late", command: "pwd" },
    ]));
    const call = h.toolCall("call-agent", "bash", { command: "ls" });
    await waitFor(() => h.chain.calls.length === 1, "agent start chain run");
    h.chain.resolve(chainResults(h.chain.calls[0]!.step.state, [
      { toolCallId: "call-agent", decision: "allow" }, { toolCallId: "call-late", decision: "allow" },
    ], 1));
    expect(await call).toBeUndefined();

    await h.fire("before_agent_start", {
      type: "before_agent_start",
      systemPrompt: "",
      systemPromptOptions: {},
      messageType: "user",
      prompt: "next task",
    });
    h.memory.setManifest(undefined);
    let completed = false;
    const late = h.toolCall("call-late", "bash", { command: "pwd" }).then(result => { completed = true; return result; });
    await waitFor(() => completed || h.chain.calls.length === 2, "fresh review after agent start");
    expect(h.chain.calls).toHaveLength(2);
    h.chain.resolve(chainResult(h.chain.calls[1]!.step.state, "call-late", "deny", 1, { code: "RULE_DENIED" }));
    expect(await late).toMatchObject({ block: true });
    expect(h.publications.inputs).toHaveLength(1);
  });

  it("orders user nodes by priority before binding them into the decision node", () => {
    expect(orderPublishedNodes([
      nodeBinding("post-node", "post", null),
      nodeBinding("custom-b", "user", 2),
      nodeBinding("front-node", "front", null),
      nodeBinding("custom-a", "user", 1),
    ]).map((binding) => binding.node.id)).toEqual([
      "front-node",
      "custom-a",
      "custom-b",
      "post-node",
    ]);
  });

  it("assembles builtin front, user, session memory and published nodes", async () => {
    const h = await harness({
      nodes: [
        nodeBinding("post-node", "post", null),
        nodeBinding("custom-b", "user", 2),
        nodeBinding("front-node", "front", null),
        nodeBinding("custom-a", "user", 1),
      ],
    });
    const call = h.toolCall("call-order");
    await waitFor(() => h.chain.calls.length === 1, "ordered chain run");
    expect(h.chain.calls[0]?.nodes.map((binding) => binding.node.id)).toEqual([
      "builtin/structure-analysis",
      "builtin/policy",
      "custom-a",
      "custom-b",
      "builtin/session-memory",
      "front-node",
      "post-node",
      "builtin/human",
    ]);
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-order", "allow", 1));
    expect(await call).toBeUndefined();
  });

  it.each(["approve", "defer", "deny"] as const)("runs the auto reviewer before the human fallback for a Host request: %s", async verdict => {
    const { runStepChain } = await import("#approve-chain/runtime/run-step-chain");
    const { mapCallReview } = await import("#approve-chain/contracts");
    const events: string[] = [];
    const reviewer = nodeBinding("builtin/classifier-approver", "post", null);
    const human = nodeBinding("builtin/human", "post", null);
    const makeReview = (binding: NodeBinding, decision: "approve" | "deny" | "defer"): NodeBinding => ({ ...binding,
      node: createBuiltinApprovalNode(binding.node.id, { evaluate: async step => {
        if (!step.state.calls.some(call =>
          (call.decision === "ask" || call.decision === "escalate") && call.review === undefined)) return { decisions: [] };
        events.push(binding.node.id);
        const reviewInput = decision === "deny"
          ? { toolCallId: step.state.calls[0]!.toolCallId, decision, reason: { code: "HUMAN_DENIED" as const, detail: "safe exact Host call" } }
          : { toolCallId: step.state.calls[0]!.toolCallId, decision };
        const mapped = mapCallReview(step.state, { id: binding.node.id, priority: null }, reviewInput);
        if (!mapped.ok) throw Error(mapped.reason);
        return mapped.submission.result;
      } }),
    });
    const h = await harness({ modes: ["auto-review"], nodes: [makeReview(reviewer, verdict)],
      humanUI: { select() {
        events.push(human.node.id);
        return "deny";
      } },

      runChain: input => runStepChain(input),
    });
    const answer = await h.extension.get(h.ctx).reviewBypass({ toolCallId: "auto-host", targetToolName: "write",
      arguments: { path: "notes.txt", content: "safe" }, reason: "save output",
      elevation: { tier: "host" },
    }, h.ctx as never);
    if (verdict === "approve") expect(answer).toBeUndefined();
    else expect(answer).toMatchObject({ block: true });
    expect(events).toEqual(verdict === "defer" ? [reviewer.node.id, human.node.id] : [reviewer.node.id]);
  });

  it("does not reject calls when the host tool registry cannot be read", async () => {
    const h = await harness({ toolRegistryFailure: true });
    const call = h.toolCall("call-registry");
    await waitFor(() => h.chain.calls.length === 1, "registry-failure chain run");
    h.chain.resolve(chainResult(h.chain.calls[0]!.step.state, "call-registry", "allow", 1));
    expect(await call).toBeUndefined();
  });
});



// ---------------------------------------------------------------------------
// Ask decisions remembered for the session (design §5.6)
// ---------------------------------------------------------------------------

describe("session-scoped ask decisions (§5.6)", () => {
  beforeEach(() => vi.stubEnv("LC_ALL", "zh-CN"));
  afterEach(() => vi.unstubAllEnvs());
  const DOWN = "\u001b[B";
  const ENTER = "\r";
  const ESCAPE = "\u001b";
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text };
  const keybindings = {
    matches: (data: string, action: string) =>
      (action === "tui.select.down" && data === DOWN) ||
      (action === "tui.select.confirm" && data === ENTER) ||
      (action === "tui.select.cancel" && data === ESCAPE),
  };

  /** One prompt driver: each captured component is settled by the caller. */
  function promptDriver(ctx: ExtensionContext, themeValue: unknown = theme) {
    const pending: { readonly input: (data: string) => void; readonly render: (width: number) => string[]; readonly mouse: (event: import("@earendil-works/pi-tui").TuiMouseEvent) => unknown }[] = [];
    (ctx.ui as unknown as { custom: unknown }).custom = async (factory: unknown) => {
      const create = factory as (
        tui: unknown,
        themeValue: unknown,
        bindings: unknown,
        done: (value: unknown) => void,
      ) => { handleInput(data: string): void; render(width: number): string[]; handleMouse(event: import("@earendil-works/pi-tui").TuiMouseEvent): unknown };
      return new Promise((resolve) => {
        const component = create({ setClearOnShrink: () => undefined }, themeValue, keybindings, resolve);
        pending.push({ input: (data) => component.handleInput(data), render: (width) => component.render(width), mouse: (event) => component.handleMouse(event) });
      });
    };
    return {
      pending,
      /** Select one option by its position, requiring an explicit move first. */
      async choose(index: number): Promise<void> {
        await waitFor(() => pending.length > 0, "human prompt");
        const prompt = pending.shift()!;
        for (let step = 0; step <= index; step += 1) prompt.input(DOWN);
        prompt.input(ENTER);
      },
      async cancel(): Promise<void> {
        await waitFor(() => pending.length > 0, "human prompt");
        pending.shift()!.input(ESCAPE);
      },
    };
  }

  async function rememberedReview(input: RunStepChainInput, decision: "ask" | "allow" = "ask") {
    const binding = input.nodes.find(item => item.node.id === "builtin/session-memory");
    if (binding === undefined) return undefined;
    const state = chainState(input.step.state,
      input.step.state.calls.map(call => ({ toolCallId: call.toolCallId, decision }))) as import("#approve-chain/contracts").StepState;
    const result = await binding.node.evaluate({ ...state, state,
      node: { id: binding.node.id, position: binding.position, priority: binding.priority },
      signal: input.step.signal ?? new AbortController().signal }, { log: () => undefined });
    return result.reviews?.[0];
  }

  function approvalChain(calls: StepInput[], reason?: Reason): RunChainPort {
    return async (input) => {
      calls.push(input.step.state);
      const call = input.step.state.calls[0]!;
      // The chain receives a scoped review result; the stub publishes its final outcome.
      const review = await rememberedReview(input);
      if (review !== undefined) {
        return chainResult(input.step.state, call.toolCallId,
          review.decision === "approve" ? "allow" : "deny", 1, review.reason);
      }
      const human = input.nodes.find(binding => binding.node instanceof HumanApprovalNode)?.node;
      if (!(human instanceof HumanApprovalNode)) throw new Error("Human reviewer missing");
      const response = await human.review({

        call: {
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          arguments: call.arguments,
          ...(call.hostExecutionRequest === undefined ? {} : { hostExecutionRequest: call.hostExecutionRequest }),
        } as never,
        summary: {
          toolCallId: call.toolCallId,
          // A host-execution request and a danger escalation both stay
          // escalated until a reviewer resolves them.
          decision: call.hostExecutionRequest === undefined && reason === undefined ? "ask" : "escalate",
          reasons: reason === undefined ? [] : [{ decision: "ask", reason }],
        } as never,
        state: {} as never,
        signal: input.step.signal ?? new AbortController().signal,
      });
      // An approval resolves a pending ask or escalation to a final allow; a
      // host-execution request travels on the call, not on the decision.
      const decision = response.decision === "approve" ? "allow" as const : "deny" as const;
      return chainResult(input.step.state, call.toolCallId, decision, 1);
    };
  }

  async function askHarness() {
    const chains: StepInput[] = [];
    const h = await harness({
      sandbox: { guard: async (_event, _ctx, review) => review({ ask: true }) },
      runChain: approvalChain(chains),
    });
    return { h, chains, driver: promptDriver(h.ctx) };
  }

  it.each([
    ["different", "$TMPDIR/notes.txt", "C:/session/tmp/notes.txt", 2],
    ["same", "C:/session/tmp/notes.txt", "C:/session/tmp/notes.txt", 1],
  ] as const)("renders the %s requested and resolved path once each", async (_label, requestedPath, resolvedPath, expectedLines) => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme(undefined, false);
    const h = await harness({
      sandbox: { guard: async (_event, _ctx, review) => review({ ask: true, requestedPath, resolvedPath }) },
      runChain: approvalChain([]),
    });
    const driver = promptDriver(h.ctx);
    const call = h.toolCall("path-prompt", "bash", { command: "ls", path: requestedPath });
    await waitFor(() => driver.pending.length > 0, "file approval prompt");
    const pathLines = driver.pending[0]!.render(100).join("\n").split("\n")
      .filter(line => line.startsWith("原始路径") || line.startsWith("实际路径") || line.startsWith("路径  "));

    expect(pathLines).toHaveLength(expectedLines);
    await driver.cancel();
    await call;
  });

  it("derives the remembered path scope from the selected target while retaining original arguments", async () => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme(undefined, false);
    const normalizer = new PathNormalizer(pathFlavorForPlatform(process.platform), CWD);
    const target = vi.spyOn(normalizer, "nativeToolPath");
    const select = vi.fn(() => "approve" as const);
    const h = await harness({
      sandbox: { guard: async (_event, _ctx, review) => review({ ask: true, requestedPath: "$TMPDIR/note.txt", resolvedPath: "C:/session/tmp/note.txt" }) },
      runChain: approvalChain([]),
      pathSession: { normalizer, workspaceDir: fakeSessionPaths().workspaceDir, sessionRules: { set: vi.fn() } },
      humanUI: { select },
    });
    await h.toolCall("path-session-scope", "write", { path: "$TMPDIR/note.txt", content: "note" });
    expect(target).toHaveBeenCalledWith("write", "C:/session/tmp/note.txt");
    expect(select).toHaveBeenCalledWith(expect.objectContaining({
      call: expect.objectContaining({ arguments: { path: "$TMPDIR/note.txt", content: "note" } }),
      selectedFileTarget: expect.objectContaining({ resolvedPath: "C:/session/tmp/note.txt" }),
    }));
  });

  it.each(["zh", "en"])("shows external deletion correctly and restores the %s title color", async language => {
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme(undefined, false);
    vi.stubEnv("LC_ALL", language === "zh" ? "zh-CN" : "en-US");
    const h = await harness({
      tools: [{ name: "powershell" }],
      sandbox: { guard: async (_event, _ctx, review) => review({ ask: true }) },
      runChain: approvalChain([], { code: "DANGER_DENIED", detail: "external-delete-needs-approval" }),
    });
    const colors: Record<string, string> = { accent: "\u001b[34m", warning: "\u001b[33m" };
    const styledTheme = { ...theme,
      fg: (color: string, value: string) => (colors[color] ?? "") + value + "\u001b[39m",
      getFgAnsi: (color: string) => colors[color] ?? "",
    };
    const driver = promptDriver(h.ctx, styledTheme);
    const call = h.toolCall("delete-external", "powershell", { command: "Remove-Item -LiteralPath E:\\outside\\file.txt" });
    await waitFor(() => driver.pending.length > 0, "deletion prompt");
    const output = driver.pending[0]!.render(100).join("\n");
    const plain = output.replace(/\u001b\[[0-9;]*m/g, "");
    expect(plain).not.toContain("Danger denied.");
    expect(plain).not.toContain(language === "zh" ? "写入目标" : "The write target");
    expect(output).toContain(language === "zh"
      ? "普通审批不能授予宿主权限"
      : "An ordinary approval cannot run this call with Host permissions");
    await driver.cancel();
    await call;
  });

  it("shows the requested Host tier, target path and sandbox boundary", async () => {
    vi.stubEnv("LC_ALL", "en-US");
    const { h, driver } = await askHarness();
    const review = h.extension.get(h.ctx).reviewBypass({
      toolCallId: "explicit-host-review",
      targetToolName: "write",
      arguments: { path: "/tmp/external.txt", content: "approved" },
      reason: "write the requested output",
      elevation: { tier: "host" },
    }, h.ctx as never);
    await waitFor(() => driver.pending.length > 0, "explicit Host review prompt");
    const output = driver.pending[0]!.render(100).join("\n").replace(/\u001b\[[0-9;]*m/g, "");

    expect(output).toContain("elevation host");
    expect(output).toContain("outside the OS sandbox");
    expect(output).toContain("Path  /tmp/external.txt");
    expect(output).not.toContain("❯");
    driver.pending[0]!.input("j");
    expect(driver.pending[0]!.render(40).join("\n")).toContain("❯");
    await driver.cancel();
    expect(await review).toMatchObject({ block: true });
  });


  it("reuses a session allow for the same tool and arguments without prompting", async () => {
    const { h, chains, driver } = await askHarness();
    const first = h.toolCall("call-a", "bash", { command: "ls" });
    // Option 2 in the default prompt is "Allow for this session".
    await driver.choose(2);
    expect(await first).toBeUndefined();
    expect(chains).toHaveLength(1);

    const second = h.toolCall("call-b", "bash", { command: "ls" });
    expect(await second).toBeUndefined();
    // The remembered allow reaches the chain as a grant link.
    expect(chains).toHaveLength(2);
    expect(driver.pending).toHaveLength(0);
    expect(h.audit).toEqual(expect.arrayContaining([expect.objectContaining({
      kind: "session-decision",
      toolCallId: "call-b",
      toolName: "bash",
      decision: "allow",
    })]));
  });

  it("asks again when the arguments change", async () => {
    const { h, chains, driver } = await askHarness();
    const first = h.toolCall("call-a", "bash", { command: "ls" });
    await driver.choose(2);
    await first;

    const second = h.toolCall("call-b", "bash", { command: "pwd" });
    await driver.choose(0); // Approve once, not for the session.
    await second;
    expect(chains).toHaveLength(2);

    // A one-time approval is not remembered.
    const third = h.toolCall("call-c", "bash", { command: "pwd" });
    await driver.choose(0);
    await third;
    expect(chains).toHaveLength(3);
  });

  it("reuses a session command family after restarting the runtime", async () => {
    const { h, chains, driver } = await askHarness();
    const first = h.toolCall("call-a", "bash", { command: "git status" });
    await driver.choose(2);
    expect(await first).toBeUndefined();
    expect(chains).toHaveLength(1);

    expect(await h.extension.get(h.ctx).reload()).toBe(true);
    const second = h.toolCall("call-b", "bash", { command: "git status --short" });
    expect(await second).toBeUndefined();
    // The family grant is a chain link: the second call enters the chain.
    expect(chains).toHaveLength(2);
    expect(driver.pending).toHaveLength(0);
  });

  it("asks again when any unit of a chain falls outside the remembered family", async () => {
    const { h, chains, driver } = await askHarness();
    const first = h.toolCall("call-a", "bash", { command: "git status" });
    await driver.choose(2);
    await first;

    const second = h.toolCall("call-b", "bash", { command: "git status && git log" });
    await driver.choose(0);
    await second;
    expect(chains).toHaveLength(2);
  });

  it("retires a remembered family after a session deny", async () => {
    const { h, chains, driver } = await askHarness();
    const first = h.toolCall("call-a", "bash", { command: "git status" });
    await driver.choose(2);
    await first;

    // A chain with one uncovered unit still prompts; denying it for the
    // session also retires the family grant the covered unit rode on.
    const denied = h.toolCall("call-b", "bash", { command: "git status && git log" });
    await driver.choose(3); // Deny for this session.
    expect(await denied).toEqual({ block: true, reason: "Unknown reason denied." });
    expect(chains).toHaveLength(2);

    const variant = h.toolCall("call-c", "bash", { command: "git status --short" });
    await driver.choose(0);
    await variant;
    expect(chains).toHaveLength(3);
  });

  it("remembers a session deny and blocks later identical calls without prompting", async () => {
    // A shell call keeps the exact `tool name + arguments` memory; a path tool
    // remembers its path scope instead (see the path-session tests).
    const { h, chains, driver } = await askHarness();
    const first = h.toolCall("call-a", "bash", { command: "./deploy.sh" });
    // Options: 0 approve once, 1 deny, 2 allow session, 3 deny session.
    await driver.choose(3);
    expect(await first).toEqual({ block: true, reason: "Unknown reason denied." });

    const second = h.toolCall("call-b", "bash", { command: "./deploy.sh" });
    // The remembered deny is a chain restriction now, so the block carries its
    // chain reason instead of the old host short-circuit reason.
    expect(await second).toEqual({ block: true, reason: "Human denied." });
    expect(chains).toHaveLength(2);
    expect(driver.pending).toHaveLength(0);
  });

  it("checks a remembered deny when the current mode would otherwise allow the sandbox call", async () => {
    const chains: StepInput[] = [];
    let ask = true;
    const askChain = approvalChain(chains);
    const h = await harness({
      sandbox: { guard: async (_event, _ctx, review) => review(ask ? { ask: true } : undefined) },
      runChain: async input => {
        const call = input.step.state.calls[0]!;
        if (call.toolCallId === "call-a") return askChain(input);
        chains.push(input.step.state);
        const review = await rememberedReview(input, "allow");
        return chainResult(
          input.step.state,
          call.toolCallId,
          review?.decision === "deny" ? "deny" : "allow",
          1,
          review?.reason,
        );
      },
    });
    const driver = promptDriver(h.ctx);

    const first = h.toolCall("call-a", "bash", { command: "cd sub" });
    await driver.choose(3);
    expect(await first).toMatchObject({ block: true });

    ask = false;
    const second = h.toolCall("call-b", "bash", { command: "cd sub" });
    expect(await second).toEqual({ block: true, reason: "Human denied." });
    expect(driver.pending).toHaveLength(0);
    expect(chains).toHaveLength(2);
  });

  it("does not carry a decision into another session", async () => {
    const { h, driver } = await askHarness();
    const first = h.toolCall("call-a", "bash", { command: "ls" });
    await driver.choose(2);
    await first;

    const other = makeContext({ id: "session-2" });
    const otherDriver = promptDriver(other);
    const fireOn = async (payload: unknown): Promise<unknown> => {
      let result: unknown;
      for (const handler of h.api.handlers("tool_call")) result = await handler(payload, other);
      return result;
    };
    const pending = fireOn({
      type: "tool_call",
      toolCallId: "call-other",
      toolName: "bash",
      input: { command: "ls" },
    });
    await waitFor(() => otherDriver.pending.length > 0, "prompt in the second session");
    otherDriver.pending.shift()!.input(ESCAPE);
    expect(await pending).toEqual({ block: true, reason: "Unknown reason denied." });
  });
});
