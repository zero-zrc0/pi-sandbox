import { describe, expect, it } from "vitest";

import { describeEffectiveNodes } from "#approve-chain/nodes/effective-nodes";

describe("effective approval nodes", () => {
  it("keeps builtin positions and sorts user nodes by priority, source, and declaration order", () => {
    const result = describeEffectiveNodes([
      { id: "builtin/powershell", enabled: true },
      { id: "global-late", path: "/global-late.mjs", priority: 5 },
      { id: "global-first", path: "/global-first.mjs", priority: 2 },
      { id: "global-second", path: "/global-second.mjs", priority: 2 },
    ], [
      { id: "project-first", path: "/project-first.mjs", priority: 2 },
      { id: "project-mid", path: "/project-mid.mjs", priority: 3 },
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.configuration.nodes.map((node) => node.id)).toEqual([
      "builtin/structure-analysis",
      "builtin/identity",
      "builtin/powershell",
      "builtin/policy",
      "global-first",
      "global-second",
      "project-first",
      "project-mid",
      "global-late",
      "builtin/llm-approver",
      "builtin/classifier-approver",
    ]);
    expect(result.configuration.nodes.find((node) => node.id === "builtin/classifier-approver")?.enabled)
      .toBe(false);
  });

  it("keeps global nodes when a project node shadows the same id", () => {
    const result = describeEffectiveNodes(
      [{ id: "shared", path: "/global.mjs" }],
      [{ id: "shared", path: "/project.mjs" }],
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.configuration.warnings).toEqual([
      { code: "project-node-shadowed", id: "shared" },
    ]);
    expect(result.configuration.nodes.find((node) => node.id === "shared"))
      .toMatchObject({ source: "global", path: "/global.mjs" });
  });

  it.each([
    [[{ id: "builtin/unknown", enabled: true }], [], "unknown-builtin-node"],
    [[{ id: "node", path: "/a.mjs" }, { id: "node", path: "/b.mjs" }], [], "duplicate-node-id"],
    [[], [{ id: "builtin/powershell", enabled: true }], "project-builtin-forbidden"],
    [[{ id: "node", path: 7 }], [], "invalid-user-node"],
    [[{ id: "node", path: "/node.mjs", options: { text: "x".repeat(64 * 1024) } }], [], "invalid-user-node"],
    [[{ id: "node", path: "/node.mjs", options: { value: 1n } }], [], "invalid-config"],
  ] as const)("rejects unsupported node declarations with %s", (globalNodes, projectNodes, reason) => {
    expect(describeEffectiveNodes(globalNodes as never, projectNodes as never)).toEqual({
      ok: false,
      reason,
    });
  });

  it("rejects the removed builtin ids without an alias", () => {
    for (const id of ["builtin/decision", "builtin/decision-approver", "builtin/session-review"]) {
      expect(describeEffectiveNodes([{ id, enabled: true }])).toEqual({
        ok: false,
        reason: "unknown-builtin-node",
      });
    }
  });

  it("rejects a kind key on any node declaration", () => {
    expect(describeEffectiveNodes(
      [{ id: "node", path: "/node.mjs", kind: "grant" } as never],
    )).toEqual({ ok: false, reason: "invalid-user-node" });
    expect(describeEffectiveNodes(
      [{ id: "builtin/policy", enabled: true, kind: "base" } as never],
    )).toEqual({ ok: false, reason: "builtin-immutable" });
  });

  it("freezes a defensive copy of node options", () => {
    const options = { nested: { key: "value" } };
    const result = describeEffectiveNodes([{ id: "node", path: "/node.mjs", options }]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const node = result.configuration.nodes.find((candidate) => candidate.id === "node");
    expect(node?.options).not.toBe(options);
    expect(Object.isFrozen(node?.options)).toBe(true);
    expect(Object.isFrozen(node?.options?.nested)).toBe(true);
    expect(Object.isFrozen(options)).toBe(false);
  });

  it("keeps the existing digest for the same effective node data", () => {
    const result = describeEffectiveNodes([{ id: "node", path: "/node.mjs" }]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.configuration.digest)
      .toBe("230539f98da80f77efb750a2dc7464b789bbc4252b75fcb9681fa2d3843afd3e");
  });

  it("propagates a custom node description into the effective node", () => {
    const result = describeEffectiveNodes([
      { id: "node", path: "/node.mjs", description: "Blocks file writes outside the workspace." },
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.configuration.nodes.find((node) => node.id === "node")?.description)
      .toBe("Blocks file writes outside the workspace.");
  });

  it("omits the description field when none is declared", () => {
    const result = describeEffectiveNodes([{ id: "node", path: "/node.mjs" }]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.configuration.nodes.find((node) => node.id === "node")).not.toHaveProperty("description");
  });

  it("rejects a non-string node description", () => {
    expect(describeEffectiveNodes(
      [{ id: "node", path: "/node.mjs", description: 7 } as never],
      [],
    )).toEqual({ ok: false, reason: "invalid-user-node" });
  });
});


