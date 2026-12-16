import { resolveHostPathIdentity } from "#sandbox/filesystem/path";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { Reason, StepInput, ToolCallFacts } from "#approve-chain/contracts";
import type { ReviewCaptureResult } from "#approve-chain/services/context";
import type {
  ExecutionBaselinePort,
  SessionReviewPort,
  SessionReviewRequest,
} from "#approve-chain/runtime/run-step-chain";
import { canonicalJson } from "#approve-chain/services/policy/project-rules/types";
import type { ChainEffectiveBaseline } from "#approve-chain/contracts/execution-baseline";
import type { ToolElevationRequest } from "../approve-chain";
import { createPermissionRequestId } from "./permission-request-id";
import type { HumanPromptTarget } from "./human-approval";
import { PATH_SESSION_TOOLS, SHELL_SESSION_TOOLS, sessionCommandUnits } from "./session-commands";
import { effectiveMode } from "./session/state";
import type { HostSession, PermissionPublication } from "./session/state";
import type { ApprovalChain, StepOutcome } from "#approve-chain/index";
import type { BatchContext } from "#approve-chain/runtime/approval-chain";
import type { Call } from "#approve-chain/runtime/step-calls";
import type { StepHandle } from "#approve-chain/index";

export type ReviewAnswer =
  | {
      readonly block: true;
      readonly reason: string;
      /** Structured code of the block, present when the producer knew it. */
      readonly reasonCode?: Reason["code"];
      /** Structured detail paired with `reasonCode`. */
      readonly reasonDetail?: string;
    }
  | { readonly kind: "host-execution"; readonly reason: string }
  | undefined;

export interface SandboxReviewInput {
  readonly ask?: boolean;
  readonly requestedPath?: string;
  readonly resolvedPath?: string;
}

export interface McpConfigurationCandidate {
  readonly names: readonly string[];
  commit(): void;
}

export interface SandboxPort {
  guard(
    event: ToolCallEvent,
    ctx: ExtensionContext,
    review: (input?: SandboxReviewInput) => Promise<ReviewAnswer>,
  ): Promise<ReviewAnswer>;
  /** Pin every call in a captured batch to the execution resources of its first call. */
  bindBatch?(event: ToolCallEvent, step: StepHandle, ctx: ExtensionContext): void | (() => void);
  /** Wait for this session's already captured calls to finish execution. */
  drainSession?(sessionId: string): Promise<void>;
  /** Refresh file-backed MCP configuration after a Pi reload starts. */
  refreshMcp?(ctx: ExtensionContext): void | Promise<void>;
  prepareMcpConfiguration?(ctx: ExtensionContext, refresh: boolean): McpConfigurationCandidate | undefined;
  prepareTurn?(ctx: ExtensionContext): Promise<void>;
  /** Prevent new MCP batches from binding before a server-change event is installed. */
  beginMcpChange?(deferred?: boolean): void;
  selectFileTargets?(calls: StepInput["calls"], ctx: ExtensionContext): Readonly<Record<string, HumanPromptTarget>>;
  effectiveBaseline?(
    event: ToolCallEvent,
    ctx: ExtensionContext,
    hostExecutionRequest?: ToolElevationRequest,
  ): ChainEffectiveBaseline | undefined;
  invalidate?(sessionId: string): void;
  configurationChanged?(sessionId: string): void | Promise<void>;
  sanctionedArgumentRewrite?(
    toolName: string,
    originalInput: unknown,
    currentInput: unknown,
    ctx: ExtensionContext,
  ): boolean;
}

