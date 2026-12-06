/**
 * Front bindings of the responsibility chain: analysis, identity, policy.
 *
 * The three former decision nodes (`builtin/rules`, `builtin/assessment`,
 * `builtin/powershell`/`external-command`, `builtin/mode`) are now links inside
 * `builtin/policy`; their configured ids stay accepted by the config layer.
 *
 * The order is frozen here rather than derived from config: a user priority must
 * never move the chain behind a user node, and `orderChainNodes` keeps every
 * `front` binding ahead of the `user` section.
 */
import type { NodeBinding } from "#approve-core/runtime";
import { createStructureAnalysisNode } from "#approve-core/nodes/analysis";
import { createIdentityNode, type IdentityNodeOptions } from "#approve-core/nodes/identity";
import { createPolicyNode, type PolicyNodeOptions } from "#approve-core/nodes/policy";
import { BUILTIN_POLICY_NODE } from "#approve-core/node-ids";

/** Frozen front order of the responsibility chain. */
export const CHAIN_FRONT_NODE_IDS = [
  "builtin/structure-analysis",
  "builtin/identity",
  BUILTIN_POLICY_NODE,
] as const;

export interface ChainFrontNodeOptions {
  readonly identity?: IdentityNodeOptions;
  readonly policy: PolicyNodeOptions;
}

export function createChainFrontBindings(
  options: ChainFrontNodeOptions,
): readonly NodeBinding[] {
  const bindings: NodeBinding[] = [
    { node: createStructureAnalysisNode(), position: "front", priority: null },
    { node: createIdentityNode(options.identity), position: "front", priority: null },
    { node: createPolicyNode(options.policy), position: "front", priority: null },
  ];
  const actual = bindings.map((binding) => binding.node.id);
  if (
    actual.length !== CHAIN_FRONT_NODE_IDS.length ||
    actual.some((id, index) => id !== CHAIN_FRONT_NODE_IDS[index])
  ) {
    throw new Error("chain front node order does not match the frozen contract");
  }
  return Object.freeze(bindings);
}
