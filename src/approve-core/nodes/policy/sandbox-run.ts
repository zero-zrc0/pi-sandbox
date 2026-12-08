/**
 * C2: the sandbox default run handler of one call.
 *
 * `sandbox-default-run` (priority 60) binds the call to a sandbox receipt whose
 * claims are checked against the frozen call digest. When strict approval is off
 * and the host reports a working backend, that receipt may resolve a clean
 * unknown. Existing asks, escalations and denies remain unchanged.
 */
import type { CallState } from "#approve-core/contracts";
import type { ChainCallFacts } from "#approve-core/chain/facts";
import type { Handler } from "#approve-core/chain/run";
import type { StepContext } from "#approve-core/runtime";
import type { PolicyNodeOptions } from "#approve-core/nodes/policy";
import { chainCallDigest, createSandboxReceipt } from "#approve-core/chain/receipt";
import { createSandboxDefaultRunHandler } from "#approve-core/chain/handlers/sandbox-default-run";

/** How long a C2 receipt stays valid; it is issued and checked in one decision. */
const SANDBOX_RECEIPT_TTL_MS = 60_000;

export async function sandboxDefaultRunHandler(
  call: ChainCallFacts,
  sourceCall: CallState,
  context: StepContext,
  options: PolicyNodeOptions,
): Promise<Handler | undefined> {
  const capability = options.sandboxRun;
  if (capability === undefined || !capability.available) return undefined;
  if (options.mode !== "default" && options.mode !== "auto-review") return undefined;
  const modePolicy = options.shellPolicy?.modes?.[options.mode];
  if (modePolicy?.defaultPolicy === "ask") return undefined;
  if (call.toolName === "bash") {
    try {
      const program = await options.getBashProgram?.(sourceCall);
      if (program === undefined || !program.parsed || program.parseUnresolved) return undefined;
    } catch {
      return undefined;
    }
  } else if (call.toolName === "powershell") {
    const view = context.powershellPrograms?.[call.toolCallId];
    if (view === undefined || view.callDigest !== sourceCall.digest ||
      view.commandText !== sourceCall.arguments.command || !view.result.ok ||
      view.result.summary.completeness !== "complete") return undefined;
  } else {
    return undefined;
  }
  const issuedAtMs = Date.now();
  const receipt = createSandboxReceipt({
    sessionId: capability.sessionId,
    backend: capability.backend,
    planRevision: capability.planRevision,
    callDigest: chainCallDigest(call),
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
