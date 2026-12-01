/**
 * Judgment-input compilation (specs/host-integration.md §5).
 *
 * The compiler shapes one effective configuration and the current agent's merged
 * policy into the immutable input a publication hands to every later step. The
 * fixtures are whole configuration documents and node lists; expectations are
 * the worked examples of the spec, so a field the compiler invents or drops
 * shows up as a failure rather than as a silent default.
 */
import { describe, expect, it } from "vitest";
import type { ApprovalChainConfig } from "#config/schema";
import type { EffectiveNode } from "#approve-core/effective-nodes";
import type { PolicyLoaderView } from "#config/policy-loader";
import type { Rule } from "#approve-core/policy/rule";
import { compileJudgmentInputs } from "#config/judgment-inputs";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ASK_RULE: Rule = Object.freeze({
  surface: "*",
  pattern: "*",
  action: "ask",
  origin: "builtin",
  layer: "default",
});

const DENY_RULE: Rule = Object.freeze({
  surface: "bash",
  pattern: "rm -rf *",
  action: "deny",
  origin: "project",
  layer: "config",
});

function configuration(overrides: Record<string, unknown> = {}): ApprovalChainConfig {
  return {
    mode: "default",
    piInfrastructureReadPaths: ["/opt/pi"],
    commandEffects: { git: { reads: ["."] } },
    execution: { filesystem: { grants: [{ path: "${workspace}/build", effect: "write" }] } },
    experimental: { sandboxEnabled: true },
    policy: { shell: { analysis: { maxUnits: 7 }, defaultPolicy: "ask" } },
    ...overrides,
  } as unknown as ApprovalChainConfig;
}

function node(overrides: Partial<EffectiveNode> & Pick<EffectiveNode, "id">): EffectiveNode {
  return {
    source: "builtin",
    position: "front",
    enabled: true,
    priority: null,
    handlerKind: null,
    ...overrides,
  };
}

const NODES: readonly EffectiveNode[] = Object.freeze([
  node({ id: "builtin/powershell", enabled: true }),
  node({ id: "builtin/external-command", enabled: false }),
  node({ id: "builtin/decision" }),
  node({
    id: "user/grant-node",
    source: "global",
    position: "user",
    priority: 3,
    handlerKind: "grant",
    path: "/plugins/grant.js",
  }),
  node({
    id: "user/restriction-node",
    source: "project",
    position: "user",
    priority: 1,
    handlerKind: "restriction",
    path: "/plugins/restriction.js",
  }),
  node({ id: "builtin/llm-approver", position: "post" }),
]);

function policy(mcpServerNames: readonly string[] = ["github", "fs"]): PolicyLoaderView {
  return {
    scopes: {},
    mcpServerNames,
    stamp: "policy-stamp",
    paths: {} as PolicyLoaderView["paths"],
    messages: [],
  };
}

function compile(overrides: {
  configuration?: ApprovalChainConfig;
  nodes?: readonly EffectiveNode[];
  rules?: readonly Rule[];
  agent?: string;
} = {}) {
  const asked: { policy: PolicyLoaderView; agent?: string }[] = [];
  const rules = overrides.rules ?? [DENY_RULE];
  const inputs = compileJudgmentInputs({
    configuration: overrides.configuration ?? configuration(),
    effectiveNodes: overrides.nodes ?? NODES,
    policy: policy(),
    ruleSource: {
      configSnapshot: (view, agent) => {
        asked.push(agent === undefined ? { policy: view } : { policy: view, agent });
        return { rules, defaultRule: ASK_RULE };
      },
    },
    ...(overrides.agent === undefined ? {} : { agent: overrides.agent }),
  });
  return { inputs, asked };
}

// ---------------------------------------------------------------------------
// Rules and policy
// ---------------------------------------------------------------------------

describe("compileJudgmentInputs", () => {
  it("keeps the synthesized rules for the current agent", () => {
    const { inputs, asked } = compile({ agent: "reviewer" });

    expect(inputs.rules).toEqual([DENY_RULE]);
    expect(inputs.defaultRule).toBe(ASK_RULE);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.agent).toBe("reviewer");
  });

  it("carries the declared command effects in their project scope", () => {
    expect(compile().inputs.commandEffects).toEqual({ project: { git: { reads: ["."] } } });
  });

  it("defaults the command effects to an empty project scope", () => {
    const { inputs } = compile({ configuration: configuration({ commandEffects: undefined }) });
    expect(inputs.commandEffects).toEqual({ project: {} });
  });

  it("carries the shell analysis limits, the shell policy and the execution filesystem", () => {
    const { inputs } = compile();
    expect(inputs.shellAnalysis).toEqual({ maxUnits: 7 });
    expect(inputs.shellPolicy).toEqual({ analysis: { maxUnits: 7 }, defaultPolicy: "ask" });
    expect(inputs.executionFilesystem).toEqual({
      grants: [{ path: "${workspace}/build", effect: "write" }],
    });
  });

  it("defaults the infrastructure read paths to an empty list", () => {
    const { inputs } = compile({ configuration: configuration({ piInfrastructureReadPaths: undefined }) });
    expect(inputs.piInfrastructureReadPaths).toEqual([]);
  });

  it("carries the MCP server names for target normalization", () => {
    expect(compile().inputs.mcpServerNames).toEqual(["github", "fs"]);
  });

  it("carries the sandbox switch of the candidate", () => {
    expect(compile().inputs.sandboxEnabled).toBe(true);
    const off = compile({
      configuration: configuration({ experimental: { sandboxEnabled: false } }),
    });
    expect(off.inputs.sandboxEnabled).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Nodes
  // -------------------------------------------------------------------------

  it("lists only the enabled shell nodes", () => {
    expect(compile().inputs.enabledShellNodes).toEqual(["builtin/powershell"]);
  });

  it("binds each loaded user node to its declared link kind", () => {
    expect([...compile().inputs.userNodeKinds]).toEqual([
      ["user/grant-node", "grant"],
      ["user/restriction-node", "restriction"],
    ]);
  });

  it("leaves built-in nodes out of the user node kinds", () => {
    const { inputs } = compile({ nodes: [node({ id: "builtin/decision" })] });
    expect(inputs.userNodeKinds.size).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Immutability
  // -------------------------------------------------------------------------

  it("freezes the value and its lists", () => {
    const { inputs } = compile();
    expect(Object.isFrozen(inputs)).toBe(true);
    expect(Object.isFrozen(inputs.rules)).toBe(true);
    expect(Object.isFrozen(inputs.piInfrastructureReadPaths)).toBe(true);
    expect(Object.isFrozen(inputs.enabledShellNodes)).toBe(true);
    expect(Object.isFrozen(inputs.mcpServerNames)).toBe(true);
  });

  it("does not alias the configuration list it copied from", () => {
    const paths = ["/one", "/two"];
    const { inputs } = compile({
      configuration: configuration({ piInfrastructureReadPaths: paths }),
    });
    paths.push("/three");
    expect(inputs.piInfrastructureReadPaths).toEqual(["/one", "/two"]);
  });
});
