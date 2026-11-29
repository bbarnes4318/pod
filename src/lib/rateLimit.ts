// Server-side rate limiting and duplicate-request locks.
//
// Redis-backed because web runs as more than one process in production — a
// process-local counter would give each instance its own quota.
//
// NEVER HANG. The shared ioredis client uses `maxRetriesPerRequest: null`
// (BullMQ needs it), so a command issued while Redis is down is retried
// forever and never settles. Every call here is raced against a short timeout.
//
// TWO FAILURE POLICIES:
//  - Admin limits (topic/source/research) FAIL OPEN: they stop an authorized
//    operator hammering outbound fetches by accident; authorization never
//    depends on Redis.
//  - PAID limits (anything that calls a model or voice provider for a
//    customer) FAIL CLOSED: if the limiter can't answer, the paid call is
//    refused with a "temporarily unavailable" message, so an outage can't turn
//    into uncontrolled provider spend. Free deterministic fallbacks (e.g. the
//    deterministic brief) are never metered, so they keep working.

import { randomUUID } from "node:crypto";
import { getRedisClient } from "./redis";
import { e2eEnabled } from "./e2eSeam";
import { runWithPaidCallSignal } from "./providers/llm/paidCallSignal";

/**
 * Process-local stand-in with the same commands this file uses. Used ONLY when
 * E2E_TEST_MODE=1 (the browser harness may run without Redis, and paid limits
 * now fail closed) and by unit tests. Never used in production.
 */
export function createMemoryLimiterStore() {
  const data = new Map<string, { v: string; exp: number }>();
  const live = (k: string) => { const e = data.get(k); if (e && e.exp <= Date.now()) { data.delete(k); return undefined; } return e; };
  return {
    data,
    async incrby(k: string, n: number) { const e = live(k); const v = Number(e?.v ?? 0) + n; data.set(k, { v: String(v), exp: e?.exp ?? Infinity }); return v; },
    async expire(k: string, s: number) { const e = live(k); if (e) e.exp = Date.now() + s * 1000; return e ? 1 : 0; },
    async ttl(k: string) { const e = live(k); return e ? Math.ceil((e.exp - Date.now()) / 1000) : -2; },
    async set(k: string, v: string, _px: string, ms: number, nx?: string) { if (nx === "NX" && live(k)) return null; data.set(k, { v, exp: Date.now() + ms }); return "OK"; },
    async eval(script: string, _n: number, ...args: (string | number)[]) {
      const [k, token, ms] = args.map(String);
      const e = live(k);
      if (!e || e.v !== token) return 0;
      if (script.includes("pexpire")) { e.exp = Date.now() + Number(ms); return 1; }
      data.delete(k); return 1;
    },
  };
}
const g = globalThis as unknown as { __podE2ELimiter?: ReturnType<typeof createMemoryLimiterStore> };
function limiterStore(): unknown {
  if (e2eEnabled()) return (g.__podE2ELimiter ??= createMemoryLimiterStore());
  return getRedisClient();
}

/** A limiter that can't answer this fast is treated as unavailable. */
const REDIS_OP_TIMEOUT_MS = 1_000;

export interface RateLimitRule {
  /** Requests permitted per window. */
  limit: number;
  windowSeconds: number;
}

