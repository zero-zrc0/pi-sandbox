import type { ReviewEvidence } from "#approve-chain/services/context/review-evidence";
import type { AnalysisPort } from "#approve-chain/nodes/analysis/node";
import type {
  ExtensionContext,
  SessionEntry,
  SessionProjection,
} from "@earendil-works/pi-coding-agent";
import type {
  ReviewerContextStore,
  ReviewerSessionMemory,
} from "#approve-chain/services/context";
import type {
  RunStepChainInput,
  ChainCompletion,
  RunStepChainResult,
} from "#approve-chain/runtime/run-step-chain";
import type { PermissionMode, PermissionPublication } from "../session/state";
import type { Sandbox } from "#sandbox/index";
import type { ApprovalChainConfigSnapshot } from "#config/owner";
import type { SandboxPort } from "../review/call-review";
import type { HumanUI, PathSession } from "#approve-chain/nodes/human";
import type { ModelSessionMemory } from "#approve-chain/nodes/session-memory/model-memory";

export type { PermissionMode, PermissionPublication, SessionStatus } from "../session/state";
export type { ReviewAnswer, SandboxPort, SandboxReviewInput } from "../review/call-review";
export type { HumanUI, PathSession } from "#approve-chain/nodes/human";
export type { SandboxBypassReviewAnswer, SandboxBypassReviewInput } from "../review/sandbox-bypass-review";
/** Per-session seam the publication factory assembles the chain against. */
export interface PublicationSession {
  readonly sessionId: string;
  readonly context: ReviewerContextStore;
  readonly sessionMemory?: ModelSessionMemory;
  readonly evidence: ReviewEvidence;
}

export interface PublicationFactoryInput {
  readonly ctx: ExtensionContext;
  readonly model: ExtensionContext["model"];
  readonly session: PublicationSession;
  readonly configuration?: unknown;
  readonly mcpServerNames?: readonly string[];
}

export interface PreparedPublicationConfiguration {
  readonly configuration: unknown;
  commit(): boolean;
}

export interface PublicationFactoryPort {
  changes?(ctx: ExtensionContext): "permissions" | "mcp" | undefined;
  publish(input: PublicationFactoryInput): Promise<PermissionPublication>;
  prepareReload?(
    ctx: ExtensionContext,
    sessionId: string,
  ): PreparedPublicationConfiguration | undefined | Promise<PreparedPublicationConfiguration | undefined>;
  setMode?(ctx: ExtensionContext, mode: PermissionMode | null): void;
  didReload?(ctx: ExtensionContext, sessionId: string): void;
}

export type { AnalysisPort, AnalysisStepInput } from "#approve-chain/nodes/analysis/node";

/** Session resources used to prepare one approval batch. */
export interface SessionResources {
  readonly analysis: AnalysisPort;
  readonly pathSession?: PathSession;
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

/** The subset of the Pi session a reviewer memory reads. */
export interface ReviewerHostSessionLike {
  getSessionId(): string;
  getLeafId(): string | null;
  getEntry(id: string): SessionEntry | undefined;
  getBranch(fromId?: string): SessionEntry[];
  getEntries(): SessionEntry[];
  buildSessionProjection?(): SessionProjection;
}

/** The injected chain runner (`runStepChain` in the wiring phase). */
export type RunChainPort = (input: RunStepChainInput) => Promise<ChainCompletion | RunStepChainResult>;

export type { AuditEvent, AuditSinkPort } from "../../audit-events";

export interface SessionOptions {
  readonly publications?: PublicationFactoryPort;
  readonly runChain?: RunChainPort;
  readonly clock?: () => number;
  readonly memory?: MemoryPort;
  readonly contextStore?: ContextStorePort;
  readonly sandbox?: SandboxPort & {
    createSandbox?(id: string, snapshot: ApprovalChainConfigSnapshot): Sandbox;
  };
  readonly humanUI?: HumanUI;
  /** Default local prompt timeout for the built-in human selector. */
  readonly promptTimeoutMs?: number;
  readonly resources?: (sessionId: string) => SessionResources | undefined;
}
