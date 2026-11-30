import { describe, expect, it } from "vitest";

import { sandboxToolFailureReason } from "#sandbox/pi";
import { SANDBOX_TOOL_TIMEOUT_MS } from "#sandbox/sandbox-tools";
import { sentenceFor } from "../../src/approve-core/reasons";

/**
 * The documented per-call cap is 60 s, but the same `execution-timeout` code
 * also carries the native start timeout and a pre-start deadline refusal. Only
 * the plan-deadline reason may be reworded (design §6.4).
 */
describe("sandbox tool failure wording (design §6.4)", () => {
  it("names the restricted-mode per-call cap when the plan deadline expires", () => {
    expect(sandboxToolFailureReason({ code: "execution-timeout", reason: "execution deadline expired" }, sentenceFor))
      .toBe(`sandbox tool timed out after ${SANDBOX_TOOL_TIMEOUT_MS / 1000}s`);
    expect(SANDBOX_TOOL_TIMEOUT_MS / 1000).toBe(60);
  });

  it.each([
    "start timed out",
    "plan deadline expired before the native process started",
  ])("keeps another execution-timeout reason intact: %s", (reason) => {
    expect(sandboxToolFailureReason({ code: "execution-timeout", reason }, sentenceFor)).toBe(reason);
  });

  it("renders typed sandbox refusals and keeps ordinary failures intact", () => {
    expect(sandboxToolFailureReason({ code: "scope-expansion", reason: "target is outside the approved scope" }, sentenceFor))
      .toBe("Sandbox denied: this call is outside the sandbox scope.");
    expect(sandboxToolFailureReason({ code: "plan-invalidated", reason: "policy changed after approval" }, sentenceFor))
      .toBe("Host check failed.");
    expect(sandboxToolFailureReason({ code: "sandbox-unavailable", reason: "native runtime missing" }, sentenceFor))
      .toBe("Host execution is not available for this call.");
    expect(sandboxToolFailureReason({ code: "protected-path", reason: "protected path requires approval" }, sentenceFor))
      .toBe("Sensitive path denied.");
    expect(sandboxToolFailureReason({ code: "execution-failed", reason: "sandbox protocol failure" }, sentenceFor))
      .toBe("sandbox protocol failure");
    expect(sandboxToolFailureReason({ code: "execution-cancelled", reason: "request was aborted" }, sentenceFor))
      .toBe("request was aborted");
  });
});
