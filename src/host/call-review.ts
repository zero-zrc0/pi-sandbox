import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { Reason, StepCapture } from "#approve-chain/contracts";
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
import { effectiveMode, releasePreparedCall } from "./session/state";
import type { HostSession, PermissionPublication, PreparationResult, PreparedStep, PreparingStep } from "./session/state";
import type { StepOutcome } from "#approve-chain/index";
import { createStepFacts } from "./step-facts";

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

export interface SandboxPort {
  guard(
    event: ToolCallEvent,
    ctx: ExtensionContext,
    review: (input?: SandboxReviewInput) => Promise<ReviewAnswer>,
  ): Promise<ReviewAnswer>;
  /** Pin every call in a captured batch to the execution resources of its first call. */
  bindBatch?(event: ToolCallEvent, capture: StepCapture, ctx: ExtensionContext): void;
  /** Wait for this session's already captured calls to finish execution. */
  drainSession?(sessionId: string): Promise<void>;
  /** Refresh file-backed MCP configuration after a Pi reload starts. */
  refreshMcp?(ctx: ExtensionContext): void;
  /** Prevent new MCP batches from binding before a server-change event is installed. */
  beginMcpChange?(): void;
  selectFileTargets?(calls: StepCapture["directCalls"], ctx: ExtensionContext): Readonly<Record<string, HumanPromptTarget>>;
  effectiveBaseline?(
    event: ToolCallEvent,
    ctx: ExtensionContext,
    hostExecutionRequest?: ToolElevationRequest,
  ): ChainEffectiveBaseline | undefined;
  invalidate?(sessionId: string): void;
  configurationChanged?(sessionId: string): void;
  sanctionedArgumentRewrite?(
    toolName: string,
    originalInput: unknown,
    currentInput: unknown,
    ctx: ExtensionContext,
  ): boolean;
}

export interface CallReviewOptions {
  readonly publication?: PermissionPublication;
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
  capture: StepCapture,
  event: ToolCallEvent,
  parentToolCallId: string | undefined,
  hostExecutionRequest: ToolElevationRequest | undefined,
): boolean {
  const call = capture.directCalls.find((item) => item.toolCallId === event.toolCallId);
  try {
    return call !== undefined && call.toolName === event.toolName &&
      call.parentToolCallId === parentToolCallId &&
      canonicalJson(call.arguments) === canonicalJson(event.input) &&
      canonicalJson(call.hostExecutionRequest ?? null) === canonicalJson(hostExecutionRequest ?? null);
  } catch {
    return false;
  }
}

