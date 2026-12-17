import { describe, expect, it } from "vitest";
import type { ReviewStepManifest } from "#approve-chain/services/context/types";
import { stepInputForEvent, type StepFactsEvent } from "../../src/host/review/step-facts";

const run = { toolCallId: "run", toolName: "bash", arguments: { command: "pwd" } };
const read = { toolCallId: "read", toolName: "read", arguments: { path: "notes.txt" } };
const manifest: ReviewStepManifest = {
  stepKey: "step-1", sourceEntryId: "entry-1", revision: 4, complete: true, directCalls: [run, read],
};
const event: StepFactsEvent = { sessionId: "session-1", toolCallId: run.toolCallId, toolName: run.toolName, input: run.arguments };
const hostExecutionRequest = { reason: "host execution requested", elevation: { tier: "host" as const } };

describe("stepInputForEvent", () => {
  it("builds immutable call facts from the complete manifest and attaches elevation only to the triggering call", () => {
    const input = stepInputForEvent({ event: { ...event, hostExecutionRequest }, manifest, registeredTools: ["bash", "read"] });
    expect(input).toEqual({
      sessionId: "session-1", stepKey: "step-1", sourceEntryId: "entry-1",
      calls: [{ ...run, hostExecutionRequest }, read],
    });
    expect(Object.isFrozen(input?.calls)).toBe(true);
    expect(Object.isFrozen(input?.calls[0]?.arguments)).toBe(true);
  });

  it("excludes a sibling Pi already blocked", () => {
    const input = stepInputForEvent({ event, manifest, failedBeforeExecution: new Set(["read"]) });
    expect(input?.calls).toEqual([run]);
  });

  it("matches arguments independently of JSON key order", () => {
    const input = stepInputForEvent({
      event: { ...event, input: { timeout: 1, command: "pwd" } },
      manifest: { ...manifest, directCalls: [{ ...run, arguments: { command: "pwd", timeout: 1 } }, read] },
    });
    expect(input?.calls).toHaveLength(2);
  });

  it.each([
    { name: "negative manifest revision", manifest: { ...manifest, revision: -1 }, event },
    { name: "fractional manifest revision", manifest: { ...manifest, revision: 1.5 }, event },
    { name: "different tool name", manifest, event: { ...event, toolName: "read" } },
    { name: "different arguments", manifest, event: { ...event, input: { command: "ls" } } },
  ])("rejects $name", ({ manifest: invalidManifest, event: invalidEvent }) => {
    expect(stepInputForEvent({ event: invalidEvent, manifest: invalidManifest })).toBeUndefined();
  });

  it("rejects an unregistered tool in the event or the manifest", () => {
    expect(stepInputForEvent({ event, manifest, registeredTools: ["read"] })).toBeUndefined();
    expect(stepInputForEvent({ event, manifest, registeredTools: ["bash"] })).toBeUndefined();
  });

  it("uses the rewritten arguments of a certified call and leaves sibling facts out", () => {
    const input = stepInputForEvent({
      manifest,
      event: { ...event, input: { command: "/resolved/pwd" } },
      sanctionedArgumentRewrite: call => call.toolCallId === run.toolCallId,
    });
    expect(input).toEqual({
      sessionId: "session-1", stepKey: "call:run", sourceEntryId: "run",
      calls: [{ ...run, arguments: { command: "/resolved/pwd" } }],
    });
  });

  it.each([
    undefined,
    { ...manifest, complete: false },
    { ...manifest, directCalls: [] },
    { ...manifest, directCalls: [read] },
  ])("uses a single call when the manifest cannot establish a batch", (incomplete) => {
    const input = stepInputForEvent({ event: { ...event, hostExecutionRequest }, manifest: incomplete });
    expect(input).toEqual({
      sessionId: "session-1", stepKey: "call:run", sourceEntryId: "run",
      calls: [{ ...run, hostExecutionRequest }],
    });
  });

  it("keeps a nested call independent of the assistant's direct calls", () => {
    const input = stepInputForEvent({ event: { ...event, parentToolCallId: "parent" }, manifest });
    expect(input?.stepKey).toBe("call:run");
    expect(input?.calls).toEqual([{ ...run, parentToolCallId: "parent" }]);
  });

  it.each([
    { sessionId: "" }, { toolCallId: "" }, { toolName: " " }, { parentToolCallId: "run" },
    { input: null }, { input: "pwd" }, { input: ["pwd"] }, { input: new Date(0) }, { input: { invalid: 1n } },
  ])("rejects invalid event facts", (invalid) => {
    expect(stepInputForEvent({ event: { ...event, ...invalid }, manifest })).toBeUndefined();
  });

  it("rejects cyclic arguments and duplicate tool IDs", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(stepInputForEvent({ event: { ...event, input: cyclic } })).toBeUndefined();
    expect(stepInputForEvent({ event, manifest: { ...manifest, directCalls: [run, run] } })).toBeUndefined();
  });
});
