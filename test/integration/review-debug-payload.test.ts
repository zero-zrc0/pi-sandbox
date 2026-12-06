import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { resolveDebugLogFile } from "../../src/config/config-paths";
import { createTestLayout, removeTestLayout } from "../sandbox/fixtures/harness";

it("records the reviewer request and response JSON in the debug log", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("review-debug-payload");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const configDir = join(layout.agent, "extensions", "pi-sandbox");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({
    mode: "auto-review",
    experimental: { sandboxEnabled: true },
    approver: { provider: "faux", model: "faux-1" },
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
  const errors: string[] = [];
  await session.bindExtensions({ onError: error => errors.push(error.error) });

  const toolName = process.platform === "win32" ? "powershell" : "bash";
  const command = process.platform === "win32" ? "Get-Date" : "date";
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("request_tool_elevation", {
      reason: `show the current date with ${command}`,
      toolName,
      arguments: { command },
      tier: "host",
    }), { stopReason: "toolUse" }),
    (context) => {
      const material = JSON.parse(context.messages.at(-1)?.content as string);
      return fauxAssistantMessage(JSON.stringify({
        results: material.pendingOriginalCalls.map((call: { toolCallId: string; actionDigest: string }) => ({
          toolCallId: call.toolCallId,
          actionDigest: call.actionDigest,
          verdict: "approve",
        })),
      }));
    },
    fauxAssistantMessage("Done"),
  ]);

  await session.prompt(`Show the current date by running ${command}.`);

  const events = readFileSync(resolveDebugLogFile(layout.agent), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line));
  const request = events.find((event) => event.event === "review_request" && event.kind === "completion");
  const response = events.find((event) => event.event === "review_response" && event.kind === "completion");
  expect(request).toMatchObject({ provider: "faux", modelId: "faux-1", node: "builtin/llm-approver" });
  expect(typeof request.time).toBe("string");
  expect(typeof request.startedAt).toBe("string");
  expect(JSON.stringify(request.request)).toContain(command);
  expect(JSON.stringify(request.request)).toContain("current task authorizes routine low- and medium-risk actions");
  expect(response).toMatchObject({ provider: "faux", modelId: "faux-1", stopReason: "stop" });
  expect(response.response.content).toEqual([{ type: "text", text: expect.stringContaining('"results"') }]);
  expect(response.durationMs).toBeGreaterThanOrEqual(0);
  expect(Date.parse(response.endedAt)).toBeGreaterThanOrEqual(Date.parse(response.startedAt));
  expect(errors).toEqual([]);
});