export interface CallReviewResolverDependencies {
  readonly options: { readonly sandbox?: SandboxPort };
  readonly stepFacts: ReturnType<typeof createStepFacts>;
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
  readonly startPreparation: (
    session: HostSession,
    ctx: ExtensionContext,
    input: {
      readonly capture: StepCapture;
      readonly captured: Extract<ReviewCaptureResult, { readonly ok: true }>;
      readonly owner: string;
      readonly mode: PermissionPublication["mode"];
      readonly publication: PermissionPublication;
      readonly selectedFileTargets?: Readonly<Record<string, HumanPromptTarget>>;
      readonly sessionReviews?: SessionReviewPort;
      readonly executionBaseline?: ExecutionBaselinePort;
    },
  ) => PreparingStep;
  readonly auditStep: (
    session: HostSession,
    requestId: string,
    prepared: Pick<PreparedStep, "stepKey" | "generation">,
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
    stepFacts,
    blockedAnswer,
    ensurePublication,
    audit,
    resolveOwner,
    safeToolNames,
    startPreparation,
    auditStep,
    answerFor,
  } = dependencies;
  return async function resolveApproval(
    session: HostSession,
    ctx: ExtensionContext,
    event: ToolCallEvent,
    input: CallReviewOptions,
  ): Promise<ReviewAnswer> {
    const requestId = createPermissionRequestId();
    session.ctx = ctx;
    const parentToolCallId = nonEmpty((event as { parentToolCallId?: unknown }).parentToolCallId);
    const deliverPrepared = async (prepared: PreparedStep): Promise<ReviewAnswer> => {
      try {
        const outcome = await prepared.handle.join(event.toolCallId, { cwd: ctx.cwd });
        auditStep(session, requestId, prepared, event, outcome);
        return answerFor(outcome, input.hostExecutionRequest);
      } finally {
        releasePreparedCall(session, prepared, event.toolCallId);
      }
    };
    const fixed = session.preparedByCall.get(event.toolCallId);
    if (fixed !== undefined) {
      if (fixed.cwd !== ctx.cwd) {
        releasePreparedCall(session, fixed, event.toolCallId);
        return blockedAnswer("HOST_CHECK_FAILED");
      }
      return deliverPrepared(fixed);
    }

    // A failed reload can block new batches while an older batch is still
    // preparing. Its sibling calls must continue joining that preparation.
    const pending = [...session.preparing.values()].find((item) =>
      item.capture.directCalls.some((call) => call.toolCallId === event.toolCallId));
    if (pending !== undefined && pending.cwd === ctx.cwd) {
      const result = await pending.promise;
      return result.kind === "prepared" ? deliverPrepared(result.value) : blockedAnswer("HOST_CHECK_FAILED");
    }

    if (input.publication === undefined && session.publication === undefined) {
      await ensurePublication(ctx, session, false);
    }
    const publication = input.publication ?? session.publication;
    if (publication === undefined) return blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE");
    const mode = effectiveMode(session) ?? publication.mode;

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

    const owner = resolveOwner(session);
    const captured = session.memory.capture(owner);
    if (!captured.ok) {
      return blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE");
    }
    const registeredTools = safeToolNames();
    const facts = stepFacts.capture({
      event: {
        sessionId: session.id,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input,
        ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
        ...(input.hostExecutionRequest === undefined ? {} : { hostExecutionRequest: input.hostExecutionRequest }),
      },
      ...(captured.view.manifest === undefined ? {} : { manifest: captured.view.manifest }),
      failedBeforeExecution: session.failedBeforeExecution,
      ...(registeredTools === undefined ? {} : { registeredTools }),
      ...(options.sandbox?.sanctionedArgumentRewrite === undefined ? {} : {
        sanctionedArgumentRewrite: (manifestCall) => options.sandbox!.sanctionedArgumentRewrite!(
          manifestCall.toolName, manifestCall.arguments, event.input, ctx),
      }),
    });
    if (!facts.ok) {
      return blockedAnswer("HOST_CHECK_FAILED");
    }
    const capture = facts.capture;
    if (!capturedCallMatches(capture, event, parentToolCallId, input.hostExecutionRequest)) {
      return blockedAnswer("HOST_CHECK_FAILED");
    }
    options.sandbox?.bindBatch?.(event, capture, ctx);

    const deliver = async (result: PreparationResult): Promise<ReviewAnswer> => {
      if (result.kind === "prepared") {
        return deliverPrepared(result.value);
      }
      return blockedAnswer("HOST_CHECK_FAILED");
    };

    const prepared = session.prepared.get(capture.stepKey);
    if (prepared !== undefined) {
      if (prepared.cwd !== ctx.cwd) return blockedAnswer("HOST_CHECK_FAILED");
      return deliver({ kind: "prepared", value: prepared });
    }

    const existing = session.preparing.get(capture.stepKey);
    if (existing !== undefined) {
      if (existing.cwd !== ctx.cwd) return blockedAnswer("HOST_CHECK_FAILED");
      return deliver(await existing.promise);
    }

    const preparing = startPreparation(session, ctx, {
      capture,
      captured,
      owner,
      mode,
      publication,
      ...(input.selectedFileTargets !== undefined
        ? { selectedFileTargets: input.selectedFileTargets }
        : input.hostExecutionRequest !== undefined || options.sandbox?.selectFileTargets === undefined
          ? {}
          : { selectedFileTargets: options.sandbox.selectFileTargets(capture.directCalls, ctx) }),
      ...(sessionReviews === undefined ? {} : { sessionReviews }),
      ...(executionBaseline === undefined ? {} : { executionBaseline }),
    });
    return deliver(await preparing.promise);
  };
}
