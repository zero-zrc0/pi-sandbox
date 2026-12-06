import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { resolveDebugLogFile } from "../../src/config/config-paths";
import { createTestLayout, removeTestLayout } from "../sandbox/fixtures/harness";

it("aborts the reviewer request when the judge times out", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("review-debug-timeout");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const configDir = join(layout.agent, "extensions", "pi-sandbox");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({
    mode: "auto-review",
    experimental: { sandboxEnabled: true },
    approver: { provider: "faux", model: "faux-1", timeoutMs: 300 },
    approval: { nodes: { "builtin/llm-approver": { enabled: true }, "builtin/classifier-approver": { enabled: false } } },
  }));
  const loader = new DefaultResourceLoader({
    cwd: layout.workspace, agentDir: layout.agent, noExtensions: true,
    noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    additionalExtensionPaths: [fileURLToPath(new URL("../../src/index.ts", import.meta.url))],
  });
  await loader.reload();
  const modelRuntime = await ModelRuntime.create({ authPath: join(layout.agent, "auth.json"), modelsPath: null });
  const model = fauxProvider();
  modelRuntime.registerNativeProvider(model.provider);
  const { session, extensionsResult } = await createAgentSession({
    cwd: layout.workspace, agentDir: layout.agent, resourceLoader: loader,
    sessionManager: SessionManager.inMemory(layout.workspace), modelRuntime, model: model.getModel(),
  });
  t.onTestFinished(() => session.dispose());
  expect(extensionsResult.errors).toEqual([]);
  await session.bindExtensions({ onError: () => undefined });

  const command = process.platform === "win32" ? "Get-Date" : "date";
  let reviewerSignal: AbortSignal | undefined;
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("request_tool_elevation", {
      reason: `show the current date with ${command}`,
      toolName: process.platform === "win32" ? "powershell" : "bash",
      arguments: { command },
      tier: "host",
    }), { stopReason: "toolUse" }),
    (_context, options) => new Promise((resolve) => {
      // A judge that only settles when the caller aborts: the timeout must
      // cancel the outstanding request instead of leaving it running.
      reviewerSignal = options?.signal;
      options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage("", { stopReason: "aborted" })), { once: true });
    }),
    fauxAssistantMessage("Done"),
  ]);

  await session.prompt(`Show the current date by running ${command}.`);

  expect(reviewerSignal?.aborted).toBe(true);
  const events = readFileSync(resolveDebugLogFile(layout.agent), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line));
  const timeout = events.find((event) => event.event === "review_error");
  expect(timeout).toMatchObject({ node: "builtin/llm-approver", errorMessage: "reviewer-timeout" });
});
