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
 */
import type {
  CallDecisionEntry,
  CallState,
  Reason,
  UnitState,
} from "#approve-core/contracts";
import type { ChainNode, SessionReviewPort, StepContext } from "#approve-core/runtime";
import { createBuiltinApprovalNode } from "#approve-core/approval-node";
import type { PermissionMode } from "../../../contracts";
import type { ShellPolicy } from "#config/shell-policy-schema";
import type { ShellPolicyPathVariables } from "#approve-core/policy/shell-policy/evaluate";
import type { ExecutionFilesystemPermissions } from "#config/execution-source-schema";
import type { Rule, RuleEvaluator } from "#approve-core/policy/rule";
import type { PathFlavor } from "#approve-core/utils/path/path-flavor";
import type { BashProgramProvider } from "#approve-core/nodes/analysis";
import type { AssessmentResolver } from "#approve-core/nodes/assessment";
import { deriveAccessFacts } from "#approve-core/nodes/mode";
import { shellPolicyUnitDecisions, type BashProgramAnalysis, type ShellPolicyUnitOpinion } from "#approve-core/nodes/shell-policy";
import { decideCall } from "#approve-core/chain/decide";
import { createDefaultChainHandlers } from "#approve-core/chain/defaults";
import { createModeBaseHandler } from "#approve-core/chain/handlers/mode-base";
import { createEffectiveBaselineHandler } from "#approve-core/chain/handlers/effective-baseline";
import {
  createModeOverrideHandler,
  createOpinionGrantHandler,
  createOpinionRestrictionHandler,
  ASSESSMENT_GRANT_PRIORITY,
  ASSESSMENT_RESTRICTION_PRIORITY,
  SHELL_POLICY_GRANT_PRIORITY,
  SHELL_POLICY_RESTRICTION_PRIORITY,
  type UnitOpinion,
} from "#approve-core/chain/handlers/opinions";
import { createSandboxDefaultRunHandler } from "#approve-core/chain/handlers/sandbox-default-run";
import { chainCallDigest, createSandboxReceipt } from "#approve-core/chain/receipt";
import type { ChainCallFacts, ChainChannel, ChainUnitFacts, UnitAccessFact } from "#approve-core/chain/facts";
import type { Handler } from "#approve-core/chain/run";
import { projectRuleFacts } from "#approve-core/chain/facts/rules";
import { projectSensitiveFacts } from "#approve-core/chain/facts/sensitive";
import { projectShellFacts } from "#approve-core/chain/facts/shell";
import { isMcpDiscoveryCall } from "#approve-core/utils/access-intent/mcp-targets";
import { BUILTIN_POLICY_NODE } from "#approve-core/node-ids";

export const POLICY_NODE_ID = BUILTIN_POLICY_NODE;

const BASH_TOOL_NAMES: ReadonlySet<string> = new Set(["bash", "shell"]);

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
   * The host's session memory. Its deny is stored as a review in the
   * session-memory node; the policy node only reads the effective filesystem
   * baseline the same port computes. Absent in `full-access`.
   */
  readonly sessionReviews?: SessionReviewPort;
  /**
   * C2: what the execution layer can confine. Present only when the host holds a
   * live sandbox session; the mode's `shellPolicy.modes.<mode>.defaultPolicy`
   * still has to opt in, and the per-call receipt is issued and validated here
   * from these claims plus the frozen call digest.
   */
  readonly sandboxRun?: SandboxRunCapability;
}

export interface SandboxRunCapability {
  readonly backend: string;
  readonly available: boolean;
  readonly networkPolicy: "none" | "proxied";
  readonly planRevision: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
}

/**
 * The fixed front policy node. Its position is the caller's responsibility:
 * the host binds it after `builtin/identity`, so user priority cannot move it.
 */
export function createPolicyNode(options: PolicyNodeOptions): ChainNode {
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  return createBuiltinApprovalNode(POLICY_NODE_ID, {
    evaluate: async (context: StepContext) => {
      const decisions: CallDecisionEntry[] = [];
      for (const call of context.state.calls) {
        if (call.decision === "deny") continue;
        const decision = await decideOneCall(call, context, options, {
          platform,
          cwd,
          workspaceRoot: options.workspaceRoot ?? cwd,
        });
        if (decision !== undefined) decisions.push(decision);
      }
      return { decisions };
    },
  });
}

