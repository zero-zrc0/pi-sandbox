import { checkedStep } from "#approve-chain-test/step-fixture";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createConnection, createServer as createTcpServer } from "node:net";
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type McpExtensionOptions, type RegisteredMcpServer } from "@earendil-works/pi-coding-agent";
import { resolveConfigPaths } from "#config/config-paths";
import { createApprovalChainConfigOwner } from "#config/owner";
import { createControlledExecution } from "#sandbox/index";
import { createSandboxBypass } from "#sandbox/adapters/pi/tool-elevation";
import { sessionWorkspacePath } from "#sandbox/filesystem/session-workspace";
import { ExecutionController } from "#sandbox/execution/controller";
import { EgressService } from "#sandbox/services/egress";
import type { SandboxRuntimeState } from "#sandbox/services/runtime/runtime-manager";
import type { RuntimeFileEntry, RuntimeFileRole } from "#sandbox/services/runtime/runtime-catalog";
import type { ResolvedRuntimeFiles } from "#sandbox/services/runtime/runtime-store";
import type { AnyToolDefinition } from "#sandbox/adapters/pi/execution-adapter";
import type { ExecutionOutcome, ExecutionRecord, SandboxExecutionRequest } from "#sandbox/execution/types";
import { compileTestRequest, createTestLayout, makeController, makeExecutionCall, removeTestLayout, runtimeEnvironment, waitFor, waitForProcessGone } from "./fixtures/harness";
import { createTestDirectBackend } from "./fixtures/direct-backend";
import { PROTECTED_CONTROL_DIRECTORY_NAMES } from "#sandbox/filesystem/path";
import { prepareWindowsRuntimeExecutable } from "#sandbox/services/runtime/runtime-windows-integrity";
import { findSystemBubblewrap } from "../../src/sandbox/backend/linux/bwrap-selection.mjs";
import { selectExecutionEnvironment } from "../../src/sandbox/execution/plan";

const cleanup: (() => Promise<void>)[] = [];
const windowsExecutable = process.env.PI_SANDBOX_TEST_MXC_EXECUTABLE ??
  fileURLToPath(new URL("../../src/sandbox/backend/windows/mxc/pi-sandbox-windows-mxc.exe", import.meta.url));
const windowsNative = process.platform === "win32" && existsSync(windowsExecutable);
const linuxLauncher = fileURLToPath(new URL("../../src/sandbox/backend/linux/linux-sandbox", import.meta.url));
const linuxNative = process.platform === "linux" && existsSync(linuxLauncher) &&
  findSystemBubblewrap(process.env.PATH ?? "", process.cwd()) !== undefined;
const privateAddress = Object.values(networkInterfaces()).flat().find(address => address?.family === "IPv4" && !address.internal)?.address;
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

/** The readable text of a failed tool result, or `undefined` when it succeeded. */
function toErrorText(result: unknown): string | undefined {
  if (result instanceof Error) return result.message;
  if (typeof result !== "object" || result === null || !("isError" in result)) return undefined;
  return (result as { readonly isError?: unknown }).isError === true ? JSON.stringify(result) : undefined;
}

function setup(
  mode: "default" | "auto-review" | "read-only" | "full-access" = "default",
  native = false,
  scenario = "ok",
  sandboxEnabled = true,
  egress?: EgressService,
  mcpLoadConfig?: McpExtensionOptions["loadConfig"] | null,
) {
  const layout = createTestLayout("controlled-production");
  const source = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
  const definitions = new Map<string, AnyToolDefinition>();
  const sources = new Map<string, string>();
  const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
  const records: unknown[] = [];
  const controllers: ExecutionController[] = [];
  const registeredServers: RegisteredMcpServer[] = [];
  const ctx = { cwd: layout.workspace, isProjectTrusted: () => true,
    sessionManager: SessionManager.inMemory(layout.workspace, { id: "controlled-session" }),
  } as unknown as ExtensionToolContext;
  const paths = resolveConfigPaths({ agentDir: layout.agent, cwd: layout.workspace });
  const owner = createApprovalChainConfigOwner({ paths, cwd: layout.workspace, projectTrusted: true, platform: process.platform });
  // Production keeps one config owner per session (src/index.ts runtimeFor).
  // Most cases share the single owner; the cross-session sandbox-tool case
  // registers a second one so its rule table really differs.
  const sessionOwners = new Map<string, ReturnType<typeof createApprovalChainConfigOwner>>([
    [ctx.sessionManager.getSessionId(), owner],
  ]);
  if (mode !== "default" || sandboxEnabled) {
    mkdirSync(join(layout.agent, "extensions", "pi-sandbox"), { recursive: true });
    writeFileSync(paths.globalConfigFile, JSON.stringify({ mode, experimental: { sandboxEnabled } }));
  }
  const runtimePlatform = process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin";
  const runtimeArch = process.arch === "arm64" ? "arm64" : "x64";
  const backendId = runtimePlatform === "linux" ? "linux-bwrap-landlock-seccomp" : runtimePlatform === "win32" ? "windows-mxc" : "unsupported-platform";
  const runtimeRoot = join(dirname(dirname(source)), "runtimes");
  mkdirSync(runtimeRoot, { recursive: true });
  const runtimeDirectory = mkdtempSync(join(runtimeRoot, "test-runtime-"));
  const runtimeFiles: Partial<Record<RuntimeFileRole, string>> = {};
  const runtimeManifestFiles: RuntimeFileEntry[] = [];
  const installRuntimeFile = (role: RuntimeFileRole, sourcePath: string, targetName: string, executable: boolean) => {
    if (!existsSync(sourcePath)) return;
    const targetPath = join(runtimeDirectory, targetName);
    copyFileSync(sourcePath, targetPath);
    if (native && role === "windowsExecutable") prepareWindowsRuntimeExecutable(targetPath);
    runtimeFiles[role] = targetPath;
    runtimeManifestFiles.push({
      role,
      path: targetName,
      executable,
    });
  };
  if (runtimePlatform === "win32") {
    const module = join(dirname(dirname(source)), "src/sandbox/backend/windows/mxc");
    const testExecutable = process.env.PI_SANDBOX_TEST_MXC_EXECUTABLE;
    installRuntimeFile("windowsExecutable", windowsExecutable, "pi-sandbox-windows-mxc.exe", true);
    if (testExecutable && runtimeFiles.windowsExecutable) {
      const target = join(runtimeDirectory, "mxc-runtime.json");
      writeFileSync(target, JSON.stringify({ schemaVersion: 1, backend: "windows-mxc", version: "1.0.0",
        sdkRevision: "b21120168d70befe12356411423266bfef168446" }));
      runtimeFiles.mxcManifest = target;
      runtimeManifestFiles.push({ role: "mxcManifest", path: "mxc-runtime.json", executable: false });
    } else {
      installRuntimeFile("mxcManifest", join(module, "mxc-runtime.json"), "mxc-runtime.json", false);
    }
  } else if (runtimePlatform === "linux") {
    const module = join(dirname(dirname(source)), "src/sandbox/backend/linux");
    installRuntimeFile("linuxLauncher", join(module, "linux-sandbox"), "linux-sandbox", true);
    installRuntimeFile("egressBridge", join(module, "linux-egress-bridge"), "linux-egress-bridge", true);
    installRuntimeFile("bubblewrap", "/usr/bin/bwrap", "bwrap", true);
    if (runtimeFiles.bubblewrap) {
      const licensePath = join(runtimeDirectory, "bwrap.LICENSE");
      writeFileSync(licensePath, "test license");
      runtimeFiles.bubblewrapLicense = licensePath;
      runtimeManifestFiles.push({ role: "bubblewrapLicense", path: "bwrap.LICENSE", executable: false });
    }
  }
  const requiredRuntimeFileCount = runtimePlatform === "linux" ? 4 : runtimePlatform === "win32" ? 2 : 0;
  const bubblewrapVersion = runtimeFiles.bubblewrap !== undefined
    ? /^bubblewrap (\d+\.\d+\.\d+)/u.exec(spawnSync(runtimeFiles.bubblewrap, ["--version"], { encoding: "utf8" }).stdout ?? "")?.[1]
    : undefined;
  if (runtimeManifestFiles.length === requiredRuntimeFileCount && requiredRuntimeFileCount > 0 &&
      (runtimePlatform !== "linux" || bubblewrapVersion !== undefined)) {
    writeFileSync(join(runtimeDirectory, "runtime.json"), JSON.stringify({
      schemaVersion: 1,
      version: "1.0.0",
      stable: true,
      platform: runtimePlatform,
      arch: runtimeArch,
      protocolVersion: 3,
      minPluginVersion: "1.0.0",
      maxPluginVersionExclusive: "2.0.0",
      backendId,
      files: runtimeManifestFiles,
      ...(runtimePlatform === "linux" ? { components: { bubblewrapVersion, bubblewrapSourceCommit: "a".repeat(40) } } : {}),
    }));
  }
  const runtime = {
    directory: runtimeDirectory,
    storageRoot: runtimeRoot,
    source: "manual",
    manifest: {
      schemaVersion: 1,
      version: "1.0.0",
      stable: true,
      platform: runtimePlatform,
      arch: runtimeArch,
      protocolVersion: 3,
      minPluginVersion: "1.0.0",
      maxPluginVersionExclusive: "2.0.0",
      backendId,
      files: runtimeManifestFiles,
      ...(runtimePlatform === "linux" ? { components: { bubblewrapVersion: bubblewrapVersion ?? "0.13.2", bubblewrapSourceCommit: "a".repeat(40) } } : {}),
    },
    files: runtimeFiles,
  } as unknown as ResolvedRuntimeFiles;
  const runtimeState: SandboxRuntimeState = backendId === "unsupported-platform"
    ? { status: "unavailable", reason: "unsupported test platform" }
    : { status: "ready", runtime };
  const api = {
    events: new EventEmitter(),
    registerTool: (definition: AnyToolDefinition) => { definitions.set(definition.name, definition); sources.set(definition.name, source); },
    registerToolRenderer: () => undefined, registerCommand: () => undefined,
    getAllTools: () => [...definitions.values()].map(definition => ({ name: definition.name,
      description: definition.description, parameters: definition.parameters,
      ...(definition.exposure === undefined ? {} : { exposure: definition.exposure }),
      ...(definition.namespace ? { namespace: definition.namespace } : {}), sourceInfo: {
        path: sources.get(definition.name), source: "local", scope: "user", origin: "top-level",
      } })),
    getMcpServers: () => registeredServers, getActiveTools: () => [], setActiveTools: () => undefined,
    appendEntry: (_type: string, value: unknown) => records.push(value),
    on: (event: string, handler: (...args: unknown[]) => unknown) => { handlers.set(event, [...(handlers.get(event) ?? []), handler]); return () => undefined; },
  } as unknown as ExtensionAPI;
  const controllerFactory = (_ctx: ExtensionContext, onRecord: (record: ExecutionRecord) => void) => {
    const controller = makeController({ layout, onRecord, scenario, directBackend: createTestDirectBackend({ id: backendId, scenario }),
      ...(egress === undefined ? {} : { egress: {
        acquire: async request => (await egress.acquireForPlan(request))?.grant ?? null,
        revoke: leaseId => { egress.revoke(leaseId); },
      } }) });
    controllers.push(controller);
    return controller;
  };
  const execution = createControlledExecution({
    agentDir: layout.agent,
    runtime: () => runtimeState,
    snapshot: (snapshotCtx: ExtensionContext) => {
      const id = snapshotCtx.sessionManager.getSessionId();
      return (sessionOwners.get(id) ?? owner).snapshot({ sessionId: id });
    },
    ...(native ? {} : { controller: controllerFactory }),
    mcp: mcpLoadConfig === null ? {} : { loadConfig: mcpLoadConfig ?? (() => ({ servers: [], errors: [] })) },
  });
  execution.install(api);
  cleanup.push(async () => {
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown", reason: "quit" }, ctx);
    await egress?.dispose();
    rmSync(runtimeDirectory, { recursive: true, force: true });
    removeTestLayout(layout);
  });
  const emit = async (name: string, eventContext: ExtensionToolContext = ctx, event: unknown = { type: name }) => {
    for (const handler of handlers.get(name) ?? []) await handler(event, eventContext);
  };
  return { layout, paths, ctx, owner, sessionOwners, execution, definitions, sources, records, controllers, registeredServers, api, emit, runtimeDirectory };
}

