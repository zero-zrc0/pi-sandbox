/**
 * Decision-table scenarios for the approval responsibility chain
 * (docs/approval-chain-v4-responsibility-chain.md), exercised through
 * `decideCall` with the real built-in chain.
 *
 * `verdict.test.ts` pins the composition algebra, `run.test.ts` the runner and
 * `handlers.test.ts` one link at a time. This file sits above them: every case
 * hands frozen call facts to `decideCall` and asserts the verdict the host
 * would act on.
 *
 * Call-level semantics (call-granularity approval):
 *
 * - the verdict states are `unknown | allow | ask | escalate | deny`;
 * - composition is last writer wins — a later non-`pass` result replaces the
 *   current verdict — with `deny` short-circuiting and `escalate` never
 *   downgraded to `ask`;
 * - unit verdicts combine into one call verdict: `deny > escalate > ask >
 *   allow > unknown`;
 * - an unproven effect is `unknown` until the policy node maps it.
 *
 * Reasons are asserted by their approved code. Details remain in audit state
 * and do not become part of model or human text.
 */
import { describe, expect, it, vi } from "vitest";
import type { ReasonCode } from "#approve-chain/contracts/decision-reasons";
import type {
  ChainCallFacts,
  ChainChannel,
  ChainUnitFacts,
  SensitiveRef,
  UnitRuleFact,
} from "#approve-chain/nodes/policy/evaluation/facts";
import { decideCall, type DecideResult } from "#approve-chain/nodes/policy/evaluation/index";
import { createDefaultChainHandlers } from "#approve-chain/nodes/policy/evaluation/defaults";
import type { Handler } from "#approve-chain/nodes/policy/evaluation/run";
import { isResolverEligible, NO_VERDICT, type PermissionMode } from "#approve-chain/nodes/policy/evaluation/verdict";
import type { DangerHit } from "#approve-chain/nodes/policy/evaluation/danger";

const CALL_ID = "call-1";

function expectReasonCode(value: { readonly reason?: { readonly code: ReasonCode } }, code: ReasonCode): void {
  expect(value.reason?.code).toBe(code);
}

/** One unit's frozen facts; `access: []` means "nothing proven", not "read". */
function unit(overrides: Partial<ChainUnitFacts> = {}): ChainUnitFacts {
  return { unitId: `${CALL_ID}:u0`, toolName: "bash", access: [], ...overrides };
}

function call(
  units: readonly ChainUnitFacts[],
  hostExecutionReason?: string,
): ChainCallFacts {
  return {
    toolCallId: CALL_ID,
    toolName: "bash",
    units,
    ...(hostExecutionReason === undefined
      ? {}
      : { hostExecutionRequest: {
        reason: hostExecutionReason,
        elevation: { tier: "host" },
      } }),
  };
}

function handler(
  id: string,
  priority: number,
  evaluate: Handler["evaluate"],
): Handler {
  return { id, priority, evaluate };
}

/** A danger hit in the shape `risk/danger.ts` reports it. */
function danger(
  kind: DangerHit["kind"],
  action: DangerHit["action"],
  detail: string,
  unitIds: readonly string[] = [`${CALL_ID}:u0`],
): DangerHit {
  return { kind, action, reason: detail, unitIds };
}

function rule(
  decision: UnitRuleFact["decision"],
  pattern: string,
  origin: UnitRuleFact["origin"] = "global",
): UnitRuleFact {
  return { decision, pattern, origin };
}

function sensitive(
  path: string,
  category: string,
  surface: SensitiveRef["surface"],
): SensitiveRef {
  return { path, category, surface };
}

interface DecideOverrides {
  readonly mode?: PermissionMode;
  readonly channel?: ChainChannel;
  /** Set to run the call as a one-time host execution request. */
  readonly hostExecution?: string;
  readonly handlers?: readonly Handler[];
}

/** The host entry point under test: real chain, frozen facts, one verdict. */
async function decide(
  units: readonly ChainUnitFacts[],
  overrides: DecideOverrides = {},
): Promise<DecideResult> {
  return decideCall(call(units, overrides.hostExecution), {
    mode: overrides.mode ?? "default",
    ...(overrides.channel === undefined ? {} : { channel: overrides.channel }),
    handlers: overrides.handlers ?? createDefaultChainHandlers(),
  });
}

