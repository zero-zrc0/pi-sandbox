import { describe, expect, it } from "vitest";
import {
  EXACT_ACTION_CONTRACT_VERSION,
  type ActionScope,
  type ExactAction,
  type ProjectIdentity,
  type RuleToolIdentity,
  type StoredProjectRule,
} from "#approve-chain/services/policy/project-rules/types";
import { buildExactMatch, matchExactAction, sameExactMatch } from "#approve-chain/services/policy/project-rules/match";

const identity: ProjectIdentity = { rootPath: "/work/project", displayName: "project", slug: "project" };
const tool: RuleToolIdentity = { name: "bash", origin: "builtin", definitionRevision: "7" };

function scope(id: string, surface: string, target: string, access: ActionScope["access"]): ActionScope {
  return { id, surface, target, access };
}

function action(overrides: Partial<ExactAction> = {}): ExactAction {
  return {
    requestId: "req-1",
    tool,
    definition: { revision: "def-1" },
    arguments: { command: "cat file.txt" },

    cwd: "/work/project",
    execution: { platform: "linux", sandbox: { enabled: true, backend: "env-1", configuration: {} } },
    scopes: [scope("s1", "bash", "cat file.txt", "other")],
    ...overrides,
  };
}

function ruleFor(target: ExactAction, overrides: Partial<StoredProjectRule> = {}): StoredProjectRule {
  const match = buildExactMatch(target)!;
  return {
    id: "rule-0123456789abcdef01234567",
    effect: "allow",
    status: "active",
    match,
    provenance: {
      sessionId: "session-1",
      sourceEntryId: "entry-1",
      quote: "always allow this",
      confidence: 0.95,
      judge: "judge-1",
      actor: "user-1",
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("exact action match construction", () => {
  it("sorts required scopes by surface, target and access without deduplicating equal triples", () => {
    const result = buildExactMatch(action({
      scopes: [
        scope("b", "bash", "b", "write"),
        scope("a", "bash", "a", "read"),
        scope("c", "bash", "a", "read"),
      ],
    }));
    expect(result?.requiredScopes).toEqual([
      { surface: "bash", target: "a", access: "read" },
      { surface: "bash", target: "a", access: "read" },
      { surface: "bash", target: "b", access: "write" },
    ]);
  });

  it("stamps the contract version and the tool identity", () => {
    const result = buildExactMatch(action());
    expect(result).toMatchObject({
      contractVersion: EXACT_ACTION_CONTRACT_VERSION,
      type: "exact_action",
      tool,
      definition: { revision: "def-1" },
      cwd: "/work/project",
      execution: { platform: "linux", sandbox: { enabled: true, backend: "env-1", configuration: {} } },
    });
  });

  it("canonicalizes the working directory with the injected function", () => {
    const result = buildExactMatch(action(), { canonicalizeCwd: (cwd) => `/real${cwd}` });
    expect(result?.cwd).toBe("/real/work/project");
  });

  it("rejects an action with a hard deny, no ask scope, or non-object arguments", () => {
    expect(buildExactMatch(action({ hardDeny: true }))).toBeUndefined();
    expect(buildExactMatch(action({ scopes: [] }))).toBeUndefined();
    expect(buildExactMatch(action({ arguments: "text" }))).toBeUndefined();
    expect(buildExactMatch(action({ arguments: [] }))).toBeUndefined();
    expect(buildExactMatch(action({ arguments: null }))).toBeUndefined();
  });

  it("rejects arguments that are sensitive or not learnable", () => {
    expect(buildExactMatch(action({ arguments: { apiToken: "value" } }))).toBeUndefined();
    expect(buildExactMatch(action({ arguments: { authorization: "Bearer abcdefghijklmnop" } }))).toBeUndefined();
  });

  it("rejects arguments that cannot be frozen as JSON", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(buildExactMatch(action({ arguments: cyclic }))).toBeUndefined();
    expect(buildExactMatch(action({ arguments: { when: () => 1 } }))).toBeUndefined();
  });

  it("compares the exact action semantics only", () => {
    const first = buildExactMatch(action());
    const second = buildExactMatch(action({ requestId: "req-2" }));
    expect(sameExactMatch(first!, second!)).toBe(true);
    const otherArguments = { command: "cat other.txt" };
    const variants = [
      buildExactMatch(action({ definition: { revision: "def-2" } }))!,
      buildExactMatch(action({ tool: { ...tool, definitionRevision: "8" } }))!,
      buildExactMatch(action({ arguments: otherArguments }))!,
      buildExactMatch(action({ cwd: "/work" }))!,
      buildExactMatch(action({ execution: { platform: "linux", sandbox: { enabled: true, backend: "env-2", configuration: {} } } }))!,
      buildExactMatch(action({ scopes: [scope("s1", "bash", "other", "other")] }))!,
    ];
    for (const variant of variants) expect(sameExactMatch(variant, first!)).toBe(false);
  });

});

describe("exact action rule matching", () => {
  it("compares the actual definition when the host supplies no content revision", () => {
    const target = action({ tool: { name: "bash", origin: "builtin" },
      definition: { description: "read files", parameters: { type: "object" } } });
    const rule = ruleFor(target);
    expect(matchExactAction(rule, target).kind).toBe("match");
    expect(matchExactAction(rule, { ...target, definition: { ...target.definition, description: "write files" } }).kind)
      .toBe("definition-changed");
  });
  it("returns the match and the covered scope IDs for a matching action", () => {
    const target = action({
      scopes: [
        scope("s1", "bash", "cat file.txt", "other"),
        scope("extra", "path", "/work/project/other.txt", "read"),
      ],
    });
    const rule = ruleFor(action());
    const result = matchExactAction(rule, target);
    expect(result).toMatchObject({ kind: "match" });
    if (result.kind !== "match") throw new Error("expected match");
    expect(result.match).toEqual(rule.match);
    expect(result.coveredScopeIds).toEqual(["s1"]);
  });

  it("covers every current scope with a required triple and leaves extra ask scopes independent", () => {
    const rule = ruleFor(action({ scopes: [scope("s1", "bash", "a", "read"), scope("s2", "bash", "b", "write")] }));
    const target = action({
      scopes: [scope("x1", "bash", "b", "write"), scope("x2", "path", "/a", "read"), scope("x3", "bash", "a", "read")],
    });
    const result = matchExactAction(rule, target);
    if (result.kind !== "match") throw new Error("expected match");
    expect(result.coveredScopeIds).toEqual(["x1", "x3"]);
  });

  it("treats a missing required scope as no match", () => {
    const rule = ruleFor(action({ scopes: [scope("s1", "bash", "a", "read"), scope("s2", "bash", "b", "write")] }));
    expect(matchExactAction(rule, action({ scopes: [scope("x1", "bash", "a", "read")] }))).toEqual({ kind: "no-match" });
  });

  it("passes transport fields through without comparing them", () => {
    const rule = ruleFor(action());
    expect(matchExactAction(rule, action({ requestId: "other-request" })).kind).toBe("match");
  });

  it("ignores rules that are not active or that carry a revocation", () => {
    const target = action();
    expect(matchExactAction(ruleFor(target, { status: "needs_review" }), target)).toEqual({ kind: "no-match" });
    expect(matchExactAction(ruleFor(target, { status: "revoked", revocation: { revokedAt: "2026-01-02T00:00:00.000Z", actor: "user-1" } }), target)).toEqual({ kind: "no-match" });
  });

  it("reports a changed tool definition before comparing the environment", () => {
    const rule = ruleFor(action());
    expect(matchExactAction(rule, action({ definition: { revision: "def-2" }, execution: { platform: "linux", sandbox: { enabled: true, backend: "env-2", configuration: {} } } }))).toEqual({ kind: "definition-changed" });
    expect(matchExactAction(rule, action({ execution: { platform: "linux", sandbox: { enabled: true, backend: "env-2", configuration: {} } } }))).toEqual({ kind: "environment-changed" });
  });

  it("does not reuse an allow after its platform, sandbox or public tool definition changes", () => {
    const target = action({ definition: { description: "read", parameters: { type: "object" } } });
    const rule = ruleFor(target);
    expect(matchExactAction(rule, { ...target, definition: { description: "write", parameters: { type: "object" } } }).kind).toBe("definition-changed");
    expect(matchExactAction(rule, { ...target, execution: { ...target.execution, platform: "win32" } }).kind).toBe("environment-changed");
    expect(matchExactAction(rule, { ...target, execution: { ...target.execution, sandbox: { ...target.execution.sandbox, configuration: { network: { mode: "none" } } } } }).kind).toBe("environment-changed");
  });

  it("treats a different tool identity, cwd or arguments as no match", () => {
    const rule = ruleFor(action());
    expect(matchExactAction(rule, action({ tool: { ...tool, definitionRevision: "8" } }))).toEqual({ kind: "no-match" });
    expect(matchExactAction(rule, action({ tool: { ...tool, origin: "sdk" } }))).toEqual({ kind: "no-match" });
    expect(matchExactAction(rule, action({ tool: { ...tool, name: "write" } }))).toEqual({ kind: "no-match" });
    expect(matchExactAction(rule, action({ cwd: "/work" }))).toEqual({ kind: "no-match" });
    expect(matchExactAction(rule, action({ arguments: { command: "rm file.txt" } }))).toEqual({ kind: "no-match" });
  });

  it("compares argument objects independently of key order, but preserves array order", () => {
    const target = action({ arguments: { command: "cat", options: { a: 1, b: 2 }, paths: ["x", "y"] } });
    const rule = ruleFor(target);
    expect(matchExactAction(rule, action({ arguments: { paths: ["x", "y"], options: { b: 2, a: 1 }, command: "cat" } })).kind).toBe("match");
    expect(matchExactAction(rule, action({ arguments: { paths: ["y", "x"], options: { b: 2, a: 1 }, command: "cat" } })).kind).toBe("no-match");
    const reordered = buildExactMatch(action({ arguments: { paths: ["x", "y"], options: { b: 2, a: 1 }, command: "cat" } }))!;
    expect(sameExactMatch(rule.match, reordered)).toBe(true);
    expect(sameExactMatch(rule.match, buildExactMatch(action({ arguments: { paths: ["y", "x"], options: { a: 1, b: 2 }, command: "cat" } }))!)).toBe(false);
  });

  it("does not apply a learned allow when the action has a hard deny", () => {
    const rule = ruleFor(action());
    expect(matchExactAction(rule, action({ hardDeny: true }))).toEqual({ kind: "no-match" });
  });

  it("rejects a stored rule whose saved arguments differ from the current call", () => {
    const rule = ruleFor(action());
    const tampered = { ...rule, match: { ...rule.match, arguments: { command: "rm -rf /" } } };
    expect(matchExactAction(tampered, action())).toEqual({ kind: "no-match" });
  });
});
