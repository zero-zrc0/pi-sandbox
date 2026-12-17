import type { StepInput } from "#approve-chain/contracts";
import { analyzeCallUnits } from "#approve-chain/nodes/analysis";
import type { AnalysisPort, AnalysisStepInput } from "#approve-chain/nodes/analysis/node";
import type { SessionRuleStore } from "../policy/session-rules";
import { createAnalysisCache, type AnalysisCacheInput } from "./analysis-cache";

interface AnalysisEnvironment {
  readonly id: string;
  readonly flavor: AnalysisCacheInput["flavor"];
  readonly home: string;
  readonly workspaceDir: string;
  readonly sessionRules: Pick<SessionRuleStore, "snapshot">;
}

export function createSessionAnalysis(runtime: AnalysisEnvironment, cache = createAnalysisCache()): AnalysisPort & { dispose(): void } {
  function analysisFor(capture: StepInput, at: AnalysisStepInput) {
    if (capture.sessionId !== runtime.id) throw new Error("publication unavailable");
    return cache.analysisFor(capture, {
      judgment: at.judgment,
      cwd: at.cwd,
      flavor: runtime.flavor,
      home: runtime.home,
      // The session workspace is a local path only while this runtime has
      // the OS sandbox enabled.
      additionalLocalPaths: at.judgment.sandboxEnabled ? [runtime.workspaceDir] : [],
      sessionRules: runtime.sessionRules.snapshot().rules,
      ...(at.signal === undefined ? {} : { signal: at.signal }),
    });
  }

  return {
    dispose: () => cache.dispose(),
    analyze(capture, at) {
      const shared = analysisFor(capture, at);
      return analyzeCallUnits(capture, {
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
