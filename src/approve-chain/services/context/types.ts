import type { ChainEffectiveBaseline } from "../../contracts/execution-baseline";
import type { ToolElevationRequest } from "../../contracts/elevation";
import type { Reason } from "../../contracts/decision-reasons";
/**
 * Reviewer context domain vocabulary.
 *
 * This module owns the frozen facts every reviewer-context consumer shares:
 * the session view, its revisions, projected evidence, the context
 * selection and the deferred-learning lifecycle ports. Artifact-level behavior
 * lives in the sibling modules; this file only fixes shapes and limits so the
 * host integration layer can join the session memory, the context store and
 * the approval nodes without re-deriving any of them.
 */
import type { LearningCommitResult } from "#approve-chain/services/policy/project-rules/learning";

// ---------------------------------------------------------------------------
// Resource limits (§1, §8, §9, §10)
// ---------------------------------------------------------------------------

/**
 * Session memory hard limits. Reaching one fails the capture explicitly; the
 * memory never silently drops an entry to stay underneath a limit.
 */
export const REVIEW_MEMORY_LIMITS = Object.freeze({
  /** Transcript entries kept in one view. */
  maxTranscriptEntries: 8_192,
  /** Immutable authorization entries kept in one view. */
  maxAuthorizationEntries: 2_048,
  /** Bytes of frozen views plus step manifests for one owner. */
  maxViewBytes: 16 * 1024 * 1024,
  /** Entries walked from the old leaf to the new leaf before a full rebuild. */
  maxIncrementalEntries: 4_096,
});

/** Deferred learning lifecycle limits (§10). */
export const REVIEW_LEARNING_LIMITS = Object.freeze({
  defaultPending: 128,
  defaultTtlMs: 5 * 60_000,
});

/** Token budget constants (§9). */
export const REVIEW_BUDGET_LIMITS = Object.freeze({
  decisionDefaultTokens: 32_768,
  decisionTriggerRatio: 0.85,
  decisionPackingRatio: 0.65,
});

// ---------------------------------------------------------------------------
// Revisions and modes
// ---------------------------------------------------------------------------

/**
 * Permission mode string as the reviewer sees it. The host layer has its own
 * closed union with the same members; keeping the domain copy structural means
 * the two never need a cast at the join point.
 */
export type ReviewerMode = "read-only" | "default" | "auto-review" | "full-access";

/** Session-owned revision counters; a change makes earlier reviews stale. */
export interface ReviewSessionRevisions {
  readonly owner: number;
  readonly navigation: number;
  readonly authorization: number;
}

/**
 * Every revision a review was made against. Project-rule revisions are owned by
 * the project-rule service and joined by the host; the session counters are
 * owned by the session memory.
 */
export interface ReviewRevisions extends ReviewSessionRevisions {
  readonly projectRules: number;
  readonly intent: number;
}

// ---------------------------------------------------------------------------
// Session view (§1, §3)
// ---------------------------------------------------------------------------

export type ReviewTranscriptKind =
  | "user"
  | "assistant"
  | "tool_call"
  | "tool_result"
  | "parent_summary"
  | "branch_summary"
  | "extension"
  | "environment_checkpoint";

/** Tool identity and result facts carried by a tool transcript entry. */
export interface ReviewToolFacts {
  readonly name: string;
  readonly callId?: string;
  readonly parentCallId?: string;
  readonly part: "call" | "result";
  /** Present on results when the host recorded whether execution failed. */
  readonly isError?: boolean;
  readonly truncated?: boolean;
  readonly truncatedBy?: string;
  /** Host-reported nested call status, when one exists. */
  readonly status?: string;
  /** Nested call duration the host recorded, when any. */
  readonly durationMs?: number;
  /** Nested call error text the host recorded, when any. */
  readonly error?: string;
  /** Nested call argument size the host recorded instead of the arguments. */
  readonly argumentsBytes?: number;
  /** The projection replaced omitted arguments with an explicit marker. */
  readonly omitted?: boolean;
}

/**
 * One model-visible contribution in the reviewed history. `content` is either
 * plain text or a frozen JSON object.
 */
export interface ReviewTranscriptEntry {
  readonly entryKey: string;
  readonly sourceEntryId?: string;
  readonly kind: ReviewTranscriptKind;
  readonly content: string | Readonly<Record<string, unknown>>;
  readonly tool?: ReviewToolFacts;
  readonly edited: boolean;
}

