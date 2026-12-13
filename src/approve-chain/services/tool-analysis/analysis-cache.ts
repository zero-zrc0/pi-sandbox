/**
 * Step analysis cache.
 *
 * One frozen step capture is analyzed once: the Bash program provider, the
 * PowerShell parse provider and the rule evaluator are built from the same
 * judgment inputs and the same working directory, then reused by every consumer
 * of that capture. The cache keeps a single WeakMap, so a dropped capture
 * releases its providers without explicit bookkeeping.
 *
 * Reuse key: the capture object, the published judgment-inputs reference and the
 * step `cwd` value. A publication generation hands out one stable inputs
 * reference and one step resolves against one directory, so a capture is
 * normally analyzed once. The caller passes the live values (cwd, session rules,
 * session workspace paths, abort signal) separately from that reference, because
 * only the reference identifies a generation.
 *
 * Cancellation contract: the PowerShell provider binds the abort signal of the
 * preparation that created it, so a retry after a cancelled preparation must
 * present a new capture and therefore a new signal; replaying a cancelled
 * capture would replay the aborted parse. The session-rule snapshot is taken on
 * first preparation for the same reason, so "always allow" recorded during one
 * step only changes the evaluator of the following steps.
 */
import type { StepCapture } from "#approve-chain/contracts";
import type { PathFlavor } from "#approve-chain/services/path/path-flavor";
import { PathNormalizer } from "#approve-chain/services/path/path-normalizer";
import { createRuleEvaluator, type Rule, type RuleEvaluator } from "#approve-chain/services/policy/rule";
import {
  PowerShellParser,
  type PowerShellParserLimits,
  type PowerShellParserPort,
} from "#approve-chain/services/tool-analysis/access-intent/powershell/parser";
import {
  createBashProgramProvider,
  createPowerShellProgramProvider,
  type BashProgramProvider,
  type PowerShellProgramProvider,
} from "#approve-chain/nodes/analysis";

/**
 * The judgment fields this cache reads. A published `JudgmentInputs` value
 * satisfies it; the cache reads nothing else from the publication.
 */
export interface AnalysisJudgmentInputs {
  readonly rules: readonly Rule[];
  readonly defaultRule: Rule;
  readonly commandEffects: unknown;
  readonly shellAnalysis?: Partial<PowerShellParserLimits>;
  readonly piInfrastructureReadPaths?: readonly string[];
}

/** The three per-capture consumers every step shares. */
export interface StepAnalysis {
  readonly evaluator: RuleEvaluator;
  readonly bashPrograms: BashProgramProvider;
  readonly powershellPrograms: PowerShellProgramProvider;
}

/** The live values a step supplies beside the stable judgment inputs. */
export interface AnalysisCacheInput {
  /** Stable for one publication generation; a reload publishes a new reference. */
  readonly judgment: AnalysisJudgmentInputs;
  /** The step working directory relative paths resolve against. */
  readonly cwd: string;
  readonly flavor: PathFlavor;
  readonly home: string;
  /** Session-local directories treated as in-tree access for this generation. */
  readonly additionalLocalPaths: readonly string[];
  /** The session rules captured on first preparation of this step. */
  readonly sessionRules: readonly Rule[];
  readonly signal?: AbortSignal;
}

export interface AnalysisCache {
  /** The shared analysis of one capture; the first call of a capture builds it. */
  analysisFor(capture: StepCapture, input: AnalysisCacheInput): StepAnalysis;
  dispose(): void;
}

interface CaptureEntry {
  readonly judgment: AnalysisJudgmentInputs;
  readonly byCwd: Map<string, StepAnalysis>;
}

export interface AnalysisCacheOptions {
  /** Test seam; production uses one shared helper-backed parser. */
  readonly parser?: PowerShellParserPort;
}

export function createAnalysisCache(options: AnalysisCacheOptions = {}): AnalysisCache {
  const parser = options.parser ?? new PowerShellParser();
  // An injected parser is owned by its caller, so only the default one is
  // disposed here.
  const disposeParser = options.parser === undefined ? () => (parser as PowerShellParser).dispose() : () => undefined;
  const entries = new WeakMap<StepCapture, CaptureEntry>();

  function build(capture: StepCapture, input: AnalysisCacheInput): StepAnalysis {
    const evaluator = createRuleEvaluator(
      [...input.judgment.rules, ...input.sessionRules],
      input.flavor,
      { defaultRule: input.judgment.defaultRule },
    );
    const normalizer = new PathNormalizer(input.flavor, input.cwd, {
      home: input.home,
      ...(input.judgment.piInfrastructureReadPaths === undefined
        ? {}
        : { infrastructureReadPaths: input.judgment.piInfrastructureReadPaths }),
      additionalLocalPaths: input.additionalLocalPaths,
    });
    return Object.freeze({
      evaluator,
      bashPrograms: createBashProgramProvider(capture.directCalls, {
        cwd: input.cwd,
        commandEffects: input.judgment.commandEffects,
        normalizer,
      }),
      powershellPrograms: createPowerShellProgramProvider(capture.directCalls, {
        parser,
        ...(input.judgment.shellAnalysis === undefined ? {} : { limits: input.judgment.shellAnalysis }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      }),
    });
  }

  return {
    analysisFor(capture, input) {
      const entry = entries.get(capture);
      // A stale publication reference invalidates every directory of the
      // capture: the new generation's rules must not be mixed with the old one.
      if (entry === undefined || entry.judgment !== input.judgment) {
        const value = build(capture, input);
        entries.set(capture, { judgment: input.judgment, byCwd: new Map([[input.cwd, value]]) });
        return value;
      }
      const cached = entry.byCwd.get(input.cwd);
      if (cached !== undefined) return cached;
      const value = build(capture, input);
      entry.byCwd.set(input.cwd, value);
      return value;
    },
    dispose() {
      disposeParser();
    },
  };
}
