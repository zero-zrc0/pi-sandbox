import { expect, it, vi } from "vitest";
import { classifyCustomJudge } from "#approve-chain/nodes/classifier-approver/custom";

it("sends the selected model to a newly added classifier endpoint", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ answers: {} })));
  const profile = {
    kind: "custom" as const,
    url: "https://classifier.example/decisions?revision=1%2F2",
    modelId: "decision-model",
    apiKey: "test-key",
    sendModel: true,
    timeoutMs: 5000,
    contextBudgetTokens: 1000,
    allowConfidenceThreshold: 0.9,
    denyConfidenceThreshold: 0.8,
  };
  await classifyCustomJudge(profile, { state: { test: true }, questions: {} }, { fetch });
  expect(fetch.mock.calls[0]?.[0]).toBe("https://classifier.example/decisions?revision=1%2F2");
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ model: "decision-model", state: { test: true }, questions: {} });
  expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ authorization: "Bearer test-key" });

  const { sendModel: _sendModel, ...legacyProfile } = profile;
  await classifyCustomJudge(legacyProfile, { state: { test: true }, questions: {} }, { fetch });
  expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ state: { test: true }, questions: {} });
});

it("reports the backend error detail of a rejected request", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    new Response(JSON.stringify({ detail: { error_type: "max_tokens_exceeded" } }), { status: 400 }),
  );
  const profile = {
    kind: "custom" as const,
    url: "https://classifier.example/decisions",
    modelId: "decision-model",
    timeoutMs: 5000,
    contextBudgetTokens: 1000,
    allowConfidenceThreshold: 0.9,
    denyConfidenceThreshold: 0.8,
  };

  const result = await classifyCustomJudge(profile, { state: {}, questions: {} }, { fetch });

  expect(result.stopReason).toBe("error");
  expect(result.errorMessage).toBe(
    'custom judge returned 400: {"detail":{"error_type":"max_tokens_exceeded"}}',
  );
});

it("rejects the old top-level verdict response", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ verdict: "approve" })));
  const profile = { kind: "custom" as const, url: "https://classifier.example/decisions", modelId: "decision-model",
    timeoutMs: 5000, contextBudgetTokens: 1000, allowConfidenceThreshold: 0.8, denyConfidenceThreshold: 0.7 };
  const result = await classifyCustomJudge(profile, { state: {}, questions: {} }, { fetch });
  expect(result.stopReason).toBe("error");
  expect(result.errorMessage).toBe("invalid-custom-classifier-response");
});
