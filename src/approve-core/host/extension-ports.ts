import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  SessionEntry,
  SessionProjection,
} from "@earendil-works/pi-coding-agent";
import type {
  BashProgramProvider,
  BashProgramRequest,
  PowerShellProgramProvider,
  PowerShellProgramRequest,
} from "#approve-core/nodes/analysis";
import type {
  CaptureStepResult,
  Reason,
  StepCapture,
  StepCaptureInput,
  UnitPreparation,
} from "#approve-core/contracts";
import type {
  ReviewerContextStore,
  ReviewerLearningLifecycle,
  ReviewerSessionFacts,
  ReviewerSessionMemory,
  ReviewToolEvent,
} from "#approve-core/context";
import type {
  HumanApprover,
  NodeBinding,
  RunStepChainInput,
  RunStepChainResult,
} from "#approve-core/runtime";
import type { LlmApproverNodeDependencies } from "#approve-core/nodes/llm-approver/types";
import type { StepOutcome, StepRunnerLearningPort } from "#approve-core/index";
import type { PermissionMode, PermissionPublication, HostSessionState, HostState } from "./session-state";
import type { ReviewAnswer, SandboxPort, SandboxReviewInput } from "./call-review";
import type { HumanSelectionPort, SessionPathApproval, SessionPathApprovalRequest } from "./human-approval";
import type { SandboxBypassReviewAnswer, SandboxBypassReviewInput } from "./sandbox-bypass-review";

export type { PermissionMode, PermissionPublication, HostSessionState, HostState } from "./session-state";
export type { ReviewAnswer, SandboxPort, SandboxReviewInput } from "./call-review";
export type { HumanSelectionPort, SessionPathApproval, SessionPathApprovalRequest } from "./human-approval";
export type { SandboxBypassReviewAnswer, SandboxBypassReviewInput } from "./sandbox-bypass-review";
/** Per-session seam the publication factory assembles the chain against. */
export interface PublicationSession {
  readonly sessionId: string;
  readonly context: ReviewerContextStore;
  readonly learning?: ReviewerLearningLifecycle;
  readonly resolveSession: LlmApproverNodeDependencies["resolveSession"];
  readonly verifyFacts: LlmApproverNodeDependencies["verifyFacts"];
}

export interface PublicationFactoryInput {
  readonly generation: number;
  readonly previous: PermissionPublication | undefined;
  readonly ctx: ExtensionContext;
  readonly session: PublicationSession;
  readonly configuration?: unknown;
}

export interface PreparedPublicationConfiguration {
  readonly configuration: unknown;
  commit(): boolean;
}

export interface PublicationFactoryPort {
  publish(input: PublicationFactoryInput): Promise<PermissionPublication>;
  prepareReload?(
    ctx: ExtensionContext,
    sessionId: string,
  ): PreparedPublicationConfiguration | undefined | Promise<PreparedPublicationConfiguration | undefined>;
  didReload?(ctx: ExtensionContext, sessionId: string): void;
}

/** Per-step structure analysis (units) and the shared Bash program provider. */
export interface AnalysisPort {
  analyze(
    capture: StepCapture,
    input: { readonly cwd: string; readonly generation: number; readonly signal?: AbortSignal },
  ): Promise<readonly UnitPreparation[]>;
  bashPrograms?(
    capture: StepCapture,
    input: { readonly cwd: string; readonly generation: number; readonly signal?: AbortSignal },
  ): BashProgramProvider | undefined;
  powershellPrograms?(
    capture: StepCapture,
    input: { readonly cwd: string; readonly generation: number; readonly signal?: AbortSignal },
  ): PowerShellProgramProvider | undefined;
}

export interface MemoryPort {
  create(input: { readonly host: ReviewerHostSessionLike; readonly now: () => number }): ReviewerSessionMemory;
}

export interface ContextStorePort {
  create(now: () => number): ReviewerContextStore;
}

export interface LearningPort {
  create(input: {
    readonly sessionId: string;
    readonly now: () => number;
  }): {
    /** The accept-side lifecycle the model nodes consume. */
    readonly model?: ReviewerLearningLifecycle;
    /** The finalize/discard-side lifecycle the step runner consumes. */
    readonly stepRunner?: StepRunnerLearningPort;
    dispose(): void;
  };
}

/** The subset of the Pi session a reviewer memory reads. */
export interface ReviewerHostSessionLike {
  getSessionId(): string;
  getLeafId(): string | null;
  getEntry(id: string): SessionEntry | undefined;
  getBranch(fromId?: string): SessionEntry[];
  getEntries(): SessionEntry[];
  buildSessionProjection?(): SessionProjection;
}