interface DerivedContext {
  readonly platform: NodeJS.Platform;
  readonly cwd: string;
  readonly workspaceRoot: string;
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
  const shell = await projectShellFacts({
    call,
    ...(context.bashPrograms?.[call.toolCallId] === undefined
      ? {}
      : { bashView: context.bashPrograms[call.toolCallId] }),
    ...(context.powershellPrograms?.[call.toolCallId] === undefined
      ? {}
      : { powershellView: context.powershellPrograms[call.toolCallId] }),
    options: {
      platform: derived.platform,
      cwd: derived.cwd,
      workspaceRoot: derived.workspaceRoot,
      ...(options.shellPolicy === undefined ? {} : { shellPolicy: options.shellPolicy }),
      ...(options.shellPathVariables === undefined
        ? {}
        : { shellPathVariables: options.shellPathVariables }),
      ...(options.additionalLocalPaths === undefined
        ? {}
        : { additionalLocalPaths: options.additionalLocalPaths }),
      ...(options.enabledShellNodes === undefined
        ? {}
        : { enabledShellNodes: options.enabledShellNodes }),
      ...(options.executionFilesystem === undefined ? {} : { executionFilesystem: options.executionFilesystem }),
      ...(options.workspaceBulkDeleteAction === undefined
        ? {}
        : { workspaceBulkDeleteAction: options.workspaceBulkDeleteAction }),
    },
  });

  const accessByUnit = shell?.access ?? await legacyAccessByUnit(call, options, derived);
  const dangers = shell?.dangers ?? [];
  const ruleFacts = await projectRuleFacts({
    call,
    context,
    access: accessByUnit,
    options: {
      rules: options.rules,
      ...(options.evaluator === undefined ? {} : { evaluator: options.evaluator }),
      ...(options.flavor === undefined ? {} : { flavor: options.flavor }),
      ...(options.mcpTargets === undefined ? {} : { mcpTargets: options.mcpTargets }),
      ...(options.getBashProgram === undefined
        ? {}
        : { getBashProgram: options.getBashProgram }),
    },
  });

  const units: ChainUnitFacts[] = call.units.map((unit) => {
    const access = accessByUnit.get(unit.unitId) ?? UNKNOWN_ONLY;
    const unitDangers = dangers.filter((hit) =>
      hit.unitIds.length === 0 || hit.unitIds.includes(unit.unitId));
    const rule = ruleFacts.get(unit.unitId);
    return {
      unitId: unit.unitId,
      toolName: call.toolName,
      access,
      dangers: unitDangers,
      ...(rule === undefined ? {} : { rule }),
      sensitive: projectSensitiveFacts({
        call,
        access,
        cwd: derived.cwd,
        platform: derived.platform,
      }),
    };
  });

  const sessionMemory = await sessionMemoryForCall(call, options);
  const callFacts: ChainCallFacts = {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    ...(call.parentToolCallId === undefined ? {} : { parentToolCallId: call.parentToolCallId }),
    units,
    ...(sessionMemory?.effectiveBaseline === undefined
      ? {}
      : { effectiveBaseline: sessionMemory.effectiveBaseline }),
    ...(call.hostExecutionRequest === undefined
      ? {}
      : { hostExecutionRequest: call.hostExecutionRequest }),
  };

  const policyOpinions = shellPolicyOpinions(call, context, options, derived.platform, shell?.bashAnalysis);
  const modeOverrides = modeOverrideOpinions(options.mode, units, policyOpinions, options);
  const channel: ChainChannel = call.hostExecutionRequest === undefined ? "normal" : "elevation";
  const assessment = await assessmentOpinions(call, context, options);
  const sandboxHandler = await sandboxDefaultRunHandler(callFacts, call, context, options);

