/**
 * Aggregate approval-contract entry point.
 *
 * The implementation lives in `./contracts/*`; this file keeps the
 * established `#approve-chain/contracts` / `./contracts` / `../contracts`
 * import path that production code and tests already use. It only re-exports
 * an explicit list of public symbols: the capture/state WeakSets and the
 * shared validation helpers stay internal to `./contracts/shared.ts`.
 *
 * Kept as a file rather than `contracts/index.ts` on purpose: the schema
 * generator resolves package imports under `node --experimental-strip-types`
 * with a `.ts`-appending retry hook, which only finds a file.
 */

export type { Reason, ReasonCode } from "./contracts/decision-reasons";
export type { ChainEffectiveBaseline, EffectiveBaselineGrant, EffectiveBaselineRestriction } from "./contracts/execution-baseline";

export {
  BASH_PROGRAM_BUILTIN_KEYS,
  MAX_NODE_DECISIONS,
  MAX_UNITS_PER_CALL,
  MAX_REASON_LENGTH,
  MAX_RESULT_BYTES,
  MAX_STEP_UNITS,
} from "./contracts/types";
export type {
  ApplyFailure,
  ApplyNodeResultResult,
  BashProgramBuiltinKey,
  BashProgramFactsView,
  CallDecision,
  CallDecisionEntry,
  CallDecisionRecord,
  CallDecisionState,
  CallReason,
  CallReviewEntry,
  CallReviewRecord,
  CallReviewRequest,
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
  UnitPreparation,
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

export { describeEffectiveNodes, MAX_NODE_ID_LENGTH } from "./nodes/effective-nodes";
export type {
  DescribeEffectiveNodesResult,
  DescribeNodesFailure,
  EffectiveNode,
  EffectiveNodeConfiguration,
  NodeConfigEntry,
  NodeConfigWarning,
} from "./nodes/effective-nodes";
export { BUILTIN_NODE_DESCRIPTIONS, describeNode } from "./nodes/descriptions";
export { BUILTIN_FRONT_NODES, BUILTIN_OPTIONAL_FRONT_NODES } from "./nodes/ids";
