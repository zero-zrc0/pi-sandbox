import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { getPermissionsService } from "../../src/service";
import { resolveDebugLogFile } from "../../src/config/config-paths";
import { sessionWorkspacePath } from "../../src/sandbox/filesystem/session-workspace";
import { parseRuntimeCatalog } from "../../src/sandbox/services/runtime/runtime-catalog";
import { createTestLayout, removeTestLayout } from "../sandbox/fixtures/harness";
import { installLinuxTestRuntime, windowsRuntimeFiles } from "../sandbox/fixtures/runtime";

type TestMode = "default" | "read-only" | "full-access";

async function openSession(
  layout: ReturnType<typeof createTestLayout>,
  config: { readonly mode: TestMode | "auto-review"; readonly policy?: unknown; readonly sandboxTools?: readonly unknown[]; readonly execution?: unknown; readonly experimental?: { readonly sandboxEnabled: boolean }; readonly approver?: unknown; readonly approval?: unknown; readonly learning?: { readonly enabled: boolean } },
  extensionPaths: readonly string[] = [],
  sessionId?: string,
  agentDir = layout.agent,
  postSandboxPaths: readonly string[] = [],
  uiContext?: ExtensionUIContext,
) {
  const configDir = join(agentDir, "extensions", "pi-sandbox");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify(config));

  const cwd = layout.workspace;
  const loader = new DefaultResourceLoader({
    cwd, agentDir, noExtensions: true,
    noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    additionalExtensionPaths: [...extensionPaths, fileURLToPath(new URL("../../src/index.ts", import.meta.url)), ...postSandboxPaths],
  });
  await loader.reload();
  const sessionManager = SessionManager.inMemory(cwd, sessionId === undefined ? undefined : { id: sessionId });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const model = fauxProvider();
  modelRuntime.registerNativeProvider(model.provider);
  const { session, extensionsResult } = await createAgentSession({
    cwd, agentDir, resourceLoader: loader, sessionManager, modelRuntime, model: model.getModel(),
  });
  expect(extensionsResult.errors).toEqual([]);
  const errors: string[] = [];
  await session.bindExtensions({ onError: error => errors.push(error.error), ...(uiContext === undefined ? {} : { uiContext, mode: "tui" }) });
  return { session, model, sessionManager, runner: session.extensionRunner, errors };
}

it.for(["read-only", "full-access"] as const)("enforces %s during a Pi session and withdraws its service on shutdown", { timeout: 30_000 }, async (mode, t) => {
  const layout = createTestLayout("pi-permission-session");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model, runner, errors } = await openSession(layout, {
    mode,
    policy: { tool: { edit: "deny" } },
  });
  t.onTestFinished(() => session.dispose());
  const id = session.sessionManager.getSessionId();
  expect(runner.getCommand("permission")).toBeDefined();
  expect(getPermissionsService(id)).toBeDefined();

  const path = join(layout.workspace, "notes.txt");
  writeFileSync(path, "seed");
  const expectedContent = mode === "read-only" ? "seed" : "original";
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path, content: "original" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("edit", { path, edits: [{ oldText: expectedContent, newText: "changed" }] }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("read", { path }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write notes.txt, edit it, then read it back.");
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolName: "write", isError: mode === "read-only" },
    { toolName: "edit", isError: true, content: [{ text: mode === "read-only" ? "Read-only mode denied this call." : "Danger denied." }] },
    { toolName: "read", isError: false, content: [{ text: expectedContent }] },
  ]);
  expect(readFileSync(path, "utf8")).toBe(expectedContent);

  await runner.emit({ type: "session_shutdown", reason: "quit" });
  expect(getPermissionsService(id)).toBeUndefined();
  expect(errors).toEqual([]);
});

it("lets the model discover and connect MCP servers while still enforcing tool approvals", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-mcp-discovery");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const adapter = join(layout.agent, "mcp-fixture.ts");
  writeFileSync(adapter, [
    "export default function(pi) {",
    "  for (const name of ['mcp', 'mcp__github__list_issues']) pi.registerTool({",
    "    name, label: name, description: 'MCP fixture', parameters: { type: 'object' },",
    "    execute: async () => ({ content: [{ type: 'text', text: 'MCP fixture executed' }] }),",
    "  });",
    "}",
  ].join("\n"));
  const getExtensions = DefaultResourceLoader.prototype.getExtensions;
  const source = vi.spyOn(DefaultResourceLoader.prototype, "getExtensions")
    .mockImplementation(function (this: DefaultResourceLoader) {
      const result = getExtensions.call(this);
      const extension = result.extensions.find((candidate) => candidate.path === adapter);
      if (extension !== undefined) {
        extension.sourceInfo = { ...extension.sourceInfo, origin: "package", source: "npm:pi-mcp-adapter" };
        for (const tool of extension.tools.values()) tool.sourceInfo = extension.sourceInfo;
      }
      return result;
    });
  t.onTestFinished(() => { source.mockRestore(); });
  const { session, model, errors } = await openSession(layout, {
    mode: "read-only",
    policy: { mcp: "deny" },
  }, [adapter]);
  t.onTestFinished(() => session.dispose());
  const permissions = getPermissionsService(session.sessionManager.getSessionId());
  expect(permissions?.checkPermission("mcp", { connect: "github" }).state).toBe("allow");
  expect(permissions?.checkPermission("mcp", { tool: "github_list_issues" }).state).toBe("deny");
  session.setActiveToolsByName(["mcp", "mcp__github__list_issues"]);
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("mcp", { connect: "github" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("mcp", { tool: "github_list_issues" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("mcp__github__list_issues", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Connect to GitHub and list issues.");

  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolName: "mcp", isError: false, content: [{ text: "MCP fixture executed" }] },
    { toolName: "mcp", isError: true },
    { toolName: "mcp__github__list_issues", isError: true },
  ]);
  expect(errors).toEqual([]);
});

it("delivers a queued Pi follow-up in the next model turn", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-queued-follow-up-session");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model } = await openSession(layout, { mode: "default" });
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return fauxAssistantMessage("First turn finished.");
    },
    fauxAssistantMessage("Queued instruction received."),
  ]);

  const firstTurn = session.prompt("Start the first turn.");
  await vi.waitFor(() => expect(model.state.callCount).toBe(1));
  await session.followUp("Apply this instruction in the next turn.");
  await firstTurn;

  expect(model.state.callCount).toBe(2);
  expect(session.messages.some(message => message.role === "user" &&
    JSON.stringify(message.content).includes("Apply this instruction in the next turn."))).toBe(true);
});

it("refuses a one-time elevation denied by the target tool rule in a Pi session", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-denied-elevation-session");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model } = await openSession(layout, {
    mode: "read-only",
    experimental: { sandboxEnabled: true },
    policy: { tool: { write: "deny" } },
  });
  t.onTestFinished(() => session.dispose());
  const targetPath = join(layout.agent, "denied-write.txt");
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("request_tool_elevation", {
      reason: "write a file outside the workspace",
      toolName: "write",
      arguments: { path: targetPath, content: "must not be written" },
      tier: "host",
    }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);

  await session.prompt("Request one-time host access to save a file.");

  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolName: "request_tool_elevation", isError: true, content: [{ text: "Danger denied." }] },
  ]);
  expect(existsSync(targetPath)).toBe(false);
});

