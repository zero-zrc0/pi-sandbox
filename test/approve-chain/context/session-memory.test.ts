/**
 * Phase 11 reviewer session memory.
 *
 * Every fixture is a real host entry shape (`SessionEntry`, `SessionProjection`,
 * `AssistantMessage`, `ToolResultMessage`, ...). The host reader and the clock
 * are injected fakes; no module internals are mocked. Expected values are
 * worked examples written from the spec, never recomputed from the
 * implementation.
 */
import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type {
  BranchSummaryEntry,
  CompactionEntry,
  CustomEntry,
  CustomMessageEntry,
  ModelChangeEntry,
  ProjectedSessionEntry,
  SessionEntry,
  SessionInfoEntry,
  SessionMessageEntry,
  SessionProjection,
  ThinkingLevelChangeEntry,
} from "@earendil-works/pi-coding-agent";
import type {
  AssistantMessage,
  SystemMessage,
  TextContent,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  REVIEW_MEMORY_LIMITS as SHARED_LIMITS,
  type ReviewView,
} from "#approve-chain/services/context/types";
import {
  createReviewerSessionMemory,
  REVIEW_MEMORY_LIMITS,
  type ReviewerHostSession,
  type ReviewerSessionMemory,
} from "#approve-chain/services/context/session-memory";
import { createReviewerContextStore } from "#approve-chain/services/context/store";

// ---------------------------------------------------------------------------
// Real host fixture helpers
// ---------------------------------------------------------------------------

const ENTRY_STAMP = "2026-01-01T00:00:00.000Z";
const MESSAGE_STAMP = 1_000;

function messageEntry(
  id: string,
  message: SessionMessageEntry["message"],
  parentId: string | null = null,
): SessionMessageEntry {
  return { type: "message", id, parentId, timestamp: ENTRY_STAMP, message };
}

function userMessage(content: UserMessage["content"]): UserMessage {
  return { role: "user", content, timestamp: MESSAGE_STAMP };
}

function messageUsage(): AssistantMessage["usage"] {
  return {
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function assistantMessage(
  content: AssistantMessage["content"],
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: messageUsage(),
    stopReason: "toolUse",
    timestamp: MESSAGE_STAMP,
    ...overrides,
  };
}

function toolCall(id: string, name: string, args: unknown): ToolCall {
  return { type: "toolCall", id, name, arguments: args as ToolCall["arguments"] };
}

function toolResultMessage(
  toolCallId: string,
  toolName: string,
  text: string,
  overrides: Partial<ToolResultMessage> = {},
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: MESSAGE_STAMP,
    ...overrides,
  };
}

function systemMessage(content: string | TextContent[]): SystemMessage {
  return { role: "system", content, timestamp: MESSAGE_STAMP };
}

function compactionEntry(
  id: string,
  summary: string,
  overrides: Partial<CompactionEntry> = {},
): CompactionEntry {
  return {
    type: "compaction",
    id,
    parentId: null,
    timestamp: ENTRY_STAMP,
    summary,
    firstKeptEntryId: "kept-1",
    tokensBefore: 1_234,
    ...overrides,
  };
}

function branchSummaryEntry(id: string, summary: string): BranchSummaryEntry {
  return {
    type: "branch_summary",
    id,
    parentId: null,
    timestamp: ENTRY_STAMP,
    fromId: "abandoned-leaf",
    summary,
  };
}

function customMessageEntry(id: string, content: CustomMessageEntry["content"]): CustomMessageEntry {
  return {
    type: "custom_message",
    id,
    parentId: null,
    timestamp: ENTRY_STAMP,
    customType: "test-extension",
    content,
    display: true,
  };
}

type UsageEntryFixture = Extract<SessionEntry, { type: "usage" }>;
type LabelEntryFixture = Extract<SessionEntry, { type: "label" }>;

function usageEntry(id: string): UsageEntryFixture {
  return {
    type: "usage",
    id,
    parentId: null,
    timestamp: ENTRY_STAMP,
    kind: "cache_warm",
    provider: "anthropic",
    model: "test-model",
    usage: messageUsage(),
  };
}

function modelChangeEntry(id: string): ModelChangeEntry {
  return {
    type: "model_change",
    id,
    parentId: null,
    timestamp: ENTRY_STAMP,
    provider: "anthropic",
    modelId: "other-model",
  };
}

function thinkingLevelChangeEntry(id: string): ThinkingLevelChangeEntry {
  return {
    type: "thinking_level_change",
    id,
    parentId: null,
    timestamp: ENTRY_STAMP,
    thinkingLevel: "high",
  };
}

function labelEntry(id: string, targetId: string): LabelEntryFixture {
  return { type: "label", id, parentId: null, timestamp: ENTRY_STAMP, targetId, label: "bookmark" };
}

function sessionInfoEntry(id: string): SessionInfoEntry {
  return { type: "session_info", id, parentId: null, timestamp: ENTRY_STAMP, name: "named session" };
}

function customEntry(id: string): CustomEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: ENTRY_STAMP,
    customType: "test-extension",
    data: { hidden: true },
  };
}

// ---------------------------------------------------------------------------
// Injected host reader
// ---------------------------------------------------------------------------

type ProjectedMessage = SessionProjection["entries"][number]["messages"][number];

function projectedMessages(entry: SessionEntry): ProjectedMessage[] {
  switch (entry.type) {
    case "message":
      return [entry.message];
    case "custom_message":
      return [{
        role: "custom",
        customType: entry.customType,
        content: entry.content,
        display: entry.display,
        timestamp: MESSAGE_STAMP,
      }];
    case "compaction":
      return [{
        role: "compactionSummary",
        summary: entry.summary,
        tokensBefore: entry.tokensBefore,
        timestamp: MESSAGE_STAMP,
      }];
    case "branch_summary":
      return [{
        role: "branchSummary",
        summary: entry.summary,
        fromId: entry.fromId,
        timestamp: MESSAGE_STAMP,
      }];
    default:
      return [];
  }
}

