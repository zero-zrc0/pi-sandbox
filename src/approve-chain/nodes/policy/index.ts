/**
 * The policy node — the one front node that decides (v4 §9.2).
 *
 * It replaces the separate rules / assessment / shell-policy / mode decision
 * nodes: the facts are projected once per call, the responsibility chain runs
 * over them, and exactly one decision per call is submitted. No later front
 * node can overwrite those decisions; user nodes may still replace them within
 * the call state machine.
 *
 * What it does not do: it does not analyze the step (the structure-analysis node
 * already did), does not execute anything, and does not resolve asks (the model
 * and human nodes still do that).
 *
 * Sources and where their opinion went:
 *
 * | source | chain link |
 * |---|---|
 * | mode | `mode-base`, plus `mode-override` for the configured `uncertain`/`unmatched` attitudes |
 * | explicit rules | `explicit-rules-restrict` / `explicit-rules-grant` |
 * | shell policy (`builtin/powershell`, `builtin/external-command`) | restriction / grant over the per-unit policy opinion |
 * | tool assessment | `block` → restriction, `run` → grant, `review`/`defer` → no opinion |
 * | danger families | `danger-intent` |
 * | sensitive paths | `sensitive-paths` |
 * | nothing | the call stays `unknown`; the publisher maps it to `allow` |
 *
 * The node owns the two call-level facts the chain cannot derive:
 *
 * - an incomplete shell parse is an ask, because the facts cannot prove what the
 *   command does;
 * - the host-execution upgrade (ask → escalate) is applied by the contract, so
 *   the node does not need to special-case it.
 *
 * This module is the orchestration only: `projectCallFacts` builds the facts,
 * `opinions` states what each source thinks, `handlers` orders the chain links,
 * `parse-failure`, `sandbox-run` and `legacy-access` own the three shared
 * singular judgments.
 */
import type {
  CallDecisionEntry,
  CallState,
} from "#approve-chain/contracts";
import type { ChainNode, ExecutionBaselinePort, StepContext } from "#approve-chain/runtime/run-step-chain";
import type { ChainCallFacts, ChainChannel } from "#approve-chain/nodes/policy/evaluation/facts";
import type { PermissionMode } from "../../../contracts";
import type { ShellPolicy } from "#config/shell-policy-schema";
import type { ShellPolicyPathVariables } from "#approve-chain/services/policy/shell-policy/evaluate";
import type { ExecutionFilesystemPermissions } from "#config/execution-source-schema";
import type { Rule, RuleEvaluator } from "#approve-chain/services/policy/rule";
import type { PathFlavor } from "#approve-chain/services/path/path-flavor";
import type { BashProgramProvider } from "#approve-chain/nodes/analysis";
import type { AssessmentResolver } from "#approve-chain/nodes/policy/assessment";
import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import { isMcpDiscoveryCall } from "#approve-chain/services/tool-analysis/access-intent/mcp-targets";
import { decideCall } from "#approve-chain/nodes/policy/evaluation/index";
import { BUILTIN_POLICY_NODE } from "#approve-chain/nodes/ids";
import { projectCallFacts } from "./call-facts";
import { buildHandlers } from "./handlers";
import { assessmentOpinions, modeOverrideOpinions, shellPolicyOpinions } from "./opinions";
import { parseFailureReason } from "./parse-failure";
import { sandboxDefaultRunHandler } from "./sandbox-run";

export const POLICY_NODE_ID = BUILTIN_POLICY_NODE;

export interface PolicyNodeOptions {
  readonly mode: PermissionMode;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
  readonly rules: readonly Rule[];
  readonly evaluator?: RuleEvaluator;
  readonly flavor?: PathFlavor;
  readonly mcpTargets?: (call: CallState) => readonly string[];
  readonly mcpDiscovery?: boolean;
  readonly resolveAssessment?: AssessmentResolver;
  readonly shellPolicy?: ShellPolicy;
  readonly shellPathVariables?: ShellPolicyPathVariables;
  readonly additionalLocalPaths?: readonly string[];
  readonly enabledShellNodes?: readonly string[];
  readonly executionFilesystem?: ExecutionFilesystemPermissions;
  readonly getBashProgram?: BashProgramProvider;
  readonly workspaceRoot?: string;
  readonly workspaceBulkDeleteAction?: "deny" | "ask";
  /**
   * The execution layer's per-call file reach. The policy node reads only this
   * field: a remembered human review is applied by the session-memory node, not
   * here, and the two inputs are separate ports. Absent in `full-access`.
   */
  readonly executionBaseline?: ExecutionBaselinePort;
  /**
   * C2: what the execution layer can confine. Present only when the host holds a
   * live sandbox session; the mode's `shellPolicy.modes.<mode>.defaultPolicy`
   * still has to opt in, and the receipt is validated from these claims.
   */
  readonly sandboxRun?: SandboxRunCapability;
  /** Host-owned learned rules use these same projected access facts. */
  readonly projectRules?: (input: { readonly call: CallState; readonly facts: ChainCallFacts;
    readonly step: StepContext }) => Promise<"allow" | "deny" | "none">;
}