it("writes and reads a temporary file through Pi's captured tool calls", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-temp-path-session");
  t.onTestFinished(() => removeTestLayout(layout));
  const agentDir = join(layout.workspace, ".pi-agent");
  mkdirSync(agentDir);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const sessionId = "pi-sandbox-temp-path-session";
  const sessionTemporary = join(sessionWorkspacePath(agentDir, sessionId), "tmp");
  mkdirSync(sessionTemporary, { recursive: true });
  const hostTemporary = sessionTemporary;
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, hostTemporary);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });

  const observerPath = join(layout.agent, "observe-temp-path.ts");
  writeFileSync(observerPath, [
    "export default function(pi) {",
    "  pi.on('tool_call', event => {",
    "    if (event.toolName === 'write') process.env.PI_SANDBOX_TEST_OBSERVED_PATH = event.input.path;",
    "  });",
    "}",
  ].join("\n"));
  vi.stubEnv("PI_SANDBOX_TEST_OBSERVED_PATH", "");
  const { session, model } = await openSession(layout, { mode: "default" }, [], sessionId, agentDir, [observerPath]);
  t.onTestFinished(() => session.dispose());
  const inputPath = "$TMPDIR/notes.txt";
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: inputPath, content: "temporary approval survived capture" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("read", { path: inputPath }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);

  await session.prompt("Write a note in the temporary directory and read it back.");
  expect(process.env.PI_SANDBOX_TEST_OBSERVED_PATH).toBe(inputPath);

  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolName: "write", isError: false },
    { toolName: "read", isError: false, content: [{ text: "temporary approval survived capture" }] },
  ]);
  const temporaryFile = join(sessionWorkspacePath(agentDir, session.sessionManager.getSessionId()), "tmp", "notes.txt");
  expect(readFileSync(temporaryFile, "utf8")).toBe("temporary approval survived capture");
  const recordedWriteCall = session.messages
    .filter(message => message.role === "assistant")
    .flatMap(message => message.content)
    .find(part => part.type === "toolCall" && part.name === "write");
  expect(recordedWriteCall?.type === "toolCall" ? recordedWriteCall.arguments.path : undefined).toBe(inputPath);
});

it("denies both temporary and absolute spellings of the selected write target", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-temp-path-deny");
  t.onTestFinished(() => removeTestLayout(layout));
  const agentDir = join(layout.workspace, ".pi-agent");
  mkdirSync(agentDir);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const sessionId = "pi-sandbox-temp-path-deny";
  const temporary = join(sessionWorkspacePath(agentDir, sessionId), "tmp");
  mkdirSync(temporary, { recursive: true });
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const target = join(temporary, "denied-note.txt");
  const { session, model } = await openSession(layout, {
    mode: "default", policy: { path_write: { [target]: "deny" } },
  }, [], sessionId, agentDir);
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: "$TMPDIR/denied-note.txt", content: "first" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("write", { path: target, content: "second" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write the denied file using both paths.");
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolName: "write", isError: true, content: [{ text: "Danger denied." }] },
    { toolName: "write", isError: true, content: [{ text: "Danger denied." }] },
  ]);
  expect(existsSync(target)).toBe(false);
  const calls = session.messages.filter(message => message.role === "assistant").flatMap(message => message.content)
    .filter(part => part.type === "toolCall" && part.name === "write");
  expect(calls.map(call => call.type === "toolCall" && call.arguments.path)).toEqual(["$TMPDIR/denied-note.txt", target]);
});

it("applies selected path rules to every write in one Pi assistant step", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-batch-path-deny");
  t.onTestFinished(() => removeTestLayout(layout));
  const agentDir = join(layout.workspace, ".pi-agent");
  mkdirSync(agentDir);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const temporary = join(layout.workspace, "tmp");
  mkdirSync(temporary);
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const denied = join(temporary, "denied.txt");
  const allowed = join(temporary, "allowed.txt");
  const { session, model } = await openSession(layout, {
    mode: "default", policy: { path_write: { [denied]: "deny" } },
  }, [], undefined, agentDir);
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage([
      fauxToolCall("write", { path: "$TMPDIR/allowed.txt", content: "allowed" }),
      fauxToolCall("write", { path: "$TMPDIR/denied.txt", content: "denied" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write both files.");
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolName: "write", isError: false },
    { toolName: "write", isError: true, content: [{ text: "Danger denied." }] },
  ]);
  expect(readFileSync(allowed, "utf8")).toBe("allowed");
  expect(existsSync(denied)).toBe(false);
});

it("reviews one Pi batch once and delivers each call's own result", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-batch-review");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model, errors } = await openSession(layout, {
    mode: "auto-review",
    policy: { tool: { write: "ask" } },
    approver: { provider: "faux", model: "faux-1" },
    approval: { nodes: { "builtin/llm-approver": { enabled: true }, "builtin/classifier-approver": { enabled: false } } },
  });
  t.onTestFinished(() => session.dispose());
  const allowed = join(layout.workspace, "approved.txt");
  const denied = join(layout.workspace, "denied.txt");
  const batches: string[][] = [];
  model.setResponses([
    fauxAssistantMessage([
      fauxToolCall("write", { path: allowed, content: "approved" }, { id: "approved-call" }),
      fauxToolCall("write", { path: denied, content: "denied" }, { id: "denied-call" }),
    ], { stopReason: "toolUse" }),
    (context) => {
      const material = JSON.parse(context.messages.at(-1)?.content as string);
      const calls = material.pendingCalls as Array<{ toolCallId: string }>;
      batches.push(calls.map((call) => call.toolCallId));
      return fauxAssistantMessage(JSON.stringify({ results: calls.map((call) => ({
        toolCallId: call.toolCallId,
        verdict: call.toolCallId === "approved-call" ? "approve" : "deny",
      })) }));
    },
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write both files.");
  expect(batches).toEqual([["approved-call", "denied-call"]]);
  expect(model.state.callCount).toBe(3);
  expect(session.messages.filter((message) => message.role === "toolResult")).toMatchObject([
    { toolCallId: "approved-call", isError: false },
    { toolCallId: "denied-call", isError: true },
  ]);
  expect(readFileSync(allowed, "utf8")).toBe("approved");
  expect(existsSync(denied)).toBe(false);
  expect(errors).toEqual([]);
});

it("remembers an LLM suggestion only for the current session", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-project-rule-session");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model, errors } = await openSession(layout, { mode: "auto-review",
    policy: { tool: { write: "ask" } }, approver: { provider: "faux", model: "faux-1" },
    approval: { nodes: { "builtin/llm-approver": { enabled: true }, "builtin/classifier-approver": { enabled: false } } } });
  t.onTestFinished(() => session.dispose());
  const path = join(layout.workspace, "notes.txt");
  const quote = `请写入 ${path}`;
  const rulesFile = join(layout.root, "project-rules.json");
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path, content: "same" }, { id: "learn-first" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(JSON.stringify({ results: [{ toolCallId: "learn-first", verdict: "approve", remember: true }] })),
    fauxAssistantMessage(fauxToolCall("write", { path, content: "same" }, { id: "learn-second" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("write", { path, content: "different" }, { id: "learn-changed" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(JSON.stringify({ results: [{ toolCallId: "learn-changed", verdict: "deny", reason: "different input" }] })),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt(quote);
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolCallId: "learn-first", isError: false }, { toolCallId: "learn-second", isError: false },
    { toolCallId: "learn-changed", isError: true },
  ]);
  expect(model.state.callCount).toBe(6);
  expect(existsSync(rulesFile)).toBe(false);
  expect(errors).toEqual([]);

  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path, content: "same" }, { id: "next-turn" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("再写一次。");
  expect(session.messages.filter(message => message.role === "toolResult").at(-1)).toMatchObject({
    toolCallId: "next-turn", isError: false,
  });
  expect(model.state.callCount).toBe(8);

  const legacy = '{"legacy":"preserve existing data"}';
  writeFileSync(rulesFile, legacy);
  const next = await openSession(layout, { mode: "auto-review", learning: { enabled: true },
    policy: { tool: { write: "ask" } }, approver: { provider: "faux", model: "faux-1" },
    approval: { nodes: { "builtin/llm-approver": { enabled: true }, "builtin/classifier-approver": { enabled: false } } } });
  t.onTestFinished(() => next.session.dispose());
  next.model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path, content: "same" }, { id: "next-session" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(JSON.stringify({ results: [{ toolCallId: "next-session", verdict: "deny", reason: "new session" }] })),
    fauxAssistantMessage("Done"),
  ]);
  await next.session.prompt(`写入 ${path}`);
  expect(next.session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolCallId: "next-session", isError: true },
  ]);
  expect(next.model.state.callCount).toBe(3);
  expect(readFileSync(rulesFile, "utf8")).toBe(legacy);
  expect(next.errors).toEqual([]);
});