/** Identity projection: every branch entry keeps its raw contribution. */
function identityProjection(branch: readonly SessionEntry[]): SessionProjection {
  const entries: ProjectedSessionEntry[] = branch.map((entry) => ({
    sourceEntry: entry,
    messages: projectedMessages(entry),
  }));
  return {
    entries,
    messages: entries.flatMap((entry) => entry.messages),
    thinkingLevel: "off",
    model: { provider: "anthropic", modelId: "test-model" },
  };
}

class FakeHostState {
  sessionId: string;
  leafId: string | null = null;
  readonly byId = new Map<string, SessionEntry>();
  readonly reads: string[] = [];
  projectionMode: "identity" | "none" | "throw";
  fixedProjection: SessionProjection | undefined;
  readonly throwing = new Set<string>();

  constructor(options: { sessionId?: string; projection?: "identity" | "none" | "throw" } = {}) {
    this.sessionId = options.sessionId ?? "session-1";
    this.projectionMode = options.projection ?? "identity";
  }

  /** Append a child of the current leaf and advance the leaf. */
  append<T extends SessionEntry>(entry: T): T {
    const next = { ...entry, parentId: this.leafId } as T;
    this.byId.set(next.id, next);
    this.leafId = next.id;
    return next;
  }

  /** Insert an entry without moving the leaf (broken chain / branch fixtures). */
  insert(entry: SessionEntry): void {
    this.byId.set(entry.id, entry);
  }

  setLeaf(leafId: string | null): void {
    this.leafId = leafId;
  }

  /** Root-to-leaf path of the current (or given) leaf. */
  branch(fromId?: string | null): SessionEntry[] {
    let cursor = fromId === undefined ? this.leafId : fromId;
    const path: SessionEntry[] = [];
    const seen = new Set<string>();
    while (cursor !== null && cursor !== undefined) {
      const entry = this.byId.get(cursor);
      if (entry === undefined || seen.has(entry.id)) break;
      seen.add(entry.id);
      path.push(entry);
      cursor = entry.parentId;
    }
    return path.reverse();
  }

  projection(): SessionProjection {
    return this.fixedProjection ?? identityProjection(this.branch());
  }
}

function reader(state: FakeHostState): ReviewerHostSession {
  const guard = (name: string): void => {
    state.reads.push(name);
    if (state.throwing.has(name)) throw new Error(`host ${name} failed`);
  };
  const base: ReviewerHostSession = {
    getSessionId: () => {
      guard("getSessionId");
      return state.sessionId;
    },
    getLeafId: () => {
      guard("getLeafId");
      return state.leafId;
    },
    getEntry: (id) => {
      guard("getEntry");
      return state.byId.get(id);
    },
    getBranch: (fromId) => {
      guard("getBranch");
      return state.branch(fromId);
    },
    getEntries: () => {
      guard("getEntries");
      return [...state.byId.values()];
    },
  };
  if (state.projectionMode === "none") return base;
  return {
    ...base,
    buildSessionProjection: () => {
      guard("buildSessionProjection");
      if (state.projectionMode === "throw") throw new Error("host projection failed");
      return state.projection();
    },
  };
}

function createMemory(
  state: FakeHostState,
  options: { now?: () => number; limits?: Record<string, number> } = {},
): ReviewerSessionMemory {
  return createReviewerSessionMemory({
    host: reader(state),
    now: options.now ?? (() => 1),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  });
}

function captureView(memory: ReviewerSessionMemory, owner = "owner-1") {
  const result = memory.capture(owner);
  if (!result.ok) throw new Error(`capture failed: ${result.reason}`);
  return result;
}

function failureOf(memory: ReviewerSessionMemory, owner = "owner-1"): string {
  const result = memory.capture(owner);
  return result.ok ? "ok" : result.reason;
}

// ---------------------------------------------------------------------------
// §1/§2 initialization
// ---------------------------------------------------------------------------

