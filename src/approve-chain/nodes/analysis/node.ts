import type { StepInput, StepState, UnitState } from "#approve-chain/contracts";
import type { JudgmentInputs } from "#config/judgment-inputs";
import type { StepAnalysis } from "#approve-chain/services/tool-analysis/analysis-cache";
import type { StepPreparationInput, StepPreparationDependencies } from "#approve-chain/services/node-loader/step-nodes";
import { ApprovalNode } from "../approval-node";
import type { StepContext } from "../../runtime/run-step-chain";
import { BUILTIN_STRUCTURE_ANALYSIS_NODE } from "../ids";
import { prepareAnalyzedCalls } from "#approve-chain/contracts/prepare";
import { withCallAnalysis } from "#approve-chain/runtime/call-analysis";
import { readBashFacts } from "#approve-chain/nodes/analysis/bash-facts";
import { readPowerShellFacts } from "#approve-chain/nodes/analysis/powershell-facts";

/** The fixed context one step's analysis resolves against. */
export interface AnalysisStepInput {
  readonly cwd: string;
  /** The published judgment inputs of this step's runtime. */
  readonly judgment: JudgmentInputs;
  readonly signal?: AbortSignal;
}

/**
 * Per-step analysis: the structure units the chain starts from and the shared
 * evaluator and program providers the chain nodes read. Both answer the same
 * capture from one analysis, so a step parses its calls once.
 */
export interface AnalysisPort {
  analyze(capture: StepInput, input: AnalysisStepInput): Promise<ReadonlyMap<string, readonly UnitState[]>>;
  stepAnalysis(capture: StepInput, input: AnalysisStepInput): StepAnalysis;
}

type AnalysisResult =
  | { kind: "failed"; reason: string }
  | { kind: "ready"; state: StepState; shared: StepAnalysis };

export class AnalysisNode extends ApprovalNode<StepContext> {
  constructor() {
    super({ id: BUILTIN_STRUCTURE_ANALYSIS_NODE });
  }

  async analyze(input: StepPreparationInput, dependencies: StepPreparationDependencies): Promise<AnalysisResult> {
    const fail = (reason: string): AnalysisResult => ({ kind: "failed", reason });
    const judgment = input.publication.judgmentInputs;
    const { analysis } = dependencies;
    const at = { cwd: input.cwd, judgment, signal: input.signal };

    let shared: StepAnalysis;
    try {
      shared = analysis.stepAnalysis(input.capture, at);
    } catch (error) {
      if (input.cancelled()) return fail("evidence-changed");
      dependencies.auditError(input.sessionId, "analysis", error);
      return fail("analysis-failed");
    }

    let callUnits: ReadonlyMap<string, readonly UnitState[]>;
    try {
      callUnits = await analysis.analyze(input.capture, at);
    } catch (error) {
      if (input.cancelled()) return fail("evidence-changed");
      dependencies.auditError(input.sessionId, "analysis", error);
      return fail("analysis-failed");
    }
    if (!input.isCurrent()) return fail("evidence-changed");
    if (callUnits.size === 0) return fail("analysis-failed");
    if (!input.evidenceCurrent()) return fail("evidence-changed");

    const prepared = prepareAnalyzedCalls(input.capture, callUnits);
    if (!prepared.ok) return fail(prepared.reason);

    const calls = await Promise.all(prepared.state.calls.map(async call => {
      const [bashProgram, powerShellProgram] = await Promise.all([
        readBashFacts(call, shared.bashPrograms),
        readPowerShellFacts(call, shared.powershellPrograms, input.cwd),
      ]);
      const selectedFilePath = input.selectedFileTargets?.[call.toolCallId]?.resolvedPath;
      return withCallAnalysis(call, {
        cwd: input.cwd,
        ...(bashProgram === undefined ? {} : { bashProgram }),
        ...(powerShellProgram === undefined ? {} : { powerShellProgram }),
        ...(selectedFilePath === undefined ? {} : { selectedFilePath }),
      });
    }));
    if (!input.isCurrent() || !input.evidenceCurrent()) return fail("evidence-changed");

    return { kind: "ready", shared, state: Object.freeze({ ...prepared.state, calls: Object.freeze(calls) }) };
  }

  evaluate(context: StepContext) {
    if (context.state.calls.some(call => !call.units.length)) {
      throw new Error("Missing analysis units");
    }
    return { decisions: [] };
  }
}
