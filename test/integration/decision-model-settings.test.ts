import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { typesafeProvider } from "@earendil-works/pi-ai/providers/typesafe";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createTestLayout, removeTestLayout } from "../sandbox/fixtures/harness";
import { REVIEW_PROMPT } from "#approve-chain/nodes/review-prompt";

it("adds, selects, and reselects decision models in a Pi session", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("decision-model-settings");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const configDir = join(layout.agent, "extensions", "pi-sandbox");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({
    experimental: { sandboxEnabled: false },
    approver: { judge: { type: "pi-classifier", provider: "typesafe", model: "jev-latest" } },
    approval: { nodes: { "builtin/llm-approver": { enabled: false }, "builtin/classifier-approver": { enabled: true } } },
  }));
  const actions = [
    "\r", "\r", "custom-provider", "decision-model", "https://classifier.example/v1", "test-key",
    "\r", "second-provider", "other-model", "https://other.example/classify", "other-key",
    "\u001b[B\u001b[B\r", "\u001b",
    "\r", "\u001b[B\r", "\u001b",
    "\r", "\r", "typesafe", "jev-latest", "https://native.example/v1", "native-key",
    "\u001b[B\u001b[B\u001b[B\r", "\u001b",
  ];
  const screens: string[] = [];
  const styles: Array<{ color: string; text: string }> = [];
  const theme = { fg: (color: string, text: string) => { styles.push({ color, text }); return text; }, bg: (_color: string, text: string) => text,
    bold: (text: string) => text, getFgAnsi: () => "" };
  const keys = { matches: (data: string, action: string) =>
    (data === "\u001b[B" && action === "tui.select.down") ||
    (data === "\r" && action === "tui.select.confirm") ||
    (data === "\u001b" && action === "tui.select.cancel") };
  const uiContext = {
    notify: () => undefined,
    custom: async (factory: (tui: unknown, theme: unknown, keys: unknown, done: (value: unknown) => void) =>
      { render(width: number): string[]; handleInput(data: string): void }) => new Promise(resolve => {
      const component = factory({ requestRender: () => undefined }, theme, keys, resolve);
      expect(component.render(40).every(line => visibleWidth(line) <= 40)).toBe(true);
      const screen = component.render(200).join("\n");
      screens.push(screen);
      const action = actions.shift() ?? "\u001b";
      if (action.includes("\u001b[B")) {
        for (const key of action.match(/\u001b\[B|\r/g) ?? []) component.handleInput(key);
      } else if (action === "\r" || action === "\u001b") component.handleInput(action);
      else {
        for (const character of action) component.handleInput(character);
        component.handleInput("\r");
      }
    }),
  } as unknown as ExtensionUIContext;
  initTheme(undefined, false);
  const loader = new DefaultResourceLoader({
    cwd: layout.workspace, agentDir: layout.agent, noExtensions: true,
    noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    additionalExtensionPaths: [fileURLToPath(new URL("../../src/index.ts", import.meta.url))],
  });
  await loader.reload();
  const modelRuntime = await ModelRuntime.create({ authPath: join(layout.agent, "auth.json"), modelsPath: join(layout.agent, "models.json") });
  const model = fauxProvider();
  modelRuntime.registerNativeProvider(model.provider);
  modelRuntime.registerNativeProvider(typesafeProvider());
  const { session, extensionsResult } = await createAgentSession({
    cwd: layout.workspace, agentDir: layout.agent, resourceLoader: loader,
    sessionManager: SessionManager.inMemory(layout.workspace), modelRuntime, model: model.getModel(),
  });
  let activeSession = session;
  t.onTestFinished(() => activeSession.dispose());
  expect(extensionsResult.errors).toEqual([]);
  const errors: string[] = [];
  await session.bindExtensions({ uiContext, mode: "tui", onError: error => errors.push(error.error) });
  await session.prompt("/permission settings");
  expect(JSON.parse(readFileSync(join(configDir, "config.json"), "utf8")).approver.judge).toMatchObject({
    type: "custom", url: "https://other.example/classify", model: "other-model", apiKey: "other-key", sendModel: true,
  });
  await session.prompt("/permission settings");
  expect(errors).toEqual([]);
  expect(screens[0]).toContain("OS Sandbox  off");
  const pickers = screens.filter(screen => screen.includes("Decision classifier"));
  expect(pickers[0]).toContain("Add model");
  expect(pickers[0]).not.toContain("Add provider");
  expect(pickers[0]).not.toContain("Custom judge");
  expect(pickers[1]).toContain("custom-provider/decision-model");
  expect(pickers.at(-1)).toContain("custom-provider/decision-model");
  expect(pickers.at(-1)).toContain("second-provider/other-model");
  expect(pickers.join("\n")).not.toContain("test-key");
  expect(screens.some(screen => screen.includes("URL:") && !screen.includes("Base URL:"))).toBe(true);
  expect(styles).toContainEqual({ color: "muted", text: "https://...".slice(1) });
  expect(JSON.parse(readFileSync(join(configDir, "config.json"), "utf8")).approver.judge).toMatchObject({
    type: "custom", url: "https://classifier.example/v1", model: "decision-model", apiKey: "test-key", sendModel: true,
  });
  await session.prompt("/permission settings");
  expect(JSON.parse(readFileSync(join(layout.agent, "models.json"), "utf8")).providers.typesafe).toEqual({
    baseUrl: "https://native.example/v1", apiKey: "native-key",
  });
  expect(JSON.parse(readFileSync(join(configDir, "config.json"), "utf8")).approver.judge).toMatchObject({
    type: "pi-classifier", provider: "typesafe", model: "jev-latest",
  });
  const savedModels = readFileSync(join(configDir, "decision-models.json"), "utf8");
  actions.push("\r", "\r", "cancel-provider", "cancel-model", "https://cancel.example", "\u001b", "\u001b", "\u001b");
  await session.prompt("/permission settings");
  expect(readFileSync(join(configDir, "decision-models.json"), "utf8")).toBe(savedModels);
  session.dispose();
  const modelsPath = join(layout.agent, "models.json");
  const legacyModels = JSON.parse(readFileSync(modelsPath, "utf8"));
  legacyModels.providers.typesafe.api = "openai-completions";
  legacyModels.providers.typesafe.models = [{ id: "jev-latest", name: "jev-latest" }];
  writeFileSync(modelsPath, JSON.stringify(legacyModels));
  const reopenedLoader = new DefaultResourceLoader({
    cwd: layout.workspace, agentDir: layout.agent, noExtensions: true,
    noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    additionalExtensionPaths: [fileURLToPath(new URL("../../src/index.ts", import.meta.url))],
  });
  await reopenedLoader.reload();
  const reopenedRuntime = await ModelRuntime.create({ authPath: join(layout.agent, "auth.json"), modelsPath });
  reopenedRuntime.registerNativeProvider(model.provider);
  reopenedRuntime.registerNativeProvider(typesafeProvider());
  const reopened = await createAgentSession({
    cwd: layout.workspace, agentDir: layout.agent, resourceLoader: reopenedLoader,
    sessionManager: SessionManager.inMemory(layout.workspace), modelRuntime: reopenedRuntime, model: model.getModel(),
  });
  activeSession = reopened.session;
  expect(reopened.extensionsResult.errors).toEqual([]);
  await activeSession.bindExtensions({ uiContext, mode: "tui", onError: error => errors.push(error.error) });
  actions.push("\r", "\u001b", "\u001b");
  await activeSession.prompt("/permission settings");
  const reopenedPicker = screens.filter(screen => screen.includes("Decision classifier")).at(-1);
  expect(reopenedPicker).toContain("custom-provider/decision-model");
  expect(reopenedPicker).toContain("second-provider/other-model");
  expect(reopenedPicker).toContain("typesafe/jev-latest");
  expect(errors).toEqual([]);
  expect(actions).toEqual([]);
});

