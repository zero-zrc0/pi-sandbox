import type { BashProgramFactsView } from "../contracts";
import type { PowerShellProgramFactsView } from "../services/tool-analysis/access-intent/powershell/analysis";

export interface StepProgramFacts {
  readonly bashPrograms?: Readonly<Record<string, BashProgramFactsView>>;
  readonly powershellPrograms?: Readonly<Record<string, PowerShellProgramFactsView>>;
  readonly selectedFilePaths?: Readonly<Record<string, string>>;
  readonly selectedShellTargets?: Readonly<Record<string, string>>;
}

export function createStepProgramFacts(input: StepProgramFacts): StepProgramFacts {
  const freezeIndex = <T>(index: Readonly<Record<string, T>>): Readonly<Record<string, T>> =>
    Object.freeze(Object.assign(Object.create(null), index));
  return Object.freeze({
    ...(input.bashPrograms === undefined ? {} : { bashPrograms: freezeIndex(input.bashPrograms) }),
    ...(input.powershellPrograms === undefined ? {} : { powershellPrograms: freezeIndex(input.powershellPrograms) }),
    ...(input.selectedFilePaths === undefined ? {} : { selectedFilePaths: freezeIndex(input.selectedFilePaths) }),
    ...(input.selectedShellTargets === undefined ? {} : { selectedShellTargets: freezeIndex(input.selectedShellTargets) }),
  });
}
