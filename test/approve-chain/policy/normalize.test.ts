import { describe, expect, it } from "vitest";
import {
  MAX_SCOPE_RULES,
  matchesPiMcpToolName,
} from "#approve-chain/services/policy/normalize";
import type { RuleOrigin } from "#approve-chain/services/policy/rule";
import { synthesizePolicy } from "#approve-chain/services/policy/synthesize";

function synthesizeScope(permission: unknown, origin: RuleOrigin) {
  return synthesizePolicy({ scopes: { [origin]: { permission } } });
}

describe("surface values", () => {
  it("turns a string catch-all into a * pattern", () => {
    const { rules } = synthesizeScope({ bash: "allow" }, "global");
    expect(rules).toEqual([
      { surface: "bash", pattern: "*", action: "allow", origin: "global", layer: "config" },
    ]);
  });

  it("keeps pattern order and denial reasons", () => {
    const { rules } = synthesizeScope({
      bash: {
        "git *": "allow",
        "git push *": { action: "deny", reason: "no pushes" },
      },
    }, "project");
    expect(rules.map((rule) => [rule.pattern, rule.action])).toEqual([
      ["git *", "allow"],
      ["git push *", "deny"],
    ]);
    expect(rules[1].reason).toBe("no pushes");
    expect(rules[1].origin).toBe("project");
  });

  it("skips invalid actions and values but keeps legal entries", () => {
    const { rules } = synthesizeScope({
      bash: { a: "yes", b: "deny", c: 3, d: { action: "ask" } },
      tool: 5,
      "": "allow",
    }, "global");
    expect(rules.map((rule) => [rule.surface, rule.pattern, rule.action])).toEqual([
      ["bash", "b", "deny"],
    ]);
  });

  it("produces no rules for empty pattern maps or explicit undefined", () => {
    expect(synthesizeScope({ bash: {}, tool: undefined }, "global").rules).toEqual([]);
  });

  it("does not turn the universal key into a regular rule", () => {
    const normalized = synthesizeScope({ "*": "allow", bash: "ask" }, "global");
    expect(normalized.defaultRule).toMatchObject({ action: "allow" });
    expect(normalized.rules.map((rule) => rule.surface)).toEqual(["bash"]);
  });

  it("reads a universal default from the * pattern of an object value", () => {
    expect(synthesizeScope({ "*": { "*": "deny" } }, "global").defaultRule)
      .toMatchObject({ action: "deny" });
  });
});

describe("bare path family expansion", () => {
  it("normalizes read and write aliases to the directional path surfaces", () => {
    const canonical = synthesizeScope({
      path_read: { "/etc/*": "deny" },
      path_write: "allow",
    }, "global");
    const aliases = synthesizeScope({
      read: { "/etc/*": "deny" },
      write: "allow",
    }, "global");
    expect(aliases).toEqual(canonical);
    expect(aliases.rules.every((rule) => rule.surface !== "read" && rule.surface !== "write")).toBe(true);
  });

  it("lets explicit directional path rules override matching read aliases", () => {
    const { rules } = synthesizeScope({
      read: { "/tmp/*": "allow", "/etc/*": "allow" },
      path_read: { "/etc/*": "deny" },
    }, "global");
    expect(rules.map((rule) => [rule.surface, rule.pattern, rule.action])).toEqual([
      ["path_read", "/tmp/*", "allow"],
      ["path_read", "/etc/*", "deny"],
    ]);
  });

  it("expands into read and write surfaces with sugar before explicit patterns", () => {
    const { rules } = synthesizeScope({
      path: { "*.log": "allow" },
      path_read: { "/etc/*": "deny" },
    }, "global");
    expect(rules.filter((rule) => rule.surface === "path_read").map((rule) => rule.pattern))
      .toEqual(["*.log", "/etc/*"]);
    expect(rules.filter((rule) => rule.surface === "path_write").map((rule) => rule.pattern))
      .toEqual(["*.log"]);
    expect(rules.some((rule) => rule.surface === "path")).toBe(false);
  });

  it("keeps only the explicit position for a pattern defined in that direction", () => {
    const { rules } = synthesizeScope({
      path: { "*": "allow" },
      path_read: { "*": "deny" },
    }, "global");
    expect(rules.map((rule) => [rule.surface, rule.pattern, rule.action])).toEqual([
      ["path_read", "*", "deny"],
      ["path_write", "*", "allow"],
    ]);
  });

  it("orders sugar first regardless of the key order in the file", () => {
    const { rules } = synthesizeScope({
      path_read: { "/etc/*": "deny" },
      path: { "*.log": "allow" },
    }, "global");
    expect(rules.filter((rule) => rule.surface === "path_read").map((rule) => rule.pattern))
      .toEqual(["*.log", "/etc/*"]);
  });

  it("expands the external_directory family the same way", () => {
    const { rules } = synthesizeScope({
      external_directory: "deny",
      external_directory_write: { "/tmp/*": "allow" },
    }, "global");
    expect(rules.map((rule) => [rule.surface, rule.pattern, rule.action])).toEqual([
      ["external_directory_read", "*", "deny"],
      ["external_directory_write", "*", "deny"],
      ["external_directory_write", "/tmp/*", "allow"],
    ]);
  });
});

describe("Pi MCP compatibility copies", () => {
  it("copies a catch-all surface that matches a full Pi MCP name to the mcp surface", () => {
    const { rules } = synthesizeScope({
      "mcp__github__*": "allow",
      bash: "ask",
    }, "global");
    expect(rules.map((rule) => [rule.surface, rule.pattern])).toEqual([
      ["mcp__github__*", "*"],
      ["bash", "*"],
      ["mcp", "mcp__github__*"],
    ]);
  });

  it("does not copy non-catch-all or non-Pi-MCP keys", () => {
    expect(synthesizeScope({
      "mcp__github__*": { "x": "allow" },
      "git*": "allow",
    }, "global").rules.some((rule) => rule.surface === "mcp")).toBe(false);
  });

  it("recognizes broad wildcards that can still match a Pi MCP name", () => {
    expect(matchesPiMcpToolName("mcp__*")).toBe(true);
    expect(matchesPiMcpToolName("mcp*")).toBe(true);
    expect(matchesPiMcpToolName("mcp__github__*")).toBe(true);
    expect(matchesPiMcpToolName("mcp")).toBe(false);
    expect(matchesPiMcpToolName("foo*")).toBe(false);
  });
});

describe("resource bound", () => {
  it("stops at the scope rule limit", () => {
    const patterns: Record<string, "allow"> = {};
    for (let index = 0; index < MAX_SCOPE_RULES + 10; index += 1) {
      patterns[`cmd-${index}`] = "allow";
    }
    const normalized = synthesizeScope({ bash: patterns }, "global");
    expect(normalized.rules).toHaveLength(MAX_SCOPE_RULES);
  });
});
