import type { CallState, Reason } from "#approve-chain/contracts";
import type { SessionMemoryFinalizeInput, ReviewRevisions } from "#approve-chain/services/context/types";
import type { PermissionMode } from "../../../contracts";
import { canonicalJson } from "../../../canonical-json";
import { createPermissionRequestId } from "../../contracts/permission-request-id";

export interface ModelSessionDecision {
  readonly decision: "allow" | "deny";
  readonly requestId: string;
  readonly reason?: Reason;
}

interface Candidate {
  readonly key: string;
  readonly sessionId: string;
  readonly stepKey: string;
  readonly callId: string;
  readonly toolName: string;
  readonly parentToolCallId?: string;
  readonly arguments: string;
  readonly owner: string;
  readonly revisions: ReviewRevisions;
  readonly mode: PermissionMode;
  readonly decision: ModelSessionDecision;
}

const LIMIT = 512;
const PATH_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);
const SHELL_TOOLS = new Set(["bash", "shell", "powershell"]);

function matchKey(call: CallState, cwd: string, mode: PermissionMode, scope: string | undefined): string | undefined {
  if (!scope || !cwd || call.hostExecutionRequest !== undefined || call.decision === "escalate") return undefined;
  if (PATH_TOOLS.has(call.toolName) && !call.selectedFilePath) return undefined;
  let shell: unknown;
  if (SHELL_TOOLS.has(call.toolName)) {
    const analysis = call.shellAnalysis;
    if (analysis === undefined || analysis.completeness !== "complete" || analysis.targets.unknown ||
        analysis.targets.targets.some(target => target.actualPath === undefined || target.effect === "unknown")) return undefined;
    shell = {
      targets: analysis.targets,
      invocations: analysis.programInvocations.map(({ program, executable, argv, cwd: invocationCwd }) =>
        ({ program, executable, argv, cwd: invocationCwd })),
      operations: analysis.operations.map(({ effects, fileTargets, networkTargets, dynamicExecution, processSpawn, complete, source }) =>
        ({ effects, fileTargets, networkTargets, dynamicExecution, processSpawn, complete, source })),
    };
  }
  return canonicalJson({ toolName: call.toolName, arguments: call.arguments, cwd, mode, scope,
    selectedFilePath: call.selectedFilePath, selectedShellTarget: call.selectedShellTarget, shell });
}

/** Holds model suggestions only for the lifetime of one host session. */
export class ModelSessionMemory {
  private readonly pending = new Map<string, Candidate>();
  private readonly decisions = new Map<string, ModelSessionDecision>();
  private disposed = false;

  stage(input: {
    readonly sessionId: string;
    readonly stepKey: string;
    readonly owner: string;
    readonly revisions: ReviewRevisions;
    readonly cwd: string;
    readonly mode: PermissionMode;
    readonly scope?: string;
    readonly call: CallState;
    readonly verdict: "allow" | "deny";
    readonly reason?: string;
  }): void {
    if (this.disposed || input.mode !== "auto-review" || input.call.decision !== "ask") return;
    const key = matchKey(input.call, input.cwd, input.mode, input.scope);
    if (key === undefined) return;
    const requestId = createPermissionRequestId();
    const decision: ModelSessionDecision = { decision: input.verdict, requestId,
      ...(input.verdict !== "deny" ? {} : { reason: { code: "AUTO_REVIEW_DENIED", detail: input.reason || "A previous model review denied this call." } }) };
    const candidate: Candidate = { key, sessionId: input.sessionId, stepKey: input.stepKey, callId: input.call.toolCallId,
      toolName: input.call.toolName, parentToolCallId: input.call.parentToolCallId,
      arguments: canonicalJson(input.call.arguments), owner: input.owner,
      revisions: input.revisions, mode: input.mode, decision };
    const pendingKey = canonicalJson([input.sessionId, input.stepKey, input.call.toolCallId]);
    this.pending.delete(pendingKey);
    this.pending.set(pendingKey, candidate);
    while (this.pending.size > LIMIT) this.pending.delete(this.pending.keys().next().value!);
  }

  read(call: CallState, input: { readonly cwd: string; readonly mode: PermissionMode; readonly scope?: string }): ModelSessionDecision | undefined {
    if (this.disposed) return undefined;
    const key = matchKey(call, input.cwd, input.mode, input.scope);
    return key === undefined ? undefined : this.decisions.get(key);
  }

  finalize(input: SessionMemoryFinalizeInput): void {
    if (this.disposed || input.signal?.aborted) return;
    for (const [pendingKey, candidate] of this.pending) {
      if (candidate.sessionId !== input.sessionId || candidate.stepKey !== input.stepKey) continue;
      this.pending.delete(pendingKey);
      const call = input.calls.find(item => item.toolCallId === candidate.callId);
      if (input.owner !== candidate.owner || input.mode !== candidate.mode ||
          canonicalJson(input.revisions) !== canonicalJson(candidate.revisions) ||
          call === undefined || call.decision !== candidate.decision.decision || call.toolName !== candidate.toolName ||
          call.parentToolCallId !== candidate.parentToolCallId ||
          canonicalJson(call.arguments) !== candidate.arguments) continue;
      this.decisions.delete(candidate.key);
      this.decisions.set(candidate.key, candidate.decision);
      while (this.decisions.size > LIMIT) this.decisions.delete(this.decisions.keys().next().value!);
    }
  }

  discard(toolCallId: string): void {
    for (const [key, candidate] of this.pending) if (candidate.callId === toolCallId) this.pending.delete(key);
  }

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
    this.decisions.clear();
  }
}