/** Immutable, user-sourced text; never rewritten by a projection or a budget. */
export interface ReviewAuthorizationEntry {
  readonly id: string;
  readonly sourceEntryId: string;
  readonly text: string;
  readonly images?: readonly { readonly type: "image"; readonly data: string; readonly mimeType: string }[];
}

/** One direct call of the latest step manifest. */
export interface ReviewManifestCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly parentToolCallId?: string;
}

/**
 * The latest assistant step. `complete` is false when the host facts were
 * ambiguous (duplicate ids, missing fields, non-object arguments). An
 * incomplete manifest can never authorize a step capture.
 */
export interface ReviewStepManifest {
  readonly stepKey: string;
  readonly sourceEntryId: string;
  readonly revision: number;
  readonly complete: boolean;
  readonly directCalls: readonly ReviewManifestCall[];
}

/**
 * Frozen session view. Every capture publishes a new view with a new
 * `captureSeq`; older views are never mutated so in-flight reviews keep the
 * facts they resolved.
 */
export interface ReviewView {
  readonly owner: string;
  readonly sessionId: string;
  readonly historyVersion: number;
  readonly captureSeq: number;
  readonly previousCaptureSeq?: number;
  readonly leafId: string;
  readonly branchRootId: string;
  readonly manifest?: ReviewStepManifest;
  readonly transcript: readonly ReviewTranscriptEntry[];
  readonly authorization: readonly ReviewAuthorizationEntry[];
  readonly preCompactionUserPositions?: Readonly<Record<string, number>>;
  /**
   * True when the host exposed no session projection and the view serves only
   * an empty session. Host events never enter the reviewed history in that
   * mode; the transcript carries an explicit environment notice instead.
   */
  readonly degraded: boolean;
}

/** Everything one model reviewer resolves per evaluation. */
export interface ReviewerSessionFacts {
  readonly view: ReviewView;
  readonly revisions: ReviewRevisions;
  readonly mode: ReviewerMode;
  readonly execution?: {
    readonly cwd?: string;
    readonly workspace?: string;
    readonly baselines?: ReadonlyMap<string, ChainEffectiveBaseline>;
    readonly sandboxed?: boolean;
    readonly writableRoots?: readonly string[];
    readonly network?: string;
  };
}

// ---------------------------------------------------------------------------
// Evidence projection (§6)
// ---------------------------------------------------------------------------

export type ApprovalEvidenceSource =
  | "user"
  | "assistant"
  | "tool"
  | "summary"
  | "environment"
  | "extension";

/** Chronological evidence. Only original user messages can grant authorization. */
export interface ApprovalEvidence {
  readonly id: string;
  readonly source: ApprovalEvidenceSource;
  readonly text: string;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly toolPart?: "call" | "result";
  readonly isError?: boolean;
  readonly truncated?: boolean;
  readonly truncatedBy?: string;
  readonly status?: string;
  readonly sourceEntryId?: string;
  readonly preCompactionPosition?: number;
  readonly edited?: boolean;
}

/** Authorization as a reviewer request renders it: original id plus verbatim text. */
export interface AuthorizationEvidence {
  readonly sourceEntryId: string;
  readonly text: string;
  readonly images?: readonly { readonly type: "image"; readonly data: string; readonly mimeType: string }[];
}

// ---------------------------------------------------------------------------
// Pending direct calls rendered into a reviewer request
// ---------------------------------------------------------------------------

export type ChainCallDecision = "allow" | "ask" | "deny" | "escalate";

/** One adopted decision of a call's history, as a reviewer sees it. */
export interface ChainCallHistoryRecord {
  readonly revision: number;
  readonly nodeId: string;
  readonly priority: number | null;
  readonly decision: ChainCallDecision | "unknown";
  readonly reason?: string | Reason;
}

/**
 * One analysis unit of a call: the fragment description only. Units are
 * analysis metadata and never carry a decision, a review or a history.
 */
export interface ChainCallUnit {
  readonly unitId: string;
  readonly reason?: string;
}

/** The one adopted review of a call, as a reviewer sees it. */
export interface ChainCallReview {
  readonly revision: number;
  readonly nodeId: string;
  readonly decision: "approve" | "deny";
  readonly reason?: Reason;
}

/**
 * One pending original call as the reviewer request shows it. The reviewer
 * approves or denies this exact call; `decision` is the call's current rule
 * decision (`ask` or `escalate` for a pending review) and `review` is absent
 * until a reviewer resolves it.
 */