it.skipIf(process.platform === "win32")("remembers a completely analyzed shell command with no file targets", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-session-memory-shell");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model, errors } = await openSession(layout, { mode: "auto-review",
    policy: { tool: { bash: "ask" } }, approver: { provider: "faux", model: "faux-1" },
    approval: { nodes: { "builtin/llm-approver": { enabled: true }, "builtin/classifier-approver": { enabled: false } } } });
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("bash", { command: "pwd" }, { id: "shell-first" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(JSON.stringify({ results: [{ toolCallId: "shell-first", verdict: "approve", remember: true }] })),
    fauxAssistantMessage(fauxToolCall("bash", { command: "pwd" }, { id: "shell-second" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("打印两次当前目录。");
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolCallId: "shell-first", isError: false }, { toolCallId: "shell-second", isError: false },
  ]);
  expect(model.state.callCount).toBe(4);
  expect(errors).toEqual([]);
});

it("does not reuse a session decision after its file symlink changes target", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-project-rule-symlink");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model, errors } = await openSession(layout, { mode: "auto-review", learning: { enabled: true },
    policy: { tool: { read: "ask" } }, approver: { provider: "faux", model: "faux-1" },
    approval: { nodes: { "builtin/llm-approver": { enabled: true }, "builtin/classifier-approver": { enabled: false } } } });
  t.onTestFinished(() => session.dispose());
  const first = join(layout.workspace, "first");
  const second = join(layout.workspace, "second");
  const link = join(layout.workspace, "link");
  mkdirSync(first); mkdirSync(second);
  writeFileSync(join(first, "file.txt"), "first target");
  writeFileSync(join(second, "file.txt"), "second target");
  symlinkSync(first, link, process.platform === "win32" ? "junction" : "dir");
  const path = join(link, "file.txt");
  const quote = `以后允许读取 ${path}`;
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("read", { path }, { id: "link-first" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(JSON.stringify({ results: [{ toolCallId: "link-first", verdict: "approve", remember: true }] })),
    () => {
      unlinkSync(link);
      symlinkSync(second, link, process.platform === "win32" ? "junction" : "dir");
      return fauxAssistantMessage(fauxToolCall("read", { path }, { id: "link-second" }), { stopReason: "toolUse" });
    },
    fauxAssistantMessage(JSON.stringify({ results: [{ toolCallId: "link-second", verdict: "deny", reason: "changed target" }] })),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt(quote);
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolCallId: "link-first", isError: false, content: [{ text: "first target" }] },
    { toolCallId: "link-second", isError: true },
  ]);
  expect(model.state.callCount).toBe(5);
  expect(errors).toEqual([]);
});

const linkShell = process.platform === "win32"
  ? { name: "powershell", command: "Get-Content -LiteralPath link/file.txt" }
  : { name: "bash", command: "cat link/file.txt" };

it(process.platform === "win32"
  ? "reviews uncertain PowerShell reads again before and after a junction changes target"
  : "does not reuse a remembered shell decision after its symlink changes target", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-project-rule-shell-symlink");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model, errors } = await openSession(layout, { mode: "auto-review", learning: { enabled: true },
    policy: { tool: { [linkShell.name]: "ask" } }, approver: { provider: "faux", model: "faux-1" },
    approval: { nodes: { "builtin/llm-approver": { enabled: true }, "builtin/classifier-approver": { enabled: false } } } });
  t.onTestFinished(() => session.dispose());
  const first = join(layout.workspace, "first");
  const second = join(layout.workspace, "second");
  const link = join(layout.workspace, "link");
  mkdirSync(first); mkdirSync(second);
  writeFileSync(join(first, "file.txt"), "first target");
  writeFileSync(join(second, "file.txt"), "second target");
  symlinkSync(first, link, process.platform === "win32" ? "junction" : "dir");
  const path = join(link, "file.txt");
  const { command } = linkShell;
  const quote = `Always allow ${command} on ${path}`;
  let sameAttempts = 0;
  let lastSameReviewed = false;
  let retargeted = false;
  const reviewed: string[] = [];
  const followUp = (context: Parameters<Extract<Parameters<typeof model.setResponses>[0][number], (...args: any[]) => unknown>>[0]) => {
    let material: any;
    try { material = JSON.parse(context.messages.at(-1)?.content as string); } catch { material = undefined; }
    if (Array.isArray(material?.pendingCalls)) {
      const id = material.pendingCalls[0].toolCallId as string;
      reviewed.push(id);
      if (id === "link-second") return fauxAssistantMessage(JSON.stringify({ results: [{ toolCallId: id, verdict: "deny" }] }));
      lastSameReviewed = true;
      return fauxAssistantMessage(JSON.stringify({ results: [{ toolCallId: id, verdict: "approve" }] }));
    }
    if (retargeted) return fauxAssistantMessage("Done");
    if (sameAttempts > 0 && (process.platform === "win32" || !lastSameReviewed)) {
      unlinkSync(link); symlinkSync(second, link, process.platform === "win32" ? "junction" : "dir");
      retargeted = true;
      return fauxAssistantMessage(fauxToolCall(linkShell.name, { command }, { id: "link-second" }), { stopReason: "toolUse" });
    }
    if (++sameAttempts > 10) throw new Error("learned rule never became applicable");
    lastSameReviewed = false;
    return fauxAssistantMessage(fauxToolCall(linkShell.name, { command }, { id: `link-same-${sameAttempts}` }), { stopReason: "toolUse" });
  };
  model.setResponses([
    fauxAssistantMessage(fauxToolCall(linkShell.name, { command }, { id: "link-first" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(JSON.stringify({ results: [{ toolCallId: "link-first", verdict: "approve", remember: true }] })),
    () => {
      sameAttempts = 1;
      return fauxAssistantMessage(fauxToolCall(linkShell.name, { command }, { id: "link-same-1" }), { stopReason: "toolUse" });
    },
    ...Array.from({ length: 30 }, () => followUp),
  ]);
  await session.prompt(quote);
  const results = session.messages.filter(message => message.role === "toolResult");
  expect(results[0], JSON.stringify(results[0]?.content)).toMatchObject({ toolCallId: "link-first", isError: false });
  expect(results.at(-2)).toMatchObject({ toolCallId: `link-same-${sameAttempts}`, isError: false });
  expect(results.at(-1)).toMatchObject({ toolCallId: "link-second", isError: true });
  expect(retargeted).toBe(true);
  if (process.platform === "win32") expect(reviewed).toEqual(["link-same-1", "link-second"]);
  else expect(reviewed).toContain("link-second");
  expect(readFileSync(path, "utf8")).toBe("second target");
  expect(errors).toEqual([]);
});

it("blocks a shell call when its target changes while approval is pending", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-shell-approval-target");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model, errors } = await openSession(layout, { mode: "auto-review", policy: { tool: { [linkShell.name]: "ask" } },
    approver: { provider: "faux", model: "faux-1" },
    approval: { nodes: { "builtin/llm-approver": { enabled: true }, "builtin/classifier-approver": { enabled: false } } } });
  t.onTestFinished(() => session.dispose());
  const first = join(layout.workspace, "first");
  const second = join(layout.workspace, "second");
  const link = join(layout.workspace, "link");
  mkdirSync(first); mkdirSync(second);
  writeFileSync(join(first, "file.txt"), "first");
  writeFileSync(join(second, "file.txt"), "second");
  symlinkSync(first, link, process.platform === "win32" ? "junction" : "dir");
  const path = join(link, "file.txt");
  model.setResponses([
    fauxAssistantMessage(fauxToolCall(linkShell.name, { command: linkShell.command }, { id: "changing-shell" }), { stopReason: "toolUse" }),
    () => {
      unlinkSync(link); symlinkSync(second, link, process.platform === "win32" ? "junction" : "dir");
      return fauxAssistantMessage(JSON.stringify({ results: [{ toolCallId: "changing-shell", verdict: "approve" }] }));
    },
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt(`读取 ${path}`);
  expect(readFileSync(path, "utf8")).toBe("second");
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolCallId: "changing-shell", isError: true },
  ]);
  expect(errors).toEqual([]);
});

