/** Host-provided sandbox capabilities used by the default-run policy. */
export type ReceiptFailure =
  | "missing"
  | "expired"
  | "backend-unavailable"
  | "network-policy-missing"
  | "cross-session"
  | "tampered"
  | "unsupported-shell";

export type SandboxNetworkPolicy = "none" | "proxied" | "host";

export interface SandboxReceipt {
  readonly sessionId: string;
  readonly backend: string;
  readonly planRevision: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly workspaceRoot: string;
  readonly networkPolicy: SandboxNetworkPolicy;
}

export type SandboxReceiptFields = SandboxReceipt;

export interface ReceiptCheckInput {
  readonly nowMs: number;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly shell?: "bash" | "powershell";
  readonly needsNetwork?: boolean;
}

export type ReceiptCheck = { readonly ok: true } | { readonly ok: false; readonly reason: ReceiptFailure };

/** Project the actual capability data into an immutable receipt. */
export function createSandboxReceipt(fields: SandboxReceiptFields): SandboxReceipt {
  return Object.freeze({
    sessionId: fields.sessionId,
    backend: fields.backend,
    planRevision: fields.planRevision,
    issuedAtMs: fields.issuedAtMs,
    expiresAtMs: fields.expiresAtMs,
    workspaceRoot: fields.workspaceRoot,
    networkPolicy: fields.networkPolicy,
  });
}

/** Check freshness and whether the backend supplies the requested capabilities. */
export function receiptAllows(receipt: SandboxReceipt | undefined, input: ReceiptCheckInput): ReceiptCheck {
  if (receipt === undefined) return { ok: false, reason: "missing" };
  try {
    if (typeof receipt.sessionId !== "string" || !receipt.sessionId ||
        typeof receipt.workspaceRoot !== "string" || !receipt.workspaceRoot ||
        typeof receipt.backend !== "string" || !receipt.backend ||
        typeof receipt.planRevision !== "string" || !receipt.planRevision ||
        !Number.isSafeInteger(receipt.issuedAtMs) || !Number.isSafeInteger(receipt.expiresAtMs) ||
        receipt.issuedAtMs < 0 || receipt.expiresAtMs <= receipt.issuedAtMs ||
        !["none", "proxied", "host"].includes(receipt.networkPolicy)) {
      return { ok: false, reason: "tampered" };
    }
    if (!Number.isFinite(input.nowMs) || input.nowMs < receipt.issuedAtMs || input.nowMs >= receipt.expiresAtMs) {
      return { ok: false, reason: "expired" };
    }
    if (receipt.sessionId !== input.sessionId || receipt.workspaceRoot !== input.workspaceRoot) {
      return { ok: false, reason: "cross-session" };
    }
    const shell = receipt.backend === "windows-mxc" ? "powershell"
      : receipt.backend === "linux-bwrap-landlock-seccomp" ? "bash" : undefined;
    if (shell === undefined) return { ok: false, reason: "backend-unavailable" };
    if (input.shell !== undefined && input.shell !== shell) return { ok: false, reason: "unsupported-shell" };
    if (input.needsNetwork === true && receipt.networkPolicy !== "proxied") {
      return { ok: false, reason: "network-policy-missing" };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "tampered" };
  }
}
