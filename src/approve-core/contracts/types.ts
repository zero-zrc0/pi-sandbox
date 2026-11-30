/**
 * Shared approval contract types and constants.
 *
 * These declarations carry no behaviour: they are imported by `capture`,
 * `prepare`, `apply` and `publish` through `import type`, so the contract
 * modules never cycle through each other at runtime.
 */
import type { ToolElevationRequest } from "../../elevation";
import type { JsonObject, JsonValue } from "../../json";
import type { Reason } from "../reasons";

/** Maximum analysis units accepted for one complete step. */
export const MAX_STEP_UNITS = 4_096;
/** Maximum analysis units accepted for one original tool call. */
export const MAX_UNITS_PER_CALL = 256;
/** Maximum decisions accepted from one node submission. */
export const MAX_NODE_DECISIONS = 256;
/** Maximum characters accepted in one decision reason. */
export const MAX_REASON_LENGTH = 2_000;
/** Maximum canonical size of one node result. */
export const MAX_RESULT_BYTES = 256 * 1024;
export type Decision = "allow" | "ask" | "deny";
export type CallDecision = Decision | "escalate";
export type AskTarget = "allow" | "escalate";
export type ReviewDecision = "approve" | "deny" | "defer";

/* ------------------------------------------------------------------ */
/* Capture                                                             */
/* ------------------------------------------------------------------ */

export interface StepCaptureInput {
  readonly stepKey: string;
  readonly sessionId: string;
  readonly sourceEntryId: string;
  readonly manifestRevision: number;
  readonly complete: boolean;
  readonly directCalls: readonly {
    readonly toolCallId?: string;
    readonly parentToolCallId?: string;
    readonly toolName?: string;
    readonly arguments?: unknown;
    readonly argumentsDigest?: string;
    readonly hostExecutionRequest?: ToolElevationRequest;
  }[];
}

export interface CapturedDirectCall {
  readonly toolCallId: string;
  readonly parentToolCallId?: string;
  readonly toolName: string;
  readonly arguments: JsonObject;
  readonly argumentsDigest: string;
  readonly hostExecutionRequest?: ToolElevationRequest;
  /** Digest over the frozen original call facts; units bind to this value. */
  readonly digest: string;
}

export interface StepCapture {
  readonly stepKey: string;
  readonly sessionId: string;
  readonly sourceEntryId: string;
  readonly manifestRevision: number;
  readonly complete: true;
  readonly directCalls: readonly CapturedDirectCall[];
  readonly digest: string;
}

export type CaptureFailure =
  | "invalid-capture"
  | "incomplete-step"
  | "empty-step"
  | "missing-call-identity"
  | "invalid-call-facts"
  | "invalid-arguments"
  | "missing-arguments-digest"
  | "arguments-digest-mismatch"
  | "duplicate-tool-call-id"
  | "call-limit-exceeded";

export type CaptureStepResult =
  | { readonly ok: true; readonly capture: StepCapture }
  | { readonly ok: false; readonly reason: CaptureFailure };

/* ------------------------------------------------------------------ */
/* Prepared step state                                                 */
/* ------------------------------------------------------------------ */

export interface UnitPreparation {
  readonly toolCallId: string;
  readonly unitId: string;
  readonly actionDigest: string;
  readonly reason: string;
}

export interface UnitDecisionRecord {
  readonly revision: number;
  readonly nodeId: string;
  readonly priority: number | null;
  readonly decision: CallDecision;
  readonly askFor?: AskTarget;
  readonly reason?: string | Reason;
}

export interface UnitState {
  readonly unitId: string;
  readonly decision: CallDecision;
  readonly askFor?: AskTarget;
  readonly reason?: string | Reason;
  readonly source: string;
  readonly history: readonly UnitDecisionRecord[];
  readonly review?: UnitReviewRecord;
}

export interface UnitReviewRecord {
  readonly revision: number;
  readonly nodeId: string;
  readonly decision: "approve" | "deny";
  readonly reason?: Reason;
}