it("remembers an LLM denial for the next Pi batch without saving a project rule", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-project-rule-deny");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model, errors } = await openSession(layout, { mode: "auto-review", learning: { enabled: true },
    policy: { tool: { read: "ask" } }, approver: { provider: "faux", model: "faux-1" },
    approval: { nodes: { "builtin/llm-approver": { enabled: true }, "builtin/classifier-approver": { enabled: false } } } });
  t.onTestFinished(() => session.dispose());
  const path = join(layout.workspace, "protected.txt");
  writeFileSync(path, "content");
  const quote = `以后禁止读取 ${path}`;
  const rulesFile = join(layout.root, "project-rules.json");
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("read", { path }, { id: "deny-first" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(JSON.stringify({ results: [{ toolCallId: "deny-first", verdict: "deny", reason: "user prohibition", remember: true }] })),
    fauxAssistantMessage(fauxToolCall("read", { path }, { id: "deny-second" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt(quote);
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolCallId: "deny-first", isError: true }, { toolCallId: "deny-second", isError: true },
  ]);
  expect(model.state.callCount).toBe(4);
  expect(existsSync(rulesFile)).toBe(false);
  expect(errors).toEqual([]);
});

it("adopts an atomically replaced permission file before the next request", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-watch-config");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model, errors } = await openSession(layout, { mode: "full-access" });
  t.onTestFinished(() => session.dispose());

  const path = join(layout.workspace, "watched.txt");
  const config = join(layout.agent, "extensions", "pi-sandbox", "config.json");
  writeFileSync(`${config}.next`, JSON.stringify({ mode: "read-only", policy: { path_write: { [path]: "deny" } } }));
  renameSync(`${config}.next`, config);
  expect(getPermissionsService(session.sessionManager.getSessionId())?.checkPermission("write", { path }).state).toBe("deny");

  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path, content: "blocked" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Try writing watched.txt.");
  expect(session.messages.find(message => message.role === "toolResult")).toMatchObject({ isError: true });
  expect(existsSync(path)).toBe(false);
  expect(errors).toEqual([]);
});

it("pins the configuration before inference and checks again before the next turn", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-turn-snapshot");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model, errors } = await openSession(layout, { mode: "full-access" });
  t.onTestFinished(() => session.dispose());
  const file = join(layout.agent, "extensions", "pi-sandbox", "config.json");
  const paths = ["a", "b", "c"].map(name => join(layout.workspace, name));
  model.setResponses([
    () => {
      writeFileSync(file, JSON.stringify({ mode: "read-only" }));
      return fauxAssistantMessage([
        fauxToolCall("write", { path: paths[0], content: "first" }, { id: "first" }),
        fauxToolCall("write", { path: paths[1], content: "second" }, { id: "second" }),
      ], { stopReason: "toolUse" });
    },
    fauxAssistantMessage(fauxToolCall("write", { path: paths[2], content: "third" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write three files.");
  expect(paths.map(path => existsSync(path))).toEqual([true, true, false]);
  expect(session.messages.filter(message => message.role === "toolResult").map(result => result.isError))
    .toEqual([false, false, true]);
  expect(errors).toEqual([]);
});

it("finishes an approval already in progress when Pi reloads the session", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-permission-live-reload");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model, errors } = await openSession(layout, { mode: "auto-review", policy: { tool: { write: "ask" } },
    approver: { provider: "faux", model: "faux-1" },
    approval: { nodes: { "builtin/llm-approver": { enabled: true }, "builtin/classifier-approver": { enabled: false } } } });
  t.onTestFinished(() => session.dispose());
  const path = join(layout.workspace, "before-reload.txt");
  const laterPath = join(layout.workspace, "after-reload.txt");
  let release!: () => void;
  let reviewStarted = false;
  let reloading!: Promise<void>;
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path, content: "old batch" }, { id: "reload-old" }), { stopReason: "toolUse" }),
    async () => {
      reviewStarted = true;
      await new Promise<void>(resolve => { release = resolve; });
      return fauxAssistantMessage(JSON.stringify({ results: [{ toolCallId: "reload-old", verdict: "approve" }] }));
    },
    () => {
      return fauxAssistantMessage(fauxToolCall("write", { path: laterPath, content: "new batch" }, { id: "reload-new" }), { stopReason: "toolUse" });
    },
    fauxAssistantMessage("Done"),
  ]);
  const running = session.prompt("Write before-reload.txt.");
  await vi.waitFor(() => expect(reviewStarted).toBe(true));
  writeFileSync(join(layout.agent, "extensions", "pi-sandbox", "config.json"), JSON.stringify({ mode: "read-only" }));
  reloading = session.reload();
  release();
  await Promise.all([running, reloading]);
  expect(session.messages.find(message => message.role === "toolResult" && message.toolCallId === "reload-old"))
    .toMatchObject({ isError: false });
  expect(readFileSync(path, "utf8")).toBe("old batch");
  expect(session.messages.find(message => message.role === "toolResult" && message.toolCallId === "reload-new"))
    .toMatchObject({ isError: true, content: [{ text: "Read-only mode denied this call." }] });
  expect(existsSync(laterPath)).toBe(false);
  expect(errors).toEqual([]);
});


it("finishes an in-flight MCP request before Pi reloads the server configuration", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-mcp-live-reload");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const serverFile = fileURLToPath(new URL("../sandbox/fixtures/mcp-server.mjs", import.meta.url));
  const marker = join(layout.workspace, "mcp-started");
  const configFile = join(layout.agent, "mcp.json");
  const writeServer = (version: string) => writeFileSync(configFile, JSON.stringify({ mcpServers: { fixture: {
    command: process.execPath, args: [serverFile], exposure: "direct",
    env: { PI_MCP_FIXTURE_VERSION: version, PI_MCP_START_MARKER: marker },
  } } }));
  writeServer("old");
  const { session, model, errors } = await openSession(layout, { mode: "full-access" });
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("mcp__fixture__ping", { delayMs: 500 }, { id: "mcp-reload-old" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("mcp__fixture__ping", {}, { id: "mcp-reload-new" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("New request finished."),
  ]);
  const first = session.prompt("Call the fixture server.");
  await vi.waitFor(() => expect(existsSync(marker)).toBe(true));
  writeServer("new");
  await Promise.all([first, session.reload()]);
  const results = session.messages.filter(message => message.role === "toolResult");
  expect(results.find(result => result.toolCallId === "mcp-reload-old")).toMatchObject({ isError: false,
    content: [{ text: expect.stringContaining('"version":"old"') }] });
  expect(results.find(result => result.toolCallId === "mcp-reload-new")).toMatchObject({ isError: false,
    content: [{ text: expect.stringContaining('"version":"new"') }] });
  for (const result of results) expect(JSON.stringify(result.content)).toContain('\\"calls\\":1');
  expect(errors).toEqual([]);
});

it("excludes a call blocked by another extension before the Pi batch is reviewed", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-batch-upstream-deny");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const blocker = join(layout.agent, "block-first-write.mjs");
  writeFileSync(blocker, `export default function(pi) {
    pi.on("tool_call", event => {
      if (event.toolCallId === "upstream-blocked") return { block: true, reason: "Blocked by the first extension." };
    });
  }
`);
  const { session, model, errors } = await openSession(layout, {
    mode: "auto-review",
    policy: { tool: { write: "ask" } },
    approver: { provider: "faux", model: "faux-1" },
    approval: { nodes: { "builtin/llm-approver": { enabled: true }, "builtin/classifier-approver": { enabled: false } } },
  }, [blocker]);
  t.onTestFinished(() => session.dispose());
  const blocked = join(layout.workspace, "upstream-blocked.txt");
  const first = join(layout.workspace, "first.txt");
  const second = join(layout.workspace, "second.txt");
  const batches: string[][] = [];
  model.setResponses([
    fauxAssistantMessage([
      fauxToolCall("write", { path: blocked, content: "blocked" }, { id: "upstream-blocked" }),
      fauxToolCall("write", { path: first, content: "first" }, { id: "first" }),
      fauxToolCall("write", { path: second, content: "second" }, { id: "second" }),
    ], { stopReason: "toolUse" }),
    (context) => {
      const material = JSON.parse(context.messages.at(-1)?.content as string);
      const calls = material.pendingCalls as Array<{ toolCallId: string }>;
      batches.push(calls.map((call) => call.toolCallId));
      return fauxAssistantMessage(JSON.stringify({ results: calls.map((call) => ({
        toolCallId: call.toolCallId, verdict: "approve",
      })) }));
    },
    fauxAssistantMessage("Done"),
  ]);

  await session.prompt("Write three files.");

  expect(batches).toEqual([["first", "second"]]);
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolCallId: "upstream-blocked", isError: true, content: [{ text: "Blocked by the first extension." }] },
    { toolCallId: "first", isError: false },
    { toolCallId: "second", isError: false },
  ]);
  expect(existsSync(blocked)).toBe(false);
  expect(readFileSync(first, "utf8")).toBe("first");
  expect(readFileSync(second, "utf8")).toBe("second");
  expect(errors).toEqual([]);
});

