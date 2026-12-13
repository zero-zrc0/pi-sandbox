/**
 * `effective-baseline` — reject known file access outside the host-computed
 * baseline after the mode attitude and before explicit rules.
 */
import type { ApprovalContext, UnitAccessFact } from "../facts";
import type { ChainEffectiveBaseline, EffectiveBaselineGrant } from "#approve-chain/contracts/execution-baseline";
import type { Handler } from "../run";
import type { HandlerResult } from "../verdict";
import type { ReasonCode } from "../../../../contracts/decision-reasons";
import type { PathFlavor } from "#approve-chain/services/path/path-flavor";
import { pathFlavorForPlatform } from "#approve-chain/services/path/path-flavor";

export const EFFECTIVE_BASELINE_PRIORITY = 10;

export function createEffectiveBaselineHandler(options: {
  readonly cwd: string;
  readonly platform: string;
}): Handler {
  const flavor = pathFlavorForPlatform(options.platform);
  return Object.freeze({
    id: "builtin/effective-baseline",
    priority: EFFECTIVE_BASELINE_PRIORITY,
    evaluate: (context: ApprovalContext): HandlerResult => {
      if (context.channel === "normal" && context.call.parentToolCallId !== undefined) {
        return { action: "pass" };
      }
      const baseline = context.call.effectiveBaseline;
      if (baseline === undefined) return { action: "pass" };

      const hostElevation = context.channel === "elevation" &&
        context.call.hostExecutionRequest?.elevation.tier === "host";
      const constrained = constrainedAccess(
        context.unit.access,
        baseline,
        options.cwd,
        flavor,
        hostElevation,
      );
      if (constrained !== undefined) {
        return { action: "deny", reason: { code: constrained } };
      }
      return { action: "pass" };
    },
  });
}

function constrainedAccess(
  accesses: readonly UnitAccessFact[],
  baseline: ChainEffectiveBaseline,
  cwd: string,
  flavor: PathFlavor,
  skipFilesystemGrantCheck: boolean,
): ReasonCode | undefined {
  for (const access of accesses) {
    if ((access.kind !== "read" && access.kind !== "write") || access.path === undefined) continue;
    const target = flavor.lexicalValue(cwd, access.path);
    const restricted = baseline.restrictions?.find((entry) =>
      entry.access === access.kind && grantContains(entry, target, cwd, flavor));
    if (restricted !== undefined) return restricted.reasonCode;
    if (skipFilesystemGrantCheck) continue;
    if (!baseline.filesystem.some((grant) =>
      grant.access === access.kind && grantContains(grant, target, cwd, flavor))) {
      return "SANDBOX_DENIED_OUTSIDE";
    }
  }
  return undefined;
}

function grantContains(
  grant: EffectiveBaselineGrant,
  target: string,
  cwd: string,
  flavor: PathFlavor,
): boolean {
  const root = flavor.lexicalValue(cwd, grant.path);
  return grant.granularity === "file" ? root === target : flavor.contains(root, target);
}
