/**
 * Reviewer session memory.
 *
 * The memory is the only reader of the host session for the reviewer: it turns
 * one append-only host session into a sequence of frozen {@link ReviewView}
 * snapshots and synchronizes them incrementally from the previous leaf.
 * History comes from the host session, while pending calls come from the chain.
 *
 * Everything external is injected: the host reader
 * ({@link ReviewerHostSession}). The memory never touches disk and
 * never mutates a published view. A capture that cannot synchronize fails that
 * capture explicitly (`invalid-owner`, `sync-failed`, `projection-unavailable`,
 * `rebuild-failed`, `fatal`, `uninitialized`, `disposed`) while the next capture
 * retries. No failure is a permanent verdict.
 */
import type { SessionEntry, SessionProjection } from "@earendil-works/pi-coding-agent";
import {
  buildAuthorization,
  buildReviewView,
  buildStepManifest,
  degradedView,
  projectEntryTranscript,
} from "./projection";
import {
  REVIEW_MEMORY_LIMITS,
  type ReviewAuthorizationEntry,
  type ReviewSessionRevisions,
  type ReviewStepManifest,
  type ReviewTranscriptEntry,
  type ReviewView,
} from "./types";

export { REVIEW_MEMORY_LIMITS } from "./types";

// ---------------------------------------------------------------------------
// Injected host reader
// ---------------------------------------------------------------------------

/**
 * The subset of `SessionManager` the memory reads. A fake without
 * `buildSessionProjection` models a projection-less host; its session may only
 * be served while it is empty (declared degraded mode, §2).
 */
export interface ReviewerHostSession {
  getSessionId(): string;
  getLeafId(): string | null;
  getEntry(id: string): SessionEntry | undefined;
  getBranch(fromId?: string): SessionEntry[];
  getEntries(): SessionEntry[];
  buildSessionProjection?(): SessionProjection;
}

// ---------------------------------------------------------------------------
// Public vocabulary
// ---------------------------------------------------------------------------

/**
 * Stable reasons one capture may fail. A failure describes that capture only:
 * nothing is sticky, so the next capture retries.
 */
export type ReviewMemoryFailure =
  | "uninitialized"
  | "disposed"
  | "fatal"
  | "sync-failed"
  | "projection-unavailable"
  | "rebuild-failed"
  | "invalid-owner";

/** Result of one capture: either a published frozen view or a stable failure. */
export type ReviewCaptureResult =
  | { readonly ok: true; readonly view: ReviewView; readonly revisions: ReviewSessionRevisions }
  | { readonly ok: false; readonly reason: ReviewMemoryFailure };

/** Read-only memory snapshot; never mutates the memory. */
interface ReviewerMemoryState {
  readonly initialized: boolean;
  readonly disposed: boolean;
  readonly degraded: boolean;
  /** Failure of the most recent capture; the next success clears it. */
  readonly failure: ReviewMemoryFailure | undefined;
  readonly view: ReviewView | undefined;
  readonly historyVersion: number;
  readonly captureSeq: number;
}

/** The seam every reviewer-context consumer resolves a view through. */
export interface ReviewerSessionMemory {
  readonly initialized: boolean;
  readonly disposed: boolean;
  readonly degraded: boolean;
  state(): ReviewerMemoryState;
  capture(owner: string): ReviewCaptureResult;
  isCurrent(owner: string, view: ReviewView, revisions: ReviewSessionRevisions): boolean;
  noteUserInput(text: string): void;
  noteNavigation(): void;
  requestHistoryRebuild(): void;
  dispose(): void;
}

interface ReviewerSessionMemoryOptions {
  readonly host: ReviewerHostSession;
  readonly now?: () => number;
  readonly limits?: Partial<typeof REVIEW_MEMORY_LIMITS>;
}

// ---------------------------------------------------------------------------
// Narrowing, freezing and capacity helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Recursively freeze a value without copying or aliasing it. */
function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
  return value;
}

