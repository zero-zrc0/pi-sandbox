/**
 * Step analysis port (specs/host-integration.md §2).
 *
 * The host resolves one step's analysis from the session constants and the
 * published judgment inputs. The suite injects a recording cache, so the derived
 * live values — the session workspace as a local path, the session rule snapshot,
 * the path flavor and home — are observed exactly as the cache receives them.
 */
import { describe, expect, it } from "vitest";
import type { StepCapture } from "#approve-core/contracts";
import type { AnalysisCache, AnalysisCacheInput, StepAnalysis } from "#approve-core/analysis-cache";
import type { JudgmentInputs } from "#config/judgment-inputs";
import type { Rule } from "#approve-core/policy/rule";
import { createRuleEvaluator } from "#approve-core/policy/rule";
import { pathFlavorForPlatform } from "#approve-core/utils/path/path-flavor";
import { createAnalysisPort } from "../../src/host/analysis-port";
import type { SessionRuntime } from "../../src/host/session-runtime";

const CWD = "/workspace/project";
const WORKSPACE = "/sessions/session-1";

function judgment(sandboxEnabled: boolean): JudgmentInputs {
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
    sandboxEnabled,
    userNodeKinds: new Map(),
  }) as JudgmentInputs;
}

const SESSION_RULES: readonly Rule[] = Object.freeze([]);

function capture(): StepCapture {
  return {
    stepKey: "step-1",
    sessionId: "session-1",
    sourceEntryId: "entry-1",
    manifestRevision: 1,
    complete: true,
    directCalls: [{
      toolCallId: "call-1",
      toolName: "bash",
      arguments: { command: "ls" },
      argumentsDigest: "a".repeat(64),
      digest: "digest-call-1",
    }],
    digest: "capture-digest-1",
  } as unknown as StepCapture;
}

const STEP_ANALYSIS: StepAnalysis = Object.freeze({
  evaluator: createRuleEvaluator([], pathFlavorForPlatform("linux")),
  bashPrograms: async () => undefined,
  powershellPrograms: async () => undefined,
});

function runtime(): SessionRuntime {
  return {
    id: "session-1",
    flavor: pathFlavorForPlatform("linux"),
    home: "/home/user",
    workspaceDir: WORKSPACE,
    tempDir: `${WORKSPACE}/tmp`,
    sessionRules: { snapshot: () => ({ rules: SESSION_RULES }) },
  } as unknown as SessionRuntime;
}

function harness() {
  const recorded: AnalysisCacheInput[] = [];
  const cache: AnalysisCache = {
    analysisFor(_capture, input) {
      recorded.push(input);
      return STEP_ANALYSIS;
    },
    dispose: () => undefined,
  };
  const port = createAnalysisPort({
    runtimes: new Map([["session-1", runtime()]]),
    cache,
  });
  return { port, recorded };
}

describe("analysis port", () => {
  it("grants the session workspace as a local path while the sandbox is enabled", () => {
    const { port, recorded } = harness();
    port.stepAnalysis(capture(), { cwd: CWD, judgment: judgment(true) });

    expect(recorded[0]?.additionalLocalPaths).toEqual([WORKSPACE]);
  });

  it("withholds the session workspace while the sandbox is disabled", () => {
    const { port, recorded } = harness();
    port.stepAnalysis(capture(), { cwd: CWD, judgment: judgment(false) });

    expect(recorded[0]?.additionalLocalPaths).toEqual([]);
  });

  it("resolves the session constants and the step directory for the cache", () => {
    const { port, recorded } = harness();
    const judgmentInputs = judgment(true);
    port.stepAnalysis(capture(), { cwd: CWD, judgment: judgmentInputs });

    expect(recorded[0]).toMatchObject({ judgment: judgmentInputs, cwd: CWD, home: "/home/user" });
    expect(recorded[0]?.sessionRules).toBe(SESSION_RULES);
  });

  it("asks the cache with the same key for the units and the shared analysis", () => {
    const { port, recorded } = harness();
    const judgmentInputs = judgment(true);

    const analysis = port.stepAnalysis(capture(), { cwd: CWD, judgment: judgmentInputs });
    void port.analyze(capture(), { cwd: CWD, judgment: judgmentInputs });

    expect(analysis).toBe(STEP_ANALYSIS);
    expect(recorded).toHaveLength(2);
    // Same capture, same published inputs and same directory: the cache reuses
    // one analysis for both consumers of the step.
    expect(recorded[1]?.judgment).toBe(recorded[0]?.judgment);
    expect(recorded[1]?.cwd).toBe(recorded[0]?.cwd);
  });

  it("refuses to analyze a step of an unknown session", () => {
    const { port } = harness();
    const unknown = { ...capture(), sessionId: "session-2" } as StepCapture;

    expect(() => port.stepAnalysis(unknown, { cwd: CWD, judgment: judgment(true) }))
      .toThrow("publication unavailable");
  });
});
