import type { PermissionExtension, PermissionExtensionOptions } from "./extension-ports";
import { createSessionManager } from "../session/manager";
import { reviewSandboxBypass } from "../review/sandbox-bypass-review";
import { createHostRuntime } from "./host-runtime";
import { installEvents } from "./events";

export * from "./extension-ports";
export { modeReminderText } from "../session/mode-reminder";
export { PATH_SESSION_TOOLS } from "#approve-chain/services/policy/session-commands";
export { humanPromptFacts } from "../ui/human-approval";

export function createPermissionExtension(options: PermissionExtensionOptions): PermissionExtension {
  const host = createHostRuntime(options);
  const sessions = createSessionManager(host);

  return {
    install(api) { installEvents(api, host, sessions); },
    reload: sessions.reload,
    setSessionMode: sessions.setSessionMode,
    admitExecution: sessions.admitExecution,
    reviewSandboxBypass(input, ctx) { return reviewSandboxBypass(host, sessions, input, ctx); },
    state: sessions.state,
    dispose: sessions.dispose,
  };
}