export interface CallState {
  readonly toolCallId: string;
  readonly parentToolCallId?: string;
  readonly toolName: string;
  readonly arguments: JsonObject;
  readonly argumentsDigest: string;
  readonly hostExecutionRequest?: ToolElevationRequest;
  readonly askFor?: AskTarget;
  readonly digest: string;
  readonly units: readonly UnitState[];
}

export interface StepState {
  readonly stepKey: string;
  readonly sessionId: string;
  readonly sourceEntryId: string;
  readonly captureDigest: string;
  readonly revision: number;
  readonly calls: readonly CallState[];
  readonly digest: string;
}

export type PrepareFailure =
  | "invalid-capture"
  | "invalid-unit"
  | "unit-limit-exceeded"
  | "unknown-tool-call-id"
  | "duplicate-unit"
  | "action-without-unit"
  | "unit-action-mismatch"
  | "initial-state-not-ask";

export type PrepareStepResult =
  | { readonly ok: true; readonly state: StepState }
  | { readonly ok: false; readonly reason: PrepareFailure };

/* ------------------------------------------------------------------ */
/* Node results                                                        */
/* ------------------------------------------------------------------ */

export interface NodeIdentity {
  readonly id: string;
  readonly priority: number | null;
}

interface UnitDecisionIdentity {
  readonly toolCallId: string;
  readonly unitId: string;
  readonly askFor?: AskTarget;
}

export type UnitDecision = UnitDecisionIdentity & (
  | { readonly decision: "allow"; readonly reason?: Reason }
  | { readonly decision: "ask" | "deny" | "escalate"; readonly reason: Reason }
);

interface UnitReviewIdentity {
  readonly toolCallId: string;
  readonly unitId: string;
}

export type UnitReview = UnitReviewIdentity & (
  | { readonly decision: "approve"; readonly reason?: Reason }
  | { readonly decision: "deny"; readonly reason: Reason }
);

/**
 * The reserved built-in keys of one call's fact view. Their
 * values are projected from the BashProgram output the host already holds.
 * This is a reserved base set, not a closed enumeration of allowed keys.
 */
export const BASH_PROGRAM_BUILTIN_KEYS = [
  "commandText",
  "commands",
  "programCalls",
  "pathRuleCandidates",
  "externalAccesses",
] as const;

export type BashProgramBuiltinKey = (typeof BASH_PROGRAM_BUILTIN_KEYS)[number];

/**
 * The per-call fact view a node reads through `bashProgram["key"]`
 * It is an ordinary frozen dictionary with own data
 * properties: it inherits nothing from Object.prototype, reads unknown keys
 * as `undefined`, never recomputes on a read and exposes no getters. The
 * built-in keys keep their value shapes — `commandText` is the source
 * command, the three arrays hold the BashProgram output entries — while
 * every other key, the user-published extension keys, reads as `unknown` for
 * the consumer to confirm the structure before use. The view types stay free
 * of internal alias imports: the SDK ships this contract as source and a
 * packed user project must be able to typecheck it, while the built-in
 * consumers keep reading the fully typed facts through their existing
 * BashProgram getters. A call without a parsed program has no entry at all.
 */
export interface BashProgramFactsView {
  /** The source command text this call's parsed program was built from. */
  readonly commandText: string;
  /** The parsed command units (`BashProgram.commands()`), in source order. */
  readonly commands: readonly object[];
  /** Literal program-name and argv candidates aligned with `commands`. */
  readonly programCalls: readonly object[];
  /** Effective working directory used by this BashProgram. */
  readonly workingDirectory: string;
  /** The path-rule candidates with their policy lookup values and effects. */
  readonly pathRuleCandidates: readonly object[];
  /** The deduplicated accesses that resolve outside the working directory. */
  readonly externalAccesses: readonly object[];
  readonly [key: string]: unknown;
}

/**
 * One call's fact supplement inside a {@link NodeResult}. The
 * values are plain JSON data under new keys; a supplement may never overwrite
 * a built-in or already published key.
 */
export interface BashProgramFactsEntry {
  readonly toolCallId: string;
  readonly values: Readonly<Record<string, JsonValue>>;
}

