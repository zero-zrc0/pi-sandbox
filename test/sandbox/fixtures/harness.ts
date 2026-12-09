import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { compileExecutionPlan, filterExecutionEnvironment, type PlanBaselineScope } from "#sandbox/execution/plan";
import { builtinToolPath } from "#sandbox/tools/builtin-path";
import { normalizeHostPath } from "#sandbox/filesystem/path";
import { freezeJson, jsonDigest, type JsonObject } from "../../../src/json";
import { ExecutionController } from "#sandbox/execution/controller";
import type { DirectBackendDriver } from "#sandbox/backend/direct";
import type {
  ExecutionOperation,
  ExecutionPlan,
  SandboxExecutionRequest,
  NetworkScope,
} from "#sandbox/execution/types";
import { createTestDirectBackend } from "./direct-backend";

const SESSION_ID = "plan-11-session";
export const POLICY_REVISION = "policy-r1";
export const CONFIG_REVISION = "config-r1";

export interface TestLayout {
  readonly root: string;
  readonly workspace: string;
  readonly agent: string;
}

export function createTestLayout(prefix = "plan11-exec"): TestLayout {
  // macOS exposes the per-user temp directory through the /var symlink while
  // realpath returns /private/var. Canonicalize once so fixtures that compare
  // sandbox paths (which the backend canonicalizes) stay aligned.
  const root = realpathSync(mkdtempSync(join(tmpdir(), `${prefix}-`)));
  const layout = {
    root,
    workspace: join(root, "workspace"),
    agent: join(root, "agent"),
  };
  for (const directory of [layout.workspace, layout.agent]) {
    mkdirSync(directory, { recursive: true });
  }
  return layout;
}

export function removeTestLayout(layout: TestLayout | undefined): void {
  if (!layout) return;
  rmSync(layout.root, { recursive: true, force: true });
}

export function testExecutionEnvironment(
  extra: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const name of [
    "PATH",
    "PATHEXT",
    "SystemRoot",
    "SystemDrive",
    "windir",
    "ComSpec",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "USERPROFILE",
  ]) {
    const value = process.env[name];
    if (typeof value === "string") result[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) result[name] = value;
  return Object.freeze(result);
}

/** An explicit process environment that contains no controller keys. */
export function runtimeEnvironment(): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const name of [
    "PATH",
    "PATHEXT",
    "SystemRoot",
    "SystemDrive",
    "windir",
    "ComSpec",
    "TEMP",
    "TMP",
    "TMPDIR",
  ]) {
    const value = process.env[name];
    if (typeof value === "string") result[name] = value;
  }
  return Object.freeze(result);
}

export interface MakeExecutionCallOptions {
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly requestId?: string;
  readonly cwd: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly sessionId?: string;
}

export interface TestExecutionCall {
  readonly requestId: string;
  readonly toolCallId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly cwd: string;
  readonly arguments: JsonObject;
  readonly actionDigest: string;
}

export function makeExecutionCall(
  options: MakeExecutionCallOptions,
): TestExecutionCall {
  const toolName = options.toolName ?? "bash";
  const toolCallId = options.toolCallId ?? "call-1";
  const requestId = options.requestId ?? "request-1";
  const sessionId = options.sessionId ?? SESSION_ID;
  const args = freezeJson(options.args ?? {}) as JsonObject;
  return {
    requestId,
    toolCallId,
    sessionId,
    toolName,
    cwd: options.cwd,
    arguments: args,
    actionDigest: jsonDigest({ sessionId, toolCallId, toolName, arguments: args }),
  };
}

export interface CompileTestPlanOptions {
  readonly call: TestExecutionCall;
  readonly operation: ExecutionOperation;
  readonly workspace: string;
  readonly baselineFilesystem?: readonly {
    readonly path: string;
    readonly access: "read" | "write";
    readonly granularity: "file" | "directory";
  }[];
  readonly network?: NetworkScope;
  /**
   * @deprecated Approved extensions no longer exist: every grant is part of the
   * baseline. Accepted for compatibility with callers that still pass it; the
   * grants are folded into the compiled baseline.
   */
  readonly approved?: {
    readonly filesystem?: readonly {
      readonly path: string;
      readonly access: "read" | "write";
      readonly granularity: "file" | "directory";
    }[];
    readonly network?: readonly { readonly host: string; readonly port?: number }[];
  };
  readonly environment?: Readonly<Record<string, string>>;
  readonly deadlineMs?: number;
  readonly now?: number;
  readonly backendId?: string;
  readonly metadataRead?: "none" | "all";
  readonly mode?: "read-only" | "default" | "auto-review";
  readonly protectedControlNames?: readonly string[];
  readonly protectedPaths?: readonly string[];
  readonly runtimeFilesystem?: readonly import("#sandbox/execution/types").FilesystemGrantInput[];
  readonly sensitivePaths?: readonly import("#sandbox/filesystem/sensitive-paths").SensitivePath[];
  readonly shell?: string;
  readonly resolvePath?: (path: string) => string | null;
}

