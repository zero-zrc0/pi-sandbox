import type { ApprovalChain } from "#approve-chain/index";
import type { AuditService } from "../../audit";
import type { SessionOptions } from "../pi/extension-ports";
import type { createPiAdapter } from "../pi/adapter";
import type { approvalText, ApprovalLanguage } from "../ui/approval-i18n";
import type { SessionManager } from "../session/manager";
import { resolveOwner } from "../session/active-agent";
import { auditStep } from "./audit";
import { loadBatch } from "./load-batch";
import { answerFor, blockedAnswer } from "./review-result";
import { resolveHostPathIdentity } from "#sandbox/filesystem/path";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { Reason, StepInput, ToolCallFacts } from "#approve-chain/contracts";
import type { ReviewCaptureResult } from "#approve-chain/services/context";
import type {
  ExecutionBaselinePort,
  SessionReviewRequest,
} from "#approve-chain/runtime/run-step-chain";
import { canonicalJson } from "#approve-chain/services/policy/project-rules/types";
import type { ChainEffectiveBaseline } from "#approve-chain/contracts/execution-baseline";
import type { ToolElevationRequest } from "../../approve-chain";
import { createPermissionRequestId } from "#approve-chain/contracts/permission-request-id";
import type { HumanPromptTarget } from "#approve-chain/nodes/human";
import { effectiveMode } from "../session/state";
import type { HostSession, PermissionPublication } from "../session/state";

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
  sandboxCapability?(sessionId: string, toolCallId: string): {
    readonly available: boolean;
    readonly backend: string;
    readonly networkPolicy: "none" | "proxied";
    readonly planRevision?: string;
  };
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
  readonly event: ToolCallEvent;
  readonly request: CallReviewOptions;
  readonly executionBaseline?: ExecutionBaselinePort;
}

export interface ReviewHost {
  readonly chain: ApprovalChain;
  readonly pi: ReturnType<typeof createPiAdapter>;
  readonly audit: AuditService;
  readonly text: typeof approvalText[ApprovalLanguage];
  readonly options: Pick<SessionOptions, "sandbox" | "humanUI" | "promptTimeoutMs" | "bypassToolName"> & Required<Pick<SessionOptions, "resources">>;
}

export type ReviewSessions = Pick<SessionManager, "ensurePublication" | "publicationLifetimes">;

export async function resolveApproval(
  host: ReviewHost,
  sessions: ReviewSessions,
  session: HostSession,
  ctx: ExtensionContext,
  event: ToolCallEvent,
  input: CallReviewOptions,
): Promise<ReviewAnswer> {
  const { options, audit, chain, pi } = host;

  function capture(): BatchContext | undefined {
    const publication = input.publication ?? session.publication;
    if (!publication || publication !== session.publication || session.disposed) return;
    const owner = resolveOwner(session);
    const captured = session.memory.capture(owner);
    if (!captured.ok) return;
    const mode = effectiveMode(session) ?? publication.mode;
    const executionBaseline = baselineForStep(mode);
    return {
      manifest: captured.view.manifest,
      failedBeforeExecution: session.failedBeforeExecution,
      registeredTools: pi.safeToolNames(),
      sanctionedArgumentRewrite: call => options.sandbox?.sanctionedArgumentRewrite?.(
        call.toolName, call.arguments, event.input, ctx) === true,
      mode,
      signal: AbortSignal.any([ctx.signal, sessions.publicationLifetimes.get(publication)?.signal]
        .filter((signal): signal is AbortSignal => signal !== undefined)),
      onError: error => audit.error(session.id, "analysis", error),
      load: approval => loadBatch(host, session, ctx, {
        approval, cwd: ctx.cwd, captured, owner, mode, publication,
        event, request: input,
        ...(executionBaseline === undefined ? {} : { executionBaseline }),
      }),
    };
  }

  function baselineForStep(mode: PermissionPublication["mode"]) {
    let effectiveBaseline: ChainEffectiveBaseline | undefined;
    const baselineProvider = options.sandbox?.effectiveBaseline;
    if (baselineProvider !== undefined) {
      try {
        effectiveBaseline = baselineProvider(event, ctx, input.hostExecutionRequest);
      } catch {
        effectiveBaseline = { filesystem: [] };
      }
    }
    return mode === "full-access" || baselineProvider === undefined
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
  }

  function verify(call: Call): boolean {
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

  session.ctx = ctx;
  if (!chain.has(session.id, event.toolCallId) && !input.publication && !session.publication) {
    await sessions.ensurePublication(ctx, session);
  }
  const parent = nonEmpty((event as { parentToolCallId?: unknown }).parentToolCallId);
  const requestId = createPermissionRequestId();
  const outcome = await chain.runChain({
    sessionId: session.id, toolCallId: event.toolCallId, toolName: event.toolName, input: event.input,
    parentToolCallId: parent, hostExecutionRequest: input.hostExecutionRequest,
  }, {
    cwd: ctx.cwd,
    runner: session.runner,
    capture,
    verify,
    audit: (step, result) => auditStep(audit.write, session, requestId, step, event, result),
  });
  if (outcome.decision === "blocked" && outcome.reason === "capture-mismatch") return blockedAnswer("HOST_CHECK_FAILED");
  return answerFor(outcome, input.hostExecutionRequest);
}
