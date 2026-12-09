/**
 * Step analysis cache.
 *
 * One capture is analyzed once: the Bash provider, the PowerShell provider and
 * the rule evaluator come from the same judgment inputs and the same working
 * directory. The suite drives the cache through its own seam — a fake PowerShell
 * parser that records requests and honours the preparation signal — and reads
 * the resulting providers, so every expectation is an observable effect rather
 * than a recomputation of the cache's bookkeeping.
 */
import { describe, expect, it } from "vitest";
import type { StepCapture } from "#approve-chain/contracts";
import { pathFlavorForPlatform } from "#approve-chain/path/path-flavor";
import { createAnalysisCache, type AnalysisJudgmentInputs } from "#approve-chain/services/tool-analysis/analysis-cache";
import type { Rule } from "#approve-chain/policy/rule";
import type {
  PowerShellParseRequest,
  PowerShellParseResult,
  PowerShellParserPort,
} from "#approve-chain/services/tool-analysis/access-intent/powershell/parser";

const FLAVOR = pathFlavorForPlatform("linux");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeCall(toolCallId: string, toolName: string, command: string): Record<string, unknown> {
  return {
    toolCallId,
    toolName,
    arguments: { command },
    argumentsDigest: "a".repeat(64),
    digest: `call-digest-${toolCallId}`,
  };
}

function makeCapture(
  calls: readonly Record<string, unknown>[] = [makeCall("call-1", "bash", "ls -la")],
): StepCapture {
  return {
    stepKey: "step-1",
    sessionId: "session-1",
    sourceEntryId: "entry-1",
    manifestRevision: 4,
    complete: true,
    directCalls: calls,
    digest: "capture-digest-1",
  } as unknown as StepCapture;
}

const EMPTY_RULES: readonly Rule[] = Object.freeze([]);

const DEFAULT_RULE: Rule = Object.freeze({
  surface: "*",
  pattern: "*",
  action: "ask",
  origin: "builtin",
  layer: "default",
});

function judgment(overrides: Partial<AnalysisJudgmentInputs> = {}): AnalysisJudgmentInputs {
  return Object.freeze({
    rules: EMPTY_RULES,
    defaultRule: DEFAULT_RULE,
    commandEffects: { project: {} },
    piInfrastructureReadPaths: [],
    ...overrides,
  });
}

function denyRule(surface: string, pattern: string): Rule {
  return Object.freeze({
    surface,
    pattern,
    action: "deny",
    origin: "project",
    layer: "config",
  });
}

interface FakeParser extends PowerShellParserPort {
  readonly requests: PowerShellParseRequest[];
}

/** Answers a complete parse; rejects once its per-request signal aborts. */
function fakeParser(): FakeParser {
  const requests: PowerShellParseRequest[] = [];
  return {
    requests,
    parse(request, signal) {
      requests.push(request);
      if (signal === undefined) return Promise.resolve(completeParse());
      if (signal.aborted) return Promise.reject(new Error("aborted"));
      return new Promise<PowerShellParseResult>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        resolve(completeParse());
      });
    },
  };
}

function completeParse(): PowerShellParseResult {
  return {
    ok: true,
    summary: { completeness: "complete", units: [{ start: 0, end: 2 }] },
    analysis: { completeness: "complete", operations: [] },
  } as unknown as PowerShellParseResult;
}

/** One publication generation hands out one stable inputs reference. */
const PUBLISHED = judgment();

