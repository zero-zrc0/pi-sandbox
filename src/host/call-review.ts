import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { Reason, StepCapture } from "#approve-chain/contracts";
import type { ReviewCaptureResult, ReviewToolEvent } from "#approve-chain/context";
import type {
  ExecutionBaselinePort,
  SessionReviewPort,
  SessionReviewRequest,
} from "#approve-chain/step/run-step-chain";
import { reviewDigest } from "#approve-chain/context/types";
import type { ChainEffectiveBaseline } from "#approve-chain/contracts/execution-baseline";
import type { ToolElevationRequest } from "../approve-chain";
import { createPermissionRequestId } from "./permission-request-id";
import type { HumanPromptTarget } from "./human-approval";
import { PATH_SESSION_TOOLS, SHELL_SESSION_TOOLS, sessionCommandUnits } from "./session-commands";
import { effectiveMode, releasePreparedCall } from "./session-state";
import type { HostSession, PermissionPublication, PreparationResult, PreparedStep, PreparingStep } from "./session-state";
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
  readonly hostExecutionRequest?: ToolElevationRequest;
  readonly recordCallInMemory?: boolean;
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
    readonly recordToolEvent: (session: HostSession, event: ReviewToolEvent) => void;
  },
): SessionReviewPort {
  const parentToolCallId = nonEmpty((event as { parentToolCallId?: unknown }).parentToolCallId);
  const recordCall = (request: SessionReviewRequest): void => {
    if (request.toolCallId !== event.toolCallId) return;
    if (input.recordCallInMemory === false) return;
    ports.recordToolEvent(session, {
      kind: "call",
      sessionId: session.id,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      input: event.input,
      ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
    });
  };
  return async (request) => {
    const remembered = PATH_SESSION_TOOLS.has(request.toolName)
      ? undefined
      : session.askDecisions.lookup(request.toolName, request.arguments);
    if (remembered !== undefined) {
      recordCall(request);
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
          recordCall(request);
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
  digest: (value: unknown) => string,
): boolean {
  const call = capture.directCalls.find((item) => item.toolCallId === event.toolCallId);
  try {
    return call !== undefined && call.toolName === event.toolName &&
      call.parentToolCallId === parentToolCallId &&
      call.argumentsDigest === digest(event.input) &&
      digest(call.hostExecutionRequest ?? null) === digest(hostExecutionRequest ?? null);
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
  readonly recordToolEvent: (session: HostSession, event: ReviewToolEvent) => void;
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
    prepared: Pick<PreparedStep, "stepKey" | "captureDigest" | "generation">,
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
    recordToolEvent,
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
    if (session.publication === undefined) {
      await ensurePublication(ctx, session, false);
    }
    const publication = session.publication;
    if (publication === undefined) return blockedAnswer("APPROVAL_CHANNEL_UNAVAILABLE");
    const mode = effectiveMode(session) ?? publication.mode;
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
      if (fixed.cwd !== ctx.cwd || fixed.generation !== publication.generation) {
        releasePreparedCall(session, fixed, event.toolCallId);
        return blockedAnswer("HOST_CHECK_FAILED");
      }
      if (!capturedCallMatches(fixed.capture, event, parentToolCallId, input.hostExecutionRequest, reviewDigest)) {
        const original = fixed.capture.directCalls.find((call) => call.toolCallId === event.toolCallId);
        let sanctioned = false;
        try {
          sanctioned = original !== undefined && original.toolName === event.toolName &&
            original.parentToolCallId === parentToolCallId &&
            reviewDigest(original.hostExecutionRequest ?? null) === reviewDigest(input.hostExecutionRequest ?? null) &&
            options.sandbox?.sanctionedArgumentRewrite?.(event.toolName, original.arguments, event.input, ctx) === true;
        } catch {
          sanctioned = false;
        }
        releasePreparedCall(session, fixed, event.toolCallId);
        if (!sanctioned) return blockedAnswer("HOST_CHECK_FAILED");
      } else {
        if (input.recordCallInMemory !== false) {
          recordToolEvent(session, {
            kind: "call",
            sessionId: session.id,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            input: event.input,
            ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
          });
        }
        return deliverPrepared(fixed);
      }
    }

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
      : createSessionReviewPort(session, ctx, event, input, { audit, recordToolEvent });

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
    if (input.recordCallInMemory !== false) {
      recordToolEvent(session, {
        kind: "call",
        sessionId: session.id,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input,
        ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
      });
    }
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
    if (!capturedCallMatches(capture, event, parentToolCallId, input.hostExecutionRequest, reviewDigest)) {
      return blockedAnswer("HOST_CHECK_FAILED");
    }

    const deliver = async (result: PreparationResult): Promise<ReviewAnswer> => {
      if (result.kind === "prepared") {
        return deliverPrepared(result.value);
      }
      return blockedAnswer("HOST_CHECK_FAILED");
    };

    const prepared = session.prepared.get(capture.stepKey);
    if (prepared !== undefined) {
      if (prepared.captureDigest !== capture.digest) {
        return blockedAnswer("HOST_CHECK_FAILED");
      }
      if (prepared.generation !== publication.generation) {
        return blockedAnswer("HOST_CHECK_FAILED");
      }
      if (prepared.cwd !== ctx.cwd) return blockedAnswer("HOST_CHECK_FAILED");
      return deliver({ kind: "prepared", value: prepared });
    }

    const existing = session.preparing.get(capture.stepKey);
    if (existing !== undefined) {
      if (existing.captureDigest !== capture.digest) {
        return blockedAnswer("HOST_CHECK_FAILED");
      }
      if (existing.generation !== publication.generation) {
        return blockedAnswer("HOST_CHECK_FAILED");
      }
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
