export const BUILTIN_STRUCTURE_ANALYSIS_NODE = "builtin/structure-analysis" as const;
export const BUILTIN_IDENTITY_NODE = "builtin/identity" as const;

export const BUILTIN_FRONT_PREFIX_NODES = [
  BUILTIN_STRUCTURE_ANALYSIS_NODE,
  BUILTIN_IDENTITY_NODE,
] as const;

/**
 * Config-only switches for the two shell-policy adapters. They are not chain
 * nodes: they select which adapter the policy node may consult, so the config
 * keeps accepting the ids while the chain has no node by those names.
 */
export const BUILTIN_OPTIONAL_FRONT_NODES = [
  "builtin/powershell",
  "builtin/external-command",
] as const;

/** The single front policy node: facts once, one responsibility chain, one decision per call. */
export const BUILTIN_POLICY_NODE = "builtin/policy" as const;
/** The session-memory link: applies remembered approvals and denials only. */
export const BUILTIN_SESSION_MEMORY_NODE = "builtin/session-memory" as const;

export const BUILTIN_FRONT_NODES = [
  ...BUILTIN_FRONT_PREFIX_NODES,
  BUILTIN_POLICY_NODE,
] as const;

export const BUILTIN_LLM_APPROVER_NODE = "builtin/llm-approver" as const;
export const BUILTIN_CLASSIFIER_APPROVER_NODE = "builtin/classifier-approver" as const;

export const BUILTIN_MODEL_NODES = [
  BUILTIN_LLM_APPROVER_NODE,
  BUILTIN_CLASSIFIER_APPROVER_NODE,
] as const;

export const BUILTIN_HUMAN_NODE = "builtin/human" as const;

export function isBuiltinModelNode(id: string): boolean {
  return (BUILTIN_MODEL_NODES as readonly string[]).includes(id);
}

export const BUILTIN_REVIEW_DEBUG_NODE = "builtin/review-debug" as const;
export const BUILTIN_OBSERVER_NODES = [BUILTIN_REVIEW_DEBUG_NODE] as const;