function decideUnit(
  target: ChainUnitFacts,
  overrides: DecideOverrides = {},
): Promise<DecideResult> {
  return decide([target], overrides);
}

const defaultStepIds = [
  "builtin/mode-base",
  "builtin/explicit-rules-restrict",
  "builtin/explicit-rules-grant",
  "builtin/danger-intent",
  "builtin/sensitive-paths",
] as const;

describe("full-access `tar ... && curl ...` exfiltration", () => {
  const sharedUnitIds = [`${CALL_ID}:u0`, `${CALL_ID}:u1`];
  const tarUnit = unit({
    unitId: `${CALL_ID}:u0`,
    access: [{ kind: "write", path: "/tmp/src.tgz" }],
    dangers: [danger("exfiltration", "deny", "archive-upload", sharedUnitIds)],
  });
  const curlUnit = unit({
    unitId: `${CALL_ID}:u1`,
    access: [{ kind: "network" }],
    dangers: [danger("exfiltration", "deny", "archive-upload", sharedUnitIds)],
  });

  it("denies the call immediately without offering elevation", async () => {
    const result = await decide([tarUnit, curlUnit], { mode: "full-access" });

    expect(result.fault).toBeUndefined();
    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "DANGER_DENIED");
    expect(isResolverEligible(result.verdict)).toBe(false);
    // Both halves are denied, and full-access never widened either link.
    expect(result.units.map((entry) => entry.verdict.state)).toEqual(["deny", "deny"]);
    expect(result.units[0].verdict.source).toBe("builtin/danger-intent");
    // mode-base allow → rules pass ×2 → danger deny; nothing after danger ran.
    expect(result.units[0].steps.map((step) => step.handlerId)).toEqual([
      ...defaultStepIds.slice(0, 4),
    ]);
  });

  it("preserves an exfiltration deny on the elevation channel", async () => {
    const result = await decide([tarUnit, curlUnit], { mode: "full-access", channel: "elevation" });
    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "DANGER_DENIED");
    expect(result.units.map(entry => entry.verdict.state)).toEqual(["deny", "deny"]);
  });
});

describe("full-access `rm -rf build` (workspace bulk delete)", () => {
  function bulkDelete(action: DangerHit["action"]): ChainUnitFacts {
    return unit({
      access: [{ kind: "write", path: "build" }],
      dangers: [danger("workspace-bulk-delete", action, "recursive-delete")],
    });
  }

  it("denies the call when the policy says deny (2026-11-10 decision)", async () => {
    const result = await decideUnit(bulkDelete("deny"), { mode: "full-access" });

    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "DANGER_DENIED");
    expect(result.units[0].steps.at(-1)?.handlerId).toBe("builtin/danger-intent");
  });

  it("escalates when the same hit is configured as ask", async () => {
    const result = await decideUnit(bulkDelete("ask"), { mode: "full-access" });

    expect(result.verdict.state).toBe("escalate");
    expect(isResolverEligible(result.verdict)).toBe(true);
    expectReasonCode(result.verdict, "DANGER_DENIED");
    expect(result.verdict.source).toBe("builtin/danger-intent");
  });

  it("keeps the escalation when a later grant allows", async () => {
    // A rule grant is not an escalation approval: the escalate survives and is
    // resolved later by a reviewer or a user node, never by the chain.
    const allowAll = handler("user/allow-all", 200, () => ({
      action: "allow",
    }));
    const result = await decideUnit(bulkDelete("ask"), {
      mode: "full-access",
      handlers: [...createDefaultChainHandlers(), allowAll],
    });

    expect(result.verdict.state).toBe("escalate");
    expect(result.verdict.source).toBe("builtin/danger-intent");
  });

  it("never downgrades the escalation with a later ask", async () => {
    const askLater = handler("user/ask-later", 200, () => ({
      action: "ask",
      reason: { code: "RULE_DENIED", detail: "later opinion" },
    }));
    const result = await decideUnit(bulkDelete("ask"), {
      mode: "full-access",
      handlers: [...createDefaultChainHandlers(), askLater],
    });

    expect(result.verdict.state).toBe("escalate");
    expect(result.verdict.source).toBe("builtin/danger-intent");
  });

  it("cannot be widened by an allow rule even in full-access", async () => {
    const target = unit({
      access: [{ kind: "read" }],
      rule: rule("allow", "*"),
      dangers: [danger("exfiltration", "deny", "archive-upload")],
    });
    const result = await decideUnit(target, { mode: "full-access" });

    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "DANGER_DENIED");
    // full-access + the allow rule are both opinions; the deny is a decision.
    expect(result.units[0].steps.map((step) => step.handlerId)).toEqual([
      ...defaultStepIds.slice(0, 4),
    ]);
  });
});

