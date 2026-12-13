import type { CallState } from "#approve-chain/contracts";
import type { StepContext } from "#approve-chain/runtime/run-step-chain";
import type { ReviewRevisions, ReviewView } from "../../../contracts";
import type {
  ReviewerContextStore,
  ReviewerSessionFacts,
} from "#approve-chain/services/context";
import type {
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierResult,
  ModelsClassifierOptions,
} from "@earendil-works/pi-ai";
import type { DecisionClassifierProfile } from "#approve-chain/nodes/classifier-approver/model";
import type { LlmApproverNodeDependencies } from "#approve-chain/nodes/llm-approver/types";

export interface DecisionGuidanceEntry {
  readonly path: string;
  readonly content: string;
  readonly isGlobal: boolean;
  readonly trusted?: boolean;
}

export interface DecisionGuidanceSelection {
  readonly included: readonly DecisionGuidanceEntry[];
  readonly dropped?: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly reason: string;
  }[];
}

export interface DecisionClassifierEvent {
  readonly kind: "decision";
  readonly nodeId: "builtin/classifier-approver";
  readonly owner: string;
  readonly requests: number;
  readonly outcome: "sent" | "failed";
  readonly pendingCalls?: number;
  readonly budgetTokens?: number;
  readonly windowTokens?: number;
  readonly requestTokens?: number;
  readonly contextUpdate?: "full" | "append" | "reuse";
  readonly trimmed?: boolean;
  readonly historyOmitted?: boolean;
  readonly supplementaryCount?: number;
}

export interface DecisionVerdictEvent {
  readonly kind: "decision-verdict";
  readonly nodeId: "builtin/classifier-approver";
  readonly owner: string;
  readonly stepKey: string;
  readonly toolCallId: string;
  readonly modelVerdict: "approve" | "deny" | "defer";
  readonly confidence: number;
  readonly verdict: "approve" | "deny" | "defer";
  readonly reason: "prohibited" | "inspection" | "unauthorized" | "security" | "unrelated" | "other" | "none";
  readonly reasonConfidence: number;
  readonly reasonConflict: boolean;
  readonly deferReason?: "model-verdict" | "low-confidence";
}

export type DecisionNodeEvent = DecisionClassifierEvent | DecisionVerdictEvent;

/**
 * Legacy configuration values. Both select the full current session history.
 */
export type DecisionContextAcquisition = "llm" | "decision";

export interface DecisionApproverNodeDependencies {
  readonly context: ReviewerContextStore;
  readonly contextAcquisition?: DecisionContextAcquisition;
  readonly resolveSession: (
    context: StepContext,
  ) => ReviewerSessionFacts | undefined | Promise<ReviewerSessionFacts | undefined>;
  readonly resolveProfile: (owner: string) => DecisionClassifierProfile | undefined;
  readonly classify: (
    model: ClassifierModel<ClassifierApi>,
    context: ClassifierContext,
    options?: ModelsClassifierOptions,
  ) => Promise<ClassifierResult>;
  readonly rubric?: string;
  readonly resolveGuidance?: (owner: string) => DecisionGuidanceSelection;
  readonly resolveProjectRules?: LlmApproverNodeDependencies["resolveProjectRules"];
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly packingContractVersion?: number;
  readonly verifyFacts: (input: {
    readonly owner: string;
    readonly mode: ReviewerSessionFacts["mode"];
    readonly view: ReviewView;
    readonly revisions: ReviewRevisions;
    readonly calls: readonly {
      readonly toolCallId: string;
      readonly call: CallState;
    }[];
  }) => boolean;
  readonly onEvent?: (event: DecisionNodeEvent) => void;
}