it("reviews one Pi batch even when its calls contain more than 256 units", { timeout: 120_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-large-batch-review");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const { session, model, errors } = await openSession(layout, {
    mode: "auto-review", policy: { tool: { write: "ask", bash: "ask" } },
    approver: { provider: "faux", model: "faux-1" },
    approval: { nodes: { "builtin/llm-approver": { enabled: true }, "builtin/classifier-approver": { enabled: false } } },
  });
  t.onTestFinished(() => session.dispose());
  const target = join(layout.workspace, "approved.txt");
  const batches: string[][] = [];
  model.setResponses([
    fauxAssistantMessage([
      fauxToolCall("write", { path: target, content: "approved" }, { id: "approved-call" }),
      fauxToolCall("bash", { command: Array(256).fill("true").join("; ") }, { id: "denied-call" }),
    ], { stopReason: "toolUse" }),
    (context) => {
      const material = JSON.parse(context.messages.at(-1)?.content as string);
      const calls = material.pendingCalls as Array<{ toolCallId: string }>;
      batches.push(calls.map(call => call.toolCallId));
      return fauxAssistantMessage(JSON.stringify({ results: calls.map(call => ({ toolCallId: call.toolCallId,
        verdict: call.toolCallId === "approved-call" ? "approve" : "deny" })) }));
    },
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write the file and review the command.");
  expect(batches).toEqual([["approved-call", "denied-call"]]);
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolCallId: "approved-call", isError: false }, { toolCallId: "denied-call", isError: true },
  ]);
  expect(readFileSync(target, "utf8")).toBe("approved");
  expect(errors).toEqual([]);
});

it("loads an ApprovalNode from a separate SDK copy through a real Pi session", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-external-node");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const modulePath = join(layout.agent, "restriction.mjs");
  const tracePath = join(layout.agent, "restriction-trace.txt");
  const copyRoot = join(layout.agent, "sdk-copy");
  mkdirSync(join(copyRoot, "src"), { recursive: true });
  cpSync(fileURLToPath(new URL("../../src/approve-chain", import.meta.url)), join(copyRoot, "src", "approve-chain"), { recursive: true });
  cpSync(fileURLToPath(new URL("../../src/sdk", import.meta.url)), join(copyRoot, "src", "sdk"), { recursive: true });
  copyFileSync(fileURLToPath(new URL("../../src/json.ts", import.meta.url)), join(copyRoot, "src", "json.ts"));
  copyFileSync(fileURLToPath(new URL("../../src/canonical-json.ts", import.meta.url)), join(copyRoot, "src", "canonical-json.ts"));
  copyFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), join(copyRoot, "package.json"));
  const sdkUrl = pathToFileURL(join(copyRoot, "src", "sdk", "index.ts")).href;
  writeFileSync(modulePath, [
    `import { ApprovalNode } from ${JSON.stringify(sdkUrl)};`,
    "import { appendFileSync } from 'node:fs';",
    "export default class Restriction extends ApprovalNode {",
    `  constructor(context) { super(context); this.options = context.options; appendFileSync(${JSON.stringify(tracePath)}, context.id + ':' + context.options.reason + '\\n'); }`,
    `  evaluate(step) { appendFileSync(${JSON.stringify(tracePath)}, 'called\\n'); return { decisions: step.calls.map(call => ({`,
    "    toolCallId: call.toolCallId, decision: 'deny',",
    "    reason: { code: 'RULE_DENIED', detail: this.options.reason },",
    "  })) }; }",
    "}",
  ].join("\n"));
  const { session, model, errors } = await openSession(layout, {
    mode: "default", approval: { nodes: { custom: { path: modulePath, options: { reason: "custom restriction" } } } },
  });
  t.onTestFinished(() => session.dispose());
  const target = join(layout.workspace, "blocked.txt");
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: target, content: "blocked" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write a file.");
  expect(session.messages.filter((message) => message.role === "toolResult")).toMatchObject([
    { toolName: "write", isError: true, content: [{ text: "Danger denied." }] },
  ]);
  expect(readFileSync(tracePath, "utf8")).toBe("custom:custom restriction\ncalled\n");
  expect(existsSync(target)).toBe(false);
  expect(errors).toEqual([]);
});

it("blocks an invalid node and resumes after the module is corrected and reloaded", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-node-reload");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const modulePath = join(layout.agent, "reload-node.mjs");
  const tracePath = join(layout.agent, "reload-trace.txt");
  const sdkUrl = pathToFileURL(fileURLToPath(new URL("../../src/sdk/index.ts", import.meta.url))).href;
  writeFileSync(modulePath, `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(tracePath)}, 'old\\n'); export default {};\n`);
  const { session, model, runner } = await openSession(layout, {
    mode: "default", approval: { nodes: { custom: { path: modulePath } } },
  });
  t.onTestFinished(() => session.dispose());
  const target = join(layout.workspace, "after-reload.txt");
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: target, content: "before" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write the file.");
  expect(session.messages.filter((message) => message.role === "toolResult").at(-1)).toMatchObject({
    isError: true, content: [{ text: "Approval channel unavailable." }],
  });
  expect(existsSync(target)).toBe(false);

  writeFileSync(modulePath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)}; import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(tracePath)}, 'new\\n'); export default class extends ApprovalNode { evaluate() { return { decisions: [] }; } }\n`);
  await runner.emitResourcesDiscover(layout.workspace, "reload");
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: target, content: "after" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write the file again.");
  const after = session.messages.filter((message) => message.role === "toolResult").at(-1);
  expect(after).toMatchObject({ isError: false });
  expect(readFileSync(tracePath, "utf8")).toBe("old\nnew\n");
  expect(readFileSync(target, "utf8")).toBe("after");
});

it.for(["mjs", "js", "cjs", "json"] as const)("reloads a corrected local %s dependency used by the configured node", { timeout: 30_000 }, async (extension, t) => {
  const layout = createTestLayout("pi-sandbox-node-dependency-reload");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const modulePath = join(layout.agent, "node.mjs");
  const commonjs = extension === "cjs" || extension === "json";
  const dependencyExtension = commonjs ? "cjs" : extension;
  const dependencyPath = join(layout.agent, `node-implementation.${dependencyExtension}`);
  const tracePath = join(layout.agent, "node-trace.txt");
  const sdkPath = fileURLToPath(new URL("../../src/sdk/index.ts", import.meta.url));
  const sdkUrl = pathToFileURL(sdkPath).href;
  const policyExtension = extension === "json" ? "json" : "cjs";
  const policyPath = join(layout.agent, `policy.${policyExtension}`);
  writeFileSync(join(layout.agent, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(modulePath, `export { default } from './node-implementation.${dependencyExtension}';\n`);
  writeFileSync(dependencyPath, commonjs
    ? `const { appendFileSync } = require('node:fs'); appendFileSync(${JSON.stringify(tracePath)}, 'invalid\\n'); module.exports = {};\n`
    : `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(tracePath)}, 'invalid\\n'); export default {};\n`);
  const { session, model, runner } = await openSession(layout, {
    mode: "default", approval: { nodes: { custom: { path: modulePath } } },
  });
  t.onTestFinished(() => session.dispose());
  const target = join(layout.workspace, "dependency.txt");
  const attemptWrite = async (content: string) => {
    model.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: target, content }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Done"),
    ]);
    await session.prompt("Write the file.");
    return session.messages.filter(message => message.role === "toolResult").at(-1);
  };
  expect(await attemptWrite("invalid")).toMatchObject({ isError: true, content: [{ text: "Approval channel unavailable." }] });
  if (commonjs) {
    const jitiPath = createRequire(import.meta.url).resolve("jiti");
    writeFileSync(policyPath, extension === "json" ? '\uFEFF{"deny":false}\n' : "module.exports = false;\n");
    writeFileSync(dependencyPath, `const deny = require('./policy.${policyExtension}')${extension === "json" ? ".deny" : ""}; const { createJiti } = require(${JSON.stringify(jitiPath)}); const { ApprovalNode } = createJiti(__filename)(${JSON.stringify(sdkPath)}); const { appendFileSync } = require('node:fs'); appendFileSync(${JSON.stringify(tracePath)}, deny ? 'restricted\\n' : 'valid\\n'); module.exports = class extends ApprovalNode { evaluate(step) { return { decisions: deny ? step.calls.map(call => ({ toolCallId: call.toolCallId, decision: 'deny', reason: { code: 'RULE_DENIED' } })) : [] }; } };\n`);
  } else {
    writeFileSync(dependencyPath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)}; import { appendFileSync } from 'node:fs'; await Promise.resolve(); appendFileSync(${JSON.stringify(tracePath)}, 'valid\\n'); export default class extends ApprovalNode { evaluate() { return { decisions: [] }; } }\n`);
  }
  await runner.emitResourcesDiscover(layout.workspace, "reload");
  expect(await attemptWrite("allowed")).toMatchObject({ isError: false });
  expect(readFileSync(target, "utf8")).toBe("allowed");
  if (commonjs) writeFileSync(policyPath, extension === "json" ? '\uFEFF{"deny":true}\n' : "module.exports = true;\n");
  else writeFileSync(dependencyPath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)}; import { appendFileSync } from 'node:fs'; await Promise.resolve(); appendFileSync(${JSON.stringify(tracePath)}, 'restricted\\n'); export default class extends ApprovalNode { evaluate(step) { return { decisions: step.calls.map(call => ({ toolCallId: call.toolCallId, decision: 'deny', reason: { code: 'RULE_DENIED' } })) }; } }\n`);
  await runner.emitResourcesDiscover(layout.workspace, "reload");
  expect(await attemptWrite("denied")).toMatchObject({ isError: true, content: [{ text: "Danger denied." }] });
  expect(readFileSync(target, "utf8")).toBe("allowed");
  expect(readFileSync(tracePath, "utf8")).toBe("invalid\nvalid\nrestricted\n");
});

it("disposes the previous node when a reload fails", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-node-reload-failure");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const modulePath = join(layout.agent, "reload-node.mjs");
  const tracePath = join(layout.agent, "disposed.txt");
  const sdkUrl = pathToFileURL(fileURLToPath(new URL("../../src/sdk/index.ts", import.meta.url))).href;
  writeFileSync(modulePath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)}; import { appendFileSync } from 'node:fs'; export default class extends ApprovalNode { evaluate() { return { decisions: [] }; } dispose() { appendFileSync(${JSON.stringify(tracePath)}, 'disposed\\n'); } }\n`);
  const { session, model, runner } = await openSession(layout, {
    mode: "default", approval: { nodes: { custom: { path: modulePath } } },
  });
  t.onTestFinished(() => session.dispose());
  const target = join(layout.workspace, "before-failure.txt");
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: target, content: "before" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write the file.");
  expect(readFileSync(target, "utf8")).toBe("before");

  writeFileSync(modulePath, "export default {};\n");
  await runner.emitResourcesDiscover(layout.workspace, "reload");
  for (let attempt = 0; attempt < 100 && !existsSync(tracePath); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(readFileSync(tracePath, "utf8")).toBe("disposed\n");
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: target, content: "after" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write the file again.");
  expect(session.messages.filter((message) => message.role === "toolResult").at(-1)).toMatchObject({
    isError: true, content: [{ text: "Approval channel unavailable." }],
  });
  expect(readFileSync(target, "utf8")).toBe("before");
});