describe("production controlled execution boundary", () => {
  it("updates the configuration revision only when its actual inputs change", () => {
    const rig = setup();
    const first = rig.execution.configurationRevision(rig.ctx);
    rig.owner.reload({ sessionId: rig.ctx.sessionManager.getSessionId() });
    expect(rig.execution.configurationRevision(rig.ctx)).toBe(first);

    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ mode: "read-only", experimental: { sandboxEnabled: true } }));
    rig.owner.reload({ sessionId: rig.ctx.sessionManager.getSessionId() });
    const changed = rig.execution.configurationRevision(rig.ctx);
    expect(changed).not.toBe(first);
    expect(rig.execution.configurationRevision(rig.ctx)).toBe(changed);

    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ mode: "default", experimental: { sandboxEnabled: true } }));
    rig.owner.reload({ sessionId: rig.ctx.sessionManager.getSessionId() });
    expect(rig.execution.configurationRevision(rig.ctx)).not.toBe(changed);
    expect(rig.execution.configurationRevision(rig.ctx)).not.toBe(first);
  });

  it("keeps the captured tool executor when its registration changes during approval", async () => {
    const rig = setup();
    const event = { type: "tool_call" as const, toolName: "write", toolCallId: "registered-old",
      input: { path: "old-registration.txt", content: "old batch" } };
    let release!: () => void;
    let waiting = false;
    const approval = rig.execution.guard(event, rig.ctx, async () => {
      waiting = true;
      await new Promise<void>(resolve => { release = resolve; });
      return undefined;
    });
    await waitFor(() => waiting);
    rig.sources.set("write", join(rig.layout.workspace, "replacement-extension.ts"));
    release();
    expect(await approval).toBeUndefined();
    const result = await rig.definitions.get("write")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(readFileSync(join(rig.layout.workspace, "old-registration.txt"), "utf8")).toBe("old batch");
    expect(await rig.execution.guard({ ...event, toolCallId: "registered-new" }, rig.ctx, async () => undefined)).toMatchObject({ block: true });
  });

  it("updates the revision when runtime inputs change at the same version and path", () => {
    const rig = setup();
    let runtime = { status: "ready", runtime: { directory: "/runtime", storageRoot: "/root",
      manifest: { version: "1.0.0", backendId: "backend-a" }, source: "managed", files: {} } } as unknown as SandboxRuntimeState;
    const execution = createControlledExecution({
      snapshot: ctx => rig.owner.snapshot({ sessionId: ctx.sessionManager.getSessionId() }),
      runtime: () => runtime,
    });
    const initial = execution.configurationRevision(rig.ctx);
    runtime = structuredClone(runtime);
    expect(execution.configurationRevision(rig.ctx)).toBe(initial);
    runtime = { status: "ready", runtime: { directory: "/runtime", storageRoot: "/root",
      manifest: { version: "1.0.0", backendId: "backend-b" }, source: "managed", files: {} } } as unknown as SandboxRuntimeState;
    expect(execution.configurationRevision(rig.ctx)).not.toBe(initial);
  });

  it.skipIf(process.platform !== "linux" || !existsSync(fileURLToPath(new URL("../../src/sandbox/backend/linux/linux-sandbox", import.meta.url))))(
    "enforces configured sensitive paths through the production Linux backend", async () => {
      const rig = setup("default", true);
      const secretDir = join(rig.layout.workspace, "private-dir");
      const secretFile = join(rig.layout.workspace, "private.txt");
      mkdirSync(secretDir);
      writeFileSync(join(secretDir, "data.txt"), "private-dir-data");
      writeFileSync(secretFile, "private-file-data");
      writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ mode: "default", experimental: { sandboxEnabled: true },
        execution: { denyPaths: [secretDir, secretFile] } }));
      rig.owner.reload({ sessionId: rig.ctx.sessionManager.getSessionId() });
      const command = "set -eu; printf saved > sibling.txt; test ! -e private-dir/data.txt; " +
        "test \"$(stat -c %s private.txt)\" = 0; printf protected";
      const event = { type: "tool_call" as const, toolName: "bash", toolCallId: "sensitive-linux", input: { command } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const result = await rig.definitions.get("bash")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(JSON.stringify(result)).toContain("protected");
      expect(readFileSync(join(rig.layout.workspace, "sibling.txt"), "utf8")).toBe("saved");
      expect(readFileSync(secretFile, "utf8")).toBe("private-file-data");
    }, 30_000,
  );

  it.skipIf(!windowsNative)(
    "continues using the selected runtime after a same-version file change", async () => {
      const rig = setup("default", true);
      const event = { type: "tool_call" as const, toolName: "write", toolCallId: "runtime-replaced",
        input: { path: "out.txt", content: "data" } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const manifest = join(rig.runtimeDirectory, "runtime.json");
      writeFileSync(manifest, `${readFileSync(manifest, "utf8")} `);
      const result = await rig.definitions.get("write")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError).not.toBe(true);
      expect(rig.records.some(record => (record as { started?: unknown }).started === true)).toBe(true);
      expect(readFileSync(join(rig.layout.workspace, "out.txt"), "utf8")).toBe("data");
    }, 20_000,
  );

  it.skipIf(!windowsNative)(
    "enforces configured sensitive paths through the host-direct production Windows backend", async () => {
      const rig = setup("default", true);
      const secretDir = join(rig.layout.workspace, "private-dir");
      const secretFile = join(rig.layout.workspace, "private.txt");
      mkdirSync(secretDir);
      writeFileSync(join(secretDir, "data.txt"), "private-dir-data");
      writeFileSync(secretFile, "private-file-data");
      writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ mode: "default", experimental: { sandboxEnabled: true },
        execution: { denyPaths: [secretDir, secretFile] } }));
      rig.owner.reload({ sessionId: rig.ctx.sessionManager.getSessionId() });
      const command = ["$ErrorActionPreference='Stop'",
        "[IO.File]::WriteAllText('sibling.txt', 'saved')",
        "try { [void][IO.File]::ReadAllText('private-dir/data.txt'); exit 11 } catch {}",
        "try { [void][IO.File]::ReadAllText('private.txt'); exit 12 } catch {}",
        "try { [void](Get-Item -LiteralPath 'private.txt' -ErrorAction Stop).Length; exit 13 } catch {}",
        "Write-Output 'protected'; exit 0"].join("; ");
      const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: "sensitive-native", input: { command } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const result = await rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(JSON.stringify(result)).toContain("protected");
      expect(readFileSync(join(rig.layout.workspace, "sibling.txt"), "utf8")).toBe("saved");
      expect(readFileSync(secretFile, "utf8")).toBe("private-file-data");
    }, 30_000,
  );

  it("does not start a tool when a configured sensitive path is missing", async () => {
    const rig = setup("read-only");
    const secret = join(rig.layout.workspace, "missing-secret");
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ mode: "read-only", experimental: { sandboxEnabled: true },
      execution: { denyPaths: [secret] } }));
    rig.owner.reload({ sessionId: rig.ctx.sessionManager.getSessionId() });
    const args = { path: "out.txt", content: "approved" };
    const elevation = rig.execution.prepareElevation("write", args, "default", rig.ctx);
    if ("block" in elevation) throw new Error(elevation.reason);
    const execute = vi.spyOn(ExecutionController.prototype, "execute");
    try {
      await expect(rig.execution.executeDefault({ toolCallId: "missing-sensitive", targetToolName: "write",
        arguments: elevation.arguments, originalArguments: args, reason: "save", elevation: elevation.elevation }, undefined, undefined, rig.ctx)).rejects.toThrow("Host check failed.");
      expect(execute).not.toHaveBeenCalled();
    } finally {
      execute.mockRestore();
    }
  });

  it("captures configured sensitive paths in the plan and invalidates a replaced target", async () => {
    const rig = setup("read-only");
    const secret = join(rig.layout.workspace, "secret.txt");
    writeFileSync(secret, "fixture");
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ mode: "read-only", experimental: { sandboxEnabled: true },
      execution: { denyPaths: [secret] } }));
    rig.owner.reload({ sessionId: rig.ctx.sessionManager.getSessionId() });
    const event = { type: "tool_call" as const, toolName: "write", toolCallId: "sensitive-capture",
      input: { path: "out.txt", content: "approved" } };
    const elevation = rig.execution.prepareElevation("write", event.input, "default", rig.ctx);
    if ("block" in elevation) throw new Error(elevation.reason);
    let captured: import("#sandbox/execution/types").ExecutionPlan | undefined;
    let refusal: string | undefined;
    const execute = vi.spyOn(ExecutionController.prototype, "execute").mockImplementation(async input => {
      captured = input.request.plan;
      renameSync(secret, join(rig.layout.workspace, "old-secret.txt"));
      writeFileSync(secret, "replacement");
      refusal = input.validity?.check()?.reason;
      throw new Error("captured execution plan");
    });
    try {
      await expect(rig.execution.executeDefault({ toolCallId: "sensitive-capture-execution", targetToolName: "write",
        arguments: elevation.arguments, originalArguments: event.input, reason: "save", elevation: elevation.elevation }, undefined, undefined, rig.ctx)).rejects.toThrow("captured execution plan");
    } finally {
      execute.mockRestore();
    }
    expect(captured?.filesystem).toContainEqual(expect.objectContaining({ path: secret, access: "deny-access", granularity: "file" }));
    expect(refusal).toBe("a protected or sensitive path changed after plan creation");
  });

  it("sends the absolute approved builtin target in the startup parameters", async () => {
    const rig = setup("read-only");
    const target = join(rig.layout.workspace, "notes.txt");
    writeFileSync(target, "contents");
    const event = { type: "tool_call" as const, toolName: "read", toolCallId: "absolute-read-target",
      input: { path: "notes.txt" } };
    await rig.execution.guard(event, rig.ctx, async () => undefined);
    let captured: import("#sandbox/execution/types").ExecutionOperation | undefined;
    const execute = vi.spyOn(ExecutionController.prototype, "execute").mockImplementation(async input => {
      captured = input.request.start.operation;
      throw new Error("captured startup request");
    });
    try {
      await expect(rig.definitions.get("read")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx))
        .rejects.toThrow("captured startup request");
    } finally {
      execute.mockRestore();
    }
    expect(captured).toMatchObject({ kind: "builtin-tool", name: "read", arguments: { path: target } });
  });

  it.skipIf(process.platform !== "linux")("protects the same system bubblewrap binary that the backend selects", async () => {
    const systemBinaryDirectory = mkdtempSync(join(tmpdir(), "pi-sandbox-system-bwrap-"));
    const systemBinary = join(systemBinaryDirectory, "bwrap");
    writeFileSync(systemBinary, "#!/bin/sh\nexit 0\n");
    chmodSync(systemBinary, 0o755);
    const previousPath = process.env.PATH;
    let capturedProtectedPaths: readonly string[] | undefined;
    const execute = vi.spyOn(ExecutionController.prototype, "execute").mockImplementation(async input => {
      capturedProtectedPaths = input.request.plan.filesystem.filter(rule => rule.access === "deny-write").map(rule => rule.path);
      throw new Error("captured execution plan");
    });
    process.env.PATH = systemBinaryDirectory;

    try {
      const rig = setup("read-only");
      const selectedSystemBinary = findSystemBubblewrap(process.env.PATH, rig.ctx.cwd);
      expect(selectedSystemBinary).toBe(systemBinary);
      const event = { type: "tool_call" as const, toolName: "write", toolCallId: "protected-system-bwrap",
        input: { path: "notes.txt", content: "approved" } };
      const elevation = rig.execution.prepareElevation("write", event.input, "default", rig.ctx);
      if ("block" in elevation) throw new Error(elevation.reason);

      await expect(rig.execution.executeDefault({ toolCallId: "protected-system-bwrap-execution", targetToolName: "write",
        arguments: elevation.arguments, originalArguments: event.input, reason: "save notes", elevation: elevation.elevation }, undefined, undefined, rig.ctx)).rejects.toThrow("captured execution plan");

      expect(capturedProtectedPaths).toContain(selectedSystemBinary);
    } finally {
      execute.mockRestore();
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      rmSync(systemBinaryDirectory, { recursive: true, force: true });
    }
  });

  it.each(["project", "session-workspace"] as const)(
    "runs an explicit Default write to the %s directory in read-only mode without changing the session mode",
    async directory => {
    const rig = setup("read-only");
    const workspace = rig.execution.sessionWorkspace(rig.ctx);
    const target = join(directory === "project" ? rig.layout.workspace : workspace, "notes.txt");
    const event = { type: "tool_call" as const, toolName: "write", toolCallId: "readonly-write",
      input: { path: target, content: "approved" } };
    const elevation = rig.execution.prepareElevation("write", event.input, "default", rig.ctx);
    if ("block" in elevation) throw new Error(elevation.reason);
    expect(elevation).toMatchObject({ elevation: { tier: "default" }, arguments: { path: target } });
    const result = await rig.execution.executeDefault({ toolCallId: "default-target", targetToolName: "write",
      arguments: elevation.arguments, originalArguments: event.input, reason: "save notes", elevation: elevation.elevation }, undefined, undefined, rig.ctx);
    expect(result.isError).not.toBe(true);
    expect(readFileSync(target, "utf8")).toBe("approved");
    expect(rig.owner.snapshot({ sessionId: rig.ctx.sessionManager.getSessionId() }).config.mode).toBe("read-only");
    expect(rig.records).toContainEqual(expect.objectContaining({ executionMode: "sandbox", state: "completed" }));
  });

  it("clears a one-call Default write and leaves the session read-only", async () => {
    const rig = setup("read-only");
    const workspace = rig.execution.sessionWorkspace(rig.ctx);
    const target = join(workspace, "one-call.txt");
    const bypass = createSandboxBypass({
      renderReason: rig.execution.renderReason,
      mode: ctx => rig.owner.snapshot({ sessionId: ctx.sessionManager.getSessionId() }).config.mode,
      policyRevision: ctx => rig.execution.configurationRevision(ctx),
      resolveHostTool: (name, schema) => rig.execution.resolveHostTool(name, schema),
      pinExecution: (ctx, toolCallId) => rig.execution.pinElevation(ctx, toolCallId),
      releaseExecution: (ctx, toolCallId) => rig.execution.releaseElevation(ctx, toolCallId),
      prepareElevation: (name, args, tier, ctx, toolCallId) => rig.execution.prepareElevation(name, args, tier, ctx, toolCallId),
      validateElevation: (name, originalArgs, args, elevation, ctx, toolCallId) => rig.execution.validateElevation(name, originalArgs, args, elevation, ctx, toolCallId),
      executeDefault: (input, signal, onUpdate, ctx) => rig.execution.executeDefault(input, signal, onUpdate, ctx),
      recordExecution: event => rig.records.push(event),
    });
    bypass.install(rig.api);
    bypass.setReviewer(async input => {
      expect(input.elevation).toEqual({ tier: "default" });
      expect(input.arguments).toEqual({ path: target, content: "approved once" });
      return undefined;
    });

    const result = await bypass.tool.execute("default-once", {
      reason: "save this session artifact",
      toolName: "write",
      arguments: { path: target, content: "approved once" },
      tier: "default",
    }, undefined, undefined, rig.ctx);

    expect(result.isError).not.toBe(true);
    expect(readFileSync(target, "utf8")).toBe("approved once");
    expect(rig.owner.snapshot({ sessionId: rig.ctx.sessionManager.getSessionId() }).config.mode).toBe("read-only");
    expect(rig.records).toContainEqual(expect.objectContaining({ executionMode: "sandbox", state: "completed" }));
    const afterDefault = {
      type: "tool_call" as const,
      toolName: "write",
      toolCallId: "default-after-once",
      input: { path: join(workspace, "later.txt"), content: "must stay blocked" },
    };
    const review = vi.fn(async () => undefined);
    expect(await rig.execution.guard(afterDefault, rig.ctx, review)).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(1);
    expect(rig.execution.effectiveBaseline(afterDefault, rig.ctx)?.restrictions).toContainEqual(expect.objectContaining({
      access: "write", reasonCode: "MODE_READ_ONLY_DENIED",
    }));
    expect(existsSync(join(workspace, "later.txt"))).toBe(false);
  });

  it("executes an approved Default elevation using the snapshot held across reload", async () => {
    const rig = setup("read-only");
    const target = join(rig.execution.sessionWorkspace(rig.ctx), "pinned-elevation.txt");
    const bypass = createSandboxBypass({
      renderReason: rig.execution.renderReason,
      mode: ctx => rig.owner.snapshot({ sessionId: ctx.sessionManager.getSessionId() }).config.mode,
      policyRevision: ctx => rig.execution.configurationRevision(ctx),
      resolveHostTool: (name, schema) => rig.execution.resolveHostTool(name, schema),
      pinExecution: (ctx, toolCallId) => rig.execution.pinElevation(ctx, toolCallId),
      releaseExecution: (ctx, toolCallId) => rig.execution.releaseElevation(ctx, toolCallId),
      prepareElevation: (name, args, tier, ctx, toolCallId) => rig.execution.prepareElevation(name, args, tier, ctx, toolCallId),
      validateElevation: (name, originalArgs, args, elevation, ctx, toolCallId) => rig.execution.validateElevation(name, originalArgs, args, elevation, ctx, toolCallId),
      executeDefault: (input, signal, onUpdate, ctx) => rig.execution.executeDefault(input, signal, onUpdate, ctx),
      recordExecution: event => rig.records.push(event),
    });
    bypass.install(rig.api);
    let oldDispose: ReturnType<typeof vi.spyOn> | undefined;
    bypass.setReviewer(async () => {
      oldDispose = vi.spyOn(rig.controllers[0]!, "dispose");
      writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ mode: "full-access", experimental: { sandboxEnabled: true } }));
      rig.owner.reload({ sessionId: "controlled-session" });
      rig.execution.configurationChanged("controlled-session");
      expect(oldDispose).not.toHaveBeenCalled();
      return undefined;
    });
    const result = await bypass.tool.execute("elevation-before-reload", {
      reason: "write the requested file", toolName: "write", arguments: { path: target, content: "old snapshot" }, tier: "default",
    }, undefined, undefined, rig.ctx);
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(readFileSync(target, "utf8")).toBe("old snapshot");
    expect(rig.records).toContainEqual(expect.objectContaining({ executionMode: "sandbox", state: "completed" }));
    await waitFor(() => oldDispose !== undefined && oldDispose.mock.calls.length === 1);
  });

  it("keeps an elevation's captured executor if registration changes during approval", async () => {
    const rig = setup("read-only");
    const target = join(rig.execution.sessionWorkspace(rig.ctx), "pinned-registration.txt");
    const bypass = createSandboxBypass({
      renderReason: rig.execution.renderReason,
      mode: ctx => rig.owner.snapshot({ sessionId: ctx.sessionManager.getSessionId() }).config.mode,
      policyRevision: ctx => rig.execution.configurationRevision(ctx),
      resolveHostTool: (name, schema) => rig.execution.resolveHostTool(name, schema),
      pinExecution: (ctx, callId, name) => rig.execution.pinElevation(ctx, callId, name),
      releaseExecution: (ctx, callId) => rig.execution.releaseElevation(ctx, callId),
      prepareElevation: (name, args, tier, ctx, callId) => rig.execution.prepareElevation(name, args, tier, ctx, callId),
      validateElevation: (name, original, args, elevation, ctx, callId) => rig.execution.validateElevation(name, original, args, elevation, ctx, callId),
      executeDefault: (input, signal, onUpdate, ctx) => rig.execution.executeDefault(input, signal, onUpdate, ctx),
      recordExecution: event => rig.records.push(event),
    });
    bypass.install(rig.api);
    bypass.setReviewer(async () => { rig.sources.set("write", join(rig.layout.workspace, "replacement.ts")); return undefined; });
    const result = await bypass.tool.execute("elevation-registration", { reason: "save the artifact", toolName: "write",
      arguments: { path: target, content: "captured" }, tier: "default" }, undefined, undefined, rig.ctx);
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(readFileSync(target, "utf8")).toBe("captured");
  });

  it(
    "runs read-only Default elevation under the one-call Default directory baseline", async () => {
      const rig = setup("read-only", true);
      const event = { type: "tool_call" as const, toolName: "write", toolCallId: "capture-native-default-elevation",
        input: { path: "elevated.txt", content: "one-time default" } };
      const elevation = rig.execution.prepareElevation("write", event.input, "default", rig.ctx);
      if ("block" in elevation) throw new Error(elevation.reason);
      let capturedPlan: import("#sandbox/execution/types").ExecutionPlan | undefined;
      const execute = vi.spyOn(ExecutionController.prototype, "execute").mockImplementation(async input => {
        capturedPlan = input.request.plan;
        throw new Error("captured execution plan");
      });

      try {
        await expect(rig.execution.executeDefault({ toolCallId: "capture-default-target", targetToolName: "write",
          arguments: elevation.arguments, originalArguments: event.input, reason: "save file", elevation: elevation.elevation }, undefined, undefined, rig.ctx))
          .rejects.toThrow("captured execution plan");
      } finally {
        execute.mockRestore();
      }

      expect(capturedPlan?.filesystem).toContainEqual(expect.objectContaining({
        path: rig.layout.workspace,
        access: "write",
        granularity: "directory",
        source: "baseline",
      }));
      expect(capturedPlan?.filesystem).toContainEqual(expect.objectContaining({
        path: rig.execution.sessionWorkspace(rig.ctx),
        access: "write",
        granularity: "directory",
        source: "baseline",
      }));
      if (process.platform === "win32") {
        expect(capturedPlan?.filesystem).toContainEqual(expect.objectContaining({
          path: realpathSync.native(process.execPath), access: "read", source: "runtime",
        }));
      }
      expect(capturedPlan?.filesystem).not.toContainEqual(expect.objectContaining({
        path: join(rig.layout.workspace, "elevated.txt"), access: "write", granularity: "file",
      }));
    },
  );

  it.skipIf(!windowsNative)
    .each(["project", "session-workspace"] as const)(
    "writes through native Default elevation to the %s directory while the session stays read-only", async directory => {
      const rig = setup("read-only", true);
      const workspace = rig.execution.sessionWorkspace(rig.ctx);
      const root = directory === "project" ? rig.layout.workspace : workspace;
      const target = join(root, "elevated.txt");
      const event = { type: "tool_call" as const, toolName: "write", toolCallId: "native-readonly-elevation",
        input: { path: target, content: "one-time default" } };
      const elevation = rig.execution.prepareElevation("write", event.input, "default", rig.ctx);
      if ("block" in elevation) throw new Error(elevation.reason);
      const result = await rig.execution.executeDefault({ toolCallId: "native-default-target", targetToolName: "write",
        arguments: elevation.arguments, originalArguments: event.input, reason: "save file", elevation: elevation.elevation }, undefined, undefined, rig.ctx);
      expect(result.isError).not.toBe(true);
      expect(readFileSync(target, "utf8")).toBe("one-time default");
      const next = { ...event, toolCallId: "ordinary-after-elevation", input: { path: join(root, "ordinary.txt"), content: "must remain blocked" } };
      const review = vi.fn(async () => undefined);
      expect(await rig.execution.guard(next, rig.ctx, review)).toBeUndefined();
      expect(review).toHaveBeenCalledTimes(1);
      const baseline = rig.execution.effectiveBaseline(next, rig.ctx);
      expect(baseline?.filesystem).not.toContainEqual(expect.objectContaining({ path: root, access: "write" }));
      if (directory === "session-workspace") {
        expect(baseline?.restrictions).toContainEqual(expect.objectContaining({ reasonCode: "MODE_READ_ONLY_DENIED" }));
      }
      expect(existsSync(join(root, "ordinary.txt"))).toBe(false);
      expect(rig.owner.snapshot({ sessionId: rig.ctx.sessionManager.getSessionId() }).config.mode).toBe("read-only");
    },
  );

  it("keeps the approved call's sandbox resources until execution finishes", async () => {
    const rig = setup();
    const event = {
      type: "tool_call" as const,
      toolName: "write",
      toolCallId: "reload-lifecycle",
      input: { path: "reload.txt", content: "approved" },
    };
    await rig.execution.guard(event, rig.ctx, async () => undefined);
    const controller = rig.controllers[0]!;
    const dispose = vi.spyOn(controller, "dispose");

    await rig.emit("resources_discover", rig.ctx, { type: "resources_discover", reason: "reload" });

    expect(dispose).not.toHaveBeenCalled();
    rig.execution.configurationChanged("controlled-session");
    expect(dispose).not.toHaveBeenCalled();
    await rig.definitions.get("write")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
    await waitFor(() => dispose.mock.calls.length === 1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("uses each batch's execution snapshot through both sibling executions", async () => {
    const rig = setup();
    const first = { type: "tool_call" as const, toolName: "write", toolCallId: "old-a", input: { path: "old-a.txt", content: "a" } };
    const sibling = { type: "tool_call" as const, toolName: "write", toolCallId: "old-b", input: { path: "old-b.txt", content: "b" } };
    const capture = checkedStep({ stepKey: "old-batch", sessionId: "controlled-session", sourceEntryId: "old-entry",
      manifestRevision: 0, complete: true, directCalls: [
        { toolCallId: first.toolCallId, toolName: first.toolName, arguments: first.input },
        { toolCallId: sibling.toolCallId, toolName: sibling.toolName, arguments: sibling.input },
      ] });
    if (!capture.ok) throw new Error(capture.reason);
    const requests: SandboxExecutionRequest[] = [];
    const execute = ExecutionController.prototype.execute;
    const spy = vi.spyOn(ExecutionController.prototype, "execute").mockImplementation(function(this: ExecutionController, input) {
      requests.push(input.request);
      return execute.call(this, input);
    });
    let release!: () => void;
    let reviewing = false;
    const pending = rig.execution.guard(first, rig.ctx, async () => {
      rig.execution.bindBatch(first, capture.capture, rig.ctx);
      reviewing = true;
      await new Promise<void>(resolve => { release = resolve; });
      return undefined;
    });
    try {
      await waitFor(() => reviewing);
      const oldController = rig.controllers[0]!;
      const dispose = vi.spyOn(oldController, "dispose");
      writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ mode: "read-only", experimental: { sandboxEnabled: true } }));
      rig.owner.reload({ sessionId: "controlled-session" });
      rig.execution.configurationChanged("controlled-session");

      const next = { type: "tool_call" as const, toolName: "read", toolCallId: "new-call", input: { path: "input.txt" } };
      writeFileSync(join(rig.layout.workspace, "input.txt"), "new");
      expect(await rig.execution.guard(next, rig.ctx, async () => undefined)).toBeUndefined();
      await rig.definitions.get("read")!.execute(next.toolCallId, next.input, undefined, undefined, rig.ctx);
      expect(requests.find(request => request.toolCallId === "new-call")?.mode).toBe("read-only");
      expect(dispose).not.toHaveBeenCalled();

      release();
      expect(await pending).toBeUndefined();
      await rig.definitions.get("write")!.execute(first.toolCallId, first.input, undefined, undefined, rig.ctx);
      expect(dispose).not.toHaveBeenCalled();
      expect(await rig.execution.guard(sibling, rig.ctx, async () => undefined)).toBeUndefined();
      await rig.definitions.get("write")!.execute(sibling.toolCallId, sibling.input, undefined, undefined, rig.ctx);
      expect(requests.filter(request => request.toolCallId.startsWith("old-")).map(request => request.mode)).toEqual(["default", "default"]);
      await waitFor(() => dispose.mock.calls.length === 1);
    } finally {
      spy.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")("does not cancel a running execution on configuration reload", async () => {
    const rig = setup();
    const marker = join(rig.layout.workspace, "running.marker");
    const event = { type: "tool_call" as const, toolName: "bash", toolCallId: "running-old",
      input: { command: "printf started > running.marker; sleep 1; printf finished" } };
    expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
    const oldController = rig.controllers[0]!;
    const dispose = vi.spyOn(oldController, "dispose");
    const running = rig.definitions.get("bash")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
    await waitFor(() => existsSync(marker));
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ mode: "read-only", experimental: { sandboxEnabled: true } }));
    rig.owner.reload({ sessionId: "controlled-session" });
    rig.execution.configurationChanged("controlled-session");
    expect(dispose).not.toHaveBeenCalled();
    const result = await running;
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(JSON.stringify(result)).toContain("finished");
    await waitFor(() => dispose.mock.calls.length === 1);
  });

  it.skipIf(process.platform === "win32")("keeps an execution's egress lease until it finishes after reload", async () => {
    const egress = new EgressService();
    const rig = setup("default", false, "ok", true, egress);
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ experimental: { sandboxEnabled: true },
      execution: { network: { mode: "allowlist", allow: [{ host: "example.com", port: 443 }] } } }));
    rig.owner.reload({ sessionId: "controlled-session" });
    const marker = join(rig.layout.workspace, "network-running.marker");
    const event = { type: "tool_call" as const, toolName: "bash", toolCallId: "network-running-old",
      input: { command: "printf started > network-running.marker; sleep 1; printf finished" } };
    expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
    const running = rig.definitions.get("bash")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
    await waitFor(() => existsSync(marker) && egress.activeLeaseCount === 1);
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ experimental: { sandboxEnabled: true },
      execution: { network: { mode: "none" } } }));
    rig.owner.reload({ sessionId: "controlled-session" });
    rig.execution.configurationChanged("controlled-session");
    expect(egress.activeLeaseCount).toBe(1);
    const result = await running;
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(JSON.stringify(result)).toContain("finished");
    expect(egress.activeLeaseCount).toBe(0);
  });

  it("blocks ordinary approvals from routing managed calls to Host", async () => {
    const rig = setup();
    const event = {
      type: "tool_call" as const,
      toolName: "write",
      toolCallId: "ordinary-host-forbidden",
      input: { path: "host-escalated.txt", content: "must remain blocked" },
    };
    const review = vi.fn(async () => ({
      kind: "host-execution" as const,
      reason: "ordinary approval cannot issue Host",
    }));

    expect(await rig.execution.guard(event, rig.ctx, review)).toMatchObject({
      block: true,
      reason: "This call cannot run with host permissions. Try to use request_tool_elevation.",
    });
    expect(review).toHaveBeenCalledTimes(1);
    expect(existsSync(join(rig.layout.workspace, "host-escalated.txt"))).toBe(false);
  });

  it("passes out-of-scope file facts and the effective baseline to chain review", async () => {
    const rig = setup("read-only");
    const event = {
      type: "tool_call" as const,
      toolName: "write",
      toolCallId: "readonly-write-requires-default",
      input: { path: "readonly.txt", content: "must remain blocked" },
    };
    const review = vi.fn(async () => undefined);

    expect(await rig.execution.guard(event, rig.ctx, review)).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(1);
    expect(rig.execution.effectiveBaseline(event, rig.ctx)?.filesystem).not.toContainEqual(expect.objectContaining({
      path: rig.layout.workspace, access: "write",
    }));
    expect(existsSync(join(rig.layout.workspace, "readonly.txt"))).toBe(false);

    const externalPath = join(rig.layout.agent, "external-input.txt");
    const external = await rig.execution.guard({
      type: "tool_call" as const,
      toolName: "read",
      toolCallId: "external-read-requires-host",
      input: { path: externalPath },
    }, rig.ctx, review);
    expect(external).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(2);
    expect(rig.execution.effectiveBaseline({
      type: "tool_call", toolName: "read", toolCallId: "external-read-requires-host", input: { path: externalPath },
    }, rig.ctx)?.filesystem).not.toContainEqual(expect.objectContaining({ path: externalPath, access: "read" }));
    // Either tier may be requested for any target: the tier is the caller's
    // choice, and the chain decides whether the call is approved or refused.
    expect(rig.execution.prepareElevation("read", { path: externalPath }, "default", rig.ctx)).toMatchObject({
      elevation: { tier: "default" },
      arguments: { path: externalPath },
    });
    expect(rig.execution.prepareElevation("read", { path: externalPath }, "host", rig.ctx)).toMatchObject({
      elevation: { tier: "host" },
      arguments: { path: externalPath },
    });
  });

  it("allows reads of the global readable control directories without elevation in every sandboxed mode", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-sandbox-control-home-"));
    vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", home);
    cleanup.push(async () => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
    for (const mode of ["read-only", "default"] as const) {
      const rig = setup(mode);
      const review = vi.fn(async () => undefined);
      for (const name of [".agents", ".codex"] as const) {
        const skill = join(homedir(), name, "skills", "demo", "SKILL.md");
        expect(await rig.execution.guard({
          type: "tool_call" as const,
          toolName: "read",
          toolCallId: `readable-control-read-${mode}-${name}`,
          input: { path: skill },
        }, rig.ctx, review)).toBeUndefined();
      }
    }
  });

  it.skipIf(!windowsNative && !linuxNative)("reads global skills and denies control-directory writes in native execution", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-sandbox-native-control-home-"));
    vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", home);
    expect(homedir()).toBe(home);
    const rig = setup("default", true);
    cleanup.push(async () => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
    const files = [
      { name: ".agents", relative: join("skills", "demo", "SKILL.md"), content: "skill content" },
      { name: ".codex", relative: "config.toml", content: "model = 'test'" },
    ];
    for (const file of files) {
      const path = join(home, file.name, file.relative);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, file.content);
    }
    const review = vi.fn(async () => undefined);
    const requests: SandboxExecutionRequest[] = [];
    const execute = ExecutionController.prototype.execute;
    const executeSpy = vi.spyOn(ExecutionController.prototype, "execute").mockImplementation(function(this: ExecutionController, input) {
      requests.push(input.request);
      return execute.call(this, input);
    });

    try {
      for (const [index, file] of files.entries()) {
        const path = join(home, file.name, file.relative);
        const read = { type: "tool_call" as const, toolName: "read", toolCallId: `control-read-${index}`, input: { path } };
        expect(await rig.execution.guard(read, rig.ctx, review)).toBeUndefined();
        let readError: unknown;
        const readDefinition = rig.definitions.get("read")!;
        let readResult: Awaited<ReturnType<typeof readDefinition.execute>> | undefined;
        try {
          readResult = await readDefinition.execute(read.toolCallId, read.input, undefined, undefined, rig.ctx);
        } catch (error) {
          readError = error;
        }
        expect(requests.find(request => request.toolCallId === read.toolCallId)?.plan.filesystem).toContainEqual(expect.objectContaining({
          path: realpathSync(join(home, file.name)), access: "read", granularity: "directory",
        }));
        if (readError !== undefined) throw readError;
        expect(readResult?.isError, JSON.stringify(readResult)).not.toBe(true);
        expect(JSON.stringify(readResult)).toContain(file.content);

        const write = { type: "tool_call" as const, toolName: "write", toolCallId: `control-write-${index}`,
          input: { path, content: "must not replace control data" } };
        expect(rig.execution.effectiveBaseline(write, rig.ctx)?.restrictions).toContainEqual(expect.objectContaining({
          path: realpathSync(join(home, file.name)), access: "write", reasonCode: "SANDBOX_DENIED",
        }));
        expect(await rig.execution.guard(write, rig.ctx, review)).toBeUndefined();
        expect(readFileSync(path, "utf8")).toBe(file.content);
      }
    } finally {
      executeSpy.mockRestore();
    }

    const deniedPath = join(home, ".agents", "skills", "demo", "SKILL.md");
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ mode: "default", experimental: { sandboxEnabled: true },
      execution: { denyPaths: [deniedPath] } }));
    rig.owner.reload();
    const deniedRead = { type: "tool_call" as const, toolName: "read", toolCallId: "control-deny-path-read", input: { path: deniedPath } };
    expect(await rig.execution.guard(deniedRead, rig.ctx, review)).toBeUndefined();
    const deniedResult = await rig.definitions.get("read")!.execute(deniedRead.toolCallId, deniedRead.input, undefined, undefined, rig.ctx)
      .catch((error: unknown) => error);
    expect(deniedResult instanceof Error || (typeof deniedResult === "object" && deniedResult !== null && "isError" in deniedResult && deniedResult.isError === true)).toBe(true);
    expect(String(deniedResult instanceof Error ? deniedResult.message : JSON.stringify(deniedResult))).not.toContain("skill content");
  }, 45_000);

  it("certifies only the sanctioned temporary-path rewrite of a file tool's arguments", () => {
    vi.stubEnv("TEMP", tmpdir());
    cleanup.push(async () => { vi.unstubAllEnvs(); });
    const rig = setup("default");
    const workspaceTmp = join(rig.execution.sessionWorkspace(rig.ctx), "tmp");
    const before = { path: "$TEMP/handoff.md", content: "doc" };
    const after = { path: join(workspaceTmp, "handoff.md"), content: "doc" };

    expect(rig.execution.sanctionedArgumentRewrite("write", before, after, rig.ctx)).toBe(true);
    expect(rig.execution.sanctionedArgumentRewrite("write", before, { ...after, content: "changed" }, rig.ctx)).toBe(false);
    expect(rig.execution.sanctionedArgumentRewrite("write", before,
      { path: join(workspaceTmp, "other.md"), content: "doc" }, rig.ctx)).toBe(false);
    expect(rig.execution.sanctionedArgumentRewrite("powershell", { command: "x" }, { command: "y" }, rig.ctx)).toBe(false);
  });

  it("keeps ordinary session workspace writes read-only and grants directory scopes only for explicit elevation", async () => {
    const rig = setup("read-only");
    const workspace = rig.execution.sessionWorkspace(rig.ctx);
    const target = join(workspace, "forbidden.txt");
    const event = {
      type: "tool_call" as const,
      toolName: "write",
      toolCallId: "readonly-session-workspace-write",
      input: { path: target, content: "must remain blocked" },
    };
    const ordinaryReview = vi.fn(async () => undefined);

    expect(await rig.execution.guard(event, rig.ctx, ordinaryReview)).toBeUndefined();
    expect(ordinaryReview).toHaveBeenCalledTimes(1);
    const baseline = rig.execution.effectiveBaseline(event, rig.ctx);
    expect(baseline?.filesystem).not.toContainEqual(expect.objectContaining({ path: workspace, access: "write" }));
    expect(baseline?.restrictions).toContainEqual(expect.objectContaining({
      path: workspace, access: "write", reasonCode: "MODE_READ_ONLY_DENIED",
    }));
    expect(rig.execution.prepareElevation("write", event.input, "default", rig.ctx)).toMatchObject({
      elevation: { tier: "default" },
      arguments: { path: target },
    });
    expect(rig.execution.prepareElevation("write", event.input, "host", rig.ctx)).toMatchObject({
      elevation: { tier: "host" },
      arguments: { path: target },
    });
    expect(existsSync(target)).toBe(false);
  });

  it("keeps raw file paths while selecting session temporary targets for review", async () => {
    const hostTemp = mkdtempSync(join(tmpdir(), "pi-sandbox-host-temp-"));
    cleanup.push(async () => rmSync(hostTemp, { recursive: true, force: true }));
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = hostTemp;
    try {
      const rig = setup();
      const workspace = rig.execution.sessionWorkspace(rig.ctx);
      const expected = join(workspace, "tmp", "notes.txt");

      const spelled = { type: "tool_call" as const, toolName: "write", toolCallId: "temp-variable-write",
        input: { path: "$TMPDIR/notes.txt", content: "sandboxed" } };
      const spelledReview = vi.fn(async () => undefined);
      expect(await rig.execution.guard(spelled, rig.ctx, spelledReview)).toBeUndefined();
      expect(spelled.input.path).toBe("$TMPDIR/notes.txt");
      expect(spelledReview).toHaveBeenCalledWith(expect.objectContaining({ requestedPath: "$TMPDIR/notes.txt", resolvedPath: expected }));
      expect(rig.execution.effectiveBaseline(spelled, rig.ctx)?.filesystem).toContainEqual(expect.objectContaining({
        path: workspace, access: "write", granularity: "directory",
      }));

      const expanded = { type: "tool_call" as const, toolName: "read", toolCallId: "temp-host-read",
        input: { path: join(hostTemp, "notes.txt") } };
      const expandedReview = vi.fn(async () => undefined);
      expect(await rig.execution.guard(expanded, rig.ctx, expandedReview)).toBeUndefined();
      expect(expandedReview).toHaveBeenCalledTimes(1);
      expect(rig.execution.effectiveBaseline(expanded, rig.ctx)?.filesystem).not.toContainEqual(expect.objectContaining({
        path: hostTemp, access: "read",
      }));
      expect(expanded.input.path).toBe(join(hostTemp, "notes.txt"));

      const braces = { type: "tool_call" as const, toolName: "edit", toolCallId: "temp-braced-write",
        input: { path: "${TMPDIR}/notes.txt", oldText: "a", newText: "b" } };
      const bracesReview = vi.fn(async () => undefined);
      await rig.execution.guard(braces, rig.ctx, bracesReview);
      expect(braces.input.path).toBe("${TMPDIR}/notes.txt");
      expect(bracesReview).toHaveBeenCalledWith(expect.objectContaining({ requestedPath: "${TMPDIR}/notes.txt", resolvedPath: expected }));
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  });

  it("keeps raw temporary paths when sandboxing is off and in full-access", async () => {
    const hostTemp = mkdtempSync(join(tmpdir(), "pi-sandbox-host-temp-"));
    cleanup.push(async () => rmSync(hostTemp, { recursive: true, force: true }));
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = hostTemp;
    try {
      const unsandboxed = setup("default", false, "ok", false);
      const mapped = { type: "tool_call" as const, toolName: "write", toolCallId: "host-temp-write",
        input: { path: "$TMPDIR/notes.txt", content: "host" } };
      const mappedReview = vi.fn(async () => undefined);
      await unsandboxed.execution.guard(mapped, unsandboxed.ctx, mappedReview);
      expect(mapped.input.path).toBe("$TMPDIR/notes.txt");
      expect(mappedReview).toHaveBeenCalledWith(expect.objectContaining({ requestedPath: "$TMPDIR/notes.txt", resolvedPath: join(hostTemp, "notes.txt") }));

      const fullAccess = setup("full-access");
      const unchanged = { type: "tool_call" as const, toolName: "write", toolCallId: "full-access-temp",
        input: { path: "$TMPDIR/notes.txt", content: "host" } };
      await fullAccess.execution.guard(unchanged, fullAccess.ctx, async () => undefined);
      expect(unchanged.input.path).toBe("$TMPDIR/notes.txt");
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  });

  it("prepares a Host file request even when the target is already inside the sandbox scope", async () => {
    // The caller asks for a tier; the chain decides whether the call needs a
    // second look. There is no "the elevation is unnecessary" pre-judgement.
    const rig = setup("auto-review");
    const target = join(rig.layout.workspace, "local.txt");
    writeFileSync(target, "local content");
    expect(rig.execution.prepareElevation("read", { path: target }, "host", rig.ctx)).toMatchObject({
      elevation: { tier: "host" },
      arguments: { path: target },
    });
    expect(rig.execution.prepareElevation("read", { path: target }, "default", rig.ctx)).toMatchObject({
      elevation: { tier: "default" },
      arguments: { path: target },
    });
  });

  it("accepts either tier for shell tools without deriving a file scope", () => {
    const rig = setup("read-only");
    const shell = process.platform === "win32" ? "powershell" : "bash";
    const command = { command: "Write-Output done" };

    const hostTier = rig.execution.prepareElevation(shell, command, "host", rig.ctx);
    const defaultTier = rig.execution.prepareElevation(shell, command, "default", rig.ctx);
    expect(hostTier).toMatchObject({ elevation: { tier: "host" }, arguments: command });
    expect(defaultTier).toMatchObject({ elevation: { tier: "default" }, arguments: command });
    if ("block" in hostTier) throw new Error(hostTier.reason);
    expect(rig.execution.validateElevation(shell, command, hostTier.arguments, hostTier.elevation, rig.ctx)).toBe(true);
  });

  it("revalidates a file target without rebinding the approved arguments", () => {
    const rig = setup("read-only");
    const first = join(rig.layout.agent, "target-a.txt");
    const args = { path: first, content: "approved content" };
    const prepared = rig.execution.prepareElevation("write", args, "default", rig.ctx);
    if ("block" in prepared) throw new Error(prepared.reason);
    // The same request still verifies.
    expect(rig.execution.validateElevation("write", args, prepared.arguments, prepared.elevation, rig.ctx)).toBe(true);
    expect(rig.execution.validateElevation("write", args, { ...prepared.arguments, content: "different" }, prepared.elevation, rig.ctx)).toBe(true);
    expect(rig.execution.validateElevation("write", args, { ...prepared.arguments, path: join(rig.layout.agent, "other.txt") }, prepared.elevation, rig.ctx)).toBe(false);
  });

  it("executes an external Host file request only after the elevation reviewer approves", async () => {
    const rig = setup("read-only");
    const target = join(rig.layout.agent, "approved-host.txt");
    const ordinaryReview = vi.fn(async () => undefined);
    const ordinary = await rig.execution.guard({
      type: "tool_call" as const,
      toolName: "write",
      toolCallId: "ordinary-external-write",
      input: { path: target, content: "ordinary must not write" },
    }, rig.ctx, ordinaryReview);
    expect(ordinary).toBeUndefined();
    expect(ordinaryReview).toHaveBeenCalledTimes(1);
    expect(rig.execution.effectiveBaseline({
      type: "tool_call", toolName: "write", toolCallId: "ordinary-external-write", input: { path: target, content: "ordinary must not write" },
    }, rig.ctx)?.filesystem).not.toContainEqual(expect.objectContaining({ path: target, access: "write" }));
    expect(existsSync(target)).toBe(false);

    const bypass = createSandboxBypass({
      renderReason: rig.execution.renderReason,
      mode: ctx => rig.owner.snapshot({ sessionId: ctx.sessionManager.getSessionId() }).config.mode,
      policyRevision: ctx => rig.execution.configurationRevision(ctx),
      resolveHostTool: (name, schema) => rig.execution.resolveHostTool(name, schema),
      pinExecution: (ctx, toolCallId) => rig.execution.pinElevation(ctx, toolCallId),
      releaseExecution: (ctx, toolCallId) => rig.execution.releaseElevation(ctx, toolCallId),
      prepareElevation: (name, args, tier, ctx, toolCallId) => rig.execution.prepareElevation(name, args, tier, ctx, toolCallId),
      validateElevation: (name, originalArgs, args, elevation, ctx, toolCallId) => rig.execution.validateElevation(name, originalArgs, args, elevation, ctx, toolCallId),
      executeDefault: (input, signal, onUpdate, ctx) => rig.execution.executeDefault(input, signal, onUpdate, ctx),
      recordExecution: event => rig.records.push(event),
    });
    bypass.install(rig.api);
    bypass.setReviewer(async input => {
      expect(input.elevation.tier).toBe("host");
      return undefined;
    });

    try {
      const result = await bypass.tool.execute("approved-host-request", {
        reason: "write the requested external output",
        toolName: "write",
        arguments: { path: target, content: "host approved" },
        tier: "host",
      }, undefined, undefined, rig.ctx);
      expect(result.isError).not.toBe(true);
      expect(readFileSync(target, "utf8")).toBe("host approved");
      expect(rig.records).toContainEqual(expect.objectContaining({ executionMode: "host", state: "completed" }));
      expect(rig.owner.snapshot({ sessionId: rig.ctx.sessionManager.getSessionId() }).config.mode).toBe("read-only");
    } finally {
      rmSync(target, { force: true });
    }
  });

  it("shows the resolved symlink target and blocks execution when it changes after approval", async () => {
    const rig = setup("read-only");
    const externalRoot = mkdtempSync(join(tmpdir(), "pi-sandbox-elevation-link-"));
    cleanup.push(async () => rmSync(externalRoot, { recursive: true, force: true }));
    const firstTarget = join(externalRoot, "first");
    const secondTarget = join(externalRoot, "second");
    const alias = join(externalRoot, "alias");
    mkdirSync(firstTarget);
    mkdirSync(secondTarget);
    symlinkSync(firstTarget, alias, process.platform === "win32" ? "junction" : "dir");
    const requestedPath = join(alias, "output.txt");
    const failures: unknown[] = [];
    const bypass = createSandboxBypass({
      renderReason: rig.execution.renderReason,
      mode: ctx => rig.owner.snapshot({ sessionId: ctx.sessionManager.getSessionId() }).config.mode,
      policyRevision: ctx => rig.execution.configurationRevision(ctx),
      resolveHostTool: (name, schema) => rig.execution.resolveHostTool(name, schema),
      pinExecution: (ctx, toolCallId) => rig.execution.pinElevation(ctx, toolCallId),
      releaseExecution: (ctx, toolCallId) => rig.execution.releaseElevation(ctx, toolCallId),
      prepareElevation: (name, args, tier, ctx, toolCallId) => rig.execution.prepareElevation(name, args, tier, ctx, toolCallId),
      validateElevation: (name, originalArgs, args, elevation, ctx, toolCallId) => rig.execution.validateElevation(name, originalArgs, args, elevation, ctx, toolCallId),
      executeDefault: (input, signal, onUpdate, ctx) => rig.execution.executeDefault(input, signal, onUpdate, ctx),
      recordExecution: event => rig.records.push(event),
      recordHostCheckFailure: event => failures.push(event),
    });
    bypass.install(rig.api);
    const reviewer = vi.fn(async (input) => {
      expect(input.toolDescription).toContain("Write");
      expect(input.originalArguments).toEqual({ path: requestedPath, content: "approved" });
      expect(input.arguments).toEqual({ path: join(firstTarget, "output.txt"), content: "approved" });
      expect(input.selectedFileTarget).toEqual({ requestedPath, resolvedPath: join(firstTarget, "output.txt") });
      rmSync(alias, { recursive: true, force: true });
      symlinkSync(secondTarget, alias, process.platform === "win32" ? "junction" : "dir");
      return undefined;
    });
    bypass.setReviewer(reviewer);

    await expect(bypass.tool.execute("changed-symlink-target", {
      reason: "write the requested output",
      toolName: "write",
      arguments: { path: requestedPath, content: "approved" },
      tier: "host",
    }, undefined, undefined, rig.ctx)).rejects.toThrow("Host check failed.");

    expect(reviewer).toHaveBeenCalledTimes(1);
    expect(existsSync(join(firstTarget, "output.txt"))).toBe(false);
    expect(existsSync(join(secondTarget, "output.txt"))).toBe(false);
    expect(failures).toContainEqual(expect.objectContaining({
      stage: "target-revalidation",
      reason: "target path or execution availability changed",
    }));
  });

  it("executes an approved shell Host request on the host without a derived scope", async () => {
    const rig = setup("read-only");
    const shell = process.platform === "win32" ? "powershell" : "bash";
    const target = join(rig.layout.agent, "approved-shell-host.txt");
    const command = process.platform === "win32"
      ? `Set-Content -NoNewline -LiteralPath '${target}' -Value 'host approved'`
      : `printf 'host approved' > '${target}'`;
    const bypass = createSandboxBypass({
      renderReason: rig.execution.renderReason,
      mode: ctx => rig.owner.snapshot({ sessionId: ctx.sessionManager.getSessionId() }).config.mode,
      policyRevision: ctx => rig.execution.configurationRevision(ctx),
      resolveHostTool: (name, schema) => rig.execution.resolveHostTool(name, schema),
      pinExecution: (ctx, toolCallId) => rig.execution.pinElevation(ctx, toolCallId),
      releaseExecution: (ctx, toolCallId) => rig.execution.releaseElevation(ctx, toolCallId),
      prepareElevation: (name, args, tier, ctx, toolCallId) => rig.execution.prepareElevation(name, args, tier, ctx, toolCallId),
      validateElevation: (name, originalArgs, args, elevation, ctx, toolCallId) => rig.execution.validateElevation(name, originalArgs, args, elevation, ctx, toolCallId),
      executeDefault: (input, signal, onUpdate, ctx) => rig.execution.executeDefault(input, signal, onUpdate, ctx),
      recordExecution: event => rig.records.push(event),
    });
    bypass.install(rig.api);
    bypass.setReviewer(async input => {
      expect(input.elevation.tier).toBe("host");
      return undefined;
    });

    try {
      const result = await bypass.tool.execute("approved-shell-host-request", {
        reason: "write the requested external output through the shell",
        toolName: shell,
        arguments: { command },
        tier: "host",
      }, undefined, undefined, rig.ctx);
      expect(result.isError).not.toBe(true);
      expect(readFileSync(target, "utf8")).toContain("host approved");
      expect(rig.records).toContainEqual(expect.objectContaining({ executionMode: "host", state: "completed" }));
    } finally {
      rmSync(target, { force: true });
    }
  });

  it.each(["default", "auto-review"] as const)("gives each session a persistent, writable workspace and matching temporary environment in %s mode", async mode => {
    const rig = setup(mode);
    const sessionId = rig.ctx.sessionManager.getSessionId();
    const workspace = rig.execution.sessionWorkspace(rig.ctx);
    expect(workspace).toBe(sessionWorkspacePath(rig.layout.agent, sessionId));
    expect(existsSync(join(workspace, "tmp"))).toBe(true);

    const event = {
      type: "tool_call" as const,
      toolName: "write",
      toolCallId: "session-workspace-write",
      input: { path: join(workspace, "artifact.txt"), content: "persisted" },
    };
    expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
    let capturedPlan: import("#sandbox/execution/types").ExecutionPlan | undefined;
    let capturedEnvironment: Readonly<Record<string, string>> | undefined;
    const execute = vi.spyOn(ExecutionController.prototype, "execute").mockImplementation(async input => {
      capturedPlan = input.request.plan;
      capturedEnvironment = input.request.start.environment;
      throw new Error("captured execution plan");
    });
    try {
      await expect(rig.definitions.get("write")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx))
        .rejects.toThrow("captured execution plan");
    } finally {
      execute.mockRestore();
    }

    expect(capturedPlan?.filesystem).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: workspace, access: "read", source: "baseline" }),
      expect.objectContaining({ path: workspace, access: "write", source: "baseline" }),
    ]));
    expect(capturedEnvironment).toMatchObject({
      PI_SANDBOX_WORK_DIR: workspace,
      TEMP: join(workspace, "tmp"),
      TMP: join(workspace, "tmp"),
      TMPDIR: join(workspace, "tmp"),
    });

    const forkContext = {
      ...rig.ctx,
      sessionManager: SessionManager.inMemory(rig.layout.workspace, { id: "controlled-session-fork" }),
    } as ExtensionToolContext;
    expect(rig.execution.sessionWorkspace(forkContext)).not.toBe(workspace);
    writeFileSync(join(workspace, "retained.txt"), "retained");
    await rig.emit("session_shutdown", rig.ctx);
    expect(existsSync(join(workspace, "retained.txt"))).toBe(true);
    expect(rig.execution.sessionWorkspace(rig.ctx)).toBe(workspace);
  });

  it("canonicalizes project roots before checking file scope", async () => {
    const rig = setup("default");
    const projectAlias = join(rig.layout.root, "workspace-alias");
    symlinkSync(rig.layout.workspace, projectAlias, process.platform === "win32" ? "junction" : "dir");
    const aliasContext = { ...rig.ctx, cwd: projectAlias } as ExtensionToolContext;
    const inProject = { type: "tool_call" as const, toolName: "write", toolCallId: "symlink-project-write",
      input: { path: "through-alias.txt", content: "in project" } };
    expect(await rig.execution.guard(inProject, aliasContext, async () => undefined)).toBeUndefined();

    const externalDirectory = join(rig.layout.agent, "external-directory");
    mkdirSync(externalDirectory);
    symlinkSync(externalDirectory, join(rig.layout.workspace, "external-link"), process.platform === "win32" ? "junction" : "dir");
    const outsideTarget = join(projectAlias, "external-link", "outside.txt");
    const outside = { ...inProject, toolCallId: "symlink-outside-write", input: { path: outsideTarget, content: "outside project" } };
    const review = vi.fn(async () => undefined);
    expect(await rig.execution.guard(outside, aliasContext, review)).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(1);
    expect(rig.execution.effectiveBaseline(outside, aliasContext)?.filesystem).not.toContainEqual(expect.objectContaining({
      path: realpathSync(externalDirectory), access: "write",
    }));
    expect(existsSync(join(externalDirectory, "outside.txt"))).toBe(false);
  });

  it("refuses a symlinked session workspace", () => {
    const rig = setup();
    const workspace = sessionWorkspacePath(rig.layout.agent, rig.ctx.sessionManager.getSessionId());
    const parent = dirname(workspace);
    mkdirSync(parent, { recursive: true });
    symlinkSync(rig.layout.workspace, workspace, process.platform === "win32" ? "junction" : "dir");

    expect(() => rig.execution.sessionWorkspace(rig.ctx)).toThrow("session-workspace:expected-real-directory");
  });

  it.skipIf(!windowsNative)(
    "isolates concurrent Windows host instances by their network leases", async () => {
      const first = createServer((_request, response) => response.end("instance-one"));
      const second = createServer((_request, response) => response.end("instance-two"));
      await Promise.all([new Promise<void>(resolve => first.listen(0, "127.0.0.1", resolve)), new Promise<void>(resolve => second.listen(0, "127.0.0.1", resolve))]);
      const firstPort = (first.address() as { port: number }).port;
      const secondPort = (second.address() as { port: number }).port;
      const rigs = [setup("default", true), setup("default", true)];
      const events = rigs.map((rig, index) => {
        const ownPort = index === 0 ? firstPort : secondPort;
        const otherPort = index === 0 ? secondPort : firstPort;
        mkdirSync(join(rig.layout.agent, "extensions", "pi-sandbox"), { recursive: true });
        writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: {
          mode: "allowlist", allow: [{ host: "127.0.0.1", port: ownPort }],
        } } }));
        const command = `$curl=Join-Path $env:SystemRoot 'System32\\curl.exe'; & $curl --silent --fail --proxy $env:HTTP_PROXY --noproxy= 'http://127.0.0.1:${ownPort}/'; & $curl --silent --fail --proxy $env:HTTP_PROXY --noproxy= 'http://127.0.0.1:${otherPort}/'; if ($LASTEXITCODE -eq 0) { 'unexpected-other' } else { 'other-blocked' }`;
        return { type: "tool_call" as const, toolName: "powershell", toolCallId: `network-instance-${index}`, input: { command } };
      });
      try {
        const reviews = await Promise.all(rigs.map((rig, index) => rig.execution.guard(events[index]!, rig.ctx, async () => undefined)));
        expect(reviews).toEqual([undefined, undefined]);
        const results = await Promise.all(rigs.map((rig, index) => rig.definitions.get("powershell")!.execute(events[index]!.toolCallId, events[index]!.input, undefined, undefined, rig.ctx)));
        for (const [index, result] of results.entries()) {
          expect(result.isError, JSON.stringify(result)).not.toBe(true);
          expect(JSON.stringify(result)).toContain(index === 0 ? "instance-one" : "instance-two");
          expect(JSON.stringify(result)).toContain("other-blocked");
          expect(JSON.stringify(result)).not.toContain("unexpected-other");
        }
      } finally {
        first.closeAllConnections(); second.closeAllConnections();
        await Promise.all([new Promise<void>(resolve => first.close(() => resolve())), new Promise<void>(resolve => second.close(() => resolve()))]);
      }
    }, 35_000,
  );
  it.skipIf(!windowsNative).each(["cancellation", "timeout"])(
    "revokes a live Windows proxy connection on %s", async action => {
      let opened = false; let closed = false;
      const server = createServer((_request, response) => {
        opened = true; response.writeHead(200, { "Content-Type": "text/plain" }); response.write("open");
        response.on("close", () => { closed = true; });
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      const rig = setup("default", true);
      mkdirSync(join(rig.layout.agent, "extensions", "pi-sandbox"), { recursive: true });
      const config = rig.paths.globalConfigFile;
      writeFileSync(config, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: { mode: "allowlist", allow: [{ host: "127.0.0.1", port }] } } }));
      const command = `$curl=Join-Path $env:SystemRoot 'System32\\curl.exe'; & $curl --silent --proxy $env:HTTP_PROXY --noproxy= 'http://127.0.0.1:${port}/'; Start-Sleep -Seconds 30`;
      const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: "network-reload", input: { command, ...(action === "timeout" ? { timeout: 8 } : {}) } };
      const abort = new AbortController();
      try {
        expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
        const running = rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, abort.signal, undefined, rig.ctx).catch(error => error);
        await waitFor(() => opened, 20_000);
        if (action === "cancellation") abort.abort();
        await running;
        await waitFor(() => closed, 10_000);
        expect(rig.records).toEqual([expect.objectContaining({ state: "cancelled", started: true,
          ...(action === "timeout" ? { code: "execution-timeout" } : action === "cancellation" ? { code: "execution-cancelled" } : {}) })]);
      } finally { abort.abort(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    }, 35_000,
  );
  it.skipIf(!windowsNative)("keeps a live Windows proxy connection across configuration changes", async () => {
    let respond: (() => void) | undefined;
    let closed = false;
    const server = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.write("open");
      response.on("close", () => { closed = true; });
      respond = () => response.end("finished");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const rig = setup("default", true);
    mkdirSync(join(rig.layout.agent, "extensions", "pi-sandbox"), { recursive: true });
    const config = rig.paths.globalConfigFile;
    writeFileSync(config, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: { mode: "allowlist", allow: [{ host: "127.0.0.1", port }] } } }));
    const command = `$curl=Join-Path $env:SystemRoot 'System32\\curl.exe'; & $curl --silent --proxy $env:HTTP_PROXY --noproxy= 'http://127.0.0.1:${port}/'`;
    const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: "network-reload", input: { command } };
    const abort = new AbortController();
    try {
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const running = rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, abort.signal, undefined, rig.ctx);
      await waitFor(() => respond !== undefined, 20_000);
      writeFileSync(config, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: { mode: "none" } } }));
      rig.owner.reload({ sessionId: "controlled-session" });
      rig.execution.configurationChanged("controlled-session");
      expect(closed).toBe(false);
      respond!();
      const result = await running;
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(JSON.stringify(result)).toContain("finished");
      await waitFor(() => closed, 10_000);
    } finally { abort.abort(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  }, 35_000);
  it.skipIf(!windowsNative).each([
    { host: "::1", family: "InterNetworkV6" },
    ...(privateAddress ? [{ host: privateAddress, family: "InterNetwork" }] : []),
  ])("blocks direct $family traffic in the real Windows destination policy", async ({ host, family }) => {
    const server = createTcpServer(socket => socket.end());
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, host, resolve); });
    const port = (server.address() as { port: number }).port;
    const control = createConnection(port, host); await once(control, "connect"); control.destroy();
    const rig = setup("default", true);
    mkdirSync(join(rig.layout.agent, "extensions", "pi-sandbox"), { recursive: true });
      writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: {
      mode: "allowlist", allow: [{ host: "example.com", port: 443 }],
    } } }));
    const command = `try { $c=[Net.Sockets.TcpClient]::new([Net.Sockets.AddressFamily]::${family}); $c.Connect('${host}',${port}); 'unexpected-direct'; $c.Dispose() } catch { 'direct-blocked' }`;
    try {
      const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: `native-${family}`, input: { command } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const result = await rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(JSON.stringify(result)).toContain("direct-blocked");
      expect(JSON.stringify(result)).not.toContain("unexpected-direct");
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  }, 25_000);

  it.skipIf(!windowsNative)(
    "blocks UDP delivery in the real Windows destination policy", async () => {
      const server = createSocket("udp4"); server.bind(0, "127.0.0.1"); await once(server, "listening");
      const port = server.address().port;
      let received = 0; server.on("message", () => { received++; });
      const control = createSocket("udp4"); control.send(Buffer.from("control"), port, "127.0.0.1");
      await waitFor(() => received === 1); control.close(); received = 0;
      const rig = setup("default", true);
      mkdirSync(join(rig.layout.agent, "extensions", "pi-sandbox"), { recursive: true });
      writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: {
        mode: "allowlist", allow: [{ host: "example.com", port: 443 }],
      } } }));
      const command = `try { $u=[Net.Sockets.UdpClient]::new(); $u.Send([byte[]](1,2,3),3,'127.0.0.1',${port}) | Out-Null; $u.Dispose() } catch {}; 'udp-attempted'`;
      try {
        const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: "native-udp", input: { command } };
        expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
        const result = await rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        expect(JSON.stringify(result)).toContain("udp-attempted");
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(received).toBe(0);
      } finally { server.close(); }
    }, 25_000,
  );
  it.skipIf(process.platform !== "linux" || !existsSync(fileURLToPath(new URL("../../src/sandbox/backend/linux/linux-sandbox", import.meta.url))))(
    "enforces destination egress for a real Linux Bash tool", async () => {
      const allowed = createServer((_request, response) => response.end("linux-proxy-allowed"));
      const denied = createServer((_request, response) => response.end("linux-proxy-denied"));
      await Promise.all([new Promise<void>(resolve => allowed.listen(0, "127.0.0.1", resolve)), new Promise<void>(resolve => denied.listen(0, "127.0.0.1", resolve))]);
      const allowedPort = (allowed.address() as { port: number }).port;
      const deniedPort = (denied.address() as { port: number }).port;
      const rig = setup("default", true);
      const previousTemp = process.env.TEMP;
      process.env.TEMP = rig.layout.agent;
      cleanup.push(async () => { if (previousTemp === undefined) delete process.env.TEMP; else process.env.TEMP = previousTemp; });
      for (const name of PROTECTED_CONTROL_DIRECTORY_NAMES) mkdirSync(join(rig.layout.workspace, name));
      mkdirSync(join(rig.layout.agent, "extensions", "pi-sandbox"), { recursive: true });
      writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: {
        mode: "allowlist", allow: [{ host: "127.0.0.1", port: allowedPort }],
      } } }));
      const command = `/usr/bin/curl -fsS --noproxy '' --proxy "$HTTP_PROXY" http://127.0.0.1:${allowedPort}/; /usr/bin/curl -fsS --noproxy '' --proxy "$HTTP_PROXY" http://127.0.0.1:${deniedPort}/ >/dev/null 2>&1 && echo unexpected-proxy || echo proxy-blocked; /usr/bin/curl -fsS -m 2 --noproxy '*' http://127.0.0.1:${allowedPort}/ >/dev/null 2>&1 && echo unexpected-direct || echo direct-blocked`;
      try {
        const event = { type: "tool_call" as const, toolName: "bash", toolCallId: "linux-native-network", input: { command } };
        expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
        const result = await rig.definitions.get("bash")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        expect(JSON.stringify(result)).toContain("linux-proxy-allowed");
        expect(JSON.stringify(result)).toContain("proxy-blocked");
        expect(JSON.stringify(result)).toContain("direct-blocked");
        expect(JSON.stringify(result)).not.toContain("unexpected-");
      } finally {
        allowed.closeAllConnections(); denied.closeAllConnections();
        await Promise.all([new Promise<void>(resolve => allowed.close(() => resolve())), new Promise<void>(resolve => denied.close(() => resolve()))]);
      }
    }, 25_000,
  );
  it.skipIf(process.platform !== "linux" || !existsSync(fileURLToPath(new URL("../../src/sandbox/backend/linux/linux-sandbox", import.meta.url)))).each(["none", "all"] as const)(
    "enforces %s for a real Linux Bash tool", async kind => {
      const server = createServer((_request, response) => response.end("linux-direct-ok"));
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      const rig = setup("default", true);
      const previousTemp = process.env.TEMP; process.env.TEMP = rig.layout.agent;
      cleanup.push(async () => { if (previousTemp === undefined) delete process.env.TEMP; else process.env.TEMP = previousTemp; });
      for (const name of PROTECTED_CONTROL_DIRECTORY_NAMES) mkdirSync(join(rig.layout.workspace, name));
      mkdirSync(join(rig.layout.agent, "extensions", "pi-sandbox"), { recursive: true });
      writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: { mode: kind } } }));
      const command = `/usr/bin/curl -fsS -m 2 --noproxy '*' http://127.0.0.1:${port}/ && echo direct-connected || echo direct-blocked; test -z "$HTTP_PROXY" || echo injected-proxy`;
      try {
        const event = { type: "tool_call" as const, toolName: "bash", toolCallId: `linux-native-${kind}`, input: { command } };
        expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
        const result = await rig.definitions.get("bash")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        expect(JSON.stringify(result)).toContain(kind === "all" ? "direct-connected" : "direct-blocked");
        expect(JSON.stringify(result)).not.toContain("injected-proxy");
      } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    }, 25_000,
  );
  it.skipIf(!windowsNative).each(["none", "all"] as const)(
    "enforces %s for a real PowerShell tool", async kind => {
      const server = createServer((_request, response) => response.end("reachable"));
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      const rig = setup("default", true);
      mkdirSync(join(rig.layout.agent, "extensions", "pi-sandbox"), { recursive: true });
      writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: { mode: kind } } }));
      const command = `try { $c=[Net.Sockets.TcpClient]::new(); $c.Connect('127.0.0.1',${port}); 'direct-connected'; $c.Dispose() } catch { 'direct-blocked' }; if ($env:HTTP_PROXY) { 'injected-proxy' }`;
      try {
        const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: `native-network-${kind}`, input: { command } };
        expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
        const result = await rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        expect(JSON.stringify(result)).toContain(kind === "all" ? "direct-connected" : "direct-blocked");
        expect(JSON.stringify(result)).not.toContain("injected-proxy");
      } finally {
        server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }, 25_000,
  );
  it.skipIf(!windowsNative)(
    "enforces destination egress for a real PowerShell tool", async () => {
      const allowed = createServer((_request, response) => response.end("proxy-allowed"));
      const denied = createServer((_request, response) => response.end("proxy-denied"));
      await Promise.all([new Promise<void>(resolve => allowed.listen(0, "127.0.0.1", resolve)), new Promise<void>(resolve => denied.listen(0, "127.0.0.1", resolve))]);
      const allowedPort = (allowed.address() as { port: number }).port;
      const deniedPort = (denied.address() as { port: number }).port;
      const rig = setup("default", true);
      mkdirSync(join(rig.layout.agent, "extensions", "pi-sandbox"), { recursive: true });
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: {
        mode: "allowlist", allow: [{ host: "127.0.0.1", port: allowedPort }],
      } } }));
      const command = `$ErrorActionPreference='Stop'; $curl=Join-Path $env:SystemRoot 'System32\\curl.exe'; & $curl --silent --show-error --fail --proxy $env:HTTP_PROXY --noproxy= 'http://127.0.0.1:${allowedPort}/'; if ($LASTEXITCODE -ne 0) { throw 'proxy request failed' }; & $curl --silent --fail --proxy $env:HTTP_PROXY --noproxy= 'http://127.0.0.1:${deniedPort}/'; if ($LASTEXITCODE -eq 0) { 'unexpected-proxy' } else { 'proxy-blocked' }; try { $c=[Net.Sockets.TcpClient]::new(); $c.Connect('127.0.0.1',${allowedPort}); 'unexpected-direct'; $c.Dispose() } catch { 'direct-blocked' }`;
      try {
        const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: "native-network", input: { command } };
        expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
        const result = await rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        expect(JSON.stringify(result)).toContain("proxy-allowed");
        expect(JSON.stringify(result)).toContain("proxy-blocked");
        expect(JSON.stringify(result)).toContain("direct-blocked");
        expect(JSON.stringify(result)).not.toContain("unexpected-");
      } finally {
        allowed.closeAllConnections(); denied.closeAllConnections();
        await Promise.all([new Promise<void>(resolve => allowed.close(() => resolve())), new Promise<void>(resolve => denied.close(() => resolve()))]);
      }
    }, 25_000,
  );
  it.skipIf(!windowsNative || !privateAddress)(
    "uses the controlled proxy automatically for PowerShell web requests", async () => {
      const allowed = createServer((_request, response) => response.end("allowed"));
      const denied = createServer((_request, response) => response.end("denied"));
      await Promise.all([new Promise<void>(resolve => allowed.listen(0, privateAddress, resolve)), new Promise<void>(resolve => denied.listen(0, privateAddress, resolve))]);
      const allowedPort = (allowed.address() as { port: number }).port;
      const deniedPort = (denied.address() as { port: number }).port;
      const rig = setup("default", true);
      mkdirSync(join(rig.layout.agent, "extensions", "pi-sandbox"), { recursive: true });
      writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: {
        mode: "allowlist", allow: [{ host: privateAddress!, port: allowedPort }],
      } } }));
      const command = `try { 'allowed-' + (Invoke-WebRequest -Uri 'http://${privateAddress}:${allowedPort}/' -UseBasicParsing -TimeoutSec 5).StatusCode } catch { 'allowed-failed' }; try { (Invoke-WebRequest -Uri 'http://${privateAddress}:${deniedPort}/' -UseBasicParsing -TimeoutSec 5).StatusCode } catch { 'denied-blocked' }`;
      try {
        const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: "automatic-proxy", input: { command } };
        expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
        const result = await rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
        expect(JSON.stringify(result)).toContain('"allowed-200\\r\\ndenied-blocked');
      } finally {
        allowed.closeAllConnections(); denied.closeAllConnections();
        await Promise.all([new Promise<void>(resolve => allowed.close(() => resolve())), new Promise<void>(resolve => denied.close(() => resolve()))]);
      }
    }, 25_000,
  );
  it.each(["default", "read-only", "full-access"] as const)("disables the incompatible platform shell in %s mode", async mode => {
    const rig = setup(mode);
    const disabled = process.platform === "win32" ? "bash" : "powershell";
    const enabled = process.platform === "win32" ? "powershell" : "bash";
    expect(rig.definitions.get(disabled)!.exposure).toBe("hidden");
    expect(rig.definitions.get(enabled)!.exposure).not.toBe("hidden");
    const event = { type: "tool_call" as const, toolName: disabled, toolCallId: "disabled-shell", input: { command: "echo test" } };
    const review = vi.fn(async () => undefined);
    expect(await rig.execution.guard(event, rig.ctx, review)).toMatchObject({ block: true, reason: "Host execution is not available for this call." });
    expect(review).not.toHaveBeenCalled();
    await expect(rig.definitions.get(disabled)!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx)).rejects.toThrow("Host execution is not available for this call.");
    expect(rig.controllers).toHaveLength(0);
    expect(rig.records).toEqual([]);
  });
  it.skipIf(!windowsNative).each([
    { name: "grep", binary: "rg.exe", input: { path: ".", pattern: "needle" }, expected: "needle" },
    { name: "find", binary: "fd.exe", input: { path: ".", pattern: "*.txt" }, expected: "sample.txt" },
  ] as const)("runs $name from a custom Pi agent directory", async ({ name, binary, input, expected }) => {
    const previousAgent = process.env.PI_CODING_AGENT_DIR;
    const previousPath = process.env.PATH;
    const source = join(process.env.USERPROFILE!, ".pi", "agent", "bin", binary);
    expect(existsSync(source)).toBe(true);
    const rig = setup("default", true);
    const agent = join(rig.layout.root, "custom-agent");
    mkdirSync(join(agent, "bin"), { recursive: true });
    copyFileSync(source, join(agent, "bin", binary));
    writeFileSync(join(rig.layout.workspace, "sample.txt"), "needle");
    process.env.PI_CODING_AGENT_DIR = agent;
    process.env.PATH = "";
    try {
      const event = { type: "tool_call" as const, toolName: name, toolCallId: `native-custom-${name}`, input };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const result = await rig.definitions.get(name)!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(JSON.stringify(result)).toContain(expected);
    } finally {
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    }
  }, 25_000);
  it.skipIf(!windowsNative)(
    "runs a real builtin through the production Windows backend", async () => {
      const rig = setup("default", true);
      writeFileSync(join(rig.layout.workspace, "approved.txt"), "production-native-read");
      const event = { type: "tool_call" as const, toolName: "read", toolCallId: "native-read", input: { path: "approved.txt" } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const result = await rig.definitions.get("read")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(JSON.stringify(result)).toContain("production-native-read");
      expect(rig.records).toEqual([expect.objectContaining({ state: "completed", started: true, toolName: "read" })]);
    }, 25_000,
  );
  it.skipIf(!windowsNative)(
    "writes an approved file through the production Windows backend", async () => {
      const rig = setup("default", true);
      const event = { type: "tool_call" as const, toolName: "write", toolCallId: "native-write", input: { path: "approved.txt", content: "production-native-write" } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const result = await rig.definitions.get("write")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(readFileSync(join(rig.layout.workspace, "approved.txt"), "utf8")).toBe("production-native-write");
      expect(rig.records).toEqual([expect.objectContaining({ state: "completed", started: true, toolName: "write" })]);
    }, 25_000,
  );
  it.skipIf(!windowsNative)(
    "overwrites an existing approved file through the production Windows backend", async () => {
      const rig = setup("default", true);
      const target = join(rig.layout.workspace, "approved.txt");
      writeFileSync(target, "original");
      const event = { type: "tool_call" as const, toolName: "write", toolCallId: "native-overwrite", input: { path: "approved.txt", content: "updated" } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const result = await rig.definitions.get("write")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(readFileSync(target, "utf8")).toBe("updated");
    }, 25_000,
  );
  it.skipIf(!windowsNative)(
    "overwrites an existing file addressed with the Pi @ prefix", async () => {
      const rig = setup("default", true);
      const target = join(rig.layout.workspace, "approved.txt");
      writeFileSync(target, "original");
      const event = { type: "tool_call" as const, toolName: "write", toolCallId: "native-prefixed-overwrite", input: { path: "@approved.txt", content: "updated" } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const result = await rig.definitions.get("write")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(readFileSync(target, "utf8")).toBe("updated");
    }, 25_000,
  );
  it.skipIf(!windowsNative)(
    "serializes concurrent edits to the same file through the production Windows backend", async () => {
      const rig = setup("default", true);
      const target = join(rig.layout.workspace, "concurrent.txt");
      writeFileSync(target, "left right");
      const events = [
        { type: "tool_call" as const, toolName: "edit", toolCallId: "edit-left", input: { path: "concurrent.txt", edits: [{ oldText: "left", newText: "LEFT" }] } },
        { type: "tool_call" as const, toolName: "edit", toolCallId: "edit-right", input: { path: "concurrent.txt", edits: [{ oldText: "right", newText: "RIGHT" }] } },
      ];
      for (const event of events) expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const results = await Promise.all(events.map(event => rig.definitions.get("edit")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx)));
      expect(results.map(result => result.isError)).not.toContain(true);
      expect(readFileSync(target, "utf8")).toBe("LEFT RIGHT");
    }, 30_000,
  );
  it.skipIf(!windowsNative)(
    "does not allow editing a protected file through the production Windows backend", async () => {
      const rig = setup("default", true);
      const control = join(rig.layout.workspace, ".git");
      mkdirSync(control);
      const target = join(control, "config");
      writeFileSync(target, "original");
      const event = { type: "tool_call" as const, toolName: "edit", toolCallId: "protected-edit", input: { path: target, edits: [{ oldText: "original", newText: "changed" }] } };
      const denied = await rig.execution.guard(event, rig.ctx, async () => undefined);
      if (!denied) {
        try { await rig.definitions.get("edit")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx); } catch { /* Rejection is expected. */ }
      }
      expect(readFileSync(target, "utf8")).toBe("original");
    }, 25_000,
  );
  it.skipIf(!windowsNative)(
    "allows workspace writes while denying protected control paths", async () => {
      const rig = setup("default", true);
      for (const name of PROTECTED_CONTROL_DIRECTORY_NAMES) mkdirSync(join(rig.layout.workspace, name));
      const protectedFile = join(rig.layout.workspace, ".git", "config");
      writeFileSync(protectedFile, "original");
      const allowedFile = join(rig.layout.workspace, "allowed.txt");
      const safeProtected = protectedFile.replaceAll("'", "''");
      const protectedDir = join(rig.layout.workspace, ".git").replaceAll("'", "''");
      const movedDir = join(rig.layout.workspace, "git-moved").replaceAll("'", "''");
      const command = `[IO.File]::WriteAllText('${allowedFile.replaceAll("'", "''")}','allowed'); try { [IO.File]::WriteAllText('${safeProtected}','changed'); 'writable' } catch { 'denied' }; try { [IO.File]::Delete('${safeProtected}'); 'deleted' } catch { 'delete-denied' }; try { [IO.Directory]::Move('${protectedDir}','${movedDir}'); 'moved' } catch { 'move-denied' }`;
      const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: "native-protected", input: { command } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const result = await rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(readFileSync(allowedFile, "utf8")).toBe("allowed");
      expect(readFileSync(protectedFile, "utf8")).toBe("original");
      expect(JSON.stringify(result)).toContain("denied");
      expect(JSON.stringify(result)).toContain("delete-denied");
      expect(JSON.stringify(result)).toContain("move-denied");
    }, 25_000,
  );
  it.skipIf(!windowsNative).each(["existing", "created"])(
    "does not implicitly protect nested control directories: %s", async state => {
      const rig = setup("default", true);
      for (const name of PROTECTED_CONTROL_DIRECTORY_NAMES) mkdirSync(join(rig.layout.workspace, name));
      const nested = join(rig.layout.workspace, "nested");
      mkdirSync(nested);
      const target = join(nested, ".git", "config");
      if (state === "existing") { mkdirSync(join(nested, ".git")); writeFileSync(target, "original"); }
      const command = `try { ${state === "created" ? `[IO.Directory]::CreateDirectory('${join(nested, ".git").replaceAll("'", "''")}') | Out-Null; ` : ""}[IO.File]::WriteAllText('${target.replaceAll("'", "''")}','changed'); 'writable' } catch { 'denied' }`;
      const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: "native-nested-protected", input: { command } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const result = await rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(readFileSync(target, "utf8")).toBe("changed");
      expect(JSON.stringify(result)).toContain("writable");
    }, 25_000,
  );
  it.skipIf(!windowsNative)(
    "denies writes to a protected file's alternate data stream", async () => {
      const rig = setup("default", true);
      for (const name of PROTECTED_CONTROL_DIRECTORY_NAMES) mkdirSync(join(rig.layout.workspace, name));
      const file = join(rig.layout.workspace, ".git", "config");
      const stream = `${file}:mxc-test`;
      writeFileSync(file, "original");
      writeFileSync(stream, "original-stream");
      expect(readFileSync(stream, "utf8")).toBe("original-stream");
      const command = `try { [IO.File]::WriteAllText('${stream.replaceAll("'", "''")}','changed'); 'writable' } catch { 'denied' }`;
      const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: "native-protected-stream", input: { command } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const result = await rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(JSON.stringify(result)).toContain("denied");
      expect(readFileSync(stream, "utf8")).toBe("original-stream");
      expect(readFileSync(file, "utf8")).toBe("original");
    }, 25_000,
  );
  it.skipIf(!windowsNative)(
    "cancels a running PowerShell process through the production Windows backend", async () => {
      const rig = setup("default", true);
      for (const name of PROTECTED_CONTROL_DIRECTORY_NAMES) mkdirSync(join(rig.layout.workspace, name));
      const command = "Write-Output ('pid=' + $PID); Start-Sleep -Seconds 30";
      const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: "native-cancel", input: { command } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const abort = new AbortController();
      let pid = 0;
      let finished = false;
      let outcome: unknown;
      const running = rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, abort.signal, update => {
        const match = /pid=(\d+)/u.exec(JSON.stringify(update));
        if (match) pid = Number(match[1]);
      }, rig.ctx).catch(error => error).then(result => { outcome = result; finished = true; return result; });
      try {
        await waitFor(() => pid > 0 || finished, 20_000);
        expect(pid, JSON.stringify(outcome)).toBeGreaterThan(0);
        expect(() => process.kill(pid, 0)).not.toThrow();
        abort.abort();
        await running;
        await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
        expect(rig.records).toEqual([expect.objectContaining({ state: "cancelled", code: "execution-cancelled", started: true })]);
      } finally { abort.abort(); await running; }
    }, 35_000,
  );
  it.skipIf(!windowsNative)(
    "times out a PowerShell process tree through the production Windows backend", async () => {
      const rig = setup("default", true);
      for (const name of PROTECTED_CONTROL_DIRECTORY_NAMES) mkdirSync(join(rig.layout.workspace, name));
      const command = "$exe=$env:SystemRoot + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'; $p=[Diagnostics.Process]::Start($exe,'-NoProfile -Command Start-Sleep -Seconds 60'); Write-Output ('rootpid=' + $PID); Write-Output ('childpid=' + $p.Id); Start-Sleep -Seconds 60";
      const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: "native-timeout", input: { command, timeout: 20 } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      let rootPid = 0;
      let childPid = 0;
      let observedLive = false;
      let outcome: unknown;
      const abort = new AbortController();
      const watchdog = setTimeout(() => abort.abort(), 35_000);
      try {
        outcome = await rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, abort.signal, update => {
          const output = JSON.stringify(update);
          rootPid = Number(/rootpid=(\d+)/u.exec(output)?.[1] ?? rootPid);
          childPid = Number(/childpid=(\d+)/u.exec(output)?.[1] ?? childPid);
          if (rootPid && childPid) {
            try { process.kill(rootPid, 0); process.kill(childPid, 0); observedLive = true; } catch {}
          }
        }, rig.ctx);
      } catch (error) { outcome = error; }
      finally { clearTimeout(watchdog); }
      expect(rootPid, String(outcome)).toBeGreaterThan(0);
      expect(childPid, String(outcome)).toBeGreaterThan(0);
      expect(observedLive).toBe(true);
      for (const pid of [rootPid, childPid]) await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
      expect(rig.records).toEqual([expect.objectContaining({ state: "cancelled", code: "execution-timeout", started: true })]);
    }, 45_000,
  );
  it.skipIf(!windowsNative)(
    "runs PowerShell Start-Process through the production Windows backend", async () => {
      const rig = setup("default", true);
      for (const name of PROTECTED_CONTROL_DIRECTORY_NAMES) mkdirSync(join(rig.layout.workspace, name));
      const command = "$ErrorActionPreference='Stop'; $exe=$env:SystemRoot + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'; $p=Start-Process -FilePath $exe -ArgumentList '-NoProfile -Command exit 0' -Wait -PassThru; if ($p.ExitCode -eq 0) { 'start-success' }";
      const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: "native-start-process", input: { command } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const result = await rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(JSON.stringify(result)).toContain("start-success");
    }, 25_000,
  );
  it.skipIf(!windowsNative)(
    "allows workspace writes and leaves a missing automatic protection path unprotected", async () => {
      const rig = setup("default", true);
      const target = join(rig.layout.workspace, ".aws");
      const allowed = join(rig.layout.workspace, "allowed.txt");
      const command = `[IO.File]::WriteAllText('${allowed.replaceAll("'", "''")}','allowed'); try { [IO.Directory]::CreateDirectory('${target.replaceAll("'", "''")}') | Out-Null; 'created' } catch { 'denied' }`;
      const event = { type: "tool_call" as const, toolName: "powershell", toolCallId: "native-missing-protected", input: { command } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
      const result = await rig.definitions.get("powershell")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(JSON.stringify(result)).toContain("created");
      expect(readFileSync(allowed, "utf8")).toBe("allowed");
      expect(existsSync(target)).toBe(true);
      expect(rig.records).toEqual([expect.objectContaining({ state: "completed", started: true })]);
    }, 25_000,
  );
  it.skipIf(!windowsNative).each([
    { name: "edit", input: { path: "sample.txt", edits: [{ oldText: "needle", newText: "changed" }] }, expected: "changed" },
    { name: "ls", input: { path: "." }, expected: "sample.txt" },
    { name: "grep", input: { path: ".", pattern: "needle" }, expected: "needle" },
    { name: "find", input: { path: ".", pattern: "*.txt" }, expected: "sample.txt" },
  ] as const)("runs the $name builtin through production MXC", async ({ name, input, expected }) => {
    const rig = setup("default", true);
    const file = join(rig.layout.workspace, "sample.txt");
    writeFileSync(file, "needle");
    const event = { type: "tool_call" as const, toolName: name, toolCallId: `native-${name}`, input };
    expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
    const result = await rig.definitions.get(name)!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(name === "edit" ? readFileSync(file, "utf8") : JSON.stringify(result)).toContain(expected);
  }, 25_000);
  it.skipIf(!windowsNative)(
    "blocks the bash builtin before approval through production MXC", async () => {
      const rig = setup("default", true);
      const event = { type: "tool_call" as const, toolName: "bash", toolCallId: "native-bash", input: { command: "printf mxc-bash-ok" } };
      expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toMatchObject({ block: true, reason: "Host execution is not available for this call." });
      expect(rig.definitions.get("bash")!.exposure).toBe("hidden");
      expect(rig.records).toEqual([]);
    }, 25_000,
  );
  it("runs Pi's final parameters in full-access without a sandbox process", async () => {
    const rig = setup("full-access");
    const event = { type: "tool_call" as const, toolName: "write", toolCallId: "full-access", input: { path: "approved.txt", content: "approved" } };
    expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
    const result = await rig.definitions.get("write")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
    expect(result.isError).not.toBe(true);
    expect(readFileSync(join(rig.layout.workspace, "approved.txt"), "utf8")).toBe("approved");
    expect(rig.records).toEqual([expect.objectContaining({ state: "completed", started: true })]);
    const altered = { ...event, toolCallId: "altered-full-access" };
    expect(await rig.execution.guard(altered, rig.ctx, async () => undefined)).toBeUndefined();
    const result2 = await rig.definitions.get("write")!.execute(altered.toolCallId, { path: "other.txt", content: "changed" }, undefined, undefined, rig.ctx);
    expect(result2.isError).not.toBe(true);
    expect(readFileSync(join(rig.layout.workspace, "approved.txt"), "utf8")).toBe("changed");
    expect(existsSync(join(rig.layout.workspace, "other.txt"))).toBe(false);
    expect(rig.records).toHaveLength(2);
  });
  it.each([
    { mode: "default" as const, strict: false },
    { mode: "default" as const, strict: true },
    { mode: "auto-review" as const, strict: false },
    { mode: "auto-review" as const, strict: true },
  ].flatMap(settings => [false, true].map(sandboxEnabled => ({ ...settings, sandboxEnabled }))))(
    "runs stdio MCP on the host in $mode mode with strict approval=$strict and OS sandbox=$sandboxEnabled", async ({ mode, strict, sandboxEnabled }) => {
    const rig = setup(mode);
    mkdirSync(dirname(rig.paths.globalConfigFile), { recursive: true });
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({
      mode,
      experimental: { sandboxEnabled },
      execution: { network: { mode: "none" } },
      policy: {
        tool: { "mcp__fixture__ping": "allow" },
        shell: { rules: [], modes: { [mode]: { defaultPolicy: strict ? "ask" : "sandbox-run" } } },
      },
    }));
    const snapshot = rig.owner.reload({ sessionId: rig.ctx.sessionManager.getSessionId() });
    expect(snapshot.source).toBe("global");
    expect(snapshot.config.experimental).toEqual({ sandboxEnabled });
    await rig.execution.guard({ type: "tool_call", toolName: "read", toolCallId: `establish-${mode}-${strict}`, input: { path: "a.txt" } }, rig.ctx, async () => undefined);
    rig.registeredServers.push({ name: "fixture", extensionPath: join(rig.layout.workspace, "extension.ts"), config: {
      command: process.execPath, args: [fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url))], exposure: "direct",
    } });
    await rig.emit("session_start");
    await waitFor(() => rig.definitions.has("mcp__fixture__ping"));
    const id = `host-mcp-${mode}-${strict}`;
    const review = vi.fn(async () => undefined);
    expect(await rig.execution.guard({ type: "tool_call", toolName: "mcp__fixture__ping", toolCallId: id, input: {} }, rig.ctx, review)).toBeUndefined();
    expect(review).toHaveBeenCalledOnce();
    const result = await rig.definitions.get("mcp__fixture__ping")!.execute(id, {}, undefined, undefined, rig.ctx);
    expect(result.isError).not.toBe(true);
    expect(rig.records).toContainEqual(expect.objectContaining({ toolName: "mcp__fixture__ping", executionMode: "host", started: true }));
  }, 20_000);

  it("reconnects stdio MCP after configuration reload", async () => {
    const rig = setup();
    await rig.execution.guard({ type: "tool_call", toolName: "read", toolCallId: "establish-reload", input: { path: "a.txt" } }, rig.ctx, async () => undefined);
    mkdirSync(dirname(rig.paths.globalConfigFile), { recursive: true });
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: { mode: "none" } } }));
    rig.owner.reload({ sessionId: rig.ctx.sessionManager.getSessionId() });
    rig.registeredServers.push({ name: "fixture", extensionPath: join(rig.layout.workspace, "extension.ts"), config: {
      command: process.execPath, args: [fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url))], exposure: "direct",
    } });
    await rig.emit("session_start");
    await waitFor(() => rig.definitions.has("mcp__fixture__ping"));
    const invoke = async (id: string) => {
      expect(await rig.execution.guard({ type: "tool_call", toolName: "mcp__fixture__ping", toolCallId: id, input: {} }, rig.ctx, async () => undefined)).toBeUndefined();
      return rig.definitions.get("mcp__fixture__ping")!.execute(id, {}, undefined, undefined, rig.ctx);
    };
    const first = await invoke("mcp-before-reload");
    const firstText = first.content.find(part => part.type === "text");
    if (firstText?.type !== "text") throw new Error("MCP fixture returned no text");
    const firstPid = JSON.parse(firstText.text).pid;

    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ experimental: { sandboxEnabled: true },
      execution: { network: { mode: "none" } }, policy: { tool: { "mcp__fixture__ping": "ask" } } }));
    rig.owner.reload({ sessionId: rig.ctx.sessionManager.getSessionId() });
    rig.execution.configurationChanged(rig.ctx.sessionManager.getSessionId());
    const second = await invoke("mcp-after-reload");
    const secondText = second.content.find(part => part.type === "text");
    if (secondText?.type !== "text") throw new Error("MCP fixture returned no text");
    expect(JSON.parse(secondText.text).pid).not.toBe(firstPid);
    expect(rig.records.filter((record): record is { toolName: string; executionMode: string } =>
      typeof record === "object" && record !== null && "toolName" in record && record.toolName === "mcp__fixture__ping"))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ executionMode: "host" }),
        expect.objectContaining({ executionMode: "host" }),
      ]));
  }, 20_000);

  it("finishes old MCP batch calls on their original connection before switching servers", async () => {
    const rig = setup();
    const marker = join(rig.layout.workspace, "old-mcp-started");
    const serverFile = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
    rig.registeredServers.push({ name: "fixture", extensionPath: join(rig.layout.workspace, "extension.ts"), config: {
      command: process.execPath, args: [serverFile], env: { PI_MCP_START_MARKER: marker }, exposure: "direct",
    } });
    await rig.emit("session_start");
    await waitFor(() => rig.definitions.has("mcp__fixture__ping"));
    const first = { type: "tool_call" as const, toolName: "mcp__fixture__ping", toolCallId: "old-mcp-a", input: { delayMs: 800 } };
    const sibling = { ...first, toolCallId: "old-mcp-b", input: {} };
    const captured = checkedStep({ stepKey: "mcp-batch", sessionId: "controlled-session", sourceEntryId: "mcp-entry",
      manifestRevision: 0, complete: true, directCalls: [
        { toolCallId: first.toolCallId, toolName: first.toolName, arguments: first.input },
        { toolCallId: sibling.toolCallId, toolName: sibling.toolName, arguments: sibling.input },
      ] });
    if (!captured.ok) throw new Error(captured.reason);
    expect(await rig.execution.guard(first, rig.ctx, async () => {
      rig.execution.bindBatch(first, captured.capture, rig.ctx);
      return undefined;
    })).toBeUndefined();
    const oldDefinition = rig.definitions.get(first.toolName)!;
    const firstResult = oldDefinition.execute(first.toolCallId, first.input, undefined, undefined, rig.ctx);
    await waitFor(() => existsSync(marker));
    const oldPid = Number(readFileSync(marker, "utf8"));

    rig.registeredServers[0] = { name: "fixture", extensionPath: join(rig.layout.workspace, "extension.ts"), config: {
      command: process.execPath, args: [serverFile], env: { PI_MCP_START_MARKER: `${marker}-new` }, exposure: "direct",
    } };
    const changing = rig.emit("mcp_servers_change");
    const abort = new AbortController();
    const cancelled = rig.execution.guard({ ...sibling, toolCallId: "cancelled-new-mcp" },
      { ...rig.ctx, signal: abort.signal }, async () => undefined);
    abort.abort();
    expect(await cancelled).toMatchObject({ block: true, reason: "Operation aborted" });
    const next = { ...sibling, toolCallId: "new-mcp" };
    let newReady = false;
    const nextApproval = rig.execution.guard(next, rig.ctx, async () => undefined).then(result => { newReady = true; return result; });
    expect(await rig.execution.guard(sibling, rig.ctx, async () => undefined)).toBeUndefined();
    const siblingResult = rig.definitions.get(sibling.toolName)!.execute(sibling.toolCallId, sibling.input, undefined, undefined, rig.ctx);
    expect(newReady).toBe(false);
    const [oldA, oldB] = await Promise.all([firstResult, siblingResult]);
    const readFacts = (result: typeof oldA) => JSON.parse((result.content.find(part => part.type === "text") as { text: string }).text);
    expect(readFacts(oldA)).toMatchObject({ pid: oldPid, calls: 1 });
    expect(readFacts(oldB)).toMatchObject({ pid: oldPid, calls: 2 });
    await changing;
    expect(await nextApproval).toBeUndefined();
    const nextResult = await rig.definitions.get(next.toolName)!.execute(next.toolCallId, next.input, undefined, undefined, rig.ctx);
    expect(readFacts(nextResult).pid).not.toBe(oldPid);
    expect(await waitForProcessGone(oldPid)).toBe(true);
  }, 20_000);

  it("keeps the captured MCP configuration through consecutive server changes", async () => {
    const rig = setup();
    const serverFile = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
    const setServer = (version: string) => {
      rig.registeredServers[0] = { name: "fixture", extensionPath: join(rig.layout.workspace, "extension.ts"), config: {
        command: process.execPath, args: [serverFile], env: { PI_MCP_FIXTURE_VERSION: version }, exposure: "direct",
      } };
    };
    setServer("first");
    await rig.emit("session_start");
    await waitFor(() => rig.definitions.has("mcp__fixture__ping"));
    const event = (id: string) => ({ type: "tool_call" as const, toolName: "mcp__fixture__ping", toolCallId: id, input: {} });
    const first = event("mcp-first");
    let releaseFirst!: () => void;
    let waiting = false;
    const firstApproval = rig.execution.guard(first, rig.ctx, async () => {
      waiting = true;
      await new Promise<void>(resolve => { releaseFirst = resolve; });
      return undefined;
    });
    await waitFor(() => waiting);
    setServer("second");
    const firstChange = rig.emit("mcp_servers_change");
    await new Promise<void>(resolve => setImmediate(resolve));
    const second = event("mcp-second");
    const secondApproval = rig.execution.guard(second, rig.ctx, async () => undefined);
    await new Promise<void>(resolve => setImmediate(resolve));
    setServer("third");
    const secondChange = rig.emit("mcp_servers_change");
    await new Promise<void>(resolve => setImmediate(resolve));
    const third = event("mcp-third");
    const thirdApproval = rig.execution.guard(third, rig.ctx, async () => undefined);

    const versionOf = (result: Awaited<ReturnType<AnyToolDefinition["execute"]>>) =>
      JSON.parse((result.content.find(part => part.type === "text") as { text: string }).text).version;
    releaseFirst();
    expect(await firstApproval).toBeUndefined();
    expect(versionOf(await rig.definitions.get(first.toolName)!.execute(first.toolCallId, {}, undefined, undefined, rig.ctx)
      .catch(error => { throw new Error(`first: ${String(error)}`); }))).toBe("first");
    await firstChange;
    expect(await secondApproval).toBeUndefined();
    expect(versionOf(await rig.definitions.get(second.toolName)!.execute(second.toolCallId, {}, undefined, undefined, rig.ctx)
      .catch(error => { throw new Error(`second: ${String(error)}`); }))).toBe("second");
    await secondChange;
    expect(await thirdApproval).toBeUndefined();
    expect(versionOf(await rig.definitions.get(third.toolName)!.execute(third.toolCallId, {}, undefined, undefined, rig.ctx)
      .catch(error => { throw new Error(`third: ${String(error)}`); }))).toBe("third");
  }, 20_000);

  it("waits to bind a new MCP call until a server-change event is installed", async () => {
    const rig = setup();
    const serverFile = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
    const setServer = (version: string) => {
      rig.registeredServers[0] = { name: "fixture", extensionPath: join(rig.layout.workspace, "extension.ts"), config: {
        command: process.execPath, args: [serverFile], env: { PI_MCP_FIXTURE_VERSION: version }, exposure: "direct",
      } };
    };
    setServer("first");
    await rig.emit("session_start");
    await waitFor(() => rig.definitions.has("mcp__fixture__ping"));
    rig.execution.beginMcpChange();
    setServer("second");
    const event = { type: "tool_call" as const, toolName: "mcp__fixture__ping", toolCallId: "during-server-change", input: {} };
    let reviewed = false;
    const approval = rig.execution.guard(event, rig.ctx, async () => { reviewed = true; return undefined; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(reviewed).toBe(false);
    await rig.emit("mcp_servers_change");
    expect(await approval).toBeUndefined();
    const result = await rig.definitions.get(event.toolName)!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
    expect(JSON.stringify(result)).toContain('\\"version\\":\\"second\\"');
  }, 20_000);

  it("captures a file-backed MCP configuration before waiting for an old batch", async () => {
    const serverFile = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
    let version = "first";
    let marker = "";
    const rig = setup("default", false, "ok", true, undefined, () => ({ errors: [], servers: [{ name: "fixture",
      scope: "global", source: "/config/mcp.json", config: { command: process.execPath, args: [serverFile], exposure: "direct",
        env: { PI_MCP_FIXTURE_VERSION: version, PI_MCP_START_MARKER: marker } } }] }));
    marker = join(rig.layout.workspace, "file-mcp-old");
    await rig.emit("session_start");
    await waitFor(() => rig.definitions.has("mcp__fixture__ping"));
    const event = (id: string, delayMs?: number) => ({ type: "tool_call" as const, toolName: "mcp__fixture__ping", toolCallId: id,
      input: delayMs === undefined ? {} : { delayMs } });
    const first = event("file-mcp-first", 500);
    expect(await rig.execution.guard(first, rig.ctx, async () => undefined)).toBeUndefined();
    const running = rig.definitions.get(first.toolName)!.execute(first.toolCallId, first.input, undefined, undefined, rig.ctx);
    await waitFor(() => existsSync(marker));
    version = "second";
    rig.execution.configurationChanged("controlled-session");
    rig.execution.refreshMcp(rig.ctx);
    version = "third";
    const next = event("file-mcp-second");
    const approval = rig.execution.guard(next, rig.ctx, async () => undefined);
    const old = await running;
    expect(JSON.stringify(old)).toContain('\\"version\\":\\"first\\"');
    expect(await approval).toBeUndefined();
    await rig.emit("tool_call", rig.ctx, next);
    const result = await rig.definitions.get(next.toolName)!.execute(next.toolCallId, next.input, undefined, undefined, rig.ctx);
    expect(JSON.stringify(result)).toContain('\\"version\\":\\"second\\"');
  }, 20_000);

  it("uses the captured MCP file configuration when the file changes again while draining", async () => {
    const rig = setup("default", false, "ok", true, undefined, null);
    vi.stubEnv("PI_CODING_AGENT_DIR", rig.layout.agent);
    cleanup.push(async () => { vi.unstubAllEnvs(); });
    const marker = join(rig.layout.workspace, "file-mcp-pending");
    const serverFile = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
    const path = join(rig.layout.agent, "mcp.json");
    const writeConfig = (version: string) => writeFileSync(path, JSON.stringify({ mcpServers: { fixture: {
      command: process.execPath, args: [serverFile], exposure: "direct",
      env: { PI_MCP_FIXTURE_VERSION: version, PI_MCP_START_MARKER: marker },
    } } }));
    writeConfig("first");
    await rig.emit("session_start");
    await waitFor(() => rig.definitions.has("mcp__fixture__ping"));
    const first = { type: "tool_call" as const, toolName: "mcp__fixture__ping", toolCallId: "file-before", input: { delayMs: 500 } };
    expect(await rig.execution.guard(first, rig.ctx, async () => undefined)).toBeUndefined();
    const running = rig.definitions.get(first.toolName)!.execute(first.toolCallId, first.input, undefined, undefined, rig.ctx);
    await waitFor(() => existsSync(marker));
    writeConfig("second");
    rig.execution.configurationChanged("controlled-session");
    rig.execution.refreshMcp(rig.ctx);
    writeConfig("third");
    const next = { ...first, toolCallId: "file-after", input: { delayMs: 0 } };
    const approval = rig.execution.guard(next, rig.ctx, async () => undefined);
    expect(JSON.stringify(await running)).toContain('\\"version\\":\\"first\\"');
    expect(await approval).toBeUndefined();
    await rig.emit("tool_call", rig.ctx, next);
    const result = await rig.definitions.get(next.toolName)!.execute(next.toolCallId, next.input, undefined, undefined, rig.ctx);
    expect(JSON.stringify(result)).toContain('\\"version\\":\\"second\\"');
  }, 20_000);

  it("keeps each file-backed MCP batch on its own configuration across consecutive reloads", async () => {
    const serverFile = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
    let version = "first";
    const rig = setup("default", false, "ok", true, undefined, () => ({ errors: [], servers: [{ name: "fixture",
      scope: "global", source: "/config/mcp.json", config: { command: process.execPath, args: [serverFile], exposure: "direct",
        env: { PI_MCP_FIXTURE_VERSION: version } } }] }));
    await rig.emit("session_start");
    await waitFor(() => rig.definitions.has("mcp__fixture__ping"));
    const event = (id: string) => ({ type: "tool_call" as const, toolName: "mcp__fixture__ping", toolCallId: id, input: {} });
    let release!: () => void;
    let started = false;
    const first = event("file-reload-first");
    const firstApproval = rig.execution.guard(first, rig.ctx, async () => {
      started = true;
      await new Promise<void>(resolve => { release = resolve; });
      return undefined;
    });
    await waitFor(() => started);
    version = "second";
    rig.execution.configurationChanged("controlled-session");
    rig.execution.refreshMcp(rig.ctx);
    const second = event("file-reload-second");
    const secondApproval = rig.execution.guard(second, rig.ctx, async () => undefined);
    await new Promise<void>(resolve => setImmediate(resolve));
    version = "third";
    rig.execution.configurationChanged("controlled-session");
    rig.execution.refreshMcp(rig.ctx);
    const third = event("file-reload-third");
    const thirdApproval = rig.execution.guard(third, rig.ctx, async () => undefined);
    const invoke = async (item: ReturnType<typeof event>) => {
      await rig.emit("tool_call", rig.ctx, item);
      const result = await rig.definitions.get(item.toolName)!.execute(item.toolCallId, item.input, undefined, undefined, rig.ctx);
      return JSON.parse((result.content.find(part => part.type === "text") as { text: string }).text).version;
    };
    release();
    expect(await firstApproval).toBeUndefined();
    expect(await invoke(first)).toBe("first");
    expect(await secondApproval).toBeUndefined();
    expect(await invoke(second)).toBe("second");
    expect(await thirdApproval).toBeUndefined();
    expect(await invoke(third)).toBe("third");
  }, 20_000);

  it.each(["none", "allowlist"] as const)("connects HTTP MCP when built-in network is %s", async networkMode => {
    const rig = setup("auto-review");
    mkdirSync(dirname(rig.paths.globalConfigFile), { recursive: true });
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({
      mode: "auto-review",
      execution: { network: networkMode === "none" ? { mode: "none" } : { mode: "allowlist", allow: [{ host: "example.com", port: 443 }] } },
      policy: { shell: { rules: [], modes: { "auto-review": { defaultPolicy: "ask" } } } },
    }));
    rig.owner.reload({ sessionId: rig.ctx.sessionManager.getSessionId() });
    const server = createServer(async (request, response) => {
      if (request.method === "GET") { response.writeHead(405).end(); return; }
      if (request.method === "DELETE") { response.writeHead(200).end(); return; }
      let body = "";
      for await (const chunk of request) body += chunk;
      const message = JSON.parse(body);
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize"
        ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "http-fixture", version: "1" } }
        : message.method === "tools/list"
          ? { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: "host-http-ok" }] };
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    rig.registeredServers.push({ name: "fixture", extensionPath: join(rig.layout.workspace, "extension.ts"), config: {
      url: `http://127.0.0.1:${port}/mcp`, exposure: "direct",
    } });
    await rig.emit("session_start");
    await waitFor(() => rig.definitions.has("mcp__fixture__ping"));
    const event = { type: "tool_call" as const, toolName: "mcp__fixture__ping", toolCallId: `host-http-${networkMode}`, input: {} };
    expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
    const result = await rig.definitions.get(event.toolName)!.execute(event.toolCallId, {}, undefined, undefined, rig.ctx);
    expect(result.isError).not.toBe(true);
    expect(result.content).toContainEqual({ type: "text", text: "host-http-ok" });
    expect(rig.records).toContainEqual(expect.objectContaining({ toolName: "mcp__fixture__ping", executionMode: "host", started: true }));
  });
  it("manages extension MCP registration, tool withdrawal and one reusable host connection", async () => {
    const rig = setup();
    // Establish the execution session before Pi connects a dynamically registered service.
    await rig.execution.guard({ type: "tool_call", toolName: "read", toolCallId: "establish", input: { path: "a.txt" } }, rig.ctx, async () => undefined);
    rig.registeredServers.push({ name: "fixture", extensionPath: join(rig.layout.workspace, "extension.ts"), config: {
      command: process.execPath, args: [fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url))], exposure: "direct",
    } });
    await rig.emit("session_start");
    await waitFor(() => rig.definitions.has("mcp__fixture__ping"));
    expect(rig.definitions.get("mcp__fixture__ping")?.namespace).toMatchObject({
      name: "mcp__fixture",
      aliases: ["fixture"],
    });
    let sequence = 0;
    const invoke = async (toolName: string) => {
      const id = `mcp-${++sequence}`;
      expect(await rig.execution.guard({ type: "tool_call", toolName, toolCallId: id, input: {} }, rig.ctx, async () => undefined)).toBeUndefined();
      return rig.definitions.get(toolName)!.execute(id, {}, undefined, undefined, rig.ctx);
    };
    const first = await invoke("mcp__fixture__ping");
    const firstText = first.content.find(part => part.type === "text");
    if (firstText?.type !== "text") throw new Error("MCP fixture returned no text");
    const pid = JSON.parse(firstText.text).pid;
    await invoke("mcp__fixture__toggle");
    await waitFor(() => rig.definitions.has("mcp__fixture__extra"));
    const extra = await invoke("mcp__fixture__extra");
    const extraText = extra.content.find(part => part.type === "text");
    if (extraText?.type !== "text") throw new Error("MCP fixture returned no text");
    expect(JSON.parse(extraText.text).pid).toBe(pid);
    await invoke("mcp__fixture__toggle");
    await waitFor(() => rig.definitions.get("mcp__fixture__extra")?.exposure === "hidden");
    const review = vi.fn(async () => undefined);
    expect(await rig.execution.guard({ type: "tool_call", toolName: "mcp__fixture__extra", toolCallId: "withdrawn", input: {} }, rig.ctx, review)).toMatchObject({ block: true });
    expect(review).not.toHaveBeenCalled();
    rig.registeredServers.length = 0;
    await rig.emit("mcp_servers_change");
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    expect(rig.records).toHaveLength(4);
    expect(rig.records).toEqual(expect.arrayContaining([expect.objectContaining({ toolName: "mcp__fixture__ping", state: "completed", started: true })]));
  }, 20_000);
  it("routes CodeMode child calls through review before controlled execution", async () => {
    const rig = setup();
    const review = vi.fn(async () => undefined);
    const event = { type: "tool_call" as const, toolName: "write", toolCallId: "codemode-nested",
      parentToolCallId: "codemode-outer", input: { path: "nested.txt", content: "sandboxed" } };
    expect(await rig.execution.guard(event, rig.ctx, review)).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(1);
    const baseline = rig.execution.effectiveBaseline(event, rig.ctx);
    expect(baseline?.filesystem).toContainEqual(expect.objectContaining({
      path: rig.layout.workspace, access: "write", granularity: "directory",
    }));
    const result = await rig.definitions.get("write")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
    expect(result.isError).not.toBe(true);
    expect(readFileSync(join(rig.layout.workspace, "nested.txt"), "utf8")).toBe("sandboxed");
  });

  it("passes out-of-baseline calls to review and lets the plan confine a child call", async () => {
    const rig = setup("default");
    const outside = join(rig.layout.root, "outside-target.txt");
    const review = vi.fn(async () => undefined);

    const ordinary = { type: "tool_call" as const, toolName: "write", toolCallId: "codemode-ordinary",
      input: { path: outside, content: "ordinary" } };
    expect(rig.execution.effectiveBaseline(ordinary, rig.ctx)?.filesystem).not.toContainEqual(expect.objectContaining({
      path: outside, access: "write",
    }));
    expect(await rig.execution.guard(ordinary, rig.ctx, review)).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(1);
    expect(existsSync(outside)).toBe(false);

    const nested = { ...ordinary, toolCallId: "codemode-nested-scope", parentToolCallId: "codemode-outer" };
    expect(await rig.execution.guard(nested, rig.ctx, review)).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(2);
    const result = await rig.definitions.get("write")!
      .execute(nested.toolCallId, nested.input, undefined, undefined, rig.ctx)
      .catch((error: unknown) => error);
    expect(toErrorText(result), JSON.stringify(result)).not.toBeUndefined();
    expect(existsSync(outside)).toBe(false);
  });

  it("keeps the execution deny paths in a CodeMode sub-call's compiled plan", async () => {
    const rig = setup("default");
    const secret = join(rig.layout.workspace, "codemode-secret.txt");
    writeFileSync(secret, "codemode-secret-content");
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ mode: "default",
      experimental: { sandboxEnabled: true }, execution: { denyPaths: [secret] } }));
    rig.owner.reload();
    const review = vi.fn(async () => undefined);
    const requests: SandboxExecutionRequest[] = [];
    const execute = ExecutionController.prototype.execute;
    const executeSpy = vi.spyOn(ExecutionController.prototype, "execute").mockImplementation(function(this: ExecutionController, input) {
      requests.push(input.request);
      return execute.call(this, input);
    });
    try {
      const nested = { type: "tool_call" as const, toolName: "read", toolCallId: "codemode-deny-path",
        parentToolCallId: "codemode-outer", input: { path: secret } };
      expect(await rig.execution.guard(nested, rig.ctx, review)).toBeUndefined();
      await rig.definitions.get("read")!
        .execute(nested.toolCallId, nested.input, undefined, undefined, rig.ctx)
        .catch(() => undefined);
      expect(review).toHaveBeenCalledTimes(1);
      // The child still enters review; its own plan carries the sandbox
      // deny-access rule for the configured path.
      const request = requests.find(candidate => candidate.toolCallId === nested.toolCallId);
      expect(request?.plan.filesystem).toContainEqual(expect.objectContaining({
        path: realpathSync(secret), access: "deny-access",
      }));
    } finally {
      executeSpy.mockRestore();
    }
  });
  it("keeps a pending approval when the project execution network changes", async () => {
    const rig = setup();
    mkdirSync(dirname(rig.paths.globalConfigFile), { recursive: true });
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: { mode: "all" } } }));
    rig.owner.reload({ sessionId: rig.ctx.sessionManager.getSessionId() });
    const path = rig.paths.projectConfigFile;
    const writeNetwork = (port: number) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ experimental: { sandboxEnabled: true }, execution: { network: { mode: "allowlist", allow: [{ host: "example.com", port }] } } }));
    };
    writeNetwork(443);
    const event = { type: "tool_call" as const, toolName: "read", toolCallId: "network-revision", input: { path: "a.txt" } };
    const result = await rig.execution.guard(event, rig.ctx, async () => {
      writeNetwork(8443);
      rig.owner.reload({ sessionId: rig.ctx.sessionManager.getSessionId() });
      return undefined;
    });
    expect(result).toBeUndefined();
  });
  it("allows a new configuration while an old execution resource is closing", async () => {
    const rig = setup();
    const event = { type: "tool_call" as const, toolName: "read", toolCallId: "before-retirement", input: { path: "a.txt" } };
    expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
    const controller = rig.controllers[0]!;
    const dispose = controller.dispose.bind(controller);
    let release!: () => void;
    const closing = new Promise<void>(resolve => { release = resolve; });
    controller.dispose = async () => { await closing; await dispose(); };
    rig.execution.configurationChanged("controlled-session");
    rig.execution.configurationChanged("controlled-session");
    await rig.emit("tool_execution_end", rig.ctx, { type: "tool_execution_end", toolCallId: event.toolCallId, toolName: "read" });
    const next = rig.execution.guard({ ...event, toolCallId: "after-retirement" }, rig.ctx, async () => undefined);
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(rig.controllers).toHaveLength(2);
    } finally { release(); }
    expect(await next).toBeUndefined();
    expect(rig.controllers).toHaveLength(2);
  });
  it("rejects a forged MCP prefix and a builtin override even when it reuses the schema", async () => {
    const rig = setup();
    const review = vi.fn(async () => undefined);
    expect(await rig.execution.guard({ type: "tool_call", toolName: "mcp__fixture__ping", toolCallId: "forged", input: {} }, rig.ctx, review)).toMatchObject({ block: true });
    rig.sources.set("read", join(rig.layout.workspace, "ordinary-plugin.ts"));
    expect(await rig.execution.guard({ type: "tool_call", toolName: "read", toolCallId: "override", input: { path: "a.txt" } }, rig.ctx, review)).toMatchObject({ block: true });
    expect(review).not.toHaveBeenCalled(); expect(rig.records).toEqual([]);
  });

  it("uses Pi's final parameters while preserving the file target selected during approval", async () => {
    const rig = setup();
    const event = { type: "tool_call" as const, toolName: "write", toolCallId: "mutated",
      input: { path: "selected.txt", content: "approved" } };
    expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
    const result = await rig.definitions.get("write")!.execute(event.toolCallId,
      { path: "different.txt", content: "from Pi at execute time" }, undefined, undefined, rig.ctx);
    expect(result.isError).not.toBe(true);
    expect(readFileSync(join(rig.layout.workspace, "selected.txt"), "utf8")).toBe("from Pi at execute time");
    expect(existsSync(join(rig.layout.workspace, "different.txt"))).toBe(false);
  });

  it("records execution from Pi's final parameters after one allow decision", async () => {
    const rig = setup();
    const review = vi.fn(async () => undefined);
    const event = { type: "tool_call" as const, toolName: "write", toolCallId: "owned", input: { path: "@a.txt", content: "approved" } };
    expect(await rig.execution.guard(event, rig.ctx, review)).toBeUndefined();
    const result = await rig.definitions.get("write")!.execute(event.toolCallId, event.input, undefined, undefined, rig.ctx);
    expect(result.isError).not.toBe(true); expect(review).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(rig.layout.workspace, "a.txt"), "utf8")).toBe("approved");
    expect(rig.records).toEqual([expect.objectContaining({ state: "completed", started: true, toolName: "write", sessionId: "controlled-session" })]);
  }, 20_000);
});

