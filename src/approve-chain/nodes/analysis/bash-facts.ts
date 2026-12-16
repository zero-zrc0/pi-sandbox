/**
 * Bash fact view.
 *
 * A step's BashProgram is already parsed once and shared through the step
 * provider. This module projects that program into the frozen plain dictionary
 * a node reads, and collects the per-call views of one step. It never parses,
 * copies or proxies the program output: arrays and entries stay the same
 * object references the program returned.
 */
import type { BashProgramFactsView } from "#approve-chain/contracts";
import type {
  BashProgramProvider,
  BashProgramRequest,
} from "#approve-chain/nodes/analysis";
import type { BashProgram } from "#approve-chain/services/tool-analysis/access-intent/bash/program";
import { executionAnalysisOf, wordsOf } from "#approve-chain/services/tool-analysis/access-intent/bash/command-enumeration";

/** The reserved built-in keys of one call's fact view, in projection order. */
export const BASH_FACT_KEYS = Object.freeze([
  "commandText",
  "commands",
  "programCalls",
  "workingDirectory",
  "pathRuleCandidates",
  "externalAccesses",
  "parsed",
  "parseUnresolved",
] as const);

function nullProtoRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/**
 * Project one parsed program into the frozen per-call view. The built-in keys
 * are own data properties of a null-prototype dictionary; reading them never
 * recomputes or calls back into the program.
 */
export function bashProgramFactsView(program: BashProgram): BashProgramFactsView {
  const view = nullProtoRecord<unknown>();
  const commands = program.commands();
  view.commandText = program.source;
  view.commands = commands;
  view.programCalls = Object.freeze(commands.map((command, unitIndex) => {
    const words = wordsOf(command);
    const name = words[0];
    const execution = executionAnalysisOf(command);
    return Object.freeze({
      unitIndex,
      text: command.text,
      programName: name === undefined || name.computed ? null : name.value,
      arguments: words.slice(1).some((word) => word.computed)
        ? null
        : Object.freeze(words.slice(1).map((word) => word.value)),
      dynamic: name === undefined || name.computed || words.slice(1).some((word) => word.computed),
      wrapperComplete: execution?.complete ?? true,
    });
  }));
  view.workingDirectory = program.baseDir;
  view.pathRuleCandidates = program.pathRuleCandidates();
  view.externalAccesses = program.externalAccesses();
  view.parsed = program.parsed;
  view.parseUnresolved = program.parseUnresolved;
  return Object.freeze(view) as unknown as BashProgramFactsView;
}

export async function readBashFacts(call: BashProgramRequest, provider: BashProgramProvider): Promise<BashProgramFactsView | undefined> {
  try {
    const program = await provider(call);
    return program === undefined ? undefined : bashProgramFactsView(program);
  } catch {
    return undefined;
  }
}
