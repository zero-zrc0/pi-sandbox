/**
 * The built-in chain links, one at a time, through `runChain`.
 *
 * The default chain is mode-base + explicit-rules (restrict/grant) +
 * danger-intent + sensitive-paths; the fallback link is gone. An unproven
 * effect in `default` mode is now `pass` (the policy node owns the
 * incomplete-parse ask), a danger the table classifies as `ask` is raised as
 * an `escalate`, and a host-execution request is an `escalate` (or a deny for
 * an unproven Default-tier request).
 */
import { describe, expect, it } from "vitest";
import type { ReasonCode } from "#approve-chain/contracts/decision-reasons";
import type { ToolElevationRequest } from "#approve-chain/contracts/elevation";
import type { ApprovalContext, ChainCallFacts, ChainUnitFacts } from "#approve-chain/nodes/policy/evaluation/facts";
import {
  denyVerdict,
  escalateVerdict,
  NO_VERDICT,
  type Verdict,
} from "#approve-chain/nodes/policy/evaluation/verdict";
import { runChain } from "#approve-chain/nodes/policy/evaluation/run";
import { createDefaultChainHandlers } from "#approve-chain/nodes/policy/evaluation/defaults";
import { createModeBaseHandler } from "#approve-chain/nodes/policy/evaluation/handlers/mode-base";
import type { Handler } from "#approve-chain/nodes/policy/evaluation/run";

const reason = (detail: string, code: ReasonCode = "UNKNOWN_DENIED") => ({ code, detail });

function unit(overrides: Partial<ChainUnitFacts> = {}): ChainUnitFacts {
  return { unitId: "call-1:u0", toolName: "bash", access: [], ...overrides };
}

function call(units: readonly ChainUnitFacts[], toolName = "bash"): ChainCallFacts {
  return { toolCallId: "call-1", toolName, units };
}

async function decide(
  target: ChainUnitFacts,
  options: {
    readonly mode?: ApprovalContext["mode"];
    readonly channel?: ApprovalContext["channel"];
    readonly callToolName?: string;
    readonly hostExecutionRequest?: ToolElevationRequest;
    readonly accumulated?: Verdict;
    readonly handlers?: readonly Handler[];
  } = {},
): Promise<Verdict> {
  const targetCall = call([target], options.callToolName ?? "bash");
  const outcome = await runChain(options.handlers ?? createDefaultChainHandlers(), {
    call: options.hostExecutionRequest === undefined
      ? targetCall
      : { ...targetCall, hostExecutionRequest: options.hostExecutionRequest },
    unit: target,
    mode: options.mode ?? "default",
    channel: options.channel ?? "normal",
    accumulated: options.accumulated ?? NO_VERDICT,
  });
  expect(outcome.fault).toBeUndefined();
  return outcome.verdict;
}

