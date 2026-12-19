import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveGlobalExtensionConfigDir } from "#config/config-paths";
import { SandboxRuntimeManager } from "../../services/runtime/runtime-manager";
import { parseRuntimeCatalog } from "../../services/runtime/runtime-catalog";
import { probeSandboxRuntime } from "../../services/runtime/runtime-probe";
import { createControlledExecution } from "./controlled-execution";

export type SandboxTools = ReturnType<typeof createSandboxTools>;
export type Sandbox = Pick<ReturnType<SandboxTools["createSandbox"]>,
  "prepareRuntime" | "start" | "prepareTurn" | "updateConfig" | "hasBinding" | "close">;

export function createSandboxTools(api: ExtensionAPI, options: {
  agentDir: string;
  prepareRuntime(manager: Pick<SandboxRuntimeManager, "prepare">, ctx: ExtensionContext): Promise<unknown>;
}) {
  const runtime = createSandboxRuntime(options.agentDir);
  return createControlledExecution(api, {
    agentDir: options.agentDir,
    runtime,
    prepareRuntime: ctx => options.prepareRuntime(runtime, ctx),
  });
}

function createSandboxRuntime(agentDir: string) {
  const packageMetadata = JSON.parse(readFileSync(fileURLToPath(new URL("../../../../package.json", import.meta.url)), "utf8")) as { version?: unknown };
  if (typeof packageMetadata.version !== "string") throw new Error("package version is invalid");
  const runtimeCatalog = parseRuntimeCatalog(JSON.parse(
    readFileSync(fileURLToPath(new URL("../../services/runtime/runtime-catalog.json", import.meta.url)), "utf8"),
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
