/** Helpers shared by the configuration owner and policy loader. */
import { readFileSync, statSync } from "node:fs";
import {
  patternValueSchema,
  permissionStateSchema,
  type ConfigIssue,
  type FlatPermissionConfig,
  type PatternValue,
  type SurfaceValue,
} from "#config/config-schema";
import type { CommandEffectDeclaration, CommandEffects } from "#config/command-effects-config";
import type { ApprovalChainConfig, RuntimeConfig } from "#config/schema";
import { mergeShellPolicies } from "#approve-chain/services/policy/shell-policy/merge";

/* ------------------------------------------------------------------ */
/* JSON with comments                                                  */
/* ------------------------------------------------------------------ */

const DOUBLE_QUOTE = 0x22;
const SINGLE_QUOTE = 0x27;
const BACKSLASH = 0x5c;
const SLASH = 0x2f;
const ASTERISK = 0x2a;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/**
 * Remove JSONC comments while respecting string state.
 *
 * A comment marker inside a string is data. Both quote styles are tracked
 * because hand-edited files sometimes quote loosely; a backslash escapes the
 * following character inside a string. `//` removes to the end of the line but
 * keeps the newline; an unterminated `/*` removes to the end of the input. An
 * unterminated string keeps its scanned text, so the later JSON parse reports
 * the real problem instead of a rewritten document.
 */
export function stripJsonComments(text: string): string {
  let result = "";
  let index = 0;
  let quote = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (quote !== 0) {
      result += text[index];
      if (code === BACKSLASH && index + 1 < text.length) {
        result += text[index + 1];
        index += 2;
        continue;
      }
      if (code === quote) quote = 0;
      index += 1;
      continue;
    }
    if (code === DOUBLE_QUOTE || code === SINGLE_QUOTE) {
      quote = code;
      result += text[index];
      index += 1;
      continue;
    }
    if (code === SLASH && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next === SLASH) {
        index += 2;
        while (index < text.length) {
          const line = text.charCodeAt(index);
          if (line === LINE_FEED || line === CARRIAGE_RETURN) break;
          index += 1;
        }
        continue;
      }
      if (next === ASTERISK) {
        index += 2;
        while (index < text.length) {
          if (text.charCodeAt(index) === ASTERISK && text.charCodeAt(index + 1) === SLASH) {
            index += 2;
            break;
          }
          index += 1;
        }
        continue;
      }
    }
    result += text[index];
    index += 1;
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* File access ports                                                   */
/* ------------------------------------------------------------------ */

/** What a configuration file lookup produced. Missing and unreadable are distinct. */
export type ConfigFileContent =
  | { readonly state: "missing" }
  | { readonly state: "text"; readonly text: string }
  | { readonly state: "unreadable"; readonly reason: string };

/** Reads one configuration file without throwing. */
export type ConfigFileReader = (path: string) => ConfigFileContent;

/** Returns a file's modification time, or `undefined` when it cannot be stated. */
export type ConfigFileStat = (path: string) => number | undefined;

/** Default reader backed by the host file system. */
export function createConfigFileReader(): ConfigFileReader {
  return (path) => {
    try {
      return { state: "text", text: readFileSync(path, "utf8") };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { state: "missing" };
      return { state: "unreadable", reason: code ?? "unknown read error" };
    }
  };
}

/** Default stat backed by the host file system. */
export function createConfigFileStat(): ConfigFileStat {
  return (path) => {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return undefined;
    }
  };
}

/* ------------------------------------------------------------------ */
/* Display messages                                                    */
/* ------------------------------------------------------------------ */

/**
 * One displayable configuration or policy problem.
 *
 * `code` is the stable machine category; `file`, `path` and `message` are for
 * humans. Loaders, the formal owner and the policy view all produce this shape
 * so one reporter latch can de-duplicate across sources.
 */
export interface ConfigMessage {
  readonly code: string;
  readonly file?: string;
  readonly path: string;
  readonly message: string;
}

/** Stable identity of a message for report de-duplication. */
export function configMessageKey(message: ConfigMessage): string {
  return `${message.code}\u0000${message.file ?? ""}\u0000${message.path}\u0000${message.message}`;
}

/** Render one message as a single line, naming its file and field when known. */
export function formatConfigMessage(message: ConfigMessage): string {
  const location = message.file === undefined
    ? message.path
    : message.path.length === 0
      ? message.file
      : `${message.file}: ${message.path}`;
  return location.length === 0 ? message.message : `${location}: ${message.message}`;
}

/** Convert schema issues into display messages attributed to their file. */
export function messagesFromIssues(file: string, issues: readonly ConfigIssue[]): ConfigMessage[] {
  return issues.map((issue) => ({
    code: issue.code,
    file,
    path: issue.path,
    message: issue.message,
  }));
}

/* ------------------------------------------------------------------ */
/* Shared value helpers                                                */
/* ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* ------------------------------------------------------------------ */
/* Loose permission normalization (agent frontmatter)                  */
/* ------------------------------------------------------------------ */

