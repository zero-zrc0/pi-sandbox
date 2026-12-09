/**
 * Single-step fact preparation.
 *
 * One preparation fixes its directory, publication, mode and signal, then
 * collects units, Bash and PowerShell facts, shell target reviews and the node
 * list from that one snapshot. The suite drives the module through its injected
 * analysis port and records what the port was asked, so "one directory" and "one
 * analysis" are observed effects rather than implementation details.
 */
import { describe, expect, it } from "vitest";
import type { StepCapture } from "#approve-chain/contracts";
import { createBuiltinApprovalNode } from "#approve-chain/nodes/approval-node";
import type { ReviewerMode } from "#approve-chain/context/types";
import type { SessionReviewPort } from "#approve-chain/step/run-step-chain";
import type { JudgmentInputs } from "#config/judgment-inputs";
import type { PermissionPublication } from "../../src/host/session-state";
import type { AnalysisPort, AnalysisStepInput } from "../../src/host/pi-extension";
import { createStepPreparation, type StepPreparationInput } from "../../src/host/step-preparation";
import type { BashProgramProvider, PowerShellProgramProvider } from "#approve-chain/nodes/analysis";
import type { PowerShellParseResult } from "#approve-chain/services/tool-analysis/access-intent/powershell/parser";
import { createRuleEvaluator } from "#approve-chain/policy/rule";
import { pathFlavorForPlatform } from "#approve-chain/path/path-flavor";
import { jsonDigest } from "../../src/json";

const STEP_CWD = "/workspace/project";
const SESSION_ID = "session-1";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeCall(
  toolCallId: string,
  toolName: string,
  command: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const args = { command };
  return {
    toolCallId,
    toolName,
    arguments: args,
    argumentsDigest: jsonDigest(args),
    digest: `digest-${toolCallId}`,
    ...extra,
  };
}

function makeCapture(calls: readonly Record<string, unknown>[]): StepCapture {
  return {
    stepKey: "step-1",
    sessionId: SESSION_ID,
    sourceEntryId: "entry-1",
    manifestRevision: 1,
    complete: true,
    directCalls: calls,
    digest: "capture-digest-1",
  } as unknown as StepCapture;
}

function judgment(overrides: Partial<JudgmentInputs> = {}): JudgmentInputs {
  return Object.freeze({
    rules: Object.freeze([]),
    defaultRule: Object.freeze({
      surface: "*",
      pattern: "*",
      action: "ask",
      origin: "builtin",
      layer: "default",
    }),
    commandEffects: Object.freeze({ project: Object.freeze({}) }),
    shellAnalysis: undefined,
    piInfrastructureReadPaths: Object.freeze([]),
    shellPolicy: undefined,
    executionFilesystem: undefined,
    enabledShellNodes: Object.freeze([]),
    mcpServerNames: Object.freeze([]),
    sandboxEnabled: false,
    ...overrides,
  }) as JudgmentInputs;
}

function publication(overrides: Partial<PermissionPublication> = {}): PermissionPublication {
  return {
    generation: 4,
    nodes: Object.freeze([]),
    judgmentInputs: judgment(),
    mode: "default",
    rulesRevision: 7,
    intentRevision: 9,
    learningEnabled: false,
    dispose: () => undefined,
    ...overrides,
  };
}

const EVALUATOR = createRuleEvaluator([], pathFlavorForPlatform(process.platform));

function completePowerShellParse(): PowerShellParseResult {
  return {
    ok: true,
    summary: {
      engineIdentity: "test-engine",
      completeness: "complete",
      parseErrors: [],
      units: [{ start: 0, end: 2 }],
      programCalls: [],
      languageOperations: [],
      features: [],
      astNodeCount: 1,
      maxDepth: 1,
    },
  } as unknown as PowerShellParseResult;
}

interface AnalysisRecorder {
  readonly port: AnalysisPort;
  readonly inputs: AnalysisStepInput[];
  readonly analyzeCalls: StepCapture[];
}

