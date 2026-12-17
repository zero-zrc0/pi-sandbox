import { resolveDebugLogFile } from "#config/config-paths";
import {
  createReviewDebugAuditObserver,
  createReviewDebugReporter,
  isReviewDebugEnabled,
  writeReviewDebug,
  type ReviewDebugSink,
} from "../../review-debug";

import type { SessionRegistry } from "../session/registry";

export function createSessionDebug(
  { agentDir, runtimes }: Pick<SessionRegistry, "agentDir" | "runtimes">,
  sink?: ReviewDebugSink,
) {
  const debugLogFile = resolveDebugLogFile(agentDir);
  const reviewDebug = createReviewDebugReporter(sink ?? {
    write: (event) => writeReviewDebug(event, debugLogFile),
  });

  function reviewDebugEnabledForSession(sessionId: string): boolean {
    const runtime = runtimes.get(sessionId);
    if (runtime === undefined) return false;
    try {
      return isReviewDebugEnabled(runtime.owner.snapshot({ sessionId }).nodeConfig.nodes);
    } catch {
      return false;
    }
  }

  return {
    reviewDebug,
    isReviewDebugEnabledForSession: reviewDebugEnabledForSession,
    audit: createReviewDebugAuditObserver(reviewDebug, reviewDebugEnabledForSession),
  };
}
