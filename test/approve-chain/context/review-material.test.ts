import { describe, expect, it } from "vitest";
import { reviewMaterial } from "#approve-chain/services/context/review-material";
import type { ChainCallMaterial, ReviewerSessionFacts } from "#approve-chain/services/context/types";

const facts: ReviewerSessionFacts = {
  view: { owner: "owner", sessionId: "session", historyVersion: 1, captureSeq: 2, leafId: "leaf",
    branchRootId: "root", transcript: [], authorization: [], degraded: false },
  revisions: { owner: 0, navigation: 0, authorization: 0, projectRules: 0, intent: 0 },
  mode: "auto-review", execution: { cwd: "/project", workspace: "/session" },
};
const call = (toolCallId: string): ChainCallMaterial => ({ toolCallId, toolName: "read", arguments: { path: "file" },
  decision: "ask", source: "policy", history: [], units: [] });

describe("shared reviewer material", () => {
  it("only shows the baseline captured for the corresponding call", () => {
    const grant = { path: "/project", granularity: "directory", access: "write" } as const;
    const baselines = new Map([["one", { filesystem: [grant], network: "none" as const }]]);
    const material = reviewMaterial({ mode: facts.mode, execution: { ...facts.execution, baselines },
      guidance: [], messages: [], messagesOmitted: false, supplementaryEvidence: [], calls: [call("one"), call("two")] });
    expect(material.pendingCalls[0]?.sandboxBaseline).toEqual({ writable: [grant], restrictions: [], network: "none" });
    expect(material.pendingCalls[1]).not.toHaveProperty("sandboxBaseline");
    expect(material.execution).not.toHaveProperty("baselines");
  });

  it("retains chronological messages and places the current calls after the stable history", () => {
    const messages = [
      { id: "u", source: "user" as const, sourceEntryId: "u", text: "first" },
      { id: "a", source: "assistant" as const, text: "answer" },
      { id: "u2", source: "user" as const, sourceEntryId: "u2", text: "second" },
    ];
    const common = { mode: facts.mode, execution: facts.execution, guidance: [{ path: "AGENTS.md", content: "instructions", trusted: true }],
      messages, messagesOmitted: false, supplementaryEvidence: [] };
    const first = reviewMaterial({ ...common, calls: [call("one")] });
    const second = reviewMaterial({ ...common, calls: [call("two")] });
    expect(first.messages).toEqual(messages);
    expect(first.execution).toEqual({ mode: "auto-review", cwd: "/project", workspace: "/session" });
    expect(first.pendingCalls[0]).toMatchObject({ id: "c0", toolCallId: "one" });
    expect(JSON.stringify(first).split('"execution"')[0]).toBe(JSON.stringify(second).split('"execution"')[0]);
    expect(JSON.stringify(first)).not.toContain("captureSeq");
  });

  it("keeps internal revision counters out of model-visible project rules and call history", () => {
    const pending: ChainCallMaterial = { ...call("one"),
      history: [{ revision: 12, nodeId: "policy", priority: null, decision: "ask" }],
      review: { revision: 13, nodeId: "reviewer", decision: "deny" } };
    const material = reviewMaterial({ mode: facts.mode, guidance: [], messages: [], messagesOmitted: false,
      calls: [pending], supplementaryEvidence: [], projectRules: { rulesRevision: 5, intentRevision: 6, rules: [] } });
    expect(material.projectRules).toEqual({ rules: [] });
    expect(material.pendingCalls[0]?.history[0]).not.toHaveProperty("revision");
    expect(material.pendingCalls[0]?.review).not.toHaveProperty("revision");
  });
});
