import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  boundedDebugPayload,
  createReviewDebugAuditObserver,
  createReviewDebugReporter,
  writeReviewDebug,
} from "../src/review-debug";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("review debug log", () => {
  it("is silent without a caller-provided sink and forwards to an explicit sink", () => {
    const event = { event: "review_end" };
    const silent = createReviewDebugReporter();
    expect(() => silent(event)).not.toThrow();

    const received: Record<string, unknown>[] = [];
    const report = createReviewDebugReporter({ write: (entry) => received.push(entry) });
    report(event);

    expect(received).toEqual([event]);
  });

  it("rotates a full log and preserves its contents", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-sandbox-log-"));
    directories.push(root);
    const directory = join(root, "logs");
    const file = join(directory, "debug.jsonl");
    writeReviewDebug({ event: "first" }, file);
    writeFileSync(file, "x".repeat(5 * 1024 * 1024));
    writeReviewDebug({ event: "second" }, file);
    const archive = readdirSync(directory).find((name) => name !== "debug.jsonl");
    expect(archive).toBeDefined();
    expect(archive!.endsWith(".jsonl")).toBe(true);
    expect(readFileSync(join(directory, archive!), "utf8")).toHaveLength(5 * 1024 * 1024);
    expect(JSON.parse(readFileSync(file, "utf8")).event).toBe("second");
  });

  it("keeps an oversized entry within the file limit", () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-sandbox-log-"));
    directories.push(directory);
    const file = join(directory, "debug.jsonl");
    writeReviewDebug({ payload: "x".repeat(5 * 1024 * 1024) }, file);
    expect(JSON.parse(readFileSync(file, "utf8")).event).toBe("log-entry-too-large");
  });

  it("passes small payloads through and turns an oversized one into a preview", () => {
    const payload = { messages: [{ role: "user", content: "review me" }] };
    expect(boundedDebugPayload(payload)).toBe(payload);

    const bounded = boundedDebugPayload({ text: "x".repeat(2 * 1024 * 1024) });
    expect(bounded).toMatchObject({ truncated: true });
    expect((bounded as { preview: string }).preview.length).toBe(4_000);
    expect(() => JSON.stringify(bounded)).not.toThrow();
  });
});