/** Fold the deprecated `approved` extension into the baseline grant set. */
function baselineScope(options: CompileTestPlanOptions): PlanBaselineScope {
  const filesystem = options.baselineFilesystem === undefined
    ? [
      { path: options.workspace, access: "read" as const, granularity: "directory" as const },
      { path: options.workspace, access: "write" as const, granularity: "directory" as const },
    ]
    : [...options.baselineFilesystem];
  const approvedFilesystem = options.approved?.filesystem ?? [];
  const network = options.network ?? { kind: "none" as const };
  const approvedNetwork = options.approved?.network ?? [];
  let effectiveNetwork: NetworkScope = network;
  if (approvedNetwork.length > 0 && network.kind !== "all") {
    effectiveNetwork = {
      kind: "destinations",
      destinations: [
        ...(network.kind === "destinations" ? network.destinations : []),
        ...approvedNetwork,
      ],
    };
  }
  return {
    filesystem: [...filesystem, ...approvedFilesystem],
    network: effectiveNetwork,
  };
}

function compileTestExecution(options: CompileTestPlanOptions): SandboxExecutionRequest {
  const now = options.now ?? Date.now();
  const environment = filterExecutionEnvironment(options.environment ?? {});
  if (!environment.ok) throw new Error(`environment is invalid: ${environment.reason}`);
  const cwd = normalizeHostPath(options.call.cwd);
  if (!cwd) throw new Error("test execution cwd is invalid");
  const operation = options.operation.kind === "shell" && options.shell !== undefined
    ? { ...options.operation, shell: options.shell }
    : options.operation.kind === "builtin-tool" && options.operation.name !== "bash" && options.operation.name !== "powershell"
    ? { ...options.operation, arguments: { ...options.operation.arguments,
      path: builtinToolPath(options.operation.name, String(options.operation.arguments.path ?? "."), cwd) } }
    : options.operation;
  const compiled = compileExecutionPlan({
    baseline: baselineScope(options),
    metadataRead: options.metadataRead ?? "none",
    ...(options.protectedPaths === undefined ? {} : { protectedPaths: options.protectedPaths }),
    ...(options.runtimeFilesystem === undefined ? {} : { runtimeFilesystem: options.runtimeFilesystem }),
    ...(options.sensitivePaths === undefined ? {} : { sensitivePaths: options.sensitivePaths }),
    ...(options.resolvePath === undefined
      ? {}
      : { resolvePath: options.resolvePath }),
    ...(options.protectedControlNames === undefined
      ? {}
      : { protectedControlNames: options.protectedControlNames }),
  });
  if (!compiled.ok) {
    throw new Error(`plan compilation failed: ${compiled.code}: ${compiled.reason}`);
  }
  return {
    plan: compiled.plan,
    requestId: options.call.requestId,
    toolCallId: options.call.toolCallId,
    actionDigest: options.call.actionDigest,
    sessionId: options.call.sessionId,
    toolName: options.call.toolName,
    mode: options.mode ?? "default",
    policyRevision: POLICY_REVISION,
    configRevision: CONFIG_REVISION,
    backendId: options.backendId ?? "fixture-direct",
    start: {
      cwd,
      operation,
      environment: environment.environment,
      deadlineAt: now + (options.deadlineMs ?? 30_000),
    },
  };
}

export function compileTestPlan(options: CompileTestPlanOptions): ExecutionPlan {
  return compileTestExecution(options).plan;
}

export function compileTestRequest(options: CompileTestPlanOptions): SandboxExecutionRequest {
  return compileTestExecution(options);
}

export interface MakeControllerOptions {
  readonly layout: TestLayout;
  readonly scenario?: string;
  readonly environment?: Readonly<Record<string, string>>;
  readonly directBackend?: DirectBackendDriver;
  readonly startTimeoutMs?: number;
  readonly cancelGraceMs?: number;
  readonly maxConcurrent?: number;
  readonly maxQueue?: number;
  readonly probeTimeoutMs?: number;
  readonly onRecord?: ConstructorParameters<typeof ExecutionController>[0]["onRecord"];
  readonly egress?: ConstructorParameters<typeof ExecutionController>[0]["egress"];
}

export function makeController(
  options: MakeControllerOptions,
): ExecutionController {
  return new ExecutionController({
    directBackend: options.directBackend ?? createTestDirectBackend({
      ...(options.scenario === undefined ? {} : { scenario: options.scenario }),
      ...(options.environment === undefined ? {} : { environment: options.environment }),
    }),
    startTimeoutMs: options.startTimeoutMs ?? 5_000,
    cancelGraceMs: options.cancelGraceMs ?? 500,
    maxConcurrent: options.maxConcurrent ?? 2,
    maxQueue: options.maxQueue ?? 4,
    ...(options.probeTimeoutMs === undefined
      ? {}
      : { probeTimeoutMs: options.probeTimeoutMs }),
    ...(options.onRecord === undefined ? {} : { onRecord: options.onRecord }),
    ...(options.egress === undefined ? {} : { egress: options.egress }),
  });
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition was not met before the timeout");
}

export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitForProcessGone(
  pid: number,
  timeoutMs = 5_000,
): Promise<boolean> {
  try {
    await waitFor(() => !processExists(pid), timeoutMs);
    return true;
  } catch {
    return false;
  }
}
