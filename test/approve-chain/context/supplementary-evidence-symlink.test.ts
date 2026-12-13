import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import type { ChainCallMaterial, ReviewView } from "#approve-chain/services/context/types";

vi.mock("#sandbox/filesystem/path", async importOriginal => {
  const actual = await importOriginal<typeof import("#sandbox/filesystem/path")>();
  return { ...actual, resolveHostPathIdentity: (path: string) => path.replace("alias.ts", "target.ts") };
});

import { supplementaryEvidence } from "#approve-chain/services/context/supplementary-evidence";

it("does not attach an old read through a currently resolved alias as evidence of the current target", () => {
  const alias = resolve("alias.ts");
  const target = resolve("target.ts");
  const view: ReviewView = { owner: "owner", sessionId: "session", leafId: "leaf", branchRootId: "root",
    historyVersion: 0, captureSeq: 1, authorization: [], degraded: false, transcript: [
      { entryKey: "call:r1", sourceEntryId: "a1", kind: "tool_call", content: { path: alias }, edited: false,
        tool: { name: "read", callId: "r1", part: "call" } },
      { entryKey: "result:r1", sourceEntryId: "r1", kind: "tool_result", content: "old content", edited: false,
        tool: { name: "read", callId: "r1", part: "result", isError: false, truncated: false } },
    ] };
  const pending: ChainCallMaterial = { toolCallId: "pending", toolName: "read", arguments: { path: target },
    decision: "ask", source: "policy", history: [], units: [] };
  expect(supplementaryEvidence({ view, selected: [], calls: [pending] })).toEqual([]);
});
