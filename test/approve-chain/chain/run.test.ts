/**
 * The chain runner: ordered links, incremental composition, deny
 * short-circuit and fault reporting.
 *
 * `Handler` is `{ id, priority, evaluate }` — there is no handler kind. The
 * last non-`pass` opinion wins (no ask-sticky), `escalate` is never downgraded
 * to `ask`, and a throwing or malformed link is a fault that stops the chain.
 */
import { describe, expect, it, vi } from "vitest";
import type { ReasonCode } from "#approve-chain/contracts/decision-reasons";
import type { ApprovalContext, ChainCallFacts, ChainUnitFacts } from "#approve-chain/nodes/policy/evaluation/facts";
import { combineCall, orderHandlers, runChain, type Handler, type UnitVerdict } from "#approve-chain/nodes/policy/evaluation/run";
import {
  allowVerdict,
  askVerdict,
  denyVerdict,
  escalateVerdict,
  NO_VERDICT,
} from "#approve-chain/nodes/policy/evaluation/verdict";

const reason = (detail: string, code: ReasonCode = "UNKNOWN_DENIED") => ({ code, detail });

function unit(unitId = "call-1:u0", overrides: Partial<ChainUnitFacts> = {}): ChainUnitFacts {
  return {
    unitId,
    toolName: "bash",
    access: [{ kind: "read" }],
    ...overrides,
  };
}

function call(units: readonly ChainUnitFacts[] = [unit()]): ChainCallFacts {
  return { toolCallId: "call-1", toolName: "bash", units };
}

function context(
  overrides: Partial<ApprovalContext> = {},
  target: ChainUnitFacts = unit(),
): ApprovalContext {
  return {
    call: call([target]),
    unit: target,
    mode: "default",
    channel: "normal",
    accumulated: NO_VERDICT,
    ...overrides,
  };
}

function handler(
  id: string,
  priority: number,
  evaluate: Handler["evaluate"],
): Handler {
  return { id, priority, evaluate };
}

