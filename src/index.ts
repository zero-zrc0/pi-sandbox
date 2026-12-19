import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSandboxTools } from "#sandbox/index";
import { registerPermissionCommand } from "./host/commands/permission-command";
import { createPiAdapter } from "./host/pi/adapter";
import { registerEvents } from "./host/pi/events";
import { prepareSandboxRuntime } from "./host/ui/permission-ui";
import { registerTools } from "./host/pi/tools";
import { SessionRegistry } from "./host/session/registry";

export default function registerPermissionExtension(api: ExtensionAPI): void {
  const agentDir = getAgentDir();
  const pi = createPiAdapter(api);
  const sandboxTools = createSandboxTools(api, { agentDir, prepareRuntime: prepareSandboxRuntime });
  const sessions = new SessionRegistry({
    agentDir, pi, sandbox: sandboxTools,
  });

  registerEvents(api, sessions, sandboxTools);
  registerTools(api, sessions, sandboxTools);
  registerPermissionCommand(api, sessions, sandboxTools);
}
