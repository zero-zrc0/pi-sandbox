import { describe, expect, it } from "vitest";
import { ApprovalNode } from "../src/sdk/index";
import { createStructureAnalysisNode } from "#approve-chain/nodes/analysis";

describe("approval node SDK", () => {
  it("exposes a base class for user approval nodes", () => {
    class UserNode extends ApprovalNode {
      evaluate() { return { decisions: [] }; }
    }
    const node = new UserNode({ id: "user:example" });
    expect(node.id).toBe("user:example");
    expect(node.evaluate()).toEqual({ decisions: [] });
  });

  it("uses the same base class for built-in nodes", () => {
    expect(createStructureAnalysisNode()).toBeInstanceOf(ApprovalNode);
  });
});
