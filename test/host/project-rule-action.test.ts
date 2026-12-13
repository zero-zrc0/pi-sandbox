import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, unlinkSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CallState } from "#approve-chain/contracts";
import type { ChainCallFacts } from "#approve-chain/nodes/policy/evaluation/facts";
import { buildExactMatch, matchExactAction } from "#approve-chain/services/policy/project-rules/match";
import type { StoredProjectRule } from "#approve-chain/services/policy/project-rules/types";
import { validateProjectRulesFile } from "#approve-chain/services/policy/project-rules/schema";
import { captureProjectRuleAction, captureProjectRuleTools } from "../../src/host/project-rules/action";

const tool = {
  name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } },
    [Symbol.for("TypeBox.Kind")]: "Object" }, exposure: "direct",
  sourceInfo: { path: "builtin:read", source: "builtin", scope: "user", origin: "top-level" },
} as ReturnType<ExtensionAPI["getAllTools"]>[number];
const call = { toolCallId: "call-1", toolName: "read", arguments: { path: "file.txt" } } as unknown as CallState;
const facts: ChainCallFacts = { toolCallId: "call-1", toolName: "read", units: [
  { unitId: "call-1:0", toolName: "read", access: [{ kind: "read", path: "file.txt" }] },
] };
const execution = { platform: "darwin", sandbox: { enabled: true, backend: "seatbelt", configuration: {} } };

