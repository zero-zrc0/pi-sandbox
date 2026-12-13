import type { BashProgramFactsView } from "#approve-chain/contracts";
import type { CallState } from "#approve-chain/contracts";
import type { ShellTargetReview } from "#approve-chain/services/context/types";
import type { PowerShellProgramFactsView } from "#approve-chain/services/tool-analysis/access-intent/powershell/analysis";
import { resolveHostPathIdentity } from "#sandbox/filesystem/path";
import { resolve } from "node:path";

function actualTarget(path: string): string | undefined {
  if (!path || /[*?\[\]{}]/u.test(path)) return undefined;
  return resolveHostPathIdentity(path) ?? undefined;
}

function addTarget(
  targets: Map<string, ShellTargetReview["targets"][number]>,
  requestedPath: unknown,
  effect: ShellTargetReview["targets"][number]["effect"],
  resolveActual = true,
): boolean {
  if (typeof requestedPath !== "string" || requestedPath.trim().length === 0) return false;
  const actualPath = resolveActual ? actualTarget(requestedPath) : undefined;
  const entry = Object.freeze({
    requestedPath,
    ...(actualPath === undefined ? {} : { actualPath }),
    effect,
  });
  targets.set(`${requestedPath}\u0000${effect}`, entry);
  return actualPath !== undefined;
}

function reviewBash(view: BashProgramFactsView | undefined, command: string): ShellTargetReview {
  const targets = new Map<string, ShellTargetReview["targets"][number]>();
  if (view === undefined || view.commandText !== command) {
    return Object.freeze({ targets: Object.freeze([]), unknown: true });
  }
  let unknown = false;
  for (const programCall of view.programCalls) {
    if (typeof programCall !== "object" || programCall === null) {
      unknown = true;
      continue;
    }
    const record = programCall as Record<string, unknown>;
    if (record.dynamic === true || record.wrapperComplete === false) unknown = true;
  }
  for (const candidate of [...view.pathRuleCandidates, ...view.externalAccesses]) {
    try {
      if (typeof candidate !== "object" || candidate === null) {
        unknown = true;
        continue;
      }
      const record = candidate as { path?: { value?: () => unknown; matchValues?: () => unknown }; effect?: { effect?: unknown } };
      const requestedPath = record.path?.value?.();
      const matchValues = record.path?.matchValues?.();
      const rawEffect = record.effect?.effect;
      const effect = rawEffect === "read" || rawEffect === "write" ? rawEffect : "unknown";
      const actual = typeof requestedPath === "string" ? actualTarget(requestedPath) : undefined;
      const pathIsCertain = actual !== undefined && Array.isArray(matchValues) && matchValues.length > 0 &&
        matchValues.every(value => typeof value === "string" && actualTarget(resolve(view.workingDirectory, value)) === actual);
      if (!pathIsCertain) unknown = true;
      if (!addTarget(targets, requestedPath, effect, pathIsCertain)) unknown = true;
    } catch {
      unknown = true;
    }
  }
  return Object.freeze({ targets: Object.freeze([...targets.values()]), unknown });
}

function reviewPowerShell(
  view: PowerShellProgramFactsView | undefined,
  call: Pick<CallState, "toolCallId" | "toolName" | "arguments">,
): ShellTargetReview {
  const targets = new Map<string, ShellTargetReview["targets"][number]>();
  if (view === undefined || view.toolCallId !== call.toolCallId || view.commandText !== call.arguments.command) {
    return Object.freeze({ targets: Object.freeze([]), unknown: true });
  }
  let unknown = view.analysis.completeness !== "complete";
  for (const operation of view.analysis.operations) {
    if (operation.fileTargets.status === "unknown") {
      unknown = true;
      continue;
    }
    for (const target of operation.fileTargets.value) {
      const effect = target.effect === "file.read" ? "read"
        : target.effect === "file.delete" ? "delete"
          : target.effect === "file.create" || target.effect === "file.write" ? "write"
            : "unknown";
      if (!addTarget(targets, target.path, effect)) unknown = true;
    }
  }
  return Object.freeze({ targets: Object.freeze([...targets.values()]), unknown });
}

export function shellTargetReview(input: {
  readonly call: Pick<CallState, "toolCallId" | "toolName" | "arguments">;
  readonly bashView?: BashProgramFactsView;
  readonly powershellView?: PowerShellProgramFactsView;
}): ShellTargetReview | undefined {
  const command = input.call.arguments.command;
  if (typeof command !== "string") return undefined;
  if (input.call.toolName === "powershell") return reviewPowerShell(input.powershellView, input.call);
  if (input.call.toolName === "bash" || input.call.toolName === "shell") {
    return reviewBash(input.bashView, command);
  }
  return undefined;
}
