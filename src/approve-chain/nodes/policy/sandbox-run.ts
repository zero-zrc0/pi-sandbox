/**
 * C2: the sandbox default run handler of one call.
 *
 * `sandbox-default-run` (priority 60) uses the host's sandbox capabilities.
 * When strict approval is off and the host reports a working backend, it may resolve a clean
 * unknown. Existing asks, escalations and denies remain unchanged.
 */
import type { CallState } from "#approve-chain/contracts";
import { hasCompleteShellAnalysis } from "../analysis/shell-completeness";
import type { Handler } from "#approve-chain/nodes/policy/evaluation/run";
import type { PolicyNodeOptions } from "#approve-chain/nodes/policy";
import { createSandboxReceipt } from "#approve-chain/nodes/policy/evaluation/receipt";
import { createSandboxDefaultRunHandler } from "#approve-chain/nodes/policy/evaluation/handlers/sandbox-default-run";

/** How long a C2 receipt stays valid; it is issued and checked in one decision. */
const SANDBOX_RECEIPT_TTL_MS = 60_000;

export function sandboxDefaultRunHandler(
  sourceCall: CallState,
  options: PolicyNodeOptions,
): Handler | undefined {
  const capability = options.sandboxCapabilities?.get(sourceCall.toolCallId);
  if (capability === undefined || !capability.available) return undefined;
  const modePolicy = options.shellPolicy?.modes?.[options.mode];
  if (modePolicy && "defaultPolicy" in modePolicy && modePolicy.defaultPolicy === "ask") return undefined;
  if (!hasCompleteShellAnalysis(sourceCall)) return undefined;
  const issuedAtMs = Date.now();
  const receipt = createSandboxReceipt({
    sessionId: capability.sessionId,
    backend: capability.backend,
    planRevision: capability.planRevision,
    issuedAtMs,
    expiresAtMs: issuedAtMs + SANDBOX_RECEIPT_TTL_MS,
    workspaceRoot: capability.workspaceRoot,
    networkPolicy: capability.networkPolicy,
  });
  return createSandboxDefaultRunHandler({
    receipt,
    nowMs: () => Date.now(),
    sessionId: capability.sessionId,
    workspaceRoot: capability.workspaceRoot,
  });
}
