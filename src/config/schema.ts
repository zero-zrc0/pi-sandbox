/**
 * Published configuration schemas.
 *
 * Two schemas live here. `runtimeConfigSchema` is the runtime configuration
 * field table: every field is optional. `approvalChainConfigSchema` is the
 * formal model: the same runtime fields, plus mode, approver, sandbox tools,
 * learning, shared execution settings and approval nodes. Both are zod
 * declarations, so the published JSON Schema is generated from the same source
 * as runtime validation — there is no hand-written second model.
 *
 * Runtime keys that have no formal field are unknown fields and are rejected.
 *
 * Defaults are applied by the schemas themselves: parsing an empty document
 * yields the documented default configuration.
 */
import { z } from "zod";
import {
  jsonObjectSchema,
  nonEmptyStringListSchema,
  nonEmptyStringSchema,
  POLICY_SURFACE_PATTERN,
  surfaceValueSchema,
  type SurfaceValue,
  safeIntegerSchema,
  issuesFromZodError,
  type ConfigParseResult,
} from "#config/config-schema";
import { approverConfigSchema } from "#config/approver-schema";
import { commandEffectsSchema } from "#config/command-effects-config";
import { executionConfigSchema } from "#config/execution-source-schema";
import { shellPolicySchema } from "#config/shell-policy-schema";
import type { ShellPolicy } from "#config/shell-policy-schema";
import { sandboxToolsSchema } from "#config/sandbox-tool-schema";
import { PERMISSION_MODES, type PermissionModeName } from "#config/permission-mode";

export { PERMISSION_MODES, type PermissionModeName } from "#config/permission-mode";

/** Longest accepted approval node id, in characters. */
export const MAX_NODE_ID_LENGTH = 200;

/* ------------------------------------------------------------------ */
/* Runtime fields shared by both schemas (section 3)                   */
/* ------------------------------------------------------------------ */

/** Named shell arguments: which input parameter carries the command and the workdir. */
export const shellToolSchema = z.strictObject({
  commandArgument: nonEmptyStringSchema,
  workdirArgument: nonEmptyStringSchema.optional(),
});

export const shellToolsSchema = z.record(z.string().min(1), shellToolSchema);

export type ShellTool = z.infer<typeof shellToolSchema>;
export type ShellTools = z.infer<typeof shellToolsSchema>;

/** One authorization map plus the structured shell policy. */
export type PolicyConfig = {
  readonly shell?: ShellPolicy;
  readonly [surface: string]: SurfaceValue | ShellPolicy | undefined;
};

export const policyConfigSchema = z
  .object({ shell: shellPolicySchema.optional() })
  .catchall(surfaceValueSchema)
  .superRefine((policy, context) => {
    for (const surface of Object.keys(policy)) {
      if (surface.length === 0) {
        context.addIssue({ code: "custom", path: [surface], message: "surface names must not be empty" });
      } else if (!POLICY_SURFACE_PATTERN.test(surface)) {
        context.addIssue({ code: "custom", path: [surface], message: "unknown policy surface: skill" });
      } else if (
        (surface.startsWith("path_") && !["path_read", "path_write"].includes(surface)) ||
        (surface.startsWith("external_directory_") &&
          !["external_directory_read", "external_directory_write"].includes(surface))
      ) {
        context.addIssue({ code: "custom", path: [surface], message: "expected a known direction surface" });
      }
    }
  })
  .meta({
    propertyNames: { type: "string", minLength: 1, pattern: POLICY_SURFACE_PATTERN.source },
  }) as z.ZodType<PolicyConfig>;

/**
 * The runtime field table, declared once and reused by both schemas so the two
 * models cannot drift. Declaration order is the published JSON Schema order.
 */
const runtimeFieldSchemas = {
  $schema: z.string().optional(),
  piInfrastructureReadPaths: nonEmptyStringListSchema.optional(),
  policy: policyConfigSchema.optional(),
  shellTools: shellToolsSchema.optional(),
  commandEffects: commandEffectsSchema.optional(),
} as const;

/** Runtime configuration field table: all fields optional, no defaults. */
export const runtimeConfigSchema = z.strictObject(runtimeFieldSchemas);

export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;

/* ------------------------------------------------------------------ */
/* Approval nodes (section 4)                                          */
/* ------------------------------------------------------------------ */

/**
 * One user approval node. The map key is the node id; an entry may never carry
 * its own id field. A node declares only where it loads from, whether it runs
 * and its chain priority: what it may decide is part of the node itself, not of
 * the declaration.
 */
export const approvalNodeDeclarationSchema = z.strictObject({
  path: nonEmptyStringSchema.optional(),
  enabled: z.boolean().optional(),
  priority: safeIntegerSchema.optional(),
  options: jsonObjectSchema.optional(),
  description: nonEmptyStringSchema.optional(),
});

export type ApprovalNodeDeclaration = z.infer<typeof approvalNodeDeclarationSchema>;

export const approvalNodeIdSchema = z.string().min(1).max(MAX_NODE_ID_LENGTH);

