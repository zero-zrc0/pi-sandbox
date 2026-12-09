import { formatPiSandboxError } from "../../error-format";
import type { ReasonCode } from "#approve-chain/contracts/decision-reasons";
import { sandboxToolRefusalCode } from "../tools/sandbox-tools";

export interface OperationOutputChunk {
  readonly stream: "stdout" | "stderr";
  readonly data: string;
}

export interface OperationRunOptions {
  readonly signal?: AbortSignal;
  /** Pi's shell timeout, already converted from seconds to milliseconds. */
  readonly timeoutMs?: number;
  readonly onOutput?: (chunk: OperationOutputChunk) => void;
  /** Pi's requested cwd. The runner must verify it against the approved plan. */
  readonly cwd?: string;
}

/** A controlled operation could not produce a normal Pi result. */
export class ControlledOperationError extends Error {
  readonly code: string;
  readonly reason: string;

  constructor(code: string, reason: string, renderReason: (code: ReasonCode) => string) {
    const refusalCode = sandboxToolRefusalCode(code);
    const message = code === "aborted"
      ? "Operation aborted"
      : code === "timeout"
        ? reason
        : refusalCode === undefined
          ? formatPiSandboxError(`[${code}] ${reason}`)
          : renderReason(refusalCode);
    super(message);
    this.name = "ControlledOperationError";
    this.code = code;
    this.reason = reason;
  }
}