export interface CallReviewOptions {
  readonly publication?: PermissionPublication;
  readonly onShellTargetChanged?: () => void;
  readonly hostExecutionRequest?: ToolElevationRequest;
  readonly selectedFileTargets?: Readonly<Record<string, HumanPromptTarget>>;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

interface SessionReviewAudit {
  readonly kind: "session-decision";
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly decision: "allow" | "deny";
  readonly requestId: string;
}

export function createSessionReviewPort(
  session: HostSession,
  ctx: ExtensionContext,
  event: ToolCallEvent,
  input: CallReviewOptions,
  ports: {
    readonly audit: (event: SessionReviewAudit) => void;
  },
): SessionReviewPort {
  return async (request) => {
    const remembered = PATH_SESSION_TOOLS.has(request.toolName)
      ? undefined
      : session.askDecisions.lookup(request.toolName, request.arguments);
    if (remembered !== undefined) {
      ports.audit({
        kind: "session-decision",
        sessionId: session.id,
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        decision: remembered.decision,
        requestId: remembered.requestId,
      });
      return {
        decision: remembered.decision === "allow" ? "approve" : "deny",
        ...(remembered.decision === "allow" ? {} : {
          reason: { code: "HUMAN_DENIED", detail: "A previous decision denied this call." },
        }),
      };
    }
    if (
      (request.toolCallId !== event.toolCallId || input.hostExecutionRequest === undefined) &&
      session.commandGrants.size > 0 &&
      SHELL_SESSION_TOOLS.has(request.toolName)
    ) {
      const command = request.arguments.command;
      if (typeof command === "string" && command.trim().length > 0) {
        const units = await sessionCommandUnits(command, ctx.cwd);
        if (units !== undefined && session.commandGrants.matches(command, units)) {
          ports.audit({
            kind: "session-decision",
            sessionId: session.id,
            toolCallId: request.toolCallId,
            toolName: request.toolName,
            decision: "allow",
            requestId: createPermissionRequestId(),
          });
          return { decision: "approve" };
        }
      }
    }
    return undefined;
  };
}

/**
 * The execution layer's per-call file reach. Separate from the memory port on
 * purpose: the policy node reads this baseline, the session-memory node reads
 * remembered reviews, and each port answers only its own question.
 */
export function createExecutionBaselinePort(
  event: ToolCallEvent,
  ports: {
    readonly effectiveBaseline?: ChainEffectiveBaseline;
    readonly baselineForCall?: (request: SessionReviewRequest) => ChainEffectiveBaseline | undefined;
  },
): ExecutionBaselinePort {
  return (request) => request.toolCallId === event.toolCallId
    ? ports.effectiveBaseline
    : ports.baselineForCall?.(request);
}

export function capturedCallMatches(
  call: ToolCallFacts | undefined,
  event: ToolCallEvent,
  parentToolCallId: string | undefined,
  hostExecutionRequest: ToolElevationRequest | undefined,
): boolean {
  try {
    return call !== undefined && call.toolName === event.toolName &&
      call.parentToolCallId === parentToolCallId &&
      canonicalJson(call.arguments) === canonicalJson(event.input) &&
      canonicalJson(call.hostExecutionRequest ?? null) === canonicalJson(hostExecutionRequest ?? null);
  } catch {
    return false;
  }
}

export interface LoadBatchInput {
  readonly approval: StepHandle;
  readonly cwd: string;
  readonly captured: Extract<ReviewCaptureResult, { readonly ok: true }>;
  readonly owner: string;
  readonly mode: PermissionPublication["mode"];
  readonly publication: PermissionPublication;
  readonly admit: (step: StepHandle) => {
    readonly selectedFileTargets?: Readonly<Record<string, HumanPromptTarget>>;
    readonly release?: () => void;
  };
  readonly sessionReviews?: SessionReviewPort;
  readonly executionBaseline?: ExecutionBaselinePort;
}

export interface CallReviewResolverDependencies {
  readonly options: { readonly sandbox?: SandboxPort };
  readonly blockedAnswer: (code: Reason["code"], detail?: string) => {
    block: true;
    reason: string;
    reasonCode?: Reason["code"];
    reasonDetail?: string;
  };
  readonly ensurePublication: (
    ctx: ExtensionContext,
    session: HostSession,
    force: boolean,
  ) => Promise<PermissionPublication | undefined>;
  readonly audit: (event: SessionReviewAudit) => void;
  readonly resolveOwner: (session: HostSession) => string;
  readonly safeToolNames: () => readonly string[] | undefined;
  readonly chain: ApprovalChain;
  readonly auditError: (sessionId: string, area: string, error: unknown) => void;
  readonly signalFor: (publication: PermissionPublication, ctx: ExtensionContext) => AbortSignal;
  readonly loadBatch: (session: HostSession, ctx: ExtensionContext, input: LoadBatchInput) => ReturnType<BatchContext["load"]>;
  readonly auditStep: (
    session: HostSession,
    requestId: string,
    prepared: Pick<StepHandle, "stepKey">,
    event: ToolCallEvent,
    outcome: StepOutcome,
  ) => void;
  readonly answerFor: (
    outcome: StepOutcome | { readonly decision: "reason"; readonly reason: Reason },
    executionRequest?: ToolElevationRequest,
  ) => ReviewAnswer;
}

export function createCallReviewResolver(dependencies: CallReviewResolverDependencies): (
  session: HostSession,
  ctx: ExtensionContext,
  event: ToolCallEvent,
  input: CallReviewOptions,
) => Promise<ReviewAnswer> {
  const {
    options,
    blockedAnswer,
    ensurePublication,
    audit,
    resolveOwner,
    safeToolNames,
    chain, signalFor, loadBatch, auditStep, answerFor,
  } = dependencies;

  function capture(session: HostSession, ctx: ExtensionContext, event: ToolCallEvent, input: CallReviewOptions): BatchContext | undefined {
    const publication = input.publication ?? session.publication;
    if (!publication || publication !== session.publication || session.disposed) return;
    const owner = resolveOwner(session);
    const captured = session.memory.capture(owner);
    if (!captured.ok) return;
    const mode = effectiveMode(session) ?? publication.mode;
    const { sessionReviews, executionBaseline } = reviewPorts(session, ctx, event, input, mode);
    return {
      manifest: captured.view.manifest,
      failedBeforeExecution: session.failedBeforeExecution,
      registeredTools: safeToolNames(),
      sanctionedArgumentRewrite: call => options.sandbox?.sanctionedArgumentRewrite?.(
        call.toolName, call.arguments, event.input, ctx) === true,
      mode,
      signal: signalFor(publication, ctx),
      onError: error => dependencies.auditError(session.id, "analysis", error),
      load: approval => loadBatch(session, ctx, {
        approval, cwd: ctx.cwd, captured, owner, mode, publication,
        admit: approval => {
          const release = options.sandbox?.bindBatch?.(event, approval, ctx);
          try {
            const selectedFileTargets = input.selectedFileTargets ?? (input.hostExecutionRequest === undefined
              ? options.sandbox?.selectFileTargets?.(approval.calls, ctx)
              : undefined);
            return { selectedFileTargets, ...(release === undefined ? {} : { release }) };
          } catch (error) {
            release?.();
            throw error;
          }
        },
        ...(sessionReviews === undefined ? {} : { sessionReviews }),
        ...(executionBaseline === undefined ? {} : { executionBaseline }),
      }),
    };
  }

  function reviewPorts(session: HostSession, ctx: ExtensionContext, event: ToolCallEvent, input: CallReviewOptions, mode: PermissionPublication["mode"]) {
    let effectiveBaseline: ChainEffectiveBaseline | undefined;
    const baselineProvider = options.sandbox?.effectiveBaseline;
    if (baselineProvider !== undefined) {
      try {
        effectiveBaseline = baselineProvider(event, ctx, input.hostExecutionRequest);
      } catch {
        effectiveBaseline = { filesystem: [] };
      }
    }
    const sessionReviews = mode === "full-access"
      ? undefined
      : createSessionReviewPort(session, ctx, event, input, { audit });

    const executionBaseline = mode === "full-access" || baselineProvider === undefined
      ? undefined
      : createExecutionBaselinePort(event, {
          ...(effectiveBaseline === undefined ? {} : { effectiveBaseline }),
          baselineForCall: (request: SessionReviewRequest) => {
            try {
              const siblingEvent = { ...event, toolCallId: request.toolCallId, toolName: request.toolName,
                input: request.arguments, parentToolCallId: request.parentToolCallId } as unknown as ToolCallEvent;
              return baselineProvider(siblingEvent, ctx);
            } catch {
              return { filesystem: [] };
            }
          },
        });

    return { sessionReviews, executionBaseline };
  }

  function verify(call: Call, session: HostSession, ctx: ExtensionContext, event: ToolCallEvent, input: CallReviewOptions, parent?: string): boolean {
    if (!capturedCallMatches(call, event, parent, input.hostExecutionRequest)) {
      const path = session.reviewPaths.get(call.toolCallId)?.resolvedPath;
      if (event.toolName !== call.toolName || call.parentToolCallId !== parent ||
          call.hostExecutionRequest !== undefined || input.hostExecutionRequest !== undefined ||
          path === undefined || path !== call.selectedFilePath ||
          options.sandbox?.sanctionedArgumentRewrite?.(call.toolName, call.arguments, event.input, ctx) !== true) return false;
    }
    if (call.shellAnalysis?.targets.targets.some(target => target.actualPath !== undefined &&
        resolveHostPathIdentity(target.requestedPath) !== target.actualPath)) {
      input.onShellTargetChanged?.();
      return false;
    }
    return true;
  }

  return async function resolveApproval(session, ctx, event, input) {
    session.ctx = ctx;
    if (!chain.has(session.id, event.toolCallId) && !input.publication && !session.publication) {
      await ensurePublication(ctx, session, false);
    }
    const parent = nonEmpty((event as { parentToolCallId?: unknown }).parentToolCallId);
    const requestId = createPermissionRequestId();
    const outcome = await chain.runChain({
      sessionId: session.id, toolCallId: event.toolCallId, toolName: event.toolName, input: event.input,
      parentToolCallId: parent, hostExecutionRequest: input.hostExecutionRequest,
    }, {
      cwd: ctx.cwd,
      runner: session.runner,
      capture: () => capture(session, ctx, event, input),
      verify: call => verify(call, session, ctx, event, input, parent),
      audit: (step, result) => auditStep(session, requestId, step, event, result),
    });
    if (outcome.decision === "blocked" && outcome.reason === "capture-mismatch") return blockedAnswer("HOST_CHECK_FAILED");
    return answerFor(outcome, input.hostExecutionRequest);
  };
}