export interface SandboxRunCapability {
  readonly backend: string;
  readonly available: boolean;
  readonly networkPolicy: "none" | "proxied";
  readonly planRevision: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
}

/** The working facts the node derives once: one fixed project directory. */
export interface DerivedContext {
  readonly platform: NodeJS.Platform;
  readonly cwd: string;
  readonly workspaceRoot: string;
}

/**
 * The fixed front policy node. Its position is the caller's responsibility:
 * the host binds it after `builtin/identity`, so user priority cannot move it.
 */
export function createPolicyNode(options: PolicyNodeOptions): ChainNode {
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const derived: DerivedContext = {
    platform,
    cwd,
    workspaceRoot: options.workspaceRoot ?? cwd,
  };
  return createBuiltinApprovalNode(POLICY_NODE_ID, {
    evaluate: async (context: StepContext) => {
      const decisions: CallDecisionEntry[] = [];
      for (const call of context.state.calls) {
        if (call.decision === "deny") continue;
        const decision = await decideOneCall(call, context, options, derived);
        if (decision !== undefined) decisions.push(decision);
      }
      return { decisions };
    },
  });
}

async function decideOneCall(
  call: CallState,
  context: StepContext,
  options: PolicyNodeOptions,
  derived: DerivedContext,
): Promise<CallDecisionEntry | undefined> {
  if (options.mcpDiscovery === true && call.hostExecutionRequest === undefined &&
    isMcpDiscoveryCall(call.toolName, call.arguments)) {
    return { toolCallId: call.toolCallId, decision: "allow" };
  }

  const { callFacts, bashAnalysis } = await projectCallFacts({ call, context, options, derived });

  const policyOpinions = shellPolicyOpinions(call, context, options, derived.platform, bashAnalysis);
  const modeOverrides = modeOverrideOpinions(options.mode, callFacts.units, policyOpinions, options);
  const channel: ChainChannel = call.hostExecutionRequest === undefined ? "normal" : "elevation";
  const assessment = await assessmentOpinions(call, context, options);
  const sandboxHandler = await sandboxDefaultRunHandler(callFacts, call, context, options);

  const result = await decideCall(callFacts, {
    mode: options.mode,
    channel,
    handlers: buildHandlers({
      policyOpinions,
      modeOverrides,
      assessment,
      options,
      ...(sandboxHandler === undefined ? {} : { sandboxHandler }),
    }),
    signal: context.signal,
  });

  if (result.fault !== undefined) {
    // The runtime turns this into its call-level fault fallback, which is the
    // existing fail-closed behavior for a broken node.
    throw new Error(`${result.fault.handlerId}: ${result.fault.reason}`);
  }

  const verdict = result.verdict;
  if (verdict.state === "deny") {
    return {
      toolCallId: call.toolCallId,
      decision: "deny",
      reason: verdict.reason ?? { code: "UNKNOWN_DENIED", detail: "no handler supplied a denial reason" },
    };
  }
  const parseFailure = await parseFailureReason(call, context, options);
  const learned = call.hostExecutionRequest === undefined
    ? await options.projectRules?.({ call, facts: callFacts, step: context })
    : undefined;
  if (learned === "deny") {
    return { toolCallId: call.toolCallId, decision: "deny", reason: { code: "RULE_DENIED", detail: "project rule denied this call" } };
  }
  if (parseFailure !== undefined && (verdict.state === "allow" || verdict.state === "unknown")) {
    // An incomplete parse cannot prove what the command does. The ask is a
    // normal decision: a user node may still replace it.
    return { toolCallId: call.toolCallId, decision: "ask", reason: parseFailure };
  }
  if (learned === "allow" && verdict.state === "ask" && parseFailure === undefined) {
    return { toolCallId: call.toolCallId, decision: "allow" };
  }
  if (verdict.state === "allow") {
    return { toolCallId: call.toolCallId, decision: "allow" };
  }
  if (verdict.state === "ask" || verdict.state === "escalate") {
    return {
      toolCallId: call.toolCallId,
      decision: verdict.state,
      reason: verdict.reason ?? { code: "UNKNOWN_DENIED", detail: "no handler supplied a decision reason" },
    };
  }
  // Still unknown: no rule matched and no failure. The publisher maps it to
  // allow, or to escalate when the call carries a host-execution request.
  return undefined;
}
