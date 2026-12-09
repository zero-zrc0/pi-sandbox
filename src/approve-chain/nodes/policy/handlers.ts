/**
 * The chain handler list of the policy node.
 *
 * The order is the responsibility order, not the declaration order: the mode
 * base first, then the mode's `uncertain`/`unmatched` attitude, then the
 * execution baseline (the one restriction the host computes itself), then the
 * default chain handlers, then the tightening opinions before the widening
 * ones, and finally the sandbox default run.
 */
import type { Handler } from "#approve-chain/nodes/policy/evaluation/run";
import type { UnitOpinion } from "#approve-chain/nodes/policy/evaluation/handlers/opinions";
import type { PolicyNodeOptions } from "#approve-chain/nodes/policy";
import { createDefaultChainHandlers } from "#approve-chain/nodes/policy/evaluation/defaults";
import { createEffectiveBaselineHandler } from "#approve-chain/nodes/policy/evaluation/handlers/effective-baseline";
import { createModeBaseHandler } from "#approve-chain/nodes/policy/evaluation/handlers/mode-base";
import {
  createModeOverrideHandler,
  createOpinionGrantHandler,
  createOpinionRestrictionHandler,
  ASSESSMENT_GRANT_PRIORITY,
  ASSESSMENT_RESTRICTION_PRIORITY,
  SHELL_POLICY_GRANT_PRIORITY,
  SHELL_POLICY_RESTRICTION_PRIORITY,
} from "#approve-chain/nodes/policy/evaluation/handlers/opinions";
import { isStrictApproval } from "./opinions";

export interface PolicyHandlersInput {
  readonly policyOpinions: ReadonlyMap<string, UnitOpinion>;
  readonly modeOverrides: ReadonlyMap<string, UnitOpinion>;
  readonly assessment: ReadonlyMap<string, UnitOpinion>;
  readonly options: PolicyNodeOptions;
  /** C2: bound to this call's receipt; absent when the host cannot confine. */
  readonly sandboxHandler?: Handler;
}

export function buildHandlers(input: PolicyHandlersInput): readonly Handler[] {
  const { policyOpinions, modeOverrides, assessment, options, sandboxHandler } = input;
  const strictApproval = isStrictApproval(options);
  return [
    createModeBaseHandler({ strictApproval }),
    createModeOverrideHandler({ overrides: modeOverrides }),
    createEffectiveBaselineHandler({
      cwd: options.cwd ?? process.cwd(),
      platform: options.platform ?? process.platform,
    }),
    ...createDefaultChainHandlers().filter((handler) =>
      handler.id !== "builtin/mode-base"),
    createOpinionRestrictionHandler({
      id: "builtin/shell-policy-restrict",
      priority: SHELL_POLICY_RESTRICTION_PRIORITY,
      opinions: policyOpinions,
    }),
    createOpinionGrantHandler({
      id: "builtin/shell-policy-grant",
      priority: SHELL_POLICY_GRANT_PRIORITY,
      opinions: policyOpinions,
    }),
    createOpinionRestrictionHandler({
      id: "builtin/assessment-restrict",
      priority: ASSESSMENT_RESTRICTION_PRIORITY,
      opinions: assessment,
    }),
    createOpinionGrantHandler({
      id: "builtin/assessment-grant",
      priority: ASSESSMENT_GRANT_PRIORITY,
      opinions: assessment,
    }),
    ...(sandboxHandler === undefined ? [] : [sandboxHandler]),
  ];
}