it("uses the full Decision URL and records why a Pi approval defers", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("decision-review-diagnostics");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  const configDir = join(layout.agent, "extensions", "pi-sandbox");
  mkdirSync(configDir, { recursive: true });
  const first = join(layout.workspace, "first.txt");
  const second = join(layout.workspace, "second.txt");
  const endpoint = "https://classifier.example/decisions?revision=1%2F2";
  writeFileSync(join(configDir, "config.json"), JSON.stringify({
    mode: "auto-review",
    policy: { path_write: { [first]: "ask", [second]: "ask" } },
    experimental: { sandboxEnabled: false },
    approver: { judge: { type: "custom", model: "decision-model", url: endpoint, apiKey: "test-secret", sendModel: true } },
    approval: { nodes: { "builtin/llm-approver": { enabled: false }, "builtin/classifier-approver": { enabled: true } } },
  }));
  const requests: Array<{ url: string; rubric: unknown }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push({ url: String(url), rubric: body.state.rubric });
    const confidence = requests.length === 1 ? 0.7 : 0.99;
    return new Response(JSON.stringify({ answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, {
      type: "choice", choice: id.startsWith("v_") ? "approve" : "none", confidence, probabilities: {},
    }])) }));
  });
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
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: first, content: "first" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("write", { path: second, content: "second" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write two project files.");
  expect(requests).toHaveLength(2);
  expect(requests.every(request => request.url === endpoint && request.rubric === REVIEW_PROMPT)).toBe(true);
  expect(existsSync(first)).toBe(false);
  const log = readFileSync(join(layout.agent, "logs", "debug.jsonl"), "utf8");
  const events = log.trim().split("\n").map(line => JSON.parse(line));
  const verdicts = events.filter(event => event.event === "decision_verdict");
  expect(verdicts).toMatchObject([
    { modelVerdict: "approve", confidence: 0.7, verdict: "defer", deferReason: "low-confidence" },
    { modelVerdict: "approve", confidence: 0.99, verdict: "approve" },
  ]);
  expect(events.filter(event => event.event === "approval_chain" && event.kind === "step").map(event => event.decision)).toEqual(["deny", "allow"]);
  expect(JSON.stringify(verdicts)).not.toContain("test-secret");
  expect(JSON.stringify(verdicts)).not.toContain(first);
  expect(errors).toEqual([]);
});

