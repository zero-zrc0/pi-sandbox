import type { ApprovalEvidence, ChainCallMaterial, ReviewerMode, ReviewerSessionFacts } from "./types";
import type { SupplementaryEvidence } from "./supplementary-evidence";

export interface ReviewGuidance {
  readonly path: string;
  readonly content: string;
  readonly trusted: boolean;
}

export function reviewMaterial(input: {
  readonly mode: ReviewerMode;
  readonly execution?: ReviewerSessionFacts["execution"];
  readonly guidance: readonly ReviewGuidance[];
  readonly messages: readonly ApprovalEvidence[];
  readonly messagesOmitted: boolean;
  readonly calls: readonly ChainCallMaterial[];
  readonly supplementaryEvidence: readonly SupplementaryEvidence[];
  readonly supplementaryOmitted?: boolean;
  readonly projectRules?: { readonly rules: readonly unknown[]; readonly rulesRevision?: number; readonly intentRevision?: number };
  readonly imageSourceEntryIds?: readonly string[];
}) {
  const { baselines, ...execution } = input.execution ?? {};
  return {
    guidance: input.guidance,
    ...(input.projectRules === undefined ? {} : { projectRules: { rules: input.projectRules.rules } }),
    messages: input.messages,
    ...(input.messagesOmitted ? { messagesOmitted: true,
      omissionNotice: "Some history was omitted to fit the budget. Missing user instructions may exist; do not infer that an omitted action was authorized." } : {}),
    ...(input.imageSourceEntryIds === undefined || input.imageSourceEntryIds.length === 0
      ? {} : { imageSourceEntryIds: input.imageSourceEntryIds }),
    execution: { mode: input.mode, ...execution,
      ...(input.calls.some(call => call.hostExecutionRequest?.elevation.tier === "host") ? {
        requestedHostTier: "Host execution is requested outside the OS sandbox; this request has not yet been approved or executed.",
      } : {}),
    },
    pendingCalls: input.calls.map((call, index) => {
      const { history, review, ...rest } = call;
      const withoutRevision = <T extends { readonly revision: number }>(value: T) => {
        const { revision: _revision, ...remaining } = value;
        return remaining;
      };
      const baseline = baselines?.get(call.toolCallId);
      const requestedTier = call.hostExecutionRequest?.elevation.tier;
      const sandboxBaseline = baseline === undefined || requestedTier === "host" ? undefined : {
        ...(baseline.network === undefined ? {} : { network: baseline.network }),
        writable: baseline.filesystem.filter(grant => grant.access === "write"),
        restrictions: baseline.restrictions ?? [],
      };
      return { id: `c${index}`, ...rest,
        ...(requestedTier === undefined ? {} : { requestedTier }),
        ...(sandboxBaseline === undefined ? {} : { sandboxBaseline }),
        history: history.map(withoutRevision),
        ...(review === undefined ? {} : { review: withoutRevision(review) }) };
    }),
    ...(input.supplementaryOmitted ? { supplementaryEvidenceOmitted: true } : {}),
    supplementaryEvidence: input.supplementaryEvidence,
  };
}
