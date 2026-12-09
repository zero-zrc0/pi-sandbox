/**
 * The verdict algebra of the responsibility chain.
 *
 * `HandlerResult` has five actions (`pass`/`allow`/`ask`/`escalate`/`deny`);
 * `unknown` is the initial verdict state only and no handler result states it.
 * Composition is last writer wins: a later non-`pass` result replaces the
 * current verdict, there is no ask-sticky rule and no handler kind. The two
 * surviving invariants: `deny` is never revived, and `escalate` is never
 * downgraded to `ask`.
 */
import { describe, expect, it } from "vitest";
import type { ReasonCode } from "#approve-chain/contracts/decision-reasons";
import {
  allowVerdict,
  askVerdict,
  composeVerdict,
  denyVerdict,
  escalateVerdict,
  isHandlerResult,
  isResolverEligible,
  NO_VERDICT,
  strongestVerdict,
  unknownVerdict,
} from "#approve-chain/nodes/policy/evaluation/verdict";

const reason = (detail: string, code: ReasonCode = "UNKNOWN_DENIED") => ({ code, detail });

describe("verdict constructors", () => {
  it("starts from the unknown initial state", () => {
    expect(NO_VERDICT).toEqual({ state: "unknown", source: "" });
    expect(Object.isFrozen(NO_VERDICT)).toBe(true);
  });

  it("states an allow without a reason", () => {
    const verdict = allowVerdict("builtin/mode-base");
    expect(verdict).toEqual({ state: "allow", source: "builtin/mode-base" });
    expect(verdict.reason).toBeUndefined();
  });

  it("keeps the unknown state distinct from a stated decision", () => {
    const verdict = unknownVerdict(reason("the effect could not be proven", "MODE_ELEVATION_DENIED"), "builtin/mode-base");
    expect(verdict.state).toBe("unknown");
    expect(verdict.reason).toEqual(reason("the effect could not be proven", "MODE_ELEVATION_DENIED"));
    expect(verdict.source).toBe("builtin/mode-base");
    expect(unknownVerdict(undefined, "x").reason).toBeUndefined();
  });

  it("states ask, escalate and deny with a reason and a source", () => {
    expect(askVerdict(reason("x"), "a")).toEqual({ state: "ask", reason: reason("x"), source: "a" });
    expect(escalateVerdict(reason("y"), "b")).toEqual({ state: "escalate", reason: reason("y"), source: "b" });
    expect(denyVerdict(reason("z"), "c")).toEqual({ state: "deny", reason: reason("z"), source: "c" });
  });

  it("marks ask and escalate resolver-eligible", () => {
    expect(isResolverEligible(askVerdict(reason("x"), "a"))).toBe(true);
    expect(isResolverEligible(escalateVerdict(reason("x"), "a"))).toBe(true);
  });

  it("keeps allow, deny and unknown resolver-ineligible", () => {
    expect(isResolverEligible(allowVerdict("a"))).toBe(false);
    expect(isResolverEligible(denyVerdict(reason("z"), "c"))).toBe(false);
    expect(isResolverEligible(NO_VERDICT)).toBe(false);
    expect(isResolverEligible(unknownVerdict(undefined, "a"))).toBe(false);
  });
});

describe("composeVerdict — last writer wins", () => {
  it("keeps the current verdict on pass", () => {
    for (const current of [NO_VERDICT, allowVerdict("a"), askVerdict(reason("x"), "a"), escalateVerdict(reason("x"), "a")]) {
      expect(composeVerdict(current, { action: "pass" }, "later")).toBe(current);
    }
  });

  it("states each action from the initial verdict", () => {
    expect(composeVerdict(NO_VERDICT, { action: "allow" }, "h")).toEqual(allowVerdict("h"));
    expect(composeVerdict(NO_VERDICT, { action: "ask", reason: reason("x") }, "h")).toEqual(askVerdict(reason("x"), "h"));
    expect(composeVerdict(NO_VERDICT, { action: "escalate", reason: reason("x") }, "h")).toEqual(escalateVerdict(reason("x"), "h"));
    expect(composeVerdict(NO_VERDICT, { action: "deny", reason: reason("x") }, "h")).toEqual(denyVerdict(reason("x"), "h"));
  });

  it("lets a later allow replace an earlier ask (no ask-sticky)", () => {
    const ask = askVerdict(reason("mode effect is unknown"), "builtin/mode-base");
    const out = composeVerdict(ask, { action: "allow" }, "builtin/explicit-rules-grant");
    expect(out).toEqual(allowVerdict("builtin/explicit-rules-grant"));
  });

  it("keeps an earlier escalate when a later allow arrives", () => {
    // Escalation approval is a reviewer/user-node decision, not a rule grant:
    // a later allow must not resolve it inside the chain.
    const escalated = escalateVerdict(reason("one-time elevation"), "builtin/mode-base");
    const out = composeVerdict(escalated, { action: "allow" }, "user/grant");
    expect(out).toBe(escalated);
  });

  it("lets an ask replace an allow", () => {
    const out = composeVerdict(allowVerdict("builtin/mode-base"), { action: "ask", reason: reason("rule asks", "RULE_DENIED") }, "builtin/explicit-rules-restrict");
    expect(out).toEqual(askVerdict(reason("rule asks", "RULE_DENIED"), "builtin/explicit-rules-restrict"));
  });

  it("never downgrades an escalate into a later ask", () => {
    const escalated = escalateVerdict(reason("one-time elevation"), "builtin/mode-base");
    const out = composeVerdict(escalated, { action: "ask", reason: reason("later") }, "later");
    expect(out).toBe(escalated);
  });

  it("refines an ask with a later ask", () => {
    const first = askVerdict(reason("first"), "a");
    const out = composeVerdict(first, { action: "ask", reason: reason("second", "RULE_DENIED") }, "b");
    expect(out).toEqual(askVerdict(reason("second", "RULE_DENIED"), "b"));
  });

  it("lets escalate replace ask, allow and unknown", () => {
    for (const current of [askVerdict(reason("x"), "a"), allowVerdict("a"), NO_VERDICT]) {
      const out = composeVerdict(current, { action: "escalate", reason: reason("elevation") }, "h");
      expect(out).toEqual(escalateVerdict(reason("elevation"), "h"));
    }
  });

  it("lets deny replace everything and never revives a deny", () => {
    for (const current of [NO_VERDICT, allowVerdict("a"), askVerdict(reason("x"), "a"), escalateVerdict(reason("x"), "a")]) {
      const out = composeVerdict(current, { action: "deny", reason: reason("no") }, "d");
      expect(out).toEqual(denyVerdict(reason("no"), "d"));
    }
    const denied = denyVerdict(reason("no"), "d");
    for (const result of [
      { action: "pass" as const },
      { action: "allow" as const },
      { action: "ask" as const, reason: reason("x") },
      { action: "escalate" as const, reason: reason("x") },
    ]) {
      expect(composeVerdict(denied, result, "later")).toBe(denied);
    }
  });
});

