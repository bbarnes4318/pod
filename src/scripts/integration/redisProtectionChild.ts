// Child process for redisProtection.ts. One real process = one web instance.
// Uses the production code path: rateLimit.ts with the shared Redis client
// from REDIS_URL (no injected store). Talks to the parent over IPC.
//
//   {mode:"lock", key, ttlMs, holdMs, charge?, identity?, name?}
//     acquires withInFlightLock(key) and, while holding it, makes a fake
//     "provider call" every 200ms until holdMs, checking the lock signal first.
//   {mode:"charge", kind, identity, count}
//     calls chargePaidCall `count` times.
// Waits for {t:"go"} after reporting {t:"ready"}, so the parent can line up
// several processes and release them together.

import { getRedisClient } from "../../lib/redis";
import { chargePaidCall, withInFlightLock, type RateLimitKind } from "../../lib/rateLimit";

type Cfg =
  | { mode: "lock"; key: string; ttlMs: number; holdMs: number; charge?: RateLimitKind; identity?: string; name?: string }
  | { mode: "charge"; kind: RateLimitKind; identity: string; count: number };

const cfg = JSON.parse(process.argv[2]) as Cfg;
const send = (m: Record<string, unknown>) => process.send?.({ ...m, pid: process.pid, at: Date.now() });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const redis = getRedisClient();
  await redis.ping();
  if (cfg.mode === "lock" && cfg.name) await redis.client("SETNAME", cfg.name);
  send({ t: "ready" });
  await new Promise<void>((resolve) => process.once("message", () => resolve()));

  if (cfg.mode === "charge") {
    const results: (string | null)[] = [];
    for (let i = 0; i < cfg.count; i++) results.push(await chargePaidCall(cfg.kind, cfg.identity, 1));
    send({ t: "charges", results });
    return;
  }

  let calls = 0;
  let callsAfterAbort = 0;
  let abortedAt: number | null = null;
  const run = await withInFlightLock(cfg.key, cfg.ttlMs, async (signal) => {
    signal.addEventListener("abort", () => { abortedAt = Date.now(); send({ t: "aborted", reason: String((signal.reason as Error)?.message ?? signal.reason) }); });
    send({ t: "acquired" });
    if (cfg.charge) {
      const refused = await chargePaidCall(cfg.charge, cfg.identity ?? "itest", 1);
      if (refused) return { refused };
    }
    const end = Date.now() + cfg.holdMs;
    while (Date.now() < end) {
      // The same guard a multi-call paid flow uses before each provider request.
      if (signal.aborted) break;
      calls++;
      if (abortedAt !== null) callsAfterAbort++;
      send({ t: "call", n: calls });
      await sleep(200);
    }
    return { refused: null };
  });
  send({ t: "result", ok: run.ok, reason: run.ok ? null : run.reason, value: run.ok ? run.value : null, calls, callsAfterAbort, aborted: abortedAt !== null });
  await sleep(300); // let the fire-and-forget release land before the process exits
}

main()
  .catch((e) => send({ t: "error", message: (e as Error).message }))
  .finally(async () => {
    setTimeout(() => process.exit(0), 5_000).unref();
    await getRedisClient().quit().catch(() => {});
    process.disconnect?.(); // exits once IPC has flushed and nothing else is open
  });
