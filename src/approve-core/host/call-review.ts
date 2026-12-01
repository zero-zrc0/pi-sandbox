import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { Reason, StepCapture } from "#approve-core/contracts";
import type { ReviewCaptureResult, ReviewToolEvent } from "#approve-core/context";
import type { SessionReviewPort } from "#approve-core/runtime";
import { reviewDigest } from "#approve-core/context/types";
import type { ChainEffectiveBaseline } from "#approve-core/chain/facts";
import type { ToolElevationRequest } from "../../elevation";
import { createPermissionRequestId } from "./permission-request-id";
import type { HumanPromptTarget } from "./human-approval";
import { PATH_SESSION_TOOLS, SHELL_SESSION_TOOLS, sessionCommandUnits } from "./session-commands";
import { effectiveMode } from "./session-state";
import type { HostSession, PermissionPublication, PreparationResult, PreparedStep, PreparingStep } from "./session-state";
import type { StepOutcome } from "#approve-core/index";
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
  readonly allowHostExecution: boolean;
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
    readonly effectiveBaseline?: ChainEffectiveBaseline;
    readonly includeMemoryReviews: boolean;
  },
): SessionReviewPort {
  const parentToolCallId = nonEmpty((event as { parentToolCallId?: unknown }).parentToolCallId);
  const recordCall = (): void => {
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
    if (request.toolCallId !== event.toolCallId) return undefined;
    const baselineResult = ports.effectiveBaseline === undefined
      ? undefined
      : { effectiveBaseline: ports.effectiveBaseline };
    if (!ports.includeMemoryReviews) return baselineResult;
    const remembered = PATH_SESSION_TOOLS.has(event.toolName)
      ? undefined
      : session.askDecisions.lookup(event.toolName, event.input);
    if (remembered !== undefined) {
      recordCall();
      ports.audit({
        kind: "session-decision",
        sessionId: session.id,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        decision: remembered.decision,
        requestId: remembered.requestId,
      });
      return {
        decision: remembered.decision === "allow" ? "approve" : "deny",
        ...baselineResult,
        ...(remembered.decision === "allow" ? {} : {
          reason: { code: "HUMAN_DENIED", detail: "A previous decision denied this call." },
        }),
      };
    }
    if (
      input.hostExecutionRequest === undefined &&
      session.commandGrants.size > 0 &&
      SHELL_SESSION_TOOLS.has(event.toolName)
    ) {
      const command = (event.input as Readonly<Record<string, unknown>>).command;
      if (typeof command === "string" && command.trim().length > 0) {
        const units = await sessionCommandUnits(command, ctx.cwd);
        if (units !== undefined && session.commandGrants.matches(command, units)) {
          recordCall();
          ports.audit({
            kind: "session-decision",
            sessionId: session.id,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            decision: "allow",
            requestId: createPermissionRequestId(),
          });
          return { decision: "approve", ...baselineResult };
        }
      }
    }
    return baselineResult;
  };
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
    allowHostExecution: boolean,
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
    const fixed = session.preparedByCall.get(event.toolCallId);
    if (fixed !== undefined) {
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
      if (!capturedCallMatches(fixed.capture, event, parentToolCallId, input.hostExecutionRequest, reviewDigest)) {
        return blockedAnswer("HOST_CHECK_FAILED");
      }
      // A prepared step answers only the directory it was prepared in.
      if (fixed.cwd !== ctx.cwd) return blockedAnswer("HOST_CHECK_FAILED");
      const outcome = await fixed.handle.join(event.toolCallId, { cwd: ctx.cwd });
      auditStep(session, requestId, fixed, event, outcome);
      return answerFor(outcome, input.allowHostExecution, input.hostExecutionRequest);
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
    const sessionReviews = mode !== "full-access" || effectiveBaseline !== undefined
      ? createSessionReviewPort(session, ctx, event, input, {
          audit,
          recordToolEvent,
          includeMemoryReviews: mode !== "full-access",
          ...(effectiveBaseline === undefined ? {} : { effectiveBaseline }),
        })
      : undefined;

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
        const prepared = result.value;
        const outcome = await prepared.handle.join(event.toolCallId);
        auditStep(session, requestId, prepared, event, outcome);
        return answerFor(outcome, input.allowHostExecution, input.hostExecutionRequest);
      }
      if (result.kind === "failed" && result.reason === "duplicate-step" &&
          input.recordCallInMemory !== false && session.runner.hasCall(event.toolCallId)) {
        const outcome = await session.runner.join({
          toolCallId: event.toolCallId,
          captureDigest: capture.digest,
          cwd: ctx.cwd,
          ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        });
        auditStep(session, requestId, {
          stepKey: capture.stepKey,
          captureDigest: capture.digest,
          generation: publication.generation,
        }, event, outcome);
        return answerFor(outcome, input.allowHostExecution, input.hostExecutionRequest);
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
    });
    return deliver(await preparing.promise);
  };
}
