import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSandboxBypass } from "#sandbox/index";

import type { ElevationExecution } from "#sandbox/adapters/pi/tool-elevation";
import type { SessionRegistry } from "../session/registry";

export function createBypassTool(
  api: ExtensionAPI,
  sessions: SessionRegistry,
  execution: ElevationExecution,
) {
  return createSandboxBypass(api, {
    reviewer: (input, ctx) => sessions.get(ctx).reviewBypass(input, ctx),
    execution,
    mode: ctx => sessions.get(ctx).snapshot.config.mode,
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
}
