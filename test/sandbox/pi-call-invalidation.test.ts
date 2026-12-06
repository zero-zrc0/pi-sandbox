import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  SESSION_ID,
  createInvalidationHarness,
  outcomeText,
  useInvalidationCleanup,
} from "./fixtures/invalidation-harness";
import { waitFor, waitForProcessGone } from "./fixtures/harness";

useInvalidationCleanup();

describe("execution entry validity", () => {
  it.each(["session", "configuration"] as const)("keeps the original identity when the config reader reenters %s invalidation", async kind => {
    let invalidate = async (): Promise<void> => undefined;
    let once = true;
    const waits: Promise<void>[] = [];
    const harness = await createInvalidationHarness({ readConfigRevision: () => {
      if (once) { once = false; waits.push(invalidate()); }
      return "c1";
    } });
    invalidate = () => kind === "session"
      ? harness.adapter.clearSession(SESSION_ID)
      : harness.adapter.updateConfiguration();
    const target = join(harness.layout.workspace, "guard-read.txt");
    writeFileSync(target, "guard-private-value");
    const result = await outcomeText(harness.runCall("read", "guard-read", { path: target }));
    await Promise.all(waits);
    expect(waits).toHaveLength(1);
    expect(result).not.toContain("guard-private-value");
    expect(harness.records).toHaveLength(0);
  });

  it("checks the config revision after execution inputs are prepared", async () => {
    let config = "c1";
    let changed = false;
    const harness = await createInvalidationHarness({
      readConfigRevision: () => config,
      beforePlan: () => { if (!changed) { changed = true; config = "c2"; } },
    });
    const target = join(harness.layout.workspace, "execution-config.txt");
    writeFileSync(target, "guard-private-value");
    const result = await outcomeText(harness.runCall("read", "execution-config", { path: target }));
    expect(result).not.toContain("guard-private-value");
    expect(harness.records).toHaveLength(0);
  });
});

