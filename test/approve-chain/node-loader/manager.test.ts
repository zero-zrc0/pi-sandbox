import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { createApprovalNodeHost } from "#approve-chain/services/node-loader/manager";
import type { EffectiveNode, EffectiveNodeConfiguration } from "#approve-chain/contracts";
import { ApprovalNode, type ApprovalNodeLoadPlan } from "../../../src/sdk";

const nodeConfig: EffectiveNodeConfiguration = {
  nodes: [],
  warnings: [],
};

function plan(): ApprovalNodeLoadPlan {
  const node: EffectiveNode = {
    id: "user/check",
    source: "global",
    position: "user",
    enabled: true,
    path: "check.js",
    priority: 0,
  };
  return {
    effectiveNodes: [node],
    nodeConfig,
    globalConfigDir: join(tmpdir(), "pi-sandbox-global"),
    projectConfigDir: join(tmpdir(), "pi-sandbox-project"),
    projectTrusted: false,
  };
}

describe("createApprovalNodeHost", () => {
  it("awaits each custom node's disposal and shares concurrent close requests", async () => {
    let disposals = 0;
    const host = createApprovalNodeHost({ importModule: async () => ({ default: class extends ApprovalNode {
      evaluate() { return { decisions: [] }; }
      async dispose() {
        await Promise.resolve();
        disposals += 1;
      }
    } }) });
    const permissions = {
      checkPermission: () => ({ state: "ask" as const, origin: "unavailable" }),
      getToolPermission: () => "ask" as const,
    };
    const nodes = await host.load({ plan: plan(), permissions });
    expect(nodes.bindings.map(binding => binding.node.id)).toEqual(["user/check"]);
    expect(disposals).toBe(0);
    await Promise.all([nodes.dispose(), nodes.dispose()]);
    expect(disposals).toBe(1);
  });
});