function inputs(
  overrides: Partial<Parameters<ReturnType<typeof createAnalysisCache>["analysisFor"]>[1]> = {},
) {
  return {
    judgment: PUBLISHED,
    cwd: "/workspace",
    flavor: FLAVOR,
    home: "/home/user",
    additionalLocalPaths: [],
    sessionRules: EMPTY_RULES,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Reuse
// ---------------------------------------------------------------------------

describe("analysis cache", () => {
  it("shares one analysis across the Bash and PowerShell consumers of a capture", () => {
    const cache = createAnalysisCache({ parser: fakeParser() });
    const capture = makeCapture([
      makeCall("call-1", "bash", "ls -la"),
      makeCall("call-2", "powershell", "Get-ChildItem"),
    ]);

    const first = cache.analysisFor(capture, inputs());
    const second = cache.analysisFor(capture, inputs());

    expect(second).toBe(first);
    expect(second.bashPrograms).toBe(first.bashPrograms);
    expect(second.powershellPrograms).toBe(first.powershellPrograms);
    expect(second.evaluator).toBe(first.evaluator);
  });

  it("parses one Bash call once for every provider consumer", async () => {
    const cache = createAnalysisCache({ parser: fakeParser() });
    const capture = makeCapture([makeCall("call-1", "bash", "ls -la")]);
    const call = { toolCallId: "call-1", toolName: "bash", arguments: { command: "ls -la" } };

    const first = cache.analysisFor(capture, inputs()).bashPrograms(call);
    const second = cache.analysisFor(capture, inputs()).bashPrograms(call);

    expect(second).toBe(first);
    const program = await first;
    expect(program?.source).toBe("ls -la");
  });

  it("keeps the session-rule snapshot taken by the first preparation", () => {
    const cache = createAnalysisCache({ parser: fakeParser() });
    const capture = makeCapture([makeCall("call-1", "bash", "rm -rf /tmp/x")]);

    const first = cache.analysisFor(capture, inputs()).evaluator;
    // "Always allow" recorded during the step only reaches the next step.
    const later = cache.analysisFor(capture, inputs({
      sessionRules: [denyRule("bash", "rm -rf *")],
    }));

    expect(later.evaluator).toBe(first);
    expect(later.evaluator.evaluate("bash", "rm -rf /tmp/x").action).not.toBe("deny");
  });

  // -------------------------------------------------------------------------
  // Generation and directory
  // -------------------------------------------------------------------------

  it("rebuilds when the published judgment inputs change", () => {
    const cache = createAnalysisCache({ parser: fakeParser() });
    const capture = makeCapture([makeCall("call-1", "bash", "rm -rf /tmp/x")]);
    const first = cache.analysisFor(capture, inputs());

    const next = cache.analysisFor(capture, inputs({
      judgment: judgment({ rules: [denyRule("bash", "rm -rf *")] }),
    }));

    expect(next).not.toBe(first);
    expect(next.evaluator.evaluate("bash", "rm -rf /tmp/x").action).toBe("deny");
  });

  it("rebuilds when the step directory changes", () => {
    const cache = createAnalysisCache({ parser: fakeParser() });
    const capture = makeCapture([makeCall("call-1", "bash", "cat a.txt")]);

    const first = cache.analysisFor(capture, inputs({ cwd: "/workspace" }));
    const second = cache.analysisFor(capture, inputs({ cwd: "/other" }));

    expect(second).not.toBe(first);
    expect(second.bashPrograms).not.toBe(first.bashPrograms);
  });

  // -------------------------------------------------------------------------
  // Cancellation
  // -------------------------------------------------------------------------

  it("fails a cancelled preparation and parses again for the replacement capture", async () => {
    const parser = fakeParser();
    const cache = createAnalysisCache({ parser });
    const call = { toolCallId: "call-1", toolName: "powershell", arguments: { command: "Get-ChildItem" }, digest: "call-digest-call-1" };
    const cancelled = makeCapture([makeCall("call-1", "powershell", "Get-ChildItem")]);
    const controller = new AbortController();
    controller.abort();

    const abortedProvider = cache.analysisFor(cancelled, inputs({ signal: controller.signal })).powershellPrograms;
    await expect(abortedProvider(call)).rejects.toThrow("aborted");

    // A retry presents a new capture and a new signal, so the aborted parse is
    // never replayed.
    const replacement = makeCapture([
      { ...makeCall("call-1", "powershell", "Get-ChildItem"), digest: "call-digest-call-1" },
    ]);
    const retryController = new AbortController();
    const retryProvider = cache
      .analysisFor(replacement, inputs({ signal: retryController.signal }))
      .powershellPrograms;

    expect(retryProvider).not.toBe(abortedProvider);
    expect(await retryProvider(call)).toMatchObject({ ok: true });
    expect(parser.requests).toHaveLength(2);
  });

  it("answers nothing for a call it did not capture", async () => {
    const cache = createAnalysisCache({ parser: fakeParser() });
    const analysis = cache.analysisFor(makeCapture(), inputs());
    const unknown = { toolCallId: "call-9", toolName: "bash", arguments: { command: "ls" } };

    expect(await analysis.bashPrograms(unknown)).toBeUndefined();
  });
});