export interface ChainCallMaterial {
  readonly toolCallId: string;
  readonly parentToolCallId?: string;
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly hostExecutionRequest?: ToolElevationRequest;
  readonly shellTargetReview?: ShellTargetReview;
  readonly decision: ChainCallDecision | "unknown";
  readonly source: string;
  readonly reason?: string | Reason;
  readonly history: readonly ChainCallHistoryRecord[];
  readonly review?: ChainCallReview;
  readonly units: readonly ChainCallUnit[];
}

export interface ShellTargetReview {
  readonly targets: readonly {
    readonly requestedPath: string;
    readonly actualPath?: string;
    readonly effect: "read" | "write" | "delete" | "unknown";
  }[];
  readonly unknown: boolean;
}

// ---------------------------------------------------------------------------
// Context selection (§8)
// ---------------------------------------------------------------------------

/** One full projection of the captured session for a reviewer. */
export interface ContextSelection {
  readonly owner: string;
  readonly historyVersion: number;
  readonly captureSeq: number;
  readonly mode: "full";
  readonly update: "full" | "append" | "reuse";
  readonly estimatedTokens: number;
  readonly trimmed: boolean;
  readonly historyOmitted: boolean;
  readonly authorizationOmitted: boolean;
  readonly authorization: readonly AuthorizationEvidence[];
  readonly evidence: readonly ApprovalEvidence[];
}

export type ContextBeginFailure =
  | "disposed"
  | "cancelled"
  | "deadline"
  | "invalid-consumer"
  | "invalid-owner"
  | "invalid-view"
  | "invalid-revision"
  | "invalid-budget"
  | "projection-failed";

export type ReviewerContextBeginResult =
  | { readonly ok: true; readonly selection: ContextSelection }
  | { readonly ok: false; readonly reason: ContextBeginFailure };

/** Projects each captured session independently, without consumer progress. */
export interface ReviewerContextStore {
  readonly disposed: boolean;
  begin(input: {
    readonly facts: ReviewerSessionFacts;
    readonly consumer: string;
    readonly budgetTokens?: number;
    readonly signal?: AbortSignal;
    readonly deadline?: number | null;
  }): ReviewerContextBeginResult;
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Deferred learning lifecycle (§10)
// ---------------------------------------------------------------------------

/** The immutable call facts a deferred candidate is bound to. */
export interface LearningCallFacts {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly parentToolCallId?: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly units: readonly ChainCallUnit[];
}

/** One node accept: legal model allow plus the frozen facts it was made against. */
export interface LearningAcceptInput {
  readonly attemptId: string;
  readonly stepKey: string;
  readonly sessionId: string;
  readonly call: LearningCallFacts;
  readonly view: ReviewView;
  readonly revisions: ReviewRevisions;
  readonly mode: ReviewerMode;
  readonly verdict: "allow" | "deny" | "ask";
}

/** One call of a final host decision; `decision` is the final verdict. */
export interface LearningFinalCall extends LearningCallFacts {
  readonly decision: ChainCallDecision;
}

/**
 * Final host decision for one step. Pending candidates are committed only when
 * the call finally has the same verdict; its units are analysis metadata.
 */
export interface LearningFinalizeInput {
  readonly stepKey: string;
  readonly sessionId: string;
  readonly owner: string;
  readonly calls: readonly LearningFinalCall[];
  /** Current mode at finalize time; when supplied it must still match the accept. */
  readonly mode?: ReviewerMode;
  /** Current revisions at finalize time; when supplied they must equal the accept. */
  readonly revisions?: ReviewRevisions;
  readonly signal?: AbortSignal;
  readonly deadline?: number | null;
}

/** Facts handed to the durable learning transaction when a pending candidate finalizes. */
export interface DeferredLearningCommitInput {
  readonly sessionId: string;
  readonly stepKey: string;
  readonly toolCallId: string;
  readonly attemptId: string;
  readonly call: LearningCallFacts;
  readonly view: ReviewView;
  readonly revisions: ReviewRevisions;
  readonly mode: ReviewerMode;
  readonly verdict: "allow" | "deny";
  readonly signal?: AbortSignal;
  readonly deadline?: number | null;
}

/** Injected durable-commit seam; the host owns admission construction. */
export interface ReviewerLearningCommitPort {
  commit(input: DeferredLearningCommitInput): LearningCommitResult | Promise<LearningCommitResult>;
}

/** The accept-side surface a model node depends on. */
export interface ReviewerLearningLifecycle {
  beginAttempt(): string;
  stage(attemptId: string, toolCallId: string, learning: unknown): number;
  accept(input: LearningAcceptInput): void;
  discardAttempt(attemptId: string): void;
}
