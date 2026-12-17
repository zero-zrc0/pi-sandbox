import type { HumanRequest, HumanResponse } from "../../runtime/run-step-chain";
import { hasHostExecutionRequest } from "../../contracts/shared";
import { createPermissionRequestId } from "../../contracts/permission-request-id";
import type { AskSessionMemory } from "../../services/policy/ask-session-memory";
import { suggestSessionCommandGrants, type SessionCommandGrants } from "../../services/policy/session-command-grants";
import { PATH_SESSION_TOOLS, SHELL_SESSION_TOOLS, sessionCommandUnits } from "../../services/policy/session-commands";

export interface SessionPathApproval {
  readonly surfaces: readonly ("path_read" | "path_write")[];
  readonly scope: string;
  remember(decision: "allow" | "deny"): void;
}

export interface SessionPathApprovalRequest {
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly selectedFilePath?: string;
  readonly cwd: string;
}

export type HumanChoice = "approve" | "approve-session" | "deny" | "deny-session" | "cancel";

export interface SessionGrants {
  readonly askDecisions: AskSessionMemory;
  readonly commandGrants: SessionCommandGrants;
}

export function isEscalationRequest(request: Pick<HumanRequest, "summary" | "call">): boolean {
  return request.summary.decision === "escalate" || hasHostExecutionRequest(request.call);
}

export function canRemember(request: HumanRequest, pathApproval?: SessionPathApproval): boolean {
  return !isEscalationRequest(request) &&
    (!PATH_SESSION_TOOLS.has(request.call.toolName) || pathApproval !== undefined);
}

export async function applyHumanChoice(
  choice: HumanChoice,
  request: HumanRequest,
  session: SessionGrants | undefined,
  cwd: string,
  pathApproval?: SessionPathApproval,
): Promise<HumanResponse> {
  if (request.signal.aborted || !["approve", "approve-session", "deny", "deny-session"].includes(choice)) {
    return { decision: "cancel" };
  }
  if (choice === "approve-session" || choice === "deny-session") {
    if (!session || !canRemember(request, pathApproval)) return { decision: "cancel" };
    await rememberSession(choice === "approve-session" ? "allow" : "deny", request, session, cwd, pathApproval);
  }
  if (choice === "approve" || choice === "approve-session") return { decision: "approve" };
  return { decision: "deny", reason: { code: "HUMAN_DENIED", detail: "The user denied the request." } };
}

async function rememberSession(
  decision: "allow" | "deny",
  request: HumanRequest,
  session: SessionGrants,
  cwd: string,
  pathApproval?: SessionPathApproval,
): Promise<void> {
  const toolName = typeof request.call?.toolName === "string" ? request.call.toolName : "";
  if (toolName.length === 0) return;
  if (!PATH_SESSION_TOOLS.has(toolName)) {
    try {
      session.askDecisions.remember(toolName, request.call?.arguments, decision, createPermissionRequestId());
    } catch {
      // Remembering is advisory and never changes the decision itself.
    }
  }
  try {
    pathApproval?.remember(decision);
  } catch {
    // A path-scope update never changes this call's human decision.
  }
  if (!SHELL_SESSION_TOOLS.has(toolName)) return;
  const command = request.call?.arguments?.command;
  if (typeof command !== "string" || command.trim().length === 0) return;
  const units = await sessionCommandUnits(command, cwd);
  if (units === undefined || request.signal.aborted) return;
  try {
    if (decision === "allow") {
      const grants = suggestSessionCommandGrants(units);
      if (grants.length > 0) session.commandGrants.remember(grants);
    } else {
      // A session deny must also retire an earlier family allow.
      session.commandGrants.forget(units);
    }
  } catch {
    // Family memory is advisory and never changes the decision itself.
  }
}
