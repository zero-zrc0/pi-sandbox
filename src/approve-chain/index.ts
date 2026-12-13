/**
 * Approval-chain entry point.
 *
 * The Pi host runs each approval step through `runApprovalChain`.
 */
import { runStepChain, type RunStepChainInput, type RunStepChainResult } from "./runtime/run-step-chain";

export function runApprovalChain(input: RunStepChainInput): Promise<RunStepChainResult> {
  return runStepChain(input);
}

export { createAnalysisCache } from "./services/tool-analysis/analysis-cache";
export { captureStep } from "./contracts";
export { analyzeStep } from "./nodes/analysis";
export { shellTargetReview } from "./services/tool-analysis/shell-target-review";
export { STEP_RUNNER_LIMITS, createStepRunner } from "./runtime/step-runner";
export type { ToolElevation, ToolElevationRequest } from "./contracts/elevation";
export type {
  AnalysisCache,
  AnalysisCacheInput,
  AnalysisCacheOptions,
  AnalysisJudgmentInputs,
  StepAnalysis,
} from "./services/tool-analysis/analysis-cache";
export type { StepCapture, UnitPreparation } from "./contracts";
export type {
  ExecutionBaselinePort,
  HumanApprover,
  NodeBinding,
  NodeHost,
  RunStepChainInput,
  RunStepChainResult,
  SessionReviewPort,
  StepContext,
} from "./runtime/run-step-chain";
export type {
  StepAuditEvent,
  StepBeginFailure,
  StepBeginInput,
  StepBeginOk,
  StepBeginResult,
  StepBlockedReason,
  StepHandle,
  StepOutcome,
  StepRunner,
  StepRunnerLearningPort,
  StepRunnerLimits,
  StepRunnerOptions,
} from "./runtime/step-runner";
