import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sentenceFor } from "../../src/approve-chain/contracts/decision-reasons";
import { type SandboxBypassOptions, createSandboxBypass, SANDBOX_BYPASS_TOOL_NAME } from "../../src/sandbox/adapters/pi/tool-elevation";

const TARGET = "bypass_test_plugin";
const targetParameters = Type.Object({ marker: Type.String() });
const result = { content: [{ type: "text" as const, text: "host-result" }], details: {} };

function tool(
  name: string,
  exposure: "direct" | "hidden" = "direct",
  execute = vi.fn(async () => result),
): ToolDefinition<any, any, any> {
  return {
    name,
    label: name,
    description: name,
    parameters: targetParameters,
    exposure,
    execute,
  };
}

function setup(options: {
  mode?: "read-only" | "default" | "auto-review" | "full-access";
  controlled?: boolean;
  tier?: "default" | "host";
  exposure?: "direct" | "hidden";
} = {}) {
  let mode = options.mode ?? "default";
  let policyRevision = "policy-1";
  let sessionId = "bypass-session";
  const controlled = options.controlled ?? true;
  let activeTools = [SANDBOX_BYPASS_TOOL_NAME];
  const definitions: ToolDefinition<any, any, any>[] = [];
  const targetExecute = vi.fn(async () => result);
  const targetDefinition = tool(TARGET, options.exposure, targetExecute);
  definitions.push(targetDefinition);
  const api = {
    registerTool: (definition: ToolDefinition<any, any, any>) => definitions.push(definition),
    getAllTools: () => definitions.map((definition) => ({
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters,
      exposure: definition.exposure ?? "direct",
      sourceInfo: { path: definition.name === TARGET && controlled ? "src/index.ts" : `${definition.name}.ts` },
    })),
    getActiveTools: () => [...activeTools],
    setActiveTools: (names: string[]) => { activeTools = [...names]; },
    appendEntry: vi.fn(),
  } as unknown as ExtensionAPI;
  const recorded = vi.fn();
  const defaultExecute = vi.fn(async () => result);
  const validateElevation = vi.fn(() => true);
  const reviewer = vi.fn<SandboxBypassOptions["reviewer"]>();
  const bypass = createSandboxBypass(api, {
    reviewer,
    mode: () => mode,
    recordExecution: recorded,
    execution: {
      renderReason: sentenceFor,
      configurationRevision: () => policyRevision,
      resolveHostTool: (name, schema) =>
        controlled && name === TARGET && schema === targetParameters
          ? targetDefinition
          : undefined,
      prepareElevation: (_name, args, tier) => ({
        elevation: { tier },
        arguments: args,
      }),
      executeDefault: defaultExecute,
      validateElevation,
    },
  });
  api.registerTool(bypass.tool);

  const callableTarget = {
    name: TARGET,
    parameters: targetParameters,
    execute: async (toolCallId: string, args: Record<string, unknown>) =>
      targetDefinition.execute(toolCallId, args, undefined, undefined, context),
  };
  const context = {
    sessionManager: { getSessionId: () => sessionId },
    get tools() { return activeTools.includes(TARGET) ? [callableTarget] : []; },
  } as unknown as ExtensionToolContext;
  const requestInput = (argumentsValue: Record<string, unknown> = { marker: "fixed" }) => ({
    reason: "Need the plugin host capability for this one call.",
    toolName: TARGET,
    arguments: argumentsValue,
    tier: options.tier ?? "host",
  });
  const execute = (toolCallId = "bypass-call", signal?: AbortSignal, input = requestInput()) => bypass.tool.execute(
    toolCallId,
    input as never,
    signal,
    undefined,
    context,
  );

  return {
    api,
    bypass,
    reviewer,
    context,
    execute,
    recorded,
    defaultExecute,
    validateElevation,
    setMode: (value: typeof mode) => { mode = value; },
    setPolicyRevision: (value: string) => { policyRevision = value; },
    setSessionId: (value: string) => { sessionId = value; },
    targetExecute,
    getActiveTools: () => [...activeTools],
    requestInput,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("one-time sandbox bypass tool", () => {
  it("accepts an explicit Default request without a prior permission denial", async () => {
    const test = setup({ tier: "default" });
    test.reviewer.mockImplementation(async (input) => {
      expect(input.elevation?.tier).toBe("default");
      return undefined;
    });

    await expect(test.execute("first-request", undefined, {
      ...test.requestInput(),
      tier: "default",
    })).resolves.toBe(result);

    expect(test.defaultExecute).toHaveBeenCalledTimes(1);
    expect(test.targetExecute).not.toHaveBeenCalled();
  });

  it("validates, freezes and executes a registered plugin once after review", async () => {
    const test = setup();
    expect(test.bypass.tool.name).toBe("request_tool_elevation");
    expect(test.bypass.tool.description).toContain("one-time elevation");
    expect(test.bypass.tool.parameters.properties).toHaveProperty("tier");
    expect(test.bypass.tool.parameters.properties).not.toHaveProperty("scope");
    const original = test.requestInput();
    test.reviewer.mockImplementation(async (input) => {
      expect(input.targetToolName).toBe(TARGET);
      expect(input.toolDescription).toBe(TARGET);
      expect(input.arguments).toEqual({ marker: "fixed" });
      expect(input.originalArguments).toEqual({ marker: "fixed" });
      expect(input.reason).toContain("one call");
      original.arguments.marker = "mutated after preflight";
      return undefined;
    });

    const output = await test.execute("bypass-call", undefined, original);
    expect(output).toBe(result);
    expect(test.targetExecute).toHaveBeenCalledTimes(1);
    expect(test.targetExecute).toHaveBeenCalledWith(
      "bypass-call:sandbox-bypass-target",
      { marker: "fixed" },
      undefined,
      undefined,
      test.context,
    );
    expect(test.getActiveTools()).toEqual([SANDBOX_BYPASS_TOOL_NAME]);
    expect(test.recorded).toHaveBeenCalledWith(expect.objectContaining({
      targetToolName: TARGET,
      state: "completed",
      impact: "known",
    }));
  });

  it("rejects unregistered targets and binds changed arguments", async () => {
    const untrusted = setup({ controlled: false });
    const reviewer = vi.fn(async () => undefined);
    untrusted.reviewer.mockImplementation(reviewer);
    await expect(untrusted.execute()).rejects.toThrow("Host execution is not available for this call.");
    expect(reviewer).not.toHaveBeenCalled();

    const differentArguments = setup();
    differentArguments.reviewer.mockImplementation(async (input) => {
      expect(input.arguments).toEqual({ marker: "changed" });
      return undefined;
    });
    await expect(differentArguments.execute("changed-call", undefined, differentArguments.requestInput({ marker: "changed" })))
      .resolves.toBe(result);
  });

  it("rejects unknown, self-targeted, and schema-invalid requests before review", async () => {
    const test = setup();
    await expect(test.execute("missing-tier-call", undefined, {
      ...test.requestInput(),
      tier: undefined,
    } as never)).rejects.toThrow("Unknown reason denied.");
    await expect(test.execute("unknown-call", undefined, { ...test.requestInput(), toolName: "missing-tool" }))
      .rejects.toThrow("Unknown reason denied.");
    await expect(test.execute("self-call", undefined, {
      reason: "self",
      toolName: SANDBOX_BYPASS_TOOL_NAME,
      arguments: {},
      tier: "host",
    })).rejects.toThrow("Unknown reason denied.");
    await expect(test.execute("schema-call", undefined, test.requestInput({ marker: 42 })))
      .rejects.toThrow("Unknown reason denied.");
    expect(test.targetExecute).not.toHaveBeenCalled();
  });

  it("does not execute after a denied or failed approval", async () => {
    const denied = setup();
    denied.reviewer.mockImplementation(async () => ({ block: true, reason: "Human denied." }));
    await expect(denied.execute()).rejects.toThrow("Human denied.");
    expect(denied.targetExecute).not.toHaveBeenCalled();

    const failedReview = setup();
    failedReview.reviewer.mockImplementation(async () => { throw new Error("reviewer-timeout"); });
    await expect(failedReview.execute()).rejects.toThrow("The approval check failed.");
    expect(failedReview.targetExecute).not.toHaveBeenCalled();
  });

  it("sends a reused request ID through review again", async () => {
    const test = setup();
    test.reviewer.mockResolvedValueOnce({ block: true, reason: "Human denied." });
    test.reviewer.mockResolvedValueOnce(undefined);

    await expect(test.execute("same-call")).rejects.toThrow("Human denied.");
    await expect(test.execute("same-call")).resolves.toBe(result);
    expect(test.reviewer).toHaveBeenCalledTimes(2);
    expect(test.targetExecute).toHaveBeenCalledTimes(1);
  });

  it("binds an explicit request to its session and rejects cancellation", async () => {
    const wrongSession = setup();
    wrongSession.reviewer.mockImplementation(async () => {
      wrongSession.setSessionId("other-session");
      return undefined;
    });
    await expect(wrongSession.execute()).rejects.toThrow("Host check failed.");
    expect(wrongSession.targetExecute).not.toHaveBeenCalled();
    expect(wrongSession.getActiveTools()).toEqual([SANDBOX_BYPASS_TOOL_NAME]);

    const cancelled = setup();
    cancelled.reviewer.mockImplementation(async () => undefined);
    const abort = new AbortController();
    abort.abort();
    await expect(cancelled.execute("bypass-call", abort.signal)).rejects.toThrow("Operation aborted");
    expect(cancelled.targetExecute).not.toHaveBeenCalled();
  });

  it("records thrown target outcomes as unknown without retrying", async () => {
    const test = setup();
    test.reviewer.mockImplementation(async () => undefined);
    test.targetExecute.mockRejectedValueOnce(new Error("target-result-unknown"));

    await expect(test.execute()).rejects.toThrow("target-result-unknown");

    expect(test.targetExecute).toHaveBeenCalledTimes(1);
    expect(test.recorded).toHaveBeenCalledWith(expect.objectContaining({
      state: "failed",
      impact: "unknown",
    }));
  });

  it("refuses a target whose canonical scope changed during approval", async () => {
    const test = setup();
    test.reviewer.mockImplementation(async () => {
      test.validateElevation.mockReturnValue(false);
      return undefined;
    });
    await expect(test.execute()).rejects.toThrow("Host check failed.");
    expect(test.targetExecute).not.toHaveBeenCalled();
  });

  it("returns a completed target result when execution recording fails", async () => {
    const test = setup();
    test.reviewer.mockImplementation(async () => undefined);
    test.recorded.mockImplementation(() => { throw new Error("audit-unavailable"); });

    await expect(test.execute()).resolves.toBe(result);

    expect(test.targetExecute).toHaveBeenCalledTimes(1);
  });

  it("keeps elevation available in read-only and uses Default sandbox for local writes", async () => {
    const test = setup({ tier: "default" });
    test.setMode("read-only");
    test.bypass.syncMode("read-only");
    expect(test.getActiveTools()).toContain(SANDBOX_BYPASS_TOOL_NAME);
    test.reviewer.mockImplementation(async (input) => {
      expect(input.elevation?.tier).toBe("default");
      return undefined;
    });
    await expect(test.execute()).resolves.toBe(result);
    expect(test.defaultExecute).toHaveBeenCalledTimes(1);
    expect(test.targetExecute).not.toHaveBeenCalled();
    test.bypass.syncMode("default");
    test.setMode("default");
    expect(test.getActiveTools()).toContain(SANDBOX_BYPASS_TOOL_NAME);
  });

  it("resyncs elevation-tool visibility when Sandbox changes in the same mode", () => {
    const test = setup();
    test.bypass.syncMode("default", "bypass-session", false);
    expect(test.getActiveTools()).not.toContain(SANDBOX_BYPASS_TOOL_NAME);

    test.bypass.syncMode("default", "bypass-session", true);
    expect(test.getActiveTools()).toContain(SANDBOX_BYPASS_TOOL_NAME);
  });

  it("allows an approved exact Host request in read-only without changing mode", async () => {
    const test = setup({ mode: "read-only" });
    test.reviewer.mockImplementation(async (input) => {
      expect(input.elevation?.tier).toBe("host");
      return undefined;
    });
    await expect(test.execute()).resolves.toBe(result);
    expect(test.targetExecute).toHaveBeenCalledTimes(1);
    expect(test.defaultExecute).not.toHaveBeenCalled();
  });

  it("uses the original executor for controlled tools, including hidden built-ins", async () => {
    const test = setup({ controlled: true, exposure: "hidden" });
    test.reviewer.mockImplementation(async () => undefined);
    await expect(test.execute()).resolves.toBe(result);
    expect(test.targetExecute).toHaveBeenCalledTimes(1);
  });
});
