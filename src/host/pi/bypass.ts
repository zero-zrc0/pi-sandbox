import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PermissionExtension } from "./extension-ports";
import { createSandboxBypass } from "#sandbox/index";

import type { ElevationExecution } from "#sandbox/adapters/pi/tool-elevation";
import type { SessionRegistry } from "../session/registry";

export function registerBypass(
  api: ExtensionAPI,
  sessions: Pick<SessionRegistry, "snapshot">,
  execution: ElevationExecution,
  host: Pick<PermissionExtension, "admitExecution" | "reviewSandboxBypass">,
) {
  const bypass = createSandboxBypass({
    reviewer: host.reviewSandboxBypass,
    admitExecution: host.admitExecution,
    execution,
    mode: ctx => sessions.snapshot(ctx).config.mode,
    recordExecution: (event) => {
      try {
        api.appendEntry("permission:execution", { ...event });
      } catch {
        return;
      }
    },
    recordHostCheckFailure: (event) => {
      try {
        api.appendEntry("permission:elevation-check-failure", { ...event });
      } catch {
        return;
      }
    },
  });
  bypass.install(api);
  return bypass;
}