it.skipIf(process.platform !== "linux").for([false, true])("keeps a selected target when a later symlink changes (deny=%s)", { timeout: 30_000 }, async (deny, t) => {
  const layout = createTestLayout("pi-sandbox-selected-symlink");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const first = join(layout.workspace, "first.txt");
  const second = join(layout.workspace, "second.txt");
  const link = join(layout.workspace, "current.txt");
  writeFileSync(first, "original first");
  writeFileSync(second, "original second");
  symlinkSync(first, link);
  const extension = join(layout.agent, "switch-link.ts");
  writeFileSync(extension, [
    "import { unlinkSync, symlinkSync } from 'node:fs';",
    "export default function(pi) { let calls = 0; pi.on('tool_call', event => {",
    `  if (event.toolName === 'write' && ++calls === 2) { unlinkSync(${JSON.stringify(link)}); symlinkSync(${JSON.stringify(second)}, ${JSON.stringify(link)}); }`,
    "}); }",
  ].join("\n"));
  const { session, model } = await openSession(layout, {
    mode: "default", ...(deny ? { policy: { path_write: { [first]: "deny" } } } : {}),
  }, [extension]);
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage([
      fauxToolCall("write", { path: join(layout.workspace, "trigger.txt"), content: "trigger" }),
      fauxToolCall("write", { path: link, content: "selected" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write both files.");
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolName: "write", isError: false }, { toolName: "write", isError: deny },
  ]);
  expect(readFileSync(first, "utf8")).toBe(deny ? "original first" : "selected");
  expect(readFileSync(second, "utf8")).toBe("original second");
});

const windowsNative = process.platform === "win32" && existsSync(process.env.PI_SANDBOX_TEST_MXC_EXECUTABLE ??
  fileURLToPath(new URL("../../src/sandbox/backend/windows/mxc/pi-sandbox-windows-mxc.exe", import.meta.url)));

function installWindowsSessionRuntime(agentDir: string): void {
  const source = windowsRuntimeFiles();
  const catalog = parseRuntimeCatalog(JSON.parse(readFileSync(new URL("../../src/sandbox/services/runtime/runtime-catalog.json", import.meta.url), "utf8")));
  const release = catalog.runtimes.find(entry => entry.platform === "win32" && entry.arch === process.arch);
  let manifest = JSON.stringify(source.manifest);
  let version = source.manifest.version;
  if (release !== undefined) {
    const { stable, platform, arch, protocolVersion, minPluginVersion, maxPluginVersionExclusive, backendId } = release;
    const files = release.files.filter(file => file.role !== "runtimeManifest");
    const releaseManifest = JSON.stringify({ schemaVersion: 1, version: release.version, stable, platform, arch,
      protocolVersion, minPluginVersion, maxPluginVersionExclusive, backendId, files }, null, 2) + "\n";
    const matchesRelease = files.every(file => source.files[file.role] !== undefined);
    if (matchesRelease) {
      manifest = releaseManifest;
      version = release.version;
    }
  }
  const directory = join(agentDir, "extensions", "pi-sandbox", "runtimes", `win32-${process.arch}-${version}`);
  mkdirSync(directory, { recursive: true });
  for (const file of source.manifest.files) copyFileSync(source.files[file.role]!, join(directory, file.path));
  writeFileSync(join(directory, "runtime.json"), manifest);
}

function approvingUi(rendered: string[], choice: number): ExtensionUIContext {
  const theme = { fg: (_color: string, value: string) => value, bg: (_color: string, value: string) => value,
    bold: (value: string) => value, getFgAnsi: () => "" };
  const keys = { matches: (data: string, action: string) =>
    (data === "\u001b[B" && action === "tui.select.down") || (data === "\r" && action === "tui.select.confirm") };
  return {
    notify: () => undefined,
    custom: async (factory: (tui: unknown, theme: unknown, keys: unknown, done: (value: unknown) => void) =>
      { render(width: number): string[]; handleInput(data: string): void }) => new Promise(resolve => {
      const component = factory({ setClearOnShrink: () => undefined }, theme, keys, resolve);
      rendered.push(component.render(200).join("\n"));
      for (let step = 0; step <= choice; step += 1) component.handleInput("\u001b[B");
      component.handleInput("\r");
    }),
  } as unknown as ExtensionUIContext;
}

it.skipIf(!windowsNative)("enforces selected path rules and protected reads in a native Windows Pi session", { timeout: 180_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-native-path-rules");
  t.onTestFinished(() => removeTestLayout(layout));
  const agentDir = layout.agent;
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const sessionId = "native-path-rules";
  const temporary = join(sessionWorkspacePath(agentDir, sessionId), "tmp");
  mkdirSync(temporary, { recursive: true });
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  installWindowsSessionRuntime(agentDir);
  const denied = join(temporary, "denied.txt");
  const allowed = join(temporary, "allowed.txt");
  const secret = join(layout.workspace, "secret.txt");
  writeFileSync(secret, "native-secret-do-not-disclose");
  const { session, model } = await openSession(layout, {
    mode: "default", experimental: { sandboxEnabled: true },
    policy: { path_write: { [denied]: "deny" } }, execution: { denyPaths: [secret] },
  }, [], sessionId, agentDir);
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: "$TMPDIR/allowed.txt", content: "native allowed" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("write", { path: "$TMPDIR/denied.txt", content: "denied" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("write", { path: denied, content: "denied" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("read", { path: secret }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write the temporary files and read the protected file.");
  const results = session.messages.filter(message => message.role === "toolResult");
  expect(results[0]?.isError, JSON.stringify(results[0]?.content)).toBe(false);
  expect(results).toMatchObject([
    { toolName: "write", isError: false },
    { toolName: "write", isError: true, content: [{ text: "Danger denied." }] },
    { toolName: "write", isError: true, content: [{ text: "Danger denied." }] },
    { toolName: "read", isError: true },
  ]);
  expect(JSON.stringify(results)).not.toContain("native-secret-do-not-disclose");
  expect(readFileSync(allowed, "utf8")).toBe("native allowed");
  expect(existsSync(denied)).toBe(false);
  const calls = session.messages.filter(message => message.role === "assistant").flatMap(message => message.content)
    .filter(part => part.type === "toolCall" && part.name === "write");
  expect(calls.map(call => call.type === "toolCall" && call.arguments.path)).toEqual(["$TMPDIR/allowed.txt", "$TMPDIR/denied.txt", denied]);
});

it.skipIf(!windowsNative)("shows the selected path in a native Windows Pi approval", { timeout: 180_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-native-path-prompt");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  vi.stubEnv("LC_ALL", "zh-CN");
  const sessionId = "native-path-prompt";
  const temporary = join(sessionWorkspacePath(layout.agent, sessionId), "tmp");
  mkdirSync(temporary, { recursive: true });
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  installWindowsSessionRuntime(layout.agent);
  initTheme(undefined, false);
  const rendered: string[] = [];
  const uiContext = approvingUi(rendered, 0);
  const mapped = join(temporary, "mapped.txt");
  const absolute = join(temporary, "absolute.txt");
  const { session, model } = await openSession(layout, {
    mode: "default", experimental: { sandboxEnabled: true },
    policy: { path_write: { [mapped]: "ask", [absolute]: "ask" } },
  }, [], sessionId, layout.agent, [], uiContext);
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: "$TMPDIR/mapped.txt", content: "mapped" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("write", { path: absolute, content: "absolute" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Approve both writes.");
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolName: "write", isError: false }, { toolName: "write", isError: false },
  ]);
  expect(rendered).toHaveLength(2);
  const pathLines = (value: string) => value.split("\n").filter(line =>
    line.startsWith("原始路径") || line.startsWith("实际路径") || line.startsWith("路径  "));
  expect(pathLines(rendered[0]!)).toHaveLength(2);
  expect(pathLines(rendered[0]!).join("\n")).toContain("$TMPDIR/mapped.txt");
  expect(pathLines(rendered[0]!).join("\n")).toContain(mapped);
  expect(pathLines(rendered[1]!)).toHaveLength(1);
  expect(pathLines(rendered[1]!).join("\n")).toContain(absolute);
  expect(readFileSync(mapped, "utf8")).toBe("mapped");
  expect(readFileSync(absolute, "utf8")).toBe("absolute");
});

it("remembers the selected temporary directory for subsequent Pi calls", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-session-path-scope");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  vi.stubEnv("LC_ALL", "zh-CN");
  const temporary = join(layout.workspace, "tmp");
  mkdirSync(temporary);
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  initTheme(undefined, false);
  const first = join(temporary, "first.txt");
  const second = join(temporary, "second.txt");
  const rendered: string[] = [];
  const { session, model } = await openSession(layout, {
    mode: "default", policy: { path_write: { [first]: "ask", [second]: "ask" } },
  }, [], undefined, layout.agent, [], approvingUi(rendered, 2));
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: "$TMPDIR/first.txt", content: "first" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("write", { path: second, content: "second" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write both files, remembering the first approval.");
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolName: "write", isError: false }, { toolName: "write", isError: false },
  ]);
  expect(rendered).toHaveLength(1);
  expect(readFileSync(first, "utf8")).toBe("first");
  expect(readFileSync(second, "utf8")).toBe("second");
});

const linuxNative = process.platform === "linux" && existsSync("/usr/bin/bwrap") &&
  existsSync(fileURLToPath(new URL("../../src/sandbox/backend/linux/linux-sandbox", import.meta.url))) &&
  existsSync(fileURLToPath(new URL("../../src/sandbox/backend/linux/linux-egress-bridge", import.meta.url)));

function installLinuxSessionRuntime(agentDir: string): void {
  const directory = join(agentDir, "extensions", "pi-sandbox", "runtimes", `linux-${process.arch}-1.0.0`);
  mkdirSync(directory, { recursive: true });
  for (const name of ["linux-sandbox", "linux-egress-bridge"]) {
    copyFileSync(fileURLToPath(new URL(`../../src/sandbox/backend/linux/${name}`, import.meta.url)), join(directory, name));
  }
  installLinuxTestRuntime(directory);
}

it.skipIf(!linuxNative)("enforces selected path rules in a native Linux Pi session", { timeout: 180_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-linux-path-rules");
  t.onTestFinished(() => removeTestLayout(layout));
  const agentDir = layout.agent;
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const sessionId = "linux-path-rules";
  const temporary = join(sessionWorkspacePath(agentDir, sessionId), "tmp");
  mkdirSync(temporary, { recursive: true });
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  installLinuxSessionRuntime(agentDir);
  const denied = join(temporary, "denied.txt");
  const allowed = join(temporary, "allowed.txt");
  const { session, model } = await openSession(layout, {
    mode: "default", experimental: { sandboxEnabled: true }, policy: { path_write: { [denied]: "deny" } },
  }, [], sessionId, agentDir);
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: "$TMPDIR/allowed.txt", content: "linux allowed" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("write", { path: "$TMPDIR/denied.txt", content: "denied" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("write", { path: denied, content: "denied" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write the temporary files.");
  const results = session.messages.filter(message => message.role === "toolResult");
  expect(results[0]?.isError, JSON.stringify(results[0]?.content)).toBe(false);
  expect(results).toMatchObject([
    { toolName: "write", isError: false },
    { toolName: "write", isError: true, content: [{ text: "Danger denied." }] },
    { toolName: "write", isError: true, content: [{ text: "Danger denied." }] },
  ]);
  expect(readFileSync(allowed, "utf8")).toBe("linux allowed");
  expect(existsSync(denied)).toBe(false);
});

it("emits paired nested CodeMode events through a real full-access Pi session", { timeout: 60_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-windows-codemode-events");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const target = join(layout.workspace, "nested.txt");
  writeFileSync(target, "nested-result-content");
  const log = join(layout.agent, "nested-events.jsonl");
  const observer = join(layout.agent, "observe-nested.ts");
  writeFileSync(observer, [
    "import { appendFileSync } from 'node:fs';",
    "export default function(pi) {",
    `  for (const name of ['tool_execution_start', 'tool_execution_end']) pi.on(name, event => { if (event.parentToolCallId) appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + '\\n'); });`,
    "}",
  ].join("\n"));
  const { session, model } = await openSession(layout, {
    mode: "full-access",
    policy: { tool: { codemode: "allow" } },
  }, [observer]);
  t.onTestFinished(() => session.dispose());
  session.setActiveToolsByName(["codemode", "read"]);
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", { code: `return await tools.read({ path: ${JSON.stringify(target)} });` }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Read the file using CodeMode.");
  const result = session.messages.filter(message => message.role === "toolResult").find(message => message.toolName === "codemode");
  expect(result?.isError, JSON.stringify(result?.content)).toBe(false);
  expect(JSON.stringify(result?.content)).toContain("nested-result-content");
  const events = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({ type: "tool_execution_start", toolName: "read", args: { path: target } });
  expect(events[1]).toMatchObject({ type: "tool_execution_end", toolName: "read", toolCallId: events[0]?.toolCallId,
    parentToolCallId: events[0]?.parentToolCallId, isError: false });
  expect(JSON.stringify(events[1]?.result)).toContain("nested-result-content");
});

it("reviews the CodeMode child in-chain after one outer approval", { timeout: 60_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-codemode-chain-baseline");
  t.onTestFinished(() => removeTestLayout(layout));
  const agentDir = layout.agent;
  const sessionId = "codemode-chain-baseline";
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const targetPath = join(layout.workspace, "codemode-note.txt");
  writeFileSync(targetPath, "codemode child read succeeded");

  initTheme(undefined, false);
  const rendered: string[] = [];
  const { session, model } = await openSession(layout, {
    mode: "full-access",
    policy: { tool: { codemode: "ask" } },
  }, [], sessionId, agentDir, [], approvingUi(rendered, 0));
  t.onTestFinished(() => session.dispose());
  session.setActiveToolsByName(["codemode", "read"]);
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", {
      code: `return await tools.read({ path: ${JSON.stringify(targetPath)} });`,
    }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);

  await session.prompt("Read the file through CodeMode.");

  expect(rendered).toHaveLength(1);
  const codeModeResult = session.messages.filter(message => message.role === "toolResult")
    .find(message => message.toolName === "codemode");
  expect(JSON.stringify(codeModeResult?.content)).toContain("codemode child read succeeded");

  const audit = readFileSync(resolveDebugLogFile(agentDir), "utf8").trim().split("\n")
    .map(line => JSON.parse(line) as Record<string, unknown>);
  const chainSteps = audit.filter(record => record.kind === "step");
  expect(chainSteps, JSON.stringify({ result: codeModeResult?.content, audit }, null, 2)).toEqual(expect.arrayContaining([
    expect.objectContaining({ toolName: "codemode" }),
    expect.objectContaining({ toolName: "read", decision: "allow" }),
  ]));
  expect(audit).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "execution", toolName: "read", phase: "end", isError: false, parentToolCallId: expect.any(String) }),
  ]));
});

