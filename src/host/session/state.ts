import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  ReviewerContextStore,
  ReviewerMode,
  ReviewerSessionFacts,
  ReviewerSessionMemory,
} from "#approve-chain/services/context";
import type { NodeBinding } from "#approve-chain/runtime/run-step-chain";
import type { JudgmentInputs } from "#config/judgment-inputs";
import type { AskSessionMemory } from "#approve-chain/services/policy/ask-session-memory";
import type { SessionCommandGrants } from "#approve-chain/services/policy/session-command-grants";
import type { HumanPromptTarget } from "../human-approval";
import type { ModeReminder } from "../mode-reminder";
import type { StepRunner } from "#approve-chain/index";
import type { LearningPort, PreparedPublicationConfiguration } from "../extension-ports";

export type PermissionMode = ReviewerMode;

export interface PermissionPublication {
  readonly nodes: readonly NodeBinding[];
  /**
   * The compiled judgment inputs of this runtime. A step reads every
   * configuration-derived judgment field from here, never from the live owner.
   */
  readonly judgmentInputs: JudgmentInputs;
  readonly mode: PermissionMode;
  readonly rulesRevision: number;
  readonly intentRevision: number;
  readonly learningEnabled: boolean;
  /** Judge selected for this publication's model-based rule learning. */
  readonly learningModel?: Model<Api>;
  dispose(): void | Promise<void>;
}

export interface HostSessionState {
  readonly sessionId: string;
  readonly publication: "ready" | "unavailable";
  readonly activeSteps: number;
  readonly pendingCalls: number;
  readonly mode: PermissionMode | undefined;
}

export interface HostState {
  readonly sessions: readonly HostSessionState[];
}

export interface PinnedPublication {
  readonly publication: PermissionPublication;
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
  readonly humanQueue: import("#approve-chain/nodes/human").HumanApprovalQueue;
  publication: PermissionPublication | undefined;
  publicationBlocked: boolean;
  modeOverride: PermissionMode | undefined;
  turn?: { readonly mode: PermissionMode | undefined; readonly publication: PermissionPublication | undefined };
  turnTransition?: Promise<void>;
  nextMode?: PermissionMode | null;
  pendingUpdate?: {
    readonly reload: boolean;
    readonly refreshMcp: boolean;
    readonly model: ExtensionContext["model"];
    readonly configuration?: Promise<PreparedPublicationConfiguration | undefined>;
    readonly mcp?: import("../call-review").McpConfigurationCandidate;
  };
  reload: Promise<unknown>;
  reviewing: number;
  readonly reviewPaths: Map<string, HumanPromptTarget>;
  readonly handledToolCallIds: Set<string>;
  readonly failedBeforeExecution: Set<string>;
  readonly pinned: Map<string, PinnedPublication>;
  ctx: ExtensionContext | undefined;
  disposed: boolean;
}

export function effectiveMode(session: HostSession): PermissionMode | undefined {
  return session.turn === undefined ? session.modeOverride ?? session.publication?.mode : session.turn.mode;
}
