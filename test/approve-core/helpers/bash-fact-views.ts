/**
 * Test helper: collect the step's Bash fact views the way production does, then
 * fill the two fields the frozen projection omits.
 *
 * `bashProgramFactsView` (src/approve-core/nodes/analysis/bash-facts.ts) does not
 * project `parsed`/`parseUnresolved` even though `BashProgramFactsView` requires
 * them, so the policy node's parse-failure check (`!view.parsed`) would treat
 * every parsed command as unparseable. Filling them here keeps these tests on the
 * production view path.
 *
 * TODO(core): delete this helper and its imports once `bashProgramFactsView`
 * projects `parsed`/`parseUnresolved`. See the Stage B report.
 */
import { collectStepBashFacts } from "#approve-core/nodes/analysis/bash-facts";
import type { BashProgramFactsView } from "#approve-core/contracts";
import type { BashProgramProvider, BashProgramRequest } from "#approve-core/nodes/analysis";

export async function bashFactViews(
  calls: readonly BashProgramRequest[],
  provider: BashProgramProvider,
): Promise<Readonly<Record<string, BashProgramFactsView>> | undefined> {
  const views = await collectStepBashFacts({ calls, provider });
  if (views === undefined) return undefined;
  const filled = Object.create(null) as Record<string, BashProgramFactsView>;
  for (const call of calls) {
    const view = views[call.toolCallId];
    if (view === undefined) continue;
    const program = await provider(call);
    filled[call.toolCallId] = Object.freeze({
      ...view,
      parsed: program?.parsed ?? false,
      parseUnresolved: program?.parseUnresolved ?? true,
    }) as BashProgramFactsView;
  }
  return Object.freeze(filled);
}
