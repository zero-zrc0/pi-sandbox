import { canonicalJson } from "#approve-chain/services/policy/project-rules/types";
import {
  createBashToolDefinition, createPowerShellToolDefinition, createReadToolDefinition,
  createWriteToolDefinition, createEditToolDefinition, createGrepToolDefinition,
  createFindToolDefinition, createLsToolDefinition, createMcpExtension, getAgentDir,
  type McpExtensionOptions,
  type ExtensionAPI, type ExtensionContext, type ToolCallEvent, type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { ApprovalChainConfigSnapshot } from "../../../config/owner";
import { sentenceFor, type ReasonCode } from "../../../approve-chain/contracts/decision-reasons";
import type { JsonObject } from "../../../json";
import type { ToolAccessFactsResult } from "../../../approve-chain/services/tool-analysis/tool-access/access-facts";
import { ExecutionController } from "../../execution/controller";
import { EgressService } from "../../services/egress/index";
import { createPiExecutionAdapter, type AnyToolDefinition, type PiExecutionAdapter } from "./execution-adapter";
import { selectExecutionEnvironment } from "../../execution/plan";
import { findSystemBubblewrap, resolveSystemBubblewrap } from "../../backend/linux/bwrap-selection.mjs";
import { createLinuxDirectBackend } from "../../backend/linux/direct";
import { createMacOSDirectBackend } from "../../backend/macos/index";
import { createWindowsDirectBackend } from "../../backend/windows/direct";
import { toRuntimeNetworkScope } from "../../execution/network-scope";
import { BUILTIN_TOOL_NAMES, type ExecutionRecord, type FilesystemGrantInput } from "../../execution/types";
import { EXECUTION_INSTALL_ROOT } from "../../install-root";
import type { SandboxRuntimeState } from "../../services/runtime/runtime-manager";
import type { ResolvedRuntimeFiles } from "../../services/runtime/runtime-store";
import { acquireRuntimeUseLease } from "../../services/runtime/runtime-installation";
import { ManagedMcpTransports } from "./mcp-transports";
import { resolveHostPathIdentity, findProtectedControlReadRoot, findProtectedControlRoot, isPathWithin, READABLE_CONTROL_DIRECTORY_NAMES } from "../../filesystem/path";
import { ensureSessionWorkspace } from "../../filesystem/session-workspace";
import { builtinToolPath, resolveTemporaryToolPath } from "../../tools/builtin-path";
import { collectSensitivePaths } from "../../filesystem/sensitive-paths";
import { linuxRuntimeFilesystem, macOSRuntimeFilesystem, windowsRuntimeFilesystem } from "../../filesystem/runtime-filesystem";
import type { ToolElevation, ToolElevationRequest } from "#approve-chain/contracts/elevation";
import type { ChainEffectiveBaseline, EffectiveBaselineRestriction } from "#approve-chain/contracts/execution-baseline";
import type { SandboxReviewInput } from "../../../host/review/call-review";
import type { SandboxBypassReviewInput } from "../../../host/review/sandbox-bypass-review";
import type { PreparedToolElevation } from "./tool-elevation";
import {
  createHostSandboxToolDefinition,
  type SandboxToolFailure,
  declaresSandboxTool,
  resolveSandboxToolSpecs,
  type SandboxToolSpec,
} from "../../tools/sandbox-tools";

type Block = { block: true; reason: string; reasonCode?: ReasonCode };
type HostExecutionApproval = { kind: "host-execution"; reason: string };
type ReviewOutcome = Block | HostExecutionApproval | undefined;
type Review = (input?: SandboxReviewInput) => Promise<ReviewOutcome>;
const factories = [createBashToolDefinition, createPowerShellToolDefinition, createReadToolDefinition,
  createWriteToolDefinition, createEditToolDefinition, createGrepToolDefinition,
  createFindToolDefinition, createLsToolDefinition];
const FILE_TOOL_NAMES = new Set(["read", "write", "edit", "grep", "find", "ls"]);
/** Shell tools whose elevation is Host-only: the approved command runs once on the host. */

function blockWithCode(code: ReasonCode): Block {
  return { block: true, reason: sentenceFor(code), reasonCode: code };
}

function renderReason(code: ReasonCode): string {
  return blockWithCode(code).reason;
}

/** Use Pi's own file parser when its installed package exposes the loader. */
function piMcpConfigLoader(agentDir: string): McpExtensionOptions["loadConfig"] {
  try {
    const moduleUrl = new URL("./extensions/mcp/config.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
    const module = createRequire(import.meta.url)(fileURLToPath(moduleUrl)) as {
      loadMcpConfig?: (input: { agentDir: string; cwd: string; projectTrusted: boolean }) => ReturnType<NonNullable<McpExtensionOptions["loadConfig"]>>;
    };
    if (typeof module.loadMcpConfig !== "function") return undefined;
    const load = module.loadMcpConfig;
    return ctx => load({ agentDir, cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
  } catch {
    // Other host packages may bundle their parser; the fallback checks the
    // source files did not change before invoking Pi's default loader.
    return undefined;
  }
}

export interface ExecutionAdmission {
  admitExecution(ctx: ExtensionToolContext): Promise<() => void>;
}

export interface ControlledExecutionOptions {
  readonly registrationPath?: string;
  readonly agentDir?: string;
  readonly snapshot: (ctx: ExtensionContext) => ApprovalChainConfigSnapshot;
  readonly controller?: (ctx: ExtensionContext, record: (record: ExecutionRecord) => void) => ExecutionController;
  readonly mcp?: Pick<ConstructorParameters<typeof ManagedMcpTransports>[0], "runConfigCommand"> & Pick<McpExtensionOptions, "loadConfig">;
  readonly runtime?: { state(): SandboxRuntimeState };
}

interface SessionExecution {
  readonly sessionId: string;
  readonly revision: string;
  readonly adapter: PiExecutionAdapter;
  readonly snapshot: ApprovalChainConfigSnapshot;
  readonly capability: { readonly backend: string; readonly available: boolean; readonly networkPolicy: "none" | "proxied" };
  refs: number;
  retired: boolean;
  closing?: Promise<void>;
}

interface ExecutionBinding {
  readonly execution: SessionExecution;
  definition?: AnyToolDefinition;
  readonly mcpRevision?: string;
  releaseMcp?: () => void;
  releaseAdmission?: () => void;
  sourceEntryId?: string;
  dispatched?: boolean;
  running?: boolean;
}

interface ManagedToolLifecycle {
  readonly cancelSession?: (sessionId: string) => Promise<void> | void;
}

/** Approval runs through Pi; controlled execution starts from Pi's execute parameters. */
export function createControlledExecution(options: ControlledExecutionOptions) {
  const disabledShell = process.platform === "win32" ? "bash" : "powershell";
  const egress = new EgressService();
  const sessions = new Map<string, SessionExecution>();
  const executions = new Set<SessionExecution>();
  const bindings = new Map<string, Map<string, ExecutionBinding>>();
  const drainWaiters = new Map<string, Set<() => void>>();
  const selectedFileTargets = new Map<string, Map<string, {
    readonly toolName: string;
    readonly requestedPath: string | undefined;
    readonly target: ReturnType<typeof fileTarget>;
  }>>();
  const pendingSessions = new Map<string, Promise<SessionExecution>>();
  const epochs = new Map<string, number>();
  const closedSessions = new Set<string>();
  const revisions = new Map<string, { readonly inputs: string; readonly revision: string }>();
  let nextRevision = 0;
  const owned = new Map<string, AnyToolDefinition>();
  const mcpToolNames = new Set<string>();
  let mcpRevisionSequence = 0;
  const hostExecutors = new Map<string, AnyToolDefinition>();
  const managedToolCancellers = new Map<string, NonNullable<ManagedToolLifecycle["cancelSession"]>>();
  const mcpCalls = new AsyncLocalStorage<{ attempted: boolean; revision?: string }>();
  const mcpChanges = new AsyncLocalStorage<{ revision: string; servers: ReturnType<ExtensionAPI["getMcpServers"]>;
    loadedConfig?: ReturnType<NonNullable<McpExtensionOptions["loadConfig"]>> }>();
  type McpConfig = ReturnType<NonNullable<McpExtensionOptions["loadConfig"]>>;
  type McpSnapshot = {
    readonly loaded?: McpConfig;
    readonly servers: ReturnType<ExtensionAPI["getMcpServers"]>;
  };
  const mcpSnapshots = new Map<string, McpSnapshot>();
  const pendingMcpSnapshots = new Map<string, McpSnapshot>();
  let mcpRefresh: Promise<void> = Promise.resolve();
  let mcpSessionStart: ((event: any, ctx: ExtensionContext) => unknown) | undefined;
  let mcpSessionShutdown: ((event: any, ctx: ExtensionContext) => unknown) | undefined;
  const mcpSchedules: { readonly ready?: Promise<void>; readonly finish: () => void }[] = [];
  const defaultExecution = new AsyncLocalStorage<import("../../execution/plan").PlanBaselineScope>();
  const agentDirectory = resolve(options.agentDir ?? getAgentDir());
  const mcpLoadConfig = options.mcp?.loadConfig ?? piMcpConfigLoader(agentDirectory);
  let api: ExtensionAPI;
  let admission: ExecutionAdmission | undefined;
  let activeContext: ExtensionContext | undefined;
  const runtimeState = () => options.runtime?.state() ?? { status: "disabled" as const };
  const readyRuntime = (): ResolvedRuntimeFiles | undefined => {
    const state = runtimeState();
    return state.status === "ready" ? state.runtime : undefined;
  };
  const unavailableReason = (): string => {
    const state = runtimeState();
    if (state.status === "unavailable") return state.reason;
    if (state.status === "preparing") return "sandbox runtime preparation is still in progress";
    if (state.status === "disabled") return "sandbox runtime is disabled";
    return "sandbox runtime is unavailable";
  };
  const revision = (snapshot: ApprovalChainConfigSnapshot, sessionId: string) => {
    const state = runtimeState();
    const inputs = canonicalJson({
      config: snapshot.config,
      invalid: snapshot.source === "invalid" || snapshot.projectConfigInvalid,
      sandboxRuntime: state,
    });
    const previous = revisions.get(sessionId);
    if (previous?.inputs === inputs) return previous.revision;
    const next = { inputs, revision: String(++nextRevision) };
    revisions.set(sessionId, next);
    return next.revision;
  };
  function sessionWorkspace(ctx: ExtensionContext): string {
    return ensureSessionWorkspace(agentDirectory, ctx.sessionManager.getSessionId());
  }
  const baselineFilesystem = (ctx: ExtensionContext, mode: ApprovalChainConfigSnapshot["config"]["mode"]): FilesystemGrantInput[] => {
    const workspace = sessionWorkspace(ctx);
    const readOnly = mode === "read-only";
    // Skills and agent state live in the readable control directories under
    // the user home; every mode can read them so skills stay usable.
    const readableControlRoots = READABLE_CONTROL_DIRECTORY_NAMES.map((name) => join(homedir(), name));
    return [{ path: ctx.cwd, access: "read", granularity: "directory" },
      { path: workspace, access: "read", granularity: "directory" },
      ...readableControlRoots.map((path) => ({ path, access: "read" as const, granularity: "directory" as const })),
      ...(readOnly ? [] : [{ path: workspace, access: "write" as const, granularity: "directory" as const }]),
      ...(readOnly ? [] : [{ path: ctx.cwd, access: "write" as const, granularity: "directory" as const }])];
  };
  /**
   * Filesystem grants from the shared `execution.filesystem` configuration.
   * They reach every controlled tool the same way: the built-in file tools and
   * both shells build their plan from this one baseline.
   */
  const configuredFilesystemGrants = (current: SessionExecution | ApprovalChainConfigSnapshot): FilesystemGrantInput[] => {
    const snapshotValue = "snapshot" in current ? current.snapshot : current;
    const configured = snapshotValue.config.execution.filesystem;
    if (configured === undefined) return [];
    return [
      ...configured.read.map(grant => ({ path: grant.path, access: "read" as const, granularity: grant.granularity })),
      ...configured.write.map(grant => ({ path: grant.path, access: "write" as const, granularity: grant.granularity })),
    ];
  };
  /**
   * The one baseline every controlled tool builds its plan from: the mode's
   * host-owned reach plus the shared `execution.filesystem` grants, and the
   * configured `execution.network` policy.
   */
  const sessionBaseline = (ctx: ExtensionContext, mode: ApprovalChainConfigSnapshot["config"]["mode"], current = snapshot(ctx)): import("../../execution/plan").PlanBaselineScope => {
    return {
      filesystem: [...baselineFilesystem(ctx, mode), ...configuredFilesystemGrants(current)],
      network: current.config.execution.network === undefined
        ? { kind: "none" }
        : toRuntimeNetworkScope(current.config.execution.network),
    };
  };
  const environment = () => {
    const selected = selectExecutionEnvironment(process.env as Record<string, string>);
    if (process.platform === "win32") return { ...selected, PI_CODING_AGENT_DIR: resolve(getAgentDir()) };
    const { PI_CODING_AGENT_DIR: _agentDir, LOCALAPPDATA: _localAppData, ...other } = selected;
    return other;
  };
  const executionEnvironment = (ctx: ExtensionContext, current = snapshot(ctx)) => {
    const config = current.config;
    if (config.mode === "full-access" || !config.experimental.sandboxEnabled) return environment();
    const workspace = sessionWorkspace(ctx);
    const temporary = join(workspace, "tmp");
    return { ...environment(), PI_SANDBOX_WORK_DIR: workspace, TEMP: temporary, TMP: temporary, TMPDIR: temporary };
  };
  const snapshot = (ctx: ExtensionContext) => options.snapshot(ctx);

  /**
   * Preserve the model input while mapping temporary-variable paths for policy and execution.
   */
  function mapTemporaryFilePath(event: ToolCallEvent, ctx: ExtensionContext, current: ApprovalChainConfigSnapshot): Record<string, unknown> {
    const input = event.input as Record<string, unknown>;
    if (!FILE_TOOL_NAMES.has(event.toolName) || current.config.mode === "full-access") return input;
    const path = input.path;
    if (typeof path !== "string") return input;
    const host = environment();
    const temporaryRoot = current.config.experimental.sandboxEnabled
      ? executionEnvironment(ctx, current).TMPDIR
      : host.TMPDIR;
    const mapped = resolveTemporaryToolPath(path, host, temporaryRoot);
    return mapped === undefined ? input : { ...input, path: mapped };
  }
  const mcp = new ManagedMcpTransports({
    revision: () => {
      if (!activeContext) throw new Error("MCP session is unavailable");
      const current = snapshot(activeContext);
      const id = activeContext.sessionManager.getSessionId();
      return `${id}:${revision(current, id)}:${mcpRevisionSequence}`;
    },
    ...options.mcp,
    onRequest: () => { const call = mcpCalls.getStore(); if (call) call.attempted = true; },
    allowRetired: revision => mcpCalls.getStore()?.revision === revision || mcpChanges.getStore()?.revision === revision,
    boundRevision: () => mcpCalls.getStore()?.revision ?? mcpChanges.getStore()?.revision,
  });

  function prepareMcpConfiguration(ctx: ExtensionContext, refresh: boolean) {
    const id = ctx.sessionManager.getSessionId();
    const previous = mcpSnapshots.get(id);
    const candidate = !refresh && previous !== undefined ? previous
      : readMcpConfiguration(ctx, pendingMcpSnapshots.get(id) ?? previous);
    if (refresh) pendingMcpSnapshots.set(id, candidate);
    if (candidate.loaded === undefined) return undefined;
    const names = [...new Set([...candidate.loaded.servers, ...candidate.servers].map(server => server.name))]
      .sort((left, right) => right.length - left.length || left.localeCompare(right));
    return { names, commit: () => {
      mcpSnapshots.set(id, candidate);
      if (pendingMcpSnapshots.get(id) === candidate) pendingMcpSnapshots.delete(id);
    } };
  }

  function readMcpConfiguration(ctx: ExtensionContext, previous: McpSnapshot | undefined): McpSnapshot {
    const read = mcpLoadConfig?.(ctx);
    const servers = structuredClone(api.getMcpServers());
    if (read === undefined) return { servers };
    if (read.errors.length === 0 || previous?.loaded === undefined) return { servers, loaded: structuredClone(read) };

    // Pi reports rejected entries with the source path. Preserve the previous
    // entries for those sources while adopting valid edits to the other file.
    const invalid = (path: string | undefined): boolean =>
      path !== undefined && read.errors.some(error => error.startsWith(`${path}:`));
    const invalidEntry = (entry: McpConfig["servers"][number]) =>
      invalid(entry.source) || invalid(entry.override);
    const combined = new Map(previous.loaded.servers.filter(invalidEntry).map(entry => [entry.name, entry]));
    for (const entry of read.servers) if (!invalidEntry(entry)) combined.set(entry.name, entry);
    const names = new Set<string>();
    for (const entry of combined.values()) {
      const namespace = entry.name.replace(/-/g, "_");
      if (names.has(namespace)) return { servers, loaded: { ...previous.loaded, errors: read.errors } };
      names.add(namespace);
    }
    const autoEnable = invalid(join(agentDirectory, "mcp.json")) || invalid(read.projectConfig)
      ? previous.loaded.autoEnableCodemode : read.autoEnableCodemode;
    return { servers, loaded: structuredClone({ ...read, servers: [...combined.values()],
      ...(autoEnable === undefined ? {} : { autoEnableCodemode: autoEnable }) }) };
  }

  function cancelManagedSession(id: string): Promise<void> {
    return Promise.all([...managedToolCancellers.values()].map(cancel => cancel(id))).then(() => undefined);
  }

  function closeRetired(execution: SessionExecution): void {
    if (!execution.retired || execution.refs !== 0 || execution.closing !== undefined) return;
    execution.closing = execution.adapter.dispose().finally(() => { executions.delete(execution); });
    void execution.closing.catch(() => undefined);
  }

  function retireExecution(execution: SessionExecution | undefined): void {
    if (execution === undefined) return;
    execution.retired = true;
    closeRetired(execution);
  }

  function bindCall(sessionId: string, toolCallId: string, execution: SessionExecution, sourceEntryId?: string, toolName?: string): void {
    let calls = bindings.get(sessionId);
    if (calls === undefined) { calls = new Map(); bindings.set(sessionId, calls); }
    const existing = calls.get(toolCallId);
    if (existing !== undefined) {
      if (existing.execution !== execution) throw new Error("tool call belongs to another execution snapshot");
      if (toolName !== undefined && existing.definition !== undefined && existing.definition.name !== toolName) {
        throw new Error("tool call belongs to another tool");
      }
      if (sourceEntryId !== undefined) existing.sourceEntryId = sourceEntryId;
      return;
    }
    execution.refs += 1;
    const definition = toolName === undefined ? undefined : owned.get(toolName);
    const mcpRevision = toolName !== undefined && mcpToolNames.has(toolName)
      ? `${sessionId}:${execution.revision}:${mcpRevisionSequence}` : undefined;
    const releaseMcp = mcpRevision === undefined ? undefined : mcp.retainRevision(mcpRevision);
    calls.set(toolCallId, { execution, ...(definition === undefined ? {} : { definition }),
      ...(mcpRevision === undefined ? {} : { mcpRevision }),
      ...(releaseMcp === undefined ? {} : { releaseMcp }),
      ...(sourceEntryId === undefined ? {} : { sourceEntryId }) });
  }

  function releaseCall(sessionId: string, toolCallId: string): void {
    const selected = selectedFileTargets.get(sessionId);
    selected?.delete(toolCallId);
    if (selected?.size === 0) selectedFileTargets.delete(sessionId);
    const calls = bindings.get(sessionId);
    const binding = calls?.get(toolCallId);
    if (binding === undefined) return;
    calls!.delete(toolCallId);
    if (calls!.size === 0) {
      bindings.delete(sessionId);
      const waiters = drainWaiters.get(sessionId);
      drainWaiters.delete(sessionId);
      for (const finish of waiters ?? []) finish();
    }
    binding.releaseMcp?.();
    binding.execution.refs -= 1;
    closeRetired(binding.execution);
    binding.releaseAdmission?.();
  }

  function releaseCalls(sessionId: string, sourceEntryId?: string): void {
    const calls = bindings.get(sessionId);
    if (calls === undefined) return;
    for (const [toolCallId, binding] of calls) {
      if (!binding.running && (sourceEntryId === undefined || binding.sourceEntryId === sourceEntryId)) releaseCall(sessionId, toolCallId);
    }
  }

  async function waitForMcpRefresh(signal: AbortSignal | undefined, revision?: string): Promise<boolean> {
    if (signal?.aborted) return false;
    const refresh = mcpRefresh;
    const ready = (async () => { await mcp.waitForRetired(revision); await refresh; return true; })();
    if (signal === undefined) return ready;
    let onAbort!: () => void;
    const cancelled = new Promise<false>(resolve => {
      onAbort = () => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([ready, cancelled]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  function owns(name: string): boolean {
    const definition = owned.get(name);
    if (definition?.exposure === "hidden") return false;
    return isCurrentOwnedDefinition(name, definition);
  }

  function isCurrentOwnedDefinition(
    name: string,
    definition = owned.get(name),
  ): boolean {
    const visible = api.getAllTools().filter(tool => tool.name === name);
    const path = visible[0]?.sourceInfo?.path;
    const expected = options.registrationPath ?? fileURLToPath(new URL("../../../index.ts", import.meta.url));
    const normalize = (value: string) => process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value);
    return definition !== undefined && visible.length === 1 && visible[0]!.parameters === definition.parameters &&
      typeof path === "string" && normalize(path) === normalize(expected);
  }

  async function createSessionExecution(ctx: ExtensionContext): Promise<SessionExecution> {
    activeContext = ctx;
    const id = ctx.sessionManager.getSessionId();
    const epoch = epochs.get(id) ?? 0;
    const current = snapshot(ctx);
    if (current.config.mode !== "full-access" && current.config.experimental.sandboxEnabled) sessionWorkspace(ctx);
    const key = revision(current, id);
    const previous = sessions.get(id);
    if (previous?.revision === key) return previous;
    retireExecution(previous);
    await mcp.synchronize();
    if (closedSessions.has(id) || epoch !== (epochs.get(id) ?? 0)) throw new Error("session-disposed: execution session changed during preparation");
    if (key !== revision(snapshot(ctx), id)) return createSessionExecution(ctx);
    const record = (record: ExecutionRecord) => api.appendEntry("permission:execution", {
      sessionId: id,
      executionMode: "sandbox",
      ...record,
    });
    const runtime = current.config.experimental.sandboxEnabled ? readyRuntime() : undefined;
    const runtimeStorageRoot = runtime?.storageRoot;
    // The macOS runtime is the system sandbox-exec: it has no storage root,
    // no use lease and no runtime directory to pass or protect.
    const macOSSystemRuntime = runtime?.manifest.platform === "darwin";
    const backendId = runtime?.manifest.backendId ?? "unsupported-platform";
    const currentEnvironment = environment();
    const hostCwd = resolve(process.env.TEMP ?? process.env.TMPDIR ?? "/tmp");
    const selectedBubblewrap = runtime?.linuxProbe?.bubblewrap;
    const selectedSystemPath = selectedBubblewrap?.kind === "system" ? selectedBubblewrap.path : undefined;
    const systemBubblewrapPath = process.platform !== "linux" || runtime === undefined ? undefined
      : selectedSystemPath !== undefined ? resolveSystemBubblewrap(selectedSystemPath, ctx.cwd)
        : selectedBubblewrap?.kind === "bundled" ? undefined : findSystemBubblewrap(currentEnvironment.PATH, ctx.cwd);
    const invalidSelectedSystem = selectedSystemPath !== undefined && systemBubblewrapPath !== selectedSystemPath;
    const hostEnvironment = {
      ...currentEnvironment,
      PI_MXC_AGENT_DIR: agentDirectory,
      PI_SANDBOX_WORKSPACE_ROOT: resolve(ctx.cwd),
      ...(process.env.LOCALAPPDATA ? { LOCALAPPDATA: process.env.LOCALAPPDATA } : {}),
      ...(runtime === undefined || macOSSystemRuntime ? {} : {
        PI_SANDBOX_RUNTIME_DIR: runtime.directory,
        PI_SANDBOX_RUNTIME_ROOT: runtimeStorageRoot!,
      }),
      ...(systemBubblewrapPath === undefined ? {} : { PI_SANDBOX_SYSTEM_BWRAP_PATH: systemBubblewrapPath }),
    };
    const directBackend = runtime === undefined ? undefined
      : process.platform === "win32" ? createWindowsDirectBackend({
        runtime,
        installRoot: EXECUTION_INSTALL_ROOT,
        hostCwd,
        hostEnvironment,
      })
        : process.platform === "linux" && !invalidSelectedSystem ? createLinuxDirectBackend({
          runtime,
          installRoot: EXECUTION_INSTALL_ROOT,
          hostCwd,
          hostEnvironment,
          ...(systemBubblewrapPath === undefined ? {} : { systemBubblewrapPath }),
        })
          : process.platform === "darwin" ? createMacOSDirectBackend({
            installRoot: EXECUTION_INSTALL_ROOT,
            hostEnvironment,
          })
            : undefined;
    const controller = options.controller?.(ctx, record) ?? new ExecutionController({
      ...(!runtime || directBackend === undefined ? { unavailableReason: current.config.experimental.sandboxEnabled
        ? runtime === undefined ? unavailableReason() : `native sandbox backend is unavailable on ${process.platform}`
        : "the Sandbox total switch is off" } : {}),
      ...(directBackend === undefined ? {} : { directBackend }),
      ...(runtime === undefined || macOSSystemRuntime ? {} : {
        runtimeUseLease: () => acquireRuntimeUseLease({
          storageRoot: runtime.storageRoot,
          platform: runtime.manifest.platform,
          arch: runtime.manifest.arch,
          version: runtime.manifest.version,
        }),
      }),
      onRecord: record,
      egress: {
        acquire: async request => {
          const acquired = await egress.acquireForPlan(request);
          if (!acquired) return null;
          if (process.platform !== "win32") return acquired.grant;
          try {
            const forwarder = await egress.openForwarder(acquired.grant);
            return { ...acquired.grant, proxyHost: forwarder.host, proxyPort: forwarder.port };
          } catch {
            egress.revoke(acquired.grant.leaseId);
            return null;
          }
        },
        revoke: leaseId => { egress.revoke(leaseId); },
      },
    });
    const sandboxTools = resolveSandboxToolSpecs(current, ctx.cwd);
    const adapter = createPiExecutionAdapter({ controller, renderReason,
      cwd: ctx.cwd,
      sandboxTools: sandboxTools.specs,
      plan: {
        mode: current.config.mode, configRevision: key,
        backendId,
        metadataRead: process.platform === "darwin" ? "all" : "none",
        protectedPaths: [EXECUTION_INSTALL_ROOT,
          ...(runtime === undefined || macOSSystemRuntime ? [] : [runtimeStorageRoot!, runtime.directory]),
          ...(systemBubblewrapPath === undefined ? [] : [systemBubblewrapPath])],
        protectedFilePaths: [process.execPath,
          ...(existsSync(current.paths.globalConfigFile) ? [current.paths.globalConfigFile] : []),
          ...(current.projectConfig === undefined ? [] : [current.paths.projectConfigFile])],
        readSensitivePaths: () => collectSensitivePaths({ agentDirectory, cwd: ctx.cwd,
          denyPaths: current.config.execution.denyPaths }),
        ...(process.platform === "win32" ? { runtimeFilesystem: (operation: import("../../execution/types").ExecutionOperation) =>
          windowsRuntimeFilesystem({ cwd: ctx.cwd, installRoot: EXECUTION_INSTALL_ROOT,
            operation, environment: executionEnvironment(ctx, current), agentDirectory: resolve(getAgentDir()) }) } : process.platform === "linux" ? {
          runtimeFilesystem: (operation: import("../../execution/types").ExecutionOperation) =>
            linuxRuntimeFilesystem({ installRoot: EXECUTION_INSTALL_ROOT, operation }),
        } : process.platform === "darwin" ? { runtimeFilesystem: () => macOSRuntimeFilesystem(EXECUTION_INSTALL_ROOT) } : {}),
        baseline: sessionBaseline(ctx, current.config.mode, current),
        oneCallDefault: () => defaultExecution.getStore(),
        networkCeiling: current.config.execution.network === undefined ? { kind: "none" } : toRuntimeNetworkScope(current.config.execution.network),
        readConfigRevision: () => key,
        readEnvironment: context => executionEnvironment(context, current),
      },
    });
    const created: SessionExecution = {
      sessionId: id, revision: key, adapter, snapshot: current, refs: 0, retired: false,
      capability: { backend: runtime?.manifest.backendId ?? "unsupported-platform", available: runtime !== undefined, networkPolicy: "none" },
    };
    executions.add(created);
    sessions.set(id, created);
    synchronizeSandboxTools(sandboxTools, ctx);
    return created;
  }

  /**
   * pi tool definitions registered per sandbox tool name. The registry is
   * process-wide and never pruned: whichever session synchronizes last decides
   * the definition metadata. Retirement is derived from the calling session's
   * rule table instead of this map, so entries may outlive their declaration.
   */
  const registeredSandboxTools = new Map<string, SandboxToolSpec>();

  function sameSandboxSpec(left: SandboxToolSpec, right: SandboxToolSpec): boolean {
    return left.modulePath === right.modulePath &&
      left.stateDirectory === right.stateDirectory &&
      left.description === right.description &&
      JSON.stringify(left.parameters) === JSON.stringify(right.parameters) &&
      JSON.stringify(left.config ?? null) === JSON.stringify(right.config ?? null);
  }

  /**
   * Expose one pi tool per declared sandbox tool (design §6.1). Metadata comes
   * from the declaration; execution paths resolve the module by path.
   *
   * The host offers no unregister call, so a rule that disappears leaves its
   * definition visible to the model. The gate derives retirement from the live
   * rule table (`declaresSandboxTool`) instead of remembering names here: a
   * name declines only for the session whose own rule table stopped declaring
   * it, and a declaration that still exists but cannot resolve is not retired,
   * so its own `sandbox-tool-not-declared` reason stays reachable.
   */
  function synchronizeSandboxTools(result: ReturnType<typeof resolveSandboxToolSpecs>, ctx: ExtensionContext): void {
    const sessionId = ctx.sessionManager.getSessionId();
    for (const diagnostic of result.diagnostics) {
      try {
        api.appendEntry("permission:sandbox-tool", { kind: "sandbox-tool-diagnostic", sessionId, ...diagnostic });
      } catch {
        // Diagnostics are advisory.
      }
    }
    for (const spec of result.specs) {
      const previous = registeredSandboxTools.get(spec.name);
      if (previous !== undefined && sameSandboxSpec(previous, spec)) continue;
      registeredSandboxTools.set(spec.name, spec);
      register(createHostSandboxToolDefinition(spec, {
        isDeclared: (callContext) => {
          const toolContext = callContext as ExtensionToolContext | undefined;
          const live = toolContext?.sessionManager === undefined
            ? sessions.get(sessionId)?.snapshot
            : snapshot(toolContext);
          return live !== undefined && declaresSandboxTool(live, spec.name);
        },
        onFailure: (failure: SandboxToolFailure, callContext) => {
          const toolContext = callContext as ExtensionToolContext | undefined;
          const failedSessionId = toolContext?.sessionManager?.getSessionId() ?? sessionId;
          try {
            api.appendEntry("permission:sandbox-tool", {
              kind: "sandbox-tool-error",
              sessionId: failedSessionId,
              toolName: spec.name,
              code: failure.code,
              detail: failure.detail,
            });
          } catch {
            // Audit is advisory; the fixed error result still reaches the caller.
          }
          return renderReason(failure.code);
        },
      }), true);
      try {
        api.appendEntry("permission:sandbox-tool", {
          kind: "sandbox-tool-registered",
          sessionId,
          toolName: spec.name,
          scope: spec.scope,
          modulePath: spec.modulePath,
          stateDirectory: spec.stateDirectory,
        });
      } catch {
        // Registration itself already happened.
      }
    }
  }

  function session(ctx: ExtensionContext): Promise<SessionExecution> {
    const id = ctx.sessionManager.getSessionId();
    if (closedSessions.has(id)) return Promise.reject(new Error("session-disposed"));
    const pending = pendingSessions.get(id);
    if (pending) return pending.then(() => session(ctx));
    const creating = createSessionExecution(ctx);
    pendingSessions.set(id, creating);
    void creating.finally(() => {
      if (pendingSessions.get(id) === creating) pendingSessions.delete(id);
    }).catch(() => undefined);
    return creating;
  }

  async function beginToolExecution(ctx: ExtensionToolContext, toolCallId: string, name: string): Promise<ExecutionBinding> {
    const id = ctx.sessionManager.getSessionId();
    let binding = bindings.get(id)?.get(toolCallId);
    if (binding === undefined) {
      const releaseAdmission = await admission?.admitExecution(ctx);
      try {
        const current = await session(ctx);
        if (!owns(name)) throw new Error("sandbox-unmanaged-tool: tool registration was replaced");
        if (bindings.get(id)?.has(toolCallId)) throw new Error("tool execution is already bound");
        bindCall(id, toolCallId, current, undefined, name);
        binding = bindings.get(id)!.get(toolCallId)!;
        if (releaseAdmission !== undefined) binding.releaseAdmission = releaseAdmission;
      } catch (error) {
        releaseAdmission?.();
        throw error;
      }
    }
    if (binding.running) throw new Error("tool execution is already running");
    binding.running = true;
    return binding;
  }

  function register(definition: AnyToolDefinition, builtin: boolean, lifecycle?: ManagedToolLifecycle) {
    const original = definition;
    if (lifecycle === undefined) hostExecutors.set(definition.name, original);
    if (lifecycle?.cancelSession) managedToolCancellers.set(definition.name, lifecycle.cancelSession);
    const fullAccessBuiltin = builtin ? {
      ...definition,
      execute: async (...args: Parameters<AnyToolDefinition["execute"]>) => {
        const [toolCallId, input, signal, onUpdate, ctx] = args;
        const executionInput = selectedFileArguments(original.name, toolCallId, input, ctx);
        const record = recordIdentity(ctx.sessionManager.getSessionId(), toolCallId, original.name);
        try {
          const result = await original.execute.call(original, toolCallId, executionInput, signal, onUpdate, ctx);
          api.appendEntry("permission:execution", { ...record, executionMode: "host", started: true, impact: "known",
            state: result.isError ? "failed" : "completed", ...(result.isError ? { code: "execution-failed" } : {}) });
          return result;
        } catch (error) {
          api.appendEntry("permission:execution", { ...record, executionMode: "host", started: true, impact: "unknown", state: "failed", code: "execution-failed" });
          throw error;
        }
      },
    } : undefined;
    const controlled = builtin ? { ...definition, execute: async (...args: Parameters<AnyToolDefinition["execute"]>) => {
      const [toolCallId, input, signal, onUpdate, ctx] = args;
      const sessionId = ctx.sessionManager.getSessionId();
      const { execution: current } = await beginToolExecution(ctx, toolCallId, original.name);
      try {
        if (bindings.get(sessionId)?.get(toolCallId)?.definition === undefined && !owns(original.name)) {
          throw new Error("sandbox-unmanaged-tool: owned builtin registration was replaced");
        }
        const executionInput = selectedFileArguments(original.name, toolCallId, input, ctx);
        if (current.snapshot.config.mode === "full-access" || !current.snapshot.config.experimental.sandboxEnabled) {
          return await fullAccessBuiltin!.execute(toolCallId, executionInput, signal, onUpdate, ctx);
        }
        const target = current.adapter.definitions.find(tool => tool.name === original.name);
        if (!target) throw new Error("sandbox-unmanaged-tool: controlled builtin executor is unavailable");
        return await target.execute(toolCallId, executionInput, signal, onUpdate, ctx);
      } finally {
        releaseCall(sessionId, toolCallId);
      }
    } } : {
      ...definition,
      execute: async (...args: Parameters<AnyToolDefinition["execute"]>) => {
        const [toolCallId, input, signal, onUpdate, ctx] = args;
        const sessionId = ctx.sessionManager.getSessionId();
        const binding = await beginToolExecution(ctx, toolCallId, original.name);
        const pinned = binding?.execution;
        const record = recordIdentity(sessionId, toolCallId, original.name);
        const call = { attempted: false, ...(binding?.mcpRevision === undefined ? {} : { revision: binding.mcpRevision }) };
        const invoke = () => original.execute.call(original, toolCallId, input, signal, onUpdate, ctx);
        try {
          const result = lifecycle !== undefined ? await invoke() : await mcpCalls.run(call, invoke);
          api.appendEntry("permission:execution", { ...record,
            executionMode: lifecycle !== undefined && (pinned ?? sessions.get(sessionId))?.snapshot.config.mode !== "full-access" ? "sandbox" : "host",
            started: lifecycle !== undefined || call.attempted,
            impact: lifecycle !== undefined || call.attempted ? "known" : "none",
            state: result.isError ? "failed" : "completed",
            ...(result.isError ? { code: "execution-failed" } : {}) });
          return result;
        } catch (error) {
          api.appendEntry("permission:execution", { ...record,
            executionMode: lifecycle !== undefined ? "sandbox" : "host",
            started: lifecycle !== undefined ? "unknown" : call.attempted ? "unknown" : false,
            state: "failed", code: "execution-failed",
            impact: lifecycle !== undefined || call.attempted ? "unknown" : "none" });
          throw error;
        } finally {
          releaseCall(sessionId, toolCallId);
        }
      },
    };
    const registered = controlled;
    const exposed = builtin && definition.name === disabledShell ? {
      ...registered, exposure: "hidden" as const,
      execute: async () => { throw new Error(blockWithCode("HOST_EXECUTION_UNAVAILABLE").reason); },
    } : registered;
    owned.set(definition.name, exposed);
    api.registerTool(exposed);
  }

  function recordIdentity(sessionId: string, toolCallId: string, toolName: string) {
    return { sessionId, requestId: `${sessionId}:${toolCallId}`, toolCallId, toolName,
      generation: epochs.get(sessionId) ?? 0 };
  }

  function configurationChanged(id: string): Promise<void> {
    const previous = sessions.get(id);
    sessions.delete(id);
    retireExecution(previous);
    mcpRevisionSequence += 1;
    const ready = Promise.all([previous?.closing, mcp.synchronize()]).then(() => undefined);
    void ready.catch(() => undefined);
    return ready;
  }

  function fileTarget(name: string, args: Record<string, unknown>, ctx: ExtensionContext):
    { readonly path: string; readonly accesses: readonly ("read" | "write")[] } | null | undefined {
    if (!["read", "write", "edit", "grep", "find", "ls"].includes(name)) return undefined;
    const pathValue = args.path ?? ".";
    if (typeof pathValue !== "string") return null;
    let target: string | null;
    try {
      target = resolveHostPathIdentity(builtinToolPath(name as import("../../execution/types").BuiltinToolName, pathValue, ctx.cwd));
    } catch {
      return null;
    }
    if (target === null) return null;
    const accesses = name === "write" ? ["write"] as const
      : name === "edit" ? ["read", "write"] as const
        : ["read"] as const;
    return { path: target, accesses };
  }

  function temporaryToolPath(path: string, ctx: ExtensionContext, current: ApprovalChainConfigSnapshot): string | undefined {
    if (current.config.mode === "full-access") return undefined;
    const root = current.config.experimental.sandboxEnabled ? executionEnvironment(ctx, current).TMPDIR : environment().TMPDIR;
    return resolveTemporaryToolPath(path, environment(), root);
  }

  function selectFileTarget(event: ToolCallEvent, ctx: ExtensionContext, current: SessionExecution): ReturnType<typeof fileTarget> {
    const sessionId = ctx.sessionManager.getSessionId();
    if (!FILE_TOOL_NAMES.has(event.toolName) ||
        (bindings.get(sessionId)?.get(event.toolCallId)?.definition === undefined && !owns(event.toolName))) return undefined;
    let selected = selectedFileTargets.get(sessionId);
    if (selected === undefined) {
      selected = new Map();
      selectedFileTargets.set(sessionId, selected);
    }
    const requestedPath = typeof (event.input as Record<string, unknown>).path === "string"
      ? (event.input as Record<string, unknown>).path as string
      : undefined;
    const existing = selected.get(event.toolCallId);
    if (existing !== undefined) {
      const sanctionedPath = existing.requestedPath === undefined ? undefined
        : temporaryToolPath(existing.requestedPath, ctx, current.snapshot);
      if (existing.toolName !== event.toolName ||
          (existing.requestedPath !== requestedPath && (sanctionedPath === undefined || sanctionedPath !== requestedPath))) {
        throw new Error("selected file target no longer matches the call");
      }
      return existing.target;
    }
    if (selected.size >= 8192) throw new Error("selected file target capacity exceeded");
    const target = fileTarget(event.toolName, mapTemporaryFilePath(event, ctx, current.snapshot), ctx);
    selected.set(event.toolCallId, { toolName: event.toolName, requestedPath, target });
    return target;
  }

  function selectedFileArguments(name: string, toolCallId: string, args: unknown, ctx: ExtensionToolContext): unknown {
    const selected = selectedFileTargets.get(ctx.sessionManager.getSessionId())?.get(toolCallId);
    if (selected === undefined) return args;
    if (selected.toolName !== name || selected.target === null) {
      throw new Error("selected file target is unavailable for this call");
    }
    if (selected.target === undefined) return args;
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      throw new Error("selected file target requires object parameters");
    }
    return { ...args, path: selected.target.path };
  }

  /**
   * The protected root a call may not touch. Readable control directories are
   * exempt for reads; all other protected roots restrict the target's access.
   */
  function protectedElevationRoot(
    target: NonNullable<ReturnType<typeof fileTarget>>,
  ): string | null {
    return target.accesses.includes("write")
      ? findProtectedControlRoot(target.path)
      : findProtectedControlReadRoot(target.path);
  }

  function readOnlySessionWorkspaceWrite(
    target: NonNullable<ReturnType<typeof fileTarget>>,
    ctx: ExtensionContext,
    mode: ApprovalChainConfigSnapshot["config"]["mode"],
  ): boolean {
    if (mode !== "read-only" || !target.accesses.includes("write")) return false;
    const workspace = resolveHostPathIdentity(sessionWorkspace(ctx));
    return workspace !== null && isPathWithin(workspace, target.path);
  }

  function effectiveBaselineForCall(
    event: ToolCallEvent,
    ctx: ExtensionContext,
    hostExecutionRequest?: ToolElevationRequest,
  ): ChainEffectiveBaseline | undefined {
    const sessionId = ctx.sessionManager.getSessionId();
    const execution = bindings.get(sessionId)?.get(event.toolCallId)?.execution ?? sessions.get(sessionId);
    const current = execution?.snapshot ?? snapshot(ctx);
    if (current.config.mode === "full-access" || !current.config.experimental.sandboxEnabled ||
        (bindings.get(sessionId)?.get(event.toolCallId)?.definition === undefined && !owns(event.toolName))) {
      return undefined;
    }
    const tier = hostExecutionRequest?.elevation.tier;
    const baselineMode = tier === "default" ? "default" : current.config.mode;
    if (execution === undefined) return { filesystem: [] };
    const target = selectFileTarget(event, ctx, execution);
    const restrictions: EffectiveBaselineRestriction[] = [];
    if (target !== undefined && target !== null) {
      const protectedRoot = protectedElevationRoot(target);
      if (protectedRoot !== null) {
        for (const access of target.accesses) {
          restrictions.push({ path: protectedRoot, access, granularity: "directory", reasonCode: "SANDBOX_DENIED" });
        }
      }
      if (tier !== "host" && readOnlySessionWorkspaceWrite(target, ctx, baselineMode)) {
        const workspace = resolveHostPathIdentity(sessionWorkspace(ctx));
        if (workspace === null) return { filesystem: [] };
        restrictions.push({
          path: workspace,
          access: "write",
          granularity: "directory",
          reasonCode: "MODE_READ_ONLY_DENIED",
        });
      }
    }
    const filesystem: FilesystemGrantInput[] = [];
    const baseline = sessionBaseline(ctx, baselineMode, current);
    for (const grant of baseline.filesystem) {
      const path = resolveHostPathIdentity(grant.path);
      if (path === null) return restrictions.length === 0 ? { filesystem: [] } : { filesystem: [], restrictions };
      filesystem.push({ ...grant, path });
    }
    return { filesystem, network: baseline.network.kind, ...(restrictions.length ? { restrictions } : {}) };
  }

  /**
   * Validate one explicit elevation request.
   *
   * The model already chose the tool, its complete arguments and the tier. This
   * only proves the plugin can execute that tool, that no explicit rule refused
   * it, and that the target is not a sandbox-only protected path. It does not
   * judge whether the elevation is "needed", it does not infer a tier from the
   * target, and it applies no tool-specific tier restriction: the approval chain
   * decides the mode, the path rules and whether to ask.
   */
  function prepareElevationRequest(
    name: string,
    args: JsonObject,
    tier: ToolElevation["tier"],
    ctx: ExtensionToolContext,
    toolCallId?: string,
  ): PreparedToolElevation | Block {
    const current = (toolCallId === undefined ? undefined : bindings.get(ctx.sessionManager.getSessionId())?.get(toolCallId)?.execution.snapshot) ?? snapshot(ctx);
    if (current.config.mode === "full-access" || !current.config.experimental.sandboxEnabled) {
      return blockWithCode("MODE_ELEVATION_DENIED");
    }
    const pinned = toolCallId === undefined ? undefined : bindings.get(ctx.sessionManager.getSessionId())?.get(toolCallId)?.definition;
    if ((pinned?.name !== name && !owns(name)) || hostExecutors.get(name) === undefined) {
      return blockWithCode("HOST_EXECUTION_UNAVAILABLE");
    }
    const isShell = name === "bash" || name === "powershell";
    const target = isShell
      ? undefined
      : fileTarget(name, mapTemporaryFilePath({
        type: "tool_call",
        toolName: name,
        toolCallId: "request-tool-elevation",
        input: args,
      } as ToolCallEvent, ctx, current), ctx);
    if (!isShell && target === undefined) return blockWithCode("ORDINARY_HOST_FORBIDDEN");
    if (target === null) return blockWithCode("HOST_CHECK_FAILED");
    const actualArgs = (target === undefined ? args : { ...args, path: target.path }) as JsonObject;
    return {
      elevation: { tier },
      arguments: actualArgs,
      ...(typeof args.path === "string" && target !== undefined ? {
        selectedFileTarget: { requestedPath: args.path, resolvedPath: target.path },
      } : {}),
    };
  }

  return {
    renderReason,
    snapshotForCall(ctx: ExtensionContext, toolCallId: string): ApprovalChainConfigSnapshot {
      return bindings.get(ctx.sessionManager.getSessionId())?.get(toolCallId)?.execution.snapshot ?? snapshot(ctx);
    },
    sessionWorkspace(ctx: ExtensionContext): string { return sessionWorkspace(ctx); },
    async pinElevation(ctx: ExtensionToolContext, toolCallId: string, toolName?: string): Promise<void> {
      const execution = await session(ctx);
      bindCall(ctx.sessionManager.getSessionId(), toolCallId, execution, undefined, toolName);
      const binding = bindings.get(ctx.sessionManager.getSessionId())?.get(toolCallId);
      if (binding !== undefined) binding.running = true;
    },
    releaseElevation(ctx: ExtensionToolContext, toolCallId: string): void {
      releaseCall(ctx.sessionManager.getSessionId(), toolCallId);
    },
    prepareElevation(name: string, args: JsonObject, tier: ToolElevation["tier"], ctx: ExtensionToolContext, toolCallId?: string): PreparedToolElevation | Block {
      return prepareElevationRequest(name, args, tier, ctx, toolCallId);
    },
    validateElevation(name: string, originalArgs: JsonObject, args: JsonObject, elevation: ToolElevation, ctx: ExtensionToolContext, toolCallId?: string): boolean {
      const current = prepareElevationRequest(name, originalArgs, elevation.tier, ctx, toolCallId);
      const pinned = toolCallId === undefined ? undefined : bindings.get(ctx.sessionManager.getSessionId())?.get(toolCallId)?.definition;
      return !closedSessions.has(ctx.sessionManager.getSessionId()) && (pinned?.name === name || owns(name)) &&
        !("block" in current) &&
        ((name === "bash" || name === "powershell") || current.arguments.path === args.path);
    },
    /** True when `currentInput` differs from the model's recorded `originalInput` only by the sanctioned temporary-path rewrite. */
    sanctionedArgumentRewrite(name: string, originalInput: unknown, currentInput: unknown, ctx: ExtensionContext): boolean {
      if (!FILE_TOOL_NAMES.has(name)) return false;
      if (typeof originalInput !== "object" || originalInput === null || Array.isArray(originalInput)) return false;
      if (typeof currentInput !== "object" || currentInput === null || Array.isArray(currentInput)) return false;
      const before = (originalInput as Record<string, unknown>).path;
      const after = (currentInput as Record<string, unknown>).path;
      if (typeof before !== "string" || typeof after !== "string" || before === after) return false;
      const withoutPath = (value: Record<string, unknown>): JsonObject => {
        const rest: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value)) if (key !== "path") rest[key] = entry;
        return rest as JsonObject;
      };
      if (canonicalJson(withoutPath(originalInput as Record<string, unknown>)) !==
        canonicalJson(withoutPath(currentInput as Record<string, unknown>))) return false;
      return temporaryToolPath(before, ctx, snapshot(ctx)) === after;
    },
    async executeDefault(input: SandboxBypassReviewInput, signal: AbortSignal | undefined,
      onUpdate: Parameters<AnyToolDefinition["execute"]>[3], ctx: ExtensionToolContext) {
      const current = bindings.get(ctx.sessionManager.getSessionId())?.get(input.toolCallId)?.execution ?? await session(ctx);
      if (current.snapshot.config.mode === "full-access" || !current.snapshot.config.experimental.sandboxEnabled) {
        throw new Error("elevation:default-sandbox-unavailable");
      }
      const args = input.arguments;
      if (input.elevation.tier !== "default") throw new Error("elevation:default-scope-invalidated");
      const pinned = bindings.get(ctx.sessionManager.getSessionId())?.get(input.toolCallId)?.definition;
      if (pinned?.name !== input.targetToolName && !owns(input.targetToolName)) {
        throw new Error("elevation:default-scope-invalidated");
      }
      const targetDefinition = current.adapter.definitions.find(tool => tool.name === input.targetToolName);
      if (targetDefinition === undefined) throw new Error("elevation:controlled-executor-unavailable");
      return defaultExecution.run(sessionBaseline(ctx, "default", current.snapshot), () =>
        targetDefinition.execute(input.toolCallId, args, signal, onUpdate, ctx));
    },
    async disableRuntime(): Promise<void> {
      for (const [id, execution] of sessions) {
        sessions.delete(id);
        retireExecution(execution);
      }
    },
    configurationRevision(ctx: ExtensionContext): string {
      return revision(snapshot(ctx), ctx.sessionManager.getSessionId());
    },
    /**
     * C2 (approval-chain v4 §2, priority 60): the execution layer's own statement
     * of what it can confine. The chain turns this into a per-call sandbox
     * receipt and only then may let an opaque-but-clean command run unprompted.
     * Reporting it is not a permission: the chain still requires a clean parse,
     * no danger, no sensitive target, and the mode's configured `defaultPolicy`.
     */
    sandboxCapability(sessionId?: string, toolCallId?: string): {
      readonly backend: string;
      readonly available: boolean;
      readonly networkPolicy: "none" | "proxied";
      readonly planRevision?: string;
    } {
      const execution = sessionId === undefined ? undefined
        : (toolCallId === undefined ? undefined : bindings.get(sessionId)?.get(toolCallId)?.execution) ?? sessions.get(sessionId);
      return execution === undefined
        ? { backend: "unsupported-platform", available: false, networkPolicy: "none" }
        : { ...execution.capability, planRevision: execution.revision };
    },
    resolveHostTool(name: string, schema: AnyToolDefinition["parameters"]): AnyToolDefinition | undefined {
      const definition = hostExecutors.get(name);
      return definition?.parameters === schema && isCurrentOwnedDefinition(name)
        ? definition
        : undefined;
    },
    fileFacts(name: string, args: JsonObject, cwd: string): ToolAccessFactsResult | undefined {
      if (!owns(name) || !["read", "write", "edit", "grep", "find", "ls"].includes(name)) return undefined;
      const path = args.path ?? ".";
      if (typeof path !== "string") return undefined;
      const accesses = name === "write" ? ["write" as const] : name === "edit" ? ["read" as const, "write" as const] : ["read" as const];
      return { status: "verified", source: "builtin", complete: true, unknownEffects: [],
        accesses: accesses.map(access => ({ path, access, operation: access })) };
    },
    selectFileTargets(calls: import("#approve-chain/contracts").StepInput["calls"], ctx: ExtensionContext) {
      const sessionId = ctx.sessionManager.getSessionId();
      const current = calls.map(call => bindings.get(sessionId)?.get(call.toolCallId)?.execution).find(Boolean) ?? sessions.get(sessionId);
      if (current === undefined) throw new Error("sandbox session unavailable");
      const targets: Record<string, { requestedPath: string; resolvedPath: string }> = Object.create(null);
      for (const call of calls) {
        const event = { type: "tool_call", toolName: call.toolName, toolCallId: call.toolCallId, input: call.arguments } as ToolCallEvent;
        const target = selectFileTarget(event, ctx, current);
        if (target !== undefined && target !== null) {
          const requested = call.arguments.path;
          targets[call.toolCallId] = { requestedPath: typeof requested === "string" ? requested : ".", resolvedPath: target.path };
        }
      }
      return Object.freeze(targets);
    },
    registerManagedTool(definition: AnyToolDefinition, lifecycle?: ManagedToolLifecycle): void {
      hostExecutors.set(definition.name, definition);
      register(definition, false, lifecycle ?? {});
    },
    configurationChanged,
    beginMcpChange(deferred = false): void {
      if (deferred) {
        mcpSchedules.push({ finish: () => undefined });
        return;
      }
      let finish!: () => void;
      const ready = new Promise<void>(resolve => { finish = resolve; });
      mcpSchedules.push({ ready, finish });
    },
    prepareMcpConfiguration,
    async prepareTurn(ctx: ExtensionContext): Promise<void> {
      await mcpRefresh;
      await session(ctx);
    },
    refreshMcp(ctx: ExtensionContext): Promise<void> | undefined {
      if (mcpSessionStart === undefined || mcpSessionShutdown === undefined) return;
      try {
        const id = ctx.sessionManager.getSessionId();
        const readConfig = (path: string): string | undefined => {
          try { return readFileSync(path, "utf8"); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
            throw error;
          }
        };
        const paths = mcpLoadConfig === undefined
          ? [join(agentDirectory, "mcp.json"), ...(ctx.isProjectTrusted() ? [join(ctx.cwd, ".pi", "mcp.json")] : [])] : [];
        const files = paths.map(path => ({ path, content: readConfig(path) }));
        const installed = mcpSnapshots.get(id);
        const loadedConfig = installed?.loaded ?? mcpLoadConfig?.(ctx);
        const captured = { revision: `${id}:${revision(snapshot(ctx), id)}:${mcpRevisionSequence}`,
          servers: installed?.servers ?? structuredClone(api.getMcpServers()),
          ...(loadedConfig === undefined ? {} : { loadedConfig: structuredClone(loadedConfig) }) };
        const previous = mcpRefresh.catch(() => undefined);
        const drained = mcp.waitForRetired(captured.revision);
        const refresh = (async () => {
          await previous;
          await drained;
          if (files.some(file => readConfig(file.path) !== file.content)) {
            throw new Error("MCP configuration changed while the previous batch was finishing");
          }
          await mcpSessionShutdown?.({ type: "session_shutdown", reason: "reload" }, ctx);
          await mcpChanges.run(captured, () => mcpSessionStart?.({ type: "session_start", reason: "reload" }, ctx));
        })();
        mcpRefresh = refresh;
        void refresh.catch(() => undefined);
      } catch (error) {
        mcpRefresh = Promise.reject(error);
        void mcpRefresh.catch(() => undefined);
      }
      return mcpRefresh;
    },
    async drainSession(sessionId: string): Promise<void> {
      await pendingSessions.get(sessionId)?.catch(() => undefined);
      if ((bindings.get(sessionId)?.size ?? 0) === 0) return;
      await new Promise<void>(resolve => {
        let waiters = drainWaiters.get(sessionId);
        if (waiters === undefined) { waiters = new Set(); drainWaiters.set(sessionId, waiters); }
        waiters.add(resolve);
      });
    },
    bindBatch(event: ToolCallEvent, capture: import("#approve-chain/contracts").StepInput, ctx: ExtensionContext): void | (() => void) {
      const sessionId = ctx.sessionManager.getSessionId();
      const calls = bindings.get(sessionId);
      const execution = calls?.get(event.toolCallId)?.execution;
      if (execution === undefined || calls === undefined) return;
      const reserved = new Map<string, ExecutionBinding>();
      const release = () => {
        for (const [id, binding] of reserved) {
          if (bindings.get(sessionId)?.get(id) === binding && !binding.dispatched) releaseCall(sessionId, id);
        }
      };
      try {
        for (const call of capture.calls) {
          const existed = calls.has(call.toolCallId);
          bindCall(sessionId, call.toolCallId, execution, capture.sourceEntryId, call.toolName);
          if (!existed) reserved.set(call.toolCallId, calls.get(call.toolCallId)!);
        }
        return release;
      } catch (error) {
        release();
        throw error;
      }
    },
    invalidate(sessionId: string) {
      selectedFileTargets.delete(sessionId);
    },
    effectiveBaseline(
      event: ToolCallEvent,
      ctx: ExtensionContext,
      hostExecutionRequest?: ToolElevationRequest,
    ): ChainEffectiveBaseline | undefined {
      return effectiveBaselineForCall(event, ctx, hostExecutionRequest);
    },
    async guard(event: ToolCallEvent, ctx: ExtensionContext, review: Review): Promise<ReviewOutcome> {
      if (event.toolName === disabledShell) return blockWithCode("HOST_EXECUTION_UNAVAILABLE");
      const sessionId = ctx.sessionManager.getSessionId();
      const existing = bindings.get(sessionId)?.get(event.toolCallId);
      if (existing === undefined && mcpToolNames.has(event.toolName)) {
        while (mcpSchedules.length > 0) {
          const ready = mcpSchedules[0]!.ready;
          if (ready === undefined) break;
          if (ctx.signal?.aborted) return { block: true, reason: "Operation aborted" };
          if (ctx.signal === undefined) await ready;
          else {
            let cancel!: () => void;
            const aborted = new Promise<false>(resolve => {
              cancel = () => resolve(false);
              ctx.signal!.addEventListener("abort", cancel, { once: true });
            });
            try {
              if (!await Promise.race([ready.then(() => true), aborted])) return { block: true, reason: "Operation aborted" };
            } finally { ctx.signal.removeEventListener("abort", cancel); }
          }
        }
      }
      const current = existing?.execution ?? await session(ctx);
      bindCall(sessionId, event.toolCallId, current, undefined, event.toolName);
      const pinned = bindings.get(sessionId)?.get(event.toolCallId);
      if (pinned !== undefined) pinned.dispatched = true;
      let allowed = false;
      try {
        if (existing === undefined && mcpToolNames.has(event.toolName)) {
          const binding = bindings.get(sessionId)?.get(event.toolCallId);
          if (!await waitForMcpRefresh(ctx.signal, binding?.mcpRevision)) return { block: true, reason: "Operation aborted" };
          if (binding?.mcpRevision !== undefined) {
            binding.definition = owned.get(event.toolName);
          }
        }
        const selectedTarget = selectFileTarget(event, ctx, current);
        if (selectedTarget === null) return blockWithCode("HOST_CHECK_FAILED");
        const sandboxToolDeclared = declaresSandboxTool(current.snapshot, event.toolName);
        // Pi cannot unregister a tool definition. Keep a removed declaration
        // retired for this session while its policy decision still goes through
        // the approval chain for live declarations.
        if (registeredSandboxTools.has(event.toolName) && !sandboxToolDeclared) {
          return blockWithCode("SANDBOX_DENIED");
        }
        if (sandboxToolDeclared) {
          const specs = resolveSandboxToolSpecs(current.snapshot, ctx.cwd).specs;
          if (!specs.some((candidate) => candidate.name === event.toolName)) {
            return blockWithCode("SANDBOX_DENIED");
          }
        }
        const registeredTools = api.getAllTools();
        const registeredMatches = registeredTools.filter((tool) => tool.name === event.toolName);
        const retainedDefinition = existing?.definition;
        if (retainedDefinition === undefined && registeredMatches.length !== 1) return blockWithCode("HOST_CHECK_FAILED");
        const registeredTool = registeredMatches[0];
        if (retainedDefinition === undefined && registeredTool?.exposure === "hidden") return blockWithCode("SANDBOX_DENIED");
        if (retainedDefinition === undefined && owned.has(event.toolName) && !owns(event.toolName)) return blockWithCode("HOST_CHECK_FAILED");
        if (retainedDefinition === undefined && !owns(event.toolName)) {
          const answer = await review();
          if (answer !== undefined) {
            return "kind" in answer && answer.kind === "host-execution"
              ? blockWithCode("ORDINARY_HOST_FORBIDDEN")
              : answer;
          }
          if (ctx.signal?.aborted) return { block: true, reason: "Operation aborted" };
          allowed = true;
          return undefined;
        }
        const requestedPath = (event.input as Record<string, unknown>).path;
        const reviewInput = {
          ask: true,
          ...(typeof requestedPath === "string" && selectedTarget !== undefined && selectedTarget !== null
            ? { requestedPath, resolvedPath: selectedTarget.path }
            : {}),
        };
        const answer = await review(reviewInput);
        if (answer !== undefined) {
          return "kind" in answer && answer.kind === "host-execution"
            ? blockWithCode("ORDINARY_HOST_FORBIDDEN")
            : answer;
        }
        if (ctx.signal?.aborted) return { block: true, reason: "Operation aborted" };
        allowed = true;
        return undefined;
      } finally {
        if (!allowed) releaseCall(sessionId, event.toolCallId);
      }
    },
    install(pi: ExtensionAPI, gate?: ExecutionAdmission) {
      admission = gate;
      api = pi;
      for (const factory of factories) register(factory(process.cwd()), true);
      pi.on("session_start", async (_event, ctx) => { closedSessions.delete(ctx.sessionManager.getSessionId()); await session(ctx); });
      pi.on("tool_execution_end", (event, ctx) => {
        const sessionId = ctx.sessionManager.getSessionId();
        releaseCall(sessionId, event.toolCallId);
        const selected = selectedFileTargets.get(sessionId);
        selected?.delete(event.toolCallId);
        if (selected?.size === 0) selectedFileTargets.delete(sessionId);
      });
      pi.on("turn_end", (event, ctx) => releaseCalls(ctx.sessionManager.getSessionId(), event.messageEntryId));
      pi.on("agent_end", (_event, ctx) => releaseCalls(ctx.sessionManager.getSessionId()));
      pi.on("session_shutdown", async (_event, ctx) => {
        const id = ctx.sessionManager.getSessionId();
        const cancelling = cancelManagedSession(id);
        closedSessions.add(id);
        epochs.set(id, (epochs.get(id) ?? 0) + 1);
        selectedFileTargets.delete(id);
        releaseCalls(id);
        const previous = sessions.get(id); sessions.delete(id);
        retireExecution(previous);
        const closing = [...executions].filter(execution => execution.sessionId === id)
          .map(execution => execution.closing ?? execution.adapter.dispose());
        await Promise.all([cancelling, ...closing, pendingSessions.get(id)?.catch(() => undefined), mcp.close()]);
        egress.closeSession(id);
        revisions.delete(id);
        mcpSnapshots.delete(id);
        pendingMcpSnapshots.delete(id);
      });
      pi.on("session_before_switch", async (_event, ctx) => {
        await cancelManagedSession(ctx.sessionManager.getSessionId());
      });
      pi.on("session_before_fork", async (_event, ctx) => {
        await cancelManagedSession(ctx.sessionManager.getSessionId());
      });
      pi.on("mcp_servers_change", (_event, ctx) => {
        if (mcpSchedules[0] !== undefined && mcpSchedules[0].ready === undefined) return;
        return configurationChanged(ctx.sessionManager.getSessionId());
      });
      const mcpApi = Object.create(pi) as ExtensionAPI;
      mcpApi.registerTool = definition => { mcpToolNames.add(definition.name); register(definition, false); };
      mcpApi.getMcpServers = () => mcpChanges.getStore()?.servers ??
        (activeContext === undefined ? undefined : mcpSnapshots.get(activeContext.sessionManager.getSessionId())?.servers) ??
        pi.getMcpServers();
      const on = pi.on.bind(pi) as (event: string, handler: (event: any, ctx: ExtensionContext) => unknown) => () => void;
      mcpApi.on = ((event: string, handler: (event: any, ctx: ExtensionContext) => unknown) => {
        if (event === "session_start") mcpSessionStart = handler;
        if (event === "session_shutdown") mcpSessionShutdown = handler;
        if (event !== "mcp_servers_change") return on(event, handler);
        return on(event, (change, ctx) => {
          const schedule = mcpSchedules.shift();
          if (schedule !== undefined && schedule.ready === undefined) return;
          try {
            const id = ctx.sessionManager.getSessionId();
            const captured = {
              revision: `${id}:${revision(snapshot(ctx), id)}:${mcpRevisionSequence}`,
              servers: mcpSnapshots.get(id)?.servers ?? structuredClone(pi.getMcpServers()),
            };
            const previous = mcpRefresh.catch(() => undefined);
            const drained = mcp.waitForRetired(captured.revision);
            const refresh = (async () => {
              await previous;
              await drained;
              await mcpChanges.run(captured, () => handler(change, ctx));
            })();
            mcpRefresh = refresh;
            void refresh.catch(() => undefined);
            return refresh;
          } catch (error) {
            mcpRefresh = Promise.reject(error);
            void mcpRefresh.catch(() => undefined);
            throw error;
          } finally { schedule?.finish(); }
        });
      }) as ExtensionAPI["on"];
      const loadConfig = mcpLoadConfig;
      createMcpExtension({ createTransport: mcp.createTransport,
        ...(loadConfig === undefined ? {} : { loadConfig: (ctx: ExtensionContext) => mcpChanges.getStore()?.loadedConfig ??
            mcpSnapshots.get(ctx.sessionManager.getSessionId())?.loaded ?? loadConfig(ctx) }) })(mcpApi);
    },
  };
}