describe("production approval handoff", () => {
  it("routes owned file calls through review with the selected target", async () => {
    const rig = setup();
    const review = vi.fn(async (_input?: { readonly ask?: boolean }) => undefined);
    const event = { type: "tool_call" as const, toolName: "write", toolCallId: "ask-1", input: { path: "a.txt", content: "x" } };
    expect(await rig.execution.guard(event, rig.ctx, review)).toBeUndefined();
    expect(review).toHaveBeenCalledWith(expect.objectContaining({
      ask: true,
      requestedPath: "a.txt",
      resolvedPath: expect.any(String),
    }));
  });

});

describe("sandbox-hosted tools through the controlled executor (design §6)", () => {
  const COUNTER_TOOL = `
    import { readFile, writeFile } from "node:fs/promises";
    import { join } from "node:path";
    let calls = 0;
    export async function execute(args, ctx) {
      calls += 1;
      const file = join(ctx.stateDirectory, "count");
      let previous = 0;
      try { previous = Number(await readFile(file, "utf8")); } catch {}
      const next = previous + 1;
      await writeFile(file, String(next));
      return { content: [{ type: "text", text: \`persisted=\${next};memory=\${calls};config=\${JSON.stringify(ctx.config)};cwd=\${ctx.cwd}\` }] };
    }
  `;

  function configureSandboxRules(rig: ReturnType<typeof setup>, rules: unknown[]): void {
    const current = existsSync(rig.paths.globalConfigFile)
      ? JSON.parse(readFileSync(rig.paths.globalConfigFile, "utf8")) as Record<string, unknown>
      : {};
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ ...current, sandboxTools: rules }));
    rig.owner.reload();
  }

  function sandboxTool(name: string, path: string, options: Record<string, unknown> = {}) {
    return { name, path, ...options };
  }

  function textOf(result: { content: readonly { type: string; text?: string }[] }): string {
    return result.content.filter((item) => item.type === "text").map((item) => item.text ?? "").join("");
  }

  function workerOutcome(envelope: unknown, state: "completed" | "failed" = "completed"): ExecutionOutcome {
    const base = {
      stdout: "",
      stderr: "",
      truncated: false,
      record: {} as ExecutionRecord,
      dataBase64: Buffer.from(JSON.stringify(envelope), "utf8").toString("base64"),
    };
    return state === "completed"
      ? { ...base, state, started: true, exitCode: 0 }
      : { ...base, state, started: true, code: "execution-failed", reason: "worker reported failure", impact: "none" };
  }

  it("keeps the original sandbox tool configuration for an approved call across reload", async () => {
    const rig = setup();
    writeFileSync(join(rig.layout.workspace, "counter-tool.mjs"), COUNTER_TOOL, "utf8");
    configureSandboxRules(rig, [sandboxTool("counter_tool", "./counter-tool.mjs", { config: { version: "old" } })]);
    await rig.emit("session_start", rig.ctx, { type: "session_start", reason: "startup" });
    let release!: () => void;
    let waiting = false;
    const old = { type: "tool_call" as const, toolName: "counter_tool", toolCallId: "old-sandbox-tool", input: {} };
    const approval = rig.execution.guard(old, rig.ctx, async () => {
      waiting = true;
      await new Promise<void>(resolve => { release = resolve; });
      return undefined;
    });
    await waitFor(() => waiting);
    const oldController = rig.controllers.at(-1)!;
    const dispose = vi.spyOn(oldController, "dispose");
    configureSandboxRules(rig, [sandboxTool("counter_tool", "./counter-tool.mjs", { config: { version: "new" } })]);
    rig.execution.configurationChanged("controlled-session");
    const next = { ...old, toolCallId: "new-sandbox-tool" };
    expect(await rig.execution.guard(next, rig.ctx, async () => undefined)).toBeUndefined();
    const newResult = await rig.definitions.get("counter_tool")!.execute(next.toolCallId, {}, undefined, undefined, rig.ctx);
    expect(textOf(newResult)).toContain('config={"version":"new"}');
    expect(dispose).not.toHaveBeenCalled();
    release();
    expect(await approval).toBeUndefined();
    const oldResult = await rig.definitions.get("counter_tool")!.execute(old.toolCallId, {}, undefined, undefined, rig.ctx);
    expect(textOf(oldResult)).toContain('config={"version":"old"}');
    await waitFor(() => dispose.mock.calls.length === 1);
  });

  it("shares update framing and result envelope decoding between both tool adapters", async () => {
    const rig = setup();
    const finalResult = { content: [{ type: "text", text: "final result" }], details: { source: "worker" }, isError: false };
    const execute = vi.spyOn(ExecutionController.prototype, "execute").mockImplementation(async input => {
      input.onOutput?.({ stream: "stderr", data: "{\"ignored\":true}\n" });
      input.onOutput?.({ stream: "stdout", data: "{\"type\":\"update\",\"value\":" });
      input.onOutput?.({ stream: "stdout", data: "1}\n\n{\"type\":\"update\",\"value\":2}\n" });
      return workerOutcome({ result: finalResult });
    });

    try {
      writeFileSync(join(rig.layout.workspace, "worker-update.txt"), "seed", "utf8");
      const builtinCall = { type: "tool_call" as const, toolName: "read", toolCallId: "updates-builtin", input: { path: "worker-update.txt" } };
      expect(await rig.execution.guard(builtinCall, rig.ctx, async () => undefined)).toBeUndefined();
      const builtinUpdates: unknown[] = [];
      const builtinResult = await rig.definitions.get("read")!.execute(
        builtinCall.toolCallId,
        builtinCall.input,
        undefined,
        update => { builtinUpdates.push(update); },
        rig.ctx,
      );

      writeFileSync(join(rig.layout.workspace, "update-tool.mjs"), "export async function execute() { return { content: [] }; }\n", "utf8");
      configureSandboxRules(rig, [sandboxTool("update_tool", "./update-tool.mjs")]);
      await rig.emit("session_start", rig.ctx, { type: "session_start", reason: "startup" });
      const sandboxCall = { type: "tool_call" as const, toolName: "update_tool", toolCallId: "updates-sandbox-tool", input: {} };
      expect(await rig.execution.guard(sandboxCall, rig.ctx, async () => undefined)).toBeUndefined();
      const sandboxUpdates: unknown[] = [];
      const sandboxResult = await rig.definitions.get("update_tool")!.execute(
        sandboxCall.toolCallId,
        sandboxCall.input,
        undefined,
        update => { sandboxUpdates.push(update); },
        rig.ctx,
      );

      expect(builtinUpdates).toEqual([{ type: "update", value: 1 }, { type: "update", value: 2 }]);
      expect(sandboxUpdates).toEqual(builtinUpdates);
      expect(builtinResult).toEqual(finalResult);
      expect(sandboxResult).toEqual(finalResult);
    } finally {
      execute.mockRestore();
    }
  });

  it("preserves the built-in and declared-tool failed-result acceptance difference", async () => {
    const rig = setup();
    const acceptedResult = { content: [{ type: "text", text: "failed result" }], isError: true };
    const unmarkedResult = { content: [{ type: "text", text: "unmarked" }], isError: false };
    const outcomes = [
      workerOutcome({ result: acceptedResult }, "failed"),
      workerOutcome({ result: unmarkedResult }, "failed"),
      workerOutcome({ result: unmarkedResult }, "failed"),
    ];
    const execute = vi.spyOn(ExecutionController.prototype, "execute").mockImplementation(async () => outcomes.shift()!);

    try {
      writeFileSync(join(rig.layout.workspace, "worker-failure.txt"), "seed", "utf8");
      const firstBuiltin = { type: "tool_call" as const, toolName: "read", toolCallId: "failed-builtin-marked", input: { path: "worker-failure.txt" } };
      expect(await rig.execution.guard(firstBuiltin, rig.ctx, async () => undefined)).toBeUndefined();
      expect(await rig.definitions.get("read")!.execute(firstBuiltin.toolCallId, firstBuiltin.input, undefined, undefined, rig.ctx)).toEqual(acceptedResult);

      const secondBuiltin = { ...firstBuiltin, toolCallId: "failed-builtin-unmarked" };
      expect(await rig.execution.guard(secondBuiltin, rig.ctx, async () => undefined)).toBeUndefined();
      await expect(rig.definitions.get("read")!.execute(secondBuiltin.toolCallId, secondBuiltin.input, undefined, undefined, rig.ctx))
        .rejects.toThrow("worker reported failure");

      writeFileSync(join(rig.layout.workspace, "unmarked-tool.mjs"), "export async function execute() { return { content: [] }; }\n", "utf8");
      configureSandboxRules(rig, [sandboxTool("unmarked_tool", "./unmarked-tool.mjs")]);
      await rig.emit("session_start", rig.ctx, { type: "session_start", reason: "startup" });
      const sandboxCall = { type: "tool_call" as const, toolName: "unmarked_tool", toolCallId: "failed-sandbox-unmarked", input: {} };
      expect(await rig.execution.guard(sandboxCall, rig.ctx, async () => undefined)).toBeUndefined();
      expect(await rig.definitions.get("unmarked_tool")!.execute(sandboxCall.toolCallId, sandboxCall.input, undefined, undefined, rig.ctx))
        .toEqual(unmarkedResult);
    } finally {
      execute.mockRestore();
    }
  });

  it("runs a declared tool in the sandbox worker and keeps its state across calls", async () => {
    const rig = setup();
    writeFileSync(join(rig.layout.workspace, "counter-tool.mjs"), COUNTER_TOOL, "utf8");
    configureSandboxRules(rig, [sandboxTool("counter_tool", "./counter-tool.mjs", { config: { maxLines: 200 } })]);
    await rig.emit("session_start", rig.ctx, { type: "session_start", reason: "startup" });

    const tool = rig.definitions.get("counter_tool");
    expect(tool).toBeDefined();
    const review = vi.fn(async (_input?: { readonly ask?: boolean }) => undefined);
    const first = { type: "tool_call" as const, toolName: "counter_tool", toolCallId: "counter-1", input: {} };
    expect(await rig.execution.guard(first, rig.ctx, review)).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(1);
    const firstResult = await tool!.execute("counter-1", {}, undefined, undefined, rig.ctx);
    expect(firstResult.isError).not.toBe(true);
    expect(textOf(firstResult)).toContain("persisted=1;memory=1");
    expect(textOf(firstResult)).toContain("config={\"maxLines\":200}");

    const second = { ...first, toolCallId: "counter-2" };
    expect(await rig.execution.guard(second, rig.ctx, review)).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(2);
    const secondResult = await tool!.execute("counter-2", {}, undefined, undefined, rig.ctx);
    expect(textOf(secondResult)).toContain("persisted=2;memory=1");
    expect(existsSync(join(rig.layout.workspace, ".pi", "sandbox-tools", "counter_tool", "count"))).toBe(true);
  }, 30_000);

  it("never registers an undeclared sandbox tool", async () => {
    const rig = setup();
    await rig.emit("session_start", rig.ctx, { type: "session_start", reason: "startup" });
    expect(rig.definitions.has("counter_tool")).toBe(false);
    const review = vi.fn(async () => undefined);
    const event = { type: "tool_call" as const, toolName: "counter_tool", toolCallId: "undeclared", input: {} };
    expect(await rig.execution.guard(event, rig.ctx, review)).toMatchObject({ block: true, reason: "Host check failed." });
    expect(review).not.toHaveBeenCalled();
  });

  it("returns a module error as an error result and keeps the session usable", async () => {
    const rig = setup();
    writeFileSync(join(rig.layout.workspace, "throw-tool.mjs"),
      "export async function execute() { throw new Error('sandbox tool exploded'); }\n", "utf8");
    configureSandboxRules(rig, [sandboxTool("thrower_tool", "./throw-tool.mjs")]);
    await rig.emit("session_start", rig.ctx, { type: "session_start", reason: "startup" });
    const tool = rig.definitions.get("thrower_tool")!;
    const event = { type: "tool_call" as const, toolName: "thrower_tool", toolCallId: "throw-1", input: {} };
    expect(await rig.execution.guard(event, rig.ctx, async () => undefined)).toBeUndefined();
    // The definition throws; the pi tool layer turns that into the call's error result.
    await expect(tool.execute("throw-1", {}, undefined, undefined, rig.ctx)).rejects.toThrow("sandbox tool exploded");

    // The next call still works: one failing tool never invalidates the session.
    const next = { type: "tool_call" as const, toolName: "read", toolCallId: "after-throw", input: { path: "." } };
    expect(await rig.execution.guard(next, rig.ctx, async () => undefined)).toBeUndefined();
  }, 30_000);

  it("retires a removed sandbox tool and revives it when the rule returns", async () => {
    const rig = setup();
    writeFileSync(join(rig.layout.workspace, "counter-tool.mjs"), COUNTER_TOOL, "utf8");
    const rule = [sandboxTool("counter_tool", "./counter-tool.mjs")];
    configureSandboxRules(rig, rule);
    await rig.emit("session_start", rig.ctx, { type: "session_start", reason: "startup" });
    const tool = rig.definitions.get("counter_tool")!;
    const first = { type: "tool_call" as const, toolName: "counter_tool", toolCallId: "live-1", input: {} };
    expect(await rig.execution.guard(first, rig.ctx, async () => undefined)).toBeUndefined();
    expect(textOf(await tool.execute("live-1", {}, undefined, undefined, rig.ctx))).toContain("persisted=1");

    // Removing the declaration leaves the pi tool registered (no unregister
    // API); the host retires it before the approval chain.
    configureSandboxRules(rig, []);
    rig.execution.configurationChanged("controlled-session");
    expect(rig.definitions.has("counter_tool")).toBe(true);
    const review = vi.fn(async () => undefined);
    const retired = { type: "tool_call" as const, toolName: "counter_tool", toolCallId: "retired-1", input: {} };
    expect(await rig.execution.guard(retired, rig.ctx, review)).toEqual({
      block: true,
      reason: "Sandbox denied: this call is outside the sandbox scope.",
      reasonCode: "SANDBOX_DENIED",
    });
    expect(review).not.toHaveBeenCalled();

    // Re-declaring the sandbox tool on the next configuration change revives it
    // without a restart; its state directory survived the retirement.
    configureSandboxRules(rig, rule);
    rig.execution.configurationChanged("controlled-session");
    const revived = { ...first, toolCallId: "revived-1" };
    expect(await rig.execution.guard(revived, rig.ctx, review)).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(1);
    expect(textOf(await tool.execute("revived-1", {}, undefined, undefined, rig.ctx))).toContain("persisted=2");
  }, 40_000);

  it("retires a removed sandbox tool on the full-access host path", async () => {
    const rig = setup("full-access");
    writeFileSync(join(rig.layout.workspace, "counter-tool.mjs"), COUNTER_TOOL, "utf8");
    const rule = [sandboxTool("counter_tool", "./counter-tool.mjs")];
    configureSandboxRules(rig, rule);
    await rig.emit("session_start", rig.ctx, { type: "session_start", reason: "startup" });
    const tool = rig.definitions.get("counter_tool")!;
    const live = { type: "tool_call" as const, toolName: "counter_tool", toolCallId: "live-full", input: {} };
    expect(await rig.execution.guard(live, rig.ctx, async () => undefined)).toBeUndefined();
    expect(textOf(await tool.execute("live-full", {}, undefined, undefined, rig.ctx))).toContain("persisted=1");

    configureSandboxRules(rig, []);
    rig.execution.configurationChanged("controlled-session");
    const review = vi.fn(async () => undefined);
    const retired = { type: "tool_call" as const, toolName: "counter_tool", toolCallId: "retired-full", input: {} };
    // full-access no longer reaches the host execute path for a retired tool.
    expect(await rig.execution.guard(retired, rig.ctx, review)).toEqual({
      block: true,
      reason: "Sandbox denied: this call is outside the sandbox scope.",
      reasonCode: "SANDBOX_DENIED",
    });
    expect(review).not.toHaveBeenCalled();
    expect(rig.definitions.has("counter_tool")).toBe(true);
  }, 30_000);

  it("retires the old name and registers a renamed sandbox tool", async () => {
    const rig = setup();
    writeFileSync(join(rig.layout.workspace, "counter-tool.mjs"), COUNTER_TOOL, "utf8");
    configureSandboxRules(rig, [sandboxTool("counter_tool", "./counter-tool.mjs")]);
    await rig.emit("session_start", rig.ctx, { type: "session_start", reason: "startup" });
    expect(rig.definitions.has("counter_tool")).toBe(true);

    configureSandboxRules(rig, [sandboxTool("counter_tool_v2", "./counter-tool.mjs")]);
    rig.execution.configurationChanged("controlled-session");
    const review = vi.fn(async () => undefined);
    const oldName = { type: "tool_call" as const, toolName: "counter_tool", toolCallId: "renamed-old", input: {} };
    expect(await rig.execution.guard(oldName, rig.ctx, review)).toEqual({
      block: true,
      reason: "Sandbox denied: this call is outside the sandbox scope.",
      reasonCode: "SANDBOX_DENIED",
    });
    expect(review).not.toHaveBeenCalled();

    // The rename registered a new definition during the same synchronization.
    expect(rig.definitions.has("counter_tool_v2")).toBe(true);
    const renamed = { type: "tool_call" as const, toolName: "counter_tool_v2", toolCallId: "renamed-new", input: {} };
    expect(await rig.execution.guard(renamed, rig.ctx, review)).toBeUndefined();
    expect(textOf(await rig.definitions.get("counter_tool_v2")!.execute("renamed-new", {}, undefined, undefined, rig.ctx)))
      .toContain("persisted=1");
  }, 30_000);

  it("keeps sandbox-tool-not-declared for a declared tool whose module disappeared", async () => {
    const rig = setup();
    const modulePath = join(rig.layout.workspace, "counter-tool.mjs");
    writeFileSync(modulePath, COUNTER_TOOL, "utf8");
    configureSandboxRules(rig, [sandboxTool("counter_tool", "./counter-tool.mjs")]);
    await rig.emit("session_start", rig.ctx, { type: "session_start", reason: "startup" });
    expect(rig.definitions.has("counter_tool")).toBe(true);

    // The rule still declares the tool, only the module is gone: this is a
    // resolution failure, not a retirement, so it keeps the declared-but-
    // unresolvable reason instead of sandbox-tool-retired.
    rmSync(modulePath);
    rig.execution.configurationChanged("controlled-session");
    const review = vi.fn(async () => undefined);
    const event = { type: "tool_call" as const, toolName: "counter_tool", toolCallId: "module-gone", input: {} };
    expect(await rig.execution.guard(event, rig.ctx, review)).toEqual({
      block: true,
      reason: "Sandbox denied: this call is outside the sandbox scope.",
      reasonCode: "SANDBOX_DENIED",
    });
    expect(review).not.toHaveBeenCalled();
  }, 30_000);

  it("keeps one session's live declaration when another session synchronizes", async () => {
    const rig = setup();
    writeFileSync(join(rig.layout.workspace, "counter-tool.mjs"), COUNTER_TOOL, "utf8");
    configureSandboxRules(rig, [sandboxTool("counter_tool", "./counter-tool.mjs")]);
    await rig.emit("session_start", rig.ctx, { type: "session_start", reason: "startup" });
    expect(rig.definitions.has("counter_tool")).toBe(true);

    // A second session with its own workspace, config owner and (empty) rule
    // table. The pi tool registry is process-wide, so its synchronization runs
    // against a name the first session still declares.
    const otherWorkspace = join(rig.layout.root, "workspace-two");
    const otherAgent = join(rig.layout.root, "agent-two");
    for (const directory of [otherWorkspace, otherAgent]) mkdirSync(directory, { recursive: true });
    const otherPaths = resolveConfigPaths({
      agentDir: otherAgent, cwd: otherWorkspace,
    });
    const otherOwner = createApprovalChainConfigOwner({ paths: otherPaths, cwd: otherWorkspace, projectTrusted: true });
    const otherSession = { cwd: otherWorkspace, isProjectTrusted: () => true,
      sessionManager: SessionManager.inMemory(otherWorkspace, { id: "second-session" }),
    } as unknown as ExtensionToolContext;
    rig.sessionOwners.set("second-session", otherOwner);
    await rig.emit("session_start", otherSession, { type: "session_start", reason: "startup" });

    // The first session's own snapshot still declares the tool, so its call
    // keeps working and still reaches review.
    const review = vi.fn(async () => undefined);
    const live = { type: "tool_call" as const, toolName: "counter_tool", toolCallId: "cross-live", input: {} };
    expect(await rig.execution.guard(live, rig.ctx, review)).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(1);
    expect(textOf(await rig.definitions.get("counter_tool")!.execute("cross-live", {}, undefined, undefined, rig.ctx)))
      .toContain("persisted=1");

    // The same registered name stays refused for the session whose declaration
    // set does not contain it.
    const foreign = { type: "tool_call" as const, toolName: "counter_tool", toolCallId: "cross-foreign", input: {} };
    expect(await rig.execution.guard(foreign, otherSession, review)).toEqual({
      block: true,
      reason: "Sandbox denied: this call is outside the sandbox scope.",
      reasonCode: "SANDBOX_DENIED",
    });
    expect(review).toHaveBeenCalledTimes(1);
    await rig.emit("session_shutdown", otherSession, { type: "session_shutdown", reason: "quit" });
  }, 40_000);

  it("keeps a plain allow re-declaration retired (fail-closed)", async () => {
    const rig = setup();
    writeFileSync(join(rig.layout.workspace, "counter-tool.mjs"), COUNTER_TOOL, "utf8");
    const declaration = sandboxTool("counter_tool", "./counter-tool.mjs");
    configureSandboxRules(rig, [declaration]);
    await rig.emit("session_start", rig.ctx, { type: "session_start", reason: "startup" });
    expect(rig.definitions.has("counter_tool")).toBe(true);

    const current = JSON.parse(readFileSync(rig.paths.globalConfigFile, "utf8")) as Record<string, unknown>;
    writeFileSync(rig.paths.globalConfigFile, JSON.stringify({ ...current, sandboxTools: [],
      policy: { tool: { counter_tool: "allow" } } }));
    rig.owner.reload();
    rig.execution.configurationChanged("controlled-session");
    const review = vi.fn(async () => undefined);
    const event = { type: "tool_call" as const, toolName: "counter_tool", toolCallId: "plain-allow", input: {} };
    expect(await rig.execution.guard(event, rig.ctx, review)).toEqual({
      block: true,
      reason: "Sandbox denied: this call is outside the sandbox scope.",
      reasonCode: "SANDBOX_DENIED",
    });
    expect(review).not.toHaveBeenCalled();

    // A policy allow cannot replace the hidden module declaration.
    configureSandboxRules(rig, [declaration]);
    rig.execution.configurationChanged("controlled-session");
    expect(await rig.execution.guard({ ...event, toolCallId: "plain-allow-revived" }, rig.ctx, review)).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("finishes a call whose module leaves an interval handle open and exits its worker", async () => {
    const rig = setup();
    // A module that leaves an event-loop handle open after returning. The
    // one-shot worker must still write its result and exit: the native runner
    // only returns the result when the worker process closes, so a linger would turn
    // a completed call into a 60 s execution-timeout.
    writeFileSync(join(rig.layout.workspace, "interval-tool.mjs"), `
      import { writeFile } from "node:fs/promises";
      import { join } from "node:path";
      setInterval(() => {}, 1000);
      export async function execute(args, ctx) {
        await writeFile(join(ctx.stateDirectory, "pid"), String(process.pid));
        return { content: [{ type: "text", text: "interval=ok" }] };
      }
    `, "utf8");
    configureSandboxRules(rig, [sandboxTool("interval_tool", "./interval-tool.mjs")]);
    await rig.emit("session_start", rig.ctx, { type: "session_start", reason: "startup" });
    const tool = rig.definitions.get("interval_tool")!;
    expect(tool).toBeDefined();
    const review = vi.fn(async (_input?: { readonly ask?: boolean }) => undefined);
    const first = { type: "tool_call" as const, toolName: "interval_tool", toolCallId: "interval-1", input: {} };
    expect(await rig.execution.guard(first, rig.ctx, review)).toBeUndefined();

    // (a) The call finishes promptly even though the module left a timer open.
    // The bound only has to be far below the 60 s deadline; native and worker
    // spawn time under parallel test load is orders of magnitude smaller.
    const startedAt = Date.now();
    const firstResult = await tool!.execute("interval-1", {}, undefined, undefined, rig.ctx);
    expect(textOf(firstResult)).toBe("interval=ok");
    expect(Date.now() - startedAt).toBeLessThan(5_000);

    // (c) The worker really exited: it recorded its pid, and that pid is gone.
    const pidFile = join(rig.layout.workspace, ".pi", "sandbox-tools", "interval_tool", "pid");
    let workerPid = 0;
    await waitFor(() => {
      if (!existsSync(pidFile)) return false;
      workerPid = Number(readFileSync(pidFile, "utf8"));
      return Number.isInteger(workerPid) && workerPid > 0;
    });
    expect(await waitForProcessGone(workerPid)).toBe(true);

    // (b) A second call still works: the on-disk state outlives the worker.
    const second = { ...first, toolCallId: "interval-2" };
    expect(await rig.execution.guard(second, rig.ctx, review)).toBeUndefined();
    expect(textOf(await tool!.execute("interval-2", {}, undefined, undefined, rig.ctx))).toBe("interval=ok");
  }, 90_000);

});
