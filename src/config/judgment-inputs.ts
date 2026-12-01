/**
 * Judgment-input compilation (specs/host-integration.md §5).
 *
 * One effective configuration and the current agent's merged policy compile into
 * one immutable value: everything the approval chain reads from configuration.
 * The compilation is a pure function of the candidate snapshot the publication
 * is built from, so a published generation answers every later step from the
 * same inputs and never re-reads the live config owner.
 *
 * The compiler only shapes data. Rules and the default rule stay whatever
 * `PermissionManager.configSnapshot` synthesized for this agent, and the user
 * node kinds stay attached to the ids the node loader actually loaded.
 */
import type { EffectiveNode } from "#approve-core/effective-nodes";
import type { Rule } from "#approve-core/policy/rule";
import type { PowerShellParserLimits } from "#approve-core/utils/access-intent/powershell/parser";
import type { PolicyLoaderView } from "./policy-loader";
import type { ShellPolicy } from "./shell-policy-schema";
import type { ExecutionFilesystemPermissions } from "./execution-source-schema";
import type { ApprovalChainConfig } from "./schema";

/** Shell nodes whose enabled state decides whether their facts are collected. */
const SHELL_NODE_IDS = ["builtin/powershell", "builtin/external-command"] as const;

/** A user node's declared link kind; absent means `restriction`. */
export type UserNodeKind = "restriction" | "grant";

export interface JudgmentInputs {
  /** Config rules for the current agent; session rules stay per step. */
  readonly rules: readonly Rule[];
  readonly defaultRule: Rule;
  /** The declared command effects Bash consumes, kept in their project scope. */
  readonly commandEffects: Readonly<{ readonly project: unknown }>;
  readonly shellAnalysis: Partial<PowerShellParserLimits> | undefined;
  readonly piInfrastructureReadPaths: readonly string[];
  readonly shellPolicy: ShellPolicy | undefined;
  readonly executionFilesystem: ExecutionFilesystemPermissions | undefined;
  readonly enabledShellNodes: readonly string[];
  /** MCP server names used for target normalization only. */
  readonly mcpServerNames: readonly string[];
  /** Whether this generation grants the session workspace as a local path. */
  readonly sandboxEnabled: boolean;
  /** Link kind per loaded user node id. */
  readonly userNodeKinds: ReadonlyMap<string, UserNodeKind>;
}

/** The rule synthesis a compiled candidate reads; `PermissionManager` provides it. */
export interface JudgmentRuleSource {
  configSnapshot(
    policy: PolicyLoaderView,
    agent?: string,
  ): { readonly rules: readonly Rule[]; readonly defaultRule: Rule };
}

export interface JudgmentInputsInput {
  /** The candidate's effective configuration. */
  readonly configuration: ApprovalChainConfig;
  /** The nodes the loader actually published for this candidate. */
  readonly effectiveNodes: readonly EffectiveNode[];
  /** The current agent's merged policy. */
  readonly policy: PolicyLoaderView;
  readonly ruleSource: JudgmentRuleSource;
  readonly agent?: string;
}

export function compileJudgmentInputs(input: JudgmentInputsInput): JudgmentInputs {
  const { rules, defaultRule } = input.ruleSource.configSnapshot(input.policy, input.agent);
  const userNodeKinds = new Map<string, UserNodeKind>();
  const enabledShellNodes: string[] = [];
  for (const node of input.effectiveNodes) {
    if (node.position === "user" && node.handlerKind !== null && node.handlerKind !== undefined) {
      userNodeKinds.set(node.id, node.handlerKind);
    }
    if (node.enabled && (SHELL_NODE_IDS as readonly string[]).includes(node.id)) {
      enabledShellNodes.push(node.id);
    }
  }
  const shellPolicy = input.configuration.policy?.shell;
  return Object.freeze({
    rules: Object.freeze([...rules]),
    defaultRule,
    commandEffects: Object.freeze({ project: input.configuration.commandEffects ?? {} }),
    shellAnalysis: shellPolicy?.analysis,
    piInfrastructureReadPaths: Object.freeze([...(input.configuration.piInfrastructureReadPaths ?? [])]),
    shellPolicy,
    executionFilesystem: input.configuration.execution.filesystem,
    enabledShellNodes: Object.freeze(enabledShellNodes),
    mcpServerNames: Object.freeze([...input.policy.mcpServerNames]),
    sandboxEnabled: input.configuration.experimental.sandboxEnabled,
    userNodeKinds,
  });
}