describe("strongestVerdict — the call-level fold", () => {
  const all = [
    NO_VERDICT,
    allowVerdict("allow"),
    askVerdict(reason("ask"), "ask"),
    escalateVerdict(reason("escalate"), "escalate"),
    denyVerdict(reason("deny"), "deny"),
  ];
  const strength: Readonly<Record<string, number>> = {
    unknown: 0, allow: 1, ask: 2, escalate: 3, deny: 4,
  };

  it("folds deny > escalate > ask > allow > unknown in any order", () => {
    for (const left of all) {
      for (const right of all) {
        const fold = strongestVerdict([left, right]);
        const expected = strength[left.state]! >= strength[right.state]! ? left : right;
        expect(fold).toBe(expected);
      }
    }
  });

  it("keeps the first strongest verdict among equals", () => {
    const first = askVerdict(reason("first"), "a");
    const second = askVerdict(reason("second"), "b");
    expect(strongestVerdict([first, second])).toBe(first);
    expect(strongestVerdict([second, first])).toBe(second);
  });

  it("returns the initial verdict for an empty list", () => {
    expect(strongestVerdict([])).toBe(NO_VERDICT);
  });
});

describe("handler result shape", () => {
  it("accepts the five actions", () => {
    expect(isHandlerResult({ action: "pass" })).toBe(true);
    expect(isHandlerResult({ action: "allow" })).toBe(true);
    expect(isHandlerResult({ action: "allow", reason: reason("x") })).toBe(true);
    expect(isHandlerResult({ action: "ask", reason: reason("elevation") })).toBe(true);
    expect(isHandlerResult({ action: "escalate", reason: reason("one-time host execution") })).toBe(true);
    expect(isHandlerResult({ action: "deny", reason: reason("unsafe") })).toBe(true);
  });

  it("checks the action and reason only; extra fields are ignored", () => {
    // `unknown` and the old `askFor` carrier are gone from the HandlerResult
    // type; a stale runtime value carrying them is still shape-checked by
    // action and reason alone, so it is accepted rather than faulted.
    expect(isHandlerResult({ action: "unknown", reason: reason("unclassified") })).toBe(false);
    expect(isHandlerResult({ action: "ask", askFor: "escalate", reason: reason("x") })).toBe(true);
  });

  it("rejects malformed results", () => {
    expect(isHandlerResult(null)).toBe(false);
    expect(isHandlerResult([])).toBe(false);
    expect(isHandlerResult("allow")).toBe(false);
    expect(isHandlerResult({ action: "nope" })).toBe(false);
    expect(isHandlerResult({})).toBe(false);
  });

  it("requires a reason on ask, escalate and deny", () => {
    expect(isHandlerResult({ action: "ask" })).toBe(false);
    expect(isHandlerResult({ action: "escalate" })).toBe(false);
    expect(isHandlerResult({ action: "deny" })).toBe(false);
  });

  it("rejects malformed reasons", () => {
    expect(isHandlerResult({ action: "allow", reason: 7 })).toBe(false);
    expect(isHandlerResult({ action: "ask", reason: "legacy reason" })).toBe(false);
    expect(isHandlerResult({ action: "deny", reason: { code: "FUTURE_CODE" } })).toBe(false);
    expect(isHandlerResult({ action: "ask", reason: { code: "RULE_DENIED", detail: 3 } })).toBe(false);
  });

  it("lets pass carry no opinion", () => {
    expect(isHandlerResult({ action: "pass", reason: reason("x") })).toBe(false);
  });
});