/** A capacity override wins only as a non-negative finite number. */
function limitOption(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** The concrete limits the memory works with (the shared object stays frozen). */
interface ReviewMemoryLimits {
  readonly maxTranscriptEntries: number;
  readonly maxAuthorizationEntries: number;
  readonly maxViewBytes: number;
  readonly maxIncrementalEntries: number;
}

function mergedLimits(
  overrides: Partial<typeof REVIEW_MEMORY_LIMITS> | undefined,
): ReviewMemoryLimits {
  const input = isPlainObject(overrides) ? overrides : {};
  return Object.freeze({
    maxTranscriptEntries: limitOption(
      input.maxTranscriptEntries,
      REVIEW_MEMORY_LIMITS.maxTranscriptEntries,
    ),
    maxAuthorizationEntries: limitOption(
      input.maxAuthorizationEntries,
      REVIEW_MEMORY_LIMITS.maxAuthorizationEntries,
    ),
    maxViewBytes: limitOption(input.maxViewBytes, REVIEW_MEMORY_LIMITS.maxViewBytes),
    maxIncrementalEntries: limitOption(
      input.maxIncrementalEntries,
      REVIEW_MEMORY_LIMITS.maxIncrementalEntries,
    ),
  });
}

// ---------------------------------------------------------------------------
// Host entry validation (§4: unknown entry types/roles fail explicitly)
// ---------------------------------------------------------------------------

/** How one raw host entry contributes to an incrementally synchronized view. */
type EntryDisposition = "rebuild" | "fatal" | "ignore" | "transcript" | "authorization";

/**
 * Known message roles. Evidence roles contribute transcript text (except user,
 * whose text contributes authorization); `bashExecution` is a known host
 * message that never participates in the reviewed history.
 */
const TRANSCRIPT_ROLES = new Set([
  "assistant",
  "toolResult",
  "system",
  "custom",
  "compactionSummary",
  "branchSummary",
]);

const KNOWN_ENTRY_TYPES = new Set([
  "message",
  "thinking_level_change",
  "model_change",
  "usage",
  "compaction",
  "branch_summary",
  "custom",
  "custom_message",
  "context_edit",
  "label",
  "session_info",
]);

/** Classify one raw entry; an unknown message role or entry type is fatal (§4). */
function classifyEntry(entry: SessionEntry): EntryDisposition {
  const type: unknown = entry.type;
  if (typeof type !== "string" || !KNOWN_ENTRY_TYPES.has(type)) return "fatal";
  switch (type) {
    case "message": {
      const message: unknown = (entry as { message?: unknown }).message;
      if (!isPlainObject(message)) return "fatal";
      const role: unknown = message.role;
      if (typeof role !== "string") return "fatal";
      if (role === "user") return "authorization";
      if (role === "bashExecution") return "ignore";
      return TRANSCRIPT_ROLES.has(role) ? "transcript" : "fatal";
    }
    case "custom_message":
      return "transcript";
    case "compaction":
    case "branch_summary":
    case "context_edit":
      return "rebuild";
    default:
      return "ignore";
  }
}

/** True when every entry of a full branch is one the memory can project. */
function branchIsReadable(branch: readonly SessionEntry[]): boolean {
  return branch.every((entry) => classifyEntry(entry) !== "fatal");
}

/**
 * Decide what an append-only suffix allows (§4): plain evidence can be appended,
 * a compaction/branch summary/context edit rewrites earlier history and forces a
 * rebuild, and an unknown entry or role is fatal.
 */
function suffixDisposition(branch: readonly SessionEntry[]): "append" | "rebuild" | "fatal" {
  let rebuild = false;
  for (const entry of branch) {
    const disposition = classifyEntry(entry);
    if (disposition === "fatal") return "fatal";
    if (disposition === "rebuild") rebuild = true;
  }
  return rebuild ? "rebuild" : "append";
}

/** Two authorization lists describe the same immutable user text. */
function authorizationEqual(
  left: readonly ReviewAuthorizationEntry[],
  right: readonly ReviewAuthorizationEntry[],
): boolean {
  return left.length === right.length && left.every((entry, index) => {
    const other = right[index];
    return other !== undefined && entry.id === other.id && entry.text === other.text &&
      JSON.stringify(entry.images ?? []) === JSON.stringify(other.images ?? []);
  });
}

/** The immutable facts one publish needs. */
interface PublishFacts {
  readonly owner: string;
  readonly sessionId: string;
  readonly leafId: string;
  readonly branchRootId: string;
  readonly historyVersion: number;
  readonly captureSeq: number;
  readonly previousCaptureSeq?: number;
  readonly manifest: ReviewStepManifest | undefined;
  readonly transcript: readonly ReviewTranscriptEntry[];
  readonly authorization: readonly ReviewAuthorizationEntry[];
  readonly preCompactionUserPositions?: Readonly<Record<string, number>>;
  readonly degraded: boolean;
}

/** The publish facts of one freshly built view. */
function publishFactsOf(view: ReviewView): PublishFacts {
  return {
    owner: view.owner,
    sessionId: view.sessionId,
    leafId: view.leafId,
    branchRootId: view.branchRootId,
    historyVersion: view.historyVersion,
    captureSeq: view.captureSeq,
    manifest: view.manifest,
    transcript: view.transcript,
    authorization: view.authorization,
    ...(view.preCompactionUserPositions === undefined ? {} : { preCompactionUserPositions: view.preCompactionUserPositions }),
    degraded: view.degraded,
  };
}

// ---------------------------------------------------------------------------
// The memory
// ---------------------------------------------------------------------------

class ReviewerSessionMemoryImpl implements ReviewerSessionMemory {
  #host: ReviewerHostSession | undefined;
  readonly #limits: ReviewMemoryLimits;

  #viewState: ReviewView | undefined;
  /** Failure of the most recent capture; never a permanent verdict. */
  #lastFailure: ReviewMemoryFailure | undefined;
  #disposedState = false;
  #pendingRebuild = false;

  #ownerRevision = 0;
  #navigationRevision = 0;
  #authorizationRevision = 0;
  #userNoticePending = false;
  #navigationNoticePending = false;

  constructor(options: ReviewerSessionMemoryOptions) {
    this.#host = options.host;
    this.#limits = mergedLimits(options.limits);
  }

  get initialized(): boolean {
    return this.#viewState !== undefined;
  }

  get disposed(): boolean {
    return this.#disposedState;
  }

  get degraded(): boolean {
    return this.#viewState?.degraded === true;
  }

  state(): ReviewerMemoryState {
    return Object.freeze({
      initialized: this.#viewState !== undefined,
      disposed: this.#disposedState,
      degraded: this.#viewState?.degraded === true,
      failure: this.#lastFailure,
      view: this.#viewState,
      historyVersion: this.#viewState?.historyVersion ?? 0,
      captureSeq: this.#viewState?.captureSeq ?? 0,
    });
  }

  // -------------------------------------------------------------------------
  // Capture (§1, §2, §4, §5)
  // -------------------------------------------------------------------------

  capture(owner: string): ReviewCaptureResult {
    if (this.#disposedState) return { ok: false, reason: "disposed" };
    if (!nonEmptyString(owner)) return { ok: false, reason: "invalid-owner" };
    if (this.#viewState === undefined) return this.#initialize(owner);
    if (this.#viewState.owner !== owner) return { ok: false, reason: "invalid-owner" };
    return this.#synchronize();
  }

  isCurrent(owner: string, view: ReviewView, revisions: ReviewSessionRevisions): boolean {
    if (this.#disposedState || this.#pendingRebuild || this.#viewState === undefined ||
        owner !== view.owner || owner !== this.#viewState.owner ||
        revisions.owner !== this.#ownerRevision || revisions.navigation !== this.#navigationRevision ||
        revisions.authorization !== this.#authorizationRevision) return false;
    try {
      const host = this.#requireHost();
      if (host.getSessionId() !== view.sessionId) return false;
      const leaf = host.getLeafId();
      if ((leaf ?? "") === view.leafId) return true;
      const suffix = this.#walkSuffix(view.leafId, leaf);
      return suffix.kind === "ok" && suffixDisposition(suffix.entries) === "append";
    } catch {
      return false;
    }
  }

  /** First capture: prefer the host projection, otherwise serve only an empty session (§2). */
  #initialize(owner: string): ReviewCaptureResult {
    const host = this.#host;
    if (host === undefined) return { ok: false, reason: "disposed" };

    let sessionId: string;
    let leafId: string | null;
    let branch: SessionEntry[];
    try {
      sessionId = host.getSessionId();
      leafId = host.getLeafId();
      branch = host.getBranch();
    } catch {
      return this.#failed("sync-failed");
    }
    if (!nonEmptyString(sessionId) || !Array.isArray(branch)) return this.#failed("sync-failed");
    if (!branchIsReadable(branch)) return this.#failed("fatal");

    const branchRootId = branch.length > 0 && typeof branch[0]?.id === "string" ? branch[0].id : null;
    const projection = this.#readProjection();
    if (projection === "sync-failed") return this.#failed("sync-failed");

    let facts: PublishFacts;
    try {
      if (projection === undefined) {
        if (leafId !== null || branch.length > 0) return this.#failed("projection-unavailable");
        facts = publishFactsOf(degradedView({
          owner,
          sessionId,
          leafId: null,
          branchRootId: null,
          historyVersion: 0,
          captureSeq: 1,
        }));
      } else {
        facts = publishFactsOf(buildReviewView({
          owner,
          sessionId,
          leafId,
          branchRootId,
          historyVersion: 0,
          captureSeq: 1,
          branch,
          projection,
        }));
      }
    } catch {
      return this.#failed("sync-failed");
    }

    const published = this.#publish(facts);
    this.#lastFailure = undefined;
    return { ok: true, view: published, revisions: this.#revisions() };
  }

  /**
   * Read the host projection when the host exposes it. `undefined` means the
   * host has no projection capability at all; `"sync-failed"` means the
   * capability exists but did not produce a usable projection.
   */
  #readProjection(): SessionProjection | undefined | "sync-failed" {
    const host = this.#host;
    if (host === undefined) return "sync-failed";
    if (typeof host.buildSessionProjection !== "function") return undefined;
    try {
      const projection: unknown = host.buildSessionProjection();
      if (!isPlainObject(projection) || !Array.isArray(projection.entries)) return "sync-failed";
      return projection as unknown as SessionProjection;
    } catch {
      return "sync-failed";
    }
  }

  /** Capture after initialization; the host state is synchronized first (§2, §4). */
  #synchronize(): ReviewCaptureResult {
    const current = this.#viewState;
    if (current === undefined) return { ok: false, reason: "uninitialized" };

    let sessionId: string;
    let leafId: string | null;
    try {
      sessionId = this.#requireHost().getSessionId();
      leafId = this.#requireHost().getLeafId();
    } catch {
      return this.#failed("sync-failed");
    }
    if (!nonEmptyString(sessionId)) return this.#failed("sync-failed");
    if (sessionId !== current.sessionId) return this.#failed("fatal");

    if (!current.degraded && !this.#pendingRebuild && (leafId ?? "") === current.leafId) {
      this.#lastFailure = undefined;
      this.#applyObservations(0, false);
      return { ok: true, view: current, revisions: this.#revisions() };
    }

    let candidate: PublishFacts | undefined;
    let observedUsers = 0;
    let observedNavigation = false;
    // §4.3: an unusable incremental path is not a verdict; rebuild once instead.
    const rebuild = (): boolean => {
      const rebuilt = this.#attemptRebuild(current, leafId);
      if (rebuilt === undefined) return false;
      candidate = rebuilt.facts;
      observedUsers = rebuilt.observedUsers;
      return true;
    };

    if (current.degraded) {
      // §2: a projection-less host may only serve an empty session.
      let branch: SessionEntry[];
      try {
        branch = this.#requireHost().getBranch();
      } catch {
        return this.#failed("sync-failed");
      }
      if (!Array.isArray(branch)) return this.#failed("sync-failed");
      if (leafId !== null || branch.length > 0) return this.#failed("projection-unavailable");
      if (this.#pendingRebuild) {
        candidate = publishFactsOf(degradedView({
          owner: current.owner,
          sessionId: current.sessionId,
          leafId: null,
          branchRootId: null,
          historyVersion: current.historyVersion + 1,
          captureSeq: current.captureSeq + 1,
        }));
      }
    } else if (this.#pendingRebuild) {
      if (!rebuild()) return this.#failed("rebuild-failed");
    } else if ((leafId ?? "") !== current.leafId) {
      const walked = this.#walkSuffix(current.leafId, leafId);
      if (walked.kind === "ok") {
        const disposition = suffixDisposition(walked.entries);
        if (disposition === "fatal") return this.#failed("fatal");
        if (disposition === "append") {
          const appended = this.#appendIncremental(current, walked.entries, leafId);
          if ("failure" in appended) {
            if (!rebuild()) return this.#failed("rebuild-failed");
          } else {
            candidate = appended.facts;
            observedUsers = appended.observedUsers;
          }
        } else if (!rebuild()) {
          return this.#failed("rebuild-failed");
        }
      } else {
        if (walked.kind === "disconnected") observedNavigation = true;
        if (!rebuild()) return this.#failed("rebuild-failed");
      }
    }

    if (candidate === undefined) {
      this.#lastFailure = undefined;
      this.#applyObservations(0, false);
      return { ok: true, view: current, revisions: this.#revisions() };
    }
    const published = this.#publish(candidate);
    this.#lastFailure = undefined;
    this.#applyObservations(observedUsers, observedNavigation);
    return { ok: true, view: published, revisions: this.#revisions() };
  }

  /** One full rebuild attempt; the pending request survives a failed attempt (§4.3). */
  #attemptRebuild(
    current: ReviewView,
    leafId: string | null,
  ): { readonly facts: PublishFacts; readonly observedUsers: number } | undefined {
    this.#pendingRebuild = true;
    const rebuilt = this.#rebuild(leafId);
    if ("failure" in rebuilt) return undefined;
    this.#pendingRebuild = false;
    return rebuilt;
  }

  /**
   * Walk from the previous leaf along `parentId` to the new leaf (§4). A walk
   * that leaves the old path, hits a missing entry or exceeds
   * `maxIncrementalEntries` forces a full rebuild.
   */
  #walkSuffix(
    fromLeafId: string,
    toLeafId: string | null,
  ):
    | { readonly kind: "ok"; readonly entries: SessionEntry[] }
    | { readonly kind: "too-long" }
    | { readonly kind: "disconnected" } {
    if (toLeafId === null || fromLeafId.length === 0) return { kind: "disconnected" };
    const host = this.#requireHost();
    const collected: SessionEntry[] = [];
    let cursor: string | null = toLeafId;
    for (;;) {
      if (cursor === fromLeafId) return { kind: "ok", entries: collected.reverse() };
      if (collected.length >= this.#limits.maxIncrementalEntries) return { kind: "too-long" };
      if (cursor === null) return { kind: "disconnected" };
      let entry: SessionEntry | undefined;
      try {
        entry = host.getEntry(cursor);
      } catch {
        return { kind: "disconnected" };
      }
      if (entry === undefined || entry.id !== cursor) return { kind: "disconnected" };
      collected.push(entry);
      cursor = typeof entry.parentId === "string" ? entry.parentId : null;
    }
  }

  /** Extend the current view with a validated append-only suffix (§4). */
  #appendIncremental(
    current: ReviewView,
    suffix: readonly SessionEntry[],
    leafId: string | null,
  ): { readonly facts: PublishFacts; readonly observedUsers: number } | {
    readonly failure: ReviewMemoryFailure;
  } {
    const transcript = [...current.transcript];
    const authorization: ReviewAuthorizationEntry[] = [...current.authorization];
    let observedUsers = 0;
    try {
      for (const entry of suffix) {
        const disposition = classifyEntry(entry);
        if (disposition === "fatal") return { failure: "fatal" };
        if (disposition === "transcript") transcript.push(...projectEntryTranscript(entry));
        if (disposition === "authorization") {
          const added = buildAuthorization([entry]);
          authorization.push(...added);
          transcript.push(...projectEntryTranscript(entry));
          if (added.length > 0) observedUsers += added.length;
        }
      }
      const suffixManifest = buildStepManifest({ branch: suffix, editedTargets: new Map() });
      return {
        observedUsers,
        facts: {
          owner: current.owner,
          sessionId: current.sessionId,
          leafId: leafId ?? "",
          branchRootId: current.branchRootId,
          historyVersion: current.historyVersion,
          captureSeq: current.captureSeq + 1,
          previousCaptureSeq: current.captureSeq,
          manifest: suffixManifest ?? current.manifest,
          transcript,
          authorization,
          ...(current.preCompactionUserPositions === undefined ? {} : { preCompactionUserPositions: current.preCompactionUserPositions }),
          degraded: false,
        },
      };
    } catch {
      return { failure: "sync-failed" };
    }
  }

  /** Full rebuild of the frozen view from the current host branch (§2, §3). */
  #rebuild(leafId: string | null): {
    readonly facts: PublishFacts;
    readonly observedUsers: number;
  } | { readonly failure: ReviewMemoryFailure } {
    const current = this.#viewState;
    const host = this.#host;
    if (current === undefined || host === undefined) return { failure: "uninitialized" };

    let branch: SessionEntry[];
    try {
      branch = host.getBranch();
    } catch {
      return { failure: "sync-failed" };
    }
    if (!Array.isArray(branch)) return { failure: "sync-failed" };
    if (!branchIsReadable(branch)) return { failure: "fatal" };

    const projection = this.#readProjection();
    if (projection === "sync-failed") return { failure: "sync-failed" };
    if (projection === undefined) {
      // The host advertised no projection after a projection-backed view existed.
      return { failure: "sync-failed" };
    }
    const branchRootId = branch.length > 0 && typeof branch[0]?.id === "string" ? branch[0].id : null;
    try {
      const rebuilt = buildReviewView({
        owner: current.owner,
        sessionId: current.sessionId,
        leafId,
        branchRootId,
        historyVersion: current.historyVersion + 1,
        captureSeq: current.captureSeq + 1,
        branch,
        projection,
      });
      return {
        observedUsers: authorizationEqual(current.authorization, rebuilt.authorization) ? 0 : 1,
        facts: {
          owner: rebuilt.owner,
          sessionId: rebuilt.sessionId,
          leafId: rebuilt.leafId,
          branchRootId: rebuilt.branchRootId,
          historyVersion: rebuilt.historyVersion,
          captureSeq: rebuilt.captureSeq,
          manifest: rebuilt.manifest,
          transcript: rebuilt.transcript,
          authorization: rebuilt.authorization,
          ...(rebuilt.preCompactionUserPositions === undefined ? {} : { preCompactionUserPositions: rebuilt.preCompactionUserPositions }),
          degraded: rebuilt.degraded,
        },
      };
    } catch {
      return { failure: "sync-failed" };
    }
  }

  // -------------------------------------------------------------------------
  // Publication and capacity (§1)
  // -------------------------------------------------------------------------

  /** Publish the session history; each reviewer applies its own window budget. */
  #publish(facts: PublishFacts): ReviewView {
    const transcript = [...facts.transcript];
    const view: ReviewView = deepFreeze({
      owner: facts.owner,
      sessionId: facts.sessionId,
      historyVersion: facts.historyVersion,
      captureSeq: facts.captureSeq,
      ...(facts.previousCaptureSeq === undefined ? {} : { previousCaptureSeq: facts.previousCaptureSeq }),
      leafId: facts.leafId,
      branchRootId: facts.branchRootId,
      ...(facts.manifest === undefined ? {} : { manifest: facts.manifest }),
      transcript,
      authorization: [...facts.authorization],
      ...(facts.preCompactionUserPositions === undefined ? {} : { preCompactionUserPositions: facts.preCompactionUserPositions }),
      degraded: facts.degraded,
    });

    this.#viewState = view;
    this.#pendingRebuild = false;
    return view;
  }

  // -------------------------------------------------------------------------
  // Notifications (§4)
  // -------------------------------------------------------------------------

  noteUserInput(text: string): void {
    if (this.#disposedState) return;
    if (typeof text !== "string") return;
    this.#authorizationRevision += 1;
    this.#userNoticePending = true;
  }

  noteNavigation(): void {
    if (this.#disposedState) return;
    this.#navigationRevision += 1;
    this.#navigationNoticePending = true;
  }

  requestHistoryRebuild(): void {
    if (this.#disposedState) return;
    this.#pendingRebuild = true;
  }

  /**
   * Fold observed branch changes into the revision counters. An explicit host
   * notification already advanced the matching counter, so the observed entry
   * must not be counted twice.
   */
  #applyObservations(observedUsers: number, observedNavigation: boolean): void {
    if (observedUsers > 0 && !this.#userNoticePending) {
      this.#authorizationRevision += observedUsers;
    }
    this.#userNoticePending = false;
    if (observedNavigation && !this.#navigationNoticePending) {
      this.#navigationRevision += 1;
    }
    this.#navigationNoticePending = false;
  }

  // -------------------------------------------------------------------------
  // Disposal (§5)
  // -------------------------------------------------------------------------

  dispose(): void {
    if (this.#disposedState) return;
    this.#disposedState = true;
    this.#host = undefined;
    this.#viewState = undefined;
    this.#lastFailure = undefined;
    this.#pendingRebuild = false;
    this.#ownerRevision = 0;
    this.#navigationRevision = 0;
    this.#authorizationRevision = 0;
    this.#userNoticePending = false;
    this.#navigationNoticePending = false;
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  #requireHost(): ReviewerHostSession {
    const host = this.#host;
    if (host === undefined) throw new Error("disposed");
    return host;
  }

  /** Fail this capture only; the next capture starts from the same state. */
  #failed(reason: ReviewMemoryFailure): ReviewCaptureResult {
    this.#lastFailure = reason;
    return { ok: false, reason };
  }

  #revisions(): ReviewSessionRevisions {
    return Object.freeze({
      owner: this.#ownerRevision,
      navigation: this.#navigationRevision,
      authorization: this.#authorizationRevision,
    });
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createReviewerSessionMemory(options: {
  readonly host: ReviewerHostSession;
  readonly now?: () => number;
  readonly limits?: Partial<typeof REVIEW_MEMORY_LIMITS>;
}): ReviewerSessionMemory {
  return new ReviewerSessionMemoryImpl(options);
}
