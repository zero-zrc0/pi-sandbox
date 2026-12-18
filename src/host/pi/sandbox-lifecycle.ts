import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { prepareSandboxRuntime } from "../ui/permission-ui";
import { resolveGlobalExtensionConfigDir } from "#config/config-paths";
import { SandboxRuntimeManager, createControlledExecution, parseRuntimeCatalog, probeSandboxRuntime } from "#sandbox/index";
import { syncBypassMode } from "#sandbox/adapters/pi/tool-elevation";
import type { ApprovalChainConfigSnapshot } from "#config/owner";

type Execution = Pick<ReturnType<typeof createControlledExecution>, "disableRuntime" | "prepareTurn">;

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
    private readonly snapshot: (ctx: ExtensionContext) => ApprovalChainConfigSnapshot,
    private readonly runtime: SandboxRuntimeManager,
    private readonly execution: Execution,
  ) {}

  state() { return this.runtime.state(); }

  async retry(ctx: ExtensionContext) {
    if (this.state().status !== "ready") await prepareSandboxRuntime(this.runtime, ctx);
  }

  async settingsChanged(ctx: ExtensionContext, wasEnabled: boolean) {
    if (this.syncMode(ctx)) {
      if (!wasEnabled || this.state().status !== "ready") await prepareSandboxRuntime(this.runtime, ctx);
    } else if (wasEnabled || this.state().status !== "disabled") {
      await this.runtime.disable();
      await this.execution.disableRuntime();
    }
  }

  private syncMode(ctx: ExtensionContext): boolean {
    const { config } = this.snapshot(ctx);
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
}
