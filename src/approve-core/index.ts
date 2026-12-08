/**
 * Approval-core entry point (specs/host-integration.md).
 *
 * The Pi host imports the core entry points and the types they expose from
 * here; core internals keep importing their implementation modules directly so
 * this file stays an export surface rather than a second implementation path.
 */
export { createAnalysisCache } from "./analysis-cache";
export { captureStep } from "./contracts";
export { analyzeStep } from "./nodes/analysis";
export { shellTargetReview } from "./shell-target-review";
export { runStepChain } from "./runtime";
export { STEP_RUNNER_LIMITS, createStepRunner } from "./step-runner";
export type { ToolElevation, ToolElevationRequest } from "./elevation";
export type {
  AnalysisCache,
  AnalysisCacheInput,
  AnalysisCacheOptions,
  AnalysisJudgmentInputs,
  StepAnalysis,
} from "./analysis-cache";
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
} from "./runtime";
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
} from "./step-runner";
