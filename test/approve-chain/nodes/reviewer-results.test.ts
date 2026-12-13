import { describe, expect, it } from "vitest";
import type {
  Api,
  AssistantMessage,
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierResult,
  Context,
  Model,
} from "@earendil-works/pi-ai";
import {
  applyNodeResult,
  captureStep,
  prepareStep,
  readyCallResults,
  type NodeResult,
} from "#approve-chain/contracts";
import type {
  ContextSelection,
  ReviewRevisions,
  ReviewView,
  ReviewerContextStore,
  ReviewerSessionFacts,
} from "#approve-chain/services/context/types";
import {
  CLASSIFIER_APPROVER_NODE_ID,
  createClassifierApproverNode,
} from "#approve-chain/nodes/classifier-approver/node";
import type { DecisionClassifierProfile } from "#approve-chain/nodes/classifier-approver/model";
import type { DecisionNodeEvent } from "#approve-chain/nodes/classifier-approver/types";
import { LLM_APPROVER_NODE_ID, createLlmApproverNode } from "#approve-chain/nodes/llm-approver/node";
import { parseBatchVerdicts } from "#approve-chain/nodes/llm-approver/protocol";
import { measureRequestTokens } from "#approve-chain/services/context/budget";
import { estimateTextTokens } from "#approve-chain/services/context/budget";
import { renderQuestion } from "@earendil-works/pi-ai/api/llama-cpp-classify";
import { REVIEW_PROMPT } from "#approve-chain/nodes/review-prompt";
import finalPrompt from "../../../evaluation/jev-ab/final-zh.json";
import { createReviewerContextStore } from "#approve-chain/services/context/store";
import type { LlmNodeEvent, LlmReviewerProfile } from "#approve-chain/nodes/llm-approver/types";
import type { StepContext } from "#approve-chain/runtime/run-step-chain";
import type { ToolElevationRequest } from "#approve-chain/contracts/elevation";

const CALL_ID = "review-call";
const UNIT_ID = "review-unit";
const OWNER = "review-owner";
const POLICY = "builtin/policy";
const LLM_APPROVER = LLM_APPROVER_NODE_ID;
const CLASSIFIER_APPROVER = CLASSIFIER_APPROVER_NODE_ID;

const view: ReviewView = {
  owner: OWNER,
  sessionId: "review-session",
  historyVersion: 1,
  captureSeq: 1,
  leafId: "review-leaf",
  branchRootId: "review-root",
  transcript: [],
  authorization: [],
  degraded: false,
};

const revisions: ReviewRevisions = {
  owner: 1,
  navigation: 1,
  authorization: 1,
  projectRules: 1,
  intent: 1,
};

const facts: ReviewerSessionFacts = { view, revisions, mode: "auto-review" };

const HOST_ELEVATION: ToolElevationRequest = {
  reason: "write outside the project",
  elevation: { tier: "host" },
  toolDescription: "Write the supplied file content.",
  originalArguments: { path: "/tmp/report.txt", content: "data" },
};

function contextStore(): ReviewerContextStore {
  const selection: ContextSelection = {
    owner: OWNER,
    mode: "full",
    update: "full",
    estimatedTokens: 0,
    trimmed: false,
    historyOmitted: false,
    authorizationOmitted: false,
    historyVersion: view.historyVersion,
    captureSeq: view.captureSeq,
    authorization: [],
    evidence: [],
  };
  return {
    disposed: false,
    begin: () => ({ ok: true, selection }),
    dispose: () => undefined,
  };
}

function withAuthorization(selection: ContextSelection, authorization: ContextSelection["authorization"]): ContextSelection {
  return { ...selection, authorization, evidence: [...selection.evidence, ...authorization.map(entry => ({
    id: `auth:${entry.sourceEntryId}`, source: "user" as const, sourceEntryId: entry.sourceEntryId, text: entry.text,
  }))] };
}

interface PendingStepOptions {
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly arguments?: Record<string, unknown>;
  readonly decision?: "ask" | "escalate";
  /** Analysis units of the call; they never carry a decision of their own. */
  readonly units?: readonly { readonly unitId: string; readonly reason: string }[];
  readonly hostExecutionRequest?: ToolElevationRequest;
}

/** Capture one call, attach its units and write the call-level ask/escalate. */
function pendingStep(nodeId: string, options: PendingStepOptions = {}): StepContext {
  const toolCallId = options.toolCallId ?? CALL_ID;
  const args = options.arguments ?? { path: "report.txt", content: "data" };
  const captured = captureStep({
    stepKey: "review-step",
    sessionId: view.sessionId,
    sourceEntryId: "review-entry",
    manifestRevision: 1,
    complete: true,
    directCalls: [{
      toolCallId,
      toolName: options.toolName ?? "write",
      arguments: args,

      ...(options.hostExecutionRequest === undefined
        ? {}
        : { hostExecutionRequest: options.hostExecutionRequest }),
    }],
  });
  if (!captured.ok) throw new Error(captured.reason);
  const units = options.units ?? [{ unitId: UNIT_ID, reason: "test-rule-ask" }];
  const prepared = prepareStep(captured.capture, units.map((unit) => ({
    toolCallId,
    unitId: unit.unitId,

    reason: unit.reason,
  })));
  if (!prepared.ok) throw new Error(prepared.reason);
  const asked = applyNodeResult(prepared.state, {
    node: { id: POLICY, priority: null },
    evaluatedRevision: prepared.state.revision,
    result: {
      decisions: [{
        toolCallId,
        decision: options.decision ?? "ask",
        reason: { code: "RULE_DENIED", detail: "global write rule" },
      }],
    },
  });
  if (!asked.ok) throw new Error(asked.reason);
  return {
    capture: captured.capture,
    state: asked.state,
    node: { id: nodeId, position: "post", priority: null },
    signal: new AbortController().signal,
    deadlineAt: null,
  };
}