describe("mode-base", () => {
  it("requires a reviewer for a one-time Host elevation request", async () => {
    const verdict = await decide(unit({ access: [{ kind: "write", path: "notes.txt" }] }), {
      mode: "read-only",
      hostExecutionRequest: { reason: "save notes", elevation: { tier: "host" } },
    });
    expect(verdict.state).toBe("escalate");
    expect(verdict.reason).toMatchObject({ code: "MODE_ELEVATION_DENIED" });
  });

  it("escalates a Default-tier request whose effects are proven local", async () => {
    const verdict = await decide(unit({ access: [{ kind: "read" }] }), {
      hostExecutionRequest: { reason: "run a read", elevation: { tier: "default" } },
    });
    expect(verdict.state).toBe("escalate");
    expect(verdict.reason).toMatchObject({ code: "MODE_ELEVATION_DENIED" });
  });

  it("still denies an unproven Default request that widens the sandbox", async () => {
    const verdict = await decide(unit({ access: [{ kind: "unknown" }] }), {
      hostExecutionRequest: { reason: "bypass", elevation: { tier: "default" } },
    });
    expect(verdict.state).toBe("deny");
    expect(verdict.reason).toMatchObject({ code: "MODE_ELEVATION_DENIED" });
  });

  it.each([
    ["network", [{ kind: "network" }]],
    ["review shape", [{ kind: "write" }, { kind: "review" }]],
    ["external write", [{ kind: "write", external: true }]],
    ["external delete", [{ kind: "write", externalDelete: true }]],
  ] as const)("denies a Default request with an unsafe or external %s", async (_label, access) => {
    const verdict = await decide(unit({ access: [...access] }), {
      hostExecutionRequest: { reason: "bypass", elevation: { tier: "default" } },
    });
    expect(verdict.state).toBe("deny");
    expect(verdict.reason).toMatchObject({ code: "MODE_ELEVATION_DENIED" });
  });

  it("keeps a Host request reviewable in every mode", async () => {
    for (const mode of ["default", "auto-review", "read-only", "full-access"] as const) {
      const verdict = await decide(unit({ access: [{ kind: "write" }] }), {
        mode,
        hostExecutionRequest: { reason: "bypass", elevation: { tier: "host" } },
      });
      expect(verdict.state).toBe("escalate");
      expect(verdict.reason).toMatchObject({ code: "MODE_ELEVATION_DENIED" });
    }
  });

  it("keeps an unproven Host request reviewable instead of denying it", async () => {
    const verdict = await decide(unit({ access: [{ kind: "unknown" }] }), {
      hostExecutionRequest: { reason: "run an unparseable command", elevation: { tier: "host" } },
    });
    expect(verdict.state).toBe("escalate");
    expect(verdict.reason).toMatchObject({ code: "MODE_ELEVATION_DENIED" });
  });

  it("allows a child call of a parent call", async () => {
    const child = unit({ access: [{ kind: "write" }] });
    const outcome = await runChain(createDefaultChainHandlers(), {
      call: { ...call([child]), parentToolCallId: "call-0" },
      unit: child,
      mode: "read-only",
      channel: "normal",
      accumulated: NO_VERDICT,
    });
    expect(outcome.fault).toBeUndefined();
    expect(outcome.verdict.state).toBe("allow");
  });

  it("allows a proven local read in every non-read-only mode", async () => {
    const target = unit({ access: [{ kind: "read" }] });
    for (const mode of ["default", "auto-review", "full-access"] as const) {
      const verdict = await decide(target, { mode });
      expect(verdict.state).toBe("allow");
      expect(verdict.reason).toBeUndefined();
    }
  });

  it("allows a proven local write in default", async () => {
    const verdict = await decide(unit({ access: [{ kind: "write" }] }));
    expect(verdict).toMatchObject({ state: "allow", source: "builtin/mode-base" });
    expect(verdict.reason).toBeUndefined();
  });

  it("denies a proven write in read-only", async () => {
    const verdict = await decide(unit({ access: [{ kind: "write" }] }), { mode: "read-only" });
    expect(verdict.state).toBe("deny");
    expect(verdict.reason).toMatchObject({ code: "MODE_READ_ONLY_DENIED" });
  });

  it("denies network in read-only", async () => {
    const verdict = await decide(unit({ access: [{ kind: "network" }] }), { mode: "read-only" });
    expect(verdict.reason).toMatchObject({ code: "MODE_READ_ONLY_DENIED" });
  });

  it("asks for unknown effects in read-only but passes them in default", async () => {
    const readOnly = await decide(unit({ access: [] }), { mode: "read-only" });
    expect(readOnly.state).toBe("ask");
    expect(readOnly.reason).toMatchObject({ code: "MODE_READ_ONLY_DENIED" });
    // The policy node owns the incomplete-parse ask; mode-base no longer
    // guesses the same facts a second time.
    const pass = await decide(unit({ access: [] }));
    expect(pass.state).toBe("unknown");
  });

  it("asks for strict approval on a proven local effect", async () => {
    const verdict = await decide(unit({ access: [{ kind: "read" }] }), {
      handlers: [createModeBaseHandler({ strictApproval: true })],
    });
    expect(verdict.state).toBe("ask");
    expect(verdict.reason).toMatchObject({ code: "MODE_ELEVATION_DENIED" });
  });

  it("escalates an external write in default", async () => {
    const verdict = await decide(unit({ access: [{ kind: "write", external: true }] }));
    expect(verdict.state).toBe("escalate");
    expect(verdict.reason).toMatchObject({ code: "MODE_ELEVATION_DENIED" });
  });

  it("escalates an external delete in auto-review", async () => {
    const verdict = await decide(unit({ access: [{ kind: "write", externalDelete: true }] }), {
      mode: "auto-review",
    });
    expect(verdict.state).toBe("escalate");
  });

  it("asks (not escalates) for network in default", async () => {
    const verdict = await decide(unit({ access: [{ kind: "network" }] }));
    expect(verdict.state).toBe("ask");
    expect(verdict.reason).toMatchObject({ code: "MODE_ELEVATION_DENIED" });
  });

  it("asks for a review-marked destructive shape", async () => {
    const verdict = await decide(unit({
      access: [{ kind: "write" }, { kind: "unknown" }, { kind: "review" }],
    }));
    expect(verdict.state).toBe("ask");
    expect(verdict.reason).toMatchObject({ code: "MODE_ELEVATION_DENIED" });
  });

  it("allows the session write grant for an external write tool call", async () => {
    // Without the session rule this external write would escalate; the
    // session grant branch resolves it inside the baseline.
    const verdict = await decide(unit({
      access: [{ kind: "write", external: true }],
      rule: { decision: "allow", origin: "session", pattern: "*" },
    }), { callToolName: "write" });
    expect(verdict.state).toBe("allow");
  });
});