/** Node declaration map; object key order is the declaration order. */
export const approvalNodesSchema = z.record(approvalNodeIdSchema, approvalNodeDeclarationSchema);

export type ApprovalNodes = z.infer<typeof approvalNodesSchema>;

export type ApprovalNodeOptions = z.infer<typeof jsonObjectSchema>;

/** A node entry: the declaration with its map key promoted to `id`. */
export interface ApprovalNodeEntry {
  readonly id: string;
  readonly path?: string;
  readonly enabled?: boolean;
  readonly priority?: number;
  readonly options?: ApprovalNodeOptions;
  readonly description?: string;
}

/**
 * Convert the declared node map into ordered entries. Object key order is the
 * declaration order, so no separate ordering field is needed.
 */
export function toNodeEntries(
  nodes: Readonly<Record<string, ApprovalNodeDeclaration>>,
): readonly ApprovalNodeEntry[] {
  return Object.entries(nodes).map(([id, declaration]) =>
    Object.freeze({
      id,
      ...(declaration.path === undefined ? {} : { path: declaration.path }),
      ...(declaration.enabled === undefined ? {} : { enabled: declaration.enabled }),
      ...(declaration.priority === undefined ? {} : { priority: declaration.priority }),
      ...(declaration.options === undefined ? {} : { options: declaration.options }),
      ...(declaration.description === undefined ? {} : { description: declaration.description }),
    }),
  );
}

/* ------------------------------------------------------------------ */
/* Formal approval-chain model (section 4)                             */
/* ------------------------------------------------------------------ */

/** Accepted for compatibility; project-rule learning is no longer used. */
export const learningConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
});

export const experimentalConfigSchema = z.strictObject({
  sandboxEnabled: z.boolean().default(false),
});

export const approvalConfigSchema = z.strictObject({
  nodes: approvalNodesSchema.default({}),
});

export type ExperimentalConfig = z.infer<typeof experimentalConfigSchema>;
export type LearningConfig = z.infer<typeof learningConfigSchema>;
export type ApprovalConfig = z.infer<typeof approvalConfigSchema>;

/**
 * The formal approval-chain configuration. Runtime keys without a declared
 * field are unknown fields and are rejected; the deprecated preview caps stay
 * accepted.
 */
export const approvalChainConfigSchema = z.strictObject({
  ...runtimeFieldSchemas,
  mode: z.enum(PERMISSION_MODES).default("default"),
  approver: approverConfigSchema.prefault({}),
  sandboxTools: sandboxToolsSchema.default([]),
  learning: learningConfigSchema.prefault({}),
  execution: executionConfigSchema.prefault({}),
  experimental: experimentalConfigSchema.prefault({}),
  approval: approvalConfigSchema.prefault({}),
});

export type ApprovalChainConfig = z.infer<typeof approvalChainConfigSchema>;

/* ------------------------------------------------------------------ */
/* Parsing and publication (section 11)                                */
/* ------------------------------------------------------------------ */

/** Parse one runtime configuration scope. */
export function parseRuntimeConfig(value: unknown): ConfigParseResult<RuntimeConfig> {
  const result = runtimeConfigSchema.safeParse(value);
  return result.success
    ? { ok: true, config: result.data }
    : { ok: false, issues: issuesFromZodError(result.error) };
}

/** Parse one formal approval-chain configuration scope. */
export function parseApprovalChainConfig(value: unknown): ConfigParseResult<ApprovalChainConfig> {
  const result = approvalChainConfigSchema.safeParse(value);
  return result.success
    ? { ok: true, config: result.data }
    : { ok: false, issues: issuesFromZodError(result.error) };
}

export const APPROVAL_CHAIN_JSON_SCHEMA_ID = "urn:pi-sandbox:schema:approval-chain:1";
export const APPROVAL_CHAIN_JSON_SCHEMA_TITLE = "Pi permission approval-chain configuration";
export const APPROVAL_CHAIN_JSON_SCHEMA_DESCRIPTION =
  "Configuration accepted by the pi-sandbox approval chain, in its editor-facing input form.";

/**
 * Publish the formal configuration as a draft 2020-12 JSON Schema. The input
 * form is used so defaulted fields stay optional for editors; `$schema`,
 * `$id`, title and description are publishing metadata only.
 */
export function buildApprovalChainJsonSchema(): Record<string, unknown> {
  const generated = z.toJSONSchema(approvalChainConfigSchema, {
    target: "draft-2020-12",
    io: "input",
  }) as Record<string, unknown>;
  const properties = generated["properties"];
  if (typeof properties === "object" && properties !== null) {
    delete (properties as Record<string, unknown>)["sandboxTools"];
  }
  const { $schema, ...rest } = generated;
  return {
    $schema,
    $id: APPROVAL_CHAIN_JSON_SCHEMA_ID,
    title: APPROVAL_CHAIN_JSON_SCHEMA_TITLE,
    description: APPROVAL_CHAIN_JSON_SCHEMA_DESCRIPTION,
    ...rest,
  };
}