/** One pending step with many unreviewed calls, for the batch-request test. */
function bulkPendingStep(nodeId: string, count: number): { step: StepContext; callIds: string[] } {
  const directCalls = Array.from({ length: count }, (_, index) => {
    const args = { path: `file-${index}`, content: "x" };
    return {
      toolCallId: `call-${index}`,
      toolName: "write",
      arguments: args,

    };
  });
  const captured = captureStep({
    stepKey: "large-review",
    sessionId: view.sessionId,
    sourceEntryId: "entry",
    manifestRevision: 1,
    complete: true,
    directCalls,
  });
  if (!captured.ok) throw new Error(captured.reason);
  const prepared = prepareStep(captured.capture, captured.capture.directCalls.map((call) => ({
    toolCallId: call.toolCallId,
    unitId: `${call.toolCallId}-unit`,

    reason: "pending",
  })));
  if (!prepared.ok) throw new Error(prepared.reason);
  const asked = applyNodeResult(prepared.state, {
    node: { id: POLICY, priority: null },
    evaluatedRevision: prepared.state.revision,
    result: {
      decisions: captured.capture.directCalls.map((call) => ({
        toolCallId: call.toolCallId,
        decision: "ask" as const,
        reason: { code: "RULE_DENIED" as const, detail: "batch rule" },
      })),
    },
  });
  if (!asked.ok) throw new Error(asked.reason);
  return {
    step: {
      capture: captured.capture,
      state: asked.state,
      node: { id: nodeId, position: "post", priority: null },
      signal: new AbortController().signal,
      deadlineAt: null,
    },
    callIds: captured.capture.directCalls.map(call => call.toolCallId),
  };
}

const classifier: ClassifierModel<ClassifierApi> = {
  id: "review-classifier",
  name: "Review classifier",
  type: "classifier",
  api: "typesafe-system-one",
  provider: "typesafe",
  baseUrl: "https://classifier.example.test",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32_768,
};

const decisionProfile: DecisionClassifierProfile = {
  kind: "pi-classifier",
  model: classifier,
  timeoutMs: 1_000,
  contextBudgetTokens: 8_192,
  allowConfidenceThreshold: 0.8,
  denyConfidenceThreshold: 0.8,
};

const llmProfile: LlmReviewerProfile = {
  provider: "anthropic",
  modelId: "review-model",
  contextWindowTokens: 32_768,
  maxOutputTokens: 1_024,
  outputTokens: 1_024,

  rubric: "Review the pending call.",
  guidance: [],
  framingMarginTokens: 0,
};

const llmModel: Model<Api> = {
  id: "review-model",
  name: "Review model",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://review.example.test",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 32_768,
  maxTokens: 1_024,
};

function nodeHost() {
  return { log: () => undefined };
}

function llmReply(results: readonly { toolCallId: string; verdict: string; reason?: string }[]): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: JSON.stringify({ results }) }],
    api: llmModel.api,
    provider: llmModel.provider,
    model: llmModel.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
  } as AssistantMessage;
}

function classifierReply(choice: "approve" | "deny" | "defer", confidence = 1): ClassifierResult {
  return {
    api: classifier.api,
    provider: classifier.provider,
    model: classifier.id,
    answers: {
      v_c0: { type: "choice", choice, confidence, probabilities: { [choice]: confidence } },
      r_c0: { type: "choice", choice: choice === "deny" ? "unauthorized" : "none", confidence: 1, probabilities: {} },
    },
    stopReason: "stop",
    timestamp: 1,
  };
}

describe("classifier reviewer failures", () => {
  function failureResult(overrides: Partial<ClassifierResult> = {}): ClassifierResult {
    return {
      api: classifier.api,
      provider: classifier.provider,
      model: classifier.id,
      answers: {},
      stopReason: "error",
      timestamp: 1,
      ...overrides,
    };
  }

  function classifierNode(classify: () => Promise<ClassifierResult>) {
    return createClassifierApproverNode({
      context: contextStore(),
      contextAcquisition: "decision",
      resolveSession: () => facts,
      resolveProfile: () => decisionProfile,
      classify,
      verifyFacts: () => true,
    });
  }

  it("names the failure Pi reports on the classifier result", async () => {
    const node = classifierNode(async () => failureResult({
      errorMessage: "Provider is not configured: opencode",
    }));
    await expect(node.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost()))
      .rejects.toThrow("classifier-call-failed: Provider is not configured: opencode");
    node.dispose();
  });

  it("names a classifier that throws instead of returning a result", async () => {
    const node = classifierNode(async () => {
      throw new Error("classifier transport closed");
    });
    await expect(node.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost()))
      .rejects.toThrow("classifier-call-failed: classifier transport closed");
    node.dispose();
  });

  it("keeps the bare code when the result carries no message", async () => {
    const node = classifierNode(async () => failureResult());
    await expect(node.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost()))
      .rejects.toThrow("classifier-call-failed");
    node.dispose();
  });

  it("clips a long or multi-line failure detail", async () => {
    const node = classifierNode(async () => failureResult({
      errorMessage: `first line\n${"x".repeat(600)}`,
    }));
    let failure: unknown;
    try {
      await node.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost());
    } catch (error) {
      failure = error;
    }
    node.dispose();
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message.startsWith("classifier-call-failed: first line xxx")).toBe(true);
    expect(message).not.toContain("\n");
    expect(message.endsWith("...")).toBe(true);
  });
});

