import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CallState } from "#approve-chain/contracts";
import type { ChainCallFacts } from "#approve-chain/nodes/policy/evaluation/facts";
import { isRuleExecutionContext } from "#approve-chain/services/policy/project-rules/execution-context";
import { buildExactMatch } from "#approve-chain/services/policy/project-rules/match";
import { canonicalJson, type ActionScope, type ExactAction, type RuleExecutionContext } from "#approve-chain/services/policy/project-rules/types";
import { cloneFrozenJson } from "#approve-chain/services/tool-analysis/tool-access/tool-definition";

type RegisteredTool = ReturnType<ExtensionAPI["getAllTools"]>[number];
type CapturedTool = RegisteredTool & { readonly reachesToolsSource?: string };

function reachSource(tool: CapturedTool): string | undefined {
  return typeof tool.reachesTools === "function" ? Function.prototype.toString.call(tool.reachesTools) : tool.reachesToolsSource;
}

/** Capture the public JSON schema Pi exposes, including its TypeBox symbol metadata. */
function publicJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

/** Freeze the registry at batch capture, before any approval can wait. */
export function captureProjectRuleTools(tools: readonly RegisteredTool[]): ReadonlyMap<string, RegisteredTool> {
  const captured = new Map<string, RegisteredTool>();
  const seen = new Set<string>();
  for (const tool of tools) {
    if (!tool || typeof tool.name !== "string" || !tool.name) continue;
    if (seen.has(tool.name)) {
      captured.delete(tool.name);
      continue;
    }
    seen.add(tool.name);
    try {
      const reachesToolsSource = reachSource(tool);
      const result = cloneFrozenJson(publicJson({ ...tool,
        ...(reachesToolsSource === undefined ? {} : { reachesToolsSource }) }));
      if (result.ok && result.value !== null && typeof result.value === "object" && !Array.isArray(result.value)) {
        captured.set(tool.name, result.value as RegisteredTool);
      }
    } catch {
      // A malformed registration must not become a reusable allowance.
    }
  }
  return captured;
}

/**
 * Construct a rule action solely from host facts captured for this call. The
 * actual public definition is persisted: Pi's registry has no content version.
 * Every projected access gets its own scope so an allow must cover them all.
 */
export function captureProjectRuleAction(input: {
  readonly call: CallState;
  readonly facts: ChainCallFacts;
  readonly tool: RegisteredTool | undefined;
  readonly cwd: string;
  readonly execution: RuleExecutionContext;
  readonly selectedFilePath?: string;
  readonly selectedShellTarget?: string;
  readonly allowUnresolvedShell?: boolean;
  readonly allowUnresolvedFile?: boolean;
  readonly hardDeny?: boolean;
}): ExactAction | undefined {
  try {
    const { call, facts, tool, cwd, execution } = input;
    if (tool === undefined || tool.name !== call.toolName || facts.toolCallId !== call.toolCallId ||
        facts.toolName !== call.toolName || !cwd.trim() || !isRuleExecutionContext(execution)) return undefined;
    const source = tool.sourceInfo;
    if (!source || !source.path || !source.source || !source.scope || !source.origin) return undefined;
    const controlledFile = ["read", "write", "edit", "grep", "find", "ls"].includes(call.toolName) && !input.allowUnresolvedFile;
    if (controlledFile && !input.selectedFilePath) return undefined;
    const isShell = ["bash", "shell", "powershell"].includes(call.toolName);
    const shell = isShell && !input.allowUnresolvedShell;
    if (shell && (!input.selectedShellTarget || facts.units.some(unit => unit.access.some(access => access.kind === "unknown" || access.kind === "review")))) return undefined;
    const parsedTargets: unknown = shell ? JSON.parse(input.selectedShellTarget!) : [];
    if (!Array.isArray(parsedTargets) || (shell && parsedTargets.length === 0) || parsedTargets.some(target =>
      !Array.isArray(target) || target.length !== 3 || typeof target[0] !== "string" || typeof target[1] !== "string" ||
      !["read", "write", "delete"].includes(target[2]))) return undefined;
    const shellTargets = parsedTargets as string[][];
    const kindOfTarget = (target: string[]) => target[2] === "read" ? "read" : "write";
    if (shell && (facts.units.some(unit => unit.access.some(access =>
      (access.kind !== "read" && access.kind !== "write") || !shellTargets.some(target =>
        kindOfTarget(target) === access.kind && (access.path === undefined || access.path === target[0])))) ||
      shellTargets.some(target => !facts.units.some(unit => unit.access.some(access => access.kind === kindOfTarget(target)))))) return undefined;
    const origin = canonicalJson({ path: source.path, source: source.source, scope: source.scope, origin: source.origin,
      ...(source.baseDir === undefined ? {} : { baseDir: source.baseDir }) });
    const reachesToolsSource = reachSource(tool);
    const definitionResult = cloneFrozenJson(publicJson({ description: tool.description, parameters: tool.parameters,
      exposure: tool.exposure, ...(tool.namespace === undefined ? {} : { namespace: tool.namespace }),
      ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
      ...(tool.promptGuidelines === undefined ? {} : { promptGuidelines: tool.promptGuidelines }),
      ...(reachesToolsSource === undefined ? {} : { reachesToolsSource }) }));
    const argsResult = cloneFrozenJson(call.arguments);
    const executionResult = cloneFrozenJson(execution);
    if (!definitionResult.ok || !argsResult.ok || !executionResult.ok ||
        definitionResult.value === null || typeof definitionResult.value !== "object" || Array.isArray(definitionResult.value)) return undefined;
    const scopes: ActionScope[] = [];
    const unitIds = new Set<string>();
    for (const unit of facts.units) {
      if (!unit.unitId || unitIds.has(unit.unitId) || unit.toolName !== call.toolName || unit.access.length === 0) return undefined;
      unitIds.add(unit.unitId);
      unit.access.forEach((access, index) => {
        const paths = shell ? shellTargets.filter(target => kindOfTarget(target) === access.kind).map(target => target[0]!) : [access.path];
        paths.forEach((accessPath, pathIndex) => {
          const kind = access.kind === "review" || access.kind === "unknown" ? "other" : access.kind;
          const baseSurface = accessPath === undefined ? call.toolName
            : access.externalDelete ? "path:external-delete" : access.external ? "path:external" : "path";
          const surface = access.kind === "unknown" || access.kind === "review" ? `${baseSurface}:${access.kind}` : baseSurface;
          scopes.push(Object.freeze({ id: `${unit.unitId}:${index}${pathIndex === 0 ? "" : `:${pathIndex}`}`, surface,
            target: accessPath ?? call.toolName, access: kind }));
        });
      });
    }
    const action: ExactAction = Object.freeze({ requestId: call.toolCallId,
      tool: Object.freeze({ name: tool.name, origin }),
      definition: definitionResult.value as Readonly<Record<string, unknown>>,
      arguments: argsResult.value, cwd, execution: executionResult.value as RuleExecutionContext,
      ...(controlledFile ? { resolvedFileTarget: input.selectedFilePath! } : shell ? { resolvedFileTarget: input.selectedShellTarget! } : {}),
      scopes: Object.freeze(scopes), ...(input.hardDeny ? { hardDeny: true } : {}) });
    return buildExactMatch(action) === undefined ? undefined : action;
  } catch {
    return undefined;
  }
}
