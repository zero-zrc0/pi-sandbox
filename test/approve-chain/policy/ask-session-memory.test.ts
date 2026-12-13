import { describe, expect, it } from "vitest";
import {
  ASK_SESSION_LIMIT,
  askSessionKey,
  createAskSessionMemory,
} from "#approve-chain/services/policy/ask-session-memory";

describe("ask session memory", () => {
  it("keys by tool name and canonical arguments", () => {
    expect(askSessionKey("bash", { b: 1, a: 2 })).toBe(askSessionKey("bash", { a: 2, b: 1 }));
    expect(askSessionKey("bash", { a: 1 })).not.toBe(askSessionKey("bash", { a: 2 }));
    expect(askSessionKey("bash", { a: 1 })).not.toBe(askSessionKey("read", { a: 1 }));
  });

  it("remembers and looks up one decision", () => {
    const memory = createAskSessionMemory();
    memory.remember("bash", { command: "ls" }, "allow", "req-1");
    expect(memory.lookup("bash", { command: "ls" })).toEqual({ decision: "allow", requestId: "req-1" });
    expect(memory.lookup("bash", { command: "pwd" })).toBeUndefined();
    expect(memory.lookup("read", { command: "ls" })).toBeUndefined();
  });

  it("evicts the oldest decision at the capacity limit", () => {
    const memory = createAskSessionMemory(2);
    memory.remember("bash", { command: "one" }, "allow", "req-1");
    memory.remember("bash", { command: "two" }, "allow", "req-2");
    memory.remember("bash", { command: "three" }, "deny", "req-3");
    expect(memory.size).toBe(2);
    expect(memory.lookup("bash", { command: "one" })).toBeUndefined();
    expect(memory.lookup("bash", { command: "three" })).toEqual({ decision: "deny", requestId: "req-3" });
  });

  it("defaults to the documented limit", () => {
    const memory = createAskSessionMemory();
    for (let index = 0; index < ASK_SESSION_LIMIT + 5; index += 1) {
      memory.remember("bash", { command: `c${index}` }, "allow", `req-${index}`);
    }
    expect(memory.size).toBe(ASK_SESSION_LIMIT);
  });

  it("never stores a malformed selection", () => {
    const memory = createAskSessionMemory();
    memory.remember("", {}, "allow", "req");
    memory.remember("bash", {}, "maybe" as never, "req");
    memory.remember("bash", {}, "allow", "");
    expect(memory.size).toBe(0);
  });

  it("clears every decision", () => {
    const memory = createAskSessionMemory();
    memory.remember("bash", {}, "allow", "req");
    memory.clear();
    expect(memory.lookup("bash", {})).toBeUndefined();
  });
});
