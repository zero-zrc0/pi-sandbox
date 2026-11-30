/**
 * Aggregate approval-contract entry point.
 *
 * The implementation lives in `./contracts/*`; this file keeps the
 * established `#approve-core/contracts` / `./contracts` / `../contracts`
 * import path that production code and tests already use. It only re-exports
 * an explicit list of public symbols: the capture/state WeakSets and the
 * shared validation helpers stay internal to `./contracts/shared.ts`.
 *
 * Kept as a file rather than `contracts/index.ts` on purpose: the schema
 * generator resolves package imports under `node --experimental-strip-types`
 * with a `.ts`-appending retry hook, which only finds a file.
 */

export type { Reason, ReasonCode } from "./reasons";

export {
  BASH_PROGRAM_BUILTIN_KEYS,
  MAX_NODE_DECISIONS,
  MAX_REASON_LENGTH,
  MAX_RESULT_BYTES,
  MAX_STEP_UNITS,
  MAX_UNITS_PER_CALL,
} from "./contracts/types";
export type {
  ApplyFailure,
  ApplyNodeResultOptions,
  ApplyNodeResultResult,
  AskTarget,
  BashProgramBuiltinKey,
  BashProgramFactsEntry,
  BashProgramFactsView,
  CallDecision,
  CallReason,
  CallReviewInput,
  CallState,
  CallSummary,
  CaptureFailure,
  CaptureStepResult,
  CapturedDirectCall,
  Decision,
  FinalCallResult,
  MapCallReviewFailure,
  MapCallReviewResult,
  NodeIdentity,
  NodeResult,
  NodeSubmission,
  PrepareFailure,
  PrepareStepResult,
  PublishFailure,
  PublishFinalResultsResult,
  ReviewDecision,
  StepCapture,
  StepCaptureInput,
  StepState,
  UnitDecision,
  UnitDecisionRecord,
  UnitPreparation,
  UnitReview,
  UnitReviewRecord,
  UnitState,
} from "./contracts/types";

export { captureStep } from "./contracts/capture";
export { prepareStep } from "./contracts/prepare";
export { applyNodeResult, mapCallReview } from "./contracts/apply";
export { publishFinalResults, readyCallResults } from "./contracts/publish";

export {
  isBuiltinDefaultAsk,
  isDenyWithReason,
  isPermissionState,
} from "./contracts/permission";
export type {
  AskingBashUnit,
  BashCommandContext,
  DenyWithReason,
  FlatPermissionConfig,
  FloorExemption,
  PatternValue,
  PermissionCheckResult,
  PermissionState,
  RuleOrigin,
  ScopeConfig,
} from "./contracts/permission";

export { describeEffectiveNodes, MAX_NODE_ID_LENGTH } from "./effective-nodes";
export type {
  DescribeEffectiveNodesResult,
  DescribeNodesFailure,
  EffectiveNode,
  EffectiveNodeConfiguration,
  NodeConfigEntry,
  NodeConfigWarning,
} from "./effective-nodes";
export { BUILTIN_NODE_DESCRIPTIONS, describeNode } from "./node-descriptions";
export { BUILTIN_FRONT_NODES, BUILTIN_OPTIONAL_FRONT_NODES } from "./node-ids";