/** Centralized limits — one place to audit what an operator may do how often. */
export const ADMIN_RATE_LIMITS = {
  /** Creating editorial topics by hand. */
  customTopicCreate: { limit: 20, windowSeconds: 60 },
  /** Ingestion requests (each may carry up to MAX_URLS_PER_REQUEST urls). */
  sourceImport: { limit: 10, windowSeconds: 60 },
  /** Outbound article fetches, counted per URL — the real cost driver. */
  sourceFetch: { limit: 40, windowSeconds: 60 },
  /** Research enqueues. */
  researchEnqueue: { limit: 20, windowSeconds: 60 },
  // ---- Studio (paying users) model and voice calls, per user ----
  // Each is a real provider call billed to the deployment. The ceilings are
  // generous for real work and stop a stuck button or script from draining credit.
  /** AI Executive Producer brief drafts and section redrafts (one model call each). */
  briefDraft: { limit: 30, windowSeconds: 3600 },
  /** Chemistry audition scenes written (one model call each). */
  auditionWrite: { limit: 15, windowSeconds: 3600 },
  /** Chemistry audition voicing, charged per CHARACTER sent to TTS (the provider's billing unit). */
  auditionVoice: { limit: 40_000, windowSeconds: 3600 },
  /** AI Quick Start show recommendations (one model call each). */
  quickStart: { limit: 20, windowSeconds: 3600 },
  /** Script passage revisions (one writing-model call each). */
  passageRevision: { limit: 40, windowSeconds: 3600 },
  /** Whole-script regenerations (one full script-writer run each — the most expensive model call). */
  scriptRegenerate: { limit: 6, windowSeconds: 3600 },
  /** Single-host voice previews, charged per CHARACTER. */
  voicePreview: { limit: 20_000, windowSeconds: 3600 },
  /** Fish voice-design takes (one generation each). */
  voiceDesign: { limit: 30, windowSeconds: 3600 },
  /** Fish voice models created (saving a designed voice, or cloning). */
  voiceModel: { limit: 10, windowSeconds: 3600 },
  /** Episode lines re-voiced (table reads, single-line and stale-line re-voices), charged per LINE. */
  lineRevoice: { limit: 150, windowSeconds: 3600 },
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitKind = keyof typeof ADMIN_RATE_LIMITS;

/** Kinds that spend provider money on a customer's behalf. These fail CLOSED. */
export const PAID_KINDS: ReadonlySet<RateLimitKind> = new Set<RateLimitKind>([
  "briefDraft", "auditionWrite", "auditionVoice", "quickStart", "passageRevision",
  "scriptRegenerate", "voicePreview", "voiceDesign", "voiceModel", "lineRevoice",
]);

/** Shown when the limiter itself is down and a paid call was refused. */
export const PAID_UNAVAILABLE_MESSAGE =
  "AI generation is briefly unavailable while a safety service reconnects, so nothing was charged. Try again in a minute. Editing and saving still work.";

/** Shown when a request lost its in-flight lock and stopped before its next paid call. */
export const LOCK_LOST_MESSAGE =
  "This request was stopped part-way because a safety service lost track of it, so no further AI calls were made and nothing was saved. Try again in a minute.";

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  /** Seconds until the window resets. Only meaningful when !allowed. */
  retryAfterSeconds: number;
  /** True when the limiter couldn't be consulted and the request was let through. */
  degraded: boolean;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout>;
  const bail = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([p, bail]).finally(() => clearTimeout(timer)) as Promise<T | null>;
}

/**
 * Consume one unit against `kind` for `identity`.
 *
 * Fixed-window counter: INCR + EXPIRE. Coarser than a sliding window, but it is
 * two commands and cannot drift — appropriate for "stop an operator melting the
 * fetcher", which is what these limits are for.
 */
