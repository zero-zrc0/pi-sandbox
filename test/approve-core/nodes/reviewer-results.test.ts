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
} from "#approve-core/contracts";
import type {
  ContextSelection,
  ReviewRevisions,
  ReviewView,
  ReviewerContextStore,
  ReviewerSessionFacts,
} from "#approve-core/context/types";
import { reviewDigest } from "#approve-core/context/types";
import { createDecisionApproverNode } from "#approve-core/nodes/decision-approver/node";
import type { DecisionClassifierProfile } from "#approve-core/nodes/decision-approver/model";
import type { DecisionNodeEvent } from "#approve-core/nodes/decision-approver/types";
import { createLlmApproverNode } from "#approve-core/nodes/llm-approver/node";
import { assembleModelNodes } from "../../../src/host/model-nodes";
import { REVIEW_PROMPT } from "#approve-core/nodes/review-prompt";
import type { LlmReviewerProfile } from "#approve-core/nodes/llm-approver/types";
import type { StepContext } from "#approve-core/runtime";

const CALL_ID = "review-call";
const UNIT_ID = "review-unit";
const OWNER = "review-owner";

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

function pendingStep(nodeId: string): StepContext {
  const args = { path: "report.txt", content: "data" };
  const captured = captureStep({
    stepKey: "review-step",
    sessionId: view.sessionId,
    sourceEntryId: "review-entry",
    manifestRevision: 1,
    complete: true,
    directCalls: [{
      toolCallId: CALL_ID,
      toolName: "write",
      arguments: args,
      argumentsDigest: reviewDigest(args),
    }],
  });
  if (!captured.ok) throw new Error(captured.reason);
  const prepared = prepareStep(captured.capture, [{
    toolCallId: CALL_ID,
    unitId: UNIT_ID,
    actionDigest: captured.capture.directCalls[0]!.digest,
    reason: "test-rule-ask",
  }]);
  if (!prepared.ok) throw new Error(prepared.reason);
  const asked = applyNodeResult(prepared.state, {
    node: { id: "builtin/decision", priority: null },
    evaluatedRevision: prepared.state.revision,
    result: {
      decisions: [{
        toolCallId: CALL_ID,
        unitId: UNIT_ID,
        decision: "ask",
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

describe("Decision reviewer classifier failures", () => {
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

  function decisionNode(classify: () => Promise<ClassifierResult>) {
    return createDecisionApproverNode({
      context: contextStore(),
      contextAcquisition: "decision",
      resolveSession: () => facts,
      resolveProfile: () => decisionProfile,
      classify,
      verifyFacts: () => true,
    });
  }

  it("names the failure Pi reports on the classifier result", async () => {
    const node = decisionNode(async () => failureResult({
      errorMessage: "Provider is not configured: opencode",
    }));
    await expect(node.evaluate(pendingStep("builtin/decision-approver"), nodeHost()))
      .rejects.toThrow("classifier-call-failed: Provider is not configured: opencode");
    node.dispose();
  });

  it("names a classifier that throws instead of returning a result", async () => {
    const node = decisionNode(async () => {
      throw new Error("classifier transport closed");
    });
    await expect(node.evaluate(pendingStep("builtin/decision-approver"), nodeHost()))
      .rejects.toThrow("classifier-call-failed: classifier transport closed");
    node.dispose();
  });

  it("keeps the bare code when the result carries no message", async () => {
    const node = decisionNode(async () => failureResult());
    await expect(node.evaluate(pendingStep("builtin/decision-approver"), nodeHost()))
      .rejects.toThrow("classifier-call-failed");
    node.dispose();
  });

  it("clips a long or multi-line failure detail", async () => {
    const node = decisionNode(async () => failureResult({
      errorMessage: `first line\n${"x".repeat(600)}`,
    }));
    let failure: unknown;
    try {
      await node.evaluate(pendingStep("builtin/decision-approver"), nodeHost());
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

describe("actual model reviewer nodes", () => {
  it.each([
    { choice: "defer", confidence: 0.95, reason: "model-verdict" },
    { choice: "approve", confidence: 0.7, reason: "low-confidence" },
  ] as const)("records why the Decision model deferred: $reason", async ({ choice, confidence, reason }) => {
    const events: DecisionNodeEvent[] = [];
    const node = createDecisionApproverNode({
      context: contextStore(),
      contextAcquisition: "decision",
      resolveSession: () => facts,
      resolveProfile: () => decisionProfile,
      classify: async () => ({
        api: classifier.api, provider: classifier.provider, model: classifier.id,
        answers: { verdict: { type: "choice", choice, confidence, probabilities: { [choice]: confidence } } },
        stopReason: "stop", timestamp: 1,
      }),
      verifyFacts: () => true,
      onEvent: event => events.push(event),
    });
    const result = await node.evaluate(pendingStep("builtin/decision-approver"), nodeHost());
    expect(result.reviews).toEqual([]);
    expect(events.filter(event => event.kind === "decision-verdict")).toEqual([{
      kind: "decision-verdict", nodeId: "builtin/decision-approver", owner: OWNER,
      stepKey: "review-step", toolCallId: CALL_ID, modelVerdict: choice, confidence,
      verdict: "defer", deferReason: reason,
    }]);
    node.dispose();
  });

  it("provides the default approval rules to a Decision classifier assembled by the host", async () => {
    let state: unknown;
    let question: ClassifierContext["questions"][string] | undefined;
    const assembly = assembleModelNodes({
      generation: 1,
      effectiveNodes: [{ id: "builtin/decision-approver", source: "builtin", position: "post", enabled: true, priority: null }],
      approver: { judge: { kind: "pi-classifier", provider: classifier.provider, modelId: classifier.id } },
      registry: { find: () => undefined, findClassifier: () => classifier },
      context: contextStore(),
      resolveSession: () => facts,
      verifyFacts: () => true,
      complete: async () => { throw new Error("not used"); },
      classify: async (_model, context) => {
        state = context.state;
        question = context.questions.verdict;
        return {
          api: classifier.api, provider: classifier.provider, model: classifier.id,
          answers: { verdict: { type: "choice", choice: "approve", confidence: 1, probabilities: { approve: 1 } } },
          stopReason: "stop", timestamp: 1,
        };
      },
      createLlmNode: createLlmApproverNode,
      createDecisionNode: createDecisionApproverNode,
    });
    const result = await assembly.nodes[0]!.node.evaluate(pendingStep("builtin/decision-approver"), nodeHost());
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
    assembly.dispose();
  });

  it("sends the shared review prompt as the system rubric to an LLM reviewer assembled by the host", async () => {
    let system: unknown;
    let material: string | undefined;
    const step = pendingStep("builtin/llm-approver");
    const call = step.state.calls[0]!;
    const assembly = assembleModelNodes({
      generation: 1,
      effectiveNodes: [{ id: "builtin/llm-approver", source: "builtin", position: "post", enabled: true, priority: null }],
      approver: { provider: llmModel.provider, modelId: llmModel.id },
      registry: { find: () => llmModel, findClassifier: () => classifier },
      context: contextStore(),
      resolveSession: () => facts,
      verifyFacts: () => true,
      complete: async (_model, context) => {
        system = context.messages[0];
        material = String(context.messages[1]?.content ?? "");
        return {
          role: "assistant",
          content: [{
            type: "text",
            text: JSON.stringify({ results: [{
              toolCallId: CALL_ID,
              actionDigest: call.digest,
              verdict: "approve",
            }] }),
          }],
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
      },
      classify: async () => { throw new Error("not used"); },
      createLlmNode: createLlmApproverNode,
      createDecisionNode: createDecisionApproverNode,
    });
    const result = await assembly.nodes[0]!.node.evaluate(step, nodeHost());

    expect(system).toEqual({ role: "system", content: REVIEW_PROMPT, timestamp: expect.any(Number) });
    const request = JSON.parse(material ?? "");
    expect(request).toMatchObject({
      representation: "full",
      pendingOriginalCalls: [{ toolCallId: CALL_ID, actionDigest: call.digest, askFor: "allow" }],
    });
    expect(request.outputRequirement).toContain("results array");
    expect(result.reviews).toMatchObject([{
      toolCallId: CALL_ID,
      unitId: UNIT_ID,
      decision: "approve",
    }]);
    assembly.dispose();
  });

  it.each(["approve", "deny"] as const)("Decision reviewer returns a separate %s review", async verdict => {
    const node = createDecisionApproverNode({
      context: contextStore(),
      contextAcquisition: "decision",
      resolveSession: () => facts,
      resolveProfile: () => decisionProfile,
      classify: async () => ({
        api: classifier.api,
        provider: classifier.provider,
        model: classifier.id,
        answers: {
          verdict: {
            type: "choice",
            choice: verdict,
            confidence: 1,
            probabilities: { [verdict]: 1 },
          },
        },
        stopReason: "stop",
        timestamp: 1,
      }),
      verifyFacts: () => true,
    });

    const step = pendingStep("builtin/decision-approver");
    const result: NodeResult = await node.evaluate(step, nodeHost());

    expect(result.decisions).toEqual([]);
    expect(result.reviews).toMatchObject([{
      toolCallId: CALL_ID,
      unitId: UNIT_ID,
      decision: verdict,
    }]);
    const applied = applyNodeResult(step.state, {
      node: { id: "builtin/decision-approver", priority: null },
      evaluatedRevision: step.state.revision,
      result,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(applied.reason);
    expect(applied.state.calls[0]!.units[0]!.decision).toBe("ask");
    expect(readyCallResults(applied.state)[0]!.decision).toBe(verdict === "approve" ? "allow" : "deny");
    node.dispose();
  });

  it.each(["approve", "deny"] as const)("LLM reviewer returns a separate %s review", async verdict => {
    const step = pendingStep("builtin/llm-approver");
    const call = step.state.calls[0]!;
    let system: unknown;
    const node = createLlmApproverNode({
      context: contextStore(),
      resolveSession: () => facts,
      resolveProfile: () => llmProfile,
      resolveModel: () => llmModel,
      complete: async (_model, context) => {
        system = context.messages[0];
        return {
          role: "assistant",
          content: [{
            type: "text",
            text: JSON.stringify({ results: [{
              toolCallId: CALL_ID,
              actionDigest: call.digest,
              verdict,
            }] }),
          }],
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
      unitId: UNIT_ID,
      decision: verdict,
    }]);
    const applied = applyNodeResult(step.state, {
      node: { id: "builtin/llm-approver", priority: null },
      evaluatedRevision: step.state.revision,
      result,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(applied.reason);
    expect(applied.state.calls[0]!.units[0]!.decision).toBe("ask");
    expect(readyCallResults(applied.state)[0]!.decision).toBe(verdict === "approve" ? "allow" : "deny");
    node.dispose();
  });

  it("reviews 512 calls in one LLM request", async () => {
    const calls = Array.from({ length: 512 }, (_, index) => {
      const args = { path: `file-${index}`, content: "x" };
      return { toolCallId: `call-${index}`, toolName: "write", arguments: args, argumentsDigest: reviewDigest(args) };
    });
    const captured = captureStep({ stepKey: "large-review", sessionId: view.sessionId, sourceEntryId: "entry", manifestRevision: 1,
      complete: true, directCalls: calls });
    if (!captured.ok) throw new Error(captured.reason);
    const prepared = prepareStep(captured.capture, captured.capture.directCalls.map((call) => ({
      toolCallId: call.toolCallId, unitId: `${call.toolCallId}-unit`, actionDigest: call.digest, reason: "pending",
    })));
    if (!prepared.ok) throw new Error(prepared.reason);
    let requests = 0;
    const node = createLlmApproverNode({
      context: contextStore(), resolveSession: () => facts,
      resolveProfile: () => ({ ...llmProfile, contextWindowTokens: 1_000_000 }),
      resolveModel: () => ({ ...llmModel, contextWindow: 1_000_000 }),
      complete: async () => {
        requests += 1;
        return { role: "assistant", content: [{ type: "text", text: JSON.stringify({ results: captured.capture.directCalls.map((call) => ({
          toolCallId: call.toolCallId, actionDigest: call.digest, verdict: "approve",
        })) }) }], api: llmModel.api, provider: llmModel.provider, model: llmModel.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop", timestamp: 1 } as AssistantMessage;
      },
      verifyFacts: () => true, now: () => 1, estimateTokens: () => 1,
    });
    const result = await node.evaluate({ capture: captured.capture, state: prepared.state,
      node: { id: "builtin/llm-approver", position: "post", priority: null }, signal: new AbortController().signal, deadlineAt: null }, nodeHost());
    expect(requests).toBe(1);
    expect(result.reviews).toHaveLength(512);
    node.dispose();
  });
});
