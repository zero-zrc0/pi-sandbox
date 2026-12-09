/**
 * The path access of a call the shell facts could not describe.
 *
 * Path tools and shell calls without a parsed view keep the older derivation:
 * the tool input decides the access, not a parsed program view.
 */
import type { CallState } from "#approve-chain/contracts";
import type { UnitAccessFact } from "#approve-chain/nodes/policy/evaluation/facts";
import type { DerivedContext, PolicyNodeOptions } from "#approve-chain/nodes/policy";
import { deriveAccessFacts } from "#approve-chain/nodes/policy/facts/access";

export async function legacyAccessByUnit(
  call: CallState,
  options: PolicyNodeOptions,
  derived: DerivedContext,
): Promise<ReadonlyMap<string, readonly UnitAccessFact[]>> {
  const facts = await deriveAccessFacts(call, {
    cwd: derived.cwd,
    platform: derived.platform,
    ...(options.getBashProgram === undefined ? {} : { getBashProgram: options.getBashProgram }),
    ...(options.executionFilesystem === undefined ? {} : { executionFilesystem: options.executionFilesystem }),
    ...(options.additionalLocalPaths === undefined ? {} : { additionalLocalPaths: options.additionalLocalPaths }),
  });
  return new Map(call.units.map((unit) => [unit.unitId, facts]));
}
