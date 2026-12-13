import { isAbsolute, resolve } from "node:path";
import { isSamePath, normalizeHostPath, resolveHostPathIdentity } from "#sandbox/filesystem/path";
import type { ApprovalEvidence, ChainCallMaterial, ReviewTranscriptEntry, ReviewView } from "./types";

export interface SupplementaryEvidence {
  readonly resource: string;
  readonly toolCallId: string;
  readonly callPosition: number;
  readonly resultPosition: number;
  readonly call?: { readonly toolName: string; readonly arguments: Readonly<Record<string, unknown>> };
  readonly result?: { readonly text: string; readonly isError: false; readonly completeness: "complete" | "partial" | "unknown" };
}

/** Fit whole reads against the final request, after any temporary history pruning. */
export function withSupplementaryEvidence<T>(
  input: Parameters<typeof supplementaryEvidence>[0],
  render: (reads: readonly SupplementaryEvidence[], omitted: boolean) => T,
  fits: (request: T) => boolean,
): T {
  const reads = supplementaryEvidence(input);
  const full = render(reads, false);
  if (!reads.length || fits(full)) return full;

  const kept: SupplementaryEvidence[] = [];
  let request = render([], true);
  for (const read of reads.slice().reverse()) {
    const candidate = render([read, ...kept], true);
    if (!fits(candidate)) continue;
    kept.unshift(read);
    request = candidate;
  }
  return request;
}

function identity(value: unknown, cwd?: string): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0 || /[*?\[\]{}]/u.test(value)) return undefined;
  const absolute = isAbsolute(value) ? value : cwd === undefined ? undefined : resolve(cwd, value);
  return absolute === undefined ? undefined : resolveHostPathIdentity(absolute) ?? undefined;
}

function historicalIdentity(value: unknown): string | undefined {
  if (typeof value !== "string" || !isAbsolute(value)) return undefined;
  const literal = normalizeHostPath(value);
  const actual = identity(value);
  return literal !== null && actual !== undefined && isSamePath(literal, actual) ? actual : undefined;
}

function targetPaths(calls: readonly ChainCallMaterial[], cwd?: string): string[] {
  const targets = new Set<string>();
  for (const call of calls) {
    const direct = identity(call.arguments.path, cwd);
    if (direct !== undefined) targets.add(direct);
    for (const target of call.shellTargetReview?.targets ?? []) {
      const path = identity(target.actualPath, cwd);
      if (path !== undefined) targets.add(path);
    }
  }
  return [...targets];
}

function argumentsOf(entry: ReviewTranscriptEntry): Readonly<Record<string, unknown>> | undefined {
  return typeof entry.content === "object" && entry.content !== null ? entry.content : undefined;
}

export function supplementaryEvidence(input: {
  readonly view: ReviewView;
  readonly selected: readonly ApprovalEvidence[];
  readonly calls: readonly ChainCallMaterial[];
  readonly cwd?: string;
}): readonly SupplementaryEvidence[] {
  const targets = targetPaths(input.calls, input.cwd);
  if (targets.length === 0) return [];
  const pendingIds = new Set(input.calls.map(call => call.toolCallId));
  const selectedIds = new Set(input.selected.map(entry => entry.id));
  const reads = new Map<string, { entry: ReviewTranscriptEntry; position: number; resource: string }>();
  const candidates = new Map<string, SupplementaryEvidence>();
  const pendingEffects = new Map<string, string | null>();
  const seenCalls = new Set<string>();
  const seenResults = new Set<string>();
  let unpairedEffect = false;
  const invalidate = (changed?: string) => {
    for (const [key, read] of reads) {
      if (changed === undefined || isSamePath(read.resource, changed)) reads.delete(key);
    }
    for (const [key, candidate] of candidates) {
      if (changed === undefined || isSamePath(candidate.resource, changed)) candidates.delete(key);
    }
  };
  for (const [position, entry] of input.view.transcript.entries()) {
    const tool = entry.tool;
    if (tool?.callId === undefined) {
      if (entry.kind === "tool_call") { invalidate(); unpairedEffect = true; }
      continue;
    }
    if (pendingIds.has(tool.callId)) continue;
    const seen = tool.part === "call" ? seenCalls : seenResults;
    if (seen.has(tool.callId)) {
      invalidate();
      unpairedEffect = true;
      continue;
    }
    seen.add(tool.callId);
    if (tool.part === "call") {
      const args = argumentsOf(entry);
      if (entry.edited) {
        invalidate();
        pendingEffects.set(tool.callId, null);
      } else if (tool.name === "read" && args !== undefined) {
        // A historical relative path has no recorded working directory.
        const resource = historicalIdentity(args.path);
        if (resource !== undefined && targets.some(target => isSamePath(target, resource))) {
          candidates.delete(resource);
          reads.set(tool.callId, { entry, position, resource });
        }
      } else if (tool.name === "write" || tool.name === "edit") {
        const changed = historicalIdentity(args?.path);
        invalidate(changed);
        pendingEffects.set(tool.callId, changed ?? null);
      } else if (!["ls", "find", "grep"].includes(tool.name)) {
        invalidate();
        pendingEffects.set(tool.callId, null);
      }
      continue;
    }
    const pendingEffect = pendingEffects.get(tool.callId);
    if (pendingEffects.has(tool.callId)) {
      invalidate(pendingEffect ?? undefined);
      pendingEffects.delete(tool.callId);
    } else if (!["read", "ls", "find", "grep"].includes(tool.name)) {
      invalidate();
    }
    const read = reads.get(tool.callId);
    reads.delete(tool.callId);
    if (read === undefined || tool.name !== "read" || entry.edited || tool.isError !== false ||
        typeof entry.content !== "string" || unpairedEffect ||
        [...pendingEffects.values()].some(path => path === null || isSamePath(path, read.resource))) continue;
    const args = argumentsOf(read.entry)!;
    const partial = tool.truncated === true || args.offset !== undefined || args.limit !== undefined;
    const completeness = partial ? "partial" : tool.truncated === false ? "complete" : "unknown";
    const callMissing = !selectedIds.has(read.entry.entryKey);
    const resultMissing = !selectedIds.has(entry.entryKey);
    if (!callMissing && !resultMissing) continue;
    candidates.set(read.resource, {
      resource: read.resource,
      toolCallId: tool.callId,
      callPosition: read.position,
      resultPosition: position,
      ...(callMissing ? { call: { toolName: tool.name, arguments: args } } : {}),
      ...(resultMissing ? { result: { text: entry.content, isError: false, completeness } } : {}),
    });
  }
  return [...candidates.values()];
}
