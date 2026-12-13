import { executionConfigSchema } from "#config/execution-source-schema";
import type { RuleExecutionContext } from "./types";

/** Validate only the platform and sandbox configuration, never host environment values. */
export function isRuleExecutionContext(value: unknown): value is RuleExecutionContext {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const execution = value as Record<string, unknown>;
    if (Object.keys(execution).some(key => key !== "platform" && key !== "sandbox" && key !== "mode") ||
        typeof execution.platform !== "string" || !execution.platform.trim() ||
        (execution.mode !== undefined && !["read-only", "default", "auto-review", "full-access"].includes(execution.mode as string)) ||
        execution.sandbox === null || typeof execution.sandbox !== "object" || Array.isArray(execution.sandbox)) return false;
    const sandbox = execution.sandbox as Record<string, unknown>;
    return Object.keys(sandbox).every(key => key === "enabled" || key === "backend" || key === "configuration") &&
      typeof sandbox.enabled === "boolean" && typeof sandbox.backend === "string" && sandbox.backend.trim().length > 0 &&
      executionConfigSchema.safeParse(sandbox.configuration).success;
  } catch {
    return false;
  }
}
