/** Load the custom nodes owned by one session runtime. */
import type { ApprovalChainConfigSnapshot } from "#config/owner";
import type { NodeBinding } from "#approve-chain/runtime/run-step-chain";
import type { ApprovalNodeLoadPlan, ApprovalPermissionQuery } from "../../../sdk";
import {
  loadApprovalNodes, type LoadedApprovalNode, type LoadApprovalNodesInput, type NodeLoadWarning,
} from "#approve-chain/services/node-loader/loader";

interface RuntimeNodes {
  readonly bindings: readonly NodeBinding[];
  dispose(): Promise<readonly NodeLoadWarning[]>;
}

interface LoadNodesInput {
  readonly plan: ApprovalNodeLoadPlan;
  readonly permissions: ApprovalPermissionQuery;
}

interface ApprovalNodeHostOptions {
  readonly importModule?: (url: string) => Promise<unknown>;
  readonly onWarning?: (warning: NodeLoadWarning) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validatePlan(plan: unknown): ApprovalNodeLoadPlan {
  if (!isRecord(plan)) throw new Error("invalid approval node load plan");
  if (!Array.isArray(plan.effectiveNodes)) {
    throw new Error("invalid approval node load plan: effectiveNodes");
  }
  if (!isRecord(plan.nodeConfig)) {
    throw new Error("invalid approval node load plan: nodeConfig");
  }
  for (const key of ["globalConfigDir", "projectConfigDir"] as const) {
    if (typeof plan[key] !== "string" || plan[key] === "") {
      throw new Error(`invalid approval node load plan: ${key}`);
    }
  }
  if (typeof plan.projectTrusted !== "boolean") {
    throw new Error("invalid approval node load plan: projectTrusted");
  }
  return plan as unknown as ApprovalNodeLoadPlan;
}

async function disposeModules(
  loaded: readonly LoadedApprovalNode[],
): Promise<NodeLoadWarning[]> {
  const warnings: NodeLoadWarning[] = [];
  for (const entry of loaded) {
    const dispose = entry.node.dispose;
    if (typeof dispose !== "function") continue;
    try {
      await dispose.call(entry.node);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      warnings.push(Object.freeze({
        code: "module-dispose-failed" as const,
        id: entry.id,
        path: entry.path,
        message: `module-dispose-failed: node '${entry.id}' did not dispose cleanly (${detail}) [${entry.resolvedPath}]`,
      }));
    }
  }
  return warnings;
}

export function createApprovalNodeHost(options: ApprovalNodeHostOptions = {}) {
  return {
    loadSnapshot(snapshot: ApprovalChainConfigSnapshot, permissions: ApprovalPermissionQuery) {
      return this.load({
        plan: {
          effectiveNodes: snapshot.nodeConfig.nodes,
          nodeConfig: snapshot.nodeConfig,
          globalConfigDir: snapshot.paths.globalConfigDir,
          projectConfigDir: snapshot.paths.projectConfigDir,
          projectTrusted: snapshot.projectTrusted,
        },
        permissions,
      });
    },
    async load(input: LoadNodesInput): Promise<RuntimeNodes> {
      const plan = validatePlan(input?.plan);
      if (!isRecord(input?.permissions)) throw new Error("invalid approval node load plan: permissions");
      const loadInput: LoadApprovalNodesInput = {
        ...plan,
        permissions: input.permissions,
        ...(options.importModule === undefined ? {} : { importModule: options.importModule }),
        ...(options.onWarning === undefined ? {} : { warn: options.onWarning }),
      };
      const loaded = await loadApprovalNodes(loadInput);
      let closing: Promise<readonly NodeLoadWarning[]> | undefined;
      return {
        bindings: loaded.bindings,
        dispose() {
          closing ??= disposeModules(loaded.nodes);
          return closing;
        },
      };
    },
  };
}
