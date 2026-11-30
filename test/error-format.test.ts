import { describe, expect, it } from "vitest";
import { formatPiSandboxError } from "../src/error-format";

describe("formatPiSandboxError", () => {
  it("returns the message as-is without adding a prefix", () => {
    expect(formatPiSandboxError("permission:protected-control-path: C:\\x\\.git\\config"))
      .toBe("permission:protected-control-path: C:\\x\\.git\\config");
  });

  it("does not parse or strip legacy markers", () => {
    expect(formatPiSandboxError("[pi-sandbox-error] : sandbox-bypass:protected-target: C:\\x"))
      .toBe("[pi-sandbox-error] : sandbox-bypass:protected-target: C:\\x");
  });

  it("normalizes Error values and empty text", () => {
    expect(formatPiSandboxError(new Error("boom"))).toBe("boom");
    expect(formatPiSandboxError("   ")).toBe("Unknown error");
  });
});
