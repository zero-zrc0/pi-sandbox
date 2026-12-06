import type { EffectiveNode } from "./effective-nodes";
import {
  BUILTIN_CLASSIFIER_APPROVER_NODE,
  BUILTIN_HUMAN_NODE,
  BUILTIN_IDENTITY_NODE,
  BUILTIN_LLM_APPROVER_NODE,
  BUILTIN_POLICY_NODE,
  BUILTIN_REVIEW_DEBUG_NODE,
  BUILTIN_SESSION_MEMORY_NODE,
  BUILTIN_STRUCTURE_ANALYSIS_NODE,
} from "./node-ids";

/**
 * Display-only metadata for the built-in approval nodes, shown in the
 * permission settings dialog. Custom nodes carry their own `description`
 * from the configuration instead.
 *
 * The policy node is the only front link that decides; the two shell-policy
 * entries are config switches for the adapters the policy node consults, not
 * chain nodes.
 */
export const BUILTIN_NODE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  [BUILTIN_STRUCTURE_ANALYSIS_NODE]: "Analyzes tool calls to understand command structure and access intent.",
  [BUILTIN_IDENTITY_NODE]: "Resolves the acting agent identity for policy evaluation.",
  [BUILTIN_POLICY_NODE]: "Runs the responsibility chain: facts once, then one composed decision per call.",
  "builtin/powershell": "Enables the shell-policy adapter for PowerShell commands.",
  "builtin/external-command": "Enables the shell-policy adapter for external commands.",
  [BUILTIN_LLM_APPROVER_NODE]: "Reviews requests with a configured LLM model.",
  [BUILTIN_CLASSIFIER_APPROVER_NODE]: "Reviews requests with a local decision classifier.",
  [BUILTIN_SESSION_MEMORY_NODE]: "Applies remembered session approvals and denials.",
  [BUILTIN_HUMAN_NODE]: "Asks the user to approve or deny the request.",
  [BUILTIN_REVIEW_DEBUG_NODE]: "Records approval-chain diagnostics without affecting decisions.",
};

/** One-line description of a node for display; custom nodes may override it. */
export function describeNode(node: Pick<EffectiveNode, "id" | "description">): string {
  return node.description ?? BUILTIN_NODE_DESCRIPTIONS[node.id] ?? "Custom approval node.";
}