export async function consumeRateLimit(
  kind: RateLimitKind,
  identity: string,
  opts: { cost?: number; redis?: { incrby: (k: string, n: number) => Promise<number>; expire: (k: string, s: number) => Promise<unknown>; ttl: (k: string) => Promise<number> } } = {}
): Promise<RateLimitResult> {
  const rule = ADMIN_RATE_LIMITS[kind];
  const cost = Math.max(1, opts.cost ?? 1);
  const window = rule.windowSeconds;
  // Bucket the key by window so an abandoned counter expires on its own even if
  // EXPIRE never landed.
  const bucket = Math.floor(Date.now() / 1000 / window);
  const key = `ratelimit:${kind}:${identity}:${bucket}`;
  const paid = PAID_KINDS.has(kind);
  const degraded = (): RateLimitResult => ({ allowed: !paid, remaining: paid ? 0 : rule.limit, retryAfterSeconds: paid ? 60 : 0, degraded: true });

  try {
    const redis = opts.redis ?? (limiterStore() as NonNullable<typeof opts.redis>);
    const count = await withTimeout(redis.incrby(key, cost), REDIS_OP_TIMEOUT_MS);
    // Redis is unreachable or too slow. Do NOT wait on it.
    if (count === null) return degraded();
    // Best-effort TTL; if it doesn't land, the bucketed key still rolls over.
    void withTimeout(Promise.resolve(redis.expire(key, window + 1)), REDIS_OP_TIMEOUT_MS).catch(() => {});

    if (count > rule.limit) {
      const elapsed = Math.floor(Date.now() / 1000) % window;
      return { allowed: false, remaining: 0, retryAfterSeconds: Math.max(1, window - elapsed), degraded: false };
    }
    return { allowed: true, remaining: Math.max(0, rule.limit - count), retryAfterSeconds: 0, degraded: false };
  } catch {
    return degraded();
  }
}

/** Operator-facing copy for a refusal. Mentions no infrastructure. */
const PAID_WHAT: Partial<Record<RateLimitKind, string>> = {
  briefDraft: "drafted a lot of production briefs",
  auditionWrite: "written a lot of audition scenes",
  auditionVoice: "voiced a lot of audition dialogue",
  quickStart: "asked for a lot of show recommendations",
  passageRevision: "requested a lot of passage revisions",
  scriptRegenerate: "regenerated a lot of scripts",
  voicePreview: "played a lot of voice previews",
  voiceDesign: "designed a lot of voice takes",
  voiceModel: "created a lot of voices",
  lineRevoice: "re-voiced a lot of lines",
};

export function rateLimitMessage(kind: RateLimitKind, retryAfterSeconds: number): string {
  if (PAID_KINDS.has(kind)) {
    const what = PAID_WHAT[kind];
    const mins = Math.ceil(retryAfterSeconds / 60);
    return `You've ${what} this hour. Each one is a paid AI call, so there's an hourly limit. Try again in ${mins} minute${mins === 1 ? "" : "s"}.`;
  }
  const what =
    kind === "customTopicCreate" ? "created too many topics" :
    kind === "sourceImport" ? "imported sources too many times" :
    kind === "sourceFetch" ? "fetched too many source URLs" :
    "queued research too many times";
  return `You've ${what} in a short period. Try again in ${retryAfterSeconds}s.`;
}

/**
 * Charge one paid provider call (or `cost` units of it) before making it.
 * Returns null when the call may go ahead, or the message to show the user:
 * over the hourly limit, or the limiter is unavailable (paid calls fail closed).
 */
export async function chargePaidCall(
  kind: RateLimitKind,
  userId: string,
  cost = 1,
  opts: Parameters<typeof consumeRateLimit>[2] = {}
): Promise<string | null> {
  const gate = await consumeRateLimit(kind, userId, { ...opts, cost });
  if (gate.allowed) return null;
  return gate.degraded ? PAID_UNAVAILABLE_MESSAGE : rateLimitMessage(kind, gate.retryAfterSeconds);
}

// Compare-and-delete / compare-and-extend: only the holder's token may touch the
// lock, so a request whose lock already expired can never delete the next holder's.
const RELEASE_LUA = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';
const RENEW_LUA = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end';

export interface LockRedis {
  set: (...a: any[]) => Promise<unknown>;
  eval: (script: string, numKeys: number, ...args: (string | number)[]) => Promise<unknown>;
}

export type LockReason = "busy" | "unavailable" | "lost";
export type LockRun<T> = { ok: true; value: T } | { ok: false; reason: LockReason };

