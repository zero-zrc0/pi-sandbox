import { checkedStep } from "#approve-chain-test/step-fixture";
import { prepareAnalyzedCalls } from "#approve-chain/contracts/prepare";
import { expect, it, vi } from "vitest";
import { HumanApprovalNode } from "#approve-chain/nodes/human";
import { runStepChain } from "#approve-chain/runtime/run-step-chain";
import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import { approvalText } from "../../src/host/approval-i18n";
import { createHumanApprover, type HumanApprovalSelectorComponent } from "../../src/host/human-approval";

it.for(["cancel", "timeout"] as const)("denies a call when the human prompt ends by %s", async (ending, t) => {
  vi.useFakeTimers();
  t.onTestFinished(() => { vi.useRealTimers(); });
  let component: HumanApprovalSelectorComponent | undefined;
  let started!: () => void;
  const promptStarted = new Promise<void>((resolve) => { started = resolve; });
  const ctx = {
    cwd: process.cwd(), hasUI: true,
    ui: { custom: (render: (
      tui: { setClearOnShrink: (enabled: boolean) => void },
      theme: { fg: (color: string, text: string) => string; bold: (text: string) => string },
      keys: { matches: (input: string, action: string) => boolean },
      done: (choice?: string) => void,
    ) => HumanApprovalSelectorComponent) => new Promise<string | undefined>((resolve) => {
      const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
      const keys = { matches: (input: string, action: string) => input === "escape" && action === "tui.select.cancel" };
      component = render({ setClearOnShrink: () => {} }, theme, keys, resolve);
      started();
    }) },
  };
  const human = createHumanApprover({ ctx: ctx as never,
    session: { id: "session", reviewPaths: new Map() } as never,
    options: {}, text: approvalText.en, audit: () => {},
  });
  const args = { command: "echo hello" };
  const capture = checkedStep({ stepKey: "human-prompt", sessionId: "session", sourceEntryId: "entry", manifestRevision: 0, complete: true,
    directCalls: [{ toolCallId: "call", toolName: "bash", arguments: args}] });
  if (!capture.ok) throw new Error("valid call was rejected");
  // A call only reaches the human stage while it is an unreviewed ask; the
  // chain has no policy node here, so a user node supplies that ask.
  const asker = createBuiltinApprovalNode("user/ask", {
    evaluate: () => ({ decisions: [{ toolCallId: "call", decision: "ask" as const,
      reason: { code: "UNKNOWN_DENIED" as const, detail: "confirmation required" } }] }),
  });
  const prepared = prepareAnalyzedCalls(capture.capture, new Map([["call", [{ unitId: "unit", reason: "pending" }]]]));
  if (!prepared.ok) throw new Error(prepared.reason);
  const run = runStepChain({
    nodes: [{ node: asker, position: "user", priority: 0 },
      { node: new HumanApprovalNode(human, { timeoutMs: 1_000 }), position: "post", priority: null }],
    step: { state: prepared.state },
  });
  await promptStarted;
  if (ending === "cancel") component!.handleInput("escape");
  else await vi.advanceTimersByTimeAsync(1_000);
  expect(await run).toMatchObject({ ok: true, status: "completed", results: [{ toolCallId: "call", decision: "deny" }] });
});