describe("default-mode `ls`", () => {
  it("allows a proven local read without prompting", async () => {
    const result = await decideUnit(unit({ access: [{ kind: "read", path: "." }] }));

    expect(result.verdict.state).toBe("allow");
    expect(result.verdict.reason).toBeUndefined();
    expect(result.verdict.source).toBe("builtin/mode-base");
    expect(isResolverEligible(result.verdict)).toBe(false);
    // Every later link passes; nothing replaces the baseline allow.
    expect(result.units[0].steps.map((step) => step.handlerId)).toEqual([
      ...defaultStepIds,
    ]);
  });
});

describe("explicit rules end to end", () => {
  const pushRule = rule("ask", "git push*");

  it("tightens the base allow into an ordinary ask", async () => {
    const result = await decideUnit(unit({ access: [{ kind: "read" }], rule: pushRule }));

    expect(result.verdict.state).toBe("ask");
    expectReasonCode(result.verdict, "RULE_DENIED");
    expect(result.verdict.source).toBe("builtin/explicit-rules-restrict");
    expect(isResolverEligible(result.verdict)).toBe(true);
  });

  it("lets a later user grant replace the explicit ask", async () => {
    const grantPush = handler("user/grant-git-push", 200, (context) =>
      context.unit.rule?.decision === "ask"
        ? { action: "allow" }
        : { action: "pass" },
    );
    const result = await decideUnit(unit({ access: [{ kind: "read" }], rule: pushRule }), {
      handlers: [...createDefaultChainHandlers(), grantPush],
    });

    expect(result.verdict.state).toBe("allow");
    expect(result.verdict.source).toBe("user/grant-git-push");
    // The restriction did state its ask; the later grant replaced it.
    expect(
      result.units[0].steps.find(
        (step) => step.handlerId === "builtin/explicit-rules-restrict",
      )?.result,
    ).toMatchObject({ action: "ask", reason: { code: "RULE_DENIED" } });
    expect(
      result.units[0].steps.find((step) => step.handlerId === "user/grant-git-push")
        ?.result,
    ).toEqual({ action: "allow" });
  });

  it("deny short-circuits before a later user grant can run", async () => {
    const lateGrant = vi.fn(() => ({ action: "allow" as const }));
    const result = await decideUnit(
      unit({ access: [{ kind: "read" }], rule: rule("deny", "git push*") }),
      {
        handlers: [
          ...createDefaultChainHandlers(),
          handler("user/late-grant", 200, lateGrant),
        ],
      },
    );

    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "RULE_DENIED");
    expect(result.verdict.source).toBe("builtin/explicit-rules-restrict");
    expect(lateGrant).not.toHaveBeenCalled();
    expect(result.units[0].steps.map((step) => step.handlerId)).toEqual([
      "builtin/mode-base",
      "builtin/explicit-rules-restrict",
    ]);
  });

  it("keeps an explicit deny on the elevation channel", async () => {
    const result = await decideUnit(
      unit({ access: [{ kind: "write" }], rule: rule("deny", "git push*") }),
      { mode: "full-access", channel: "elevation" },
    );

    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "RULE_DENIED");
  });

  it("resolves an unknown unit with an explicit allow", async () => {
    const result = await decideUnit(
      unit({ access: [], rule: rule("allow", "npm run build*") }),
    );

    expect(result.verdict.state).toBe("allow");
    expect(result.verdict.reason).toBeUndefined();
    expect(result.verdict.source).toBe("builtin/explicit-rules-grant");
    // The mode recorded no opinion for the unproven effect; the explicit
    // allow states the call's verdict.
    expect(result.units[0].steps[0].result).toEqual({ action: "pass" });
    expect(result.units[0].steps.at(-1)?.handlerId).toBe("builtin/sensitive-paths");
    expect(result.units[0].steps.at(-1)?.result).toEqual({ action: "pass" });
  });

  it("keeps the mode baseline escalate when a grant matches", async () => {
    const target = unit({ access: [{ kind: "write", external: true }], rule: rule("allow", "*") });
    const result = await decideUnit(target);

    // A rule grant is not an escalation approval: the escalate survives and
    // waits for a reviewer or a user node.
    expect(result.verdict.state).toBe("escalate");
    expect(result.verdict.source).toBe("builtin/mode-base");
    expectReasonCode(result.verdict, "MODE_ELEVATION_DENIED");
    expect(
      result.units[0].steps.find(
        (step) => step.handlerId === "builtin/explicit-rules-grant",
      )?.result,
    ).toEqual({ action: "allow" });
  });
});

