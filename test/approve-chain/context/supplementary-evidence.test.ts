import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { supplementaryEvidence, withSupplementaryEvidence } from "#approve-chain/services/context/supplementary-evidence";
import type { ApprovalEvidence, ChainCallMaterial, ReviewTranscriptEntry, ReviewView } from "#approve-chain/services/context/types";

const path = resolve("src/approve-chain/services/context/types.ts");
const otherPath = resolve("src/approve-chain/services/context/budget.ts");
const call = (id: string, name: string, args: Record<string, unknown>): ReviewTranscriptEntry => ({
  entryKey: `call:${id}`, sourceEntryId: `source-${id}`, kind: "tool_call", content: args,
  tool: { name, callId: id, part: "call" }, edited: false,
});
const result = (id: string, isError = false, truncated?: boolean): ReviewTranscriptEntry => ({
  entryKey: `result:${id}`, sourceEntryId: `result-${id}`, kind: "tool_result", content: "script contents",
  tool: { name: "read", callId: id, part: "result", isError, ...(truncated === undefined ? {} : { truncated }) }, edited: false,
});
const pending: ChainCallMaterial = { toolCallId: "pending", toolName: "bash", arguments: { command: "run" },
  decision: "ask", source: "policy", history: [], units: [],
  shellTargetReview: { targets: [{ requestedPath: path, actualPath: path, effect: "read" }], unknown: false } };

function search(transcript: ReviewTranscriptEntry[], selected: ApprovalEvidence[] = []) {
  const view: ReviewView = { owner: "owner", sessionId: "session", leafId: "leaf", branchRootId: "root",
    historyVersion: 0, captureSeq: 1, transcript, authorization: [], degraded: false };
  return supplementaryEvidence({ view, selected, calls: [pending], cwd: process.cwd() });
}

describe("supplementary evidence", () => {
  it("keeps a complete small read when another matching read cannot fit", () => {
    const view: ReviewView = { owner: "owner", sessionId: "s", historyVersion: 0, captureSeq: 1,
      branchRootId: "", leafId: "", authorization: [], degraded: false, transcript: [
        call("small", "read", { path }), result("small", false, false),
        call("large", "read", { path: otherPath }), { ...result("large", false, false), content: "x".repeat(5000) },
      ] };
    const calls = [pending, { ...pending, toolCallId: "other", arguments: { path: otherPath } }];
    const packed = withSupplementaryEvidence({ view, selected: [], calls },
      (reads, omitted) => ({ reads, omitted }), request => JSON.stringify(request).length < 1000);
    expect(packed.omitted).toBe(true);
    expect(packed.reads.map(read => read.toolCallId)).toEqual(["small"]);
    expect(packed.reads[0]?.result?.completeness).toBe("complete");
  });

  it("recovers a matching successful read with its original positions and completeness", () => {
    expect(search([call("r1", "read", { path }), result("r1", false, false)])).toEqual([{
      resource: path, toolCallId: "r1", callPosition: 0, resultPosition: 1,
      call: { toolName: "read", arguments: { path } },
      result: { text: "script contents", isError: false, completeness: "complete" },
    }]);
    expect(search([call("r1", "read", { path }), result("r1")])[0]?.result?.completeness).toBe("unknown");
    expect(search([call("r1", "read", { path, limit: 10 }), result("r1", false, false)])[0]?.result?.completeness).toBe("partial");
  });

  it("does not repeat evidence that is already in the selected window", () => {
    const selected: ApprovalEvidence[] = [
      { id: "call:r1", source: "tool", text: "call" }, { id: "result:r1", source: "tool", text: "result" },
    ];
    expect(search([call("r1", "read", { path }), result("r1", false, false)], selected)).toEqual([]);
    const [partial] = search([call("r1", "read", { path }), result("r1", false, false)], selected.slice(0, 1));
    expect(partial?.call).toBeUndefined();
    expect(partial?.result?.text).toBe("script contents");
  });

  it("rejects failed, changed, ambiguous or unresolvable history", () => {
    const read = call("r1", "read", { path });
    expect(search([read, result("r1", true)])).toEqual([]);
    expect(search([read, result("r1"), call("w1", "write", { path })])).toEqual([]);
    expect(search([read, call("w1", "write", { path }), result("r1")])).toEqual([]);
    expect(search([read, result("r1"), call("x", "bash", { command: "unknown" })])).toEqual([]);
    expect(search([call("r1", "read", { path: "relative.ts" }), result("r1")])).toEqual([]);
    expect(search([read, result("r1"), call("w2", "write", { path: otherPath })])).toHaveLength(1);
  });

  it("rejects edited reads and reads overlapping a write", () => {
    const read = call("r1", "read", { path });
    const write = call("w1", "write", { path });
    const writeResult: ReviewTranscriptEntry = { ...result("w1"), tool: { name: "write", callId: "w1", part: "result", isError: false } };
    expect(search([{ ...read, edited: true }, result("r1", false, false)])).toEqual([]);
    expect(search([read, { ...result("r1", false, false), edited: true }])).toEqual([]);
    expect(search([read, { ...result("r1", false, false), edited: true }, result("r1", false, false)])).toEqual([]);
    expect(search([write, read, result("r1", false, false), writeResult])).toEqual([]);
    expect(search([write, read, writeResult, result("r1", false, false)])).toEqual([]);
  });

  it("rejects evidence when a tool call or result ID occurs more than once", () => {
    const read = call("r1", "read", { path });
    const successful = result("r1", false, false);
    expect(search([read, successful, result("r1", true)])).toEqual([]);
    expect(search([read, { ...read, entryKey: "duplicate-call:r1" }, successful])).toEqual([]);
  });
});
