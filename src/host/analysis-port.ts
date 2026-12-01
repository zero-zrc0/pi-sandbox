/**
 * Step analysis port (specs/host-integration.md §2).
 *
 * The host answers the approval core with the shared per-capture analysis of the
 * step and the structure units derived from it. Both come from one cache entry
 * keyed by the published judgment inputs and the step directory, so a step never
 * parses its calls twice and never mixes two directories.
 */
import type { StepCapture } from "#approve-core/contracts";
import { analyzeStep } from "#approve-core/nodes/analysis";
import type { AnalysisCache } from "#approve-core/analysis-cache";
import type { AnalysisPort, AnalysisStepInput } from "./extension-ports";
import type { SessionRuntime } from "./session-runtime";

export function createAnalysisPort(input: {
  readonly runtimes: ReadonlyMap<string, SessionRuntime>;
  readonly cache: AnalysisCache;
}): AnalysisPort {
  function analysisFor(capture: StepCapture, at: AnalysisStepInput) {
    const runtime = input.runtimes.get(capture.sessionId);
    if (runtime === undefined) throw new Error("publication unavailable");
    return input.cache.analysisFor(capture, {
      judgment: at.judgment,
      cwd: at.cwd,
      flavor: runtime.flavor,
      home: runtime.home,
      // The session workspace is a local path only while this generation has
      // the OS sandbox enabled.
      additionalLocalPaths: at.judgment.sandboxEnabled ? [runtime.workspaceDir] : [],
      sessionRules: runtime.sessionRules.snapshot().rules,
      ...(at.signal === undefined ? {} : { signal: at.signal }),
    });
  }

  return {
    analyze(capture, at) {
      const shared = analysisFor(capture, at);
      return analyzeStep(capture, {
        cwd: at.cwd,
        getBashProgram: shared.bashPrograms,
        getPowerShellParse: shared.powershellPrograms,
      });
    },
    stepAnalysis(capture, at) {
      return analysisFor(capture, at);
    },
  };
}
