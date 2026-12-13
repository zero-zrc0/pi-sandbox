/**
 * One call projected into the immutable facts the chain runs on.
 *
 * The chain cannot derive any of these itself. Shell facts come from the parse
 * views the analysis node collected, path access falls back to the legacy
 * derivation when a call has no shell view, rule facts come from the configured
 * rules, and the execution baseline comes from the host's per-call port. One
 * projection per call: handlers only read the result.
 */
import type { CallState } from "#approve-chain/contracts";
import type { BashProgramAnalysis } from "#approve-chain/nodes/policy/shell-policy";
import type { StepContext } from "#approve-chain/runtime/run-step-chain";
import type {
  ChainCallFacts,
  ChainUnitFacts,
  UnitAccessFact,
} from "#approve-chain/nodes/policy/evaluation/facts";
import type { DerivedContext, PolicyNodeOptions } from "#approve-chain/nodes/policy";
import { projectRuleFacts } from "#approve-chain/nodes/policy/facts/rules";
import { projectSensitiveFacts } from "#approve-chain/nodes/policy/facts/sensitive";
import { projectShellFacts } from "#approve-chain/nodes/policy/facts/shell";
import { readEffectiveBaseline } from "#approve-chain/nodes/per-call-ports";
import { legacyAccessByUnit } from "./legacy-access";

const UNKNOWN_ONLY: readonly UnitAccessFact[] = Object.freeze([Object.freeze({ kind: "unknown" })]);

export interface ProjectCallFactsInput {
  readonly call: CallState;
  readonly context: StepContext;
  readonly options: PolicyNodeOptions;
  readonly derived: DerivedContext;
}

export interface ProjectedCallFacts {
  readonly callFacts: ChainCallFacts;
  /** The parsed Bash view of this call, when the analysis node supplied one. */
  readonly bashAnalysis: BashProgramAnalysis | undefined;
}

export async function projectCallFacts(input: ProjectCallFactsInput): Promise<ProjectedCallFacts> {
  const { call, context, options, derived } = input;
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

  const effectiveBaseline = readEffectiveBaseline(call, options);
  const callFacts: ChainCallFacts = {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    ...(call.parentToolCallId === undefined ? {} : { parentToolCallId: call.parentToolCallId }),
    units,
    ...(effectiveBaseline === undefined ? {} : { effectiveBaseline }),
    ...(call.hostExecutionRequest === undefined
      ? {}
      : { hostExecutionRequest: call.hostExecutionRequest }),
  };
  return { callFacts, bashAnalysis: shell?.bashAnalysis };
}
