import { InvalidStepInput, readStepInput, type StepInput, type StepInputDraft } from "#approve-chain/contracts";

type FixtureInput = Omit<StepInputDraft, "calls"> & {
  readonly directCalls: StepInputDraft["calls"];
  readonly complete: boolean;
  readonly manifestRevision: number;
};

export function checkedStep({ complete, manifestRevision, directCalls, ...identity }: FixtureInput): { ok: true; capture: StepInput } | { ok: false; reason: string } {
  if (!Number.isSafeInteger(manifestRevision) || manifestRevision < 0) return { ok: false, reason: "invalid-step" };
  if (!complete) return { ok: false, reason: "incomplete-step" };
  try { return { ok: true, capture: readStepInput({ ...identity, calls: directCalls }) }; }
  catch (error) {
    if (error instanceof InvalidStepInput) return { ok: false, reason: error.message };
    throw error;
  }
}