/** The injected frozen-capture constructor (`captureStep` in the wiring phase). */
export type CaptureStepPort = (input: StepCaptureInput) => CaptureStepResult;

/** The injected chain runner (`runStepChain` in the wiring phase). */
export type RunChainPort = (input: RunStepChainInput) => Promise<RunStepChainResult>;

export type AuditEvent =
  | { readonly kind: "publication"; readonly sessionId: string; readonly generation: number; readonly mode: PermissionMode }
  | { readonly kind: "invalidate"; readonly sessionId: string; readonly reason: string }
  | {
      readonly kind: "step";
      readonly sessionId: string;
      readonly requestId: string;
      readonly stepKey: string;
      readonly captureDigest: string;
      readonly generation: number;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly decision: StepOutcome["decision"];
      readonly reason?: string | Reason;
    }
  | {
      readonly kind: "execution";
      readonly sessionId: string;
      readonly phase: "start" | "end";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly parentToolCallId?: string;
      readonly isError?: boolean;
    }
  | {
      readonly kind: "mode-reminder";
      readonly sessionId: string;
      readonly revision: number;
      readonly mode: PermissionMode;
      readonly sent: boolean;
    }
  | {
      readonly kind: "human";
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly toolName?: string;
      readonly askFor: "allow" | "escalate";
      readonly decision: "approve" | "deny" | "cancel";
      readonly escalation: boolean;
    }
  | {
      /** An `ask` decision reused from the session memory (design §5.6). */
      readonly kind: "session-decision";
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly decision: "allow" | "deny";
      /** Request id of the human prompt that recorded the decision. */
      readonly requestId: string;
    }
  | {
      readonly kind: "chain-node";
      readonly sessionId: string;
      readonly generation: number;
      readonly stepKey: string;
      readonly nodeId: string;
      readonly outcome: "applied" | "noop" | "fault" | "timeout" | "cancelled";
      readonly reason?: Reason;
    }
  | {
      readonly kind: "unit-change";
      readonly sessionId: string;
      readonly generation: number;
      readonly stepKey: string;
      readonly changes: readonly {
        readonly toolCallId: string;
        readonly unitId: string;
        readonly nodeId: string;
        readonly decision: "allow" | "ask" | "deny" | "escalate";
        readonly reason?: string | Reason;
      }[];
    }
  | {
      /** An accepted call-level review: the node that approved or denied it. */
      readonly kind: "review-change";
      readonly sessionId: string;
      readonly generation: number;
      readonly stepKey: string;
      readonly changes: readonly {
        readonly toolCallId: string;
        readonly unitId: string;
        readonly nodeId: string;
        readonly decision: "approve" | "deny";
        readonly reason?: Reason;
      }[];
    }
  | {
      /** One blocked tool call: the tool, its arguments and the blocking reason. */
      readonly kind: "deny";
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly arguments?: Readonly<Record<string, unknown>>;
      readonly reason?: Reason;
    }
  | { readonly kind: "error"; readonly sessionId: string; readonly area: string; readonly detail: string };

export interface AuditSinkPort {
  write(event: AuditEvent): void;
}

export interface PermissionExtensionOptions {
  readonly publications: PublicationFactoryPort;
  readonly analysis: AnalysisPort;
  readonly captureStep: CaptureStepPort;
  readonly runChain: RunChainPort;
  readonly audit?: AuditSinkPort;
  readonly clock?: () => number;
  readonly memory?: MemoryPort;
  readonly contextStore?: ContextStorePort;
  readonly learning?: LearningPort;
  readonly sandbox?: SandboxPort;
  readonly bypassToolName?: string;
  /** Complete human adapter override; wins over the selector. */
  readonly human?: HumanApprover;
  /** Interactive selector seam; `undefined` means "no selection" (cancel). */
  readonly selectHuman?: HumanSelectionPort["select"];
  /** Describes and records a directory-scoped human choice for a file tool. */
  readonly sessionPathApproval?: (
    request: SessionPathApprovalRequest,
  ) => SessionPathApproval | undefined;
  /** Default local prompt timeout for the built-in human selector. */
  readonly promptTimeoutMs?: number;
}

export interface PermissionExtension {
  install(api: ExtensionAPI): void;
  reload(ctx: ExtensionContext): Promise<boolean>;
  setSessionMode(sessionId: string, mode: PermissionMode | null): void;
  reviewSandboxBypass(
    input: SandboxBypassReviewInput,
    ctx: ExtensionToolContext,
  ): Promise<SandboxBypassReviewAnswer>;
  state(): HostState;
  dispose(): Promise<void>;
}

// ---------------------------------------------------------------------------