export interface NodeResult {
  readonly decisions: readonly UnitDecision[];
  /** Review outcomes authorize or reject this frozen call without changing its rule result. */
  readonly reviews?: readonly UnitReview[];
  /**
   * Optional per-call fact supplements. They are validated
   * together with `decisions` as one formal acceptance: either both sides of
   * the result are published or neither is.
   */
  readonly bashProgramFacts?: readonly BashProgramFactsEntry[];
}

export interface NodeSubmission {
  readonly node: NodeIdentity;
  readonly evaluatedRevision: number;
  readonly result: NodeResult;
}

/**
 * The host-side context a fact supplement is accepted against: the per-call
 * views the host currently holds for this step. A call without an entry here
 * has no Bash program, so supplementing it is an invalid node result.
 */
export interface ApplyNodeResultOptions {
  readonly bashPrograms?: Readonly<Record<string, BashProgramFactsView>>;
}

export type ApplyFailure =
  | "invalid-state"
  | "invalid-node"
  | "invalid-result"
  | "invalid-decision"
  | "stale-revision"
  | "unknown-tool-call-id"
  | "unknown-unit"
  | "cross-call-identity"
  | "duplicate-decision"
  | "conflicting-decision"
  | "ask-cannot-be-allowed"
  | "invalid-review"
  | "duplicate-review"
  | "conflicting-review"
  | "unit-not-pending-review"
  | "unit-already-reviewed"
  | "call-already-denied"
  | "result-too-large"
  | "invalid-bash-facts"
  | "unknown-bash-program"
  | "bash-fact-key-exists"
  | "duplicate-bash-fact-key";

export type ApplyNodeResultResult =
  | {
      readonly ok: true;
      readonly state: StepState;
      readonly applied: readonly UnitDecision[];
      readonly appliedReviews?: readonly UnitReview[];
      /** The accepted fact supplements, present when the result carried any. */
      readonly acceptedFacts?: readonly BashProgramFactsEntry[];
    }
  | { readonly ok: false; readonly reason: ApplyFailure };

/* ------------------------------------------------------------------ */
/* Whole-call summary                                                  */
/* ------------------------------------------------------------------ */

export interface CallReason {
  readonly unitId: string;
  readonly decision: CallDecision;
  readonly askFor?: AskTarget;
  readonly reason?: string | Reason;
  readonly review?: {
    readonly decision: "approve" | "deny";
    readonly nodeId: string;
    readonly reason?: Reason;
  };
}

export interface CallSummary {
  readonly toolCallId: string;
  readonly decision: CallDecision;
  readonly askFor?: AskTarget;
  readonly reasons: readonly CallReason[];
  readonly pendingUnitIds: readonly string[];
}

/* ------------------------------------------------------------------ */
/* Call-level model result mapping                                     */
/* ------------------------------------------------------------------ */

export type CallReviewInput = { readonly toolCallId: string } & (
  | { readonly decision: "approve" | "defer"; readonly reason?: Reason }
  | { readonly decision: "deny"; readonly reason: Reason }
);

export type MapCallReviewFailure =
  | "invalid-state"
  | "invalid-node"
  | "invalid-decision"
  | "unknown-tool-call-id"
  | "call-already-denied"
  | "no-pending-unit";

export type MapCallReviewResult =
  | { readonly ok: true; readonly submission: NodeSubmission }
  | { readonly ok: false; readonly reason: MapCallReviewFailure };

/* ------------------------------------------------------------------ */
/* Final results                                                       */
/* ------------------------------------------------------------------ */

export interface FinalCallResult {
  readonly stepKey: string;
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly revision: number;
  readonly generation: number;
  readonly decision: "allow" | "deny" | "escalate";
  readonly reasons: readonly CallReason[];
  readonly publishedAt: number;
  readonly expiresAt: number;
}

export type PublishFailure =
  | "invalid-state"
  | "invalid-lifecycle"
  | "unknown-tool-call-id"
  | "duplicate-tool-call-id"
  | "unresolved-ask";

export type PublishFinalResultsResult =
  | { readonly ok: true; readonly results: readonly FinalCallResult[] }
  | { readonly ok: false; readonly reason: PublishFailure };
