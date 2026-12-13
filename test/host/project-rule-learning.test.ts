import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { captureStep, type CallState } from "#approve-chain/contracts";
import type { ChainCallFacts } from "#approve-chain/nodes/policy/evaluation/facts";
import type { ReviewView } from "#approve-chain/services/context/types";
import { FileProjectRulesStore } from "#approve-chain/services/policy/project-rules/storage";
import type { PermissionPublication } from "../../src/host/session/state";
import { createProjectRuleLearning } from "../../src/host/project-rules/learning";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("project rule learning composition", () => {
  it("commits a final model approval using captured host facts and applies it to the next batch", async () => {
    const directory = mkdtempSync(join(tmpdir(), "rule-composition-"));
    dirs.push(directory);
    const identity = { rootPath: directory, displayName: "project", slug: "project" };
    const store = new FileProjectRulesStore({ directory, filePath: join(directory, "rules.json"),
      lockPath: join(directory, "rules.lock"), identity });
    const ctx = { cwd: directory, sessionManager: { getSessionId: () => "session-1" } } as unknown as ExtensionContext;
    const tool = { name: "read", description: "Read a file", parameters: { type: "object" }, exposure: "direct",
      sourceInfo: { path: "builtin:read", source: "builtin", scope: "user", origin: "top-level" } } as ReturnType<ExtensionAPI["getAllTools"]>[number];
    let resolveReconciliation: ((value: "still-applicable" | "current-task-paused") => void) | undefined;
    const session = createProjectRuleLearning({ identity, store, tools: () => [tool],
      execution: () => ({ platform: "linux", sandbox: { enabled: true, backend: "test", configuration: {} } }),
      judge: () => "judge-1", reconcile: () => new Promise(resolve => { resolveReconciliation = resolve; }) }).create({ sessionId: "session-1", now: Date.now, ctx });
    const publication = { learningEnabled: true, mode: "auto-review" } as PermissionPublication;
    const view: ReviewView = { owner: "user-1", sessionId: "session-1", historyVersion: 1, captureSeq: 1,
      leafId: "leaf", branchRootId: "root", transcript: [], degraded: false,
      authorization: [{ id: "auth", sourceEntryId: "entry-1", text: "以后允许读取 file.txt" }] };
    const capture = captureStep({ stepKey: "step-1", sessionId: "session-1", sourceEntryId: "source", manifestRevision: 0,
      complete: true, directCalls: [{ toolCallId: "call-1", toolName: "read", arguments: { path: "file.txt" } }] });
    if (!capture.ok) throw new Error(capture.reason);
    const call = { toolCallId: "call-1", toolName: "read", arguments: { path: "file.txt" },
      units: [{ unitId: "u1", reason: "read" }] } as unknown as CallState;
    const facts: ChainCallFacts = { toolCallId: "call-1", toolName: "read", units: [
      { unitId: "u1", toolName: "read", access: [{ kind: "read", path: "file.txt" }] },
    ] };
    try {
      const first = await session.policyForStep!({ ctx, capture: capture.capture, publication, mode: "auto-review", view });
      expect(await first.policy!({ call, facts, step: { selectedFilePaths: { [call.toolCallId]: join(directory, "file.txt") } } as never })).toBe("none");
      const revisions = { owner: 1, navigation: 1, authorization: 1, projectRules: first.rulesRevision, intent: first.intentRevision };
      const attemptId = session.model!.beginAttempt();
      expect(session.model!.stage(attemptId, "call-1", { create: [{ effect: "allow", scope: "exact_action",
        actionRef: "current-action", sourceEntryId: "entry-1", quote: "以后允许读取 file.txt", confidence: 0.95 }] })).toBe(1);
      session.model!.accept({ attemptId, stepKey: "step-1", sessionId: "session-1", call, view, revisions,
        mode: "auto-review", verdict: "allow" });
      const result = await session.stepRunner!.finalize({ stepKey: "step-1", sessionId: "session-1", owner: "user-1",
        calls: [{ ...call, decision: "allow" }], mode: "auto-review", revisions, signal: new AbortController().signal,
        deadline: Date.now() + 10_000 });
      expect(result).toMatchObject({ ok: true, committed: true });
      const loaded = await store.load();
      expect(loaded.kind).toBe("available");
      const next = await session.policyForStep!({ ctx, capture: capture.capture, publication, mode: "auto-review", view });
      expect(await next.policy!({ call, facts, step: { selectedFilePaths: { [call.toolCallId]: join(directory, "file.txt") } } as never })).toBe("allow");
      expect(await next.policy!({ call, facts, step: { selectedFilePaths: { [call.toolCallId]: join(directory, "other.txt") } } as never })).toBe("none");
      expect(next.rulesRevision).toBe(1);
      const changedMode = await session.policyForStep!({ ctx, capture: capture.capture, publication, mode: "default", view });
      expect(await changedMode.policy!({ call, facts, step: { selectedFilePaths: { [call.toolCallId]: join(directory, "file.txt") } } as never })).toBe("none");
      session.onUserInput!();
      const waiting = await session.policyForStep!({ ctx, capture: capture.capture, publication, mode: "auto-review", view });
      expect(await waiting.policy!({ call, facts, step: { selectedFilePaths: { [call.toolCallId]: join(directory, "file.txt") } } as never })).toBe("none");
      expect(await next.policy!({ call, facts, step: { selectedFilePaths: { [call.toolCallId]: join(directory, "file.txt") } } as never })).toBe("allow");
      expect(resolveReconciliation).toBeDefined();
      resolveReconciliation!("still-applicable");
      await vi.waitFor(async () => {
        const after = await session.policyForStep!({ ctx, capture: capture.capture, publication, mode: "auto-review", view });
        expect(await after.policy!({ call, facts, step: { selectedFilePaths: { [call.toolCallId]: join(directory, "file.txt") } } as never })).toBe("allow");
      });
      session.onUserInput!();
      resolveReconciliation = undefined;
      await session.policyForStep!({ ctx, capture: capture.capture, publication, mode: "auto-review", view });
      const stale = resolveReconciliation!;
      session.onUserInput!();
      stale("still-applicable");
      const afterNewInput = await session.policyForStep!({ ctx, capture: capture.capture, publication, mode: "auto-review", view });
      expect(await afterNewInput.policy!({ call, facts, step: { selectedFilePaths: { [call.toolCallId]: join(directory, "file.txt") } } as never })).toBe("none");
      if (loaded.kind !== "available") throw new Error("rule was not stored");
      const ruleId = loaded.file.rules[0]!.id;
      const revokeQuote = `以后撤销规则 ${ruleId}`;
      const revokeView: ReviewView = { ...view, captureSeq: 2, historyVersion: 2,
        authorization: [...view.authorization, { id: "auth-revoke", sourceEntryId: "entry-revoke", text: revokeQuote }] };
      session.onUserInput!();
      const revoking = await session.policyForStep!({ ctx, capture: capture.capture, publication, mode: "auto-review", view: revokeView });
      expect(await revoking.policy!({ call, facts, step: { selectedFilePaths: { [call.toolCallId]: join(directory, "file.txt") } } as never })).toBe("none");
      const revokeRevisions = { owner: 1, navigation: 1, authorization: 2,
        projectRules: revoking.rulesRevision, intent: revoking.intentRevision };
      const revokeAttempt = session.model!.beginAttempt();
      expect(session.model!.stage(revokeAttempt, "call-1", { revoke: [{ ruleId, sourceEntryId: "entry-revoke",
        quote: revokeQuote, confidence: 0.95 }] })).toBe(1);
      session.model!.accept({ attemptId: revokeAttempt, stepKey: "step-1", sessionId: "session-1", call, view: revokeView,
        revisions: revokeRevisions, mode: "auto-review", verdict: "allow" });
      const revoked = await session.stepRunner!.finalize({ stepKey: "step-1", sessionId: "session-1", owner: "user-1",
        calls: [{ ...call, decision: "allow" }], mode: "auto-review", revisions: revokeRevisions,
        signal: new AbortController().signal, deadline: Date.now() + 10_000 });
      expect(revoked).toMatchObject({ ok: true, committed: true });
      const afterRevoke = await store.load();
      expect(afterRevoke.kind === "available" && afterRevoke.file.rules[0]?.status).toBe("revoked");
    } finally { session.dispose(); }
  });

  it("learns an explicit persistent denial only after the final call remains denied", async () => {
    const directory = mkdtempSync(join(tmpdir(), "rule-denial-"));
    dirs.push(directory);
    const identity = { rootPath: directory, displayName: "project", slug: "project" };
    const store = new FileProjectRulesStore({ directory, filePath: join(directory, "rules.json"), lockPath: join(directory, "rules.lock"), identity });
    const ctx = { cwd: directory, sessionManager: { getSessionId: () => "session-1" } } as unknown as ExtensionContext;
    const tool = { name: "read", description: "Read a file", parameters: { type: "object" }, exposure: "direct",
      sourceInfo: { path: "builtin:read", source: "builtin", scope: "user", origin: "top-level" } } as ReturnType<ExtensionAPI["getAllTools"]>[number];
    const session = createProjectRuleLearning({ identity, store, tools: () => [tool],
      execution: () => ({ platform: "linux", sandbox: { enabled: true, backend: "test", configuration: {} } }),
      judge: () => "judge-1", reconcile: async () => "current-task-paused" }).create({ sessionId: "session-1", now: Date.now, ctx });
    const publication = { learningEnabled: true, mode: "auto-review" } as PermissionPublication;
    const view: ReviewView = { owner: "user-1", sessionId: "session-1", historyVersion: 1, captureSeq: 1,
      leafId: "leaf", branchRootId: "root", transcript: [], degraded: false,
      authorization: [{ id: "auth", sourceEntryId: "entry-deny", text: "以后禁止读取 file.txt" }] };
    const capture = captureStep({ stepKey: "step-deny", sessionId: "session-1", sourceEntryId: "source", manifestRevision: 0,
      complete: true, directCalls: [{ toolCallId: "call-deny", toolName: "read", arguments: { path: "file.txt" } }] });
    if (!capture.ok) throw new Error(capture.reason);
    const call = { toolCallId: "call-deny", toolName: "read", arguments: { path: "file.txt" }, units: [{ unitId: "u1", reason: "read" }] } as unknown as CallState;
    const facts: ChainCallFacts = { toolCallId: "call-deny", toolName: "read", units: [
      { unitId: "u1", toolName: "read", access: [{ kind: "read", path: "file.txt" }] },
    ] };
    try {
      const first = await session.policyForStep!({ ctx, capture: capture.capture, publication, mode: "auto-review", view });
      expect(await first.policy!({ call, facts, step: { selectedFilePaths: { [call.toolCallId]: join(directory, "file.txt") } } as never })).toBe("none");
      const revisions = { owner: 1, navigation: 1, authorization: 1, projectRules: first.rulesRevision, intent: first.intentRevision };
      const attemptId = session.model!.beginAttempt();
      expect(session.model!.stage(attemptId, "call-deny", { create: [{ effect: "deny", scope: "exact_action",
        actionRef: "current-action", sourceEntryId: "entry-deny", quote: "以后禁止读取 file.txt", confidence: 0.95 }] })).toBe(1);
      session.model!.accept({ attemptId, stepKey: "step-deny", sessionId: "session-1", call, view, revisions,
        mode: "auto-review", verdict: "deny" });
      const result = await session.stepRunner!.finalize({ stepKey: "step-deny", sessionId: "session-1", owner: "user-1",
        calls: [{ ...call, decision: "deny" }], mode: "auto-review", revisions, signal: new AbortController().signal,
        deadline: Date.now() + 10_000 });
      expect(result).toMatchObject({ ok: true, committed: true });
      const next = await session.policyForStep!({ ctx, capture: capture.capture, publication, mode: "auto-review", view });
      expect(await next.policy!({ call, facts, step: { selectedFilePaths: { [call.toolCallId]: join(directory, "file.txt") } } as never })).toBe("deny");
    } finally { session.dispose(); }
  });
});
