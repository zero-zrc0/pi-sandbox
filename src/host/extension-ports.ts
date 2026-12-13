import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  SessionEntry,
  SessionProjection,
} from "@earendil-works/pi-coding-agent";
import type { StepAnalysis } from "#approve-chain/index";
import type { JudgmentInputs } from "#config/judgment-inputs";
import type {
  CaptureStepResult,
  Reason,
  StepCapture,
  StepCaptureInput,
  UnitPreparation,
} from "#approve-chain/contracts";
import type {
  ReviewerContextStore,
  ReviewerLearningLifecycle,
  ReviewerSessionFacts,
  ReviewerSessionMemory,
  ReviewView,
} from "#approve-chain/services/context";
import type {
  HumanApprover,
  NodeBinding,
  RunStepChainInput,
  RunStepChainResult,
} from "#approve-chain/runtime/run-step-chain";
import type { LlmApproverNodeDependencies } from "#approve-chain/nodes/llm-approver/types";
import type { ProjectRulesPort } from "./model-nodes";
import type { PolicyNodeOptions, SandboxRunCapability } from "#approve-chain/nodes/policy";
import type { StepOutcome, StepRunnerLearningPort } from "#approve-chain/index";
import type { PermissionMode, PermissionPublication, HostSessionState, HostState } from "./session/state";
import type { ReviewAnswer, SandboxPort, SandboxReviewInput } from "./call-review";
import type { HumanSelectionPort, SessionPathApproval, SessionPathApprovalRequest } from "./human-approval";
import type { SandboxBypassReviewAnswer, SandboxBypassReviewInput } from "./sandbox-bypass-review";

export type { PermissionMode, PermissionPublication, HostSessionState, HostState } from "./session/state";
export type { ReviewAnswer, SandboxPort, SandboxReviewInput } from "./call-review";
export type { HumanSelectionPort, SessionPathApproval, SessionPathApprovalRequest } from "./human-approval";
export type { SandboxBypassReviewAnswer, SandboxBypassReviewInput } from "./sandbox-bypass-review";
/** Per-session seam the publication factory assembles the chain against. */
export interface PublicationSession {
  readonly sessionId: string;
  readonly context: ReviewerContextStore;
  readonly learning?: ReviewerLearningLifecycle;
  readonly projectRules?: ProjectRulesPort;
  readonly resolveSession: LlmApproverNodeDependencies["resolveSession"];
  readonly verifyFacts: LlmApproverNodeDependencies["verifyFacts"];
}

export interface PublicationFactoryInput {
  readonly generation: number;
  readonly previous: PermissionPublication | undefined;
  readonly ctx: ExtensionContext;
  readonly model: ExtensionContext["model"];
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

/** The fixed context one step's analysis resolves against. */
export interface AnalysisStepInput {
  readonly cwd: string;
  /** The published judgment inputs of this step's generation. */
  readonly judgment: JudgmentInputs;
  readonly signal?: AbortSignal;
}

/**
 * Per-step analysis: the structure units the chain starts from and the shared
 * evaluator and program providers the chain nodes read. Both answer the same
 * capture from one analysis, so a step parses its calls once.
 */
export interface AnalysisPort {
  analyze(capture: StepCapture, input: AnalysisStepInput): Promise<readonly UnitPreparation[]>;
  stepAnalysis(capture: StepCapture, input: AnalysisStepInput): StepAnalysis;
}

/** Session directories the approval chain resolves its shell policy against. */
export interface SessionPaths {
  /** Persistent per-session workspace; may be granted as a local path. */
  readonly workspaceDir: string;
  /** Session temporary directory used by `${tempDir}`. */
  readonly tempDir: string;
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
    readonly ctx: ExtensionContext;
  }): {
    /** The accept-side lifecycle the model nodes consume. */
    readonly model?: ReviewerLearningLifecycle;
    readonly projectRules?: ProjectRulesPort;
    /** The finalize/discard-side lifecycle the step runner consumes. */
    readonly stepRunner?: StepRunnerLearningPort;
    /** Freeze registry and execution facts for this batch before policy runs. */
    readonly policyForStep?: (input: { readonly ctx: ExtensionContext; readonly capture: StepCapture;
      readonly publication: PermissionPublication; readonly mode: PermissionMode; readonly view: ReviewView }) => Promise<{
        readonly policy?: PolicyNodeOptions["projectRules"];
        readonly rulesRevision: number;
        readonly intentRevision: number;
        readonly dispose?: () => void;
      }>;
    readonly onUserInput?: () => void;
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
      readonly generation: number;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly decision: StepOutcome["decision"];
      readonly reason?: string | Reason;
      readonly denials?: readonly { readonly nodeId: string; readonly reason?: string | Reason }[];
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
      readonly decision: "approve" | "deny" | "cancel";
      /** True for an unresolved escalation of a host-execution request. */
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
      /**
       * One accepted call decision: the node that wrote it, the revision it
       * produced and the decision itself. The initial `unknown` batch names the
       * structure-analysis node.
       */
      readonly kind: "call-change";
      readonly sessionId: string;
      readonly generation: number;
      readonly stepKey: string;
      readonly changes: readonly {
        readonly toolCallId: string;
        readonly nodeId: string;
        readonly revision: number;
        readonly decision: "allow" | "ask" | "deny" | "escalate" | "unknown";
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
        readonly nodeId: string;
        readonly revision: number;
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
  /** Session directories the step facts and the shell policy resolve against. */
  readonly sessionPaths: (sessionId: string) => SessionPaths | undefined;
  /** C2 claims of the execution layer for one step's workspace. */
  readonly sandboxRun?: (input: {
    readonly sessionId: string;
    readonly generation: number;
    readonly workspaceRoot: string;
    readonly toolCallId?: string;
  }) => SandboxRunCapability | undefined;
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