/**
 * Duplicate-request guard for paid calls: run `fn` only if no other request
 * (any tab, any web instance) holds `key`.
 *  - Each acquisition writes a unique token; release and renewal are atomic
 *    compare-and-act scripts, so an expired holder can't delete a newer lock.
 *  - The lock is renewed every ttl/3 while `fn` runs, up to `maxHoldMs`; after
 *    that, or if the process dies, it expires on its own after `ttlMs`.
 *  - FAIL CLOSED: if Redis can't answer, `fn` does not run ("unavailable").
 *    A SET that timed out but landed later simply expires after `ttlMs`.
 *  - LOST LOCK: `fn` receives an AbortSignal that aborts as soon as the lock
 *    can no longer be shown to be held — a renewal answered "not yours", timed
 *    out or threw, or `maxHoldMs` stopped renewal. A flow that makes several
 *    provider calls must check `signal.aborted` before each further call, so it
 *    never keeps spending after losing its protection.
 */
export async function withInFlightLock<T>(
  key: string,
  ttlMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
  opts: { redis?: LockRedis; maxHoldMs?: number } = {}
): Promise<LockRun<T>> {
  const k = `inflight:${key}`;
  const token = randomUUID();
  let redis: LockRedis;
  try {
    redis = opts.redis ?? (limiterStore() as LockRedis);
    // SET NX answers null when the key exists; map it so null means only "timed out".
    const pending = Promise.resolve(redis.set(k, token, "PX", ttlMs, "NX")).then((r) => r ?? "EXISTS");
    const got = await withTimeout(pending, REDIS_OP_TIMEOUT_MS);
    if (got === "EXISTS") return { ok: false, reason: "busy" };
    if (got !== "OK") {
      // A timed-out SET is usually still queued and lands once Redis answers
      // again, taking the lock with a token nobody holds and locking the action
      // out for the whole ttl. Release it the moment it lands.
      const r = redis;
      void pending.then((late) => { if (late === "OK") return r.eval(RELEASE_LUA, 1, k, token); }).catch(() => {});
      return { ok: false, reason: "unavailable" };
    }
  } catch {
    return { ok: false, reason: "unavailable" };
  }

  const maxHoldMs = opts.maxHoldMs ?? 10 * 60_000;
  const started = Date.now();
  const lost = new AbortController();
  const lose = (why: string) => { clearInterval(renew); if (!lost.signal.aborted) lost.abort(new Error(`in-flight lock ${key} lost: ${why}`)); };
  const renew = setInterval(() => {
    if (Date.now() - started > maxHoldMs) return lose("max hold reached");
    // Fail closed: anything but a confirmed renewal (1) means we can't prove we still hold it.
    void withTimeout(Promise.resolve(redis.eval(RENEW_LUA, 1, k, token, ttlMs)), REDIS_OP_TIMEOUT_MS)
      .then((r) => { if (Number(r) !== 1) lose(r === null ? "renewal timed out" : "held by another request"); }, () => lose("renewal failed"));
  }, Math.max(1_000, Math.floor(ttlMs / 3)));
  (renew as { unref?: () => void }).unref?.();
  try {
    // The signal also rides in AsyncLocalStorage, so every model request made
    // inside `fn` (retries and structured repairs included) is refused once the
    // lock is lost. If any was refused, the outcome is "lost", whatever `fn`
    // made of the error.
    const run = await runWithPaidCallSignal(lost.signal, () => fn(lost.signal));
    return run.stopped ? { ok: false, reason: "lost" } : { ok: true, value: run.value };
  } finally {
    clearInterval(renew);
    // If this release times out, the lock still expires after ttlMs.
    void withTimeout(Promise.resolve(redis.eval(RELEASE_LUA, 1, k, token)), REDIS_OP_TIMEOUT_MS).catch(() => {});
  }
}

/** User-facing copy for a lock refusal. */
export function lockRefusal(reason: LockReason, busyMessage: string): string {
  if (reason === "lost") return LOCK_LOST_MESSAGE;
  return reason === "busy" ? busyMessage : PAID_UNAVAILABLE_MESSAGE;
}
