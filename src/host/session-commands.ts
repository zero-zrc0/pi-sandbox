import type { BashCommand } from "#approve-chain/services/tool-analysis/access-intent/bash/command-enumeration";
import { BashProgram } from "#approve-chain/services/tool-analysis/access-intent/bash/program";
import { PathNormalizer } from "#approve-chain/services/path/path-normalizer";
import { pathFlavorForPlatform } from "#approve-chain/services/path/path-flavor";

export const PATH_SESSION_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit", "grep"]);
export const SHELL_SESSION_TOOLS: ReadonlySet<string> = new Set(["bash", "shell"]);

export async function sessionCommandUnits(
  command: string,
  cwd: string,
): Promise<readonly BashCommand[] | undefined> {
  try {
    const program = await BashProgram.parse(
      command,
      new PathNormalizer(pathFlavorForPlatform(process.platform), cwd),
    );
    if (!program.parsed || program.parseUnresolved) return undefined;
    const units = program.commands();
    if (units.length === 0) return undefined;
    if (units.some((unit) => unit.parseUnresolved === true || unit.salvaged === true)) return undefined;
    return units;
  } catch {
    return undefined;
  }
}
