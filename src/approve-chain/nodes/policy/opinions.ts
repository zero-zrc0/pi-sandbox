/**
 * The per-unit opinions the policy chain receives besides the facts.
 *
 * Nothing here decides: each function states what one source thinks of one
 * unit, and the chain's handlers turn those opinions into at most one decision
 * per call. `deny` tightens, `allow` widens, and a source that cannot prove the
 * effect says `ask` or says nothing.
 */
import type { CallState } from "#approve-chain/contracts";
import type { ChainUnitFacts } from "#approve-chain/nodes/policy/evaluation/facts";
import type { UnitOpinion } from "#approve-chain/nodes/policy/evaluation/handlers/opinions";
import type { BashProgramAnalysis } from "#approve-chain/nodes/policy/shell-policy";
import type { StepContext } from "#approve-chain/runtime/run-step-chain";
import type { PermissionMode } from "../../../contracts";
import type { PolicyNodeOptions } from "#approve-chain/nodes/policy";
import { shellPolicyUnitDecisions, type ShellPolicyUnitOpinion } from "#approve-chain/nodes/policy/shell-policy";

/** The configured shell policy, as one opinion per unit (deny > ask > allow). */
export function shellPolicyOpinions(
  call: CallState,
  context: StepContext,
  options: PolicyNodeOptions,
  platform: NodeJS.Platform,
  bashAnalysis?: BashProgramAnalysis,
): ReadonlyMap<string, UnitOpinion> {
  const enabled = options.enabledShellNodes ?? [];
  const opinions = new Map<string, UnitOpinion>();
  const nodeOptions = {
    policy: options.shellPolicy,
    mode: options.mode,
    ...(options.shellPathVariables === undefined
      ? {}
      : { pathVariables: options.shellPathVariables }),
    platform,
  };
  const merge = (decisions: readonly ShellPolicyUnitOpinion[]): void => {
    for (const decision of decisions) {
      const previous = opinions.get(decision.unitId);
      if (previous === undefined || rank(decision.decision) > rank(previous.decision)) {
        opinions.set(decision.unitId, {
          decision: decision.decision,
          ...(decision.reason === undefined ? {} : { reason: decision.reason }),
          ...(decision.unmatched ? { unmatched: true } : {}),
        });
      }
    }
  };
  if (enabled.includes("builtin/powershell") && call.toolName === "powershell") {
    merge(shellPolicyUnitDecisions({
      node: "builtin/powershell",
      call,
      context,
      view: context.powershellPrograms?.[call.toolCallId],
      bashView: undefined,
      options: nodeOptions,
    }));
  }
  if (enabled.includes("builtin/external-command")) {
    merge(shellPolicyUnitDecisions({
      node: "builtin/external-command",
      call,
      context,
      view: context.powershellPrograms?.[call.toolCallId],
      bashView: context.bashPrograms?.[call.toolCallId],
      ...(bashAnalysis === undefined ? {} : { bashAnalysis }),
      options: nodeOptions,
    }));
  }
  return opinions;
}

function rank(decision: UnitOpinion["decision"]): number {
  return decision === "deny" ? 2 : decision === "ask" ? 1 : 0;
}

/**
 * The mode's configured `uncertain`/`unmatched` attitude. `uncertain` means the
 * facts do not prove the effect; `unmatched` means no shell-policy rule covered
 * the unit.
 */
export function modeOverrideOpinions(
  mode: PermissionMode,
  units: readonly ChainUnitFacts[],
  policyOpinions: ReadonlyMap<string, UnitOpinion>,
  options: PolicyNodeOptions,
): ReadonlyMap<string, UnitOpinion> {
  const modePolicy = mode === "full-access" ? undefined : options.shellPolicy?.modes?.[mode];
  const overrides = new Map<string, UnitOpinion>();
  if (modePolicy === undefined) return overrides;
  for (const unit of units) {
    const uncertain = unit.access.some((fact) => fact.kind === "unknown");
    const policy = policyOpinions.get(unit.unitId);
    const unmatched = policy === undefined || policy.unmatched === true;
    const configured = uncertain ? modePolicy.uncertain : unmatched ? modePolicy.unmatched : undefined;
    if (configured === undefined) continue;
    overrides.set(unit.unitId, {
      decision: configured,
      reason: {
        code: uncertain ? "UNKNOWN_DENIED" : "MODE_ELEVATION_DENIED",
        detail: uncertain
          ? `the shell effect is uncertain in ${mode} mode`
          : `the shell policy has no matching rule in ${mode} mode`,
      },
    });
  }
  return overrides;
}

/**
 * The tool assessment's opinion. `block` tightens, `run` widens, and the
 * "I cannot prove it" routes carry no opinion at all.
 */
export async function assessmentOpinions(
  call: CallState,
  context: StepContext,
  options: PolicyNodeOptions,
): Promise<ReadonlyMap<string, UnitOpinion>> {
  const opinions = new Map<string, UnitOpinion>();
  if (options.resolveAssessment === undefined) return opinions;
  let assessment;
  try {
    assessment = await options.resolveAssessment(call, context);
  } catch (error) {
    // An assessment that cannot answer is not evidence of safety.
    const detail = error instanceof Error ? error.message : String(error);
    opinions.set("*", { decision: "ask", reason: { code: "APPROVAL_ERROR", detail } });
    return opinions;
  }
  if (assessment === null) return opinions;
  if (assessment.route === "block") {
    const code = assessment.cause === "explicit-rule"
      ? "RULE_DENIED"
      : assessment.cause === "shell-risk"
        ? "DANGER_DENIED"
        : assessment.cause === "shell-default-policy" || assessment.cause === "synthetic-floor"
          ? "MODE_ELEVATION_DENIED"
          : "UNKNOWN_DENIED";
    opinions.set("*", {
      decision: "deny",
      reason: { code, detail: `${assessment.cause}: ${assessment.reason}` },
    });
  }
  if (assessment.route === "run" && !isStrictApproval(options)) {
    opinions.set("*", { decision: "allow" });
  }
  return opinions;
}

export function isStrictApproval(options: PolicyNodeOptions): boolean {
  return (options.mode === "default" || options.mode === "auto-review") &&
    options.shellPolicy?.modes?.[options.mode]?.defaultPolicy === "ask";
}