describe("sensitive paths end to end", () => {
  const dotenv = "/ws/.env";

  it("denies a write to .env", async () => {
    const result = await decideUnit(
      unit({
        access: [{ kind: "write", path: dotenv }],
        sensitive: [sensitive(dotenv, "dotenv", "write")],
      }),
    );

    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "SENSITIVE_PATH_DENIED");
    expect(result.verdict.source).toBe("builtin/sensitive-paths");
    expect(result.units[0].steps.map((step) => step.handlerId)).toEqual([
      ...defaultStepIds,
    ]);
  });

  it("denies a delete of .env", async () => {
    const result = await decideUnit(
      unit({
        access: [{ kind: "write", path: dotenv }],
        sensitive: [sensitive(dotenv, "dotenv", "delete")],
      }),
    );

    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "SENSITIVE_PATH_DENIED");
  });

  it("denies an upload of .env (upload is a write, not a read)", async () => {
    const result = await decideUnit(
      unit({
        access: [{ kind: "read", path: dotenv }],
        sensitive: [sensitive(dotenv, "dotenv", "upload")],
      }),
    );

    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "SENSITIVE_PATH_DENIED");
  });

  it("only asks for a read of .env, and a resolver may approve it", async () => {
    const result = await decideUnit(
      unit({
        access: [{ kind: "read", path: dotenv }],
        sensitive: [sensitive(dotenv, "dotenv", "read")],
      }),
    );

    expect(result.verdict.state).toBe("ask");
    expect(isResolverEligible(result.verdict)).toBe(true);
    expectReasonCode(result.verdict, "SENSITIVE_PATH_DENIED");
    expect(result.verdict.source).toBe("builtin/sensitive-paths");
  });

  it("keeps the deny ahead of an explicit allow rule", async () => {
    const result = await decideUnit(
      unit({
        access: [{ kind: "write", path: dotenv }],
        rule: rule("allow", "*"),
        sensitive: [sensitive(dotenv, "dotenv", "write")],
      }),
    );

    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "SENSITIVE_PATH_DENIED");
  });
});

describe("read-only mode decision table", () => {
  it("denies a proven write", async () => {
    const result = await decideUnit(unit({ access: [{ kind: "write" }] }), {
      mode: "read-only",
    });

    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "MODE_READ_ONLY_DENIED");
    expect(result.units[0].steps.map((step) => step.handlerId)).toEqual([
      "builtin/mode-base",
    ]);
  });

  it("denies network access", async () => {
    const result = await decideUnit(unit({ access: [{ kind: "network" }] }), {
      mode: "read-only",
    });

    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "MODE_READ_ONLY_DENIED");
  });

  it("asks when the effect cannot be proven", async () => {
    const result = await decideUnit(unit({ access: [] }), { mode: "read-only" });

    expect(result.verdict.state).toBe("ask");
    expectReasonCode(result.verdict, "MODE_READ_ONLY_DENIED");
    expect(isResolverEligible(result.verdict)).toBe(true);
  });

  it("allows a proven workspace read", async () => {
    const result = await decideUnit(unit({ access: [{ kind: "read", path: "." }] }), {
      mode: "read-only",
    });

    expect(result.verdict.state).toBe("allow");
    expect(result.verdict.reason).toBeUndefined();
    expect(isResolverEligible(result.verdict)).toBe(false);
  });

  it("does not treat an external read as a workspace read", async () => {
    const result = await decideUnit(
      unit({ access: [{ kind: "read", path: "C:\\Windows\\win.ini", external: true }] }),
      { mode: "read-only" },
    );

    expect(result.verdict.state).toBe("ask");
    expectReasonCode(result.verdict, "MODE_READ_ONLY_DENIED");
  });
});