describe("explicit-rules", () => {
  it("denies on a matching deny rule", async () => {
    const verdict = await decide(unit({
      rule: { decision: "deny", pattern: "git push*", origin: "global" },
    }));
    expect(verdict.state).toBe("deny");
    expect(verdict.reason).toMatchObject({ code: "RULE_DENIED" });
    expect(verdict.source).toBe("builtin/explicit-rules-restrict");
  });

  it("asks on a matching ask rule", async () => {
    const verdict = await decide(unit({
      rule: { decision: "ask", pattern: "npm publish*", origin: "project" },
    }));
    expect(verdict.state).toBe("ask");
    expect(verdict.reason).toMatchObject({ code: "RULE_DENIED" });
  });

  it("grants on a matching allow rule", async () => {
    const verdict = await decide(unit({
      access: [{ kind: "unknown" }],
      rule: { decision: "allow", pattern: "npm run build*", origin: "global" },
    }));
    expect(verdict.state).toBe("allow");
    expect(verdict.reason).toBeUndefined();
    expect(verdict.source).toBe("builtin/explicit-rules-grant");
  });

  it("keeps the mode baseline escalate when a grant matches", async () => {
    // A rule grant is not an escalation approval: the later allow never
    // resolves an escalate inside the chain.
    const verdict = await decide(unit({
      access: [{ kind: "write", external: true }],
      rule: { decision: "allow", pattern: "*", origin: "global" },
    }));
    expect(verdict.state).toBe("escalate");
    expect(verdict.source).toBe("builtin/mode-base");
  });
});