it("reviews three Pi calls in one classifier request with independent outcomes", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("classifier-batch-review");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  const configDir = join(layout.agent, "extensions", "pi-sandbox");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({
    mode: "auto-review", policy: { tool: { write: "ask" } }, experimental: { sandboxEnabled: false },
    approver: { judge: { type: "custom", model: "decision-model", url: "https://classifier.example/decisions" } },
    approval: { nodes: { "builtin/llm-approver": { enabled: false }, "builtin/classifier-approver": { enabled: true } } },
  }));
  const requests: any[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    return new Response(JSON.stringify({ answers: {
      v_c0: { type: "choice", choice: "approve", confidence: 0.99, probabilities: {} },
      r_c0: { type: "choice", choice: "none", confidence: 1, probabilities: {} },
      v_c1: { type: "choice", choice: "deny", confidence: 0.99, probabilities: {} },
      r_c1: { type: "choice", choice: "unauthorized", confidence: 1, probabilities: {} },
      v_c2: { type: "choice", choice: "approve", confidence: 0.6, probabilities: {} },
      r_c2: { type: "choice", choice: "none", confidence: 1, probabilities: {} },
    } }));
  });
  const loader = new DefaultResourceLoader({ cwd: layout.workspace, agentDir: layout.agent, noExtensions: true,
    noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    additionalExtensionPaths: [fileURLToPath(new URL("../../src/index.ts", import.meta.url))] });
  await loader.reload();
  const modelRuntime = await ModelRuntime.create({ authPath: join(layout.agent, "auth.json"), modelsPath: null });
  const model = fauxProvider();
  modelRuntime.registerNativeProvider(model.provider);
  const { session, extensionsResult } = await createAgentSession({ cwd: layout.workspace, agentDir: layout.agent,
    resourceLoader: loader, sessionManager: SessionManager.inMemory(layout.workspace), modelRuntime, model: model.getModel() });
  t.onTestFinished(() => session.dispose());
  expect(extensionsResult.errors).toEqual([]);
  const errors: string[] = [];
  await session.bindExtensions({ onError: error => errors.push(error.error) });
  const paths = ["approved.txt", "denied.txt", "deferred.txt"].map(name => join(layout.workspace, name));
  model.setResponses([
    fauxAssistantMessage(paths.map((path, index) => fauxToolCall("write", { path, content: "data" }, { id: `batch-${index}` })),
      { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write the three project files.");
  expect(requests).toHaveLength(1);
  expect(Object.keys(requests[0].questions)).toEqual(["v_c0", "r_c0", "v_c1", "r_c1", "v_c2", "r_c2"]);
  expect(requests[0].state.pendingCalls.map((call: { toolCallId: string }) => call.toolCallId))
    .toEqual(["batch-0", "batch-1", "batch-2"]);
  expect(paths.map(path => existsSync(path))).toEqual([true, false, false]);
  const denied = session.messages.find(message => message.role === "toolResult" && message.toolCallId === "batch-1");
  expect(JSON.stringify(denied)).toContain("Reason: UNAUTHORIZED");
  expect(errors).toEqual([]);
});

it("reviews and executes one Host shell request through the approval chain", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("decision-host-shell-elevation");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  const endpoint = "https://classifier.example/decisions?revision=1%2F2";
  const requests: Array<{ url: string; review: string }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push({ url: String(url), review: JSON.stringify(body.state) });
    return new Response(JSON.stringify({ answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, {
      type: "choice", choice: id.startsWith("v_") ? "approve" : "none", confidence: 0.99, probabilities: {},
    }])) }));
  });
  const configDir = join(layout.agent, "extensions", "pi-sandbox");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({
    mode: "auto-review",
    experimental: { sandboxEnabled: true },
    approver: { judge: { type: "custom", model: "decision-model", url: endpoint, sendModel: true } },
    approval: { nodes: { "builtin/llm-approver": { enabled: false }, "builtin/classifier-approver": { enabled: true } } },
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
    fauxAssistantMessage("Done"),
  ]);

  await session.prompt(`Show the current date by running ${command}.`);

  const toolResult = session.messages.filter(message => message.role === "toolResult").find(message => message.toolName === "request_tool_elevation");
  expect(toolResult).toMatchObject({ isError: false });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(endpoint);
  expect(requests[0]?.review).toContain(command);
  expect(requests[0]?.review).toContain(`show the current date with ${command}`);
  expect(requests[0]?.review).toContain("任务相关的常规读写");
  expect(requests[0]?.review).not.toContain('"scope":');
  const executions = session.sessionManager.getEntries().filter(entry =>
    entry.type === "custom" && entry.customType === "permission:execution");
  expect(executions).toHaveLength(1);
  expect(executions[0]).toMatchObject({ data: { targetToolName: toolName, executionMode: "host", state: "completed" } });
  expect(errors).toEqual([]);
});
