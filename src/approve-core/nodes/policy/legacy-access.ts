/**
 * The path access of a call the shell facts could not describe.
 *
 * Path tools and shell calls without a parsed view keep the older derivation:
 * the tool input decides the access, not a parsed program view.
 */
import type { CallState } from "#approve-core/contracts";
import type { UnitAccessFact } from "#approve-core/chain/facts";
import type { DerivedContext, PolicyNodeOptions } from "#approve-core/nodes/policy";
import { deriveAccessFacts } from "#approve-core/nodes/mode";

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