describe("session memory initialization", () => {
  it("initializes from the host projection and publishes a frozen view with manifest and authorization", () => {
    const state = new FakeHostState({ projection: "identity" });
    state.append(messageEntry("u1", userMessage("please list the files")));
    state.append(messageEntry("a1", assistantMessage([
      { type: "text", text: "listing" },
      toolCall("call-1", "bash", { command: "ls" }),
    ])));
    const memory = createMemory(state);
    const result = captureView(memory);

    expect(result.view.owner).toBe("owner-1");
    expect(result.view.sessionId).toBe("session-1");
    expect(result.view.leafId).toBe("a1");
    expect(result.view.branchRootId).toBe("u1");
    expect(result.view.historyVersion).toBe(0);
    expect(result.view.captureSeq).toBe(1);
    expect(result.view.degraded).toBe(false);
    expect(result.view.transcript.map((entry) => [entry.entryKey, entry.kind, entry.content])).toEqual([
      ["u1:user:0", "user", "please list the files"],
      ["a1:assistant:0", "assistant", "listing"],
      ["call:call-1", "tool_call", { command: "ls" }],
    ]);
    expect(result.view.manifest).toEqual({
      stepKey: "step-a1",
      sourceEntryId: "a1",
      revision: 0,
      complete: true,
      directCalls: [{
        toolCallId: "call-1",
        toolName: "bash",
        arguments: { command: "ls" },
      }],
    });
    expect(result.view.authorization).toEqual([
      { id: "auth:u1", sourceEntryId: "u1", text: "please list the files" },
    ]);
    expect(result.revisions).toEqual({ owner: 0, navigation: 0, authorization: 0 });
  });

  it("freezes the view, its transcript entries, authorization and manifest", () => {
    const state = new FakeHostState();
    state.append(messageEntry("u1", userMessage("go")));
    state.append(messageEntry("a1", assistantMessage([toolCall("call-1", "bash", { command: "ls" })])));
    const { view } = captureView(createMemory(state));

    expect(Object.isFrozen(view)).toBe(true);
    expect(Object.isFrozen(view.transcript)).toBe(true);
    expect(Object.isFrozen(view.transcript[0])).toBe(true);
    expect(Object.isFrozen(view.authorization)).toBe(true);
    expect(Object.isFrozen(view.authorization[0])).toBe(true);
    expect(Object.isFrozen(view.manifest)).toBe(true);
    expect(Object.isFrozen(view.manifest?.directCalls)).toBe(true);
    expect(Object.isFrozen(view.manifest?.directCalls[0]?.arguments)).toBe(true);
  });

  it("publishes an empty, non-degraded view for an empty session when the host has a projection", () => {
    const state = new FakeHostState({ projection: "identity" });
    const { view } = captureView(createMemory(state));

    expect(view.transcript).toEqual([]);
    expect(view.authorization).toEqual([]);
    expect(view.manifest).toBeUndefined();
    expect(view.degraded).toBe(false);
    expect(view.leafId).toBe("");
    expect(view.branchRootId).toBe("");
  });

  it("initializes a projection-less empty session in declared degraded mode", () => {
    const state = new FakeHostState({ projection: "none" });
    const memory = createMemory(state);
    const { view } = captureView(memory);

    expect(view.degraded).toBe(true);
    expect(memory.degraded).toBe(true);
    expect(view.historyVersion).toBe(0);
    expect(view.captureSeq).toBe(1);
    expect(view.leafId).toBe("");
    expect(view.branchRootId).toBe("");
    expect(view.manifest).toBeUndefined();
    expect(view.authorization).toEqual([]);
    expect(view.transcript).toHaveLength(1);
    expect(view.transcript[0]?.entryKey).toBe("environment:degraded");
    expect(view.transcript[0]?.kind).toBe("environment_checkpoint");
    expect(view.transcript[0]?.content).toContain("not part of the reviewed history");
  });

  it("fails initialization with projection-unavailable for a non-empty projection-less session", () => {
    const state = new FakeHostState({ projection: "none" });
    state.append(messageEntry("u1", userMessage("hello")));
    const memory = createMemory(state);

    expect(memory.capture("owner-1")).toEqual({ ok: false, reason: "projection-unavailable" });
    expect(memory.initialized).toBe(false);
    expect(memory.state().failure).toBe("projection-unavailable");
    expect(memory.capture("owner-1")).toEqual({ ok: false, reason: "projection-unavailable" });
  });

  it("fails initialization with projection-unavailable when an empty branch still has a leaf", () => {
    const state = new FakeHostState({ projection: "none" });
    state.setLeaf("ghost-leaf");
    const memory = createMemory(state);
    expect(memory.capture("owner-1")).toEqual({ ok: false, reason: "projection-unavailable" });
  });

  it("fails with sync-failed when the host branch reader throws", () => {
    const state = new FakeHostState();
    state.append(messageEntry("u1", userMessage("hello")));
    state.throwing.add("getBranch");
    const memory = createMemory(state);

    expect(memory.capture("owner-1")).toEqual({ ok: false, reason: "sync-failed" });
    expect(memory.state().failure).toBe("sync-failed");
    expect(failureOf(memory)).toBe("sync-failed");
  });

  it("fails with sync-failed when the host projection throws", () => {
    const state = new FakeHostState({ projection: "throw" });
    state.append(messageEntry("u1", userMessage("hello")));
    const memory = createMemory(state);
    expect(memory.capture("owner-1")).toEqual({ ok: false, reason: "sync-failed" });
  });

  it("fails with sync-failed when the host reports an empty session id", () => {
    const state = new FakeHostState({ sessionId: "" });
    const memory = createMemory(state);
    expect(memory.capture("owner-1")).toEqual({ ok: false, reason: "sync-failed" });
  });

  it("rejects an empty owner without poisoning the memory", () => {
    const state = new FakeHostState();
    state.append(messageEntry("u1", userMessage("hi")));
    const memory = createMemory(state);

    expect(memory.capture("")).toEqual({ ok: false, reason: "invalid-owner" });
    expect(memory.capture("   ")).toEqual({ ok: false, reason: "invalid-owner" });
    expect(memory.state().failure).toBeUndefined();
    expect(memory.initialized).toBe(false);
    expect(memory.capture("owner-1").ok).toBe(true);
  });

  it("rejects a different owner after initialization without publishing", () => {
    const state = new FakeHostState();
    state.append(messageEntry("u1", userMessage("hi")));
    const memory = createMemory(state);
    const first = captureView(memory);

    expect(memory.capture("owner-2")).toEqual({ ok: false, reason: "invalid-owner" });
    expect(memory.state().view).toBe(first.view);
    expect(memory.state().failure).toBeUndefined();
  });

  it("state() before the first capture is uninitialized", () => {
    const memory = createMemory(new FakeHostState());
    expect(memory.initialized).toBe(false);
    expect(memory.disposed).toBe(false);
    expect(memory.degraded).toBe(false);
    expect(memory.state()).toEqual({
      initialized: false,
      disposed: false,
      degraded: false,
      failure: undefined,
      view: undefined,
      historyVersion: 0,
      captureSeq: 0,
    });
  });

  it("state() reports the published view and counters", () => {
    const state = new FakeHostState();
    state.append(messageEntry("u1", userMessage("hi")));
    const memory = createMemory(state);
    const { view } = captureView(memory);
    const snapshot = memory.state();

    expect(snapshot.initialized).toBe(true);
    expect(snapshot.failure).toBeUndefined();
    expect(snapshot.view).toBe(view);
    expect(snapshot.historyVersion).toBe(0);
    expect(snapshot.captureSeq).toBe(1);
    expect(Object.isFrozen(snapshot)).toBe(true);
  });

  it("reuses the exact same view object while the host leaf is unchanged", () => {
    const state = new FakeHostState();
    state.append(messageEntry("u1", userMessage("hi")));
    const memory = createMemory(state);
    const first = captureView(memory);
    const second = captureView(memory);

    expect(second.view).toBe(first.view);
    expect(second.revisions).toEqual(first.revisions);
    expect(memory.state().captureSeq).toBe(1);
  });

  it("re-exports the shared REVIEW_MEMORY_LIMITS object", () => {
    expect(REVIEW_MEMORY_LIMITS).toBe(SHARED_LIMITS);
    expect(REVIEW_MEMORY_LIMITS.maxTranscriptEntries).toBe(8_192);
    expect(REVIEW_MEMORY_LIMITS.maxAuthorizationEntries).toBe(2_048);
    expect(REVIEW_MEMORY_LIMITS.maxViewBytes).toBe(16 * 1024 * 1024);
    expect(REVIEW_MEMORY_LIMITS.maxIncrementalEntries).toBe(4_096);
  });
});

