export const QUEUE_LOCK = "ctxlayer-queue";

interface LockHost {
  navigator?: { locks?: { request: (name: string, callback: () => Promise<unknown>) => Promise<unknown> } };
  __ctxlayerLockChain?: Map<string, Promise<unknown>>;
}

/**
 * One lock for every queue change. Web Locks are shared by the service worker and
 * extension pages, and the browser releases the lock if that context dies.
 * Node tests share one chain on globalThis, so two stores in one process still queue up.
 */
export function withQueueLock<T>(fn: () => Promise<T>): Promise<T> {
  const host = globalThis as LockHost;
  const request = host.navigator?.locks?.request;
  if (request) return request.call(host.navigator!.locks, QUEUE_LOCK, fn) as Promise<T>;
  const chains = (host.__ctxlayerLockChain ??= new Map());
  const prev = chains.get(QUEUE_LOCK) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  chains.set(
    QUEUE_LOCK,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}
