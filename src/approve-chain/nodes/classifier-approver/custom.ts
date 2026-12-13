import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import type { DecisionClassifierProfile } from "./model";

/** Longest backend error detail one thrown message carries. */
const MAX_ERROR_DETAIL_LENGTH = 200;

/**
 * Issue a classifier request directly to a user-owned backend. The request
 * body contains the Pi classifier shape (`state` + `questions`) and, for
 * newly added models, the model id. The response carries Pi-shaped `answers`.
 */
export async function classifyCustomJudge(
  profile: Extract<DecisionClassifierProfile, { readonly kind: "custom" }>,
  context: ClassifierContext,
  options: {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly fetch?: typeof fetch;
  } = {},
): Promise<ClassifierResult> {
  const output: ClassifierResult = {
    api: "custom",
    provider: "custom",
    model: profile.modelId,
    answers: {},
    stopReason: "stop",
    timestamp: Date.now(),
  };
  const fetchImpl = options.fetch ?? globalThis.fetch;
  try {
    const timeoutSignal =
      options.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : undefined;
    const signal =
      options.signal && timeoutSignal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : (options.signal ?? timeoutSignal);
    const response = await fetchImpl(profile.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(profile.apiKey === undefined ? {} : { authorization: `Bearer ${profile.apiKey}` }),
      },
      body: JSON.stringify({ ...(profile.sendModel ? { model: profile.modelId } : {}), state: context.state, questions: context.questions }),
      signal,
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).trim().replace(/\s+/g, " ");
      throw new Error(
        detail.length === 0
          ? `custom judge returned ${response.status}`
          : `custom judge returned ${response.status}: ${detail.slice(0, MAX_ERROR_DETAIL_LENGTH)}`,
      );
    }
    const body = (await response.json()) as { answers?: unknown };
    if (typeof body?.answers !== "object" || body.answers === null || Array.isArray(body.answers)) {
      throw new Error("invalid-custom-classifier-response");
    }
    output.answers = body.answers as ClassifierResult["answers"];
    return output;
  } catch (error) {
    output.stopReason = options.signal?.aborted ? "aborted" : "error";
    output.errorMessage = error instanceof Error ? error.message : String(error);
    return output;
  }
}