describe("project rule action capture", () => {
  it("freezes registrations at batch capture and rejects ambiguous names", () => {
    const mutable = { ...tool, sourceInfo: { ...tool.sourceInfo }, parameters: { type: "object", properties: {} } };
    const captured = captureProjectRuleTools([mutable]);
    mutable.sourceInfo.path = "changed";
    expect(captured.get("read")?.sourceInfo.path).toBe("builtin:read");
    expect(captureProjectRuleTools([tool, tool]).has("read")).toBe(false);
  });
  it("captures the registered TypeBox definition and every access without inventing a revision", () => {
    const action = captureProjectRuleAction({ call, facts, tool, cwd: "/project", selectedFilePath: "/project/file.txt", execution });
    expect(action?.tool).toEqual({ name: "read", origin: expect.stringContaining("builtin:read") });
    expect(action?.definition).toMatchObject({ description: "Read a file", parameters: { properties: { path: { type: "string" } } } });
    expect(action?.scopes).toEqual([{ id: "call-1:0:0", surface: "path", target: "file.txt", access: "read" }]);
    expect(Object.isFrozen(action?.definition)).toBe(true);
    const identity = { rootPath: "/project", displayName: "project", slug: "project" };
    expect(validateProjectRulesFile({ schemaVersion: 1, revision: 1, identity, tombstones: [], rules: [{
      id: "rule-0123456789abcdef01234567", effect: "allow", status: "active", match: buildExactMatch(action!),
      provenance: { sessionId: "session", sourceEntryId: "entry", quote: "always allow", actor: "user" },
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    }] }, identity).ok).toBe(true);
  });

  it("does not match when the registered definition, source or execution configuration changes", () => {
    const capture = (registered = tool, context = execution) => captureProjectRuleAction({ call, facts, tool: registered, cwd: "/project", selectedFilePath: "/project/file.txt", execution: context })!;
    const first = capture();
    const rule = { status: "active", match: buildExactMatch(first)! } as StoredProjectRule;
    expect(matchExactAction(rule, capture()).kind).toBe("match");
    expect(matchExactAction(rule, capture({ ...tool, description: "Write a file" })).kind).toBe("definition-changed");
    expect(matchExactAction(rule, capture({ ...tool, sourceInfo: { ...tool.sourceInfo, path: "builtin:other" } })).kind).toBe("no-match");
    expect(matchExactAction(rule, capture(tool, { ...execution, platform: "linux" })).kind).toBe("environment-changed");
    const external = captureProjectRuleAction({ call, facts: { ...facts, units: [{ ...facts.units[0]!,
      access: [{ kind: "read", path: "file.txt", external: true }] }] }, tool, cwd: "/project", selectedFilePath: "/project/file.txt", execution })!;
    expect(matchExactAction(rule, external).kind).toBe("no-match");
  });

  it("captures changes to a registered tool's reach function", () => {
    const withReach = { ...tool, reachesTools: () => ({ tools: ["read"] }) } as unknown as typeof tool;
    const changedReach = { ...tool, reachesTools: () => ({ tools: ["write"] }) } as unknown as typeof tool;
    const originalTool = captureProjectRuleTools([withReach]).get("read")!;
    const changedTool = captureProjectRuleTools([changedReach]).get("read")!;
    const first = captureProjectRuleAction({ call, facts, tool: originalTool, cwd: "/project", selectedFilePath: "/project/file.txt", execution })!;
    const second = captureProjectRuleAction({ call, facts, tool: changedTool, cwd: "/project", selectedFilePath: "/project/file.txt", execution })!;
    const rule = { status: "active", match: buildExactMatch(first)! } as StoredProjectRule;
    expect(matchExactAction(rule, second).kind).toBe("definition-changed");
  });

  it("pins a real symlink target and does not reuse a rule after retargeting", () => {
    const root = mkdtempSync(join(tmpdir(), "project-rule-target-"));
    try {
      const first = join(root, "first");
      const second = join(root, "second");
      const link = join(root, "link");
      mkdirSync(first); mkdirSync(second);
      writeFileSync(join(first, "file.txt"), "one");
      writeFileSync(join(second, "file.txt"), "two");
      symlinkSync(first, link, process.platform === "win32" ? "junction" : "dir");
      const requested = join(link, "file.txt");
      const selectedFilePath = realpathSync(requested);
      const realCall = { ...call, arguments: { path: requested } } as CallState;
      const realFacts: ChainCallFacts = { ...facts, units: [{ ...facts.units[0]!, access: [{ kind: "read", path: requested }] }] };
      const capture = (selected: string) => captureProjectRuleAction({ call: realCall, facts: realFacts, tool,
        cwd: root, execution, selectedFilePath: selected })!;
      const captured = capture(selectedFilePath);
      const rule = { status: "active", match: buildExactMatch(captured)! } as StoredProjectRule;
      unlinkSync(link);
      symlinkSync(second, link, process.platform === "win32" ? "junction" : "dir");
      // A policy decision in the captured batch still sees the pinned target.
      expect(matchExactAction(rule, capture(selectedFilePath)).kind).toBe("match");
      expect(matchExactAction(rule, capture(realpathSync(requested))).kind).toBe("no-match");
      const legacy = { ...rule, match: { ...rule.match, resolvedFileTarget: undefined } };
      expect(matchExactAction(legacy, capture(realpathSync(requested))).kind).toBe("no-match");
      expect(captureProjectRuleAction({ call: realCall, facts: realFacts, tool, cwd: root, execution })).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("requires the captured target for a file tool registered by a local extension", () => {
    const localTool = { ...tool, sourceInfo: { ...tool.sourceInfo, source: "local" } };
    expect(captureProjectRuleAction({ call, facts, tool: localTool, cwd: "/project", execution })).toBeUndefined();
    expect(captureProjectRuleAction({ call, facts, tool: localTool, cwd: "/project", execution,
      selectedFilePath: "/project/file.txt" })?.resolvedFileTarget).toBe("/project/file.txt");
  });

  it("captures every proven shell target and refuses unknown shell effects", () => {
    const shellTool = { ...tool, name: "bash" };
    const shellCall = { ...call, toolName: "bash", arguments: { command: "cat a b" } } as CallState;
    const shellFacts: ChainCallFacts = { toolCallId: "call-1", toolName: "bash", units: [
      { unitId: "u", toolName: "bash", access: [{ kind: "read" }] },
    ] };
    const selectedShellTarget = JSON.stringify([["/project/a", "/real/a", "read"], ["/project/b", "/real/b", "read"]]);
    const captured = captureProjectRuleAction({ call: shellCall, facts: shellFacts, tool: shellTool,
      cwd: "/project", execution, selectedShellTarget });
    expect(captured?.scopes.map(scope => scope.target)).toEqual(["/project/a", "/project/b"]);
    expect(captureProjectRuleAction({ call: shellCall, facts: { ...shellFacts, units: [{ ...shellFacts.units[0]!,
      access: [{ kind: "unknown" }] }] }, tool: shellTool, cwd: "/project", execution, selectedShellTarget })).toBeUndefined();
  });

  it("rejects missing registrations, mismatched calls, hard denies and empty access facts", () => {
    expect(captureProjectRuleAction({ call, facts, tool: undefined, cwd: "/project", selectedFilePath: "/project/file.txt", execution })).toBeUndefined();
    expect(captureProjectRuleAction({ call, facts: { ...facts, toolCallId: "other" }, tool, cwd: "/project", selectedFilePath: "/project/file.txt", execution })).toBeUndefined();
    expect(captureProjectRuleAction({ call, facts, tool, cwd: "/project", selectedFilePath: "/project/file.txt", execution, hardDeny: true })).toBeUndefined();
    expect(captureProjectRuleAction({ call, facts: { ...facts, units: [{ ...facts.units[0]!, access: [] }] }, tool, cwd: "/project", selectedFilePath: "/project/file.txt", execution })).toBeUndefined();
  });
});
