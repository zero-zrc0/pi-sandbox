import type { ReviewerSessionFacts, ReviewerSessionMemory } from "./index";
import type { StepContext } from "../../runtime/run-step-chain";

export interface PinnedReview {
  readonly owner: string;
  readonly sessionFacts: ReviewerSessionFacts;
}

export function pinReviewFacts(
  pins: Map<string, PinnedReview>,
  step: { readonly stepKey: string; readonly done: Promise<unknown> },
  owner: string,
  sessionFacts: ReviewerSessionFacts,
): void {
  const pin = { owner, sessionFacts };
  pins.set(step.stepKey, pin);
  void step.done.then(() => {
    if (pins.get(step.stepKey) === pin) pins.delete(step.stepKey);
  });
}

export interface ReviewEvidence {
  readonly disposed: boolean;
  readonly owner: string;
  readonly memory: Pick<ReviewerSessionMemory, "isCurrent">;
  readonly pinned: ReadonlyMap<string, PinnedReview>;
}

export function resolveSessionFor(session: ReviewEvidence, step: StepContext): ReviewerSessionFacts | undefined {
  if (session.disposed) return undefined;
  const pin = session.pinned.get(step.state.stepKey);
  if (pin === undefined) return undefined;
  const owner = session.owner;
  if (owner !== pin.owner) return undefined;
  return session.memory.isCurrent(owner, pin.sessionFacts.view, pin.sessionFacts.revisions)
    ? pin.sessionFacts : undefined;
}

export function verifyFactsFor(
  session: ReviewEvidence,
  input: Pick<ReviewerSessionFacts, "mode" | "view" | "revisions"> & {
    readonly owner: string;
    readonly calls: readonly { readonly toolCallId: string; readonly call: { readonly toolCallId: string } }[];
  },
): boolean {
  if (session.disposed) return false;
  const owner = session.owner;
  if (input.owner !== owner) return false;
  const pins = [...session.pinned.values()].filter((pin) =>
    pin.sessionFacts.mode === input.mode &&
    pin.sessionFacts.revisions.configuration === input.revisions.configuration &&
    pin.sessionFacts.revisions.intent === input.revisions.intent &&
    pin.sessionFacts.view.captureSeq === input.view.captureSeq &&
    pin.sessionFacts.view.historyVersion === input.view.historyVersion &&
    session.memory.isCurrent(owner, pin.sessionFacts.view, input.revisions));
  if (pins.length === 0) return false;
  for (const call of input.calls) {
    if (call.call.toolCallId !== call.toolCallId) return false;
  }
  return true;
}