describe("orderHandlers", () => {
  it("sorts by priority and keeps declaration order inside a tie", () => {
    const ordered = orderHandlers([
      handler("c", 30, () => ({ action: "pass" })),
      handler("a", 10, () => ({ action: "pass" })),
      handler("b1", 20, () => ({ action: "pass" })),
      handler("b2", 20, () => ({ action: "pass" })),
    ]);
    expect(ordered.ok).toBe(true);
    if (!ordered.ok) return;
    expect(ordered.handlers.map((entry) => entry.id)).toEqual(["a", "b1", "b2", "c"]);
  });

  it("rejects a duplicate id", () => {
    const result = orderHandlers([
      handler("same", 1, () => ({ action: "pass" })),
      handler("same", 2, () => ({ action: "pass" })),
    ]);
    expect(result).toEqual({ ok: false, reason: "duplicate-handler-id" });
  });

  it("rejects a non-safe-integer priority", () => {
    const result = orderHandlers([handler("x", 1.5, () => ({ action: "pass" }))]);
    expect(result).toEqual({ ok: false, reason: "invalid-priority" });
  });

  it("rejects a handler without evaluate", () => {
    const broken = { id: "x", priority: 1 };
    const result = orderHandlers([broken as unknown as Handler]);
    expect(result).toEqual({ ok: false, reason: "invalid-handler" });
  });

  it("rejects a handler without a usable id", () => {
    expect(orderHandlers([{ id: "", priority: 1, evaluate: () => ({ action: "pass" }) } as Handler]))
      .toEqual({ ok: false, reason: "invalid-handler" });
    expect(orderHandlers([{ id: "   ", priority: 1, evaluate: () => ({ action: "pass" }) } as Handler]))
      .toEqual({ ok: false, reason: "invalid-handler" });
    expect(orderHandlers([{ priority: 1, evaluate: () => ({ action: "pass" }) } as unknown as Handler]))
      .toEqual({ ok: false, reason: "invalid-handler" });
  });

  it("rejects a non-array handler list", () => {
    expect(orderHandlers(undefined as unknown as readonly Handler[]))
      .toEqual({ ok: false, reason: "invalid-handlers" });
  });

  it("has no kind concept: a stale kind field neither fails nor reorders", () => {
    // `invalid-kind` is gone; the runner validates id/priority/evaluate only.
    const result = orderHandlers([
      { id: "c", priority: 30, kind: "grant", evaluate: () => ({ action: "pass" }) } as unknown as Handler,
      { id: "a", priority: 10, kind: "restriction", evaluate: () => ({ action: "pass" }) } as unknown as Handler,
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.handlers.map((entry) => entry.id)).toEqual(["a", "c"]);
  });
});

describe("runChain", () => {
  it("composes opinions with the last non-pass result winning", async () => {
    const outcome = await runChain(
      [
        handler("base", 0, () => ({ action: "allow" })),
        handler("rules", 20, () => ({ action: "ask", reason: reason("rule asks for review", "RULE_DENIED") })),
      ],
      context(),
    );
    expect(outcome.fault).toBeUndefined();
    expect(outcome.verdict.state).toBe("ask");
    expect(outcome.verdict.source).toBe("rules");
    expect(outcome.steps.map((step) => step.handlerId)).toEqual(["base", "rules"]);
  });

  it("lets a later allow replace an earlier ask (no ask-sticky)", async () => {
    const outcome = await runChain(
      [
        handler("rules", 20, () => ({ action: "ask", reason: reason("rule asks", "RULE_DENIED") })),
        handler("grant", 21, () => ({ action: "allow" })),
      ],
      context(),
    );
    expect(outcome.verdict.state).toBe("allow");
    expect(outcome.verdict.source).toBe("grant");
  });

  it("never downgrades an escalate into a later ask", async () => {
    const outcome = await runChain(
      [
        handler("base", 0, () => ({ action: "escalate", reason: reason("one-time elevation", "MODE_ELEVATION_DENIED") })),
        handler("later", 50, () => ({ action: "ask", reason: reason("later") })),
      ],
      context(),
    );
    expect(outcome.verdict.state).toBe("escalate");
    expect(outcome.verdict.source).toBe("base");
  });

  it("short-circuits on deny and never runs the remaining links", async () => {
    const after = vi.fn(() => ({ action: "allow" as const }));
    const outcome = await runChain(
      [
        handler("base", 0, () => ({ action: "allow" })),
        handler("danger", 30, () => ({ action: "deny", reason: reason("danger rule", "DANGER_DENIED") })),
        handler("late", 50, after),
      ],
      context(),
    );
    expect(outcome.verdict.state).toBe("deny");
    expect(outcome.verdict.source).toBe("danger");
    expect(after).not.toHaveBeenCalled();
    expect(outcome.steps.map((step) => step.handlerId)).toEqual(["base", "danger"]);
  });

  it("fails closed and stops when a handler throws", async () => {
    const after = vi.fn(() => ({ action: "allow" as const }));
    const outcome = await runChain(
      [
        handler("base", 0, () => ({ action: "ask", reason: reason("mode effect is unknown") })),
        handler("boom", 20, () => {
          throw new Error("boom");
        }),
        handler("late", 50, after),
      ],
      context(),
    );
    expect(outcome.fault).toEqual({ handlerId: "boom", reason: "boom" });
    expect(outcome.verdict.state).toBe("ask");
    expect(after).not.toHaveBeenCalled();
    const step = outcome.steps.find((entry) => entry.handlerId === "boom");
    expect(step?.fault).toBe("boom");
  });

  it("fails closed on a malformed result", async () => {
    const outcome = await runChain(
      [handler("bad", 0, () => ({ action: "nope" }) as never)],
      context(),
    );
    expect(outcome.fault).toEqual({ handlerId: "bad", reason: "invalid-handler-result" });
    expect(outcome.verdict).toBe(NO_VERDICT);
    expect(outcome.steps).toEqual([
      { handlerId: "bad", priority: 0, result: { action: "pass" }, fault: "invalid-handler-result" },
    ]);
  });

  it("records exactly handlerId, priority and result on every step", async () => {
    const outcome = await runChain(
      [handler("base", 0, () => ({ action: "ask", reason: reason("x") }))],
      context(),
    );
    for (const step of outcome.steps) {
      expect(Object.keys(step).sort()).toEqual(["handlerId", "priority", "result"]);
    }
  });

  it("lets a handler read the verdict accumulated so far", async () => {
    const seen: string[] = [];
    await runChain(
      [
        handler("base", 0, () => ({ action: "escalate", reason: reason("elevation") })),
        handler("reader", 10, (ctx) => {
          seen.push(ctx.accumulated.state);
          return { action: "pass" };
        }),
      ],
      context(),
    );
    expect(seen).toEqual(["escalate"]);
  });

  it("supports async handlers", async () => {
    const outcome = await runChain(
      [handler("async", 0, async () => ({ action: "allow" }))],
      context(),
    );
    expect(outcome.verdict.state).toBe("allow");
  });
});

describe("combineCall", () => {
  const verdicts = {
    unknown: NO_VERDICT,
    allow: allowVerdict("a"),
    ask: askVerdict(reason("ask"), "b"),
    escalate: escalateVerdict(reason("escalate"), "c"),
    deny: denyVerdict(reason("deny"), "d"),
  };
  const unitOf = (id: string, verdict: (typeof verdicts)[keyof typeof verdicts]): UnitVerdict => ({
    unitId: id,
    verdict,
    steps: [],
  });

  it("folds deny > escalate > ask > allow > unknown", () => {
    // Each tier contains one state plus every strictly weaker state; the
    // tier head must win in both declaration order and reverse order.
    const tiers = [
      [verdicts.deny],
      [verdicts.escalate, verdicts.ask, verdicts.allow, verdicts.unknown],
      [verdicts.ask, verdicts.allow, verdicts.unknown],
      [verdicts.allow, verdicts.unknown],
      [verdicts.unknown],
    ] as const;
    tiers.forEach((tier, index) => {
      const units = tier.map((verdict, i) => unitOf(`u${index}-${i}`, verdict));
      expect(combineCall(units).state).toBe(tier[0].state);
      expect(combineCall([...units].reverse()).state).toBe(tier[0].state);
    });
  });

  it("has no opinion for an empty call", () => {
    expect(combineCall([])).toBe(NO_VERDICT);
    expect(combineCall([]).state).toBe("unknown");
  });
});