// ---------------------------------------------------------------------------
// Lifecycle: dispose
// ---------------------------------------------------------------------------

describe("session memory dispose", () => {
  it("dispose clears the view, counters and host reader", () => {
    const state = new FakeHostState();
    state.append(messageEntry("u1", userMessage("hi")));
    const memory = createMemory(state);
    captureView(memory);
    memory.noteUserInput("next");
    memory.requestHistoryRebuild();

    memory.dispose();
    expect(memory.disposed).toBe(true);
    expect(memory.initialized).toBe(false);
    expect(memory.degraded).toBe(false);
    expect(memory.state()).toEqual({
      initialized: false,
      disposed: true,
      degraded: false,
      failure: undefined,
      view: undefined,
      historyVersion: 0,
      captureSeq: 0,
    });
  });

  it("fails every capture after dispose with disposed", () => {
    const memory = createMemory(new FakeHostState());
    memory.dispose();
    expect(memory.capture("owner-1")).toEqual({ ok: false, reason: "disposed" });
    expect(memory.capture("")).toEqual({ ok: false, reason: "disposed" });
  });

  it("is idempotent and ignores notes after dispose", () => {
    const memory = createMemory(new FakeHostState());
    memory.dispose();
    memory.dispose();
    memory.noteUserInput("ignored");
    memory.noteNavigation();
    memory.requestHistoryRebuild();
    expect(memory.capture("owner-1")).toEqual({ ok: false, reason: "disposed" });
  });

  it("never consults the host reader after dispose", () => {
    const state = new FakeHostState();
    state.append(messageEntry("u1", userMessage("hi")));
    const memory = createMemory(state);
    captureView(memory);
    memory.dispose();
    state.reads.length = 0;
    expect(memory.capture("owner-1")).toEqual({ ok: false, reason: "disposed" });
    expect(state.reads).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// §4 revisions
// ---------------------------------------------------------------------------

function seededMemory(
  state: FakeHostState,
  options: { now?: () => number; limits?: Record<string, number> } = {},
): ReviewerSessionMemory {
  state.append(messageEntry("u1", userMessage("first request")));
  state.append(messageEntry("a1", assistantMessage([{ type: "text", text: "first answer" }])));
  return createMemory(state, options);
}

describe("session revisions", () => {
  it("advances the authorization revision on user input and reports it from the next capture", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    const first = captureView(memory);
    memory.noteUserInput("second request");
    const second = captureView(memory);

    expect(second.revisions).toEqual({ owner: 0, navigation: 0, authorization: 1 });
    expect(second.view).toBe(first.view);
  });

  it("advances the authorization revision once per notified input", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    memory.noteUserInput("one");
    memory.noteUserInput("two");
    expect(captureView(memory).revisions.authorization).toBe(2);
  });

  it("advances the navigation revision on navigation", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    memory.noteNavigation();
    expect(captureView(memory).revisions).toEqual({ owner: 0, navigation: 1, authorization: 0 });
  });

  it("applies notifications made before the first capture to the initial revisions", () => {
    const state = new FakeHostState();
    state.append(messageEntry("u1", userMessage("first request")));
    const memory = createMemory(state);
    memory.noteUserInput("queued");
    memory.noteNavigation();
    expect(captureView(memory).revisions).toEqual({ owner: 0, navigation: 1, authorization: 1 });
  });

  it("does not infer a notified user entry twice: it advances the authorization revision once", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    memory.noteUserInput("second request");
    state.append(messageEntry("u2", userMessage("second request")));
    const second = captureView(memory);

    expect(second.revisions.authorization).toBe(1);
    expect(second.view.authorization.map((entry) => entry.id)).toEqual(["auth:u1", "auth:u2"]);
  });

  it("advances the authorization revision when an unnotified user entry joins the branch", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.append(messageEntry("u2", userMessage("second request")));
    expect(captureView(memory).revisions.authorization).toBe(1);
  });

  it("advances the navigation revision when the leaf moves to a different branch without a notification", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.setLeaf("u1");
    state.append(messageEntry("a1b", assistantMessage([{ type: "text", text: "other branch" }])));
    const second = captureView(memory);

    expect(second.view.historyVersion).toBe(1);
    expect(second.revisions).toEqual({ owner: 0, navigation: 1, authorization: 0 });
  });

  it("does not treat a notified branch switch as an extra navigation revision", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    memory.noteNavigation();
    state.setLeaf("u1");
    state.append(messageEntry("a1b", assistantMessage([{ type: "text", text: "other branch" }])));
    expect(captureView(memory).revisions.navigation).toBe(1);
  });

  it("does not treat a descendant rebuild as navigation", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.append(compactionEntry("cp1", "compacted history"));
    const second = captureView(memory);

    expect(second.view.historyVersion).toBe(1);
    expect(second.revisions.navigation).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// §4 requested rebuilds and capture sequencing
// ---------------------------------------------------------------------------

describe("history rebuild requests", () => {
  it("defers a requested rebuild until the next capture", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    const first = captureView(memory);
    memory.requestHistoryRebuild();

    expect(memory.state().historyVersion).toBe(0);
    expect(memory.state().captureSeq).toBe(1);
    const second = captureView(memory);
    expect(second.view).not.toBe(first.view);
    expect(second.view.historyVersion).toBe(1);
    expect(second.view.captureSeq).toBe(2);
    expect(second.view.transcript).toEqual(first.view.transcript);
    expect(second.view.authorization).toEqual(first.view.authorization);
  });

  it("performs exactly one rebuild for repeated requests before a capture", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    memory.requestHistoryRebuild();
    memory.requestHistoryRebuild();
    expect(captureView(memory).view.historyVersion).toBe(1);
  });

  it("consumes the rebuild request once", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    memory.requestHistoryRebuild();
    const rebuilt = captureView(memory);
    const third = captureView(memory);
    expect(third.view).toBe(rebuilt.view);
    expect(third.view.historyVersion).toBe(1);
  });

  it("increments captureSeq on every publish and historyVersion only on a rebuild", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);

    expect(captureView(memory).view.captureSeq).toBe(1);
    state.append(messageEntry("a2", assistantMessage([{ type: "text", text: "next" }])));
    const appended = captureView(memory);
    expect(appended.view.captureSeq).toBe(2);
    expect(appended.view.historyVersion).toBe(0);
    memory.requestHistoryRebuild();
    const rebuilt = captureView(memory);
    expect(rebuilt.view.captureSeq).toBe(3);
    expect(rebuilt.view.historyVersion).toBe(1);
    state.append(messageEntry("a3", assistantMessage([{ type: "text", text: "again" }])));
    const appendedAgain = captureView(memory);
    expect(appendedAgain.view.captureSeq).toBe(4);
    expect(appendedAgain.view.historyVersion).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// §4 incremental suffix synchronization