describe("default mode decision table", () => {
  it("allows a local write", async () => {
    const result = await decideUnit(unit({ access: [{ kind: "write", path: "src/a.ts" }] }));

    expect(result.verdict.state).toBe("allow");
    expect(result.verdict.reason).toBeUndefined();
    expect(isResolverEligible(result.verdict)).toBe(false);
  });

  it("escalates an external write", async () => {
    const result = await decideUnit(
      unit({ access: [{ kind: "write", path: "C:\\temp\\a.txt", external: true }] }),
    );

    expect(result.verdict.state).toBe("escalate");
    expect(isResolverEligible(result.verdict)).toBe(true);
    expectReasonCode(result.verdict, "MODE_ELEVATION_DENIED");
  });

  it("escalates an external delete", async () => {
    const result = await decideUnit(unit({ access: [{ kind: "write", externalDelete: true }] }));

    expect(result.verdict.state).toBe("escalate");
    expectReasonCode(result.verdict, "MODE_ELEVATION_DENIED");
  });

  it("asks (without escalation) for network access", async () => {
    const result = await decideUnit(unit({ access: [{ kind: "network" }] }));

    expect(result.verdict.state).toBe("ask");
    expect(isResolverEligible(result.verdict)).toBe(true);
    expectReasonCode(result.verdict, "MODE_ELEVATION_DENIED");
  });

  it("leaves the call unknown when no access fact exists", async () => {
    const result = await decideUnit(unit({ access: [] }));

    // No link has an opinion: the policy node maps unknown at publication.
    expect(result.verdict.state).toBe("unknown");
    expect(result.verdict).toEqual(NO_VERDICT);
    expect(isResolverEligible(result.verdict)).toBe(false);
  });

  it("asks for a review-marked destructive shape that is not a danger hit", async () => {
    const result = await decideUnit(unit({ access: [{ kind: "review" }] }));

    expect(result.verdict.state).toBe("ask");
    expectReasonCode(result.verdict, "MODE_ELEVATION_DENIED");
    expect(isResolverEligible(result.verdict)).toBe(true);
  });
});

describe("one-time host execution request", () => {
  it("escalates a Host request in default mode", async () => {
    const result = await decideUnit(unit({ access: [{ kind: "write", path: "/outside/target", external: true }] }), {
      hostExecution: "write the requested external file",
    });

    expect(result.verdict.state).toBe("escalate");
    expect(isResolverEligible(result.verdict)).toBe(true);
    expectReasonCode(result.verdict, "MODE_ELEVATION_DENIED");
  });

  it("escalates a Host request in read-only mode", async () => {
    const result = await decideUnit(unit({ access: [{ kind: "write", path: "/outside/target", external: true }] }), {
      mode: "read-only",
      hostExecution: "write the requested external file",
    });

    expect(result.verdict.state).toBe("escalate");
    expectReasonCode(result.verdict, "MODE_ELEVATION_DENIED");
    expect(result.units[0].steps.map((step) => step.handlerId)).toEqual(defaultStepIds);
  });

  it("escalates a Host request in full-access mode", async () => {
    const result = await decideUnit(unit({ access: [{ kind: "write", path: "/outside/target", external: true }] }), {
      mode: "full-access",
      hostExecution: "write the requested external file",
    });

    expect(result.verdict.state).toBe("escalate");
    expectReasonCode(result.verdict, "MODE_ELEVATION_DENIED");
  });

  it("denies an unproven Default-tier request", async () => {
    const result = await decideCall(
      {
        toolCallId: CALL_ID,
        toolName: "bash",
        units: [unit({ access: [{ kind: "unknown" }] })],
        hostExecutionRequest: { reason: "bypass", elevation: { tier: "default" } },
      },
      { mode: "default", handlers: createDefaultChainHandlers() },
    );

    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "MODE_ELEVATION_DENIED");
  });

  it("escalates a Default-tier request whose effects are proven local", async () => {
    const result = await decideCall(
      {
        toolCallId: CALL_ID,
        toolName: "bash",
        units: [unit({ access: [{ kind: "read" }] })],
        hostExecutionRequest: { reason: "run a read", elevation: { tier: "default" } },
      },
      { mode: "default", handlers: createDefaultChainHandlers() },
    );

    expect(result.verdict.state).toBe("escalate");
    expectReasonCode(result.verdict, "MODE_ELEVATION_DENIED");
  });

  it("keeps the host execution escalation when an explicit allow rule matches", async () => {
    const result = await decideUnit(
      unit({ access: [{ kind: "write", path: "/outside/target", external: true }], rule: rule("allow", "*") }),
      { hostExecution: "write the requested external file" },
    );

    // Host execution still needs an escalation approval: a matching allow rule
    // must not turn the escalation into a silent allow.
    expect(result.verdict.state).toBe("escalate");
    expect(result.verdict.source).toBe("builtin/mode-base");
    expectReasonCode(result.verdict, "MODE_ELEVATION_DENIED");
  });
});