describe("danger-intent", () => {
  const hit = (action: "deny" | "ask", kind = "catastrophic-delete") => ({
    kind: kind as "catastrophic-delete",
    action,
    reason: "root",
    unitIds: ["call-1:u0"],
  });

  it("denies in full-access", async () => {
    const verdict = await decide(unit({ dangers: [hit("deny")] }), { mode: "full-access" });
    expect(verdict.state).toBe("deny");
    expect(verdict.reason).toMatchObject({ code: "DANGER_DENIED" });
  });

  it("short-circuits before a later allow", async () => {
    const late = { mustNotRun: false };
    const handlers = [
      ...createDefaultChainHandlers(),
      {
        id: "user/allow-all",
        priority: 200,
        evaluate: () => {
          late.mustNotRun = true;
          return { action: "allow" as const };
        },
      },
    ];
    const verdict = await decide(unit({ dangers: [hit("deny")] }), { mode: "full-access", handlers });
    expect(verdict.state).toBe("deny");
    expect(late.mustNotRun).toBe(false);
  });

  it("preserves a risk deny on the elevation channel", async () => {
    const verdict = await decide(unit({ dangers: [hit("deny")] }), { channel: "elevation" });
    expect(verdict.state).toBe("deny");
    expect(verdict.reason).toMatchObject({ code: "DANGER_DENIED" });
  });

  it("escalates a danger the table classifies as ask", async () => {
    const verdict = await decide(unit({ dangers: [hit("ask", "workspace-bulk-delete")] }));
    expect(verdict.state).toBe("escalate");
    expect(verdict.reason).toMatchObject({ code: "DANGER_DENIED" });
    expect(verdict.source).toBe("builtin/danger-intent");
  });
});

describe("sensitive-paths", () => {
  it("denies a write to a protected target", async () => {
    const verdict = await decide(unit({
      access: [{ kind: "write" }],
      sensitive: [{ path: "/ws/.env", category: "dotenv", surface: "write" }],
    }), { mode: "full-access" });
    expect(verdict.state).toBe("deny");
    expect(verdict.reason).toMatchObject({ code: "SENSITIVE_PATH_DENIED" });
  });

  it("denies an upload from a protected target", async () => {
    const verdict = await decide(unit({
      access: [{ kind: "read" }],
      sensitive: [{ path: "/home/me/.ssh/id_rsa", category: "ssh", surface: "upload" }],
    }));
    expect(verdict.state).toBe("deny");
  });

  it("only asks for a read of a protected target", async () => {
    const verdict = await decide(unit({
      access: [{ kind: "read" }],
      sensitive: [{ path: "/ws/.env", category: "dotenv", surface: "read" }],
    }));
    expect(verdict.state).toBe("ask");
    expect(verdict.reason).toMatchObject({ code: "SENSITIVE_PATH_DENIED" });
  });
});

describe("chain shape", () => {
  it("is mode-base, the two rule links, danger-intent and sensitive-paths", () => {
    const ids = createDefaultChainHandlers().map((handler) => handler.id);
    expect(ids).toEqual([
      "builtin/mode-base",
      "builtin/explicit-rules-restrict",
      "builtin/explicit-rules-grant",
      "builtin/danger-intent",
      "builtin/sensitive-paths",
    ]);
  });

  it("keeps the documented priorities", () => {
    const priorities = Object.fromEntries(
      createDefaultChainHandlers().map((handler) => [handler.id, handler.priority]),
    );
    expect(priorities).toEqual({
      "builtin/mode-base": 0,
      "builtin/explicit-rules-restrict": 20,
      "builtin/explicit-rules-grant": 21,
      "builtin/danger-intent": 30,
      "builtin/sensitive-paths": 40,
    });
  });

  it("has no fallback link", () => {
    expect(createDefaultChainHandlers().some((handler) => handler.id.includes("fallback"))).toBe(false);
  });
});

describe("pre-composed accumulated verdicts", () => {
  it("respects a deny already reached before the chain runs", async () => {
    const verdict = await decide(unit({ access: [{ kind: "read" }] }), {
      accumulated: denyVerdict(reason("earlier"), "earlier"),
      handlers: createDefaultChainHandlers(),
    });
    // The chain never revives a deny; base's allow cannot lift it either.
    expect(verdict.state).toBe("deny");
    expect(verdict.source).toBe("earlier");
  });

  it("respects an escalation already reached before the chain runs", async () => {
    const verdict = await decide(unit({
      rule: { decision: "ask", pattern: "*", origin: "global" },
    }), { accumulated: escalateVerdict(reason("earlier"), "earlier") });
    // A later ask refines nothing: the escalation stands.
    expect(verdict.state).toBe("escalate");
    expect(verdict.source).toBe("earlier");
  });
});
