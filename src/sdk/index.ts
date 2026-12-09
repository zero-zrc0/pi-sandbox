import type { PermissionState } from "../contracts";
import type { JsonObject } from "../json";
import type {
  EffectiveNode,
  EffectiveNodeConfiguration,
} from "#approve-chain/contracts";
export { ApprovalNode } from "../approve-chain/nodes/approval-node";

export interface ApprovalPermissionQuery {
  checkPermission(toolName: string, command?: string): {
    readonly state: PermissionState;
    readonly origin: string;
  };
  getToolPermission(toolName: string): PermissionState;
}

export type ApprovalNodeConfigView = EffectiveNodeConfiguration;

export interface ApprovalNodeContext {
  readonly id: string;
  readonly options: JsonObject;
  readonly config: ApprovalNodeConfigView;
  readonly permissions: ApprovalPermissionQuery;
}

export interface ApprovalNodeLoadPlan {
  readonly effectiveNodes: readonly EffectiveNode[];
  readonly nodeConfig: ApprovalNodeConfigView;
  readonly configDigest: string;
  readonly globalConfigDir: string;
  readonly projectConfigDir: string;
  readonly projectTrusted: boolean;
}
