// Lock-loss signal for paid model calls, carried in AsyncLocalStorage.
//
// withInFlightLock (rateLimit.ts) runs its callback inside this context. Every
// provider checks it before each HTTP request — including internal retries and
// the structured-output repair — and the role router checks it before trying
// the next model. So a flow that has lost its lock stops buying requests, with
// no signal threaded through every caller. A request already in flight is left
// to finish: it is paid for either way.
//
// Callers often turn provider errors into their own generic messages, so the
// context also records that a call WAS stopped; the lock reports that as its
// own "lost" outcome instead of whatever the caller made of the error.
import { AsyncLocalStorage } from "async_hooks";

interface PaidCallContext { signal: AbortSignal; stopped: boolean }
const storage = new AsyncLocalStorage<PaidCallContext>();

export class PaidCallAbortedError extends Error {
  constructor(reason?: unknown) {
    super(`Paid model call stopped: ${reason instanceof Error ? reason.message : "the request lost its in-flight lock"}`);
    this.name = "PaidCallAbortedError";
  }
}

/** Run `fn` under `signal`; `stopped` says whether any paid call was refused because of it. */
export async function runWithPaidCallSignal<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<{ value: T; stopped: false } | { stopped: true; error?: unknown }> {
  const ctx: PaidCallContext = { signal, stopped: false };
  try {
    const value = await storage.run(ctx, fn);
    return ctx.stopped ? { stopped: true } : { value, stopped: false };
  } catch (error) {
    if (ctx.stopped) return { stopped: true, error };
    throw error;
  }
}

function stop(ctx: PaidCallContext): never {
  ctx.stopped = true;
  throw new PaidCallAbortedError(ctx.signal.reason);
}

/** Throw before a paid request if the surrounding lock has been lost. */
export function assertPaidCallAllowed(): void {
  const ctx = storage.getStore();
  if (ctx?.signal.aborted) stop(ctx);
}

/** A retry back-off that ends early (by throwing) if the lock is lost meanwhile. */
export function paidCallPause(ms: number): Promise<void> {
  const ctx = storage.getStore();
  if (!ctx) return new Promise((r) => setTimeout(r, ms));
  assertPaidCallAllowed();
  const s = ctx.signal;
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(t); try { stop(ctx); } catch (e) { reject(e); } };
    const t = setTimeout(() => { s.removeEventListener("abort", onAbort); resolve(); }, ms);
    s.addEventListener("abort", onAbort, { once: true });
  });
}

export const isPaidCallAborted = (err: unknown): boolean => err instanceof PaidCallAbortedError;