describe("whole-call invalidation", () => {
  it("refuses a plan when the session is cleared during execution setup", async () => {
    let clearSession = async (): Promise<void> => undefined;
    let invalidation: Promise<void> | undefined;
    const harness = await createInvalidationHarness({
      beforePlan: () => { invalidation ??= clearSession(); },
    });
    clearSession = () => harness.adapter.clearSession(SESSION_ID);
    const target = join(harness.layout.workspace, "late-session.txt");
    const result = await outcomeText(harness.runCall("write", "late-session", { path: target, content: "late" }));
    await invalidation;

    expect(result).not.toContain("Successfully wrote");
    expect(existsSync(target)).toBe(false);
    expect(harness.records).toHaveLength(0);
    expect(harness.controller.activeCount).toBe(0);
  });

  it("refuses a plan after updateConfiguration even when the revision string is unchanged", async () => {
    let updateConfiguration = async (): Promise<void> => undefined;
    let invalidation: Promise<void> | undefined;
    const harness = await createInvalidationHarness({
      beforePlan: () => { invalidation ??= updateConfiguration(); },
    });
    updateConfiguration = () => harness.adapter.updateConfiguration();
    const target = join(harness.layout.workspace, "late-config.txt");
    const result = await outcomeText(harness.runCall("write", "late-config", { path: target, content: "late" }));
    await invalidation;

    expect(result).not.toContain("Successfully wrote");
    expect(existsSync(target)).toBe(false);
    expect(harness.records).toHaveLength(0);
  });

  it("records one complete builtin before a post-completion config change", async () => {
    let config = "c1";
    const harness = await createInvalidationHarness({
      readConfigRevision: () => config,
      onRecord: () => { config = "c2"; },
    });
    const target = join(harness.layout.workspace, "complete-call.txt");
    const result = await outcomeText(harness.runCall("write", "complete-call", { path: target, content: "complete" }));
    expect(result).toContain("Successfully wrote");
    expect(existsSync(target)).toBe(true);
    expect(harness.records).toHaveLength(1);
    expect(harness.records[0]?.state).toBe("completed");
  });

  it("cancels the running native process and its call when the session is cleared", async () => {
    const harness = await createInvalidationHarness({
      scenario: "slow",
      maxConcurrent: 1,
    });
    const pending = harness.pendingCall("bash", "running-cancel", { command: "ignored" });
    await waitFor(() => existsSync(harness.nativePidFile));
    const pid = Number.parseInt(readFileSync(harness.nativePidFile, "utf8"), 10);
    expect(pid).toBeGreaterThan(0);

    await harness.adapter.clearSession(SESSION_ID);
    const outcome = await outcomeText(pending);

    expect(outcome).toBe("Approval channel unavailable.");
    const record = harness.records.find(candidate => candidate.toolCallId === "running-cancel");
    expect(record?.state).toBe("cancelled");
    expect(record?.code).toBe("session-disposed");
    expect(record?.started).toBe(true);
    expect(await waitForProcessGone(pid, 5_000)).toBe(true);
    expect(harness.controller.activeCount).toBe(0);
  });

  it("leaves another session's call running when one session is cleared", async () => {
    const harness = await createInvalidationHarness({ scenario: "slow", maxConcurrent: 2 });
    const otherTarget = join(harness.layout.workspace, "other-session.txt");
    const cleared = harness.pendingCall("bash", "cleared-session-call", { command: "ignored" }, "session-cleared");
    const kept = harness.pendingCall("write", "kept-session-call", { path: otherTarget, content: "kept" }, "session-kept");
    await waitFor(() => harness.controller.activeCount === 2);

    await harness.adapter.clearSession("session-cleared");
    const clearedText = await outcomeText(cleared);
    const keptText = await outcomeText(kept);

    expect(clearedText).toBe("Approval channel unavailable.");
    expect(keptText).not.toMatch(/session-disposed|plan-invalidated|aborted/);
    expect(existsSync(otherTarget)).toBe(true);
    expect(readFileSync(otherTarget, "utf8")).toBe("kept");
    const clearedRecord = harness.records.find(candidate => candidate.toolCallId === "cleared-session-call");
    expect(clearedRecord?.code).toBe("session-disposed");
  });

  it("cancels active work when the adapter is disposed", async () => {
    const harness = await createInvalidationHarness({ scenario: "slow", maxConcurrent: 1 });
    const pending = harness.pendingCall("bash", "disposed-running", { command: "ignored" });
    await waitFor(() => existsSync(harness.nativePidFile));
    const pid = Number.parseInt(readFileSync(harness.nativePidFile, "utf8"), 10);

    await harness.adapter.dispose();
    const result = await outcomeText(pending);
    expect(result).toBe("Approval channel unavailable.");
    expect(harness.records.find(candidate => candidate.toolCallId === "disposed-running")?.state).toBe("cancelled");
    expect(await waitForProcessGone(pid, 5_000)).toBe(true);
  }, 20_000);

  it("allows execution after a cleared session id is reused", async () => {
    const harness = await createInvalidationHarness();
    await harness.adapter.clearSession(SESSION_ID);

    const target = join(harness.layout.workspace, "reused-session.txt");
    await harness.runCall("write", "after-reuse", { path: target, content: "fresh" });

    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("fresh");
  });

  it("keeps repeated invalidations idempotent for active work", async () => {
    const harness = await createInvalidationHarness({ scenario: "slow", maxConcurrent: 1 });
    const pending = harness.pendingCall("bash", "repeated", { command: "ignored" });
    await waitFor(() => existsSync(harness.nativePidFile));

    await harness.adapter.clearSession(SESSION_ID);
    await harness.adapter.clearSession(SESSION_ID);
    await harness.adapter.updateConfiguration();
    const result = await outcomeText(pending);

    expect(result).toBe("Approval channel unavailable.");
    expect(harness.records.find(candidate => candidate.toolCallId === "repeated")?.code).toBe("session-disposed");
    expect(harness.controller.activeCount).toBe(0);
  });
});
