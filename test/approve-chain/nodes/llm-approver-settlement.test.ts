import { describe, expect, it } from "vitest";
import { trackSettlement } from "#approve-chain/nodes/llm-approver/runtime";

describe("trackSettlement", () => {
  it("releases once after the dependency settles", async () => {
    let releases = 0;
    const value = await trackSettlement(Promise.resolve("reply"), () => { releases += 1; });
    expect(value).toBe("reply");
    expect(releases).toBe(1);
  });

  it("releases an aborted request before the dependency settles", async () => {
    const controller = new AbortController();
    let releases = 0;
    let resolveDependency: ((value: string) => void) | undefined;
    const pending = new Promise<string>((resolve) => { resolveDependency = resolve; });
    const tracked = trackSettlement(pending, () => { releases += 1; }, controller.signal);

    controller.abort();
    await expect(tracked).rejects.toThrow("aborted");
    expect(releases).toBe(1);

    resolveDependency?.("late reply");
    await Promise.resolve();
    expect(releases).toBe(1);
  });

  it("starts released when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    let releases = 0;
    const tracked = trackSettlement(new Promise<string>(() => undefined), () => { releases += 1; }, controller.signal);
    await expect(tracked).rejects.toThrow("aborted");
    expect(releases).toBe(1);
  });

  it("releases once when the aborted dependency rejects later", async () => {
    const controller = new AbortController();
    let releases = 0;
    let rejectDependency: ((error: Error) => void) | undefined;
    const pending = new Promise<string>((_resolve, reject) => { rejectDependency = reject; });
    const tracked = trackSettlement(pending, () => { releases += 1; }, controller.signal);

    controller.abort();
    await expect(tracked).rejects.toThrow("aborted");
    rejectDependency?.(new Error("provider failure"));
    await Promise.resolve();
    expect(releases).toBe(1);
  });
});