function recordingAnalysis(options: {
  readonly bashPrograms?: BashProgramProvider;
  readonly powershellPrograms?: PowerShellProgramProvider;
  readonly analyze?: (capture: StepCapture) => Promise<readonly never[]>;
} = {}): AnalysisRecorder {
  const inputs: AnalysisStepInput[] = [];
  const analyzeCalls: StepCapture[] = [];
  return {
    inputs,
    analyzeCalls,
    port: {
      async analyze(capture, input) {
        inputs.push(input);
        analyzeCalls.push(capture);
        if (options.analyze !== undefined) return options.analyze(capture);
        return [{
          toolCallId: capture.directCalls[0]!.toolCallId,
          unitId: `${capture.directCalls[0]!.toolCallId}:whole`,
          actionDigest: capture.directCalls[0]!.digest,
          reason: "structure:whole-call",
        }] as never;
      },
      stepAnalysis(_capture, input) {
        inputs.push(input);
        return {
          evaluator: EVALUATOR,
          bashPrograms: options.bashPrograms ?? (async () => undefined),
          powershellPrograms: options.powershellPrograms ?? (async () => undefined),
        };
      },
    },
  };
}

function prepareInput(overrides: Partial<StepPreparationInput> = {}): StepPreparationInput {
  return {
    sessionId: SESSION_ID,
    capture: makeCapture([makeCall("call-1", "bash", "ls -la")]),
    publication: publication(),
    mode: "default" as ReviewerMode,
    cwd: STEP_CWD,
    workspaceDir: "/sessions/session-1",
    tempDir: "/sessions/session-1/tmp",
    signal: new AbortController().signal,
    cancelled: () => false,
    isCurrent: () => true,
    evidenceCurrent: () => true,
    ...overrides,
  };
}

function errorsOf(errors: { area: string; error: unknown }[]) {
  return errors.map((entry) => entry.area);
}

// ---------------------------------------------------------------------------
// One snapshot per step
// ---------------------------------------------------------------------------