// ---------------------------------------------------------------------------

describe("incremental suffix synchronization", () => {
  it("keeps unexecuted calls out of the window until their results arrive", () => {
    const state = new FakeHostState();
    state.append(messageEntry("u1", userMessage("read the file")));
    state.append(messageEntry("a1", assistantMessage([toolCall("read-1", "read", { path: "file.txt" })])));
    const memory = createMemory(state);
    const store = createReviewerContextStore();
    const select = () => {
      const captured = captureView(memory);
      return store.begin({ consumer: "reviewer", facts: { view: captured.view, mode: "auto-review",
        revisions: { ...captured.revisions, configuration: 0, intent: 0 } } });
    };
    const pending = select();
    if (!pending.ok) throw new Error("selection failed");
    expect(pending.selection.evidence.map(entry => entry.id)).not.toContain("call:read-1");
    state.append(messageEntry("r1", toolResultMessage("read-1", "read", "file contents")));
    const completed = select();
    if (!completed.ok) throw new Error("selection failed");
    expect(completed.selection.evidence.map(entry => entry.id)).toEqual(["auth:u1", "call:read-1", "result:read-1"]);
  });

  it("appends a real session capture to the reviewer window and rebuilds after history changes", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    const store = createReviewerContextStore();
    const first = captureView(memory);
    const select = (capture: typeof first) => store.begin({ consumer: "reviewer", facts: {
      view: capture.view, mode: "auto-review", revisions: { ...capture.revisions, configuration: 0, intent: 0 },
    } });
    const initial = select(first);
    state.append(messageEntry("u2", userMessage("second request")));
    state.append(messageEntry("a2", assistantMessage([{ type: "text", text: "second answer" }])));
    const later = captureView(memory);
    const appended = select(later);
    if (!initial.ok || !appended.ok) throw new Error("selection failed");
    expect(appended.selection.update).toBe("append");
    expect(appended.selection.evidence.map(entry => entry.text)).toEqual([
      "first request", "first answer", "second request", "second answer",
    ]);
    expect(appended.selection.evidence[0]).toBe(initial.selection.evidence[0]);
    memory.requestHistoryRebuild();
    const rebuilt = select(captureView(memory));
    expect(rebuilt.ok && rebuilt.selection.update).toBe("full");
  });

  it("appends a user message to authorization and the chronological transcript", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    const first = captureView(memory);
    state.append(messageEntry("u2", userMessage("second request")));
    const second = captureView(memory);

    expect(second.view).not.toBe(first.view);
    expect(second.view.captureSeq).toBe(2);
    expect(second.view.historyVersion).toBe(0);
    expect(second.view.leafId).toBe("u2");
    expect(second.view.authorization).toEqual([
      { id: "auth:u1", sourceEntryId: "u1", text: "first request" },
      { id: "auth:u2", sourceEntryId: "u2", text: "second request" },
    ]);
    expect(second.view.transcript.map((entry) => entry.entryKey))
      .toEqual([...first.view.transcript.map((entry) => entry.entryKey), "u2:user:0"]);
  });

  it("appends an image-only user message to the current position in the reviewer window", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    const store = createReviewerContextStore();
    const select = () => {
      const captured = captureView(memory);
      return store.begin({ consumer: "reviewer", facts: { view: captured.view, mode: "auto-review",
        revisions: { ...captured.revisions, configuration: 0, intent: 0 } } });
    };
    expect(select().ok).toBe(true);
    state.append(messageEntry("u2", userMessage([{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }])));
    const appended = select();
    if (!appended.ok) throw new Error("selection failed");
    expect(appended.selection.evidence.map(entry => entry.text)).toEqual(["first request", "first answer", "【image】"]);
    expect(appended.selection.authorization.at(-1)?.images).toHaveLength(1);
  });

  it("appends an assistant message and refreshes the step manifest", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    const first = captureView(memory);
    state.append(messageEntry("a2", assistantMessage([
      { type: "text", text: "second answer" },
      toolCall("call-2", "read", { path: "a.txt" }),
    ])));
    const second = captureView(memory);

    expect(second.view.transcript.map((entry) => entry.entryKey)).toEqual([
      ...first.view.transcript.map((entry) => entry.entryKey),
      "a2:assistant:0",
      "call:call-2",
    ]);
    expect(second.view.manifest).toEqual({
      stepKey: "step-a2",
      sourceEntryId: "a2",
      revision: 0,
      complete: true,
      directCalls: [{
        toolCallId: "call-2",
        toolName: "read",
        arguments: { path: "a.txt" },
      }],
    });
    expect(second.view.historyVersion).toBe(0);
  });

  it("appends a tool result without changing the step manifest", () => {
    const state = new FakeHostState();
    state.append(messageEntry("u1", userMessage("read it")));
    state.append(messageEntry("a1", assistantMessage([toolCall("call-1", "read", { path: "a.txt" })])));
    const memory = createMemory(state);
    const first = captureView(memory);
    state.append(messageEntry("r1", toolResultMessage("call-1", "read", "file contents")));
    const second = captureView(memory);

    expect(second.view.transcript.map((entry) => [entry.entryKey, entry.kind, entry.content])).toEqual([
      ...first.view.transcript.map((entry) => [entry.entryKey, entry.kind, entry.content]),
      ["result:call-1", "tool_result", "file contents"],
    ]);
    expect(second.view.manifest).toEqual(first.view.manifest);
  });

  it("appends a system message as an environment checkpoint", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.append(messageEntry("s1", systemMessage("tools changed")));
    const entries = captureView(memory).view.transcript;
    expect(entries[entries.length - 1]).toMatchObject({
      entryKey: "s1:environment_checkpoint:0",
      kind: "environment_checkpoint",
      content: "tools changed",
    });
  });

  it("appends a custom message as an extension entry", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.append(customMessageEntry("cm1", [{ type: "text", text: "extension says" }]));
    const entries = captureView(memory).view.transcript;
    expect(entries[entries.length - 1]).toMatchObject({
      entryKey: "cm1:extension:0",
      kind: "extension",
      content: "extension says",
    });
  });

  it("appends a batch of suffix entries in branch order", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.append(messageEntry("u2", userMessage("second request")));
    state.append(messageEntry("a2", assistantMessage([{ type: "text", text: "second answer" }])));
    state.append(messageEntry("r2", toolResultMessage("call-9", "bash", "done")));
    const second = captureView(memory);

    expect(second.view.authorization.map((entry) => entry.id)).toEqual(["auth:u1", "auth:u2"]);
    expect(second.view.transcript.slice(2).map((entry) => entry.entryKey)).toEqual([
      "u2:user:0",
      "a2:assistant:0",
      "result:call-9",
    ]);
  });

  it("publishes a new view for state-only suffix entries without changing the history", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    const first = captureView(memory);
    state.append(usageEntry("us1"));
    state.append(modelChangeEntry("mc1"));
    state.append(thinkingLevelChangeEntry("tl1"));
    state.append(labelEntry("lb1", "u1"));
    state.append(sessionInfoEntry("si1"));
    state.append(customEntry("cu1"));
    const second = captureView(memory);

    expect(second.view).not.toBe(first.view);
    expect(second.view.captureSeq).toBe(2);
    expect(second.view.historyVersion).toBe(0);
    expect(second.view.leafId).toBe("cu1");
    expect(second.view.transcript).toEqual(first.view.transcript);
    expect(second.view.authorization).toEqual(first.view.authorization);
  });

  it("produces the same history as a full rebuild for an append-only branch", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.append(messageEntry("a2", assistantMessage([
      { type: "text", text: "second answer" },
      toolCall("call-2", "read", { path: "a.txt" }),
    ])));
    state.append(messageEntry("r2", toolResultMessage("call-2", "read", "contents")));
    state.append(messageEntry("s2", systemMessage("environment note")));
    const incremental = captureView(memory).view;

    const fresh = new FakeHostState();
    for (const entry of state.branch()) fresh.append(entry);
    const rebuilt = captureView(createMemory(fresh)).view;

    expect(incremental.transcript).toEqual(rebuilt.transcript);
    expect(incremental.authorization).toEqual(rebuilt.authorization);
    expect(incremental.manifest).toEqual(rebuilt.manifest);
    expect(incremental.leafId).toBe(rebuilt.leafId);
    expect(incremental.branchRootId).toBe(rebuilt.branchRootId);
  });

  it("keeps an empty user message out of authorization but still publishes the new leaf", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    const first = captureView(memory);
    state.append(messageEntry("u2", userMessage("   ")));
    const second = captureView(memory);

    expect(second.view.captureSeq).toBe(2);
    expect(second.view.leafId).toBe("u2");
    expect(second.view.authorization).toEqual(first.view.authorization);
  });

  it("falls back to a full rebuild when the parent chain is broken", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.insert({
      type: "message",
      id: "x1",
      parentId: "missing-parent",
      timestamp: ENTRY_STAMP,
      message: userMessage("orphan"),
    });
    state.setLeaf("x1");
    const second = captureView(memory);

    expect(second.view.historyVersion).toBe(1);
    expect(second.view.leafId).toBe("x1");
    expect(second.view.branchRootId).toBe("x1");
    expect(second.view.transcript.map((entry) => entry.entryKey)).toEqual(["x1:user:0"]);
  });

  it("falls back to a full rebuild when the leaf moves to a different branch", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.setLeaf("u1");
    state.append(messageEntry("a1b", assistantMessage([{ type: "text", text: "other branch" }])));
    const second = captureView(memory);

    expect(second.view.historyVersion).toBe(1);
    expect(second.view.transcript.map((entry) => entry.entryKey)).toEqual([
      "u1:user:0",
      "a1b:assistant:0",
    ]);
  });

  it("rebuilds when the appended suffix exceeds maxIncrementalEntries", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state, { limits: { maxIncrementalEntries: 2 } });
    captureView(memory);
    state.append(usageEntry("us1"));
    state.append(usageEntry("us2"));
    state.append(usageEntry("us3"));
    const second = captureView(memory);

    expect(second.view.historyVersion).toBe(1);
    expect(second.view.leafId).toBe("us3");
  });

  it("appends incrementally when the suffix exactly reaches maxIncrementalEntries", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state, { limits: { maxIncrementalEntries: 2 } });
    captureView(memory);
    state.append(usageEntry("us1"));
    state.append(usageEntry("us2"));
    const second = captureView(memory);

    expect(second.view.historyVersion).toBe(0);
    expect(second.view.captureSeq).toBe(2);
    expect(second.view.leafId).toBe("us2");
  });

  it("rebuilds when a compaction entry joins the suffix and maps it to a parent summary", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.append(compactionEntry("cp1", "compacted history"));
    const second = captureView(memory);

    expect(second.view.historyVersion).toBe(1);
    expect(second.view.transcript.map((entry) => [entry.entryKey, entry.kind, entry.content])).toEqual([
      ["u1:user:0", "user", "first request"],
      ["a1:assistant:0", "assistant", "first answer"],
      ["cp1:parent_summary:0", "parent_summary", "compacted history"],
    ]);
  });

  it("rebuilds when a branch summary joins the suffix", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.append(branchSummaryEntry("bs1", "abandoned branch summary"));
    const second = captureView(memory);

    expect(second.view.historyVersion).toBe(1);
    expect(second.view.transcript[second.view.transcript.length - 1]).toMatchObject({
      entryKey: "bs1:branch_summary:0",
      kind: "branch_summary",
      content: "abandoned branch summary",
    });
  });

  it("rebuilds when a context edit joins the suffix and marks the edited entry", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.append({
      type: "context_edit",
      id: "ce1",
      parentId: null,
      timestamp: ENTRY_STAMP,
      targetId: "u1",
      replacement: { content: "edited wording" },
    });
    const second = captureView(memory);

    expect(second.view.historyVersion).toBe(1);
    const userEntry = second.view.transcript[0];
    expect(userEntry).toMatchObject({
      entryKey: "u1:extension:context-edit",
      kind: "extension",
      content: expect.stringContaining("first request"),
      edited: true,
    });
  });

  it("fails fatal for an unknown entry type in the suffix", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.append({ type: "future_entry", id: "f1", parentId: null, timestamp: ENTRY_STAMP } as unknown as SessionEntry);
    expect(failureOf(memory)).toBe("fatal");
    expect(memory.state().failure).toBe("fatal");
  });

  it("fails fatal for an unknown message role in the suffix", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    state.append(messageEntry("m1", { role: "bogus" } as unknown as UserMessage));
    expect(failureOf(memory)).toBe("fatal");
  });

  it("fails fatal for an unknown entry type during a full rebuild", () => {
    const state = new FakeHostState();
    state.append({ type: "future_entry", id: "f1", parentId: null, timestamp: ENTRY_STAMP } as unknown as SessionEntry);
    const memory = createMemory(state);
    expect(failureOf(memory)).toBe("fatal");
    expect(memory.initialized).toBe(false);
  });

  it("fails fatal for an unknown message role during a full rebuild", () => {
    const state = new FakeHostState();
    state.append(messageEntry("m1", { role: "bogus" } as unknown as UserMessage));
    const memory = createMemory(state);
    expect(failureOf(memory)).toBe("fatal");
  });

  it("keeps a pending rebuild request across a rejected capture", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    captureView(memory);
    memory.requestHistoryRebuild();
    expect(memory.capture("someone-else")).toEqual({ ok: false, reason: "invalid-owner" });
    expect(captureView(memory, "owner-1").view.historyVersion).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// §1 capacity limits
// ---------------------------------------------------------------------------

describe("snapshot validity", () => {
  it("reuses an unchanged view without sorting tool events again", () => {
    const state = new FakeHostState();
    state.append(messageEntry("a1", assistantMessage([{ type: "text", text: "first" }])));
    const memory = createMemory(state);
    const first = captureView(memory);
    const sort = vi.spyOn(Array.prototype, "sort");
    try {
      expect(captureView(memory).view).toBe(first.view);
      expect(sort).not.toHaveBeenCalled();
    } finally {
      sort.mockRestore();
    }
  });

  it("accepts appended messages but rejects a changed branch or authorization", () => {
    const state = new FakeHostState();
    state.append(messageEntry("a1", assistantMessage([{ type: "text", text: "first" }])));
    const memory = createMemory(state);
    const snapshot = captureView(memory);
    state.append(messageEntry("a2", assistantMessage([{ type: "text", text: "queued" }])));
    expect(memory.isCurrent("owner-1", snapshot.view, snapshot.revisions)).toBe(true);
    state.insert(messageEntry("other", assistantMessage([{ type: "text", text: "other branch" }])));
    state.setLeaf("other");
    expect(memory.isCurrent("owner-1", snapshot.view, snapshot.revisions)).toBe(false);
    state.setLeaf("a2");
    memory.noteUserInput("new authorization");
    expect(memory.isCurrent("owner-1", snapshot.view, snapshot.revisions)).toBe(false);
  });
});

describe("session history retention", () => {
  it("keeps user and assistant history for later model-specific window selection", () => {
    const state = new FakeHostState();
    state.append(messageEntry("u1", userMessage("first")));
    state.append(messageEntry("a1", assistantMessage([{ type: "text", text: "answer" }])));
    state.append(messageEntry("u2", userMessage("second")));
    const memory = createMemory(state, { limits: { maxAuthorizationEntries: 1, maxTranscriptEntries: 1, maxViewBytes: 16 } });
    const view = captureView(memory).view;
    expect(view.authorization.map(entry => entry.text)).toEqual(["first", "second"]);
    expect(view.transcript.map(entry => entry.entryKey)).toEqual(["u1:user:0", "a1:assistant:0", "u2:user:0"]);
    state.append(messageEntry("a2", assistantMessage([{ type: "text", text: "new answer" }])));
    expect(captureView(memory).view.transcript.map(entry => entry.entryKey)).toEqual(["u1:user:0", "a1:assistant:0", "u2:user:0", "a2:assistant:0"]);
  });
});

describe("persisted tool history", () => {
  it("reads persisted nested calls and results incrementally and after rebuilding", () => {
    const state = new FakeHostState();
    state.append(messageEntry("u1", userMessage("run it")));
    state.append(messageEntry("a1", assistantMessage([toolCall("call-1", "bash", { command: "ls" })])));
    const memory = createMemory(state);
    const before = captureView(memory).view;
    expect(before.transcript.some(entry => entry.tool?.callId === "nested-1")).toBe(false);
    state.append(messageEntry("r1", toolResultMessage("call-1", "bash", "done", {
      nestedCalls: {
        calls: [{ id: "nested-1", name: "grep", arguments: { pattern: "needle" }, status: "ok" }],
        complete: true,
      },
    })));
    const incremental = captureView(memory).view;
    const nested = incremental.transcript.filter(entry => entry.tool?.callId === "nested-1");
    expect(nested).toHaveLength(1);
    expect(nested[0]).toMatchObject({ entryKey: "call:nested-1", sourceEntryId: "r1", content: { pattern: "needle" } });
    expect(incremental.transcript.find(entry => entry.entryKey === "result:call-1"))
      .toMatchObject({ sourceEntryId: "r1", content: "done" });
    memory.requestHistoryRebuild();
    const rebuilt = captureView(memory).view;
    expect(rebuilt.transcript).toEqual(incremental.transcript);
    expect(rebuilt.historyVersion).toBe(incremental.historyVersion + 1);
  });

  it("fails when a projection-less session becomes non-empty", () => {
    const state = new FakeHostState({ projection: "none" });
    const memory = createMemory(state);
    captureView(memory);
    state.append(messageEntry("u1", userMessage("hello")));
    expect(memory.capture("owner-1")).toEqual({ ok: false, reason: "projection-unavailable" });
  });
});

describe("real Pi session history", () => {
  it("increments on append and rebuilds for edits, branch switches and compaction", () => {
    const host = SessionManager.inMemory();
    const userId = host.appendMessage(userMessage("original request"));
    const assistantId = host.appendMessage(assistantMessage([toolCall("read-1", "read", { path: "a" })]));
    const memory = createReviewerSessionMemory({ host });
    const initial = captureView(memory).view;

    host.appendMessage(toolResultMessage("read-1", "read", "persisted output"));
    const appended = captureView(memory).view;
    expect(appended.historyVersion).toBe(initial.historyVersion);
    expect(appended.transcript.find(entry => entry.entryKey === "result:read-1")?.content).toBe("persisted output");

    host.appendContextEdit(userId, { content: "edited request" });
    const edited = captureView(memory).view;
    expect(edited.historyVersion).toBe(appended.historyVersion + 1);
    expect(edited.authorization.map(entry => entry.text)).toContain("original request");
    expect(edited.transcript.some(entry => entry.kind === "extension" && entry.edited &&
      typeof entry.content === "string" && entry.content.includes("edited request"))).toBe(true);

    host.branch(assistantId);
    host.appendMessage(toolResultMessage("read-1", "read", "branch output"));
    const branched = captureView(memory).view;
    expect(branched.historyVersion).toBe(edited.historyVersion + 1);
    expect(branched.transcript.find(entry => entry.entryKey === "result:read-1")?.content).toBe("branch output");

    host.appendCompaction("summary of older work", assistantId, 100);
    const compacted = captureView(memory).view;
    expect(compacted.historyVersion).toBe(branched.historyVersion + 1);
    expect(compacted.transcript.some(entry => entry.kind === "parent_summary" && entry.content === "summary of older work")).toBe(true);
  });
});

describe("session identity changes", () => {
  it("fails the capture when the host reports a different session id, then recovers", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    const first = captureView(memory);
    state.sessionId = "session-2";
    expect(memory.capture("owner-1")).toEqual({ ok: false, reason: "fatal" });
    expect(memory.state().failure).toBe("fatal");

    state.sessionId = first.view.sessionId;
    const recovered = captureView(memory);
    expect(recovered.view.sessionId).toBe("session-1");
    expect(memory.state().failure).toBeUndefined();
  });

  it("reports a broken projection during a rebuild and retries on the next capture", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    const first = captureView(memory);
    state.throwing.add("buildSessionProjection");
    memory.requestHistoryRebuild();
    expect(memory.capture("owner-1")).toEqual({ ok: false, reason: "rebuild-failed" });
    expect(memory.state().view).toBe(first.view);

    state.throwing.delete("buildSessionProjection");
    const rebuilt = captureView(memory);
    expect(rebuilt.view.historyVersion).toBe(first.view.historyVersion + 1);
    expect(memory.state().failure).toBeUndefined();
  });

  it("never mutates or unfreezes an earlier published view", () => {
    const state = new FakeHostState();
    const memory = seededMemory(state);
    const first = captureView(memory);
    const frozenTranscript = first.view.transcript;
    const serialized = JSON.stringify(first.view);

    state.append(messageEntry("u2", userMessage("second request")));
    state.append(messageEntry("a2", assistantMessage([{ type: "text", text: "second answer" }])));
    const second = captureView(memory);

    expect(second.view).not.toBe(first.view);
    expect(JSON.stringify(first.view)).toBe(serialized);
    expect(first.view.transcript).toBe(frozenTranscript);
    expect(Object.isFrozen(first.view)).toBe(true);
    expect(first.view.captureSeq).toBe(1);
  });
});