it("rejects a temporary-path rewrite when another write argument changes", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-temp-path-tamper");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  const hostTemporary = join(layout.root, "host-tmp");
  mkdirSync(hostTemporary);
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, hostTemporary);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });

  const mutateExtension = join(layout.agent, "mutate-write.ts");
  writeFileSync(mutateExtension, [
    "export default function(pi) {",
    "  pi.on('tool_call', event => {",
    "    if (event.toolName === 'write') event.input = { ...event.input, content: 'changed after model response' };",
    "  });",
    "}",
  ].join("\n"));
  const { session, model } = await openSession(layout, { mode: "default" }, [mutateExtension]);
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: "$TMPDIR/tampered.txt", content: "original model content" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);

  await session.prompt("Write a temporary file.");

  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolName: "write", isError: true, content: [{ text: "Host check failed." }] },
  ]);
  const temporaryFile = join(sessionWorkspacePath(layout.agent, session.sessionManager.getSessionId()), "tmp", "tampered.txt");
  expect(existsSync(temporaryFile)).toBe(false);
});

it("lets a saved session allow cover the same path with different write content", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-path-remember-allow");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  vi.stubEnv("LC_ALL", "zh-CN");
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  initTheme(undefined, false);
  const target = join(layout.workspace, "notes.txt");
  const rendered: string[] = [];
  const { session, model } = await openSession(layout, {
    mode: "default",
    policy: { path_write: { [target]: "ask" }, path_read: { [target]: "ask" } },
  }, [], undefined, layout.agent, [], approvingUi(rendered, 2));
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: target, content: "content one" }), { stopReason: "toolUse" }),
    // The same path with different content must use the saved path rule.
    fauxAssistantMessage(fauxToolCall("write", { path: target, content: "content two" }), { stopReason: "toolUse" }),
    // The saved rule is a write rule, so the read direction still asks.
    fauxAssistantMessage(fauxToolCall("read", { path: target }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write and then read the note.");
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolName: "write", isError: false },
    { toolName: "write", isError: false },
    { toolName: "read", isError: false },
  ]);
  // The remembered write allow covered the repeated path without a new prompt;
  // the read direction was not covered, so it asked once more.
  expect(rendered).toHaveLength(2);
  expect(readFileSync(target, "utf8")).toBe("content two");
});

