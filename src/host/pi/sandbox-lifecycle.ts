import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { prepareSandboxRuntime } from "../ui/permission-ui";
import type { SandboxRunCapability } from "#approve-chain/nodes/policy";
import { resolveGlobalExtensionConfigDir } from "#config/config-paths";
import { SandboxRuntimeManager, createControlledExecution, parseRuntimeCatalog, probeSandboxRuntime } from "#sandbox/index";
import { syncBypassMode } from "#sandbox/adapters/pi/tool-elevation";
import type { SessionRegistry } from "../session/registry";

type Execution = Pick<ReturnType<typeof createControlledExecution>, "sandboxCapability" | "disableRuntime" | "prepareTurn">;

export function createSandboxRuntime(agentDir: string) {
  const packageMetadata = JSON.parse(readFileSync(fileURLToPath(new URL("../../../package.json", import.meta.url)), "utf8")) as { version?: unknown };
  if (typeof packageMetadata.version !== "string") throw new Error("package version is invalid");
  const runtimeCatalog = parseRuntimeCatalog(JSON.parse(
    readFileSync(fileURLToPath(new URL("../../sandbox/services/runtime/runtime-catalog.json", import.meta.url)), "utf8"),
  ) as unknown);
  return new SandboxRuntimeManager({
    pluginRoot: resolveGlobalExtensionConfigDir(agentDir),
    agentDir,
    catalog: runtimeCatalog,
    platform: process.platform,
    arch: process.arch,
    pluginVersion: packageMetadata.version,
    protocolVersion: 3,
    probe: (runtime, input) => probeSandboxRuntime({ runtime, ...input }),
  });
}

export class SandboxLifecycle {
  constructor(
    private readonly api: ExtensionAPI,
    private readonly sessions: Pick<SessionRegistry, "get">,
    private readonly runtime: SandboxRuntimeManager,
    private readonly execution: Execution,
  ) {}

  private syncMode(ctx: ExtensionContext): boolean {
    const session = this.sessions.get(ctx);
    const { config } = session.owner.snapshot({ sessionId: session.id });
    syncBypassMode(this.api, config.mode, config.experimental.sandboxEnabled);
    return config.experimental.sandboxEnabled;
  }

  async start(ctx: ExtensionContext): Promise<void> {
    if (this.syncMode(ctx)) await prepareSandboxRuntime(this.runtime, ctx);
    else await this.runtime.disable();
  }

  prepareTurn = async (ctx: ExtensionContext): Promise<void> => {
    const enabled = this.syncMode(ctx);
    const status = this.runtime.state().status;
    if (enabled && status === "disabled") {
      await prepareSandboxRuntime(this.runtime, ctx);
    } else if (!enabled && status !== "disabled") {
      await this.runtime.disable();
      await this.execution.disableRuntime();
    }
    await this.execution.prepareTurn(ctx);
  };

  capability = ({ sessionId, workspaceRoot, toolCallId }: {
    sessionId: string;
    workspaceRoot: string;
    toolCallId?: string;
  }): SandboxRunCapability | undefined => {
    const capability = this.execution.sandboxCapability(sessionId, toolCallId);
    if (!capability.available || capability.planRevision === undefined) return undefined;
    return {
      backend: capability.backend,
      available: capability.available,
      networkPolicy: capability.networkPolicy,
      planRevision: capability.planRevision,
      sessionId,
      workspaceRoot,
    };
  };
}
