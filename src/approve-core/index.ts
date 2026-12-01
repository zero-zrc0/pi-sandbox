/**
 * Approval-core entry point (specs/host-integration.md).
 *
 * The Pi host imports the core entry points and the types they expose from
 * here; core internals keep importing their implementation modules directly so
 * this file stays an export surface rather than a second implementation path.
 */
export { captureStep } from "./contracts";
export { runStepChain } from "./runtime";
export { STEP_RUNNER_LIMITS, createStepRunner } from "./step-runner";
export type { StepCapture, UnitPreparation } from "./contracts";
export type {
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
