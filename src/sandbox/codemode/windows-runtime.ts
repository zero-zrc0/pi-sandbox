import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ResolvedRuntimeFiles } from "../services/runtime/runtime-store";
import { CodemodeSandboxBase, type CodemodeSandboxBaseOptions } from "@earendil-works/pi-codemode";
import type { HostToWorkerMessage, VmStartData } from "@earendil-works/pi-codemode/portable";
import {
  CODEMODE_PROTOCOL_VERSION,
  RuntimeFrameDecoder,
  createRuntimeFrameSequence,
  type RuntimeFrameSequence,
} from "./protocol";
import { CODEMODE_RUNTIME_LIMITS } from "./limits";
import { isPathWithin } from "../filesystem/path";
import { EXECUTION_INSTALL_ROOT } from "../install-root";
import { acquireRuntimeUseLease } from "../services/runtime/runtime-installation";
import { sensitivePathIdentityMatches, type SensitivePath } from "../filesystem/sensitive-paths";
import { windowsRuntimeFilesystem } from "../filesystem/runtime-filesystem";
import { compilePermissionPlan } from "../execution/plan";
import type { ReasonCode } from "#approve-chain/contracts/decision-reasons";
import { EXECUTION_PLAN_VERSION, type FilesystemGrantInput } from "../execution/types";

type VmLauncher = ConstructorParameters<typeof CodemodeSandboxBase>[1];
type VmEvents = Parameters<VmLauncher>[1];
type VmChannel = Awaited<ReturnType<VmLauncher>>;

export interface WindowsCodemodeRuntimeLifecycle {
  transferRuntime(exited: Promise<void>): boolean;
}

const MAX_STDERR_BYTES = CODEMODE_RUNTIME_LIMITS.maxDiagnosticBytes;
const READY_TIMEOUT_MS = 15_000;
const STOP_GRACE_MS = 300;

interface WindowsCodemodeRuntimeFiles {
  readonly executable: string;
  readonly mxc: string;
  readonly mxcManifest: string;
  readonly bootstrapSource: string;
  readonly workerSource: string;
  readonly wasmPath: string;
}

const resolvedRuntimes = new WeakMap<ResolvedRuntimeFiles, WindowsCodemodeRuntimeFiles>();

