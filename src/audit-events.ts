import type { ApprovalChainAuditEvent } from "#approve-chain/services/audit/audit";
import type { Reason } from "#approve-chain/contracts";
import type { StepOutcome } from "#approve-chain/index";
import type { ReviewerMode as PermissionMode } from "#approve-chain/services/context";

export type AuditEvent =
  | ApprovalChainAuditEvent
  | { readonly kind: "publication"; readonly sessionId: string; readonly mode: PermissionMode }
  | { readonly kind: "invalidate"; readonly sessionId: string; readonly reason: string }
  | {
      readonly kind: "step";
      readonly sessionId: string;
      readonly requestId: string;
      readonly stepKey: string;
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
  disposeSession?(sessionId: string): void;
}
