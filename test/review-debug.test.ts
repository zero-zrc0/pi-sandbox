import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { AuditService } from "../src/audit";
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

describe("audit service", () => {
  it("uses per-call output and failure callbacks without retaining state", () => {
    const entries: Record<string, unknown>[] = [];
    const failures: string[] = [];
    AuditService.error("first", "approval", "one", { output: { write: event => entries.push(event) } });
    AuditService.debug({ sessionId: "second" }, {
      output: { write() { throw new Error("full"); } },
      onFailure: id => failures.push(id),
    });
    AuditService.debug({ sessionId: "third" }, { output: { write: event => entries.push(event) } });
    expect(entries).toEqual([
      { event: "approval_chain", kind: "error", sessionId: "first", area: "approval", detail: "one" },
      { sessionId: "third" },
    ]);
    expect(failures).toEqual(["second"]);
  });

  it("uses the caller's enabled flag and log location independently", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-audit-"));
    directories.push(agentDir);
    AuditService.error("same-id", "hidden", "ignored", { agentDir, enabled: false });
    AuditService.error("other", "approval", "one", { agentDir });
    AuditService.error("same-id", "execution", "two", { agentDir: join(agentDir, "second") });
    const read = (root: string) => JSON.parse(readFileSync(join(root, "logs", "debug.jsonl"), "utf8"));
    expect(read(agentDir)).toMatchObject({ sessionId: "other", area: "approval" });
    expect(read(join(agentDir, "second"))).toMatchObject({ sessionId: "same-id", area: "execution" });
  });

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

    observer.write({ kind: "publication", sessionId: "s1", mode: "auto-review" });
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
      { event: "approval_chain", kind: "publication", sessionId: "s1", mode: "auto-review" },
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

  it("writes one line per accepted call and review decision with its node and reason", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);

    observer.write({
      kind: "call-change",
      sessionId: "s1",

      stepKey: "step-1",

      changes: [
        {
          toolCallId: "c1",
          nodeId: "builtin/policy",
          revision: 4,
          decision: "deny",
          reason: { code: "SENSITIVE_PATH_DENIED", detail: "/etc/hosts" },
        },
        {
          toolCallId: "c2",
          nodeId: "builtin/policy",
          revision: 5,
          decision: "ask",
          reason: "structure:path:1 outside the sandbox",
        },
      ],
    });
    observer.write({
      kind: "review-change",
      sessionId: "s1",

      stepKey: "step-1",

      changes: [{ toolCallId: "c2", nodeId: "builtin/llm-approver", revision: 6, decision: "deny", reason: { code: "RULE_DENIED" } }],
    });

    expect(received).toEqual([
      {
        event: "approval_chain",
        kind: "call",
        sessionId: "s1",

        stepKey: "step-1",

        toolCallId: "c1",
        nodeId: "builtin/policy",
        revision: 4,
        decision: "deny",
        code: "SENSITIVE_PATH_DENIED",
        detail: "/etc/hosts",
      },
      {
        event: "approval_chain",
        kind: "call",
        sessionId: "s1",

        stepKey: "step-1",

        toolCallId: "c2",
        nodeId: "builtin/policy",
        revision: 5,
        decision: "ask",
        detail: "structure:path:1 outside the sandbox",
      },
      {
        event: "approval_chain",
        kind: "review",
        sessionId: "s1",

        stepKey: "step-1",

        toolCallId: "c2",
        nodeId: "builtin/llm-approver",
        revision: 6,
        decision: "deny",
        code: "RULE_DENIED",
      },
    ]);
  });

  it("keeps the most recent denial entries bounded per call", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);
    const identity = { sessionId: "s1", stepKey: "step"};
    observer.write({ ...identity, kind: "call-change", changes: Array.from({ length: 32 }, (_, index) => ({
      toolCallId: "call", nodeId: `earlier-${index}`, revision: index, decision: "ask" as const,
    })) });
    observer.write({ ...identity, kind: "call-change", changes: [{ toolCallId: "call", revision: 33,
      nodeId: "builtin/policy", decision: "deny", reason: { code: "RULE_DENIED" } }] });
    observer.write({ kind: "deny", sessionId: "s1", toolCallId: "call", toolName: "bash", reason: { code: "RULE_DENIED" } });
    expect(received.at(-1)).toMatchObject({ event: "deny", source: "chain", nodeId: "builtin/policy", stepKey: "step" });
  });

  it("attributes matching call ids independently across sessions", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);
    for (const [sessionId, nodeId] of [["s1", "node-a"], ["s2", "node-b"]] as const) {
      observer.write({ kind: "call-change", sessionId, stepKey: `step-${sessionId}`,
        changes: [{ toolCallId: "same-call", nodeId, revision: 1, decision: "deny", reason: { code: "RULE_DENIED" } }] });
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
      observer.write({ kind: "call-change", sessionId: "s1", stepKey: `step-${index}`,
        changes: [{ toolCallId: `call-${index}`, nodeId: "builtin/policy", revision: 1, decision: "deny", reason: { code: "RULE_DENIED" } }] });
    }
    observer.write({ kind: "step", sessionId: "s1", requestId: "r1", stepKey: "step-0",
      toolCallId: "call-0", toolName: "bash", decision: "deny",
      denials: [{ nodeId: "builtin/policy", reason: { code: "RULE_DENIED" } }] });
    observer.write({ kind: "deny", sessionId: "s1", toolCallId: "call-0", toolName: "bash", reason: { code: "RULE_DENIED" } });
    expect(received.at(-1)).toMatchObject({ event: "deny", source: "chain", nodeId: "builtin/policy", stepKey: "step-0" });
  });

  it("writes one deny line naming the tool, its arguments, the deciding node and the reason", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);

    observer.write({
      kind: "call-change",
      sessionId: "s1",

      stepKey: "step-1",

      changes: [{ toolCallId: "c1", nodeId: "builtin/policy", revision: 1, decision: "deny", reason: { code: "SENSITIVE_PATH_DENIED", detail: "/etc/hosts" } }],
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
      nodeId: "builtin/policy",
      stepKey: "step-1",
      code: "SENSITIVE_PATH_DENIED",
      detail: "/etc/hosts",
      reasons: [{ nodeId: "builtin/policy", code: "SENSITIVE_PATH_DENIED", detail: "/etc/hosts" }],
      arguments: { path: "/etc/hosts" },
    });
  });

  it("names the reviewer node when a call review denied the whole call", () => {
    const received: Record<string, unknown>[] = [];
    const observer = createReviewDebugAuditObserver((event) => received.push(event), () => true);

    observer.write({
      kind: "review-change",
      sessionId: "s1",

      stepKey: "step-2",

      changes: [{ toolCallId: "c6", nodeId: "builtin/human", revision: 2, decision: "deny", reason: { code: "HUMAN_DENIED" } }],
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
      reasons: [{ nodeId: "builtin/human", code: "HUMAN_DENIED" }],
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

      stepKey: "step-1",

      nodeId: "builtin/llm-approver",
      outcome: "timeout",
      reason: { code: "APPROVAL_TIMEOUT", detail: "builtin/llm-approver: timeout" },
    });
    observer.write({
      kind: "step",
      sessionId: "s1",
      requestId: "perm-1",
      stepKey: "step-1",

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
      decision: "deny",
      escalation: false,
    });

    expect(received).toEqual([{
      event: "approval_chain",
      kind: "human",
      sessionId: "s1",
      toolCallId: "c5",
      toolName: "bash",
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
