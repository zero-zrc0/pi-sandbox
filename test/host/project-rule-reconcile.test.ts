import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReviewView } from "#approve-chain/services/context/types";
import type { ProjectRulesService } from "#approve-chain/services/policy/project-rules/service";
import type { PermissionPublication } from "../../src/host/session/state";
import { reconcileProjectRules } from "../../src/host/project-rules/reconcile";

const view: ReviewView = { owner: "user", sessionId: "session", historyVersion: 1, captureSeq: 1,
  leafId: "leaf", branchRootId: "root", transcript: [], degraded: false,
  authorization: [{ id: "auth", sourceEntryId: "entry", text: "continue the previous task" }] };
const publication = { learningModel: { contextWindow: 4096, maxTokens: 512 } } as PermissionPublication;
const rules = { capture: async () => ({ revision: 1, intentRevision: 1,
  snapshot: () => ({ revision: 1, intentRevision: 1, rules: [] }) }),
  list: async () => ({ kind: "available", revision: 1, rules: [] }) } as unknown as ProjectRulesService;

function fixture(response: unknown) {
  const stream = vi.fn(() => ({ result: async () => response }));
  const ctx = { modelRegistry: { streamSimple: stream } } as unknown as ExtensionContext;
  return { ctx, stream, run: (overrides: Partial<Parameters<typeof reconcileProjectRules>[0]> = {}) =>
    reconcileProjectRules({ ctx, view, publication, rules, signal: new AbortController().signal, ...overrides }) };
}

describe("project rule intent reconciliation", () => {
  it("accepts only a complete, confident result and sends all user evidence", async () => {
    const f = fixture({ stopReason: "stop", content: [{ type: "text", text: '{"outcome":"still-applicable","confidence":0.98}' }] });
    await expect(f.run()).resolves.toBe("still-applicable");
    expect(JSON.stringify(f.stream.mock.calls)).toContain("continue the previous task");
  });

  it("can suspend rules when the user changes the task", async () => {
    const f = fixture({ stopReason: "stop", content: [{ type: "text", text: '{"outcome":"current-task-paused","confidence":0.99}' }] });
    await expect(f.run()).resolves.toBe("current-task-paused");
  });

  it.each([
    { stopReason: "length", content: [{ type: "text", text: '{"outcome":"still-applicable","confidence":1}' }] },
    { stopReason: "stop", content: [{ type: "text", text: '{"outcome":"still-applicable","confidence":0.7}' }] },
    { stopReason: "stop", content: [{ type: "text", text: '{"outcome":"still-applicable","confidence":1,"extra":true}' }] },
    { stopReason: "toolUse", content: [] },
  ])("rejects incomplete or uncertain model results", async response => {
    await expect(fixture(response).run()).rejects.toThrow();
  });

  it("does not open a rule gate when user image evidence is unavailable", async () => {
    const f = fixture({ stopReason: "stop", content: [{ type: "text", text: '{"outcome":"still-applicable","confidence":1}' }] });
    const imageView: ReviewView = { ...view, authorization: [{ ...view.authorization[0]!, images: [{ type: "image", data: "abc", mimeType: "image/png" }] }] };
    await expect(f.run({ view: imageView })).rejects.toThrow();
    expect(f.stream).not.toHaveBeenCalled();
  });

  it("includes user images for an image-capable reviewer", async () => {
    const f = fixture({ stopReason: "stop", content: [{ type: "text", text: '{"outcome":"still-applicable","confidence":1}' }] });
    const imageView: ReviewView = { ...view, authorization: [{ ...view.authorization[0]!, images: [{ type: "image", data: "abc", mimeType: "image/png" }] }] };
    const imagePublication = { learningModel: { contextWindow: 4096, maxTokens: 512, input: ["text", "image"] } } as unknown as PermissionPublication;
    await expect(f.run({ view: imageView, publication: imagePublication })).resolves.toBe("still-applicable");
    expect(JSON.stringify(f.stream.mock.calls)).toContain('"data":"abc"');
  });

  it("returns on cancellation even when the provider never settles", async () => {
    const signal = new AbortController();
    const ctx = { modelRegistry: { streamSimple: () => ({ result: () => new Promise(() => undefined) }) } } as unknown as ExtensionContext;
    const pending = reconcileProjectRules({ ctx, view, publication, rules, signal: signal.signal });
    await Promise.resolve();
    signal.abort();
    await expect(pending).rejects.toThrow();
  });
});
