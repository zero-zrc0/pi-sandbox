/**
 * Shared approval contract types and constants.
 *
 * Approval is per **call**: one call has exactly one decision and one review.
 * Units are analysis metadata only (the shell segments and the reasons the
 * structure analysis produced); they carry no decision, no review and no
 * history.
 *
 * The call decision is an explicit mutable state:
 *
 * ```text
 * unknown | allow | ask | escalate | deny
 * ```
 *
 * `unknown` is the initial state only. `deny` is terminal, `escalate` can be
 * replaced by `allow` or `deny` but is never downgraded to `ask`, and
 * `allow`/`ask`/`escalate` overwrite each other. `contracts/apply.ts` owns the
 * transition table.
 *
 * These declarations carry no behaviour: they are imported by `capture`,
 * `prepare`, `apply` and `publish` through `import type`, so the contract
 * modules never cycle through each other at runtime.
 */
import type { ToolElevationRequest } from "./elevation";
import type { JsonObject } from "../../json";
import type { Reason } from "./decision-reasons";

/** Maximum analysis units accepted for one complete step. */
export const MAX_STEP_UNITS = 4_096;
/** Maximum analysis units accepted for one original tool call. */
export const MAX_UNITS_PER_CALL = 256;
/** Maximum call decisions accepted from one node submission (one per call). */
export const MAX_NODE_DECISIONS = 1_024;
/** Maximum characters accepted in one decision reason. */
export const MAX_REASON_LENGTH = 2_000;
/** Maximum canonical size of one node result (1024 call decisions fit). */
export const MAX_RESULT_BYTES = 4 * 1024 * 1024;

/**
 * A decision a node may write for one call. `unknown` is deliberately absent:
 * it is the initial state only and a node can never write it back.
 */
export type Decision = "allow" | "ask" | "escalate" | "deny";
/** One call has one decision; kept as a named alias for call-level code. */
export type CallDecision = Decision;
/** The mutable call state a decision record stores. */
export type CallDecisionState = CallDecision | "unknown";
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

/** One call's analysis unit: the fragment description only, never a decision. */
export interface UnitState {
  readonly unitId: string;
  /** The analysis description the structure analysis produced. */
  readonly reason: string;
}

/** One adopted decision in a call's history. */
export interface CallDecisionRecord {
  readonly revision: number;
  readonly nodeId: string;
  readonly priority: number | null;
  readonly decision: CallDecisionState;
  readonly reason?: string | Reason;
}

/** One adopted review of a call. */
export interface CallReviewRecord {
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
  readonly digest: string;
  /** `unknown` until a node writes the first decision; never written back. */
  readonly decision: CallDecisionState;
  /** The node that produced the current decision. */
  readonly source: string;
  readonly reason?: string | Reason;
  readonly history: readonly CallDecisionRecord[];
  readonly review?: CallReviewRecord;
  /** Analysis metadata only: shell segments and their described facts. */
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
  | "unit-action-mismatch";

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

/**
 * One call decision a node submits. A node lists at most one entry per call;
 * `ask`, `escalate` and `deny` always carry a reason, `allow` may omit it.
 */
export type CallDecisionEntry = { readonly toolCallId: string } & (
  | { readonly decision: "allow"; readonly reason?: Reason }
  | { readonly decision: "ask" | "escalate" | "deny"; readonly reason: Reason }
);

/**
 * One review outcome a reviewer submits for a call. Reviews authorize or
 * reject the call separately from its rule decision: `approve` turns
 * `ask`/`escalate` into `allow`, `deny` rejects the call, `defer` is expressed
 * by submitting no review at all.
 */
export type CallReviewEntry = { readonly toolCallId: string } & (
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
  "parsed",
  "parseUnresolved",
] as const;

export type BashProgramBuiltinKey = (typeof BASH_PROGRAM_BUILTIN_KEYS)[number];

/**
 * The per-call fact view a node reads through `bashProgram["key"]`
 * It is an ordinary frozen dictionary with own data
 * properties: it inherits nothing from Object.prototype, reads unknown keys
 * as `undefined`, never recomputes on a read and exposes no getters. The
 * built-in keys keep their value shapes — `commandText` is the source
 * command, the three arrays hold the BashProgram output entries — while
 * other keys read as `unknown`. The view types stay free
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
  /** Whether the command produced a complete parse. */
  readonly parsed: boolean;
  /** Whether the parse was salvaged, i.e. only partially resolved. */
  readonly parseUnresolved: boolean;
  readonly [key: string]: unknown;
}

export interface NodeResult {
  /** One decision per call; a call appears at most once. */
  readonly decisions: readonly CallDecisionEntry[];
  /** Review outcomes authorize or reject this frozen call without changing its rule result. */
  readonly reviews?: readonly CallReviewEntry[];
}

export interface NodeSubmission {
  readonly node: NodeIdentity;
  readonly evaluatedRevision: number;
  readonly result: NodeResult;
}

export type ApplyFailure =
  | "invalid-state"
  | "invalid-node"
  | "invalid-result"
  | "invalid-decision"
  | "invalid-transition"
  | "stale-revision"
  | "unknown-tool-call-id"
  | "duplicate-decision"
  | "conflicting-decision"
  | "invalid-review"
  | "duplicate-review"
  | "conflicting-review"
  | "call-not-pending-review"
  | "call-already-reviewed"
  | "call-already-denied"
  | "result-too-large";

export type ApplyNodeResultResult =
  | {
      readonly ok: true;
      readonly state: StepState;
      readonly applied: readonly CallDecisionEntry[];
      readonly appliedReviews?: readonly CallReviewEntry[];
    }
  | { readonly ok: false; readonly reason: ApplyFailure };

/* ------------------------------------------------------------------ */
/* Whole-call summary                                                  */
/* ------------------------------------------------------------------ */

export interface CallReason {
  readonly decision: CallDecisionState;
  readonly nodeId?: string;
  readonly reason?: string | Reason;
  readonly review?: {
    readonly decision: "approve" | "deny";
    readonly nodeId: string;
    readonly reason?: Reason;
  };
}

export interface CallSummary {
  readonly toolCallId: string;
  /** The call state; `unknown` is mapped by the publisher, never published. */
  readonly decision: CallDecisionState;
  readonly reasons: readonly CallReason[];
}

/* ------------------------------------------------------------------ */
/* Call-level model result mapping                                     */
/* ------------------------------------------------------------------ */

export type CallReviewRequest = { readonly toolCallId: string } & (
  | { readonly decision: "approve" | "defer"; readonly reason?: Reason }
  | { readonly decision: "deny"; readonly reason: Reason }
);

export type MapCallReviewFailure =
  | "invalid-state"
  | "invalid-node"
  | "invalid-decision"
  | "unknown-tool-call-id"
  | "call-already-denied"
  | "call-already-reviewed"
  | "call-not-pending-review";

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