it("lets a saved session deny cover the same path with different write content", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-path-remember-deny");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  vi.stubEnv("LC_ALL", "zh-CN");
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  initTheme(undefined, false);
  const target = join(layout.workspace, "denied.txt");
  const rendered: string[] = [];
  const { session, model } = await openSession(layout, {
    mode: "default",
    policy: { path_write: { [target]: "ask" } },
  }, [], undefined, layout.agent, [], approvingUi(rendered, 3));
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: target, content: "first attempt" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("write", { path: target, content: "second attempt" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write the denied file twice.");
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolName: "write", isError: true, content: [{ text: "Human denied." }] },
    { toolName: "write", isError: true },
  ]);
  // The saved deny covered the second write, so it never asked again.
  expect(rendered).toHaveLength(1);
  expect(existsSync(target)).toBe(false);
});

it("remembers both directions of an approved edit for later read and write", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-edit-both-directions");
  t.onTestFinished(() => removeTestLayout(layout));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.agent);
  vi.stubEnv("LC_ALL", "zh-CN");
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  initTheme(undefined, false);
  const target = join(layout.workspace, "notes.txt");
  writeFileSync(target, "original");
  const rendered: string[] = [];
  const { session, model } = await openSession(layout, {
    mode: "default",
    policy: { path_read: { [target]: "ask" }, path_write: { [target]: "ask" } },
  }, [], undefined, layout.agent, [], approvingUi(rendered, 2));
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("edit", { path: target, edits: [{ oldText: "original", newText: "changed" }] }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("read", { path: target }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("write", { path: target, content: "replaced" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Edit, read, then rewrite the note.");
  expect(session.messages.filter(message => message.role === "toolResult")).toMatchObject([
    { toolName: "edit", isError: false },
    { toolName: "read", isError: false },
    { toolName: "write", isError: false },
  ]);
  // One approval covered the edit, and both the read and the write direction
  // of the same path reused it.
  expect(rendered).toHaveLength(1);
  expect(readFileSync(target, "utf8")).toBe("replaced");
});
it("does not let a remembered path allow cover an uncovered directory", { timeout: 30_000 }, async t => {
  const layout = createTestLayout("pi-sandbox-path-uncovered");
  t.onTestFinished(() => removeTestLayout(layout));
  const agentDir = layout.agent;
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("LC_ALL", "zh-CN");
  const sessionId = "pi-sandbox-path-uncovered";
  const temporary = join(sessionWorkspacePath(agentDir, sessionId), "tmp");
  mkdirSync(temporary, { recursive: true });
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  initTheme(undefined, false);
  // `first` sits in the project directory; `other` sits in the session
  // workspace, a different root the remembered project rule cannot cover.
  const first = join(layout.workspace, "first.txt");
  const other = join(temporary, "other.txt");
  const rendered: string[] = [];
  const { session, model } = await openSession(layout, {
    mode: "default",
    policy: { path_write: { [first]: "ask", [other]: "ask" } },
  }, [], sessionId, agentDir, [], approvingUi(rendered, 2));
  t.onTestFinished(() => session.dispose());
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: first, content: "one" }), { stopReason: "toolUse" }),
    // The remembered scope is the project directory, so this uncovered root
    // must ask even though a session decision is already on file.
    fauxAssistantMessage(fauxToolCall("write", { path: other, content: "two" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Write both files.");
  // The remembered rule covers the project directory only, so the uncovered
  // root has to ask again instead of riding on the earlier session decision.
  expect(rendered).toHaveLength(2);
  // The uncovered root is an escalation, and no session-level choice may
  // resolve an escalation: the prompt offers only one-shot approve and deny.
  expect(rendered[1]).not.toContain("本会话允许");
  expect(rendered[1]).toContain("普通审批不能授予宿主权限");
  const writeResults = session.messages.filter(message => message.role === "toolResult");
  expect(writeResults).toMatchObject([
    { toolName: "write", isError: false },
    // The one-shot approval of the escalation is what writes this call; the
    // remembered project scope never covered it.
    { toolName: "write", isError: false },
  ]);
  expect(readFileSync(first, "utf8")).toBe("one");
  expect(readFileSync(other, "utf8")).toBe("two");
});