describe("step preparation", () => {
  it("resolves the shared analysis and the units against the step directory", async () => {
    const analysis = recordingAnalysis();
    const preparation = createStepPreparation({ analysis: analysis.port, auditError: () => undefined, mcpDiscovery: () => false });
    const input = prepareInput();

    const result = await preparation.prepare(input);

    expect(result.kind).toBe("ready");
    expect(analysis.inputs).toHaveLength(2);
    for (const seen of analysis.inputs) {
      expect(seen.cwd).toBe(STEP_CWD);
      expect(seen.judgment).toBe(input.publication.judgmentInputs);
      expect(seen.signal).toBe(input.signal);
    }
  });

  it("collects the PowerShell facts against the step directory", async () => {
    const analysis = recordingAnalysis({
      powershellPrograms: async () => completePowerShellParse(),
    });
    const preparation = createStepPreparation({ analysis: analysis.port, auditError: () => undefined, mcpDiscovery: () => false });

    const result = await preparation.prepare(prepareInput({
      capture: makeCapture([makeCall("call-1", "powershell", "Get-ChildItem")]),
    }));

    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") return;
    expect(result.value.powershellPrograms?.["call-1"]?.cwd).toBe(STEP_CWD);
  });

  it("assembles the builtin front and the published non-user nodes", async () => {
    const analysis = recordingAnalysis();
    const preparation = createStepPreparation({ analysis: analysis.port, auditError: () => undefined, mcpDiscovery: () => false });
    const userBinding = {
      node: createBuiltinApprovalNode("user/one", { evaluate: () => ({ decisions: [] }) }),
      position: "user" as const,
      priority: 5,
    };
    const postBinding = {
      node: createBuiltinApprovalNode("builtin/llm-approver", { evaluate: () => ({ decisions: [] }) }),
      position: "post" as const,
      priority: null,
    };

    const result = await preparation.prepare(prepareInput({
      publication: publication({ nodes: Object.freeze([userBinding, postBinding]) as never }),
    }));

    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") return;
    expect(result.value.nodes.map((binding) => binding.node.id)).toEqual([
      "builtin/structure-analysis",
      "builtin/identity",
      "builtin/policy",
      "user/one",
      "builtin/session-memory",
      "builtin/llm-approver",
    ]);
  });

  it("keeps a step ready when the host supplies the session reviews", async () => {
    const analysis = recordingAnalysis();
    const preparation = createStepPreparation({ analysis: analysis.port, auditError: () => undefined, mcpDiscovery: () => false });
    const reviews: SessionReviewPort = async () => undefined;

    const result = await preparation.prepare(prepareInput({ sessionReviews: reviews }));

    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") return;
    expect(result.value.nodes.map((binding) => binding.node.id)).toContain("builtin/session-memory");
  });

  it("keeps a step ready when the host supplies the execution baseline", async () => {
    const analysis = recordingAnalysis();
    const preparation = createStepPreparation({ analysis: analysis.port, auditError: () => undefined, mcpDiscovery: () => false });

    const result = await preparation.prepare(prepareInput({ executionBaseline: () => ({ filesystem: [] }) }));

    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") return;
    expect(result.value.nodes.map((binding) => binding.node.id)).toContain("builtin/policy");
  });

  // -------------------------------------------------------------------------
  // Failure policy
  // -------------------------------------------------------------------------

  it("keeps a step ready when a Bash parse fails", async () => {
    const analysis = recordingAnalysis({
      bashPrograms: async () => {
        throw new Error("parse failed");
      },
    });
    const preparation = createStepPreparation({
      analysis: analysis.port,
      auditError: () => undefined,
      mcpDiscovery: () => false,
    });

    const result = await preparation.prepare(prepareInput());

    // A failed parse only omits that call's view; the step still runs.
    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") return;
    expect(result.value.bashPrograms).toBeUndefined();
    expect(result.value.units).toHaveLength(1);
  });

  it("drops a failing PowerShell call and keeps the rest of the step ready", async () => {
    const analysis = recordingAnalysis({
      powershellPrograms: async () => {
        throw new Error("parse failed");
      },
    });
    const preparation = createStepPreparation({
      analysis: analysis.port,
      auditError: () => undefined,
      mcpDiscovery: () => false,
    });

    const result = await preparation.prepare(prepareInput({
      capture: makeCapture([makeCall("call-1", "powershell", "Get-ChildItem")]),
    }));

    // A per-call parse failure stays inside the fact collector, so the step
    // continues without a PowerShell view.
    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") return;
    expect(result.value.powershellPrograms).toBeUndefined();
  });

  it("fails the step when the structure analysis throws", async () => {
    const errors: { area: string; error: unknown }[] = [];
    const analysis = recordingAnalysis({
      analyze: async () => {
        throw new Error("parser exploded");
      },
    });
    const preparation = createStepPreparation({
      analysis: analysis.port,
      auditError: (_sessionId, area, error) => errors.push({ area, error }),
      mcpDiscovery: () => false,
    });

    const result = await preparation.prepare(prepareInput());

    expect(result).toEqual({ kind: "failed", reason: "analysis-failed" });
    expect(errorsOf(errors)).toEqual(["analysis"]);
  });

  it("reports a cancelled preparation without auditing it", async () => {
    const errors: { area: string; error: unknown }[] = [];
    const analysis = recordingAnalysis({
      analyze: async () => {
        throw new Error("aborted");
      },
    });
    const preparation = createStepPreparation({
      analysis: analysis.port,
      auditError: (_sessionId, area, error) => errors.push({ area, error }),
      mcpDiscovery: () => false,
    });

    const result = await preparation.prepare(prepareInput({ cancelled: () => true }));

    expect(result).toEqual({ kind: "failed", reason: "evidence-changed" });
    expect(errors).toEqual([]);
  });

  it("fails when the preparation was superseded while the units were collecting", async () => {
    const analysis = recordingAnalysis();
    const preparation = createStepPreparation({ analysis: analysis.port, auditError: () => undefined, mcpDiscovery: () => false });
    let current = true;
    const pending = preparation.prepare(prepareInput({ isCurrent: () => current }));
    current = false;

    expect(await pending).toEqual({ kind: "failed", reason: "evidence-changed" });
  });

  it("fails when the captured evidence changed while the units were collecting", async () => {
    const analysis = recordingAnalysis();
    const preparation = createStepPreparation({ analysis: analysis.port, auditError: () => undefined, mcpDiscovery: () => false });

    const result = await preparation.prepare(prepareInput({ evidenceCurrent: () => false }));

    expect(result).toEqual({ kind: "failed", reason: "evidence-changed" });
  });

  it("fails a step whose analysis produced no units", async () => {
    const analysis = recordingAnalysis({ analyze: async () => [] });
    const preparation = createStepPreparation({ analysis: analysis.port, auditError: () => undefined, mcpDiscovery: () => false });

    expect(await preparation.prepare(prepareInput())).toEqual({
      kind: "failed",
      reason: "analysis-failed",
    });
  });
});
