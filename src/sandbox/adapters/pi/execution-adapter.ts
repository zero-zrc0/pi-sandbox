import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { TSchema } from "typebox";

import {
  createBashToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createGrepToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
  withFileMutationQueue,
  createEditToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import type { PermissionMode } from "../../../contracts";
import { formatPiSandboxError } from "../../../error-format";
import { freezeJson, jsonDigest, type JsonObject } from "../../../json";
import { isReasonCode, type ReasonCode } from "#approve-chain/contracts/decision-reasons";
import { builtinToolPath } from "../../tools/builtin-path";
import { compileExecutionPlan, filterExecutionEnvironment, selectExecutionEnvironment } from "#sandbox/execution/plan";
import {
  DEFAULT_EXECUTION_ENVIRONMENT_ALLOWLIST,
  BUILTIN_TOOL_NAMES,
  type BuiltinToolName,
  DEFAULT_EXECUTION_DEADLINE_MS,
  MAX_FILE_CONTENT_BYTES,
  MCP_EXECUTION_COVERAGE,
  type CancellationCode,
  type ExecutionCoverage,
  type ExecutionModeDescription,
  type ExecutionOperation,
  type ExecutionOutcome,
  type FilesystemGrantInput,
  type NetworkScope,
  describeExecutionMode,
} from "#sandbox/execution/types";
import { correlationKey } from "#sandbox/execution/keys";
import { resolveHostPathIdentity } from "#sandbox/filesystem/path";
import type { ExecutionController } from "#sandbox/execution/controller";
import {
  createExecutionValidityGuard,
  type ValidityRefusal,
} from "#sandbox/execution/validity";
import {
  ControlledOperationError,
  type OperationOutputChunk,
  type OperationRunOptions,
} from "#sandbox/execution/operations";
import { findProtectedControlReadRoot, findProtectedControlRoot, isPathWithin, isSamePath, normalizeHostPath, PROTECTED_CONTROL_DIRECTORY_NAMES } from "#sandbox/filesystem/path";
import type { PlanBaselineScope } from "#sandbox/execution/plan";
import { sensitivePathIdentityMatches, type SensitivePath } from "#sandbox/filesystem/sensitive-paths";
import {
  sandboxToolRefusalCode,
  sandboxToolDefinitionFields,
  SANDBOX_TOOL_TIMEOUT_MS,
  type SandboxToolSpec,
} from "#sandbox/tools/sandbox-tools";

export type ControlledToolName = BuiltinToolName;

export const DEFAULT_CONTROLLED_TOOLS: readonly ControlledToolName[] = BUILTIN_TOOL_NAMES;
export const UNCONTROLLED_BUILTIN_TOOLS: readonly string[] = Object.freeze([]);

const UNSUPPORTED_EXECUTION_CATEGORIES: readonly string[] = Object.freeze([
  "extension-direct-fs-spawn",
  "local-mcp-server-already-started",
  "remote-mcp-remote-side-effects",
]);

export interface PiExecutionPlanOptions {
  readonly mode: PermissionMode;
  readonly baseline: PlanBaselineScope;
  readonly oneCallDefault?: () => PlanBaselineScope | undefined;
  readonly networkCeiling?: NetworkScope;
  readonly metadataRead?: "none" | "all";
  readonly configRevision: string;
  readonly backendId: string;
  readonly deadlineMs?: number;
  /** Explicit execution environment. Defaults to the allowlisted host environment at execution time. */
  readonly environment?: Readonly<Record<string, string>>;
  readonly readEnvironment?: (ctx: ExtensionToolContext) => Readonly<Record<string, string>>;
  readonly environmentAllowlist?: readonly string[];
  readonly protectedPaths?: readonly string[];
  readonly protectedFilePaths?: readonly string[];
  readonly readSensitivePaths?: () => readonly SensitivePath[];
  readonly validateRuntime?: () => string | undefined;
  readonly runtimeFilesystem?: (operation: ExecutionOperation) => {
    readonly grants: readonly FilesystemGrantInput[];
    readonly protectedPaths: readonly string[];
  };
  readonly protectedControlNames?: readonly string[];
  /** Host-approved shell interpreter recorded in shell plans. */
  readonly shell?: string;
  /** Host-owned canonicalizer for symlink/reparse-safe targets. */
  readonly resolvePath?: (path: string) => string | null;
  /** Read the live config revision so a plan cannot run after its config changes. */
  readonly readConfigRevision?: () => string;
  readonly now?: () => number;
}

export interface PiExecutionAdapterOptions {
  readonly controller: ExecutionController;
  readonly renderReason: (code: ReasonCode) => string;
  readonly plan: PiExecutionPlanOptions;
  readonly tools?: readonly ControlledToolName[];
  /**
   * Declared sandbox-hosted third-party tools (design §6). Each becomes one
   * controlled definition that runs the module in a one-shot worker.
   */
  readonly sandboxTools?: readonly SandboxToolSpec[];
  /** Definition cwd fallback; Pi passes the live `ctx.cwd` at execute time. */
  readonly cwd?: string;
  /**
   * Upper bound on tool calls this adapter keeps outstanding at once. A call
   * counts from the moment Pi calls `execute` until its own `finally`,
   * including the time it spends queued. When the bound is reached the adapter
   * refuses the next call instead of dropping an existing registration, so no
   * live call can lose its owner.
   */
  readonly maxOutstandingCalls?: number;
}

export interface PiExecutionAdapter {
  readonly definitions: readonly AnyToolDefinition[];
  readonly coverage: ExecutionCoverage;
  readonly mode: ExecutionModeDescription;
  /** Cancel this session's executions. */
  clearSession(sessionId: string): Promise<void>;
  /** Invalidate unstarted plans after a config change. */
  updateConfiguration(): Promise<void>;
  dispose(): Promise<void>;
  /**
   * Outstanding work this adapter still owns: sessions with a live lease and
   * in-flight tool calls. Each count falls back to zero
   * once nothing references it, which is how a host checks that capacity is
   * bounded without reading internal collections.
   */
  outstandingWork(): {
    readonly leasedSessions: number;
    readonly activeCalls: number;
  };
}

/**
 * Pi's `ToolDefinition` renderers are contravariant in the parameter type, so a
 * heterogeneous list cannot be typed with the default schema parameter.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyToolDefinition = ToolDefinition<any, any, any>;

function createWorkerResultReceiver(
  kind: "builtin" | "sandbox-tool",
  onUpdate: Parameters<AnyToolDefinition["execute"]>[3],
  renderReason: (code: ReasonCode) => string,
) {
  let pending = "";
  const label = kind === "builtin" ? "builtin result" : "sandbox tool result";
  return {
    onOutput(chunk: OperationOutputChunk): void {
      if (chunk.stream !== "stdout") return;
      pending += chunk.data;
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (line) {
          const payload = JSON.parse(line);
          if (kind === "sandbox-tool" && typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
            const error = (payload as Record<string, unknown>).error;
            if (typeof error === "object" && error !== null && !Array.isArray(error)) {
              const code = (error as { readonly code?: unknown }).code;
              (payload as Record<string, unknown>).error = renderReason(
                isReasonCode(code) ? code : "UNKNOWN_DENIED",
              );
            }
          }
          onUpdate?.(payload);
        }
      }
    },
    decode(dataBase64: string | undefined) {
      if (!dataBase64) throw new ControlledOperationError("sandbox-protocol-error", `${label} is missing`, renderReason);
      const envelope = JSON.parse(Buffer.from(dataBase64, "base64").toString("utf8"));
      if (kind === "sandbox-tool" && typeof envelope.error === "object" && envelope.error !== null && !Array.isArray(envelope.error)) {
        const code = (envelope.error as { readonly code?: unknown }).code;
        throw new Error(renderReason(isReasonCode(code) ? code : "UNKNOWN_DENIED"));
      }
      if (typeof envelope.error === "string") throw new Error(formatPiSandboxError(envelope.error));
      if (!envelope.result || !Array.isArray(envelope.result.content)) {
        throw new ControlledOperationError("sandbox-protocol-error", `${label} is invalid`, renderReason);
      }
      return envelope.result;
    },
  };
}

/**
 * One live claim on a session's identity.
 *
 * Identity is an object reference, not a counter: a counter that returns to a
 * previous value would let an old continuation look current again after its
 * session was cleared and reused. An invalidated lease is removed from the
 * index and can never be reinstalled, while a new approval for the same
 * session id is handed a different object.
 */
interface SessionLease {
  readonly sessionId: string;
  /** Set once and permanently. Continuations holding this lease are dead. */
  invalid: boolean;
  /** Active executions still pointing here. */
  claims: number;
}

/** Current Pi execution inputs and adapter identity, captured at execute entry. */
interface CallIdentity {
  readonly adapterGeneration: number;
  readonly sessionId: string;
  readonly lease: SessionLease;
  readonly configRevision: string;
}

interface ExecutionCall extends CallIdentity {
  readonly requestId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly arguments: JsonObject;
  readonly cwd: string;
  readonly actionDigest: string;
  readonly deadlineAt: number;
  /** Context of the live session owner. */
  readonly ctx: ExtensionToolContext;
}

interface ActiveCall extends ExecutionCall {
  readonly signal: AbortSignal;
}

/**
 * One in-flight tool call, cancellable while no native process is running.
 * The entry keeps the session claim so the call stays an outstanding,
 * capacity-consuming owner until its own `finally` releases it.
 */
interface ActiveCallEntry {
  readonly sessionId: string;
  readonly lease: SessionLease;
  readonly controller: AbortController;
}

const MAX_ACTIVE_CALLS = 64;
/** Upper bound on the passes the config reader makes before declaring it unstable. */
const VALIDATION_SNAPSHOT_ATTEMPTS = 4;

function sessionIdOf(ctx: ExtensionToolContext): string | null {
  try {
    const sessionId = ctx.sessionManager.getSessionId();
    return typeof sessionId === "string" && sessionId.trim()
      ? sessionId.trim()
      : null;
  } catch {
    return null;
  }
}

/** Keep each controlled operation within the parameters Pi passed to execute. */
export function operationMatchesCurrentCall(
  call: Pick<ExecutionCall, "toolName" | "arguments" | "cwd">,
  operation: ExecutionOperation,
): string | null {
  if (operation.kind === "builtin-tool") {
    return operation.name === call.toolName &&
      jsonDigest(operation.arguments) === jsonDigest(call.arguments)
      ? null : "builtin tool or arguments differ from the current Pi call";
  }
  const args = call.arguments as Record<string, unknown>;
  const cwd = call.cwd;
  const toolName = call.toolName;
  const expectedPath = (value: unknown): string | null => {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
      return normalizeHostPath(builtinToolPath(toolName as BuiltinToolName, value, cwd));
    } catch {
      return null;
    }
  };
  switch (toolName) {
    case "bash": {
      if (operation.kind !== "shell") return "bash execution requires a shell operation";
      return operation.command === args.command
        ? null
        : "shell command differs from the current Pi call";
    }
    case "read": {
      if (operation.kind !== "read-file" && operation.kind !== "access-file") {
        return "read execution requires a file read operation";
      }
      const path = expectedPath(args.path);
      if (!path) return "current read path is invalid";
      return isSamePath(path, operation.path)
        ? null
        : "operation path differs from the current read path";
    }
    case "write": {
      const path = expectedPath(args.path);
      if (!path) return "current write path is invalid";
      if (operation.kind === "access-dir") {
        const directory = normalizeHostPath(dirname(path));
        return directory &&
          isSamePath(directory, operation.path) &&
          isSamePath(path, operation.forFile)
          ? null
          : "access-dir does not match the current write target";
      }
      if (operation.kind === "mkdir") {
        const directory = normalizeHostPath(dirname(path));
        return directory && isSamePath(directory, operation.path)
          ? null
          : "mkdir path differs from the current write path";
      }
      if (operation.kind !== "write-file") {
        return "write execution requires a file write operation";
      }
      if (!isSamePath(path, operation.path)) {
        return "operation path differs from the current write path";
      }
      return operation.content === args.content
        ? null
        : "operation content differs from the current Pi call";
    }
    case "edit": {
      if (operation.kind !== "read-file" && operation.kind !== "access-file" && operation.kind !== "write-file") {
        return "edit execution requires a file read/write operation";
      }
      const path = expectedPath(args.path);
      if (!path) return "current edit path is invalid";
      return isSamePath(path, operation.path)
        ? null
        : "operation path differs from the current edit path";
    }
    default:
      return null;
  }
}
function resolveExecutionPath(
  path: string,
  cwd: string,
  resolver: (path: string) => string | null,
): string | null {
  if (typeof path !== "string" || !path || path.includes("\0")) return null;
  const absolute = normalizeHostPath(resolve(cwd, path));
  if (!absolute) return null;
  try {
    return normalizeHostPath(resolver(absolute));
  } catch {
    return null;
  }
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function prepareExecutionOperation(
  operation: ExecutionOperation,
  call: Pick<ExecutionCall, "toolName" | "arguments" | "cwd">,
  resolver: (path: string) => string | null,
  approvedShell?: string,
): { readonly ok: true; readonly operation: ExecutionOperation } | { readonly ok: false; readonly reason: string } {
  if (typeof operation !== "object" || operation === null) return { ok: false, reason: "operation must be an object" };
  switch (operation.kind) {
    case "builtin-tool": {
      if (!BUILTIN_TOOL_NAMES.includes(operation.name) || operation.name !== call.toolName ||
          typeof operation.arguments !== "object" || operation.arguments === null || Array.isArray(operation.arguments) ||
          jsonDigest(operation.arguments) !== jsonDigest(call.arguments)) {
        return { ok: false, reason: "builtin operation differs from the current Pi call" };
      }
      if (operation.name === "bash" || operation.name === "powershell") return { ok: true, operation };
      const requested = operation.arguments.path ?? ".";
      if (typeof requested !== "string" || requested.includes("\0")) return { ok: false, reason: "invalid builtin path" };

      const resolved = resolveExecutionPath(builtinToolPath(operation.name, requested, call.cwd), call.cwd, resolver);
      if (!resolved) return { ok: false, reason: "builtin path cannot be resolved" };
      return { ok: true, operation: { ...operation, arguments: { ...operation.arguments, path: resolved } } };
    }
    case "sandbox-tool": {
      if (!nonempty(operation.name) || operation.name !== call.toolName ||
          jsonDigest(operation.arguments) !== jsonDigest(call.arguments)) {
        return { ok: false, reason: "sandbox tool operation differs from the current Pi call" };
      }
      const modulePath = resolveExecutionPath(operation.modulePath, call.cwd, resolver);
      const stateDirectory = resolveExecutionPath(operation.stateDirectory, call.cwd, resolver);
      if (!modulePath || !stateDirectory) return { ok: false, reason: "sandbox tool path cannot be resolved" };
      return { ok: true, operation: { ...operation, modulePath, stateDirectory } };
    }
    case "shell": {
      if (!nonempty(operation.command) || operation.command.includes("\0")) return { ok: false, reason: "shell command is invalid" };
      if (operation.timeoutMs !== undefined && (!Number.isInteger(operation.timeoutMs) || operation.timeoutMs <= 0)) {
        return { ok: false, reason: "shell timeout is invalid" };
      }
      if (operation.shell !== undefined && approvedShell !== undefined && !isSamePath(operation.shell, approvedShell)) {
        return { ok: false, reason: "shell interpreter does not match the host approval" };
      }
      const shell = operation.shell ?? approvedShell ?? (process.platform === "win32"
        ? process.env.ComSpec?.trim() || "cmd.exe" : process.env.SHELL?.trim() || "/bin/sh");
      if (!nonempty(shell) || shell.includes("\0")) return { ok: false, reason: "shell interpreter is invalid" };
      return { ok: true, operation: { ...operation, shell } };
    }
    case "read-file":
    case "access-file":
    case "write-file":
    case "mkdir": {
      const path = resolveExecutionPath(operation.path, call.cwd, resolver);
      if (!path) return { ok: false, reason: `${operation.kind} path cannot be resolved` };
      if (operation.kind === "write-file" && (typeof operation.content !== "string" ||
          Buffer.byteLength(operation.content, "utf8") > MAX_FILE_CONTENT_BYTES)) {
        return { ok: false, reason: "file content is invalid or exceeds the size limit" };
      }
      if (operation.kind === "access-file" && operation.mode !== "read" && operation.mode !== "read-write") {
        return { ok: false, reason: "file access mode is invalid" };
      }
      return { ok: true, operation: { ...operation, path } };
    }
    case "access-dir": {
      const path = resolveExecutionPath(operation.path, call.cwd, resolver);
      const forFile = resolveExecutionPath(operation.forFile, call.cwd, resolver);
      if (!path || !forFile) return { ok: false, reason: "access-dir path cannot be resolved" };
      if (!isSamePath(normalizeHostPath(dirname(forFile)) ?? "", path)) {
        return { ok: false, reason: "access-dir path must be the parent of its approved file" };
      }
      return { ok: true, operation: { ...operation, path, forFile } };
    }
    default:
      return { ok: false, reason: "unknown operation kind" };
  }
}

function grantCoversTarget(grant: FilesystemGrantInput, target: string): boolean {
  return grant.granularity === "file" ? isSamePath(grant.path, target) : isPathWithin(grant.path, target);
}

export function validateOperationPermissions(input: {
  readonly operation: ExecutionOperation;
  readonly baseline: PlanBaselineScope;
  readonly runtime: readonly FilesystemGrantInput[];
  readonly resolvePath: (path: string) => string | null;
  readonly protectedControlNames?: readonly string[];
}): { readonly ok: true; readonly additionalProtectedPaths: readonly string[] } | { readonly ok: false; readonly code: "invalid-plan" | "scope-expansion" | "protected-path"; readonly reason: string } {
  const readable: string[] = [];
  const writable: string[] = [];
  const operation = input.operation;
  let accessDirForFile: string | undefined;
  if (operation.kind === "builtin-tool") {
    if (operation.name === "bash" || operation.name === "powershell") return { ok: true, additionalProtectedPaths: [] };
    const path = operation.arguments.path;
    if (typeof path !== "string") return { ok: false, code: "scope-expansion", reason: "builtin path is invalid" };
    if (operation.name !== "write") readable.push(path);
    if (operation.name === "write" || operation.name === "edit") writable.push(path);
  } else if (operation.kind === "sandbox-tool") {
    readable.push(operation.modulePath);
    writable.push(operation.stateDirectory);
  } else if (operation.kind === "read-file") readable.push(operation.path);
  else if (operation.kind === "access-file") {
    readable.push(operation.path);
    if (operation.mode === "read-write") writable.push(operation.path);
  } else if (operation.kind === "write-file" || operation.kind === "mkdir") writable.push(operation.path);
  else if (operation.kind === "access-dir") accessDirForFile = operation.forFile;

  const canonicalize = (source: readonly FilesystemGrantInput[]): FilesystemGrantInput[] | null => {
    const result: FilesystemGrantInput[] = [];
    for (const grant of source) {
      if (!grant || (grant.access !== "read" && grant.access !== "write") ||
          (grant.granularity !== "file" && grant.granularity !== "directory")) return null;
      const path = resolveExecutionPath(grant.path, ".", input.resolvePath);
      if (!path) return null;
      result.push({ ...grant, path });
    }
    return result;
  };
  const baseline = canonicalize(input.baseline.filesystem);
  const runtime = canonicalize(input.runtime);
  if (!baseline || !runtime) return { ok: false, code: "invalid-plan", reason: "filesystem grant is invalid or cannot be resolved" };
  const grants = [...baseline, ...runtime];
  if (operation.kind === "access-dir") {
    const forFile = resolveExecutionPath(accessDirForFile ?? "", ".", input.resolvePath);
    if (!forFile) return { ok: false, code: "invalid-plan", reason: "parent directory check file path cannot be resolved" };
    if (!grants.some(grant => grant.access === "write" && grantCoversTarget(grant, forFile))) {
      return { ok: false, code: "scope-expansion", reason: `parent directory check has no write grant for its approved file: ${forFile}` };
    }
  }
  const protectedNames = input.protectedControlNames ?? PROTECTED_CONTROL_DIRECTORY_NAMES;
  const additionalProtectedPaths = new Set<string>();
  for (const { targets, access } of [{ targets: readable, access: "read" as const }, { targets: writable, access: "write" as const }]) {
    for (const target of targets) {
      const canonicalTarget = resolveExecutionPath(target, ".", input.resolvePath);
      if (!canonicalTarget) return { ok: false, code: "invalid-plan", reason: `${access} target cannot be resolved` };
      if (!grants.some(grant => grant.access === access && grantCoversTarget(grant, canonicalTarget))) {
        return { ok: false, code: "scope-expansion", reason: `${access} target is outside the approved scope: ${canonicalTarget}` };
      }
      const protectedRoot = access === "read"
        ? findProtectedControlReadRoot(canonicalTarget, protectedNames)
        : findProtectedControlRoot(canonicalTarget, protectedNames);
      if (!protectedRoot) continue;
      const exactApprovedFile = baseline.some(grant => grant.access === access && grant.granularity === "file" &&
        isSamePath(grant.path, canonicalTarget));
      if (!exactApprovedFile) return { ok: false, code: "protected-path", reason: `protected control path requires an explicit ${access} approval: ${protectedRoot}` };
      if (access === "write") additionalProtectedPaths.add(protectedRoot);
    }
  }
  for (const grant of grants) {
    if (grant.access !== "write" || grant.granularity !== "directory") continue;
    const protectedRoot = findProtectedControlRoot(grant.path, protectedNames);
    if (protectedRoot) return { ok: false, code: "protected-path", reason: `directory write grant is inside a protected control path: ${grant.path}` };
  }
  return { ok: true, additionalProtectedPaths: [...additionalProtectedPaths] };
}

function deadlineFor(
  captured: ExecutionCall,
  operation: ExecutionOperation,
  timeoutMs: number | undefined,
  now: number,
): number {
  const operationTimeout =
    timeoutMs ?? (operation.kind === "shell" ? operation.timeoutMs : undefined);
  const timeoutDeadline =
    operationTimeout === undefined ? Number.POSITIVE_INFINITY : now + operationTimeout;
  return Math.min(captured.deadlineAt, timeoutDeadline);
}

/**
 * User-facing reason for a failed sandbox tool outcome (design §6.4).
 *
 * Only the plan deadline is the documented per-call cap (`ABORT_REASONS` in
 * lifecycle.ts). The same `execution-timeout` code also carries the native start
 * timeout (a literal "start timed out") and a deadline that expired before the
 * native process started (`callRefusal` below), which must keep their own text, so the
 * mapping is keyed on the exact reason.
 */
export function sandboxToolFailureReason(
  outcome: { readonly code: string; readonly reason: string },
  renderReason: (code: ReasonCode) => string,
): string {
  const refusalCode = sandboxToolRefusalCode(outcome.code);
  if (refusalCode !== undefined) return renderReason(refusalCode);
  return outcome.code === "execution-timeout" && outcome.reason === "execution deadline expired"
    ? `sandbox tool timed out after ${SANDBOX_TOOL_TIMEOUT_MS / 1000}s`
    : outcome.reason;
}

/**
 * Create Pi-owned tool definitions backed by the trusted native backend.
 * Full access registers nothing: this module never claims a sandbox for that mode.
 */
export function createPiExecutionAdapter(
  options: PiExecutionAdapterOptions,
): PiExecutionAdapter {
  const mode = describeExecutionMode(options.plan.mode);
  const operationError = (code: string, reason: string): ControlledOperationError =>
    new ControlledOperationError(code, reason, options.renderReason);
  const tools = Object.freeze([...(options.tools ?? DEFAULT_CONTROLLED_TOOLS)]);
  const uncontrolledBuiltins = Object.freeze(
    options.plan.mode === "full-access"
      ? [...UNCONTROLLED_BUILTIN_TOOLS, ...DEFAULT_CONTROLLED_TOOLS]
      : [
          ...UNCONTROLLED_BUILTIN_TOOLS,
          ...DEFAULT_CONTROLLED_TOOLS.filter((name) => !tools.includes(name)),
        ],
  );
  const coverage: ExecutionCoverage = Object.freeze({
    sandboxed: options.plan.mode !== "full-access",
    boundary: mode.boundary,
    controlled: options.plan.mode === "full-access" ? [] : tools,
    uncontrolledBuiltins,
    unsupported: UNSUPPORTED_EXECUTION_CATEGORIES,
    mcp: MCP_EXECUTION_COVERAGE,
  });

  if (options.plan.mode === "full-access") {
    return {
      definitions: [],
      coverage,
      mode,
      clearSession: async () => undefined,
      updateConfiguration: () => options.controller.updateConfiguration(),
      dispose: () => options.controller.dispose(),
      // Full access registers nothing, so this adapter owns no active calls.
      outstandingWork: () => ({
        leasedSessions: 0,
        activeCalls: 0,
      }),
    };
  }

  const modeWithSandbox = options.plan.mode;
  const now = options.plan.now ?? Date.now;
  const deadlineMs =
    options.plan.deadlineMs ?? DEFAULT_EXECUTION_DEADLINE_MS;
  const allowlist =
    options.plan.environmentAllowlist ?? DEFAULT_EXECUTION_ENVIRONMENT_ALLOWLIST;
  const readConfigRevision = (): string =>
    options.plan.readConfigRevision?.() ?? options.plan.configRevision;
  const resolvePath = options.plan.resolvePath ?? resolveHostPathIdentity;
  const maxOutstandingCalls = options.maxOutstandingCalls ?? MAX_ACTIVE_CALLS;
  if (
    !Number.isInteger(maxOutstandingCalls) ||
    maxOutstandingCalls < 1 ||
    maxOutstandingCalls > MAX_ACTIVE_CALLS
  ) {
    throw new Error("maxOutstandingCalls must be an integer within the module bound");
  }
  let adapterGeneration = 0;
  let disposed = false;
  const sessionLeases = new Map<string, SessionLease>();
  const activeCalls = new Map<string, ActiveCallEntry>();
  const callStorage = new AsyncLocalStorage<ActiveCall>();

  function identityIsLive(identity: CallIdentity): boolean {
    return (
      !disposed &&
      identity.adapterGeneration === adapterGeneration &&
      !identity.lease.invalid &&
      sessionLeases.get(identity.sessionId) === identity.lease
    );
  }

  /**
   * Takes a claim on the session's current lease, issuing a new one when the
   * session has no live claim left. Callers must hand the claim to the next
   * stage or release it; the index only holds leases someone still references.
   */
  function acquireLease(sessionId: string): SessionLease | null {
    if (disposed) return null;
    let lease = sessionLeases.get(sessionId);
    if (!lease || lease.invalid) {
      lease = { sessionId, invalid: false, claims: 0 };
      sessionLeases.set(sessionId, lease);
    }
    lease.claims += 1;
    return lease;
  }

  function releaseLease(lease: SessionLease): void {
    lease.claims -= 1;
    if (lease.claims > 0) return;
    // Never drop a replacement lease for the same session id.
    if (sessionLeases.get(lease.sessionId) === lease) {
      sessionLeases.delete(lease.sessionId);
    }
  }

  /**
   * Marks the session's current lease dead and removes it from the index.
   * Clearing a session nobody has claimed is a no-op, so repeated idle clears
   * cannot accumulate history.
   */
  function invalidateLease(sessionId: string): void {
    const lease = sessionLeases.get(sessionId);
    if (!lease) return;
    lease.invalid = true;
    sessionLeases.delete(sessionId);
  }

  /** Capture the live session and config identity before execution can await. */
  function captureIdentity(sessionId: string): CallIdentity | null {
    const lease = acquireLease(sessionId);
    if (!lease) return null;
    const capturedAdapterGeneration = adapterGeneration;
    let configRevision: string;
    try {
      configRevision = readConfigRevision();
    } catch {
      releaseLease(lease);
      return null;
    }
    const identity = {
      adapterGeneration: capturedAdapterGeneration,
      sessionId,
      lease,
      configRevision,
    };
    if (identityIsLive(identity)) return identity;
    releaseLease(lease);
    return null;
  }

  function stableConfigRevision(sessionId: string): string | null {
    let previous: {
      readonly adapterGeneration: number;
      readonly lease: SessionLease;
      readonly configRevision: string;
    } | null = null;
    for (let attempt = 0; attempt < VALIDATION_SNAPSHOT_ATTEMPTS; attempt += 1) {
      const seenAdapterGeneration = adapterGeneration;
      const seenLease = sessionLeases.get(sessionId);
      if (disposed || !seenLease || seenLease.invalid) return null;
      let configRevision: string;
      try {
        configRevision = readConfigRevision();
      } catch {
        return null;
      }
      const current = {
        adapterGeneration: seenAdapterGeneration,
        lease: seenLease,
        configRevision,
      };
      if (
        previous !== null &&
        previous.adapterGeneration === current.adapterGeneration &&
        previous.lease === current.lease &&
        previous.configRevision === current.configRevision
      ) {
        return current.configRevision;
      }
      previous = current;
    }
    return null;
  }

  /**
   * Why the active call may no longer execute, or `null` while it still may.
   */
  function callRefusal(
    call: ExecutionCall,
    deadlineAt?: number,
  ): ValidityRefusal | null {
    if (!identityIsLive(call)) {
      return {
        code: "plan-invalidated",
        reason: "session or configuration was invalidated during execution",
      };
    }
    const configRevision = stableConfigRevision(call.sessionId);
    if (configRevision === null) {
      return {
        code: "plan-invalidated",
        reason: "the current configuration revision could not be read consistently",
      };
    }
    if (configRevision !== call.configRevision) {
      return {
        code: "plan-invalidated",
        reason: "configuration changed during execution",
      };
    }
    if (!identityIsLive(call)) {
      return {
        code: "plan-invalidated",
        reason: "session or configuration changed during validation",
      };
    }
    if (deadlineAt !== undefined && deadlineAt <= now()) {
      return {
        code: "execution-timeout",
        reason: "plan deadline expired before the native process started",
      };
    }
    return null;
  }

  function assertCallLive(call: ExecutionCall): void {
    const refusal = callRefusal(call);
    if (refusal) {
      throw operationError(refusal.code, refusal.reason);
    }
  }

  function invalidateActiveCalls(
    code: CancellationCode,
    matches: (sessionId: string) => boolean,
  ): void {
    for (const entry of activeCalls.values()) {
      if (!matches(entry.sessionId)) continue;
      // The entry stays registered: the call is still real outstanding work
      // until it settles. The code travels as the abort reason so the
      // execution record keeps the real cause instead of reporting a session
      // clear as a user cancel.
      entry.controller.abort(code);
    }
  }

  /**
   * Registers the call, refusing when the key is taken or the bound is reached.
   * Evicting a registration instead of refusing would silently drop the owner
   * of live work and let capacity grow without limit.
   */
  function registerActiveCall(key: string, entry: ActiveCallEntry): boolean {
    if (activeCalls.has(key)) return false;
    if (activeCalls.size >= maxOutstandingCalls) return false;
    activeCalls.set(key, entry);
    return true;
  }

  function captureKey(sessionId: string, toolCallId: string): string {
    return correlationKey(sessionId, toolCallId);
  }

  async function runOperation(
    call: ActiveCall,
    operation: ExecutionOperation,
    runOptions: OperationRunOptions,
  ): Promise<ExecutionOutcome> {
    if (runOptions.cwd !== undefined) {
      const executionCwd = normalizeHostPath(call.cwd);
      const requestedCwd = normalizeHostPath(runOptions.cwd);
      if (!executionCwd || !requestedCwd || !isSamePath(executionCwd, requestedCwd)) {
        throw operationError(
          "invalid-plan",
          "tool cwd differs from the current Pi execution context",
        );
      }
    }
    if (runOptions.signal?.aborted || call.signal.aborted) {
      throw operationError("aborted", "request was aborted");
    }
    assertCallLive(call);
    const mismatch = operationMatchesCurrentCall(call, operation);
    if (mismatch) throw operationError("invalid-plan", mismatch);
    const preparedOperation = prepareExecutionOperation(operation, call, resolvePath, options.plan.shell);
    if (!preparedOperation.ok) throw operationError("unsupported-operation", preparedOperation.reason);
    const startOperation = preparedOperation.operation;
    const current = now();
    const deadlineAt = deadlineFor(
      call,
      startOperation,
      runOptions.timeoutMs,
      current,
    );
    if (deadlineAt <= current) {
      throw operationError(
        "sandbox-deadline-exceeded",
        "plan deadline has passed",
      );
    }
    let environment: Readonly<Record<string, string>>;
    try {
      environment = options.plan.environment ?? selectExecutionEnvironment(
        options.plan.readEnvironment?.(call.ctx) ?? Object.fromEntries(
          Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        ),
        allowlist,
      );
    } catch {
      throw operationError("environment-not-allowed", "execution environment is unavailable");
    }
    const environmentCheck = filterExecutionEnvironment(environment, allowlist);
    if (!environmentCheck.ok) {
      throw operationError(
        "environment-not-allowed",
        environmentCheck.reason,
      );
    }
    const runtimeFailure = options.plan.validateRuntime?.();
    if (runtimeFailure) throw operationError("sandbox-unavailable", runtimeFailure);
    const oneCallDefault = options.plan.oneCallDefault?.();
    const baseline = oneCallDefault ?? options.plan.baseline;
    if (startOperation.kind === "builtin-tool" && startOperation.name === "write") {
      const path = String(startOperation.arguments.path);
      const parent = dirname(path);
      if (!existsSync(parent) && !baseline.filesystem.some(grant =>
        grant.access === "write" && grant.granularity === "directory" && isPathWithin(grant.path, parent))) {
        throw operationError("scope-expansion", "creating the target parent requires an approved directory grant");
      }
    }
    let sensitivePaths: readonly SensitivePath[];
    let runtimeFilesystem: readonly FilesystemGrantInput[];
    let runtimeProtectedPaths: readonly string[];
    try {
      sensitivePaths = options.plan.readSensitivePaths?.() ?? [];
      const runtime = options.plan.runtimeFilesystem?.(startOperation);
      runtimeFilesystem = runtime?.grants ?? [];
      runtimeProtectedPaths = runtime?.protectedPaths ?? [];
    } catch (error) {
      throw operationError("invalid-plan", error instanceof Error ? error.message : String(error));
    }
    const operationPermissions = validateOperationPermissions({
      operation: startOperation,
      baseline,
      runtime: runtimeFilesystem,
      resolvePath,
      ...(options.plan.protectedControlNames === undefined ? {} : { protectedControlNames: options.plan.protectedControlNames }),
    });
    if (!operationPermissions.ok) {
      throw operationError(operationPermissions.code, operationPermissions.reason);
    }
    const cwd = resolveExecutionPath(call.cwd, call.cwd, resolvePath);
    if (!cwd) throw operationError("invalid-plan", "current cwd cannot be resolved");
    const compiled = compileExecutionPlan({
      baseline,
      runtimeFilesystem,
      ...(options.plan.networkCeiling === undefined ? {} : { networkCeiling: options.plan.networkCeiling }),
      metadataRead: options.plan.metadataRead,
      protectedPaths: [...(options.plan.protectedPaths ?? []), ...runtimeProtectedPaths, ...operationPermissions.additionalProtectedPaths],
      ...(options.plan.protectedFilePaths === undefined ? {} : { protectedFilePaths: options.plan.protectedFilePaths }),
      sensitivePaths,
      resolvePath,
      ...(options.plan.protectedControlNames === undefined
        ? {}
        : { protectedControlNames: options.plan.protectedControlNames }),
    });
    if (!compiled.ok) {
      throw operationError(compiled.code, compiled.reason);
    }
    // Compilation ran host-owned callbacks (path identity resolution) that can
    // re-enter and invalidate this call.
    assertCallLive(call);
    if (call.signal.aborted || runOptions.signal?.aborted) {
      throw operationError("aborted", "request was aborted");
    }
    const signal = runOptions.signal ?? call.signal;
    const executeInput = {
      request: {
        plan: compiled.plan,
        requestId: call.requestId,
        toolCallId: call.toolCallId,
        actionDigest: call.actionDigest,
        sessionId: call.sessionId,
        toolName: call.toolName,
        mode: oneCallDefault === undefined ? modeWithSandbox : "default",
        policyRevision: call.configRevision,
        configRevision: call.configRevision,
        backendId: options.plan.backendId,
        start: {
          cwd,
          operation: startOperation,
          environment: environmentCheck.environment,
          deadlineAt,
        },
      },
      ...(signal === undefined ? {} : { signal }),
      // The checks above only describe the moment they ran. This task may then
      // wait in the queue and in the handshake, so the controller re-reads the
      // same facts after each wait it owns: once before a process exists and
      // once before the business start is sent.
      validity: createExecutionValidityGuard(() => callRefusal(call, deadlineAt) ??
        (!compiled.plan.filesystem.every(rule => rule.access !== "deny-write" || !rule.identity || !rule.requestedPath ||
          sensitivePathIdentityMatches({ path: rule.path, requestedPath: rule.requestedPath, granularity: rule.granularity, identity: rule.identity })) ||
          !sensitivePaths.every(sensitivePathIdentityMatches) ? {
          code: "plan-invalidated", reason: "a protected or sensitive path changed after plan creation",
        } : options.plan.validateRuntime?.() ? {
          code: "plan-invalidated", reason: "the selected runtime changed after plan creation",
        } : null)),
      ...(runOptions.onOutput === undefined
        ? {}
        : { onOutput: runOptions.onOutput }),
    };
    return options.controller.execute(executeInput);
  }

  const cwd = options.cwd ?? process.cwd();

  function controlledDefinition<TParams extends TSchema, TDetails, TState>(
    original: ToolDefinition<TParams, TDetails, TState>,
  ): ToolDefinition<TParams, TDetails, TState> {
    const execute = original.execute;
    return {
      ...original,
      execute: async (toolCallId, params, signal, onUpdate, ctx) => {
        const sessionId = sessionIdOf(ctx);
        if (!sessionId) {
          throw operationError(
            "requester-unavailable",
            "requester session is unavailable",
          );
        }
        const identity = captureIdentity(sessionId);
        if (!identity) throw operationError("plan-invalidated", "the execution session is unavailable");
        let args: JsonObject;
        try {
          const captured = freezeJson(params);
          if (typeof captured !== "object" || captured === null || Array.isArray(captured)) {
            throw new TypeError("tool parameters must be a JSON object");
          }
          args = captured as JsonObject;
        } catch {
          releaseLease(identity.lease);
          throw operationError("invalid-plan", "tool parameters are not valid JSON data");
        }
        if (signal?.aborted) {
          releaseLease(identity.lease);
          throw operationError("aborted", "request was aborted");
        }
        const requestId = `${sessionId}:${toolCallId}`;
        const call: ExecutionCall = {
          ...identity,
          requestId,
          toolCallId,
          toolName: original.name,
          arguments: args,
          cwd: ctx.cwd,
          actionDigest: jsonDigest({ sessionId, toolCallId, toolName: original.name, arguments: args }),
          deadlineAt: now() + deadlineMs,
          ctx,
        };
        try {
          assertCallLive(call);
        } catch (error) {
          releaseLease(identity.lease);
          throw error;
        }
        // The call owns a cancellation source of its own: an invalidation can
        // arrive while no native process is running, between two SDK sub-operations.
        const callController = new AbortController();
        const forwardAbort = () => callController.abort();
        if (signal) signal.addEventListener("abort", forwardAbort, { once: true });
        const key = captureKey(sessionId, toolCallId);
        const owner: ActiveCallEntry = {
          sessionId,
          lease: identity.lease,
          controller: callController,
        };
        if (!registerActiveCall(key, owner)) {
          if (signal) signal.removeEventListener("abort", forwardAbort);
          releaseLease(identity.lease);
          throw operationError(
            "sandbox-queue-full",
            activeCalls.has(key)
              ? "a controlled call with the same session and tool call id is already outstanding"
              : "this adapter has no room left for another outstanding controlled call",
          );
        }
        try {
          return await callStorage.run(
            { ...call, signal: callController.signal },
            () => execute.call(original, toolCallId, args as never, signal, onUpdate, ctx),
          );
        } finally {
          if (signal) signal.removeEventListener("abort", forwardAbort);
          // Release only this registration: a later call may already own the
          // same key, and an invalidation must not have dropped the owner.
          if (activeCalls.get(key) === owner) activeCalls.delete(key);
          releaseLease(owner.lease);
        }
      },
    };
  }

  const factories: Record<ControlledToolName, () => AnyToolDefinition> = {
    bash: () => createBashToolDefinition(cwd),
    powershell: () => createPowerShellToolDefinition(cwd),
    read: () => createReadToolDefinition(cwd),
    write: () => createWriteToolDefinition(cwd),
    edit: () => createEditToolDefinition(cwd),
    grep: () => createGrepToolDefinition(cwd),
    find: () => createFindToolDefinition(cwd),
    ls: () => createLsToolDefinition(cwd),
  };

  function builtinDefinition(name: ControlledToolName): AnyToolDefinition {
    const original = factories[name]();
    return controlledDefinition({ ...original, execute: async (id, args, signal, onUpdate, ctx) => {
      const run = async () => {
        const call = callStorage.getStore();
        if (!call) throw operationError("invalid-plan", "builtin ran outside a controlled Pi call");
        const receiver = createWorkerResultReceiver("builtin", onUpdate, options.renderReason);
        const context = freezeJson({
          sessionId: ctx.sessionManager.getSessionId(),
          ...(options.plan.backendId === "windows-mxc" && (name === "write" || name === "edit")
            ? { mutationQueuePath: builtinToolPath(name, (args as { path: string }).path, ctx.cwd) } : {}),
          ...(ctx.sessionManager.getSessionFile() === undefined ? {} : { sessionFile: ctx.sessionManager.getSessionFile() }),
          ...(ctx.model === undefined ? {} : { model: { id: ctx.model.id, provider: ctx.model.provider, input: ctx.model.input,
            ...(ctx.model.inputLimits === undefined ? {} : { inputLimits: ctx.model.inputLimits }) } }),
        }) as JsonObject;
        const timeout = (args as { timeout?: unknown }).timeout;
        const outcome = await runOperation(call, { kind: "builtin-tool", name, arguments: freezeJson(args) as JsonObject, context }, {
          signal: call.signal, cwd: ctx.cwd,
          ...(options.plan.backendId === "windows-mxc" && (name === "bash" || name === "powershell") &&
            typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
            ? { timeoutMs: Math.ceil(timeout * 1000) } : {}),
          onOutput: chunk => {
            receiver.onOutput(chunk);
          },
        });
        if (outcome.state !== "completed" && !(outcome.code === "execution-failed" && outcome.dataBase64)) {
          throw operationError(outcome.code, outcome.reason);
        }
        const result = receiver.decode(outcome.dataBase64);
        if (outcome.state !== "completed" && result.isError !== true) throw operationError(outcome.code, outcome.reason);
        return result;
      };
      if (name === "write" || name === "edit") {
        const path = resolveHostPathIdentity(builtinToolPath(name, (args as { path: string }).path, ctx.cwd));
        if (!path) throw operationError("invalid-plan", "mutation target cannot be resolved");
        return withFileMutationQueue(process.platform === "win32" ? path.toLowerCase() : path, run);
      }
      return run();
    } });
  }

  /**
   * One declared sandbox tool (design §6): the worker loads the module by path
   * and returns the module's own result envelope, so nothing is imported here.
   */
  function sandboxToolDefinition(spec: SandboxToolSpec): AnyToolDefinition {
    const fields = sandboxToolDefinitionFields(spec);
    return controlledDefinition({
      ...fields,
      execute: async (
        _id: string,
        args: unknown,
        signal: AbortSignal | undefined,
        onUpdate: ((update: unknown) => void) | undefined,
        ctx: ExtensionToolContext,
      ) => {
        const call = callStorage.getStore();
        if (!call) throw operationError("invalid-plan", "sandbox tool ran outside a controlled Pi call");
        const receiver = createWorkerResultReceiver("sandbox-tool", onUpdate, options.renderReason);
        const outcome = await runOperation(call, {
          kind: "sandbox-tool",
          name: spec.name,
          modulePath: spec.modulePath,
          stateDirectory: spec.stateDirectory,
          arguments: freezeJson(args) as JsonObject,
          ...(spec.config === undefined ? {} : { config: spec.config }),
          context: freezeJson({
            sessionId: ctx.sessionManager.getSessionId(),
            ...(ctx.sessionManager.getSessionFile() === undefined ? {} : { sessionFile: ctx.sessionManager.getSessionFile() }),
          }) as JsonObject,
        }, {
          signal: call.signal,
          cwd: ctx.cwd,
          timeoutMs: SANDBOX_TOOL_TIMEOUT_MS,
          onOutput: chunk => {
            receiver.onOutput(chunk);
          },
        });
        if (outcome.state !== "completed" && !(outcome.code === "execution-failed" && outcome.dataBase64)) {
          throw operationError(outcome.code, sandboxToolFailureReason(outcome, options.renderReason));
        }
        return receiver.decode(outcome.dataBase64);
      },
    } as unknown as Parameters<typeof controlledDefinition>[0]) as AnyToolDefinition;
  }

  const definitions = Object.freeze([
    ...tools.map((name) => builtinDefinition(name)),
    ...(options.sandboxTools ?? []).map((spec) => sandboxToolDefinition(spec)),
  ]);

  return {
    definitions,
    coverage,
    mode,
    async clearSession(sessionId) {
      // Invalidate synchronously before any await: a continuation that is
      // already running must see its own lease dead, and a later execution that
      // reuses this session id is handed a different object.
      invalidateLease(sessionId);
      invalidateActiveCalls("session-disposed", (activeSession) => activeSession === sessionId);
      await options.controller.cancelSession(sessionId, "session disposed");
    },
    async updateConfiguration() {
      // The generation is shared by every session, so one increment retires
      // all leases at once. Leases that nobody references any more are already
      // absent from the index.
      adapterGeneration += 1;
      invalidateActiveCalls("plan-invalidated", () => true);
      await options.controller.updateConfiguration();
    },
    async dispose() {
      disposed = true;
      invalidateActiveCalls("session-disposed", () => true);
      for (const sessionId of [...sessionLeases.keys()]) invalidateLease(sessionId);
      sessionLeases.clear();
      await options.controller.dispose();
    },
    outstandingWork() {
      return {
        leasedSessions: sessionLeases.size,
        activeCalls: activeCalls.size,
      };
    },
  };
}
