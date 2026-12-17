import { approvalText, resolveApprovalLanguage } from "../ui/approval-i18n";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatPiSandboxError } from "../../error-format";
import { isMcpAdapterTool } from "#approve-chain/services/tool-analysis/access-intent/mcp-targets";
import { createStepPreparation } from "#approve-chain/services/node-loader/step-nodes";
import { driveStepChain } from "#approve-chain/runtime/run-step-chain";
import { withStepAudit } from "#approve-chain/services/audit/audit";
import { ApprovalChain } from "#approve-chain/index";
import type { HostSession } from "../session/state";
import type { RunChainPort, AuditEvent, PermissionExtensionOptions } from "./extension-ports";

const MAX_AUDIT_REASON = 2_000;

export type HostRuntime = ReturnType<typeof createHostRuntime>;

export function createHostRuntime(options: PermissionExtensionOptions) {
  const now = options.clock ?? Date.now;
  const auditSink = options.audit;
  const runChain: RunChainPort = input => withStepAudit(audit, () => (options.runChain ?? driveStepChain)(input));
  const sessions = new Map<string, HostSession>();
  const runningAgents = new Map<string, { readonly done: Promise<void>; readonly finish: () => void }>();

  const finishAgent = (id: string): void => {
    const running = runningAgents.get(id);
    runningAgents.delete(id);
    if (running !== undefined) setImmediate(running.finish);
  };
  const auditNotified = new Set<string>();
  let pi: ExtensionAPI | undefined;

  function audit(event: AuditEvent): void {
    if (auditSink === undefined) return;
    try {
      auditSink.write(event);
    } catch {
      // A failed audit write is reported at most once per session and must
      // never change an approval result.
      if (auditNotified.has(event.sessionId)) return;
      auditNotified.add(event.sessionId);
      const session = sessions.get(event.sessionId);
      try {
        session?.ctx?.ui?.notify(
          formatPiSandboxError("The audit log could not be written; approval results are unaffected."),
          "warning",
        );
      } catch {
        // Notifying is best effort too.
      }
    }
  }

  function auditError(sessionId: string, area: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    audit({ kind: "error", sessionId, area, detail: detail.slice(0, MAX_AUDIT_REASON) });
  }

  function sendMessage(
    message: { readonly customType: string; readonly content: string; readonly display: boolean },
    opts?: { readonly triggerTurn?: boolean; readonly deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void {
    try {
      pi?.sendMessage(message, opts);
    } catch {
      // A reminder is informational; its failure never changes a decision.
    }
  }

  function appendEntry(customType: string, data?: unknown): void {
    try {
      pi?.appendEntry(customType, data);
    } catch {
      // Persisted reminder state is best effort.
    }
  }

  function safeToolNames(): readonly string[] | undefined {
    if (pi === undefined) return undefined;
    try {
      return (pi.getAllTools() ?? []).map((tool) => tool.name);
    } catch {
      return undefined;
    }
  }

  /** True when Pi registered `mcp` as an adapter tool for this session. */
  function mcpAdapterToolRegistered(): boolean {
    if (pi === undefined) return false;
    try {
      return isMcpAdapterTool(pi.getAllTools().find((tool) => tool.name === "mcp"));
    } catch {
      return false;
    }
  }

  const stepPreparation = createStepPreparation({
    analysis: options.analysis,
    auditError,
    ...(options.sandboxRun === undefined ? {} : { sandboxRun: options.sandboxRun }),
    mcpDiscovery: (capture) => capture.calls.some((call) => call.toolName === "mcp") &&
      mcpAdapterToolRegistered(),
  });
  const chain = new ApprovalChain(stepPreparation);

  return {
    text: approvalText[resolveApprovalLanguage()],
    options, now, sessions, runningAgents, finishAgent, chain, runChain,
    audit, auditError, sendMessage, appendEntry, safeToolNames,
    bindApi(api: ExtensionAPI) { pi = api; },
  };
}
