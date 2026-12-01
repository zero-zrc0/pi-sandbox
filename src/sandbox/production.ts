import {
  createBashToolDefinition, createPowerShellToolDefinition, createReadToolDefinition,
  createWriteToolDefinition, createEditToolDefinition, createGrepToolDefinition,
  createFindToolDefinition, createLsToolDefinition, createMcpExtension, getAgentDir,
  type McpExtensionOptions,
  type ExtensionAPI, type ExtensionContext, type ToolCallEvent, type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "node:url";
import type { ApprovalChainConfigSnapshot } from "../config/owner";
import { getActiveAgentName } from "../approve-core/host/active-agent";
import { sentenceFor, type ReasonCode } from "../approve-core/reasons";
import { captureToolInvocationSeed, finalizeToolInvocation, type ToolInvocationFacts } from "../invocation";
import { jsonDigest, type JsonObject } from "../json";
import type { ToolAccessFactsResult } from "../approve-core/utils/tool-access/access-facts";
import { bindOwnedToolExecution, ToolInvocationBindingStore } from "./execution-binding";
import { ExecutionController } from "./lifecycle";
import { EgressService } from "./egress/index";
import { createPiExecutionAdapter, type AnyToolDefinition, type PiExecutionAdapter } from "./pi";
import { selectExecutionEnvironment } from "./plan";
import { findSystemBubblewrap, resolveSystemBubblewrap } from "./backend/linux/bwrap-selection.mjs";
import { createLinuxDirectBackend } from "./backend/linux/direct";
import { createMacOSDirectBackend } from "./backend/macos/direct";
import { createWindowsDirectBackend } from "./backend/windows/direct";
import { toRuntimeNetworkScope } from "./network-scope";
import { BUILTIN_TOOL_NAMES, type ExecutionRecord, type FilesystemGrantInput } from "./types";
import { EXECUTION_INSTALL_ROOT } from "./platform";
import type { SandboxRuntimeState } from "./runtime-manager";
import type { ResolvedRuntimeFiles } from "./runtime-store";
import { acquireRuntimeUseLease } from "./runtime-installation";
import { ManagedMcpTransports } from "./mcp";
import { resolveHostPathIdentity, findProtectedControlReadRoot, findProtectedControlRoot, isPathWithin, READABLE_CONTROL_DIRECTORY_NAMES } from "./path";
import { ensureSessionWorkspace } from "./session-workspace";
import { builtinToolPath, resolveTemporaryToolPath } from "./builtin-path";
import { collectSensitivePaths } from "./sensitive-paths";
import { linuxRuntimeFilesystem, macOSRuntimeFilesystem, windowsRuntimeFilesystem } from "./runtime-filesystem";
import type { ToolElevation } from "../elevation";
import type { ChainEffectiveBaseline, EffectiveBaselineRestriction } from "#approve-core/chain/facts";
import type { SandboxReviewInput } from "../approve-core/host/call-review";
import type { SandboxBypassReviewInput } from "../approve-core/host/sandbox-bypass-review";
import type { PreparedToolElevation } from "./bypass";
import {
  createHostSandboxToolDefinition,
  type SandboxToolFailure,
  declaresSandboxTool,
  resolveSandboxToolSpecs,
  type SandboxToolSpec,
} from "./sandbox-tools";

const OWNER = "pi-sandbox:controlled-execution";
const BINDING = "builtin-and-mcp:v1";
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

export interface ControlledExecutionOptions {
  readonly registrationPath?: string;
  readonly agentDir?: string;
  readonly snapshot: (ctx: ExtensionContext) => ApprovalChainConfigSnapshot;
  readonly controller?: (ctx: ExtensionContext, record: (record: ExecutionRecord) => void) => ExecutionController;
  readonly mcp?: Pick<ConstructorParameters<typeof ManagedMcpTransports>[0], "runConfigCommand"> & Pick<McpExtensionOptions, "loadConfig">;
  readonly runtime?: () => SandboxRuntimeState;
}

interface SessionExecution {
  readonly revision: string;
  readonly adapter: PiExecutionAdapter;
  readonly snapshot: ApprovalChainConfigSnapshot;
}

interface ManagedToolLifecycle {
  readonly cancelSession?: (sessionId: string) => Promise<void> | void;
}

/** One approval entry, followed by a one-shot binding at the actual owned execute. */
export function createControlledExecution(options: ControlledExecutionOptions) {
  const disabledShell = process.platform === "win32" ? "bash" : "powershell";
  const bindings = new ToolInvocationBindingStore();
  const egress = new EgressService();
  const sessions = new Map<string, SessionExecution>();
  const selectedFileTargets = new Map<string, Map<string, {
    readonly toolName: string;
    readonly argumentsDigest: string;
    readonly revision: string;
    readonly cwd: string;
    readonly target: ReturnType<typeof fileTarget>;
  }>>();
  const pendingSessions = new Map<string, Promise<SessionExecution>>();
  const epochs = new Map<string, number>();
  const closedSessions = new Set<string>();
  const retiring = new Map<string, Promise<void>>();
  const owned = new Map<string, AnyToolDefinition>();
  const hostExecutors = new Map<string, AnyToolDefinition>();
  const managedToolCancellers = new Map<string, NonNullable<ManagedToolLifecycle["cancelSession"]>>();
  const mcpCalls = new AsyncLocalStorage<{ attempted: boolean }>();
  const defaultCalls = new Map<string, import("./plan").PlanBaselineScope>();
  const agentDirectory = resolve(options.agentDir ?? getAgentDir());
  let api: ExtensionAPI;
  let activeContext: ExtensionContext | undefined;
  const runtimeState = () => options.runtime?.() ?? { status: "disabled" as const };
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
  const revision = (snapshot: ApprovalChainConfigSnapshot) => {
    const state = runtimeState();
    return jsonDigest({
      config: snapshot.config,
      invalid: snapshot.source === "invalid" || snapshot.projectConfigInvalid,
      sandboxRuntime: state.status === "ready" ? { status: state.status, version: state.runtime.manifest.version,
        directory: state.runtime.directory } : { status: state.status },
    });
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
  const sessionBaseline = (ctx: ExtensionContext, mode: ApprovalChainConfigSnapshot["config"]["mode"]): import("./plan").PlanBaselineScope => {
    const current = snapshot(ctx);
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
  const executionEnvironment = (ctx: ExtensionContext) => {
    const config = options.snapshot(ctx).config;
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
      ? executionEnvironment(ctx).TMPDIR
      : host.TMPDIR;
    const mapped = resolveTemporaryToolPath(path, host, temporaryRoot);
    return mapped === undefined ? input : { ...input, path: mapped };
  }
  const host = {
    getAllTools: () => api.getAllTools(),
    readRequester: (ctx: ExtensionToolContext) => ({ sessionId: ctx.sessionManager.getSessionId(), agentName: getActiveAgentName(ctx) ?? null }),
    readEnvironment: executionEnvironment,
    verifyScope: (_invocation: unknown, ctx: ExtensionToolContext, approved: string) => {
      const current = revision(snapshot(ctx));
      return { allowed: approved === current, revision: current };
    },
    readCurrentScopeRevision: (ctx: ExtensionToolContext) => revision(snapshot(ctx)),
  };
  const mcp = new ManagedMcpTransports({
    revision: () => {
      if (!activeContext) throw new Error("MCP session is unavailable");
      const current = snapshot(activeContext);
      return `${activeContext.sessionManager.getSessionId()}:${revision(current)}`;
    },
    ...options.mcp,
    onRequest: () => { const call = mcpCalls.getStore(); if (call) call.attempted = true; },
  });

  function cancelManagedSession(id: string): Promise<void> {
    return Promise.all([...managedToolCancellers.values()].map(cancel => cancel(id))).then(() => undefined);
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
    const expected = options.registrationPath ?? fileURLToPath(new URL("../index.ts", import.meta.url));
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
    const key = revision(current);
    const previous = sessions.get(id);
    if (previous?.revision === key) return previous;
    // Revoke both paths before waiting for either process owner to close.
    void cancelManagedSession(id).catch(() => undefined);
    egress.closeSession(id);
    bindings.clearSession(id);
    const previousRetirement = retiring.get(id);
    const closingAdapter = Promise.all([previousRetirement, previous?.adapter.dispose()]);
    const closingMcp = mcp.synchronize();
    await Promise.all([closingAdapter, closingMcp]);
    if (closedSessions.has(id) || epoch !== (epochs.get(id) ?? 0)) throw new Error("session-disposed: execution session changed during preparation");
    if (retiring.get(id) === previousRetirement) retiring.delete(id);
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
    const adapter = createPiExecutionAdapter({ controller, bindings, host, owner: OWNER, bindingId: BINDING,
      renderReason,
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
        ...(process.platform === "win32" ? { runtimeFilesystem: (operation: import("./types").ExecutionOperation) =>
          windowsRuntimeFilesystem({ cwd: ctx.cwd, installRoot: EXECUTION_INSTALL_ROOT,
            operation, environment: executionEnvironment(ctx), agentDirectory: resolve(getAgentDir()) }) } : process.platform === "linux" ? {
          runtimeFilesystem: (operation: import("./types").ExecutionOperation) =>
            linuxRuntimeFilesystem({ installRoot: EXECUTION_INSTALL_ROOT, operation }),
        } : process.platform === "darwin" ? { runtimeFilesystem: () => macOSRuntimeFilesystem(EXECUTION_INSTALL_ROOT) } : {}),
        baseline: sessionBaseline(ctx, current.config.mode),
        oneCallDefault: invocation => defaultCalls.get(hostExecutionKey(invocation.requester.sessionId, invocation.action.toolCallId)),
        networkCeiling: current.config.execution.network === undefined ? { kind: "none" } : toRuntimeNetworkScope(current.config.execution.network),
        readConfigRevision: () => revision(snapshot(ctx)),
        environment: executionEnvironment(ctx),
      },
    });
    const created = { revision: key, adapter, snapshot: current };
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

  function register(definition: AnyToolDefinition, builtin: boolean, lifecycle?: ManagedToolLifecycle) {
    const original = definition;
    if (lifecycle === undefined) hostExecutors.set(definition.name, original);
    if (lifecycle?.cancelSession) managedToolCancellers.set(definition.name, lifecycle.cancelSession);
    const fullAccessBuiltin = builtin ? bindOwnedToolExecution(definition, {
      ...host, owner: OWNER, bindingId: BINDING, bindings, failureDetails: {},
      executeAuthorized: async (invocation, execute) => {
        const record = recordIdentity(invocation);
        try {
          const result = await execute();
          api.appendEntry("permission:execution", { ...record, executionMode: "host", started: true, impact: "known",
            state: result.isError ? "failed" : "completed", ...(result.isError ? { code: "execution-failed" } : {}) });
          return result;
        } catch (error) {
          api.appendEntry("permission:execution", { ...record, executionMode: "host", started: true, impact: "unknown", state: "failed", code: "execution-failed" });
          throw error;
        }
      },
    }) : undefined;
    const controlled = builtin ? { ...definition, execute: async (...args: Parameters<AnyToolDefinition["execute"]>) => {
      const ctx = args[4];
      const current = await session(ctx);
      if (current.snapshot.config.mode === "full-access" || !current.snapshot.config.experimental.sandboxEnabled) {
        return fullAccessBuiltin!.execute(...args);
      }
      const target = current.adapter.definitions.find(tool => tool.name === original.name);
      if (!target || !owns(original.name)) throw new Error("sandbox-unmanaged-tool: owned builtin registration was replaced");
      return target.execute(...args);
    } } : bindOwnedToolExecution(definition, {
      ...host, owner: OWNER, bindingId: BINDING, bindings, failureDetails: {},
      executeAuthorized: async (invocation, execute) => {
        const call = { attempted: false };
        const record = recordIdentity(invocation);
        try {
          if (lifecycle !== undefined) {
            const result = await execute();
            api.appendEntry("permission:execution", { ...record,
              executionMode: sessions.get(record.sessionId)?.snapshot.config.mode === "full-access" ? "host" : "sandbox",
              started: true, impact: "known", state: result.isError ? "failed" : "completed",
              ...(result.isError ? { code: "execution-failed" } : {}) });
            return result;
          }
          const result = await mcpCalls.run(call, execute);
          api.appendEntry("permission:execution", { ...record,
            executionMode: "host",
            started: call.attempted,
            state: result.isError ? "failed" : "completed", impact: call.attempted ? "known" : "none",
            ...(result.isError ? { code: "execution-failed" } : {}) });
          return result;
        } catch (error) {
          api.appendEntry("permission:execution", { ...record,
            executionMode: "host",
            started: call.attempted ? "unknown" : false,
            state: "failed", code: "execution-failed", impact: call.attempted ? "unknown" : "none" });
          throw error;
        }
      },
    });
    const registered = builtin ? controlled : { ...controlled, execute: async (...args: Parameters<AnyToolDefinition["execute"]>) => {
      await session(args[4]);
      if (!owns(original.name)) throw new Error("sandbox-unmanaged-tool: MCP registration was replaced");
      return controlled.execute(...args);
    } };
    const exposed = builtin && definition.name === disabledShell ? {
      ...registered, exposure: "hidden" as const,
      execute: async () => { throw new Error(blockWithCode("HOST_EXECUTION_UNAVAILABLE").reason); },
    } : registered;
    owned.set(definition.name, exposed);
    api.registerTool(exposed);
  }

  function recordIdentity(invocation: ToolInvocationFacts) {
    const id = invocation.requester.sessionId;
    return { sessionId: id, requestId: invocation.action.requestId, toolCallId: invocation.action.toolCallId,
      actionDigest: invocation.digest, planDigest: jsonDigest({ invocation: invocation.digest, policy: sessions.get(id)?.revision ?? "retired" }),
      generation: epochs.get(id) ?? 0, toolName: invocation.action.tool.name };
  }

  function hostExecutionKey(sessionId: string, toolCallId: string): string {
    return JSON.stringify([sessionId, toolCallId]);
  }

  function configurationChanged(id: string): void {
    void cancelManagedSession(id).catch(() => undefined);
    egress.closeSession(id);
    bindings.clearSession(id);
    selectedFileTargets.delete(id);
    clearElevations(id);
    epochs.set(id, (epochs.get(id) ?? 0) + 1);
    const previous = sessions.get(id);
    sessions.delete(id);
    const closing = Promise.all([retiring.get(id), previous?.adapter.dispose(), mcp.synchronize()]).then(() => undefined);
    retiring.set(id, closing);
    void closing.catch(() => undefined);
  }

  function clearElevations(sessionId: string): void {
    for (const key of defaultCalls.keys()) if (key.startsWith(`${sessionId}:`)) defaultCalls.delete(key);
  }

  function fileTarget(name: string, args: Record<string, unknown>, ctx: ExtensionContext):
    { readonly path: string; readonly accesses: readonly ("read" | "write")[] } | null | undefined {
    if (!["read", "write", "edit", "grep", "find", "ls"].includes(name)) return undefined;
    const pathValue = args.path ?? ".";
    if (typeof pathValue !== "string") return null;
    let target: string | null;
    try {
      target = resolveHostPathIdentity(builtinToolPath(name as import("./types").BuiltinToolName, pathValue, ctx.cwd));
    } catch {
      return null;
    }
    if (target === null) return null;
    const accesses = name === "write" ? ["write"] as const
      : name === "edit" ? ["read", "write"] as const
        : ["read"] as const;
    return { path: target, accesses };
  }

  function selectFileTarget(event: ToolCallEvent, ctx: ExtensionContext, current: SessionExecution): ReturnType<typeof fileTarget> {
    if (!FILE_TOOL_NAMES.has(event.toolName) || !owns(event.toolName)) return undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    let selected = selectedFileTargets.get(sessionId);
    if (selected === undefined) {
      selected = new Map();
      selectedFileTargets.set(sessionId, selected);
    }
    const argumentsDigest = jsonDigest(event.input as JsonObject);
    const existing = selected.get(event.toolCallId);
    if (existing !== undefined) {
      if (existing.toolName !== event.toolName || existing.argumentsDigest !== argumentsDigest ||
          existing.revision !== current.revision || existing.cwd !== ctx.cwd) {
        throw new Error("selected file target no longer matches the call");
      }
      return existing.target;
    }
    if (selected.size >= 8192) throw new Error("selected file target capacity exceeded");
    const target = fileTarget(event.toolName, mapTemporaryFilePath(event, ctx, current.snapshot), ctx);
    selected.set(event.toolCallId, { toolName: event.toolName, argumentsDigest, revision: current.revision, cwd: ctx.cwd, target });
    return target;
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
    hostExecutionRequest?: import("../elevation").ToolElevationRequest,
  ): ChainEffectiveBaseline | undefined {
    const current = snapshot(ctx);
    if (current.config.mode === "full-access" || !current.config.experimental.sandboxEnabled || !owns(event.toolName)) {
      return undefined;
    }
    const tier = hostExecutionRequest?.elevation.tier;
    const baselineMode = tier === "default" ? "default" : current.config.mode;
    const sessionId = ctx.sessionManager.getSessionId();
    const execution = sessions.get(sessionId);
    if (execution === undefined || execution.revision !== revision(current)) return { filesystem: [] };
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
    for (const grant of sessionBaseline(ctx, baselineMode).filesystem) {
      const path = resolveHostPathIdentity(grant.path);
      if (path === null) return restrictions.length === 0 ? { filesystem: [] } : { filesystem: [], restrictions };
      filesystem.push({ ...grant, path });
    }
    return restrictions.length === 0 ? { filesystem } : { filesystem, restrictions };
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
  ): PreparedToolElevation | Block {
    const current = snapshot(ctx);
    if (current.config.mode === "full-access" || !current.config.experimental.sandboxEnabled) {
      return blockWithCode("MODE_ELEVATION_DENIED");
    }
    if (!owns(name) || hostExecutors.get(name) === undefined) {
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
    sessionWorkspace(ctx: ExtensionContext): string { return sessionWorkspace(ctx); },
    prepareElevation(name: string, args: JsonObject, tier: ToolElevation["tier"], ctx: ExtensionToolContext): PreparedToolElevation | Block {
      return prepareElevationRequest(name, args, tier, ctx);
    },
    validateElevation(name: string, originalArgs: JsonObject, args: JsonObject, elevation: ToolElevation, ctx: ExtensionToolContext): boolean {
      const current = prepareElevationRequest(name, originalArgs, elevation.tier, ctx);
      return !closedSessions.has(ctx.sessionManager.getSessionId()) && owns(name) &&
        snapshot(ctx).config.mode !== "full-access" && snapshot(ctx).config.experimental.sandboxEnabled &&
        !("block" in current) &&
        jsonDigest(current.elevation) === jsonDigest(elevation) &&
        jsonDigest(current.arguments) === jsonDigest(args);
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
      if (jsonDigest(withoutPath(originalInput as Record<string, unknown>)) !==
        jsonDigest(withoutPath(currentInput as Record<string, unknown>))) return false;
      const current = snapshot(ctx);
      if (current.config.mode === "full-access") return false;
      const root = current.config.experimental.sandboxEnabled
        ? executionEnvironment(ctx).TMPDIR
        : environment().TMPDIR;
      return resolveTemporaryToolPath(before, environment(), root) === after;
    },
    async executeDefault(input: SandboxBypassReviewInput, signal: AbortSignal | undefined,
      onUpdate: Parameters<AnyToolDefinition["execute"]>[3], ctx: ExtensionToolContext) {
      const current = await session(ctx);
      if (current.snapshot.config.mode === "full-access" || !current.snapshot.config.experimental.sandboxEnabled) {
        throw new Error("elevation:default-sandbox-unavailable");
      }
      const args = input.arguments as JsonObject;
      if (input.elevation.tier !== "default") throw new Error("elevation:default-scope-invalidated");
      const expected = prepareElevationRequest(
        input.targetToolName,
        (input.originalArguments ?? input.arguments) as JsonObject,
        "default",
        ctx,
      );
      // Every fact that was approved must still hold: one call, one tier, the
      // same complete arguments, the same registered owner. The target and the
      // policy version are re-read by the adapter below.
      if ("block" in expected ||
        jsonDigest(expected.elevation) !== jsonDigest(input.elevation) ||
        jsonDigest(expected.arguments) !== jsonDigest(args) ||
        !owns(input.targetToolName)) {
        throw new Error("elevation:default-scope-invalidated");
      }
      const target = fileTarget(input.targetToolName, args, ctx);
      if (target === null) throw new Error("elevation:default-scope-invalidated");
      const event = { type: "tool_call" as const, toolName: input.targetToolName, toolCallId: input.toolCallId, input: args };
      const seed = captureToolInvocationSeed({ event, registeredTools: api.getAllTools(), cwd: ctx.cwd,
        requester: host.readRequester(ctx), environment: executionEnvironment(ctx) });
      if (!seed.ok) throw new Error("elevation:binding-unavailable");
      const captured = finalizeToolInvocation(seed.seed, { requestId: `${ctx.sessionManager.getSessionId()}:${input.toolCallId}`,
        executionBinding: { status: "bound", toolName: input.targetToolName, owner: OWNER, bindingId: BINDING, revision: seed.seed.tool.revision,
          ...(target === undefined ? {} : { selectedFilePath: target.path }) } });
      if (!captured.ok || !bindings.authorize(captured.invocation, current.revision)) throw new Error("elevation:binding-invalid");
      const targetDefinition = current.adapter.definitions.find(tool => tool.name === input.targetToolName);
      if (targetDefinition === undefined) throw new Error("elevation:controlled-executor-unavailable");
      const key = hostExecutionKey(ctx.sessionManager.getSessionId(), input.toolCallId);
      // A Default elevation runs under the ordinary Default configuration:
      // the same filesystem grants and the same network policy, for this one
      // call only. The next ordinary call follows the session mode again.
      defaultCalls.set(key, sessionBaseline(ctx, "default"));
      try {
        return await targetDefinition.execute(input.toolCallId, args, signal, onUpdate, ctx);
      } finally {
        defaultCalls.delete(key);
        bindings.take(ctx.sessionManager.getSessionId(), input.toolCallId);
      }
    },
    async disableRuntime(): Promise<void> {
      const ids = new Set([...sessions.keys(), ...pendingSessions.keys()]);
      const pending = [...pendingSessions.values()];
      const closing: Promise<void>[] = [];
      for (const id of ids) {
        epochs.set(id, (epochs.get(id) ?? 0) + 1);
        bindings.clearSession(id);
        clearElevations(id);
        egress.closeSession(id);
        const cancelling = cancelManagedSession(id);
        const previous = sessions.get(id);
        sessions.delete(id);
        const retirement = Promise.all([retiring.get(id), previous?.adapter.dispose(), cancelling]).then(() => undefined);
        retiring.set(id, retirement);
        closing.push(retirement.finally(() => {
          if (retiring.get(id) === retirement) retiring.delete(id);
        }));
      }
      await Promise.all([...pending.map(item => item.catch(() => undefined)), ...closing, mcp.close()]);
    },
    configurationRevision(ctx: ExtensionContext): string {
      return revision(snapshot(ctx));
    },
    /**
     * C2 (approval-chain v4 §2, priority 60): the execution layer's own statement
     * of what it can confine. The chain turns this into a per-call sandbox
     * receipt and only then may let an opaque-but-clean command run unprompted.
     * Reporting it is not a permission: the chain still requires a clean parse,
     * no danger, no sensitive target, and the mode's configured `defaultPolicy`.
     */
    sandboxCapability(sessionId?: string): {
      readonly backend: string;
      readonly available: boolean;
      readonly networkPolicy: "none" | "proxied";
    } {
      const current = sessionId === undefined ? undefined : sessions.get(sessionId)?.snapshot;
      const runtime = current?.config.experimental.sandboxEnabled ? readyRuntime() : undefined;
      return { backend: runtime?.manifest.backendId ?? "unsupported-platform", available: runtime !== undefined, networkPolicy: "none" };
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
    selectFileTargets(calls: import("#approve-core/contracts").StepCapture["directCalls"], ctx: ExtensionContext) {
      const current = sessions.get(ctx.sessionManager.getSessionId());
      if (current === undefined || current.revision !== revision(snapshot(ctx))) throw new Error("sandbox session changed");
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
    invalidate(sessionId: string) {
      selectedFileTargets.delete(sessionId);
    },
    effectiveBaseline(
      event: ToolCallEvent,
      ctx: ExtensionContext,
      hostExecutionRequest?: import("../elevation").ToolElevationRequest,
    ): ChainEffectiveBaseline | undefined {
      return effectiveBaselineForCall(event, ctx, hostExecutionRequest);
    },
    async guard(event: ToolCallEvent, ctx: ExtensionContext, review: Review): Promise<ReviewOutcome> {
      if (event.toolName === disabledShell) return blockWithCode("HOST_EXECUTION_UNAVAILABLE");
      const current = await session(ctx);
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
      if (registeredTools.find((tool) => tool.name === event.toolName)?.exposure === "hidden") {
        return blockWithCode("SANDBOX_DENIED");
      }
      const seed = captureToolInvocationSeed({ event, registeredTools, cwd: ctx.cwd,
        requester: host.readRequester(ctx as ExtensionToolContext), environment: executionEnvironment(ctx) });
      if (!seed.ok) return blockWithCode("HOST_CHECK_FAILED");
      if (owned.has(event.toolName) && !owns(event.toolName)) return blockWithCode("HOST_CHECK_FAILED");
      if (!owns(event.toolName)) return review();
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
      if (sessions.get(ctx.sessionManager.getSessionId()) !== current || current.revision !== revision(snapshot(ctx)) || !owns(event.toolName)) return blockWithCode("HOST_CHECK_FAILED");
      if (ctx.signal?.aborted) return { block: true, reason: "Operation aborted" };
      const name = event.toolName;
      const captured = finalizeToolInvocation(seed.seed, { requestId: `${ctx.sessionManager.getSessionId()}:${event.toolCallId}`,
        executionBinding: { status: "bound", toolName: name, owner: OWNER, bindingId: BINDING, revision: seed.seed.tool.revision, ...(selectedTarget === undefined || selectedTarget === null ? {} : { selectedFilePath: selectedTarget.path }) } });
      if (!captured.ok) return blockWithCode("HOST_CHECK_FAILED");
      if (!bindings.authorize(captured.invocation, current.revision)) return blockWithCode("HOST_CHECK_FAILED");
      return undefined;
    },
    install(pi: ExtensionAPI) {
      api = pi;
      for (const factory of factories) register(factory(process.cwd()), true);
      pi.on("session_start", async (_event, ctx) => { closedSessions.delete(ctx.sessionManager.getSessionId()); await session(ctx); });
      pi.on("tool_execution_end", (event, ctx) => {
        const sessionId = ctx.sessionManager.getSessionId();
        bindings.take(sessionId, event.toolCallId);
        const selected = selectedFileTargets.get(sessionId);
        selected?.delete(event.toolCallId);
        if (selected?.size === 0) selectedFileTargets.delete(sessionId);
      });
      pi.on("session_shutdown", async (_event, ctx) => {
        const id = ctx.sessionManager.getSessionId();
        clearElevations(id);
        const cancelling = cancelManagedSession(id);
        closedSessions.add(id);
        epochs.set(id, (epochs.get(id) ?? 0) + 1);
        bindings.clearSession(id);
        selectedFileTargets.delete(id);
        const previous = sessions.get(id); sessions.delete(id);
        await Promise.all([cancelling, previous?.adapter.dispose(), retiring.get(id), pendingSessions.get(id)?.catch(() => undefined), mcp.close()]);
        egress.closeSession(id);
      });
      pi.on("session_before_switch", async (_event, ctx) => {
        await cancelManagedSession(ctx.sessionManager.getSessionId());
      });
      pi.on("session_before_fork", async (_event, ctx) => {
        await cancelManagedSession(ctx.sessionManager.getSessionId());
      });
      pi.on("mcp_servers_change", (_event, ctx) => {
        configurationChanged(ctx.sessionManager.getSessionId());
      });
      const mcpApi = Object.create(pi) as ExtensionAPI;
      mcpApi.registerTool = definition => register(definition, false);
      createMcpExtension({ createTransport: mcp.createTransport, loadConfig: options.mcp?.loadConfig })(mcpApi);
    },
  };
}
