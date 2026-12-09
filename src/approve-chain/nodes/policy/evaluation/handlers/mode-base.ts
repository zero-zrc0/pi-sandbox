/**
 * `mode-base` — the mode's baseline attitude (v4 §2, priority 0).
 *
 * This link answers one question only: "given this mode, what does the mode
 * itself think about this unit?" It never looks at danger rules, sensitive
 * paths or explicit rules — those are later links that tighten or replace this
 * baseline, and that is why `full-access` can no longer disable them.
 *
 * The access facts are the ones the analysis already proved. An unproven effect
 * is no opinion: the `policy` node turns an incomplete parse into an ask, and a
 * call whose links all abstain stays `unknown` (the publisher maps it to
 * `allow`, or `escalate` for a host-execution request).
 *
 * An explicit one-time elevation is an `escalate`: later grants cannot erase
 * that escalation, so the approval of its selected tier always goes through a
 * reviewer that may approve an escalation.
 */
import type { PermissionMode } from "../../../../../contracts";
import type { ApprovalContext, UnitAccessFact } from "../facts";
import type { Handler } from "../run";
import type { HandlerResult } from "../verdict";

export const MODE_BASE_PRIORITY = 0;

export interface ModeBaseOptions {
  readonly strictApproval?: boolean;
}

export function createModeBaseHandler(options: ModeBaseOptions = {}): Handler {
  return Object.freeze({
    id: "builtin/mode-base",
    priority: MODE_BASE_PRIORITY,
    evaluate: (context: ApprovalContext): HandlerResult => baseOpinion(context, options.strictApproval === true),
  });
}

function baseOpinion(context: ApprovalContext, strictApproval: boolean): HandlerResult {
  const { call, unit, mode } = context;
  if (context.channel === "normal" && call.parentToolCallId !== undefined) {
    return { action: "allow" };
  }
  if (call.hostExecutionRequest !== undefined) {
    const elevation = call.hostExecutionRequest.elevation;
    const facts = provenAccess(unit.access);
    if (elevation.tier === "default") {
      // A Default request widens the sandbox, so its effects must be proven:
      // unproven or unsafe facts fail closed, and external targets exceed it.
      if (facts.some(fact => fact.kind === "unknown" || fact.kind === "network" || fact.kind === "review")) {
        return { action: "deny", reason: { code: "MODE_ELEVATION_DENIED", detail: "elevation effects are unproven or unsafe" } };
      }
      if (facts.some(fact => fact.external === true || fact.externalDelete === true)) {
        return { action: "deny", reason: { code: "MODE_ELEVATION_DENIED", detail: "default elevation does not cover this scope" } };
      }
    }
    // A Host request is always reviewer-gated: even unproven or unsafe facts
    // stay reviewable, because the reviewer approves the exact command text.
    return {
      action: "escalate",
      reason: { code: "MODE_ELEVATION_DENIED", detail: `one-time ${elevation.tier} execution was requested in ${mode} mode` },
    };
  }
  if (mode === "full-access") return { action: "allow" };
  const facts = provenAccess(unit.access);
  if (mode === "read-only") return readOnlyOpinion(facts);
  if (
    call.toolName === "write" &&
    unit.rule?.origin === "session" &&
    unit.rule.decision === "allow" &&
    unit.access.length === 1 &&
    unit.access[0]?.kind === "write" &&
    unit.access[0].external === true &&
    unit.access[0].externalDelete !== true
  ) {
    return { action: "allow" };
  }
  return defaultOpinion(mode, facts, strictApproval);
}

/** No proven access is unproven, not "nothing to see". */
function provenAccess(facts: readonly UnitAccessFact[]): readonly UnitAccessFact[] {
  return facts.length === 0 ? [{ kind: "unknown" }] : facts;
}

function readOnlyOpinion(facts: readonly UnitAccessFact[]): HandlerResult {
  if (facts.some((fact) => fact.kind === "write")) {
    return { action: "deny", reason: { code: "MODE_READ_ONLY_DENIED", detail: "read-only mode forbids writes" } };
  }
  if (facts.some((fact) => fact.kind === "network")) {
    return { action: "deny", reason: { code: "MODE_READ_ONLY_DENIED", detail: "read-only mode forbids network access" } };
  }
  if (facts.some((fact) => fact.kind === "review")) {
    return { action: "ask", reason: { code: "MODE_READ_ONLY_DENIED", detail: "destructive work needs approval in read-only mode" } };
  }
  if (facts.some((fact) => fact.kind === "unknown")) {
    return { action: "ask", reason: { code: "MODE_READ_ONLY_DENIED", detail: "the effect is unproven in read-only mode" } };
  }
  if (isProvenLocal(facts)) return { action: "allow" };
  return { action: "ask", reason: { code: "MODE_READ_ONLY_DENIED", detail: "the effect is unproven in read-only mode" } };
}

function defaultOpinion(
  mode: PermissionMode,
  facts: readonly UnitAccessFact[],
  strictApproval: boolean,
): HandlerResult {
  if (facts.some((fact) => fact.externalDelete === true)) {
    return {
      action: "escalate",
      reason: { code: "MODE_ELEVATION_DENIED", detail: "external deletion needs approval" },
    };
  }
  if (facts.some((fact) => fact.kind === "network")) {
    return { action: "ask", reason: { code: "MODE_ELEVATION_DENIED", detail: "network access needs approval" } };
  }
  if (facts.some((fact) => fact.kind === "write" && fact.external === true)) {
    return {
      action: "escalate",
      reason: { code: "MODE_ELEVATION_DENIED", detail: "external writes need approval" },
    };
  }
  if (facts.some((fact) => fact.kind === "review")) {
    return { action: "ask", reason: { code: "MODE_ELEVATION_DENIED", detail: "destructive work needs approval" } };
  }
  if (facts.some((fact) => fact.kind === "unknown")) {
    // The policy node owns the incomplete-parse ask; an unproven effect on a
    // complete parse is no opinion, not a second guess at the same facts.
    return { action: "pass" };
  }
  if (isProvenLocal(facts)) {
    if (strictApproval) {
      return { action: "ask", reason: { code: "MODE_ELEVATION_DENIED", detail: "strict approval is required" } };
    }
    return { action: "allow" };
  }
  void mode;
  return { action: "pass" };
}

/**
 * Every direction proven and local: a mixed read+write command (`echo hi >
 * out.txt`) is as local as a pure read, so both allow.
 */
function isProvenLocal(facts: readonly UnitAccessFact[]): boolean {
  return facts.length > 0 && facts.every((fact) =>
    (fact.kind === "read" || fact.kind === "write") &&
    fact.external !== true &&
    fact.externalDelete !== true);
}