  const result = await decideCall(callFacts, {
    mode: options.mode,
    channel,
    handlers: buildHandlers(policyOpinions, modeOverrides, assessment, options, sandboxHandler),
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
  if (parseFailure !== undefined && (verdict.state === "allow" || verdict.state === "unknown")) {
    // An incomplete parse cannot prove what the command does. The ask is a
    // normal decision: a user node may still replace it.
    return { toolCallId: call.toolCallId, decision: "ask", reason: parseFailure };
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

const UNKNOWN_ONLY: readonly UnitAccessFact[] = Object.freeze([Object.freeze({ kind: "unknown" })]);

/** Path tools and shell calls without a parsed view fall back to the old derivation. */
async function legacyAccessByUnit(
  call: CallState,
  options: PolicyNodeOptions,
  derived: DerivedContext,
): Promise<ReadonlyMap<string, readonly UnitAccessFact[]>> {
  const facts = await deriveAccessFacts(call, {
    cwd: derived.cwd,
    platform: derived.platform,
    ...(options.getBashProgram === undefined ? {} : { getBashProgram: options.getBashProgram }),
    ...(options.executionFilesystem === undefined ? {} : { executionFilesystem: options.executionFilesystem }),
    ...(options.additionalLocalPaths === undefined ? {} : { additionalLocalPaths: options.additionalLocalPaths }),
  });
  return new Map(call.units.map((unit) => [unit.unitId, facts]));
}

/** The configured shell policy, as one opinion per unit (deny > ask > allow). */
function shellPolicyOpinions(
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
      if (decision.decision === "escalate") continue;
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
function modeOverrideOpinions(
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
async function assessmentOpinions(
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

function isStrictApproval(options: PolicyNodeOptions): boolean {
  return (options.mode === "default" || options.mode === "auto-review") &&
    options.shellPolicy?.modes?.[options.mode]?.defaultPolicy === "ask";
}

function buildHandlers(
  policyOpinions: ReadonlyMap<string, UnitOpinion>,
  modeOverrides: ReadonlyMap<string, UnitOpinion>,
  assessment: ReadonlyMap<string, UnitOpinion>,
  options: PolicyNodeOptions,
  sandboxHandler: Handler | undefined,
): readonly Handler[] {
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

/**
 * The host's session memory, read once per call. A memory failure never decides
 * a call: an exception or a missing answer is "no opinion".
 */
async function sessionMemoryForCall(
  call: CallState,
  options: Pick<PolicyNodeOptions, "mode" | "sessionReviews">,
): Promise<Awaited<ReturnType<SessionReviewPort>> | undefined> {
  if (options.mode === "full-access") return undefined;
  const port = options.sessionReviews;
  if (port === undefined) return undefined;
  let decision;
  try {
    decision = await port({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      ...(call.parentToolCallId === undefined ? {} : { parentToolCallId: call.parentToolCallId }),
      arguments: call.arguments,
    });
  } catch {
    return undefined;
  }
  return decision;
}

/**
 * Whether this call's shell parse is incomplete. Parse failure, partial parse
 * and path-resolution failure are all treated as parse failure: the policy node
 * asks instead of trusting facts it could not derive.
 */
async function parseFailureReason(
  call: CallState,
  context: StepContext,
  options: PolicyNodeOptions,
): Promise<Reason | undefined> {
  if (call.toolName === "powershell") {
    const view = context.powershellPrograms?.[call.toolCallId];
    if (view === undefined) {
      return { code: "UNKNOWN_DENIED", detail: "the PowerShell command could not be parsed" };
    }
    if (!view.result.ok) {
      return { code: "UNKNOWN_DENIED", detail: "the PowerShell command could not be parsed" };
    }
    if (view.result.summary.completeness !== "complete") {
      return { code: "UNKNOWN_DENIED", detail: "the PowerShell command was only partially parsed" };
    }
    return undefined;
  }
  if (!BASH_TOOL_NAMES.has(call.toolName)) return undefined;

  const view = context.bashPrograms?.[call.toolCallId];
  if (view !== undefined) {
    if (!view.parsed) {
      return { code: "UNKNOWN_DENIED", detail: "the shell command could not be parsed" };
    }
    if (view.parseUnresolved) {
      return { code: "UNKNOWN_DENIED", detail: "the shell command was only partially parsed" };
    }
    return undefined;
  }
  if (options.getBashProgram === undefined) return undefined;
  try {
    const program = await options.getBashProgram(call);
    if (program === undefined) return undefined;
    if (!program.parsed) {
      return { code: "UNKNOWN_DENIED", detail: "the shell command could not be parsed" };
    }
    if (program.parseUnresolved) {
      return { code: "UNKNOWN_DENIED", detail: "the shell command was only partially parsed" };
    }
  } catch {
    return { code: "UNKNOWN_DENIED", detail: "the shell command could not be parsed" };
  }
  return undefined;
}

/** How long a C2 receipt stays valid; it is issued and checked in one decision. */
const SANDBOX_RECEIPT_TTL_MS = 60_000;

/**
 * C2 (`sandbox-default-run`, priority 60): when strict approval is off and the
 * host reports a working backend, the chain binds this call to a sandbox receipt
 * that may resolve a clean unknown. Existing asks, escalations and denies remain
 * unchanged.
 */
async function sandboxDefaultRunHandler(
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

/** The unit state is analysis metadata only; kept for callers that read it. */
export type PolicyUnitState = UnitState;
