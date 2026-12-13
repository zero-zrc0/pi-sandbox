import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { StepCapture } from "#approve-chain/contracts";
import type {
  ReviewerContextStore,
  ReviewerMode,
  ReviewerSessionFacts,
  ReviewerSessionMemory,
  ReviewCaptureResult,
} from "#approve-chain/services/context";
import type { ExecutionBaselinePort, NodeBinding, SessionReviewPort } from "#approve-chain/runtime/run-step-chain";
import type { JudgmentInputs } from "#config/judgment-inputs";
import type { AskSessionMemory } from "#approve-chain/services/policy/ask-session-memory";
import type { SessionCommandGrants } from "#approve-chain/services/policy/session-command-grants";
import type { HumanPromptTarget } from "../human-approval";
import type { ModeReminder } from "../mode-reminder";
import type { StepHandle, StepRunner } from "#approve-chain/index";
import type { LearningPort } from "../extension-ports";

export type PermissionMode = ReviewerMode;

export interface PermissionPublication {
  readonly generation: number;
  readonly nodes: readonly NodeBinding[];
  /**
   * The compiled judgment inputs of this generation. A step reads every
   * configuration-derived judgment field from here, never from the live owner.
   */
  readonly judgmentInputs: JudgmentInputs;
  readonly mode: PermissionMode;
  readonly rulesRevision: number;
  readonly intentRevision: number;
  readonly learningEnabled: boolean;
  /** Judge selected for this publication's model-based rule learning. */
  readonly learningModel?: Model<Api>;
  commit?(): boolean;
  dispose(): void | Promise<void>;
}

export interface HostSessionState {
  readonly sessionId: string;
  readonly generation: number;
  readonly publication: "ready" | "unavailable";
  readonly activeSteps: number;
  readonly pendingCalls: number;
  readonly mode: PermissionMode | undefined;
}

export interface HostState {
  readonly sessions: readonly HostSessionState[];
}

export interface PreparedStep {
  readonly stepKey: string;
  readonly capture: StepCapture;
  readonly generation: number;
  /** The directory this step was prepared in; a later call must match it. */
  readonly cwd: string;
  readonly handle: StepHandle;
  readonly calls: readonly string[];
}

export function releasePreparedCall(session: HostSession, prepared: PreparedStep, toolCallId: string): void {
  if (session.preparedByCall.get(toolCallId) === prepared) session.preparedByCall.delete(toolCallId);
  if (prepared.calls.every((callId) => session.preparedByCall.get(callId) !== prepared) &&
      session.prepared.get(prepared.stepKey) === prepared) {
    session.prepared.delete(prepared.stepKey);
  }
}

export type PreparationResult =
  | { readonly kind: "prepared"; readonly value: PreparedStep }
  | { readonly kind: "settled" }
  | { readonly kind: "failed"; readonly reason: string };

export interface PreparingStep {
  readonly stepKey: string;
  readonly capture: StepCapture;
  readonly generation: number;
  /** The directory this preparation was started in; a later call must match it. */
  readonly cwd: string;
  readonly invalidationRevision: number;
  readonly owner: string;
  readonly mode: PermissionMode;
  readonly publication: PermissionPublication;
  readonly captured: Extract<ReviewCaptureResult, { readonly ok: true }>;
  readonly selectedFileTargets?: Readonly<Record<string, HumanPromptTarget>>;
  readonly sessionReviews?: SessionReviewPort;
  readonly executionBaseline?: ExecutionBaselinePort;
  readonly controller: AbortController;
  readonly promise: Promise<PreparationResult>;
  cancel(reason: string): void;
}

export interface PinnedPublication {
  readonly publication: PermissionPublication;
  readonly generation: number;
  readonly owner: string;
  readonly mode: PermissionMode;
  readonly sessionFacts: ReviewerSessionFacts;
}

export interface HostSession {
  readonly id: string;
  readonly memory: ReviewerSessionMemory;
  readonly askDecisions: AskSessionMemory;
  readonly commandGrants: SessionCommandGrants;
  readonly context: ReviewerContextStore;
  readonly learning: ReturnType<LearningPort["create"]>;
  readonly runner: StepRunner;
  readonly reminder: ModeReminder;
  publication: PermissionPublication | undefined;
  publicationBlocked: boolean;
  modeOverride: PermissionMode | undefined;
  generation: number;
  invalidationRevision: number;
  currentRefs: number;
  reload: Promise<unknown>;
  readonly retired: Map<number, { publication: PermissionPublication; refs: number }>;
  readonly prepared: Map<string, PreparedStep>;
  readonly preparing: Map<string, PreparingStep>;
  readonly preparedByCall: Map<string, PreparedStep>;
  readonly reviewPaths: Map<string, HumanPromptTarget>;
  readonly handledToolCallIds: Set<string>;
  readonly failedBeforeExecution: Set<string>;
  readonly pinned: Map<string, PinnedPublication>;
  ctx: ExtensionContext | undefined;
  disposed: boolean;
}

export function effectiveMode(session: HostSession): PermissionMode | undefined {
  return session.modeOverride ?? session.publication?.mode;
}