function toPatternValue(value: unknown): PatternValue | undefined {
  const parsed = patternValueSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Normalize a permission value read from agent frontmatter.
 *
 * Frontmatter is free-form user text, so a broken value must never invalidate
 * the agent: a non-object top level, an invalid action, an array surface and an
 * invalid pattern value are dropped, and a surface or map with nothing valid
 * left disappears. Direction surface spellings are not policed here; that is
 * the strict schema's job.
 */
export function normalizeFlatPermissionValue(value: unknown): FlatPermissionConfig | undefined {
  if (!isPlainObject(value)) return undefined;
  const surfaces: Record<string, SurfaceValue> = {};
  for (const [surface, surfaceValue] of Object.entries(value)) {
    if (surface.length === 0 || surface === "skill") continue;
    const catchAll = typeof surfaceValue === "string"
      ? permissionStateSchema.safeParse(surfaceValue)
      : undefined;
    if (catchAll?.success === true) {
      surfaces[surface] = catchAll.data;
      continue;
    }
    if (!isPlainObject(surfaceValue)) continue;
    const patterns: Record<string, PatternValue> = {};
    for (const [pattern, patternValue] of Object.entries(surfaceValue)) {
      if (pattern.length === 0) continue;
      const parsed = toPatternValue(patternValue);
      if (parsed !== undefined) patterns[pattern] = parsed;
    }
    if (Object.keys(patterns).length > 0) surfaces[surface] = patterns;
  }
  return Object.keys(surfaces).length > 0 ? surfaces : undefined;
}

/* ------------------------------------------------------------------ */
/* Unified merge rules                                                 */
/* ------------------------------------------------------------------ */

/** Runtime fields replaced wholesale by a higher scope. Declaration order is the schema order. */
const REPLACED_RUNTIME_FIELDS = [
  "piInfrastructureReadPaths",
] as const;

/** Runtime fields carried by the merged configuration, in schema declaration order. */
const MERGED_RUNTIME_FIELDS = [
  ...REPLACED_RUNTIME_FIELDS,
  "policy",
  "shellTools",
] as const;

function mergePermissionMaps(
  base: FlatPermissionConfig | undefined,
  override: FlatPermissionConfig | undefined,
): FlatPermissionConfig | undefined {
  if (override === undefined) return base;
  if (base === undefined) return override;
  const merged: Record<string, SurfaceValue> = { ...base };
  for (const [surface, value] of Object.entries(override)) {
    const current = merged[surface];
    merged[surface] = isPlainObject(current) && isPlainObject(value)
      ? { ...current, ...value }
      : value;
  }
  return merged;
}

function mergeShellTools(
  base: RuntimeConfig["shellTools"],
  override: RuntimeConfig["shellTools"],
): RuntimeConfig["shellTools"] {
  if (override === undefined) return base;
  if (base === undefined) return override;
  return { ...base, ...override };
}

function policySurfaces(policy: RuntimeConfig["policy"]): FlatPermissionConfig | undefined {
  if (policy === undefined) return undefined;
  const { shell: _shell, ...surfaces } = policy;
  return Object.keys(surfaces).length === 0 ? undefined : surfaces as FlatPermissionConfig;
}

function mergePolicies(
  base: RuntimeConfig["policy"],
  override: RuntimeConfig["policy"],
): RuntimeConfig["policy"] | undefined {
  const surfaces = mergePermissionMaps(policySurfaces(base), policySurfaces(override));
  const shell = mergeShellPolicies(base?.shell, override?.shell).policy;
  if (surfaces === undefined && shell === undefined) return undefined;
  return {
    ...(surfaces ?? {}),
    ...(shell === undefined ? {} : { shell }),
  } as RuntimeConfig["policy"];
}

/**
 * Merge two runtime configuration layers, higher scope overriding lower.
 *
 * The authorization map merges pattern by pattern only when both sides are
 * maps; otherwise the higher surface value replaces the whole surface. Shell
 * policy uses its restrictive cross-scope merge. Shell tools merge by tool
 * name. Command effects are folded by the loader, not merged here.
 */
export function mergeRuntimeConfigs(base: RuntimeConfig, override: RuntimeConfig): RuntimeConfig {
  const result: Record<string, unknown> = {};
  for (const field of REPLACED_RUNTIME_FIELDS) {
    const value = override[field] ?? base[field];
    if (value !== undefined) result[field] = value;
  }
  const policy = mergePolicies(base.policy, override.policy);
  if (policy !== undefined) result.policy = policy;
  const shellTools = mergeShellTools(base.shellTools, override.shellTools);
  if (shellTools !== undefined) result.shellTools = shellTools;
  return result as RuntimeConfig;
}

/**
 * Take the runtime fields of a formal configuration.
 *
 * The formal file is the single source of truth for the whole extension, but
 * the unified runtime configuration carries only the fields the runtime
 * readers consume: unified policy, shell tools and runtime path settings. Mode,
 * approver, sandbox tools, learning, execution, approval nodes and command
 * effects stay with their owners.
 */
export function extractRuntimeFields(config: ApprovalChainConfig): RuntimeConfig {
  const result: Record<string, unknown> = {};
  for (const field of MERGED_RUNTIME_FIELDS) {
    const value = (config as unknown as Record<string, unknown>)[field];
    if (value !== undefined) result[field] = value;
  }
  return result as RuntimeConfig;
}

/* ------------------------------------------------------------------ */
/* Command effect folding                                              */
/* ------------------------------------------------------------------ */

/** Which configuration scope declared a folded command effect. */
export type CommandEffectScope = "global" | "project";

export interface FoldedCommandEffect {
  readonly declaration: CommandEffectDeclaration;
  readonly scope: CommandEffectScope;
}

/**
 * Fold command effect declarations from low to high priority.
 *
 * Command effects do not take part in the normal merged configuration: each
 * command keeps the scope that declared it, and a project declaration of the
 * same command replaces the global entry as a whole. A replaced entry keeps its
 * original position so declaration order stays stable.
 */
export function foldCommandEffects(
  layers: readonly { readonly scope: CommandEffectScope; readonly declarations: CommandEffects }[],
): Readonly<Record<string, FoldedCommandEffect>> {
  const folded: Record<string, FoldedCommandEffect> = {};
  for (const layer of layers) {
    for (const [command, declaration] of Object.entries(layer.declarations)) {
      folded[command] = { declaration, scope: layer.scope };
    }
  }
  return Object.freeze(folded);
}