describe("review debug audit observer", () => {
  it("records publication, invalidate, execution and session-decision events", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);

    observer.write({ kind: "publication", sessionId: "s1", generation: 3, mode: "auto-review" });
    observer.write({ kind: "invalidate", sessionId: "s1", reason: "before-agent-start" });
    observer.write({ kind: "execution", sessionId: "s1", phase: "start", toolCallId: "c1", toolName: "bash" });
    observer.write({
      kind: "execution",
      sessionId: "s1",
      phase: "end",
      toolCallId: "c1",
      toolName: "bash",
      parentToolCallId: "c0",
      isError: true,
    });
    observer.write({
      kind: "session-decision",
      sessionId: "s1",
      toolCallId: "c2",
      toolName: "read",
      decision: "allow",
      requestId: "perm-1",
    });

    expect(received).toEqual([
      { event: "approval_chain", kind: "publication", sessionId: "s1", generation: 3, mode: "auto-review" },
      { event: "approval_chain", kind: "invalidate", sessionId: "s1", reason: "before-agent-start" },
      { event: "approval_chain", kind: "execution", sessionId: "s1", phase: "start", toolCallId: "c1", toolName: "bash" },
      {
        event: "approval_chain",
        kind: "execution",
        sessionId: "s1",
        phase: "end",
        toolCallId: "c1",
        toolName: "bash",
        parentToolCallId: "c0",
        isError: true,
      },
      {
        event: "approval_chain",
        kind: "session-decision",
        sessionId: "s1",
        toolCallId: "c2",
        toolName: "read",
        decision: "allow",
        requestId: "perm-1",
      },
    ]);
  });

  it("writes one line per accepted unit and review decision with its node and reason", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);

    observer.write({
      kind: "unit-change",
      sessionId: "s1",
      generation: 1,
      stepKey: "step-1",
      captureDigest: "digest",
      changes: [
        {
          toolCallId: "c1",
          unitId: "c1:u0",
          nodeId: "builtin/decision",
          decision: "deny",
          reason: { code: "SENSITIVE_PATH_DENIED", detail: "/etc/hosts" },
        },
        {
          toolCallId: "c1",
          unitId: "c1:u1",
          nodeId: "builtin/decision",
          decision: "ask",
          reason: "structure:path:1 outside the sandbox",
        },
      ],
    });
    observer.write({
      kind: "review-change",
      sessionId: "s1",
      generation: 1,
      stepKey: "step-1",
      captureDigest: "digest",
      changes: [{ toolCallId: "c1", unitId: "c1:u1", nodeId: "builtin/llm-approver", decision: "deny", reason: { code: "RULE_DENIED" } }],
    });

    expect(received).toEqual([
      {
        event: "approval_chain",
        kind: "unit",
        sessionId: "s1",
        generation: 1,
        stepKey: "step-1",
        captureDigest: "digest",
        toolCallId: "c1",
        unitId: "c1:u0",
        nodeId: "builtin/decision",
        decision: "deny",
        code: "SENSITIVE_PATH_DENIED",
        detail: "/etc/hosts",
      },
      {
        event: "approval_chain",
        kind: "unit",
        sessionId: "s1",
        generation: 1,
        stepKey: "step-1",
        captureDigest: "digest",
        toolCallId: "c1",
        unitId: "c1:u1",
        nodeId: "builtin/decision",
        decision: "ask",
        detail: "structure:path:1 outside the sandbox",
      },
      {
        event: "approval_chain",
        kind: "review",
        sessionId: "s1",
        generation: 1,
        stepKey: "step-1",
        captureDigest: "digest",
        toolCallId: "c1",
        unitId: "c1:u1",
        nodeId: "builtin/llm-approver",
        decision: "deny",
        code: "RULE_DENIED",
      },
    ]);
  });

  it("attributes a denial after a call has more than 32 earlier unit changes", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);
    const identity = { sessionId: "s1", generation: 1, stepKey: "step", captureDigest: "digest" };
    observer.write({ ...identity, kind: "unit-change", changes: Array.from({ length: 32 }, (_, index) => ({
      toolCallId: "call", unitId: `unit-${index}`, nodeId: "structure-analysis", decision: "ask" as const,
    })) });
    observer.write({ ...identity, kind: "unit-change", changes: [{ toolCallId: "call", unitId: "unit-31",
      nodeId: "builtin/decision", decision: "deny", reason: { code: "RULE_DENIED" } }] });
    observer.write({ kind: "deny", sessionId: "s1", toolCallId: "call", toolName: "bash", reason: { code: "RULE_DENIED" } });
    expect(received.at(-1)).toMatchObject({ event: "deny", source: "chain", nodeId: "builtin/decision", stepKey: "step" });
  });

  it("attributes matching call ids independently across sessions", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);
    for (const [sessionId, nodeId] of [["s1", "node-a"], ["s2", "node-b"]] as const) {
      observer.write({ kind: "unit-change", sessionId, generation: 1, stepKey: `step-${sessionId}`, captureDigest: "digest",
        changes: [{ toolCallId: "same-call", unitId: "unit", nodeId, decision: "deny", reason: { code: "RULE_DENIED" } }] });
    }
    for (const sessionId of ["s1", "s2"]) {
      observer.write({ kind: "deny", sessionId, toolCallId: "same-call", toolName: "bash", reason: { code: "RULE_DENIED" } });
    }
    expect(received.filter(event => event.event === "deny")).toMatchObject([
      { sessionId: "s1", source: "chain", nodeId: "node-a", stepKey: "step-s1" },
      { sessionId: "s2", source: "chain", nodeId: "node-b", stepKey: "step-s2" },
    ]);
  });

  it("keeps denial attribution for a delayed call after other batches settle", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);
    for (let index = 0; index < 513; index += 1) {
      observer.write({ kind: "unit-change", sessionId: "s1", generation: 1, stepKey: `step-${index}`, captureDigest: "digest",
        changes: [{ toolCallId: `call-${index}`, unitId: "unit", nodeId: "builtin/decision", decision: "deny", reason: { code: "RULE_DENIED" } }] });
    }
    observer.write({ kind: "step", sessionId: "s1", requestId: "r1", generation: 1, stepKey: "step-0", captureDigest: "digest",
      toolCallId: "call-0", toolName: "bash", decision: "deny",
      denials: [{ unitId: "unit", nodeId: "builtin/decision", reason: { code: "RULE_DENIED" } }] });
    observer.write({ kind: "deny", sessionId: "s1", toolCallId: "call-0", toolName: "bash", reason: { code: "RULE_DENIED" } });
    expect(received.at(-1)).toMatchObject({ event: "deny", source: "chain", nodeId: "builtin/decision", stepKey: "step-0" });
  });

  it("writes one deny line naming the tool, its arguments, the deciding node and the reason", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);

    observer.write({
      kind: "unit-change",
      sessionId: "s1",
      generation: 1,
      stepKey: "step-1",
      captureDigest: "digest",
      changes: [{ toolCallId: "c1", unitId: "c1:u0", nodeId: "builtin/decision", decision: "deny", reason: { code: "SENSITIVE_PATH_DENIED", detail: "/etc/hosts" } }],
    });
    observer.write({
      kind: "deny",
      sessionId: "s1",
      toolCallId: "c1",
      toolName: "read",
      arguments: { path: "/etc/hosts" },
      reason: { code: "SENSITIVE_PATH_DENIED", detail: "/etc/hosts" },
    });

    expect(received.at(-1)).toEqual({
      event: "deny",
      sessionId: "s1",
      toolCallId: "c1",
      toolName: "read",
      source: "chain",
      nodeId: "builtin/decision",
      stepKey: "step-1",
      code: "SENSITIVE_PATH_DENIED",
      detail: "/etc/hosts",
      reasons: [{ unitId: "c1:u0", nodeId: "builtin/decision", code: "SENSITIVE_PATH_DENIED", detail: "/etc/hosts" }],
      arguments: { path: "/etc/hosts" },
    });
  });

  it("names the reviewer node when a call review denied the whole call", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);

    observer.write({
      kind: "review-change",
      sessionId: "s1",
      generation: 1,
      stepKey: "step-2",
      captureDigest: "digest",
      changes: [{ toolCallId: "c6", unitId: "c6:u0", nodeId: "builtin/human", decision: "deny", reason: { code: "HUMAN_DENIED" } }],
    });
    observer.write({
      kind: "deny",
      sessionId: "s1",
      toolCallId: "c6",
      toolName: "bash",
      arguments: { command: "ls" },
      reason: { code: "HUMAN_DENIED" },
    });

    expect(received.at(-1)).toEqual({
      event: "deny",
      sessionId: "s1",
      toolCallId: "c6",
      toolName: "bash",
      source: "chain",
      nodeId: "builtin/human",
      stepKey: "step-2",
      code: "HUMAN_DENIED",
      reasons: [{ unitId: "c6:u0", nodeId: "builtin/human", code: "HUMAN_DENIED" }],
      arguments: { command: "ls" },
    });
  });

  it("marks a block that never reached a chain node as a boundary deny", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);

    observer.write({
      kind: "deny",
      sessionId: "s1",
      toolCallId: "c2",
      toolName: "bash",
      arguments: { command: "rm -rf /" },
      reason: { code: "SANDBOX_DENIED" },
    });

    expect(received).toEqual([{
      event: "deny",
      sessionId: "s1",
      toolCallId: "c2",
      toolName: "bash",
      source: "boundary",
      code: "SANDBOX_DENIED",
      arguments: { command: "rm -rf /" },
    }]);
  });

  it("records a node fault, a blocked step and an error with their reason", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);

    observer.write({
      kind: "chain-node",
      sessionId: "s1",
      generation: 1,
      stepKey: "step-1",
      captureDigest: "digest",
      nodeId: "builtin/llm-approver",
      outcome: "timeout",
      reason: { code: "APPROVAL_TIMEOUT", detail: "builtin/llm-approver: timeout" },
    });
    observer.write({
      kind: "step",
      sessionId: "s1",
      requestId: "perm-1",
      stepKey: "step-1",
      captureDigest: "d",
      generation: 1,
      toolCallId: "c3",
      toolName: "bash",
      decision: "blocked",
      reason: { code: "APPROVAL_TIMEOUT", detail: "deadline" },
    });
    observer.write({ kind: "error", sessionId: "s1", area: "tool-call", detail: "sink failed" });

    expect(received).toEqual([
      expect.objectContaining({
        event: "approval_chain",
        kind: "chain-node",
        nodeId: "builtin/llm-approver",
        outcome: "timeout",
        code: "APPROVAL_TIMEOUT",
        detail: "builtin/llm-approver: timeout",
      }),
      expect.objectContaining({
        event: "approval_chain",
        kind: "step",
        toolName: "bash",
        decision: "blocked",
        code: "APPROVAL_TIMEOUT",
        detail: "deadline",
      }),
      { event: "approval_chain", kind: "error", sessionId: "s1", area: "tool-call", detail: "sink failed" },
    ]);
  });

  it("bounds an oversized argument snapshot and keeps the deny line readable", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);

    observer.write({
      kind: "deny",
      sessionId: "s1",
      toolCallId: "c4",
      toolName: "write",
      arguments: { path: "note.txt", content: "x".repeat(32 * 1024) },
    });

    const line = received[0] as { arguments: { truncated: boolean; bytes: number; preview: string } };
    expect(line.arguments.truncated).toBe(true);
    expect(line.arguments.bytes).toBeGreaterThan(16 * 1024);
    expect(line.arguments.preview.length).toBe(2_000);
  });

  it("names the human prompt tool on the human line", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);

    observer.write({
      kind: "human",
      sessionId: "s1",
      toolCallId: "c5",
      toolName: "bash",
      askFor: "allow",
      decision: "deny",
      escalation: false,
    });

    expect(received).toEqual([{
      event: "approval_chain",
      kind: "human",
      sessionId: "s1",
      toolCallId: "c5",
      toolName: "bash",
      askFor: "allow",
      decision: "deny",
      escalation: false,
    }]);
  });

  it("skips events for a session with the debug node disabled", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => false);
    observer.write({ kind: "invalidate", sessionId: "s1", reason: "before-agent-start" });
    expect(received).toEqual([]);
  });
});
