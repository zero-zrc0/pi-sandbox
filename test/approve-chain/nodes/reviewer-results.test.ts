import { describe, expect, it } from "vitest";
import type {
  Api,
  AssistantMessage,
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierResult,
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
} from "#approve-chain/context/types";
import { reviewDigest } from "#approve-chain/context/types";
import {
  CLASSIFIER_APPROVER_NODE_ID,
  createClassifierApproverNode,
} from "#approve-chain/nodes/classifier-approver/node";
import type { DecisionClassifierProfile } from "#approve-chain/nodes/classifier-approver/model";
import type { DecisionNodeEvent } from "#approve-chain/nodes/classifier-approver/types";
import { LLM_APPROVER_NODE_ID, createLlmApproverNode } from "#approve-chain/nodes/llm-approver/node";
import { REVIEW_PROMPT } from "#approve-chain/nodes/review-prompt";
import type { LlmReviewerProfile } from "#approve-chain/nodes/llm-approver/types";
import type { StepContext } from "#approve-chain/step/run-step-chain";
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
    consumer: "test-reviewer",
    view,
    revisions,
    mode: "full",
    generation: 1,
    historyVersion: view.historyVersion,
    captureSeq: view.captureSeq,
    readCount: 0,
    prefixDigest: reviewDigest([]),
    authorization: [],
    evidence: [],
    installable: true,
  };
  return {
    disposed: false,
    begin: () => ({ ok: true, selection }),
    commit: () => ({ ok: true, generation: 1 }),
    invalidate: () => undefined,
    state: () => [],
    dispose: () => undefined,
  };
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
      argumentsDigest: reviewDigest(args),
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
    actionDigest: captured.capture.directCalls[0]!.digest,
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
function bulkPendingStep(nodeId: string, count: number): { step: StepContext; digests: Map<string, string> } {
  const directCalls = Array.from({ length: count }, (_, index) => {
    const args = { path: `file-${index}`, content: "x" };
    return {
      toolCallId: `call-${index}`,
      toolName: "write",
      arguments: args,
      argumentsDigest: reviewDigest(args),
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
    actionDigest: call.digest,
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
    digests: new Map(captured.capture.directCalls.map((call) => [call.toolCallId, call.digest])),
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
  endpointRevision: "endpoint-1",
  authSubjectRevision: "auth-1",
  protocolRevision: "protocol-1",
  projectionRevision: "projection-1",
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

function llmReply(results: readonly { toolCallId: string; actionDigest: string; verdict: string }[]): AssistantMessage {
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
    answers: { verdict: { type: "choice", choice, confidence, probabilities: { [choice]: confidence } } },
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
      verdict: "defer", deferReason: reason,
    }]);
    node.dispose();
  });

  it("hands the shared review prompt to the classifier as its rubric", async () => {
    let state: unknown;
    let question: ClassifierContext["questions"][string] | undefined;
    const node = createClassifierApproverNode({
      context: contextStore(),
      contextAcquisition: "decision",
      resolveSession: () => facts,
      resolveProfile: () => decisionProfile,
      rubric: REVIEW_PROMPT,
      classify: async (_model, context) => {
        state = context.state;
        question = context.questions.verdict;
        return classifierReply("approve");
      },
      verifyFacts: () => true,
    });
    const result: NodeResult = await node.evaluate(pendingStep(CLASSIFIER_APPROVER), nodeHost());
    expect(state).toEqual({ rubric: REVIEW_PROMPT, permissionReview: expect.any(String) });
    expect(question).toMatchObject({
      type: "choice",
      instructions: expect.stringContaining("Do not defer only because"),
      criteria: {
        approve: expect.stringContaining("named non-sensitive file"),
        deny: expect.stringContaining("never-allow"),
        defer: expect.stringContaining("authorization"),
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
        return llmReply([{ toolCallId: CALL_ID, actionDigest: call.digest, verdict: "approve" }]);
      },
      verifyFacts: () => true,
      now: () => 1,
      estimateTokens: () => 1,
    });
    const result: NodeResult = await node.evaluate(step, nodeHost());

    expect(system).toEqual({ role: "system", content: REVIEW_PROMPT, timestamp: expect.any(Number) });
    const request = JSON.parse(material ?? "");
    expect(request.pendingOriginalCalls).toHaveLength(1);
    const [reviewCall] = request.pendingOriginalCalls;
    expect(reviewCall).toMatchObject({
      toolCallId: CALL_ID,
      actionDigest: call.digest,
      decision: "ask",
      source: POLICY,
      reviewTarget: "ALLOW",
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
      complete: async () => llmReply([{ toolCallId: CALL_ID, actionDigest: call.digest, verdict: "approve" }]),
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
        return llmReply([{ toolCallId: CALL_ID, actionDigest: call.digest, verdict }]);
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
      complete: async () => llmReply([{ toolCallId: CALL_ID, actionDigest: call.digest, verdict: "defer" }]),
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
          complete: async () => llmReply([{ toolCallId: CALL_ID, actionDigest: call.digest, verdict }]),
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
        return llmReply([{ toolCallId: CALL_ID, actionDigest: call.digest, verdict: "defer" }]);
      },
      verifyFacts: () => true,
      now: () => 1,
      estimateTokens: () => 1,
    });
    await node.evaluate(step, nodeHost());
    const request = JSON.parse(material ?? "");
    expect(request.pendingOriginalCalls[0]).toMatchObject({
      toolCallId: CALL_ID,
      decision: "escalate",
      reviewTarget: "WARNING: ELEVATION host",
      hostExecutionRequest: HOST_ELEVATION,
    });
    node.dispose();
  });

  it("reviews 512 calls in one LLM request with one review each", async () => {
    const { step, digests } = bulkPendingStep(LLM_APPROVER, 512);
    let requests = 0;
    const node = createLlmApproverNode({
      context: contextStore(),
      resolveSession: () => facts,
      resolveProfile: () => ({ ...llmProfile, contextWindowTokens: 1_000_000 }),
      resolveModel: () => ({ ...llmModel, contextWindow: 1_000_000 }),
      complete: async () => {
        requests += 1;
        return llmReply([...digests].map(([toolCallId, actionDigest]) => ({
          toolCallId,
          actionDigest,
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
