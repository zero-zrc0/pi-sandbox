export type QueueFailure = "queue-full" | "queue-timeout" | "cancelled" | "disposed";

export type QueueAcquire =
  | { readonly ok: true; readonly release: () => void }
  | { readonly ok: false; readonly reason: QueueFailure };

/** A per-key serial gate with a bounded queue and a wait deadline. */
export function createKeyedQueue(input: {
  readonly now: () => number;
  readonly maxQueueLength: number;
  readonly defaultWaitMs: number;
}) {
  interface Waiter {
    settle(result: QueueAcquire): void;
  }
  const active = new Map<string, boolean>();
  const waiters = new Map<string, Waiter[]>();
  let disposed = false;

  function releaseFor(key: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const queue = waiters.get(key);
      if (!queue || queue.length === 0) {
        active.delete(key);
        waiters.delete(key);
        return;
      }
      const waiter = queue.shift()!;
      waiter.settle({ ok: true, release: releaseFor(key) });
    };
  }

  function removeWaiter(key: string, waiter: Waiter): void {
    const queue = waiters.get(key);
    if (!queue) return;
    const index = queue.indexOf(waiter);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) waiters.delete(key);
  }

  return {
    async acquire(key: string, options: {
      readonly signal?: AbortSignal;
      readonly deadline: number;
      readonly waitMs?: number;
    }): Promise<QueueAcquire> {
      if (disposed) return { ok: false, reason: "disposed" };
      if (options.signal?.aborted) return { ok: false, reason: "cancelled" };
      if (!active.get(key)) {
        active.set(key, true);
        return { ok: true, release: releaseFor(key) };
      }
      const queue = waiters.get(key) ?? [];
      if (queue.length >= input.maxQueueLength) return { ok: false, reason: "queue-full" };
      const waitMs = options.waitMs ?? input.defaultWaitMs;
      return await new Promise<QueueAcquire>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (result: QueueAcquire): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          resolve(result);
        };
        const waiter: Waiter = { settle: finish };
        const onAbort = (): void => {
          removeWaiter(key, waiter);
          finish(disposed ? { ok: false, reason: "disposed" } : { ok: false, reason: "cancelled" });
        };
        queue.push(waiter);
        waiters.set(key, queue);
        options.signal?.addEventListener("abort", onAbort, { once: true });
        if (options.signal?.aborted) {
          onAbort();
          return;
        }
        const budget = Math.min(waitMs, options.deadline - input.now());
        if (budget <= 0) {
          removeWaiter(key, waiter);
          finish({ ok: false, reason: "queue-timeout" });
          return;
        }
        timer = setTimeout(() => {
          removeWaiter(key, waiter);
          finish({ ok: false, reason: "queue-timeout" });
        }, budget);
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const [key, queue] of waiters) {
        for (const waiter of queue) waiter.settle({ ok: false, reason: "disposed" });
        waiters.delete(key);
      }
      active.clear();
    },
  };
}

/** Link the node signal, caller signal and node lifetime without leaks. */
export function linkSignals(...signals: (AbortSignal | undefined)[]): {
  readonly signal: AbortSignal;
  dispose(): void;
} {
  const controller = new AbortController();
  const sources = [...new Set(signals.filter((signal): signal is AbortSignal => signal !== undefined))];
  const onAbort = (): void => controller.abort();
  for (const signal of sources) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  let disposed = false;
  return {
    signal: controller.signal,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const signal of sources) signal.removeEventListener("abort", onAbort);
    },
  };
}

export function awaitSignal<T>(promise: PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  const pending = Promise.resolve(promise);
  if (!signal) return pending;
  if (signal.aborted) {
    void pending.catch(() => undefined);
    return Promise.reject(new Error("aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      action();
    };
    const onAbort = (): void => finish(() => reject(new Error("aborted")));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      void pending.catch(() => undefined);
      return;
    }
    pending.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

/**
 * Release a physical-task reservation when the dependency settles or the
 * caller aborts. An abandoned request must not keep its slot: a provider that
 * does not honour the abort signal would otherwise hold the reservation for
 * good and fault every later review as `transport-capacity`.
 */
export function trackSettlement<T>(
  value: T | PromiseLike<T>,
  release: () => void,
  signal?: AbortSignal,
): Promise<T> {
  let settled = false;
  return new Promise<T>((resolve, reject) => {
    const finish = (complete: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      release();
      complete();
    };
    function onAbort(): void {
      finish(() => reject(new Error("aborted")));
    }
    const onResolve = (result: T | PromiseLike<T>): void => finish(() => resolve(result));
    const onReject = (error: unknown): void => finish(() => reject(error));

    if (signal !== undefined) {
      if (signal.aborted) {
        finish(() => reject(new Error("aborted")));
        // The caller no longer awaits the abandoned dependency; swallow its
        // eventual rejection instead of surfacing it as unhandled.
        void Promise.resolve(value).catch(() => undefined);
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (value !== null && (typeof value === "object" || typeof value === "function")) {
      let then: unknown;
      try {
        then = (value as { readonly then?: unknown }).then;
      } catch (error) {
        onReject(error);
        return;
      }
      if (typeof then === "function") {
        try {
          Reflect.apply(then, value, [onResolve, onReject]);
        } catch (error) {
          onReject(error);
        }
        return;
      }
    }
    onResolve(value as T);
  });
}

export function createSettlementAdmission(globalLimit: number): {
  reserve(key: string): (() => void) | undefined;
} {
  const byKey = new Map<string, number>();
  let active = 0;
  return {
    reserve(key) {
      const count = byKey.get(key) ?? 0;
      if (count >= 1 || active >= globalLimit) return undefined;
      byKey.set(key, count + 1);
      active += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const remaining = (byKey.get(key) ?? 1) - 1;
        if (remaining <= 0) byKey.delete(key);
        else byKey.set(key, remaining);
        active = Math.max(0, active - 1);
      };
    },
  };
}