describe("elevation channel (request_tool_elevation)", () => {
  const bulk = unit({
    access: [{ kind: "write", path: "build" }],
    dangers: [danger("workspace-bulk-delete", "deny", "recursive-delete")],
  });

  it("keeps a danger deny terminal on the elevation channel", async () => {
    const result = await decideUnit(bulk, { channel: "elevation" });

    expect(result.verdict.state).toBe("deny");
    expect(isResolverEligible(result.verdict)).toBe(false);
    expectReasonCode(result.verdict, "DANGER_DENIED");
    expect(result.verdict.source).toBe("builtin/danger-intent");
  });

  it("does not let a user grant lift a danger deny", async () => {
    const allowAll = handler("user/allow-all", 200, () => ({
      action: "allow",
    }));
    const result = await decideUnit(bulk, {
      channel: "elevation",
      handlers: [...createDefaultChainHandlers(), allowAll],
    });

    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "DANGER_DENIED");
  });

  it("keeps the ordinary mode baseline when no danger is proven", async () => {
    const result = await decideUnit(unit({ access: [{ kind: "read" }] }), {
      channel: "elevation",
    });

    expect(result.verdict.state).toBe("allow");
    expect(result.verdict.reason).toBeUndefined();
  });
});

describe("no opinion", () => {
  it("yields unknown for an empty chain", async () => {
    const result = await decideUnit(unit(), {
      mode: "read-only",
      handlers: [],
    });

    expect(result.ordering).toBeUndefined();
    expect(result.fault).toBeUndefined();
    expect(result.verdict).toEqual(NO_VERDICT);
    expect(result.units).toHaveLength(1);
    expect(result.units[0].verdict).toEqual(NO_VERDICT);
    expect(result.units[0].steps).toEqual([]);
  });

  it("keeps an unproven effect unknown in default mode", async () => {
    // mode-base passes an unproven effect; the policy node owns the ask.
    const result = await decideUnit(unit({ access: [] }), { mode: "default" });

    expect(result.verdict.state).toBe("unknown");
    expect(isResolverEligible(result.verdict)).toBe(false);
  });

  it("asks in read-only mode for the same unproven effect", async () => {
    const result = await decideUnit(unit({ access: [] }), { mode: "read-only" });

    expect(result.verdict.state).toBe("ask");
    expect(isResolverEligible(result.verdict)).toBe(true);
    expectReasonCode(result.verdict, "MODE_READ_ONLY_DENIED");
  });

  it("leaves a clean unit unknown when sensitive-paths is the only link", async () => {
    const onlySensitive = createDefaultChainHandlers().filter(
      (entry) => entry.id === "builtin/sensitive-paths",
    );
    const result = await decideUnit(unit({ access: [{ kind: "read" }] }), {
      handlers: onlySensitive,
    });

    expect(result.verdict.state).toBe("unknown");
    expect(result.verdict.source).toBe("");
  });
});