describe("model reviewer nodes at call granularity", () => {
  it("records LLM context usage and preserves its specific denial reason", async () => {
    const events: LlmNodeEvent[] = [];
    const node = createLlmApproverNode({ context: contextStore(), resolveSession: () => facts,
      resolveProfile: () => llmProfile, resolveModel: () => llmModel, verifyFacts: () => true,
      complete: async () => llmReply([{ toolCallId: CALL_ID, verdict: "deny", reason: "The target was not authorized." }]),
      onEvent: event => events.push(event) });
    try {
      const result = await node.evaluate(pendingStep(LLM_APPROVER), nodeHost());
      expect(result.reviews).toMatchObject([{ decision: "deny", reason: {
        code: "AUTO_REVIEW_DENIED", detail: "The target was not authorized.",
      } }]);
      expect(events).toContainEqual(expect.objectContaining({ kind: "llm-context", pendingCalls: 1,
        contextUpdate: "full", trimmed: false, inputTokens: expect.any(Number) }));
      expect(events).toContainEqual(expect.objectContaining({ kind: "llm-verdict", verdict: "deny",
        reason: "The target was not authorized." }));
    } finally { node.dispose(); }
  });

  it("uses the separately versioned final Chinese rubric", () => {
    expect(REVIEW_PROMPT).toBe(finalPrompt.rubric);
    expect(REVIEW_PROMPT).not.toContain("助手自选脚本若有对应的成功完整读取且内容是常规本地操作，无需用户再点名。");
  });

  it.each([
    { answers: { verdict: { type: "choice", choice: "approve", confidence: 1, probabilities: {} } }, error: "invalid-classifier-answer-ids" },
    { answers: { v_c0: { type: "choice", choice: "approve", confidence: 1, probabilities: {} },
      r_wrong: { type: "choice", choice: "none", confidence: 1, probabilities: {} } }, error: "invalid-classifier-answer-ids" },
    { answers: { v_c0: { type: "choice", choice: "deny", confidence: 1, probabilities: {} },
      r_c0: { type: "choice", choice: "scope", confidence: 1, probabilities: {} } }, error: "unrecognized-reason" },
  ])("rejects an old, incomplete or invalid classifier answer", async ({ answers, error }) => {
    const node = createClassifierApproverNode({ context: contextStore(), resolveSession: () => facts,
      resolveProfile: () => decisionProfile, verifyFacts: () => true,
      classify: async () => ({ ...classifierReply("approve"), answers: answers as unknown as ClassifierResult["answers"] }) });
    try { await expect(node.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost())).rejects.toThrow(error); }
    finally { node.dispose(); }
  });

  it("keeps a deny verdict when the reason says none and records the conflict", async () => {
    const events: DecisionNodeEvent[] = [];
    const node = createClassifierApproverNode({ context: contextStore(), resolveSession: () => facts,
      resolveProfile: () => decisionProfile, verifyFacts: () => true, onEvent: event => events.push(event),
      classify: async () => ({ ...classifierReply("deny"), answers: {
        v_c0: { type: "choice", choice: "deny", confidence: 1, probabilities: {} },
        r_c0: { type: "choice", choice: "none", confidence: 0.8, probabilities: {} },
      } }) });
    try {
      const result = await node.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost());
      expect(result.reviews).toMatchObject([{ decision: "deny", reason: { code: "AUTO_REVIEW_DENIED",
        detail: expect.stringContaining("Reason: OTHER") } }]);
      expect(events).toContainEqual(expect.objectContaining({ kind: "decision-verdict", reason: "none",
        reasonConfidence: 0.8, reasonConflict: true, verdict: "deny" }));
    } finally { node.dispose(); }
  });

  it("sends one classifier request with two questions for each pending call", async () => {
    const { step, callIds } = bulkPendingStep(CLASSIFIER_APPROVER, 3);
    let requests = 0;
    let sent: ClassifierContext | undefined;
    const node = createClassifierApproverNode({ context: contextStore(), resolveSession: () => facts,
      resolveProfile: () => decisionProfile, verifyFacts: () => true,
      classify: async (_model, request) => {
        requests += 1;
        sent = request;
        return { ...classifierReply("approve"), answers: {
          v_c0: { type: "choice", choice: "approve", confidence: 0.99, probabilities: {} },
          r_c0: { type: "choice", choice: "none", confidence: 1, probabilities: {} },
          v_c1: { type: "choice", choice: "deny", confidence: 0.95, probabilities: {} },
          r_c1: { type: "choice", choice: "inspection", confidence: 0.92, probabilities: {} },
          v_c2: { type: "choice", choice: "defer", confidence: 0.9, probabilities: {} },
          r_c2: { type: "choice", choice: "none", confidence: 1, probabilities: {} },
        } };
      } });
    try {
      const result = await node.evaluate(step, nodeHost());
      expect(requests).toBe(1);
      expect(Object.keys(sent!.questions)).toEqual(["v_c0", "r_c0", "v_c1", "r_c1", "v_c2", "r_c2"]);
      expect((sent!.state.pendingCalls as unknown as { id: string; toolCallId: string }[])
        .map(item => [item.id, item.toolCallId])).toEqual(callIds.map((id, index) => [`c${index}`, id]));
      expect(result.reviews).toMatchObject([
        { toolCallId: callIds[0], decision: "approve" },
        { toolCallId: callIds[1], decision: "deny", reason: { detail: expect.stringContaining("INSPECTION_REQUIRED") } },
      ]);
    } finally { node.dispose(); }
  });

  it("accounts for System One shared state separately from the whole multi-question request", async () => {
    const { step } = bulkPendingStep(CLASSIFIER_APPROVER, 80);
    const events: DecisionNodeEvent[] = [];
    let sent: ClassifierContext | undefined;
    const node = createClassifierApproverNode({ context: contextStore(), resolveSession: () => facts,
      resolveProfile: () => ({ ...decisionProfile, contextBudgetTokens: 20_000 }), verifyFacts: () => true,
      onEvent: event => events.push(event), classify: async (_model, request) => {
        sent = request;
        return { ...classifierReply("approve"), answers: Object.fromEntries(Object.keys(request.questions).map(id => [id, {
          type: "choice" as const, choice: id.startsWith("v_") ? "approve" : "none", confidence: 1, probabilities: {},
        }])) };
      } });
    try {
      const result = await node.evaluate(step, nodeHost());
      expect(result.reviews).toHaveLength(80);
      const metrics = events.find(event => event.kind === "decision" && event.outcome === "sent");
      expect(metrics).toMatchObject({ pendingCalls: 80, requests: 1 });
      if (metrics?.kind !== "decision") throw new Error("missing request metrics");
      expect(metrics.windowTokens).toBeLessThanOrEqual(20_000);
      expect(measureRequestTokens(sent)).toBeGreaterThan(20_000);
    } finally { node.dispose(); }
  });

  it("budgets the repeated state and all questions used by the llama.cpp provider", async () => {
    const { step } = bulkPendingStep(CLASSIFIER_APPROVER, 3);
    const events: DecisionNodeEvent[] = [];
    let sent: ClassifierContext | undefined;
    const node = createClassifierApproverNode({ context: contextStore(), resolveSession: () => facts,
      resolveProfile: () => ({ ...decisionProfile, model: { ...classifier, api: "llama-cpp-classify" } }),
      rubric: "规则".repeat(100), verifyFacts: () => true, onEvent: event => events.push(event),
      classify: async (_model, request) => {
        sent = request;
        return { ...classifierReply("approve"), answers: Object.fromEntries(Object.keys(request.questions).map(id => [id, {
          type: "choice" as const, choice: id.startsWith("v_") ? "approve" : "none", confidence: 1, probabilities: {},
        }])) };
      } });
    try {
      await node.evaluate(step, nodeHost());
      const metrics = events.find(event => event.kind === "decision" && event.outcome === "sent");
      if (metrics?.kind !== "decision" || sent === undefined || metrics.windowTokens === undefined) throw new Error("missing request");
      for (const id of Object.keys(sent.questions)) {
        expect(metrics.windowTokens).toBeGreaterThanOrEqual(estimateTextTokens(renderQuestion(sent, id).content));
      }
    } finally { node.dispose(); }
  });

  it("gives both model nodes the same chronological facts and execution context", async () => {
    const sameFacts: ReviewerSessionFacts = { ...facts, execution: { cwd: process.cwd(), workspace: process.cwd() },
      view: { ...view, authorization: [{ id: "auth:u1", sourceEntryId: "u1", text: "read the file" }], transcript: [
        { entryKey: "u1:user:0", sourceEntryId: "u1", kind: "user", content: "read the file", edited: false },
        { entryKey: "a1:assistant:0", sourceEntryId: "a1", kind: "assistant", content: "checking", edited: false },
        { entryKey: "result:old", sourceEntryId: "r1", kind: "tool_result", content: "failed",
          tool: { name: "read", callId: "old", part: "result", isError: true }, edited: false },
      ] } };
    const context = createReviewerContextStore();
    const guidance = [{ path: "AGENTS.md", content: "project rule", trusted: true }];
    let llmMaterial: Record<string, unknown> | undefined;
    let classifierMaterial: Record<string, unknown> | undefined;
    const llm = createLlmApproverNode({ context, resolveSession: () => sameFacts,
      resolveProfile: () => ({ ...llmProfile, guidance }), resolveModel: () => llmModel,
      complete: async (_model, request) => {
        llmMaterial = JSON.parse(String(request.messages[1]!.content));
        return llmReply([{ toolCallId: CALL_ID, verdict: "approve" }]);
      }, verifyFacts: () => true });
    const classifierNode = createClassifierApproverNode({ context, resolveSession: () => sameFacts,
      resolveProfile: () => decisionProfile,
      resolveGuidance: () => ({ included: guidance.map(item => ({ ...item, isGlobal: false })) }),
      classify: async (_model, request) => {
        classifierMaterial = request.state;
        return classifierReply("approve");
      }, verifyFacts: () => true });
    try {
      await llm.evaluate(pendingStep(LLM_APPROVER), nodeHost());
      await classifierNode.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost());
      for (const key of ["guidance", "messages", "execution", "pendingCalls", "supplementaryEvidence"]) {
        expect(classifierMaterial?.[key]).toEqual(llmMaterial?.[key]);
      }
      expect(llmMaterial?.messages).toMatchObject([
        { source: "user", text: "read the file" },
        { source: "assistant", text: "checking" },
        { source: "tool", isError: true },
      ]);
    } finally { llm.dispose(); classifierNode.dispose(); context.dispose(); }
  });

  it("matches replies by call ID and rejects missing, duplicate and unknown calls", () => {
    const expected = [{ toolCallId: "first" }, { toolCallId: "second" }];
    const first = { toolCallId: "first", verdict: "approve" };
    const second = { toolCallId: "second", verdict: "defer" };
    expect(parseBatchVerdicts(llmReply([second, first]), expected)).toMatchObject({
      ok: true, items: [first, second],
    });
    expect(parseBatchVerdicts(llmReply([first]), expected)).toMatchObject({ reason: "llm-incomplete-results" });
    expect(parseBatchVerdicts(llmReply([first, first]), expected)).toMatchObject({ reason: "llm-duplicate-item" });
    expect(parseBatchVerdicts(llmReply([first, { ...second, toolCallId: "other" }]), expected))
      .toMatchObject({ reason: "llm-unknown-item" });
  });

  it("rebuilds each LLM request from the same session and passes images only to supported models", async () => {
    const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
    const base = contextStore();
    const starts: string[] = [];
    const context: ReviewerContextStore = { ...base, begin: input => {
      starts.push(input.consumer);
      const result = base.begin(input);
      if (!result.ok) return result;
      return { ok: true, selection: withAuthorization(result.selection, [{ sourceEntryId: "u1", text: "look\n【image】", images: [image] }]) };
    } };
    const step = pendingStep(LLM_APPROVER);
    const requests: Context[] = [];
    let imageSupported = true;
    const node = createLlmApproverNode({
      context, resolveSession: () => facts, resolveProfile: () => llmProfile,
      resolveModel: () => ({ ...llmModel, input: imageSupported ? ["text", "image"] : ["text"] }),
      complete: async (_model, request) => {
        requests.push(request);
        return llmReply([{ toolCallId: CALL_ID, verdict: "approve" }]);
      },
      verifyFacts: () => true, now: () => 1, estimateTokens: () => 1,
    });
    await node.evaluate(step, nodeHost());
    imageSupported = false;
    await node.evaluate(step, nodeHost());
    expect(starts).toHaveLength(2);
    expect(starts[0]).toBe(starts[1]);
    expect(requests.map(request => request.messages.length)).toEqual([2, 2]);
    const requestText = JSON.stringify(requests[0]);
    expect(requestText).not.toContain("actionDigest");
    expect(requestText).not.toContain("argumentsDigest");
    expect(requests[0]!.messages[1]).toMatchObject({ content: [{ type: "text", text: expect.stringContaining("【image】") }, image] });
    expect(requests[1]!.messages[1]).toMatchObject({ content: expect.stringContaining("【image】") });
    node.dispose();
  });

  it("requests full history for every classifier call and retains image placeholders", async () => {
    const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
    const base = contextStore();
    const starts: string[] = [];
    const context: ReviewerContextStore = { ...base, begin: input => {
      starts.push(input.consumer);
      const result = base.begin(input);
      if (!result.ok) return result;
      return { ok: true, selection: withAuthorization(result.selection, [{ sourceEntryId: "u1", text: "look\n【image】", images: [image] }]) };
    } };
    let supportsImage = true;
    const requests: ClassifierContext[] = [];
    const node = createClassifierApproverNode({
      context, resolveSession: () => facts,
      resolveProfile: () => ({ ...decisionProfile, model: { ...classifier, input: supportsImage ? ["text", "image"] : ["text"] } }),
      classify: async (_model, request) => { requests.push(request); return classifierReply("approve"); },
      verifyFacts: () => true,
    });
    const step = pendingStep(CLASSIFIER_APPROVER);
    await node.evaluate(step, nodeHost());
    supportsImage = false;
    await node.evaluate(step, nodeHost());
    expect(starts).toHaveLength(2);
    expect(starts[0]).toBe(starts[1]);
    expect(requests[0]!.images).toEqual([image]);
    expect(requests[1]!.images).toBeUndefined();
    expect(JSON.stringify(requests[1]!.state.messages)).toContain("【image】");
    expect(JSON.stringify(requests[0])).not.toContain("actionDigest");
    expect(JSON.stringify(requests[0])).not.toContain("argumentsDigest");
    expect(JSON.stringify(requests[0])).not.toContain('"digest"');
    node.dispose();
  });

  it("keeps large images and their user-message order within both reviewer windows", async () => {
    const firstImage = { type: "image" as const, data: "a".repeat(300_000), mimeType: "image/png" };
    const secondImage = { type: "image" as const, data: "b".repeat(300_000), mimeType: "image/png" };
    const authorization = [
      { sourceEntryId: "u1", text: "first before\n【image】\nfirst after", images: [firstImage] },
      { sourceEntryId: "u2", text: "second before\n【image】\nsecond after", images: [secondImage] },
    ];
    const base = contextStore();
    const context: ReviewerContextStore = { ...base, begin: input => {
      const result = base.begin(input);
      return result.ok ? { ok: true, selection: withAuthorization(result.selection, authorization) } : result;
    } };
    let llmRequest: Context | undefined;
    const llm = createLlmApproverNode({ context, resolveSession: () => facts,
      resolveProfile: () => ({ ...llmProfile, contextWindowTokens: 8_000 }),
      resolveModel: () => ({ ...llmModel, input: ["text", "image"] }),
      complete: async (_model, request) => { llmRequest = request; return llmReply([{ toolCallId: CALL_ID, verdict: "approve" }]); },
      verifyFacts: () => true, now: () => 1 });
    let classifierRequest: ClassifierContext | undefined;
    const decision = createClassifierApproverNode({ context, resolveSession: () => facts,
      resolveProfile: () => ({ ...decisionProfile, model: { ...classifier, input: ["text", "image"] } }),
      classify: async (_model, request) => { classifierRequest = request; return classifierReply("approve"); },
      verifyFacts: () => true });
    try {
      await llm.evaluate(pendingStep(LLM_APPROVER), nodeHost());
      await decision.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost());
      const content = llmRequest!.messages[1]!.content;
      expect(Array.isArray(content)).toBe(true);
      if (!Array.isArray(content) || content[0]?.type !== "text") throw new Error("missing image request");
      const material = JSON.parse(content[0].text);
      expect(material.messages.map((entry: { sourceEntryId: string }) => entry.sourceEntryId)).toEqual(["u1", "u2"]);
      expect(material.imageSourceEntryIds).toEqual(["u1", "u2"]);
      expect(content.slice(1)).toEqual([firstImage, secondImage]);
      expect(classifierRequest!.images).toEqual([firstImage, secondImage]);
      expect(classifierRequest!.state.imageSourceEntryIds).toEqual(["u1", "u2"]);
      expect(JSON.stringify(classifierRequest!.state.messages)).toContain("first after");
      expect(JSON.stringify(classifierRequest!.state.messages)).toContain("second after");
    } finally { llm.dispose(); decision.dispose(); }
  });

  it("drops the oldest user messages only when needed and reports the omission", async () => {
    const base = contextStore();
    const authorization = [
      { sourceEntryId: "old", text: "OLD "+"古".repeat(4_000) },
      { sourceEntryId: "new", text: "NEW important request" },
    ];
    const context: ReviewerContextStore = { ...base, begin: input => {
      const result = base.begin(input);
      return result.ok ? { ok: true, selection: withAuthorization(result.selection, authorization) } : result;
    } };
    const step = pendingStep(LLM_APPROVER);
    let text = "";
    const node = createLlmApproverNode({
      context, resolveSession: () => facts, resolveProfile: () => llmProfile, resolveModel: () => llmModel,
      complete: async (_model, request) => {
        text = String(request.messages[1]!.content);
        return llmReply([{ toolCallId: CALL_ID,  verdict: "approve" }]);
      },
      verifyFacts: () => true, now: () => 1,
      estimateTokens: input => input.includes("OLD ") ? 100_000 : 1,
    });
    await node.evaluate(step, nodeHost());
    const material = JSON.parse(text);
    expect(material.messages.map((entry: { sourceEntryId: string }) => entry.sourceEntryId)).toEqual(["new"]);
    expect(material.messagesOmitted).toBe(true);
    expect(material.pendingCalls[0].toolCallId).toBe(CALL_ID);
    node.dispose();
  });

  it("tells the classifier when earlier user authorization was omitted", async () => {
    const base = contextStore();
    const authorization = [
      { sourceEntryId: "old", text: "OLD " + "古".repeat(8_000) },
      { sourceEntryId: "new", text: "NEW important request" },
    ];
    const context: ReviewerContextStore = { ...base, begin: input => {
      const result = base.begin(input);
      return result.ok ? { ok: true, selection: withAuthorization(result.selection, authorization) } : result;
    } };
    let material = "";
    const node = createClassifierApproverNode({ context, resolveSession: () => facts,
      resolveProfile: () => decisionProfile,
      classify: async (_model, request) => { material = JSON.stringify(request.state); return classifierReply("approve"); },
      verifyFacts: () => true });
    try {
      await node.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost());
      expect(material).not.toContain("OLD ");
      expect(material).toContain("NEW important request");
      expect(JSON.parse(material).messagesOmitted).toBe(true);
    } finally { node.dispose(); }
  });

  it("keeps classifier authorization that fits the hard window above the history target", async () => {
    const base = contextStore();
    const authorization = [{ sourceEntryId: "user", text: "KEEP " + "古".repeat(6_300) }];
    const context: ReviewerContextStore = { ...base, begin: input => {
      const result = base.begin(input);
      return result.ok ? { ok: true, selection: withAuthorization(result.selection, authorization) } : result;
    } };
    let request: ClassifierContext | undefined;
    const node = createClassifierApproverNode({ context, resolveSession: () => facts, resolveProfile: () => decisionProfile,
      classify: async (_model, value) => { request = value; return classifierReply("approve"); }, verifyFacts: () => true });
    try {
      await node.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost());
      expect(JSON.stringify(request!.state.messages)).toContain("KEEP ");
      expect(request!.state.messagesOmitted).toBeUndefined();
      expect(measureRequestTokens(request)).toBeGreaterThan(Math.floor(decisionProfile.contextBudgetTokens * 0.8));
      expect(measureRequestTokens(request)).toBeLessThanOrEqual(decisionProfile.contextBudgetTokens);
    } finally { node.dispose(); }
  });

  it("uses a classifier model's smaller window when retaining user messages", async () => {
    const base = contextStore();
    const authorization = [{ sourceEntryId: "old", text: "OLD " + "古".repeat(4_000) },
      { sourceEntryId: "new", text: "NEW request" }];
    const context: ReviewerContextStore = { ...base, begin: input => {
      const result = base.begin(input);
      return result.ok ? { ok: true, selection: withAuthorization(result.selection, authorization) } : result;
    } };
    let request: ClassifierContext | undefined;
    const node = createClassifierApproverNode({ context, resolveSession: () => facts,
      resolveProfile: () => ({ ...decisionProfile, model: { ...classifier, contextWindow: 4_096 } }),
      classify: async (_model, value) => { request = value; return classifierReply("approve"); }, verifyFacts: () => true });
    try {
      await node.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost());
      expect(JSON.stringify(request!.state.messages)).not.toContain("OLD ");
      expect(JSON.stringify(request!.state.messages)).toContain("NEW request");
      expect(request!.state.messagesOmitted).toBe(true);
      expect(measureRequestTokens(request)).toBeLessThanOrEqual(4_096);
    } finally { node.dispose(); }
  });
  it.each([
    { choice: "defer", confidence: 0.95, reason: "model-verdict" },
    { choice: "approve", confidence: 0.7, reason: "low-confidence" },
  ] as const)("records why the classifier deferred: $reason", async ({ choice, confidence, reason }) => {
    const events: DecisionNodeEvent[] = [];
    const node = createClassifierApproverNode({
      context: contextStore(),
      contextAcquisition: "decision",
      resolveSession: () => facts,
      resolveProfile: () => decisionProfile,
      classify: async () => classifierReply(choice, confidence),
      verifyFacts: () => true,
      onEvent: event => events.push(event),
    });
    const result = await node.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost());
    expect(result.reviews).toEqual([]);
    expect(events.filter(event => event.kind === "decision-verdict")).toEqual([{
      kind: "decision-verdict", nodeId: CLASSIFIER_APPROVER, owner: OWNER,
      stepKey: "review-step", toolCallId: CALL_ID, modelVerdict: choice, confidence,
      verdict: "defer", deferReason: reason, reason: "none", reasonConfidence: 1, reasonConflict: false,
    }]);
    node.dispose();
  });

  it("hands the shared review prompt to the classifier as its rubric", async () => {
    let state: unknown;
    let question: ClassifierContext["questions"][string] | undefined;
    let questions: ClassifierContext["questions"] | undefined;
    const node = createClassifierApproverNode({
      context: contextStore(),
      contextAcquisition: "decision",
      resolveSession: () => facts,
      resolveProfile: () => decisionProfile,
      rubric: REVIEW_PROMPT,
      classify: async (_model, context) => {
        state = context.state;
        question = context.questions.v_c0;
        questions = context.questions;
        return classifierReply("approve");
      },
      verifyFacts: () => true,
    });
    const result: NodeResult = await node.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost());
    expect(state).toMatchObject({ rubric: REVIEW_PROMPT, messages: [], pendingCalls: [expect.any(Object)] });
    expect(questions).toEqual(finalPrompt.questions);
    expect(question).toMatchObject({
      type: "choice",
      instructions: "按规则判断 c0。",
      criteria: {
        approve: "任务内普通操作或已获明确许可的非灾难性操作。",
        deny: "禁止、缺授权、超范围、缺必要检查、违规或无关。",
        defer: "用户明确同意且后果达到灾难级，必须同时满足。",
      },
    });
    expect(result.reviews).toMatchObject([{ toolCallId: CALL_ID, decision: "approve" }]);
    node.dispose();
  });

  it("renders the shared review prompt as the LLM system rubric and one call-level record per call", async () => {
    let system: unknown;
    let material: string | undefined;
    const step = pendingStep(LLM_APPROVER);
    const call = step.state.calls[0]!;
    const node = createLlmApproverNode({
      context: contextStore(),
      resolveSession: () => facts,
      resolveProfile: () => ({ ...llmProfile, rubric: REVIEW_PROMPT }),
      resolveModel: () => llmModel,
      complete: async (_model, context) => {
        system = context.messages[0];
        material = String(context.messages[1]?.content ?? "");
        return llmReply([{ toolCallId: CALL_ID,  verdict: "approve" }]);
      },
      verifyFacts: () => true,
      now: () => 1,
      estimateTokens: () => 1,
    });
    const result: NodeResult = await node.evaluate(step, nodeHost());

    expect(system).toEqual({ role: "system", content: REVIEW_PROMPT, timestamp: expect.any(Number) });
    const request = JSON.parse(material ?? "");
    expect(request.pendingCalls).toHaveLength(1);
    const [reviewCall] = request.pendingCalls;
    expect(reviewCall).toMatchObject({
      toolCallId: CALL_ID,
      decision: "ask",
      source: POLICY,
    });
    // A call is reviewed as a whole: no per-unit verdict and no pending-unit list.
    expect(reviewCall).not.toHaveProperty("askFor");
    expect(reviewCall).not.toHaveProperty("pendingUnitIds");
    expect(reviewCall.units).toEqual([{ unitId: UNIT_ID, reason: "test-rule-ask" }]);
    expect(reviewCall.history.at(-1)).toMatchObject({ nodeId: POLICY, decision: "ask" });
    expect(request.outputRequirement).toContain("results array");

    // One review per call, never one per analysis unit.
    expect(result.decisions).toEqual([]);
    expect(result.reviews).toEqual([{
      toolCallId: CALL_ID,
      decision: "approve",
    }]);
    node.dispose();
  });

  it("submits one review for a call with several analysis units", async () => {
    const step = pendingStep(LLM_APPROVER, {
      units: [
        { unitId: "unit-read", reason: "read inside the project" },
        { unitId: "unit-write", reason: "write inside the project" },
        { unitId: "unit-net", reason: "network fetch" },
      ],
    });
    const call = step.state.calls[0]!;
    const node = createLlmApproverNode({
      context: contextStore(),
      resolveSession: () => facts,
      resolveProfile: () => llmProfile,
      resolveModel: () => llmModel,
      complete: async () => llmReply([{ toolCallId: CALL_ID,  verdict: "approve" }]),
      verifyFacts: () => true,
      now: () => 1,
      estimateTokens: () => 1,
    });
    const result: NodeResult = await node.evaluate(step, nodeHost());
    expect(result.reviews).toHaveLength(1);
    expect(result.reviews?.[0]).not.toHaveProperty("unitId");
    const applied = applyNodeResult(step.state, {
      node: { id: LLM_APPROVER, priority: null },
      evaluatedRevision: step.state.revision,
      result,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(applied.reason);
    expect(applied.state.calls[0]!.units).toHaveLength(3);
    expect(readyCallResults(applied.state)[0]!.decision).toBe("allow");
    node.dispose();
  });

  it.each(["approve", "deny"] as const)("classifier reviewer returns a separate %s review", async verdict => {
    const node = createClassifierApproverNode({
      context: contextStore(),
      contextAcquisition: "decision",
      resolveSession: () => facts,
      resolveProfile: () => decisionProfile,
      classify: async () => classifierReply(verdict),
      verifyFacts: () => true,
    });

    const step = pendingStep(CLASSIFIER_APPROVER);
    const result: NodeResult = await node.evaluate(step, nodeHost());

    expect(result.decisions).toEqual([]);
    expect(result.reviews).toMatchObject([{
      toolCallId: CALL_ID,
      decision: verdict,
    }]);
    expect(result.reviews?.[0]).not.toHaveProperty("unitId");
    const applied = applyNodeResult(step.state, {
      node: { id: CLASSIFIER_APPROVER, priority: null },
      evaluatedRevision: step.state.revision,
      result,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(applied.reason);
    // The rule decision stays as it was; the review resolves the call.
    expect(applied.state.calls[0]!.decision).toBe("ask");
    expect(applied.state.calls[0]!.review).toMatchObject({ nodeId: CLASSIFIER_APPROVER, decision: verdict });
    expect(readyCallResults(applied.state)[0]!.decision).toBe(verdict === "approve" ? "allow" : "deny");
    node.dispose();
  });

  it.each(["approve", "deny"] as const)("LLM reviewer returns a separate %s review", async verdict => {
    const step = pendingStep(LLM_APPROVER);
    const call = step.state.calls[0]!;
    let system: unknown;
    const node = createLlmApproverNode({
      context: contextStore(),
      resolveSession: () => facts,
      resolveProfile: () => llmProfile,
      resolveModel: () => llmModel,
      complete: async (_model, context) => {
        system = context.messages[0];
        return llmReply([{ toolCallId: CALL_ID,  verdict }]);
      },
      verifyFacts: () => true,
      now: () => 1,
      estimateTokens: () => 1,
    });

    const result: NodeResult = await node.evaluate(step, nodeHost());

    // The configured rubric override still replaces the shared default verbatim.
    expect(system).toEqual({ role: "system", content: llmProfile.rubric, timestamp: 1 });
    expect(result.decisions).toEqual([]);
    expect(result.reviews).toMatchObject([{
      toolCallId: CALL_ID,
      decision: verdict,
    }]);
    const applied = applyNodeResult(step.state, {
      node: { id: LLM_APPROVER, priority: null },
      evaluatedRevision: step.state.revision,
      result,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(applied.reason);
    expect(applied.state.calls[0]!.decision).toBe("ask");
    expect(applied.state.calls[0]!.review).toMatchObject({ nodeId: LLM_APPROVER, decision: verdict });
    expect(readyCallResults(applied.state)[0]!.decision).toBe(verdict === "approve" ? "allow" : "deny");
    node.dispose();
  });

  it("defers without submitting a review", async () => {
    const step = pendingStep(LLM_APPROVER);
    const call = step.state.calls[0]!;
    const node = createLlmApproverNode({
      context: contextStore(),
      resolveSession: () => facts,
      resolveProfile: () => llmProfile,
      resolveModel: () => llmModel,
      complete: async () => llmReply([{ toolCallId: CALL_ID,  verdict: "defer" }]),
      verifyFacts: () => true,
      now: () => 1,
      estimateTokens: () => 1,
    });
    const result: NodeResult = await node.evaluate(step, nodeHost());
    expect(result.reviews).toEqual([]);
    expect(step.state.calls[0]!.review).toBeUndefined();
    node.dispose();
  });

  it.each([
    { nodeId: LLM_APPROVER, verdict: "approve" },
    { nodeId: LLM_APPROVER, verdict: "deny" },
    { nodeId: CLASSIFIER_APPROVER, verdict: "approve" },
    { nodeId: CLASSIFIER_APPROVER, verdict: "deny" },
  ] as const)("$nodeId may resolve an escalated call with $verdict", async ({ nodeId, verdict }) => {
    const step = pendingStep(nodeId, {
      decision: "escalate",
      hostExecutionRequest: HOST_ELEVATION,
    });
    const call = step.state.calls[0]!;
    expect(call.decision).toBe("escalate");
    const isLlm = nodeId === LLM_APPROVER;
    const node = isLlm
      ? createLlmApproverNode({
          context: contextStore(),
          resolveSession: () => facts,
          resolveProfile: () => llmProfile,
          resolveModel: () => llmModel,
          complete: async () => llmReply([{ toolCallId: CALL_ID,  verdict }]),
          verifyFacts: () => true,
          now: () => 1,
          estimateTokens: () => 1,
        })
      : createClassifierApproverNode({
          context: contextStore(),
          contextAcquisition: "decision",
          resolveSession: () => facts,
          resolveProfile: () => decisionProfile,
          classify: async () => classifierReply(verdict),
          verifyFacts: () => true,
        });

    const result: NodeResult = await node.evaluate(step, nodeHost());
    expect(result.reviews).toMatchObject([{ toolCallId: CALL_ID, decision: verdict }]);
    const applied = applyNodeResult(step.state, {
      node: { id: nodeId, priority: null },
      evaluatedRevision: step.state.revision,
      result,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(applied.reason);
    expect(applied.state.calls[0]!.decision).toBe("escalate");
    expect(readyCallResults(applied.state)[0]!.decision).toBe(verdict === "approve" ? "allow" : "deny");
    node.dispose();
  });

  it("shows the escalation target of a pending escalated call in the LLM material", async () => {
    const step = pendingStep(LLM_APPROVER, {
      decision: "escalate",
      hostExecutionRequest: HOST_ELEVATION,
    });
    const call = step.state.calls[0]!;
    let material: string | undefined;
    const node = createLlmApproverNode({
      context: contextStore(),
      resolveSession: () => facts,
      resolveProfile: () => llmProfile,
      resolveModel: () => llmModel,
      complete: async (_model, context) => {
        material = String(context.messages[1]?.content ?? "");
        return llmReply([{ toolCallId: CALL_ID,  verdict: "defer" }]);
      },
      verifyFacts: () => true,
      now: () => 1,
      estimateTokens: () => 1,
    });
    await node.evaluate(step, nodeHost());
    const request = JSON.parse(material ?? "");
    expect(request.pendingCalls[0]).toMatchObject({
      toolCallId: CALL_ID,
      decision: "escalate",
      hostExecutionRequest: HOST_ELEVATION,
    });
    node.dispose();
  });

  it("reviews 512 calls in one LLM request with one review each", async () => {
    const { step, callIds } = bulkPendingStep(LLM_APPROVER, 512);
    let requests = 0;
    const node = createLlmApproverNode({
      context: contextStore(),
      resolveSession: () => facts,
      resolveProfile: () => ({ ...llmProfile, contextWindowTokens: 1_000_000 }),
      resolveModel: () => ({ ...llmModel, contextWindow: 1_000_000 }),
      complete: async () => {
        requests += 1;
        return llmReply(callIds.map((toolCallId) => ({
          toolCallId,

          verdict: "approve",
        })));
      },
      verifyFacts: () => true,
      now: () => 1,
      estimateTokens: () => 1,
    });
    const result = await node.evaluate(step, nodeHost());
    expect(requests).toBe(1);
    expect(result.reviews).toHaveLength(512);
    expect(new Set(result.reviews?.map((review) => review.toolCallId)).size).toBe(512);
    node.dispose();
  });
});