function ensureCodemodeDirectory(storageRoot: string, path: string): string {
  if (!isPathWithin(storageRoot, resolve(path))) throw new Error("Codemode WASM path is outside runtime storage");
  if (!existsSync(path)) {
    try { mkdirSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new Error("Codemode WASM directory is invalid");
  const actual = realpathSync(path);
  if (!isPathWithin(storageRoot, actual)) throw new Error("Codemode WASM directory resolves outside runtime storage");
  return actual;
}

function prepareQuickJsFile(storageRoot: string, workerSource: string): string {
  const wasmSource = fileURLToPath(import.meta.resolve("quickjs-wasi/quickjs.wasm"));
  const packagePath = fileURLToPath(import.meta.resolve("quickjs-wasi/package.json"));
  const packageData = JSON.parse(readFileSync(packagePath, "utf8")) as { version?: unknown };
  if (typeof packageData.version !== "string") {
    throw new Error("sandbox-unavailable: QuickJS package version is invalid");
  }
  return prepareQuickJsCache(storageRoot, packageData.version, readFileSync(wasmSource), workerSource);
}

export function prepareQuickJsCache(storageRoot: string, version: string, wasmBytes: Buffer, workerSource: string): string {
  if (!/^[0-9A-Za-z._-]+$/u.test(version)) throw new Error("sandbox-unavailable: QuickJS package version is invalid");
  const root = realpathSync(storageRoot);
  const codemodeRoot = ensureCodemodeDirectory(root, join(root, "codemode"));
  const prefix = `quickjs-${version}-`;
  for (const name of readdirSync(codemodeRoot)) {
    if (!name.startsWith(prefix)) continue;
    try {
      const directory = ensureCodemodeDirectory(codemodeRoot, join(codemodeRoot, name));
      const wasm = join(directory, "quickjs.wasm");
      const worker = join(directory, "worker.js");
      const wasmStat = lstatSync(wasm);
      const workerStat = lstatSync(worker);
      if (wasmStat.isFile() && !wasmStat.isSymbolicLink() && wasmStat.nlink === 1 &&
          workerStat.isFile() && !workerStat.isSymbolicLink() && workerStat.nlink === 1 &&
          readFileSync(wasm).equals(wasmBytes) && readFileSync(worker, "utf8") === workerSource) {
        return realpathSync(wasm);
      }
    } catch { /* An incomplete or invalid cache entry is not reusable. */ }
  }
  const versionDirectory = ensureCodemodeDirectory(codemodeRoot, join(codemodeRoot, `${prefix}${randomUUID()}`));
  const wasmPath = join(versionDirectory, "quickjs.wasm");
  writeFileSync(wasmPath, wasmBytes, { flag: "wx", mode: 0o600 });
  writeFileSync(join(versionDirectory, "worker.js"), workerSource, { flag: "wx", mode: 0o600 });
  const metadata = lstatSync(wasmPath);
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.nlink > 1 ||
      !readFileSync(wasmPath).equals(wasmBytes)) {
    throw new Error("sandbox-unavailable: selected QuickJS WASM file is invalid");
  }
  return realpathSync(wasmPath);
}

function runtimeFile(path: string): string {
  try {
    const resolved = realpathSync(path);
    if (!statSync(resolved).isFile()) throw new Error("Codemode Runtime file is unavailable");
    return resolved;
  } catch {
    throw new Error("Codemode Runtime file is unavailable");
  }
}

function resolveRuntimeFiles(runtime: ResolvedRuntimeFiles): WindowsCodemodeRuntimeFiles {
  const cached = resolvedRuntimes.get(runtime);
  if (cached !== undefined) return cached;
  const executableEntry = runtime.manifest.files.find(file => file.role === "windowsExecutable");
  const manifestEntry = runtime.manifest.files.find(file => file.role === "mxcManifest");
  if (!runtime.files.windowsExecutable || !runtime.files.mxcManifest || !executableEntry || !manifestEntry) {
    throw new Error("sandbox-unavailable: Windows Codemode runtime files are incomplete");
  }
  const mxc = runtimeFile(runtime.files.windowsExecutable);
  const probe = spawnSync(mxc, ["probe"], { encoding: "utf8", timeout: 6_000, windowsHide: true });
  let capabilities: unknown;
  try { capabilities = JSON.parse(probe.stdout); } catch { throw new Error("sandbox-unavailable: Windows runtime probe failed"); }
  if (probe.status !== 0 || typeof capabilities !== "object" || capabilities === null ||
      (capabilities as { available?: unknown }).available !== true ||
      (capabilities as { planVersion?: unknown }).planVersion !== EXECUTION_PLAN_VERSION) {
    throw new Error("sandbox-unavailable: Windows runtime does not support this execution plan version");
  }
  const mxcManifest = runtimeFile(runtime.files.mxcManifest);
  if (!isPathWithin(runtime.directory, mxc) || !isPathWithin(runtime.directory, mxcManifest)) {
    throw new Error("sandbox-unavailable: Windows Codemode runtime path is outside its fixed directory");
  }
  const nativeManifest = JSON.parse(readFileSync(mxcManifest, "utf8")) as Record<string, unknown>;
  if (nativeManifest.schemaVersion !== 1 || nativeManifest.backend !== "windows-mxc" ||
      nativeManifest.version !== "1.0.0" || nativeManifest.sdkRevision !== "b21120168d70befe12356411423266bfef168446") {
    throw new Error("sandbox-unavailable: Windows Codemode runtime manifest is invalid");
  }
  const workerSource = readFileSync(new URL("./worker.bundle.cjs", import.meta.url), "utf8");
  const resolved = {
    executable: runtimeFile(process.execPath),
    mxc,
    mxcManifest,
    bootstrapSource: readFileSync(
      runtimeFile(fileURLToPath(new URL("./runtime-worker.bundle.cjs", import.meta.url))),
      "utf8",
    ),
    workerSource,
    wasmPath: prepareQuickJsFile(runtime.storageRoot, workerSource),
  };
  resolvedRuntimes.set(runtime, resolved);
  return resolved;
}

function requestFor(input: {
  readonly mxc: string;
  readonly mxcManifest: string;
  readonly wasmPath: string;
  readonly cwd: string;
  readonly executable: string;
  readonly bootstrapSource: string;
  readonly sensitivePaths: readonly SensitivePath[];
  readonly renderReason: (code: ReasonCode) => string;
}): string {
  const environment = { SystemRoot: process.env.SystemRoot ?? "", SystemDrive: process.env.SystemDrive ?? "",
    LOCALAPPDATA: process.env.LOCALAPPDATA ?? "" };
  const runtime = windowsRuntimeFilesystem({ cwd: input.cwd, installRoot: EXECUTION_INSTALL_ROOT,
    agentDirectory: process.env.PI_CODING_AGENT_DIR ?? input.cwd, environment,
    includeWorkingDirectoryVolumeRoot: false,
    operation: { kind: "builtin-tool", name: "read", arguments: {} } });
  const runtimeFilesystem: FilesystemGrantInput[] = [
    ...runtime.grants,
    { path: input.mxc, access: "read", granularity: "file" },
    { path: input.mxcManifest, access: "read", granularity: "file" },
    { path: input.wasmPath, access: "read", granularity: "file" },
  ];
  const compiled = compilePermissionPlan({
    baseline: { filesystem: [
      { path: input.cwd, access: "read", granularity: "directory" },
      { path: input.cwd, access: "write", granularity: "directory" },
    ], network: { kind: "none" } },
    runtimeFilesystem,
    network: { kind: "none" },
    metadataRead: "none",
    sensitivePaths: input.sensitivePaths,
  });
  if (!compiled.ok) throw new Error(input.renderReason("HOST_EXECUTION_UNAVAILABLE"));
  return JSON.stringify({
    runtimeProfile: "codemode",
    plan: compiled.plan,
    operation: { kind: "codemode" },
    cwd: input.cwd,
    environment,
    deadlineAt: Date.now() + READY_TIMEOUT_MS,
    argv: [input.executable, "-e", input.bootstrapSource],
  });
}

async function launchWindowsRuntime(
  data: VmStartData,
  events: VmEvents,
  lifecycle?: WindowsCodemodeRuntimeLifecycle,
  runtime?: ResolvedRuntimeFiles,
  sensitivePaths: readonly SensitivePath[] = [],
  renderReason: (code: ReasonCode) => string = () => "",
): Promise<VmChannel> {
  if (process.platform !== "win32") return Promise.reject(new Error("Codemode restricted Runtime is unavailable on this platform"));
  if (!runtime) return Promise.reject(new Error("sandbox-unavailable: Windows runtime is not ready"));
  let releaseRuntimeUse: () => void;
  try {
    releaseRuntimeUse = await acquireRuntimeUseLease({
      storageRoot: runtime.storageRoot,
      platform: runtime.manifest.platform,
      arch: runtime.manifest.arch,
      version: runtime.manifest.version,
    });
  } catch (error) {
    return Promise.reject(error);
  }
  let files: ReturnType<typeof resolveRuntimeFiles>;
  let cwd: string;
  try {
    files = resolveRuntimeFiles(runtime);
    if (!sensitivePaths.every(sensitivePathIdentityMatches)) throw new Error("sensitive path changed before Codemode Runtime startup");
    cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-codemode-runtime-")));
  } catch (error) {
    releaseRuntimeUse();
    return Promise.reject(error);
  }
  const generation = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let nativeRequest: string;
  try {
    nativeRequest = requestFor({
      ...files,
      cwd,
      sensitivePaths,
      renderReason,
    });
  } catch (error) {
    releaseRuntimeUse();
    rmSync(cwd, { recursive: true, force: true });
    return Promise.reject(error);
  }
  if (Buffer.byteLength(nativeRequest, "utf8") > 24_000) {
    releaseRuntimeUse();
    rmSync(cwd, { recursive: true, force: true });
    return Promise.reject(new Error("Codemode Runtime grant request exceeds the native limit"));
  }
  let nextMessageId = 1;
  let startSequence: RuntimeFrameSequence;
  try {
    startSequence = createRuntimeFrameSequence({
      version: CODEMODE_PROTOCOL_VERSION,
      generation,
      type: "start",
      data,
      workerSource: files.workerSource,
      wasmPath: files.wasmPath,
    }, generation, nextMessageId++);
  } catch (error) {
    releaseRuntimeUse();
    rmSync(cwd, { recursive: true, force: true });
    return Promise.reject(error);
  }
  if (startSequence.byteLength > CODEMODE_RUNTIME_LIMITS.maxQueuedMessageBytes) {
    releaseRuntimeUse();
    rmSync(cwd, { recursive: true, force: true });
    return Promise.reject(new Error(`Codemode Runtime IPC input queue exceeds ${CODEMODE_RUNTIME_LIMITS.maxQueuedMessageBytes / 1024 / 1024} MiB`));
  }

  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
  if (lifecycle && !lifecycle.transferRuntime(exited)) {
    releaseRuntimeUse();
    rmSync(cwd, { recursive: true, force: true });
    return Promise.reject(new Error("Codemode execution finished before its Runtime started"));
  }
  let child: ChildProcessWithoutNullStreams;
  try {
    if (!sensitivePaths.every(sensitivePathIdentityMatches)) throw new Error("sensitive path changed before Codemode Runtime startup");
    child = spawn(files.mxc, ["stdio"], {
      cwd,
      env: {
        SystemRoot: process.env.SystemRoot ?? "",
        SystemDrive: process.env.SystemDrive ?? process.env.SystemRoot?.slice(0, 2) ?? "",
        LOCALAPPDATA: process.env.LOCALAPPDATA ?? "",
        PI_MXC_REQUEST: nativeRequest,
      },
      stdio: "pipe",
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
  } catch (error) {
    resolveExit();
    releaseRuntimeUse();
    rmSync(cwd, { recursive: true, force: true });
    return Promise.reject(error);
  }
  let stderr = Buffer.alloc(0);
  const decoder = new RuntimeFrameDecoder(generation);
  let ready = false;
  let failed = false;
  let queuedInputBytes = 0;
  let inputQueue = Promise.resolve();
  let stopped = false;
  let runtimeStopped = false;
  let closed = false;
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const readyResult = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const exitTimer = setTimeout(() => {
    if (!ready && !failed) fail(new Error(`Codemode Runtime did not become ready: ${stderr.toString("utf8")}`));
  }, READY_TIMEOUT_MS);
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(exitTimer);
    rmSync(cwd, { recursive: true, force: true });
    releaseRuntimeUse();
    resolveExit();
  };
  const fail = (error: Error) => {
    if (failed) return;
    failed = true;
    if (!ready) rejectReady(error);
    else events.failure({ kind: "sandbox", name: error.name, message: error.message, stack: error.stack });
    if (!child.killed && child.exitCode === null) child.kill();
  };
  const enqueue = (sequence: RuntimeFrameSequence) => {
    if (queuedInputBytes + sequence.byteLength > CODEMODE_RUNTIME_LIMITS.maxQueuedMessageBytes) {
      fail(new Error(`Codemode Runtime IPC input queue exceeds ${CODEMODE_RUNTIME_LIMITS.maxQueuedMessageBytes / 1024 / 1024} MiB`));
      return;
    }
    queuedInputBytes += sequence.byteLength;
    inputQueue = inputQueue.then(async () => {
      for (const frame of sequence.frames) {
        await new Promise<void>((resolve, reject) => {
          if (closed || child.stdin.destroyed) {
            reject(new Error("Codemode Runtime input pipe is closed"));
            return;
          }
          child.stdin.write(frame, (error?: Error | null) => error ? reject(error) : resolve());
        });
      }
    }).finally(() => { queuedInputBytes -= sequence.byteLength; });
    void inputQueue.catch(error => fail(error instanceof Error ? error : new Error(String(error))));
  };
  const send = (value: unknown) => {
    if (closed) return;
    try {
      enqueue(createRuntimeFrameSequence(value, generation, nextMessageId++));
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const consume = (chunk: Buffer) => {
    let frames;
    try {
      frames = decoder.push(chunk);
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    for (const envelope of frames) {
      if (envelope.type === "ready") {
        if (ready) { fail(new Error("Codemode Runtime sent duplicate readiness")); return; }
        ready = true;
        clearTimeout(exitTimer);
        resolveReady();
      } else if (envelope.type === "message") {
        if (!ready || stopped || envelope.message === undefined) {
          fail(new Error("Codemode Runtime sent a message in an invalid state"));
          return;
        }
        events.message(envelope.message);
      } else if (envelope.type === "failure") {
        const detail = envelope.error?.message ?? "Codemode Runtime worker failed";
        fail(new Error(detail));
      } else if (envelope.type === "stopped") {
        if (!stopped || runtimeStopped) {
          fail(new Error("Codemode Runtime sent stop confirmation in an invalid state"));
          return;
        }
        runtimeStopped = true;
      }
    }
  };

  child.stdout.on("data", (chunk: Buffer | string) => consume(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  child.stdin.on("error", error => fail(error));
  child.stderr.on("data", (chunk: Buffer | string) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stderr = Buffer.concat([stderr, bytes]).subarray(-MAX_STDERR_BYTES);
  });
  child.once("error", error => fail(error));
  child.once("close", (code, signal) => {
    try {
      decoder.finish();
    } catch (error) {
      if (!failed) fail(error instanceof Error ? error : new Error(String(error)));
    }
    const exitMessage = stopped
      ? `Codemode Runtime exited without confirming stop (${code ?? signal})`
      : `Codemode Runtime exited with ${code ?? signal}`;
    if (!ready && !failed) rejectReady(new Error(`Codemode Runtime exited before readiness (${code ?? signal}): ${stderr.toString("utf8")}`));
    const unexpectedExit = ready && !failed && (!stopped || !runtimeStopped);
    if (unexpectedExit) failed = true;
    cleanup();
    if (unexpectedExit) {
      const error = new Error(exitMessage);
      events.failure({ kind: "sandbox", name: error.name, message: error.message, stack: error.stack });
    }
  });

  enqueue(startSequence);

  return await readyResult.then(() => ({
    post(message: HostToWorkerMessage) {
      if (stopped || closed) return;
      send({ version: CODEMODE_PROTOCOL_VERSION, generation, type: "message", message });
    },
    async stop() {
      if (!stopped && !closed) {
        stopped = true;
        try {
          send({ version: CODEMODE_PROTOCOL_VERSION, generation, type: "stop" });
          await Promise.race([exited, new Promise<void>(resolve => setTimeout(resolve, STOP_GRACE_MS))]);
        } catch {
          // The hard process stop below owns cleanup when the pipe has failed.
        }
        if (!closed) child.kill();
      }
      await exited;
    },
  }));
}

export function createWindowsCodemodeSandbox(
  options: CodemodeSandboxBaseOptions = {},
  lifecycle?: WindowsCodemodeRuntimeLifecycle,
  runtime?: ResolvedRuntimeFiles,
  sensitivePaths: readonly SensitivePath[] = [],
  renderReason: (code: ReasonCode) => string = () => "",
): CodemodeSandboxBase {
  if (process.platform !== "win32") throw new Error("Codemode restricted Runtime is unavailable on this platform");
  let closing = false;
  const launches = new Set<Promise<VmChannel>>();
  const exits = new Set<Promise<void>>();
  const sandbox = new CodemodeSandboxBase(options, (data, events) => {
    const launch = launchWindowsRuntime(data, events, {
      transferRuntime(exited) {
        if (closing || lifecycle?.transferRuntime(exited) === false) return false;
        exits.add(exited);
        void exited.then(() => exits.delete(exited));
        return true;
      },
    }, runtime, sensitivePaths, renderReason);
    launches.add(launch);
    void launch.then(() => launches.delete(launch), () => launches.delete(launch));
    return launch;
  });
  const close = sandbox.close.bind(sandbox);
  sandbox.close = async () => {
    closing = true;
    await close();
    await Promise.allSettled([...launches]);
    await Promise.all([...exits]);
  };
  return sandbox;
}

export const windowsCodemodeRuntimeLimits = CODEMODE_RUNTIME_LIMITS;