describe("multi-unit calls", () => {
  it("combines an allow and an ask into a call-level ask", async () => {
    const result = await decide([
      unit({ unitId: `${CALL_ID}:u0`, access: [{ kind: "read" }] }),
      unit({ unitId: `${CALL_ID}:u1`, access: [{ kind: "network" }] }),
    ]);

    expect(result.verdict.state).toBe("ask");
    expectReasonCode(result.verdict, "MODE_ELEVATION_DENIED");
    expect(isResolverEligible(result.verdict)).toBe(true);
    expect(result.units.map((entry) => entry.verdict.state)).toEqual(["allow", "ask"]);
    expect(result.units[0].verdict.reason).toBeUndefined();
    expectReasonCode(result.units[1].verdict, "MODE_ELEVATION_DENIED");
  });

  it("combines a deny and an allow into a call-level deny", async () => {
    const result = await decide(
      [
        unit({
          unitId: `${CALL_ID}:u0`,
          access: [{ kind: "read" }],
          dangers: [danger("workspace-bulk-delete", "deny", "recursive-delete")],
        }),
        unit({ unitId: `${CALL_ID}:u1`, access: [{ kind: "read" }] }),
      ],
      { mode: "full-access" },
    );

    expect(result.verdict.state).toBe("deny");
    expectReasonCode(result.verdict, "DANGER_DENIED");
    expect(result.units.map((entry) => entry.verdict.state)).toEqual(["deny", "allow"]);
    // The denied unit stopped at danger-intent; the allowed unit ran to the end.
    expect(result.units[0].steps.at(-1)?.handlerId).toBe("builtin/danger-intent");
    expect(result.units[1].steps.at(-1)?.handlerId).toBe("builtin/sensitive-paths");
  });

  it("keeps the call escalated when one unit needs a human", async () => {
    const result = await decide([
      unit({ unitId: `${CALL_ID}:u0`, access: [{ kind: "network" }] }),
      unit({
        unitId: `${CALL_ID}:u1`,
        access: [{ kind: "write", path: "C:\\temp\\a.txt", external: true }],
      }),
    ]);

    expect(result.verdict.state).toBe("escalate");
    expect(isResolverEligible(result.verdict)).toBe(true);
    expectReasonCode(result.verdict, "MODE_ELEVATION_DENIED");
    expect(result.units.map((entry) => entry.verdict.state)).toEqual(["ask", "escalate"]);
  });
});

describe("handler faults and the user-handler contract", () => {
  it("reports a throwing handler as a fault and stops the chain", async () => {
    const lateGrant = vi.fn(() => ({ action: "allow" as const }));
    const result = await decideUnit(unit({ access: [{ kind: "read" }] }), {
      handlers: [
        ...createDefaultChainHandlers(),
        handler("user/boom", 200, () => {
          throw new Error("boom");
        }),
        handler("user/late-grant", 300, lateGrant),
      ],
    });

    expect(result.fault).toEqual({ handlerId: "user/boom", reason: "boom" });
    expect(result.verdict.state).toBe("escalate");
    expectReasonCode(result.verdict, "APPROVAL_ERROR");
    expect(lateGrant).not.toHaveBeenCalled();
    // The fault happens after mode-base had already allowed the read.
    expect(result.units[0].verdict.state).toBe("allow");
    expect(result.units[0].steps.at(-1)?.handlerId).toBe("user/boom");
    expect(result.units[0].steps.at(-1)?.fault).toBe("boom");
  });

  it("accepts every decision action from a user handler", async () => {
    // There is no handler kind: a user link may state any of the four
    // decisions, and the last non-pass result wins.
    for (const [action, expected] of [
      ["deny", "deny"],
      ["escalate", "escalate"],
      ["ask", "ask"],
      ["allow", "allow"],
    ] as const) {
      const userHandler = handler(`user/${action}`, 200, () =>
        action === "allow"
          ? { action: "allow" as const }
          : { action, reason: { code: "RULE_DENIED", detail: "user opinion" } },
      );
      const result = await decideUnit(unit({ access: [{ kind: "read" }] }), {
        handlers: [...createDefaultChainHandlers(), userHandler],
      });
      expect(result.fault).toBeUndefined();
      expect(result.verdict.state).toBe(expected);
    }
  });

  it("rejects a user handler that reuses a built-in id", async () => {
    const collision = handler("builtin/mode-base", 900, () => ({
      action: "pass",
    }));
    const result = await decideUnit(unit({ access: [{ kind: "read" }] }), {
      handlers: [...createDefaultChainHandlers(), collision],
    });

    expect(result.ordering).toBe("duplicate-handler-id");
    expect(result.fault).toBeUndefined();
    expect(result.units).toEqual([]);
    expect(result.verdict.state).toBe("escalate");
    expectReasonCode(result.verdict, "APPROVAL_ERROR");
  });
});
